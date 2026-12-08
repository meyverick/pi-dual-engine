import { open, readdir, stat } from "node:fs/promises";
import { appendFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, sep } from "node:path";

/**
 * Reads pi session files without loading them. A transcript can be tens of
 * megabytes; the sidebar only needs the header line, the latest recorded name,
 * and a preview of the first user message, so reads stay inside two fixed-size
 * windows.
 */

const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 64 * 1024;
const PREVIEW_LENGTH = 120;
const READ_CONCURRENCY = 16;

export interface SessionSummary {
	filePath: string;
	id: string;
	name?: string;
	preview?: string;
	lastActivity: number;
	/** Absolute path of the parent session file, when this session was forked or spawned from another. */
	parentSession?: string;
	/** Identifier of the file's last entry, used to chain appended entries. */
	lastEntryId?: string;
}

type JsonRecord = Record<string, unknown>;

/** One cached summary, valid while the file keeps this size and modification time. */
export interface CachedSessionSummary {
	size: number;
	mtimeMs: number;
	summary: SessionSummary;
}

export type SessionSummaryCache = Map<string, CachedSessionSummary>;
export type SessionSummaryReader = (filePath: string, lastActivity: number) => Promise<SessionSummary | null>;

export interface ListSessionsOptions {
	cache?: SessionSummaryCache;
	/** Injected in tests so reads can be counted. */
	readSummary?: SessionSummaryReader;
}

function asRecord(value: unknown): JsonRecord | undefined {
	return typeof value === "object" && value !== null ? (value as JsonRecord) : undefined;
}

function textOf(content: unknown): string | undefined {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;

	const parts: string[] = [];
	for (const part of content) {
		if (typeof part === "string") {
			parts.push(part);
			continue;
		}
		const record = asRecord(part);
		if (record && record.type === "text" && typeof record.text === "string") {
			parts.push(record.text);
		}
	}
	return parts.length > 0 ? parts.join(" ") : undefined;
}

function userMessageText(message: unknown): string | undefined {
	const record = asRecord(message);
	if (!record || record.role !== "user") return undefined;
	return textOf(record.content);
}

function toPreview(text: string): string | undefined {
	const collapsed = text.replace(/\s+/g, " ").trim();
	if (!collapsed) return undefined;
	return collapsed.length > PREVIEW_LENGTH ? `${collapsed.slice(0, PREVIEW_LENGTH - 1)}…` : collapsed;
}

/**
 * Reads from `position` until the buffer is full or the file ends. Short reads
 * happen on growing files and on some filesystems.
 */
async function readFully(
	handle: Awaited<ReturnType<typeof open>>,
	buffer: Buffer,
	position: number,
): Promise<Buffer> {
	let filled = 0;
	while (filled < buffer.length) {
		const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, position + filled);
		if (bytesRead === 0) break;
		filled += bytesRead;
	}
	return buffer.subarray(0, filled);
}

/**
 * A window starting mid-line begins with a fragment. Drop it only when the byte
 * before the window is not a newline, so a window that starts on a boundary
 * keeps its first complete line.
 */
function alignTail(raw: Buffer): Buffer {
	if (raw.length === 0) return raw;
	if (raw[0] === 0x0a) return raw.subarray(1);
	const newline = raw.indexOf(0x0a, 1);
	return newline === -1 ? Buffer.alloc(0) : raw.subarray(newline + 1);
}

/** A head window can end inside a record; parsing that fragment is wasted work. */
function trimIncompleteTailLine(head: string): string {
	if (head.endsWith("\n")) return head;
	const cut = head.lastIndexOf("\n");
	return cut === -1 ? head : head.slice(0, cut + 1);
}

const MAX_REVERSE_LINES = 32;

/** Identifier of the last complete record, found from the end of the text. */
export function findLastEntryId(text: string): string | undefined {
	let end = text.length;
	let attempts = 0;
	while (end > 0 && attempts < MAX_REVERSE_LINES) {
		const start = text.lastIndexOf("\n", end - 1) + 1;
		const line = text.slice(start, end).trim();
		end = start - 1;
		if (!line) continue;
		attempts += 1;
		try {
			const record = asRecord(JSON.parse(line));
			if (record && typeof record.id === "string") return record.id;
		} catch {
			// A partially written trailing line: keep scanning backwards.
		}
	}
	return undefined;
}

