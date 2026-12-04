// Merged Sessions+subagents tests: expandable sessions with runs as children,
// turn folders, targeted refresh on run changes, and polling only while visible.
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

function createFakeVscode(state) {
	state.watchers = state.watchers ?? [];
	state.fired = state.fired ?? [];
	class EventEmitter {
		constructor() {
			this.listeners = [];
		}
		get event() {
			return (listener) => {
				this.listeners.push(listener);
				return { dispose: () => {} };
			};
		}
		fire(value) {
			state.fired.push(value === undefined ? "<root>" : value);
			for (const listener of this.listeners) listener(value);
		}
		dispose() {}
	}
	class TreeItem {
		constructor(label, collapsibleState) {
			this.label = label;
			this.collapsibleState = collapsibleState;
		}
	}
	class ThemeIcon {
		constructor(id) {
			this.id = id;
		}
	}
	class Uri {
		constructor(fsPath) {
			this.fsPath = fsPath;
		}
		static file(fsPath) {
			return new Uri(fsPath);
		}
	}
	class RelativePattern {
		constructor(base, pattern) {
			this.base = base;
			this.pattern = pattern;
		}
	}
	return {
		EventEmitter,
		TreeItem,
		ThemeIcon,
		Uri,
		RelativePattern,
		TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
		workspace: {
			workspaceFolders: state.workspaceFolders,
			getConfiguration: () => ({ get: (_key, fallback) => fallback }),
			createFileSystemWatcher: (glob) => {
				const handlers = { change: [], create: [], delete: [] };
				const watcher = {
					glob,
					onDidChange: (handler) => {
						handlers.change.push(handler);
						return { dispose: () => {} };
					},
					onDidCreate: (handler) => {
						handlers.create.push(handler);
						return { dispose: () => {} };
					},
					onDidDelete: (handler) => {
						handlers.delete.push(handler);
						return { dispose: () => {} };
					},
					dispose: () => {},
					fireChange: () => {
						for (const handler of handlers.change) handler({});
					},
				};
				state.watchers.push(watcher);
				return watcher;
			},
			onDidChangeWorkspaceFolders: () => ({ dispose: () => {} }),
			onDidChangeConfiguration: () => ({ dispose: () => {} }),
		},
		window: {},
		commands: { registerCommand: () => ({ dispose: () => {} }), executeCommand: async () => {} },
	};
}

function requireWithFake(request, fake) {
	const originalLoad = Module._load;
	Module._load = function (moduleName, parent, isMain) {
		if (moduleName === "vscode") return fake;
		return originalLoad.call(this, moduleName, parent, isMain);
	};
	try {
		for (const key of Object.keys(require.cache)) {
			if (key.includes("/dist/")) delete require.cache[key];
		}
		return require(request);
	} finally {
		Module._load = originalLoad;
	}
}

function writeSessionFile(dir, name, userMessages) {
	const lines = [
		JSON.stringify({ type: "session", version: 3, id: "abc", timestamp: "2026-11-30T12:00:00.000Z", cwd: "/ws" }),
		...userMessages.map((text, i) =>
			JSON.stringify({ type: "message", timestamp: `2026-11-30T12:0${i}:00.000Z`, message: { role: "user", content: text } }),
		),
		JSON.stringify({ type: "session_info", name: "test-session" }),
	];
	const filePath = join(dir, name);
	writeFileSync(filePath, lines.join("\n") + "\n");
	return filePath;
}

function writeRun(root, run) {
	const dir = join(root, run.runId);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "status.json"),
		JSON.stringify({
			runId: run.runId,
			sessionId: run.sessionFile,
			state: run.state ?? "complete",
			startedAt: run.startedAt ?? 1000,
			agent: run.agent ?? "scout",
			...(run.parentRunId ? { parentRunId: run.parentRunId } : {}),
			...(run.pid !== undefined ? { pid: run.pid } : {}),
			steps: [],
		}),
	);
}

/**
 * Mirrors activation.test.js: point pi's agent dir at a scratch root so
 * session discovery and run discovery both hit real fixture files.
 */
function setup(t, { messages = ["do thing"] } = {}) {
	const root = mkdtempSync(join(tmpdir(), "pi-subagents-merged-"));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const workspacePath = join(root, "ws");
	mkdirSync(workspacePath, { recursive: true });
	const { getWorkspaceSessionDir } = require("../dist/pi/paths.js");
	const sessionDir = getWorkspaceSessionDir({ cwd: workspacePath });
	mkdirSync(sessionDir, { recursive: true });
	const sessionFile = writeSessionFile(sessionDir, "s.jsonl", messages);
	const runRoot = join(root, "runs", "pi-subagents-test", "async-subagent-runs");
	mkdirSync(runRoot, { recursive: true });

	const state = { workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }] };
	const fake = createFakeVscode(state);
	const { SessionsTreeProvider } = requireWithFake("../dist/sessions-view.js", fake);
	const provider = new SessionsTreeProvider({
		findRoots: () => [runRoot],
		debounceMs: 5,
		pollIntervalMs: 10,
	});
	t.after(() => {
		provider.dispose();
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});
	return { state, provider, runRoot, sessionFile, workspacePath };
}

test("sessions with runs expand; sessions without runs do not", async (t) => {
	const { provider, runRoot, sessionFile } = setup(t);
	writeRun(runRoot, { runId: "r1", sessionFile });
	const roots = await provider.getChildren(undefined);
	assert.equal(roots.length, 1);
	assert.equal(roots[0].collapsibleState, 1, "session with runs expands");

	const empty = setup(t, { messages: ["other"] });
	const flat = await empty.provider.getChildren(undefined);
	assert.equal(flat.length, 1);
	assert.equal(flat[0].collapsibleState, 0, "session without runs stays flat");
});

