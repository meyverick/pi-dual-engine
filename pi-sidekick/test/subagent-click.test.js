// Run-row click test (focus-open-session 1.1): the row's command arguments
// (a plain run object) must open the output when sent through the registered
// `pi.subagents.open` handler, not only the tree item the context menu sends.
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
	state.terminals ??= [];
	state.sentText ??= [];
	state.views ??= [];
	state.commands ??= new Map();
	state.openedUris ??= [];
	state.shownDocuments ??= [];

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
			fs: {
				delete: async () => {},
			},
			getConfiguration: () => ({ get: (_key, fallback) => fallback }),
			createFileSystemWatcher: () => ({
				onDidChange: () => ({ dispose: () => {} }),
				onDidCreate: () => ({ dispose: () => {} }),
				onDidDelete: () => ({ dispose: () => {} }),
				dispose: () => {},
			}),
			onDidChangeWorkspaceFolders: () => ({ dispose: () => {} }),
			registerTextDocumentContentProvider: () => ({ dispose: () => {} }),
			onDidChangeConfiguration: () => ({ dispose: () => {} }),
			openTextDocument: async (uri) => {
				state.openedUris.push(uri);
				return { uri };
			},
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
				state.terminals.push(options);
				return { show: () => {}, sendText: (text) => state.sentText.push(text) };
			},
			showInformationMessage: async (message) => {
				state.messages.push(message);
				return undefined;
			},
			showErrorMessage: async (message) => {
				state.errors.push(message);
				return undefined;
			},
			showWarningMessage: async () => undefined,
			showQuickPick: async (items) => items[0],
			showInputBox: async () => undefined,
			withProgress: async (_options, task) => task({ report: () => {} }, { isCancellationRequested: false }),
			showTextDocument: async (document) => {
				state.shownDocuments.push(document);
				return document;
			},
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

function runWithOutput(outputPath) {
	return {
		runId: "click-run-1",
		sessionFile: "/sessions/s.jsonl",
		agent: "scout",
		state: "complete",
		startedAt: 1000,
		children: [],
		stale: false,
		outputPath,
	};
}

test("clicking a run row opens its recorded output through the registered handler", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-click-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const outputPath = join(root, "out.log");
	writeFileSync(outputPath, "hello from the run\n");

	const state = { workspaceFolders: [], views: [], commands: new Map() };
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	extension.activate(makeContext(root));

	const rows = require("../dist/subagent-rows.js");
	const item = new rows.SubagentRunItem(runWithOutput(outputPath));
	assert.equal(item.command.command, "pi.subagents.open");
	assert.equal(item.command.arguments.length, 1);

	const handler = state.commands.get("pi.subagents.open");
	// The click sends the row's plain run object, not the tree item.
	await handler(...item.command.arguments);

	assert.equal(state.openedUris.length, 1, "the output document must open");
	assert.equal(state.shownDocuments.length, 1, "the output document must be shown");
	assert.deepEqual(state.messages, []);
});

test("the context-menu form still opens, and a run without output shows a message", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-click-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const outputPath = join(root, "out.log");
	writeFileSync(outputPath, "hello again\n");

	const state = { workspaceFolders: [], views: [], commands: new Map() };
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	extension.activate(makeContext(root));

	const rows = require("../dist/subagent-rows.js");
	const handler = state.commands.get("pi.subagents.open");

	await handler(new rows.SubagentRunItem(runWithOutput(outputPath)));
	assert.equal(state.openedUris.length, 1, "context-menu form must keep working");
	assert.equal(state.shownDocuments.length, 1);

	state.openedUris.length = 0;
	state.shownDocuments.length = 0;
	const withoutOutput = runWithOutput(undefined);
	await handler(withoutOutput);
	assert.equal(state.openedUris.length, 0, "nothing opens without recorded output");
	assert.equal(state.shownDocuments.length, 0);
	assert.deepEqual(state.messages, ["This run has no recorded output."]);
});