/** Index-based line walk. Returns false when the visitor asks to stop. */
function scanLines(text: string, visit: (line: string) => boolean): boolean {
	let position = 0;
	while (position < text.length) {
		const newline = text.indexOf("\n", position);
		const end = newline === -1 ? text.length : newline;
		const line = text.slice(position, end).trim();
		if (line && !visit(line)) return false;
		if (newline === -1) break;
		position = newline + 1;
	}
	return true;
}

interface WindowText {
	head: string;
	tail: string;
	endsWithNewline: boolean;
}

async function readWindows(filePath: string): Promise<WindowText | undefined> {
	const handle = await open(filePath, "r");
	try {
		const { size } = await handle.stat();
		if (size <= HEAD_BYTES + TAIL_BYTES) {
			const buffer = size === 0 ? Buffer.alloc(0) : await readFully(handle, Buffer.allocUnsafe(size), 0);
			return {
				head: buffer.toString("utf8"),
				tail: "",
				endsWithNewline: buffer.length === 0 || buffer[buffer.length - 1] === 0x0a,
			};
		}

		const head = await readFully(handle, Buffer.allocUnsafe(HEAD_BYTES), 0);
		const tailStart = size - TAIL_BYTES;
		const rawTail = await readFully(handle, Buffer.allocUnsafe(TAIL_BYTES + 1), tailStart - 1);
		return {
			head: trimIncompleteTailLine(head.toString("utf8")),
			tail: alignTail(rawTail).toString("utf8"),
			endsWithNewline: rawTail[rawTail.length - 1] === 0x0a,
		};
	} finally {
		await handle.close();
	}
}

/** Returns null for files that are not pi sessions or cannot be read. */
export async function readSessionSummary(filePath: string, lastActivity: number): Promise<SessionSummary | null> {
	let windows: WindowText | undefined;
	try {
		windows = await readWindows(filePath);
	} catch {
		return null;
	}
	if (!windows) return null;

	let id: string | undefined;
	let parentSession: string | undefined;
	let name: string | undefined;
	let preview: string | undefined;
	let rejected = false;

	const visit = (line: string): boolean => {
		// Both fields that need scanning are known: only name records still matter.
		if (id !== undefined && preview !== undefined && !line.includes('"session_info"')) return true;

		let entry: JsonRecord | undefined;
		try {
			entry = asRecord(JSON.parse(line));
		} catch {
			return true;
		}
		if (!entry) return true;

		if (id === undefined) {
			if (entry.type !== "session" || typeof entry.id !== "string") {
				rejected = true;
				return false;
			}
			id = entry.id;
			if (typeof entry.parentSession === "string" && entry.parentSession.length > 0) {
				parentSession = entry.parentSession;
			}
			return true;
		}

		if (entry.type === "session_info") {
			name = typeof entry.name === "string" ? entry.name.trim() || undefined : undefined;
			return true;
		}

		if (preview === undefined && entry.type === "message") {
			const text = userMessageText(entry.message);
			if (text) preview = toPreview(text);
		}
		return true;
	};

	for (const text of [windows.head, windows.tail]) {
		if (!scanLines(text, visit)) break;
	}
	if (rejected || id === undefined) return null;

	// Resolved separately so the forward scan can skip records it no longer needs.
	const lastEntryId = findLastEntryId(windows.tail) ?? findLastEntryId(windows.head);
	return { filePath, id, name, preview, lastActivity, parentSession, lastEntryId };
}

/** The row label: pi's display name when it has one, otherwise the identifier. */
export function sessionLabel(summary: SessionSummary): string {
	return summary.name ?? summary.id;
}

interface TailWindow {
	text: string;
	endsWithNewline: boolean;
	wholeFile: boolean;
}

