// Run reader tests (task 2.1): parsing, filtering, nesting, staleness and
// caps over fixture trees built from the real 1.1 shape.
const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdirSync, mkdtempSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const {
	buildModel,
	createRunCache,
	discoverRuns,
	findRunRoots,
	isPidAlive,
	MAX_RUNS,
} = require("../dist/pi/subagent-runs.js");

const committed = join(__dirname, "fixtures", "subagent-runs", "5fe39def-6e5e-4910-9fbd-37532b15834f");

function makeRoot() {
	const tmp = mkdtempSync(join(tmpdir(), "herdr-subagents-test-"));
	const scope = join(tmp, "pi-subagents-uid-501", "async-subagent-runs");
	mkdirSync(scope, { recursive: true });
	return { tmp, scope };
}

function installRun(scope, runId, patch = {}) {
	const dir = join(scope, runId);
	mkdirSync(dir, { recursive: true });
	const base = JSON.parse(require("node:fs").readFileSync(join(committed, "status.json"), "utf8"));
	const status = { ...base, runId, ...patch };
	writeFileSync(join(dir, "status.json"), JSON.stringify(status));
	return status;
}

function discover(scope, extraRoots = []) {
	const roots = [scope, ...extraRoots];
	return discoverRuns(roots, createRunCache());
}

test("parses a real run and ignores unknown fields", () => {
	const { scope } = makeRoot();
	installRun(scope, "r1", { extraUnknownField: { deep: [1, 2, 3] } });
	const [run] = discover(scope);
	assert.equal(run.runId, "r1");
	assert.equal(run.agent, "scout");
	assert.equal(run.state, "complete");
	assert.ok(run.sessionFile.endsWith(".jsonl"));
	assert.equal(run.stale, false);
	assert.deepEqual(run.children, []);
});

test("skips corrupt, truncated and oversized files without reading them whole", () => {
	const { scope } = makeRoot();
	installRun(scope, "good");
	const dir = join(scope, "bad");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "status.json"), "{not json");
	const trunc = join(scope, "trunc");
	mkdirSync(trunc, { recursive: true });
	const full = require("node:fs").readFileSync(join(committed, "status.json"), "utf8");
	writeFileSync(join(trunc, "status.json"), full.slice(0, full.length >> 1));
	const big = join(scope, "big");
	mkdirSync(big, { recursive: true });
	writeFileSync(join(big, "status.json"), " ".repeat(300 * 1024));
	const runs = discover(scope);
	assert.deepEqual(runs.map((r) => r.runId), ["good"]);
});

test("finds relocated roots via the env override", () => {
	const { tmp } = makeRoot();
	const relocated = join(tmp, "custom-root", "async-subagent-runs");
	mkdirSync(relocated, { recursive: true });
	installRun(relocated, "r-relocated");
	const roots = findRunRoots({ PI_SUBAGENTS_TEMP_ROOT: join(tmp, "custom-root") }, join(tmp, "empty"), { macTempRoot: false });
	assert.deepEqual(roots, [relocated]);
	assert.equal(discoverRoots(relocated).length, 1);

	function discoverRoots(root) {
		return discoverRuns([root], createRunCache());
	}
});

test("ignores non-run directories when scanning", () => {
	const { tmp, scope } = makeRoot();
	mkdirSync(join(tmp, "other-stuff", "async-subagent-runs"), { recursive: true });
	mkdirSync(join(tmp, "pi-subagents-uid-501", "not-runs"), { recursive: true });
	installRun(scope, "r1");
	const roots = findRunRoots({}, tmp, { macTempRoot: false });
	assert.deepEqual(roots, [scope]);
});

test("marks dead pids stale and live pids active", () => {
	const { scope } = makeRoot();
	installRun(scope, "dead", { state: "running", pid: 2147483647 });
	installRun(scope, "live", { state: "running", pid: process.pid });
	const runs = discover(scope);
	assert.equal(runs.find((r) => r.runId === "dead").stale, true);
	assert.equal(runs.find((r) => r.runId === "live").stale, false);
	assert.equal(isPidAlive(process.pid), true);
	assert.equal(isPidAlive(2147483647), false);
});

test("nests children, keeps orphans at session level, orders newest first, caps at 100", () => {
	const { scope } = makeRoot();
	const sessionFile = "/home/testuser/.pi/agent/sessions/--ws--/s.jsonl";
	const other = "/home/testuser/.pi/agent/sessions/--other--/s.jsonl";
	installRun(scope, "parent", { sessionFile, sessionId: sessionFile, startedAt: 2000 });
	installRun(scope, "child", { sessionFile, sessionId: sessionFile, startedAt: 3000, parentRunId: "parent" });
	installRun(scope, "orphan", { sessionFile, sessionId: sessionFile, startedAt: 1000, parentRunId: "missing" });
	installRun(scope, "elsewhere", { sessionFile: other, sessionId: other, startedAt: 4000 });
	const groups = buildModel(discover(scope), [
		"/home/testuser/.pi/agent/sessions/--ws--",
	]);
	assert.equal(groups.length, 1);
	assert.equal(groups[0].sessionFile, sessionFile);
	const [p, o] = groups[0].runs;
	assert.equal(p.runId, "parent");
	assert.deepEqual(p.children.map((c) => c.runId), ["child"]);
	assert.equal(o.runId, "orphan");

	const many = [];
	for (let i = 0; i < MAX_RUNS + 1; i++) {
		many.push({ runId: `r${i}`, sessionFile, sessionId: sessionFile, state: "complete", startedAt: i, stale: false, children: [] });
	}
	const capped = buildModel(many, [
		"/home/testuser/.pi/agent/sessions/--ws--",
	]);
	assert.equal(capped[0].runs.length, MAX_RUNS);
	assert.equal(capped[0].runs[0].runId, `r${MAX_RUNS}`);
});

test("finds runs under the macOS per-user temp dir when tmpdir has none", () => {
	const { findDarwinTempRoots, findRunRoots } = require("../dist/pi/subagent-runs.js");
	const fakeVar = mkdtempSync(join(tmpdir(), "fake-var-"));
	const runDir = join(fakeVar, "aa", "bb", "T", "pi-subagents-uid-501", "async-subagent-runs", "r1");
	mkdirSync(runDir, { recursive: true });
	writeFileSync(
		join(runDir, "status.json"),
		JSON.stringify({ runId: "r1", sessionId: "/s.jsonl", state: "complete", startedAt: 1 }),
	);
	assert.deepEqual(findDarwinTempRoots(fakeVar), [join(fakeVar, "aa", "bb", "T", "pi-subagents-uid-501", "async-subagent-runs")]);
	const empty = mkdtempSync(join(tmpdir(), "empty-tmp-"));
	assert.deepEqual(findRunRoots({}, empty, { macTempRoot: fakeVar }), [
		join(fakeVar, "aa", "bb", "T", "pi-subagents-uid-501", "async-subagent-runs"),
	]);
	assert.deepEqual(findRunRoots({}, empty, { macTempRoot: false }), []);
	const missing = join(tmpdir(), "definitely-not-here");
	assert.deepEqual(findRunRoots({}, missing, { macTempRoot: join(tmpdir(), "also-not-here") }), []);
});