test("expanding shows current runs, Earlier turns, and nested children", async (t) => {
	const { provider, runRoot, sessionFile } = setup(t, { messages: ["first task", "second task"] });
	// Turn 1 runs (before 12:01), turn 2 run (after), plus a nested child.
	writeRun(runRoot, { runId: "old-done", sessionFile, startedAt: new Date("2026-11-30T12:00:30Z").getTime() });
	writeRun(runRoot, { runId: "new-done", sessionFile, startedAt: new Date("2026-11-30T12:01:30Z").getTime() });
	writeRun(runRoot, { runId: "kid", sessionFile, startedAt: new Date("2026-11-30T12:01:40Z").getTime(), parentRunId: "new-done" });

	const top = await provider.getChildren(undefined);
	const session = top.find((row) => row.summary && row.summary.filePath === sessionFile);
	assert.ok(session, "session row present");
	const kids = await provider.getChildren(session);
	const direct = kids.filter((k) => k.contextValue === "piSubagentRun");
	assert.deepEqual(direct.map((k) => k.run.runId), ["new-done"]);
	const earlier = kids.find((k) => k.label === "Earlier turns");
	assert.ok(earlier, "Earlier turns folder present");
	const turnFolders = await provider.getChildren(earlier);
	assert.ok(turnFolders.length >= 1, "turn folders nested inside");
	const firstTurnKids = await provider.getChildren(turnFolders[0]);
	assert.ok(firstTurnKids.length > 0, "turn folder holds runs");
	const nested = await provider.getChildren(direct.find((k) => k.run.runId === "new-done"));
	assert.deepEqual(nested.map((k) => k.run.runId), ["kid"], "nested child under its parent");
});

test("run folder changes refresh only the owning session", async (t) => {
	const { state, provider, sessionFile, runRoot } = setup(t, { messages: ["task one"] });
	writeRun(runRoot, { runId: "r1", sessionFile });
	await provider.getChildren(undefined);
	state.fired.length = 0;
	const watcher = state.watchers.find((w) => w.glob && w.glob.pattern === "*/status.json");
	assert.ok(watcher, "run watcher registered");
	writeRun(runRoot, { runId: "r2", sessionFile });
	watcher.fireChange();
	await new Promise((resolve) => setTimeout(resolve, 80));
	assert.ok(state.fired.length > 0, "a refresh fired");
	assert.ok(state.fired.every((f) => f !== "<root>"), "refresh was targeted, not a full rebuild");
});

test("a session gaining its first run triggers a full refresh", async (t) => {
	const { state, provider, sessionFile, runRoot } = setup(t, { messages: ["task one"] });
	await provider.getChildren(undefined);
	// A full initial refresh fires the root change; clear and watch for the next one.
	state.fired.length = 0;
	writeRun(runRoot, { runId: "r1", sessionFile });
	const watcher = state.watchers.find((w) => w.glob && w.glob.pattern === "*/status.json");
	watcher.fireChange();
	await new Promise((resolve) => setTimeout(resolve, 80));
	assert.ok(state.fired.includes("<root>"), "structural change refreshes the whole tree");
});

test("polling runs only while visible and a run is active", async (t) => {
	const { state, provider, sessionFile, runRoot } = setup(t, { messages: ["task one"] });
	writeRun(runRoot, { runId: "r1", sessionFile, state: "running", pid: 2147483647 - 1 });
	// Use a live pid so the run counts as active rather than stale.
	const { discoverRuns, createRunCache } = require("../dist/pi/subagent-runs.js");
	void discoverRuns;
	void createRunCache;
	await provider.getChildren(undefined);
	const before = state.fired.length;
	provider.setVisible(true);
	await new Promise((resolve) => setTimeout(resolve, 80));
	assert.ok(state.fired.length > before, "polling refreshes while visible with an active run");
	provider.setVisible(false);
	const frozen = state.fired.length;
	await new Promise((resolve) => setTimeout(resolve, 60));
	assert.equal(state.fired.length, frozen, "polling stops when hidden");
});

test("no folder means no rows and no run watchers", async (t) => {
	const state = { workspaceFolders: [] };
	const fake = createFakeVscode(state);
	const { SessionsTreeProvider } = requireWithFake("../dist/sessions-view.js", fake);
	const provider = new SessionsTreeProvider({});
	t.after(() => provider.dispose());
	assert.deepEqual(await provider.getChildren(undefined), []);
	assert.equal(
		state.watchers.filter((w) => w.glob && w.glob.pattern === "*/status.json").length,
		0,
		"no run watchers without a folder",
	);
});

test("an unreadable session file lists its runs flat", async (t) => {
	const { provider, sessionFile, runRoot } = setup(t, { messages: ["task one"] });
	writeRun(runRoot, { runId: "r1", sessionFile, startedAt: 2000 });
	writeRun(runRoot, { runId: "r2", sessionFile, startedAt: 1000 });
	const top = await provider.getChildren(undefined);
	assert.equal(top.length, 1);
	// Remove read permission so turn parsing fails but run files still read.
	const { chmodSync } = require("node:fs");
	chmodSync(sessionFile, 0o000);
	try {
		const kids = await provider.getChildren(top[0]);
		assert.ok(kids.length >= 2, "runs listed directly without turn folders");
		assert.ok(kids.every((k) => k.contextValue === "piSubagentRun"), "flat run rows only");
	} finally {
		chmodSync(sessionFile, 0o644);
	}
});
