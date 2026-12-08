const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const {
	appendSessionName,
	findLastEntryId,
	listSessions,
	readSessionSummary,
	sessionLabel,
} = require("../dist/pi/sessions.js");

const HEAD = 64 * 1024;
const TAIL = 64 * 1024;

function tempDir() {
	const dir = mkdtempSync(join(tmpdir(), "pi-sessions-"));
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const HEADER = '{"type":"session","version":3,"id":"01a17edb-6cd3-736c-9bac-386cdba1da73","timestamp":"2026-10-27T19:34:31.892Z","cwd":"/w"}\n';

function message(text) {
	return `${JSON.stringify({ type: "message", id: "m1", parentId: null, message: { role: "user", content: [{ type: "text", text }] } })}\n`;
}

function sessionInfo(name) {
	return `${JSON.stringify({ type: "session_info", id: "i1", parentId: null, name })}\n`;
}

test("reads a named session", async () => {
	const { dir, cleanup } = tempDir();
	try {
		const file = join(dir, "a.jsonl");
		writeFileSync(file, HEADER + message("first prompt here") + sessionInfo("refactor-auth"));
		const summary = await readSessionSummary(file, 1000);
		assert.equal(summary.id, "01a17edb-6cd3-736c-9bac-386cdba1da73");
		assert.equal(summary.name, "refactor-auth");
		assert.equal(summary.preview, "first prompt here");
		assert.equal(summary.lastActivity, 1000);
	} finally {
		cleanup();
	}
});

test("falls back to the first user message when unnamed", async () => {
	const { dir, cleanup } = tempDir();
	try {
		const file = join(dir, "b.jsonl");
		writeFileSync(file, HEADER + message("explain the build\nplease"));
		const summary = await readSessionSummary(file, 1);
		assert.equal(summary.name, undefined);
		assert.equal(summary.preview, "explain the build please");
	} finally {
		cleanup();
	}
});

test("a later empty name clears the recorded name", async () => {
	const { dir, cleanup } = tempDir();
	try {
		const file = join(dir, "c.jsonl");
		writeFileSync(file, HEADER + sessionInfo("temporary") + sessionInfo("") + message("fallback text"));
		const summary = await readSessionSummary(file, 1);
		assert.equal(summary.name, undefined);
		assert.equal(summary.preview, "fallback text");
	} finally {
		cleanup();
	}
});

test("rejects a file whose first entry is not a session header", async () => {
	const { dir, cleanup } = tempDir();
	try {
		const file = join(dir, "d.jsonl");
		writeFileSync(file, message("not a session"));
		assert.equal(await readSessionSummary(file, 1), null);
	} finally {
		cleanup();
	}
});

test("rejects an empty file", async () => {
	const { dir, cleanup } = tempDir();
	try {
		const file = join(dir, "e.jsonl");
		writeFileSync(file, "");
		assert.equal(await readSessionSummary(file, 1), null);
	} finally {
		cleanup();
	}
});

test("tolerates a trailing partial line", async () => {
	const { dir, cleanup } = tempDir();
	try {
		const file = join(dir, "f.jsonl");
		writeFileSync(file, HEADER + message("partial tail") + '{"type":"session_info","name":"half');
		const summary = await readSessionSummary(file, 1);
		assert.equal(summary.preview, "partial tail");
	} finally {
		cleanup();
	}
});

function buildLargeFile(dir, name, infoAtTailStart, prefixText) {
	const info = sessionInfo(name);
	if (infoAtTailStart) {
		// Total size B + TAIL, so the tail window starts exactly at B, which is a line start.
		const boundary = 200000;
		const padding = "x".repeat(boundary - 1 - Buffer.byteLength(HEADER));
		const trailing = "z".repeat(TAIL - Buffer.byteLength(info));
		const content = HEADER + padding + "\n" + info + trailing;
		const file = join(dir, "large-boundary.jsonl");
		writeFileSync(file, content);
		return { file, content };
	}

	const longLine = "y".repeat(200000);
	const content = HEADER + message(prefixText || "") + longLine + "\n" + info;
	const file = join(dir, "large-midline.jsonl");
	writeFileSync(file, content);
	return { file, content };
}

test("finds a name deep in a large file when the tail window starts mid-line", async () => {
	const { dir, cleanup } = tempDir();
	try {
		const { file, content } = buildLargeFile(dir, "deep-name", false, "first prompt");
		const size = Buffer.byteLength(content);
		const tailStart = size - TAIL;
		const byteBeforeTail = Buffer.from(content).at(tailStart - 1);
		assert.notEqual(byteBeforeTail, 0x0a, "fixture must start the tail window mid-line");

		const summary = await readSessionSummary(file, 1);
		assert.equal(summary.name, "deep-name");
		assert.equal(summary.preview, "first prompt");
	} finally {
		cleanup();
	}
});

test("keeps the first line when the tail window starts on a line boundary", async () => {
	const { dir, cleanup } = tempDir();
	try {
		const { file, content } = buildLargeFile(dir, "boundary-name", true);
		const size = Buffer.byteLength(content);
		const tailStart = size - TAIL;
		assert.equal(Buffer.from(content).at(tailStart - 1), 0x0a);
		assert.ok(Buffer.from(content).subarray(tailStart).toString().startsWith('{"type":"session_info"'));

		const summary = await readSessionSummary(file, 1);
		assert.equal(summary.name, "boundary-name");
	} finally {
		cleanup();
	}
});

test("a 30 MB session is read without loading it", async () => {
	const { dir, cleanup } = tempDir();
	try {
		const file = join(dir, "huge.jsonl");
		const line = `${JSON.stringify({ type: "message", id: "m", message: { role: "assistant", content: "z".repeat(900) } })}\n`;
		const chunk = line.repeat(1000);
		const chunks = Math.ceil((30 * 1024 * 1024) / Buffer.byteLength(chunk));
		writeFileSync(file, HEADER + chunk.repeat(chunks) + sessionInfo("huge-name"));

		// Best of several, so a burst of parallel test I/O cannot fail a bounded read.
		let elapsedMs = Infinity;
		let summary;
		for (let attempt = 0; attempt < 5; attempt += 1) {
			const started = process.hrtime.bigint();
			summary = await readSessionSummary(file, 1);
			elapsedMs = Math.min(elapsedMs, Number(process.hrtime.bigint() - started) / 1e6);
		}

		assert.equal(summary.name, "huge-name");
		assert.ok(elapsedMs < 100, `expected a bounded read, took ${elapsedMs.toFixed(1)} ms`);
	} finally {
		cleanup();
	}
});

test("labels a named session by its name", async () => {
	const { dir, cleanup } = tempDir();
	try {
		const file = join(dir, "label.jsonl");
		writeFileSync(file, HEADER + sessionInfo("chosen-name"));
		const summary = await readSessionSummary(file, 1);
		assert.equal(sessionLabel(summary), "chosen-name");
	} finally {
		cleanup();
	}
});

test("labels an unnamed session by its identifier, not its first message", async () => {
	const { dir, cleanup } = tempDir();
	try {
		const file = join(dir, "label2.jsonl");
		writeFileSync(file, HEADER + message('<skill name="openspec-explore" location="/x/SKILL.md">Refer'));
		const summary = await readSessionSummary(file, 1);
		assert.equal(sessionLabel(summary), "01a17edb-6cd3-736c-9bac-386cdba1da73");
		assert.match(summary.preview, /openspec-explore/);
	} finally {
		cleanup();
	}
});

test("appends a name entry pi can read back", async () => {
	const { dir, cleanup } = tempDir();
	try {
		const file = join(dir, "rename.jsonl");
		writeFileSync(file, HEADER + message("hello"));
		const before = await readSessionSummary(file, 1);
		await appendSessionName(file, "refactor-auth");

		const after = await readSessionSummary(file, 1);
		assert.equal(after.name, "refactor-auth");
		assert.equal(after.id, before.id);
		assert.equal(after.preview, "hello");

		const lines = require("node:fs").readFileSync(file, "utf8").trim().split("\n");
		const entry = JSON.parse(lines[lines.length - 1]);
		assert.equal(entry.type, "session_info");
		assert.equal(entry.name, "refactor-auth");
		assert.equal(entry.parentId, before.lastEntryId);
		assert.equal(typeof entry.id, "string");
		assert.equal(entry.id.length, 8);
		assert.ok(!Number.isNaN(Date.parse(entry.timestamp)));
	} finally {
		cleanup();
	}
});

test("rename rewrites nothing that was already in the file", async () => {
	const { dir, cleanup } = tempDir();
	try {
		const file = join(dir, "preserve.jsonl");
		const original = HEADER + message("keep me");
		writeFileSync(file, original);
		await appendSessionName(file, "renamed");
		const contents = require("node:fs").readFileSync(file, "utf8");
		assert.ok(contents.startsWith(original), "existing bytes must be untouched");
	} finally {
		cleanup();
	}
});

test("rename repairs a file that does not end with a newline", async () => {
	const { dir, cleanup } = tempDir();
	try {
		const file = join(dir, "no-newline.jsonl");
		writeFileSync(file, HEADER + message("tail").trimEnd());
		await appendSessionName(file, "fixed");
		const lines = require("node:fs").readFileSync(file, "utf8").trim().split("\n");
		assert.equal(JSON.parse(lines[lines.length - 1]).name, "fixed");
		const summary = await readSessionSummary(file, 1);
		assert.equal(summary.name, "fixed");
	} finally {
		cleanup();
	}
});

test("rename rejects an empty name", async () => {
	const { dir, cleanup } = tempDir();
	try {
		const file = join(dir, "empty.jsonl");
		writeFileSync(file, HEADER);
		await assert.rejects(() => appendSessionName(file, "   "), /cannot be empty/);
	} finally {
		cleanup();
	}
});

test("rename strips newlines from the name", async () => {
	const { dir, cleanup } = tempDir();
	try {
		const file = join(dir, "newline.jsonl");
		writeFileSync(file, HEADER);
		await appendSessionName(file, "two\nlines");
		const lines = require("node:fs").readFileSync(file, "utf8").trim().split("\n");
		assert.equal(JSON.parse(lines[lines.length - 1]).name, "two lines");
	} finally {
		cleanup();
	}
});

test("lists sessions newest first and skips foreign files", async () => {
	const { dir, cleanup } = tempDir();
	try {
		writeFileSync(join(dir, "old.jsonl"), HEADER + message("older prompt"));
		writeFileSync(join(dir, "new.jsonl"), HEADER.replace("01a17edb", "02b17edb") + message("newer prompt"));
		writeFileSync(join(dir, "notes.txt"), "not a session");
		writeFileSync(join(dir, "broken.jsonl"), "garbage");
		const oldTime = new Date("2026-01-01T00:00:00Z");
		const newTime = new Date("2026-02-01T00:00:00Z");
		require("node:fs").utimesSync(join(dir, "old.jsonl"), oldTime, oldTime);
		require("node:fs").utimesSync(join(dir, "new.jsonl"), newTime, newTime);

		const sessions = await listSessions(dir);
		assert.equal(sessions.length, 2);
		assert.equal(sessions[0].preview, "newer prompt");
		assert.equal(sessions[1].preview, "older prompt");
	} finally {
		cleanup();
	}
});

test("a missing session directory lists nothing", async () => {
	assert.deepEqual(await listSessions(join(tmpdir(), "does-not-exist-pi-sessions")), []);
});

test("lists sessions from two workspace folders independently", async () => {
	const { dir, cleanup } = tempDir();
	try {
		const first = join(dir, "one");
		const second = join(dir, "two");
		mkdirSync(first);
		mkdirSync(second);
		writeFileSync(join(first, "a.jsonl"), HEADER + message("from one"));
		writeFileSync(join(second, "b.jsonl"), HEADER + message("from two"));

		assert.equal((await listSessions(first)).length, 1);
		assert.equal((await listSessions(second)).length, 1);
		assert.equal((await listSessions(first))[0].preview, "from one");
	} finally {
		cleanup();
	}
});

test("lists unchanged sessions without reading them again", async () => {
	const { dir, cleanup } = tempDir();
	try {
		writeFileSync(join(dir, "one.jsonl"), HEADER + message("first prompt"));
		writeFileSync(join(dir, "two.jsonl"), HEADER.replace("01a17edb", "02b17edb") + message("second prompt"));

		const cache = new Map();
		let reads = 0;
		const readSummary = async (filePath, lastActivity) => {
			reads += 1;
			return readSessionSummary(filePath, lastActivity);
		};

		const first = await listSessions(dir, { cache, readSummary });
		assert.equal(reads, 2);
		const second = await listSessions(dir, { cache, readSummary });
		assert.equal(reads, 2, "unchanged files must not be read again");
		assert.deepEqual(
			second.map((summary) => summary.id),
			first.map((summary) => summary.id),
		);
	} finally {
		cleanup();
	}
});

test("re-reads a file whose modification time changed without a size change", async () => {
	const { dir, cleanup } = tempDir();
	try {
		const file = join(dir, "rewritten.jsonl");
		writeFileSync(file, HEADER + sessionInfo("alpha"));

		const cache = new Map();
		let reads = 0;
		const readSummary = async (filePath, lastActivity) => {
			reads += 1;
			return readSessionSummary(filePath, lastActivity);
		};

		assert.equal((await listSessions(dir, { cache, readSummary }))[0].name, "alpha");
		assert.equal(reads, 1);

		writeFileSync(file, HEADER + sessionInfo("bravo"));
		const later = new Date(Date.now() + 5000);
		require("node:fs").utimesSync(file, later, later);

		const refreshed = await listSessions(dir, { cache, readSummary });
		assert.equal(refreshed[0].name, "bravo");
		assert.equal(reads, 2, "a changed modification time must force a new read");
	} finally {
		cleanup();
	}
});

test("an appended name and a newer time move the session to the top", async () => {
	const { dir, cleanup } = tempDir();
	try {
		const older = join(dir, "older.jsonl");
		const newer = join(dir, "newer.jsonl");
		writeFileSync(older, HEADER + message("older prompt"));
		writeFileSync(newer, HEADER.replace("01a17edb", "02b17edb") + message("newer prompt"));
		const oldTime = new Date("2026-01-01T00:00:00Z");
		const newTime = new Date("2026-02-01T00:00:00Z");
		require("node:fs").utimesSync(older, oldTime, oldTime);
		require("node:fs").utimesSync(newer, newTime, newTime);

		const cache = new Map();
		let reads = 0;
		const readSummary = async (filePath, lastActivity) => {
			reads += 1;
			return readSessionSummary(filePath, lastActivity);
		};

		assert.deepEqual(
			(await listSessions(dir, { cache, readSummary })).map((summary) => summary.filePath),
			[newer, older],
		);
		assert.equal(reads, 2);

		writeFileSync(older, HEADER + message("older prompt") + sessionInfo("renamed"));
		const newest = new Date("2026-03-01T00:00:00Z");
		require("node:fs").utimesSync(older, newest, newest);

		const refreshed = await listSessions(dir, { cache, readSummary });
		assert.deepEqual(
			refreshed.map((summary) => summary.filePath),
			[older, newer],
		);
		assert.equal(refreshed[0].name, "renamed");
		assert.equal(reads, 3, "only the changed file is read again");
	} finally {
		cleanup();
	}
});

test("a removed session is dropped from the listing and the cache", async () => {
	const { dir, cleanup } = tempDir();
	try {
		writeFileSync(join(dir, "one.jsonl"), HEADER);
		writeFileSync(join(dir, "two.jsonl"), HEADER.replace("01a17edb", "02b17edb"));

		const cache = new Map();
		assert.equal((await listSessions(dir, { cache })).length, 2);
		assert.equal(cache.size, 2);

		rmSync(join(dir, "one.jsonl"));
		assert.equal((await listSessions(dir, { cache })).length, 1);
		assert.equal(cache.size, 1);
	} finally {
		cleanup();
	}
});


test("finds the last entry id from the end of the text", () => {
	const text = `${HEADER}${message("first")}{"type":"session_info","id":"abc12345","name":"x"}\n`;
	assert.equal(findLastEntryId(text), "abc12345");
	assert.equal(findLastEntryId(HEADER), "01a17edb-6cd3-736c-9bac-386cdba1da73");
	assert.equal(findLastEntryId(""), undefined);
	assert.equal(findLastEntryId('{"type":"session","id":"trunc'), undefined);
});

test("renaming a large session chains onto its last entry and preserves the head", async () => {
	const { dir, cleanup } = tempDir();
	try {
		const filler = "z".repeat(1000);
		const lines = [HEADER];
		for (let index = 0; index < 400; index += 1) {
			lines.push(JSON.stringify({ type: "message", id: `m${index}`, message: { role: "assistant", content: filler } }));
		}
		const file = join(dir, "large-rename.jsonl");
		const before = `${lines.join("\n")}\n`;
		writeFileSync(file, before);
		assert.ok(before.length > 320 * 1024, "fixture must exceed both windows");

		await appendSessionName(file, "after-large");

		const after = require("node:fs").readFileSync(file, "utf8");
		assert.ok(after.startsWith(before), "existing bytes must be untouched");

		const appended = JSON.parse(after.trim().split("\n").at(-1));
		assert.equal(appended.name, "after-large");
		assert.equal(appended.parentId, "m399", "chained onto the file's last entry");

		const summary = await readSessionSummary(file, 1);
		assert.equal(summary.name, "after-large");
		assert.equal(summary.lastEntryId, appended.id);
	} finally {
		cleanup();
	}
});

test("captures parentSession when the header links a parent", async () => {
	const { dir, cleanup } = tempDir();
	try {
		const parentHeader = HEADER.trim();
		const parent = JSON.parse(parentHeader);
		parent.parentSession = join(dir, "parent.jsonl");
		const file = join(dir, "child.jsonl");
		writeFileSync(file, `${JSON.stringify(parent)}\n` + message("child prompt"));
		const summary = await readSessionSummary(file, 1);
		assert.equal(summary.parentSession, join(dir, "parent.jsonl"));
	} finally {
		cleanup();
	}
});

test("leaves parentSession undefined when the header has none", async () => {
	const { dir, cleanup } = tempDir();
	try {
		const file = join(dir, "solo.jsonl");
		writeFileSync(file, HEADER + message("solo prompt"));
		const summary = await readSessionSummary(file, 1);
		assert.equal(summary.parentSession, undefined);
	} finally {
		cleanup();
	}
});

test("lists more files than the worker limit without dropping any", async () => {
	const { dir, cleanup } = tempDir();
	try {
		for (let index = 0; index < 40; index += 1) {
			writeFileSync(join(dir, `s${index}.jsonl`), HEADER + message(`prompt ${index}`));
		}
		const sessions = await listSessions(dir);
		assert.equal(sessions.length, 40);
	} finally {
		cleanup();
	}
});
