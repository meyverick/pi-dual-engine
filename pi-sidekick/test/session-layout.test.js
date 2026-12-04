// Session layout tests (task 2.3): turn grouping, promotion, nesting,
// "Earlier" bucket, flat fallback and the new-prompt move.
const test = require("node:test");
const assert = require("node:assert/strict");

const { layoutSessionRuns } = require("../dist/pi/session-layout.js");

function run(id, overrides = {}) {
	return {
		runId: id,
		sessionFile: "/s.jsonl",
		agent: "scout",
		state: "complete",
		startedAt: 1000,
		children: [],
		stale: false,
		...overrides,
	};
}

const U1 = { startMs: 1000, excerpt: "first prompt" };
const U2 = { startMs: 2000, excerpt: "second prompt" };

test("current-turn runs list directly, newest first", () => {
	const nodes = layoutSessionRuns(
		[run("old", { startedAt: 2100 }), run("new", { startedAt: 2200 })],
		[U1, U2],
	);
	assert.deepEqual(nodes.map((n) => n.type), ["run", "run"]);
	assert.deepEqual(nodes.map((n) => n.run.runId), ["new", "old"]);
});

test("finished earlier runs collapse into turn folders, newest turn first", () => {
	const nodes = layoutSessionRuns(
		[
			run("t2-run", { startedAt: 2500 }),
			run("t1-run", { startedAt: 1500 }),
			run("pre", { startedAt: 500 }),
		],
		[U1, U2],
	);
	const direct = nodes.filter((n) => n.type === "run").map((n) => n.run.runId);
	assert.deepEqual(direct, ["t2-run"], "latest-turn run lists directly");
	const folders = nodes.find((n) => n.type === "turns").turns;
	assert.equal(folders[0].boundary.excerpt, "first prompt");
	assert.deepEqual(folders[0].runs.map((r) => r.runId), ["t1-run"]);
	const earlier = folders[folders.length - 1];
	assert.equal(earlier.boundary.excerpt, "Earlier");
	assert.deepEqual(earlier.runs.map((r) => r.runId), ["pre"]);
});

test("active earlier runs are promoted once and stale runs are not", () => {
	const nodes = layoutSessionRuns(
		[
			run("active", { startedAt: 1500, state: "running" }),
			run("stale", { startedAt: 1500, state: "running", stale: true }),
			run("done", { startedAt: 1500 }),
		],
		[U1, U2],
	);
	const direct = nodes.filter((n) => n.type === "run").map((n) => n.run.runId);
	assert.deepEqual(direct, ["active"]);
	const folders = nodes.find((n) => n.type === "turns").turns;
	const turn1 = folders.find((f) => f.boundary.excerpt === "first prompt");
	assert.deepEqual(
		turn1.runs.map((r) => r.runId).sort(),
		["done", "stale"],
	);
});

test("a new prompt moves the previous turn into its folder", () => {
	const finished = [run("a", { startedAt: 1500 }), run("b", { startedAt: 1600 })];
	const before = layoutSessionRuns(finished, [U1]);
	assert.ok(before.every((n) => n.type === "run"), "single turn lists directly");
	const after = layoutSessionRuns(
		[...finished, run("c", { startedAt: 2500 })],
		[U1, U2],
	);
	assert.deepEqual(
		after.filter((n) => n.type === "run").map((n) => n.run.runId),
		["c"],
	);
	const folders = after.find((n) => n.type === "turns").turns;
	assert.equal(folders.length, 1, "only the previous turn gets a folder");
	assert.equal(folders[0].boundary.excerpt, "first prompt");
	assert.deepEqual(folders[0].runs.map((r) => r.runId), ["b", "a"]);
});

test("nested children stay with their parent wherever it lands", () => {
	const child = run("kid", { startedAt: 1400 });
	const parent = { ...run("mom", { startedAt: 1500 }), children: [child] };
	const nodes = layoutSessionRuns([parent], [U1, U2]);
	const folders = nodes.find((n) => n.type === "turns").turns;
	assert.deepEqual(folders[0].runs.map((r) => r.runId), ["mom"]);
	assert.deepEqual(folders[0].runs[0].children.map((r) => r.runId), ["kid"]);
});

test("unreadable sessions list runs flat and newest first", () => {
	const nodes = layoutSessionRuns([run("a", { startedAt: 100 }), run("b", { startedAt: 200 })], undefined);
	assert.ok(nodes.every((n) => n.type === "run"));
	assert.deepEqual(nodes.map((n) => n.run.runId), ["b", "a"]);
});

test("no boundaries puts everything under Earlier", () => {
	const nodes = layoutSessionRuns([run("a", { startedAt: 100 })], []);
	assert.equal(nodes.length, 1);
	assert.equal(nodes[0].type, "turns");
	assert.equal(nodes[0].turns.length, 1);
	assert.equal(nodes[0].turns[0].boundary.excerpt, "Earlier");
});
