// Session turn tests (task 2.2): boundary parsing, bounded windows,
// unreadable files, and list-form prompt content.
const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const {
	createTurnCache,
	parseTurnBoundaries,
	readTailBytes,
	readTurnBoundaries,
	TURN_WINDOW_BYTES,
} = require("../dist/pi/session-turns.js");

const FIXTURE = join(__dirname, "fixtures", "subagent-turns", "two-prompt-session", "parent-session.jsonl");

function entry(type, extra = {}) {
	return JSON.stringify({ type, timestamp: "2026-11-30T12:00:00.000Z", ...extra });
}

function userEntry(text, timestamp = "2026-11-30T12:00:00.000Z") {
	return JSON.stringify({ type: "message", timestamp, message: { role: "user", content: text } });
}

test("finds boundaries and excerpts in the real fixture, ignoring completion notices", () => {
	const { readFileSync } = require("node:fs");
	const boundaries = parseTurnBoundaries(readFileSync(FIXTURE, "utf8"));
	assert.equal(boundaries.length, 2);
	assert.ok(boundaries[0].startMs < boundaries[1].startMs);
	assert.match(boundaries[0].excerpt, /BACKGROUND scout/i);
	assert.ok(boundaries.every((b) => b.excerpt.length > 0 && b.excerpt.length <= 60));
});

test("handles list-form content and skips non-text parts", () => {
	const content = [
		userEntry([{ type: "text", text: "first part" }, { type: "image", data: "zzz" }, { type: "text", text: "second part" }]),
		userEntry("plain string prompt"),
		userEntry([{ type: "image", data: "only image" }]),
	].join("\n");
	const boundaries = parseTurnBoundaries(content);
	assert.equal(boundaries.length, 2);
	assert.ok(boundaries[0].excerpt.includes("first part"));
	assert.ok(boundaries[0].excerpt.includes("second part"));
});

test("marker text inside bodies and non-user roles create no turns", () => {
	const content = [
		entry("message", { timestamp: "2026-11-30T12:00:00.000Z", message: { role: "assistant", content: 'say "role":"user" please' } }),
		entry("custom_message", { timestamp: "2026-11-30T12:01:00.000Z", message: { role: "user", content: "not a turn" } }),
		entry("message", { timestamp: "not-a-date", message: { role: "user", content: "bad time" } }),
		"not json at all but mentions user",
	].join("\n");
	assert.deepEqual(parseTurnBoundaries(content), []);
});

test("readTurnBoundaries respects the byte bound through an injected reader", () => {
	let requested = 0;
	const cache = createTurnCache(
		() => ({ mtimeMs: 1, size: 10 * 1024 * 1024, isFile: true }),
		(_filePath, maxBytes) => {
			requested = maxBytes;
			assert.ok(maxBytes <= TURN_WINDOW_BYTES);
			return { content: userEntry("hello", "2026-11-30T12:00:00.000Z"), truncated: true };
		},
	);
	const result = readTurnBoundaries("/fake/s.jsonl", cache, 64 * 1024);
	assert.equal(requested, 64 * 1024);
	assert.equal(result.truncated, true);
	assert.equal(result.boundaries.length, 1);
});

test("the real tail reader drops a partial first line", () => {
	const dir = mkdtempSync(join(tmpdir(), "turns-tail-"));
	const path = join(dir, "s.jsonl");
	writeFileSync(path, "AAA\n" + userEntry("second line prompt") + "\n");
	const tail = readTailBytes(path, 30);
	assert.equal(tail.truncated, true);
	assert.ok(!tail.content.startsWith("AAA"), "partial first line dropped");
	const full = readTailBytes(path, 1024 * 1024);
	assert.equal(full.truncated, false);
	assert.ok(full.content.includes("AAA"), "no truncation, nothing dropped");
});

test("unreadable files yield undefined and are cached", () => {
	let reads = 0;
	const cache = createTurnCache(
		() => {
			throw new Error("gone");
		},
		() => {
			reads += 1;
			return { content: "", truncated: false };
		},
	);
	assert.equal(readTurnBoundaries("/missing/s.jsonl", cache), undefined);
	assert.equal(reads, 0);
	const ok = createTurnCache(
		() => ({ mtimeMs: 1, size: 10, isFile: true }),
		() => {
			reads += 1;
			return { content: userEntry("hi"), truncated: false };
		},
	);
	readTurnBoundaries("/s.jsonl", ok);
	readTurnBoundaries("/s.jsonl", ok);
	assert.equal(reads, 1, "second identical read served from cache");
});

test("oversized entries do not break the window", () => {
	const dir = mkdtempSync(join(tmpdir(), "turns-big-"));
	const path = join(dir, "s.jsonl");
	const huge = "x".repeat(3 * 1024 * 1024);
	writeFileSync(path, huge + "\n" + userEntry("after the flood") + "\n");
	const tail = readTailBytes(path, 1024);
	assert.equal(tail.truncated, true);
	const boundaries = parseTurnBoundaries(tail.content);
	assert.equal(boundaries.length, 1);
	assert.ok(boundaries[0].excerpt.includes("after the flood"));
});
