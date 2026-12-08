// Terminal focus tests (focus-open-session 2.1): focusSession and openOrFocus
// against a fake vscode API, covering switched sessions, reloads, exited
// processes, duplicate tabs, quick double activation, and new sessions.
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

function createFakeVscode(state) {
	state.created ??= [];
	state.windowTerminals ??= [];
	state.messages ??= [];
	return {
		ThemeIcon: class {
			constructor(id) {
				this.id = id;
			}
		},
		TerminalLocation: { Panel: 1, Editor: 2 },
		workspace: {
			getConfiguration: () => ({ get: (_key, fallback) => fallback }),
		},
		window: {
			terminals: state.windowTerminals,
			onDidCloseTerminal: () => ({ dispose: () => {} }),
			showInformationMessage: async (message) => {
				state.messages.push(message);
				return undefined;
			},
			createTerminal: (options) => {
				state.created.push(options);
				const terminal = {
					creationOptions: options,
					exitStatus: undefined,
					showCalls: [],
					show(preserveFocus) {
						terminal.showCalls.push(preserveFocus);
					},
					sendText: () => {},
				};
				state.windowTerminals.push(terminal);
				return terminal;
			},
		},
	};
}

function requireWithFake(request, fake) {
	const originalLoad = Module._load;
	Module._load = function (moduleRequest, parent, isMain) {
		if (moduleRequest === "vscode") return fake;
		return originalLoad.call(this, moduleRequest, parent, isMain);
	};
	try {
		delete require.cache[require.resolve(request)];
		return require(request);
	} finally {
		Module._load = originalLoad;
	}
}

function setup(t, resolver) {
	const root = mkdtempSync(join(tmpdir(), "pi-focus-"));
	const identityDir = join(root, "identity");
	mkdirSync(identityDir, { recursive: true });
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const state = {};
	const fake = createFakeVscode(state);
	const { SessionTerminalManager } = requireWithFake("../dist/terminal-manager.js", fake);
	const manager = new SessionTerminalManager(resolver ?? { resolve: async () => "/fake/pi" }, identityDir, "/fake/bridge.js");
	t.after(() => manager.dispose());
	return { state, manager, identityDir };
}

function terminalIdOf(state, index = 0) {
	return state.created[index].env.PI_VSCODE_TERMINAL_ID;
}

function writeReport(identityDir, terminalId, sessionFile) {
	writeFileSync(
		join(identityDir, `${terminalId}.json`),
		JSON.stringify({ terminalId, sessionFile, reason: "test", updatedAt: new Date().toISOString() }),
	);
}

test("an open session is focused and no terminal is created", async (t) => {
	const { state, manager } = setup(t);
	await manager.open({ cwd: "/w", label: "s1", sessionFile: "/s1.jsonl" });
	assert.equal(state.created.length, 1);
	state.windowTerminals[0].showCalls.length = 0;
	await manager.openOrFocus({ cwd: "/w", label: "s1", sessionFile: "/s1.jsonl" });
	assert.equal(state.created.length, 1, "no new terminal for an open session");
	assert.deepEqual(state.windowTerminals[0].showCalls, [false], "the running terminal is focused");
});

test("a terminal whose process exited opens a new terminal", async (t) => {
	const { state, manager } = setup(t);
	await manager.open({ cwd: "/w", label: "s1", sessionFile: "/s1.jsonl" });
	state.windowTerminals[0].exitStatus = { code: 0 };
	await manager.openOrFocus({ cwd: "/w", label: "s1", sessionFile: "/s1.jsonl" });
	assert.equal(state.created.length, 2, "an exited tab does not count as open");
});

test("a session switched inside a terminal matches the new session, not the old", async (t) => {
	const { state, manager, identityDir } = setup(t);
	await manager.open({ cwd: "/w", label: "s1", sessionFile: "/s1.jsonl" });
	writeReport(identityDir, terminalIdOf(state), "/s2.jsonl");

	const before = state.created.length;
	await manager.openOrFocus({ cwd: "/w", label: "s2", sessionFile: "/s2.jsonl" });
	assert.equal(state.created.length, before, "the switched terminal is focused");
	assert.deepEqual(state.windowTerminals[0].showCalls.at(-1), false);

	await manager.openOrFocus({ cwd: "/w", label: "s1", sessionFile: "/s1.jsonl" });
	assert.equal(state.created.length, before + 1, "the session it left opens a new terminal");
});

test("a terminal restored after a reload is focused", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-focus-"));
	const identityDir = join(root, "identity");
	mkdirSync(identityDir, { recursive: true });
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const state = {};
	const fake = createFakeVscode(state);
	const { SessionTerminalManager } = requireWithFake("../dist/terminal-manager.js", fake);
	const first = new SessionTerminalManager({ resolve: async () => "/fake/pi" }, identityDir, "/fake/bridge.js");
	await first.open({ cwd: "/w", label: "s1", sessionFile: "/s1.jsonl" });
	writeReport(identityDir, terminalIdOf(state), "/s1.jsonl");
	first.dispose();

	const second = new SessionTerminalManager({ resolve: async () => "/fake/pi" }, identityDir, "/fake/bridge.js");
	t.after(() => second.dispose());
	const created = state.created.length;
	const focused = await second.openOrFocus({ cwd: "/w", label: "s1", sessionFile: "/s1.jsonl" }).then(
		() => true,
		() => false,
	);
	assert.equal(focused, true);
	assert.equal(state.created.length, created, "the restored terminal is focused, not replaced");
	assert.ok(state.windowTerminals[0].showCalls.length >= 1);
});