/** Reads only the end of the file: a rename needs the last record, not the transcript. */
async function readTailWindow(filePath: string): Promise<TailWindow> {
	const handle = await open(filePath, "r");
	try {
		const { size } = await handle.stat();
		if (size <= TAIL_BYTES + 1) {
			const buffer = size === 0 ? Buffer.alloc(0) : await readFully(handle, Buffer.allocUnsafe(size), 0);
			return {
				text: buffer.toString("utf8"),
				endsWithNewline: buffer.length === 0 || buffer[buffer.length - 1] === 0x0a,
				wholeFile: true,
			};
		}
		const raw = await readFully(handle, Buffer.allocUnsafe(TAIL_BYTES + 1), size - TAIL_BYTES - 1);
		return {
			text: alignTail(raw).toString("utf8"),
			endsWithNewline: raw[raw.length - 1] === 0x0a,
			wholeFile: false,
		};
	} finally {
		await handle.close();
	}
}

async function readHeadText(filePath: string): Promise<string> {
	const handle = await open(filePath, "r");
	try {
		const buffer = await readFully(handle, Buffer.allocUnsafe(HEAD_BYTES), 0);
		return trimIncompleteTailLine(buffer.toString("utf8"));
	} finally {
		await handle.close();
	}
}

/**
 * Records a display name the way pi does: one appended `session_info` entry,
 * chained onto the last entry the file already has. Existing lines are never
 * rewritten, so a concurrent pi process cannot lose data.
 */
export async function appendSessionName(filePath: string, name: string): Promise<void> {
	const trimmed = name.replace(/[\r\n]+/g, " ").trim();
	if (!trimmed) throw new Error("Session name cannot be empty");

	const tail = await readTailWindow(filePath);
	let lastEntryId = findLastEntryId(tail.text);
	if (!lastEntryId && !tail.wholeFile) {
		// A single oversized trailing record can leave no complete line in the tail.
		lastEntryId = findLastEntryId(await readHeadText(filePath));
	}

	let entryId = randomUUID().slice(0, 8);
	while (entryId === lastEntryId) entryId = randomUUID().slice(0, 8);

	const entry = {
		type: "session_info",
		id: entryId,
		parentId: lastEntryId ?? null,
		timestamp: new Date().toISOString(),
		name: trimmed,
	};

	const separator = tail.endsWithNewline ? "" : "\n";
	await appendFile(filePath, `${separator}${JSON.stringify(entry)}\n`, "utf8");
}

async function readOne(filePath: string, options: ListSessionsOptions): Promise<SessionSummary | null> {
	const readSummary = options.readSummary ?? readSessionSummary;
	try {
		const stats = await stat(filePath);
		const cached = options.cache?.get(filePath);
		if (cached && cached.size === stats.size && cached.mtimeMs === stats.mtimeMs) return cached.summary;

		const summary = await readSummary(filePath, stats.mtimeMs);
		if (summary && options.cache) {
			options.cache.set(filePath, { size: stats.size, mtimeMs: stats.mtimeMs, summary });
		}
		return summary;
	} catch {
		return null;
	}
}

/**
 * Lists a session directory newest first, skipping anything unreadable. A cache
 * lets a caller pay only for files whose identity changed: pi appends on every
 * write, so a grown file always has a new size, and the modification time
 * catches an in-place rewrite by another tool.
 */
export async function listSessions(sessionDir: string, options: ListSessionsOptions = {}): Promise<SessionSummary[]> {
	let names: string[];
	try {
		const entries = await readdir(sessionDir, { withFileTypes: true });
		names = entries
			.filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".jsonl"))
			.map((entry) => join(sessionDir, entry.name));
	} catch {
		return [];
	}

	if (options.cache) {
		const present = new Set(names);
		const base = sessionDir.endsWith(sep) ? sessionDir : `${sessionDir}${sep}`;
		for (const key of options.cache.keys()) {
			if (key.startsWith(base) && !present.has(key)) options.cache.delete(key);
		}
	}

	const summaries: SessionSummary[] = [];
	let next = 0;
	const workers = Array.from({ length: Math.min(READ_CONCURRENCY, names.length) }, async () => {
		while (next < names.length) {
			const filePath = names[next];
			next += 1;
			const result = await readOne(filePath, options);
			if (result) summaries.push(result);
		}
	});
	await Promise.all(workers);

	return summaries.sort((a, b) => b.lastActivity - a.lastActivity);
}
