const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");

const {
	forgetTerminalReport,
	parseReport,
	readTerminalReport,
	reportFileName,
	sweepTerminalReports,
} = require("../dist/pi/identity-report.js");

function tempDir(t) {
	const dir = mkdtempSync(join(tmpdir(), "pi-identity-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("parses a well-formed report", () => {
	const report = parseReport(
		JSON.stringify({
			terminalId: "term-1",
			sessionFile: "/sessions/a.jsonl",
			reason: "resume",
			previousSessionFile: "/sessions/b.jsonl",
			updatedAt: "2026-10-28T10:00:00.000Z",
		}),
	);
	assert.equal(report.terminalId, "term-1");
	assert.equal(report.sessionFile, "/sessions/a.jsonl");
	assert.equal(report.reason, "resume");
	assert.equal(report.previousSessionFile, "/sessions/b.jsonl");
});

test("a report without a session file is still a report", () => {
	const report = parseReport(JSON.stringify({ terminalId: "t", sessionFile: null, reason: "startup" }));
	assert.equal(report.terminalId, "t");
	assert.equal(report.sessionFile, undefined);
});

test("rejects malformed or foreign reports", () => {
	assert.equal(parseReport("{ not json"), undefined);
	assert.equal(parseReport(JSON.stringify({ sessionFile: "/x" })), undefined);
	assert.equal(parseReport(JSON.stringify({ terminalId: "" })), undefined);
	assert.equal(parseReport("null"), undefined);
});

test("reads and forgets a report by terminal id", (t) => {
	const dir = tempDir(t);
	writeFileSync(join(dir, "term-1.json"), JSON.stringify({ terminalId: "term-1", sessionFile: "/b.jsonl", reason: "new" }));

	assert.equal(readTerminalReport(dir, "term-1").sessionFile, "/b.jsonl");
	assert.equal(readTerminalReport(dir, "term-2"), undefined);

	forgetTerminalReport(dir, "term-1");
	assert.equal(readTerminalReport(dir, "term-1"), undefined);
	forgetTerminalReport(dir, "term-1");
});

test("the bridge writes one atomic report per session start", async (t) => {
	const dir = tempDir(t);
	const bridge = await import(pathToFileURL(join(__dirname, "..", "bridge", "pi-session-bridge.js")).href);

	process.env.PI_VSCODE_TERMINAL_ID = "term-bridge";
	process.env.PI_VSCODE_IDENTITY_DIR = dir;
	t.after(() => {
		delete process.env.PI_VSCODE_TERMINAL_ID;
		delete process.env.PI_VSCODE_IDENTITY_DIR;
	});

	const handlers = {};
	bridge.default({ on: (event, handler) => { handlers[event] = handler; } });
	assert.equal(typeof handlers.session_start, "function");

	await handlers.session_start(
		{ type: "session_start", reason: "resume", previousSessionFile: "/old.jsonl" },
		{ sessionManager: { getSessionFile: () => "/new.jsonl" } },
	);

	assert.deepEqual(readdirSync(dir), ["term-bridge.json"], "no temporary file survives");
	const written = JSON.parse(readFileSync(join(dir, "term-bridge.json"), "utf8"));
	assert.equal(written.terminalId, "term-bridge");
	assert.equal(written.sessionFile, "/new.jsonl");
	assert.equal(written.reason, "resume");
	assert.equal(written.previousSessionFile, "/old.jsonl");
});

test("the bridge stays inert without its environment", async (t) => {
	const bridge = await import(pathToFileURL(join(__dirname, "..", "bridge", "pi-session-bridge.js")).href);
	delete process.env.PI_VSCODE_TERMINAL_ID;
	delete process.env.PI_VSCODE_IDENTITY_DIR;

	const registered = [];
	bridge.default({ on: (...args) => registered.push(args) });
	assert.equal(registered.length, 0);
	void t;
});

test("a bridge write that fails never throws into the session", async (t) => {
	const dir = tempDir(t);
	const blocker = join(dir, "blocker");
	writeFileSync(blocker, "");

	const bridge = await import(pathToFileURL(join(__dirname, "..", "bridge", "pi-session-bridge.js")).href);
	process.env.PI_VSCODE_TERMINAL_ID = "term-broken";
	process.env.PI_VSCODE_IDENTITY_DIR = join(blocker, "nested");
	t.after(() => {
		delete process.env.PI_VSCODE_TERMINAL_ID;
		delete process.env.PI_VSCODE_IDENTITY_DIR;
	});

	const handlers = {};
	bridge.default({ on: (event, handler) => { handlers[event] = handler; } });
	await handlers.session_start({ reason: "startup" }, { sessionManager: { getSessionFile: () => "/s.jsonl" } });
	// Reaching this line without a rejection is the assertion.
	assert.equal(typeof handlers.session_start, "function");
});

test("a report name cannot leave the identity directory", (t) => {
	const parent = tempDir(t);
	const dir = join(parent, "identity");
	mkdirSync(dir);
	const victim = join(parent, "victim.json");
	writeFileSync(victim, JSON.stringify({ terminalId: "victim", sessionFile: "/v.jsonl", reason: "new" }));

	assert.equal(reportFileName("../victim"), undefined);
	assert.equal(reportFileName("a/b"), undefined);
	assert.equal(reportFileName("term-1"), "term-1.json");

	assert.equal(readTerminalReport(dir, "../victim"), undefined);
	forgetTerminalReport(dir, "../victim");
	assert.equal(JSON.parse(readFileSync(victim, "utf8")).terminalId, "victim");
});

test("the bridge ignores an identifier that carries path syntax", async (t) => {
	const parent = tempDir(t);
	const dir = join(parent, "identity");
	mkdirSync(dir);

	process.env.PI_VSCODE_TERMINAL_ID = "../escaped";
	process.env.PI_VSCODE_IDENTITY_DIR = dir;
	t.after(() => {
		delete process.env.PI_VSCODE_TERMINAL_ID;
		delete process.env.PI_VSCODE_IDENTITY_DIR;
	});

	const bridge = await import(pathToFileURL(join(__dirname, "..", "bridge", "pi-session-bridge.js")).href);
	const handlers = {};
	bridge.default({ on: (event, handler) => { handlers[event] = handler; } });
	if (handlers.session_start) {
		await handlers.session_start({ reason: "startup" }, { sessionManager: { getSessionFile: () => "/s.jsonl" } });
	}

	assert.deepEqual(readdirSync(dir), []);
	assert.deepEqual(readdirSync(parent).sort(), ["identity"]);
});

test("sweeps reports older than seven days", (t) => {
	const dir = tempDir(t);
	const day = 24 * 60 * 60 * 1000;
	const report = (age) =>
		JSON.stringify({ terminalId: "t", sessionFile: null, reason: "new", updatedAt: new Date(Date.now() - age).toISOString() });

	writeFileSync(join(dir, "old.json"), report(7 * day + 60_000));
	writeFileSync(join(dir, "fresh.json"), report(7 * day - 60_000));
	writeFileSync(join(dir, "garbage.json"), "{ not json");
	writeFileSync(join(dir, "note.txt"), "keep");

	sweepTerminalReports(dir);
	assert.deepEqual(readdirSync(dir).sort(), ["fresh.json", "garbage.json", "note.txt"]);
});

test("sweeping a missing directory does not throw", (t) => {
	sweepTerminalReports(join(tempDir(t), "missing"));
});