test("two quick activations create one terminal", async (t) => {
	const delayed = { resolve: () => new Promise((resolve) => setTimeout(() => resolve("/fake/pi"), 20)) };
	const { state, manager } = setup(t, delayed);
	const first = manager.openOrFocus({ cwd: "/w", label: "s1", sessionFile: "/s1.jsonl" });
	const second = manager.openOrFocus({ cwd: "/w", label: "s1", sessionFile: "/s1.jsonl" });
	await Promise.all([first, second]);
	assert.equal(state.created.length, 1, "in-flight opens are shared");
});

test("two terminals on one session focus the first", async (t) => {
	const { state, manager } = setup(t);
	await manager.open({ cwd: "/w", label: "s1", sessionFile: "/s1.jsonl" });
	await manager.open({ cwd: "/w", label: "s1", sessionFile: "/s1.jsonl" });
	assert.equal(state.created.length, 2);
	state.windowTerminals[0].showCalls.length = 0;
	state.windowTerminals[1].showCalls.length = 0;
	await manager.openOrFocus({ cwd: "/w", label: "s1", sessionFile: "/s1.jsonl" });
	assert.equal(state.created.length, 2, "no third terminal");
	assert.equal(state.windowTerminals[0].showCalls.length, 1, "the oldest terminal is focused");
	assert.equal(state.windowTerminals[1].showCalls.length, 0);
});

test("open without a session file always creates", async (t) => {
	const { state, manager } = setup(t);
	await manager.openOrFocus({ cwd: "/w", label: "new session" });
	await manager.openOrFocus({ cwd: "/w", label: "new session" });
	assert.equal(state.created.length, 2, "new sessions never reuse a terminal");
});

test("the same mode focuses without a message", async (t) => {
	const { state, manager } = setup(t);
	await manager.open({ cwd: "/w", label: "s1", sessionFile: "/s1.jsonl", lead: true });
	assert.deepEqual(state.created[0].shellArgs.slice(0, 3), ["--session", "/s1.jsonl", "--lead"]);
	state.windowTerminals[0].showCalls.length = 0;
	await manager.openOrFocus({ cwd: "/w", label: "s1", sessionFile: "/s1.jsonl", lead: true });
	assert.equal(state.created.length, 1, "no second terminal");
	assert.deepEqual(state.windowTerminals[0].showCalls, [false], "the running terminal is focused");
	assert.deepEqual(state.messages, [], "the same mode needs no explanation");
});

test("a different mode focuses the one terminal and explains why", async (t) => {
	const { state, manager } = setup(t);
	await manager.open({ cwd: "/w", label: "s1", sessionFile: "/s1.jsonl" });
	state.windowTerminals[0].showCalls.length = 0;
	await manager.openOrFocus({ cwd: "/w", label: "s1", sessionFile: "/s1.jsonl", lead: true });
	assert.equal(state.created.length, 1, "one session file keeps one terminal");
	assert.deepEqual(state.windowTerminals[0].showCalls, [false], "the running terminal is focused");
	assert.equal(state.messages.length, 1);
	assert.match(state.messages[0], /already open as a plain session/);
	assert.match(state.messages[0], /close its terminal/i);
});

test("two quick lead activations create one lead terminal", async (t) => {
	const delayed = { resolve: () => new Promise((resolve) => setTimeout(() => resolve("/fake/pi"), 20)) };
	const { state, manager } = setup(t, delayed);
	const first = manager.openOrFocus({ cwd: "/w", label: "s1", sessionFile: "/s1.jsonl", lead: true });
	const second = manager.openOrFocus({ cwd: "/w", label: "s1", sessionFile: "/s1.jsonl", lead: true });
	await Promise.all([first, second]);
	assert.equal(state.created.length, 1, "in-flight opens are shared");
	assert.ok(state.created[0].shellArgs.includes("--lead"));
	assert.deepEqual(state.messages, []);
});

test("a quick lead activation on an in-flight plain open explains the mode", async (t) => {
	const delayed = { resolve: () => new Promise((resolve) => setTimeout(() => resolve("/fake/pi"), 20)) };
	const { state, manager } = setup(t, delayed);
	const plain = manager.openOrFocus({ cwd: "/w", label: "s1", sessionFile: "/s1.jsonl" });
	const lead = manager.openOrFocus({ cwd: "/w", label: "s1", sessionFile: "/s1.jsonl", lead: true });
	await Promise.all([plain, lead]);
	assert.equal(state.created.length, 1, "the second activation must not open a second terminal");
	assert.equal(state.messages.length, 1, "the mode difference is explained");
	assert.match(state.messages[0], /already open as a plain session/);
});
