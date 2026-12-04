// Session activation tests (focus-open-session 2.2): `pi.session.open` focuses
// an already open terminal instead of duplicating it, while `pi.session.new`
// always opens a new terminal.
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { mkdtempSync, writeFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

function createFakeVscode(state) {
	state.watchers ??= [];
	state.messages ??= [];
	state.errors ??= [];
	state.created ??= [];
	state.terminalObjects ??= [];
	state.sentText ??= [];
	state.views ??= [];
	state.commands ??= new Map();

	class EventEmitter {
		constructor() {
			this.listeners = [];
			this.event = (listener) => {
				this.listeners.push(listener);
				return { dispose: () => {} };
			};
		}
		fire(value) {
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
		static parse(value) {
			const queryIndex = value.indexOf("?");
			return {
				toString: () => value,
				query: queryIndex === -1 ? "" : value.slice(queryIndex + 1),
			};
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
		TerminalLocation: { Panel: 1, Editor: 2 },
		ProgressLocation: { Notification: 15 },
		workspace: {
			workspaceFolders: state.workspaceFolders,
			fs: { delete: async () => {} },
			getConfiguration: (section) => ({
				get: (key, fallback) => (section === "pi" && key === "executablePath" ? state.executablePath ?? fallback : fallback),
			}),
			createFileSystemWatcher: () => ({
				onDidChange: () => ({ dispose: () => {} }),
				onDidCreate: () => ({ dispose: () => {} }),
				onDidDelete: () => ({ dispose: () => {} }),
				dispose: () => {},
			}),
			onDidChangeWorkspaceFolders: () => ({ dispose: () => {} }),
			registerTextDocumentContentProvider: () => ({ dispose: () => {} }),
			onDidChangeConfiguration: () => ({ dispose: () => {} }),
			openTextDocument: async (uri) => ({ uri }),
		},
		window: {
			createTreeView: (id, options) => {
				const view = { id, options };
				state.views.push(view);
				return {
					onDidChangeVisibility: () => ({ dispose: () => {} }),
					dispose: () => {},
				};
			},
			onDidCloseTerminal: () => ({ dispose: () => {} }),
			terminals: [],
			createTerminal: (options) => {
				state.created.push(options);
				const terminal = {
					creationOptions: options,
					exitStatus: undefined,
					showCalls: [],
					show(preserveFocus) {
						terminal.showCalls.push(preserveFocus);
					},
					sendText: (text) => state.sentText.push(text),
				};
				state.terminalObjects.push(terminal);
				return terminal;
			},
			showInformationMessage: async () => undefined,
			showErrorMessage: async (message) => {
				state.errors.push(message);
				return undefined;
			},
			showWarningMessage: async () => undefined,
			showQuickPick: async (items) => items[0],
			showInputBox: async () => undefined,
			withProgress: async (_options, task) => task({ report: () => {} }, { isCancellationRequested: false }),
			showTextDocument: async (document) => document,
		},
		commands: {
			registerCommand: (id, handler) => {
				state.commands.set(id, handler);
				return { dispose: () => {} };
			},
			executeCommand: async () => undefined,
		},
	};
}

function loadExtensionWith(fake) {
	const originalLoad = Module._load;
	Module._load = function (request, parent, isMain) {
		if (request === "vscode") return fake;
		return originalLoad.call(this, request, parent, isMain);
	};
	try {
		for (const key of Object.keys(require.cache)) {
			if (key.includes("/dist/")) delete require.cache[key];
		}
		return require("../dist/extension.js");
	} finally {
		Module._load = originalLoad;
	}
}

function makeContext(root) {
	return {
		subscriptions: [],
		globalStorageUri: { fsPath: join(root, "global") },
		extensionUri: { fsPath: join(root, "extension") },
		globalState: {
			values: new Map(),
			get(key) {
				return this.values.get(key);
			},
			update(key, value) {
				this.values.set(key, value);
				return Promise.resolve();
			},
		},
	};
}

function stubUpdates() {
	return {
		onDidChange: () => ({ dispose: () => {} }),
		ensureChecked: () => {},
		invalidate: () => {},
		dispose: () => {},
	};
}

function setup(t) {
	const root = mkdtempSync(join(tmpdir(), "pi-session-focus-"));
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-session-focus-ws-"));
	const fakeBinary = join(root, "pi");
	writeFileSync(fakeBinary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	t.after(() => {
		rmSync(root, { recursive: true, force: true });
		rmSync(workspacePath, { recursive: true, force: true });
	});
	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: fakeBinary,
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	extension.activate(makeContext(root), { updates: stubUpdates() });
	return { state, workspacePath };
}

test("a second activation focuses the terminal instead of opening another", async (t) => {
	const { state, workspacePath } = setup(t);
	const open = state.commands.get("pi.session.open");
	await open({ filePath: "/tmp/s.jsonl", label: "s", cwd: workspacePath });
	assert.equal(state.created.length, 1);
	state.terminalObjects[0].showCalls.length = 0;
	await open({ filePath: "/tmp/s.jsonl", label: "s", cwd: workspacePath });
	assert.equal(state.created.length, 1, "no duplicate terminal for an open session");
	assert.deepEqual(state.terminalObjects[0].showCalls, [false], "the running terminal is focused");
	assert.deepEqual(state.errors, []);
});

test("activation after the process exited opens a new terminal", async (t) => {
	const { state, workspacePath } = setup(t);
	const open = state.commands.get("pi.session.open");
	await open({ filePath: "/tmp/s.jsonl", label: "s", cwd: workspacePath });
	state.terminalObjects[0].exitStatus = { code: 0 };
	await open({ filePath: "/tmp/s.jsonl", label: "s", cwd: workspacePath });
	assert.equal(state.created.length, 2, "an exited tab opens a fresh terminal");
	assert.deepEqual(state.errors, []);
});

test("starting a new session always opens a new terminal", async (t) => {
	const { state } = setup(t);
	const create = state.commands.get("pi.session.new");
	await create();
	await create();
	assert.equal(state.created.length, 2, "the + button never reuses a terminal");
	assert.deepEqual(state.errors, []);
});
