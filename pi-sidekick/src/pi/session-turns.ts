import { openSync, closeSync, fstatSync, readSync } from "node:fs";

/**
 * Reads conversation-turn boundaries from a parent session file without
 * reading the whole file. A turn begins at a message entry whose role is
 * "user"; completion notices arrive as custom_message entries and never
 * start a turn. Content may be a string or a list of text parts.
 */

/** Largest suffix of a session file ever read. */
export const TURN_WINDOW_BYTES = 1024 * 1024;

/** Excerpt length kept from a turn's prompt. */
export const EXCERPT_LENGTH = 60;

export interface TurnBoundary {
	/** Epoch ms of the user message that starts the turn. */
	startMs: number;
	/** Collapsed plain-text excerpt of the user's prompt. */
	excerpt: string;
}

export interface TurnReadResult {
	boundaries: TurnBoundary[];
	/** True when the window did not cover the whole file. */
	truncated: boolean;
}

export type TailReader = (filePath: string, maxBytes: number) =>
	| { content: string; truncated: boolean }
	| undefined;

/** Reads at most the last maxBytes of a file, dropping a partial first line. */
export function readTailBytes(filePath: string, maxBytes: number): { content: string; truncated: boolean } | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(filePath, "r");
		const size = fstatSync(fd).size;
		const start = Math.max(0, size - maxBytes);
		const buffer = Buffer.alloc(Math.min(size, maxBytes));
		if (buffer.length > 0) readSync(fd, buffer, 0, buffer.length, start);
		let content = buffer.toString("utf8");
		const truncated = start > 0;
		if (truncated) {
			const newline = content.indexOf("\n");
			content = newline === -1 ? "" : content.slice(newline + 1);
		}
		return { content, truncated };
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Already closed or closing failed; nothing to report.
			}
		}
	}
}

function excerptOf(content: unknown): string | undefined {
	let text = "";
	if (typeof content === "string") {
		text = content;
	} else if (Array.isArray(content)) {
		for (const part of content) {
			if (typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string") {
				text += (part as { text: string }).text + "\n";
			}
		}
		text = text.trimEnd();
	} else {
		return undefined;
	}
	const collapsed = text.replace(/\s+/g, " ").trim();
	return collapsed.length > 0 ? collapsed.slice(0, EXCERPT_LENGTH) : undefined;
}

function isUserMessage(record: unknown): record is { timestamp?: unknown; message: { content: unknown } } {
	if (typeof record !== "object" || record === null) return false;
	const message = (record as { message?: unknown }).message;
	if (typeof message !== "object" || message === null) return false;
	return (record as { type?: unknown }).type === "message" && (message as { role?: unknown }).role === "user";
}

const USER_ROLE_MARKER = /"role"\s*:\s*"user"/;

/**
 * Parses turn boundaries from session file content. Only lines mentioning the
 * user role are parsed; every candidate line is still validated as a user
 * message, so marker text inside message bodies cannot create a turn.
 */
export function parseTurnBoundaries(content: string): TurnBoundary[] {
	const boundaries: TurnBoundary[] = [];
	for (const line of content.split("\n")) {
		if (!line.includes("user") || !USER_ROLE_MARKER.test(line)) continue;
		let record: unknown;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isUserMessage(record)) continue;
		const startMs = Date.parse(String(record.timestamp ?? ""));
		if (!Number.isFinite(startMs)) continue;
		const excerpt = excerptOf(record.message.content);
		if (excerpt === undefined) continue;
		boundaries.push({ startMs, excerpt });
	}
	boundaries.sort((a, b) => a.startMs - b.startMs);
	return boundaries;
}

export interface TurnCache {
	entries: Map<string, { mtimeMs: number; size: number; result: TurnReadResult | undefined }>;
	stat: (filePath: string) => { mtimeMs: number; size: number; isFile: boolean };
	read: TailReader;
}

export function createTurnCache(
	stat: TurnCache["stat"],
	read: TailReader,
): TurnCache {
	return { entries: new Map(), stat, read };
}

/**
 * Returns the turn boundaries of a session file, or undefined when the file
 * cannot be read. Results are cached by path, mtime and size.
 */
export function readTurnBoundaries(
	filePath: string,
	cache: TurnCache,
	maxBytes: number = TURN_WINDOW_BYTES,
): TurnReadResult | undefined {
	let size = 0;
	let mtimeMs = 0;
	let isFile = false;
	try {
		const stat = cache.stat(filePath);
		size = stat.size;
		mtimeMs = stat.mtimeMs;
		isFile = stat.isFile;
	} catch {
		return undefined;
	}
	if (!isFile) return undefined;
	const cached = cache.entries.get(filePath);
	if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.result;
	const tail = cache.read(filePath, maxBytes);
	const result = tail === undefined ? undefined : { boundaries: parseTurnBoundaries(tail.content), truncated: tail.truncated };
	cache.entries.set(filePath, { mtimeMs, size, result });
	return result;
}
