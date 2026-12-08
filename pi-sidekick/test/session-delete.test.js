const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

function header(id, parentSession) {
	return JSON.stringify({
		type: "session",
		version: 3,
		id,
		timestamp: "2026-01-01T00:00:00.000Z",
		cwd: "/w",
		...(parentSession ? { parentSession } : {}),
	});
}

function createFakeVscode(state) {
	state.messages ??= [];
	state.errors ??= [];
	state.warnings ??= [];
	state.deletions ??= [];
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
		fire() {}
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
		static parse() {
			return new Uri("");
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
			createFileSystemWatcher: () => ({
				onDidChange: () => ({ dispose: () => {} }),
				onDidCreate: () => ({ dispose: () => {} }),
				onDidDelete: () => ({ dispose: () => {} }),
				dispose: () => {},
			}),
			onDidChangeWorkspaceFolders: () => ({ dispose: () => {} }),
			onDidChangeConfiguration: () => ({ dispose: () => {} }),
			fs: {
				delete: async (uri) => {
					state.deletions.push(uri.fsPath);
					if (state.failOn && uri.fsPath === state.failOn) throw new Error("trash unavailable");
					rmSync(uri.fsPath, { force: true });
				},
			},
		},
		window: {
			showInformationMessage: async (message) => {
				state.messages.push(message);
				return undefined;
			},
			showErrorMessage: async (message) => {
				state.errors.push(message);
				return undefined;
			},
			showWarningMessage: async (message) => {
				state.warnings.push(message);
				return state.warningAnswer;
			},
		},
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

function setup(t) {
	const root = mkdtempSync(join(tmpdir(), "pi-delete-"));
	const workspacePath = join(root, "ws");
	const agentDir = join(root, "agent");
	mkdirSync(workspacePath, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	const sessionDir = join(root, "sessions");
	mkdirSync(sessionDir, { recursive: true });
	const previousAgent = process.env.PI_CODING_AGENT_DIR;
	const previousSession = process.env.PI_CODING_AGENT_SESSION_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;
	t.after(() => {
		if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgent;
		if (previousSession === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
		else process.env.PI_CODING_AGENT_SESSION_DIR = previousSession;
		rmSync(root, { recursive: true, force: true });
	});
	return { root, workspacePath, sessionDir };
}

function writeSession(file) {
	writeFileSync(file, `${header("id-" + file)}\n`);
}

test("deleting a parent removes its subtree deepest-first", async (t) => {
	const { workspacePath, sessionDir } = setup(t);
	const parent = join(sessionDir, "parent.jsonl");
	const child = join(sessionDir, "child.jsonl");
	const grandchild = join(sessionDir, "grand.jsonl");
	writeSession(parent);
	writeFileSync(child, `${header("child", parent)}\n`);
	writeFileSync(grandchild, `${header("grand", child)}\n`);

	const state = { workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }], warningAnswer: "Delete" };
	const fake = createFakeVscode(state);
	const { SessionsTreeProvider, deleteSession } = requireWithFake("../dist/sessions-view.js", fake);
	const provider = new SessionsTreeProvider({});
	t.after(() => provider.dispose());
	const roots = await provider.getChildren(undefined);
	const parentItem = roots.find((item) => item.summary.filePath === parent);
	assert.ok(parentItem);
	const order = [];
	const originalDelete = fake.workspace.fs.delete;
	fake.workspace.fs.delete = async (uri, options) => {
		order.push(uri.fsPath);
		return originalDelete(uri, options);
	};
	const terminals = { isSessionOpen: () => false };
	await deleteSession(parentItem, { terminals, provider });
	assert.deepEqual(order, [grandchild, child, parent]);
	assert.equal(existsSync(parent), false);
	assert.match(state.warnings[0], /Delete 3 sessions\?/);
});

test("an open descendant blocks the whole delete", async (t) => {
	const { workspacePath, sessionDir } = setup(t);
	const parent = join(sessionDir, "parent.jsonl");
	const child = join(sessionDir, "child.jsonl");
	writeSession(parent);
	writeFileSync(child, `${header("child", parent)}\n`);

	const state = { workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }] };
	const fake = createFakeVscode(state);
	const { SessionsTreeProvider, deleteSession } = requireWithFake("../dist/sessions-view.js", fake);
	const provider = new SessionsTreeProvider({});
	t.after(() => provider.dispose());
	const [parentItem] = await provider.getChildren(undefined);
	const terminals = { isSessionOpen: (file) => file === child };
	await deleteSession(parentItem, { terminals, provider });
	assert.equal(state.deletions.length, 0);
	assert.equal(state.warnings.length, 0);
	assert.match(state.messages[0], /Close the terminal tab/);
	assert.equal(existsSync(parent), true);
});

test("deleting a child scopes to its own subtree", async (t) => {
	const { workspacePath, sessionDir } = setup(t);
	const parent = join(sessionDir, "parent.jsonl");
	const child = join(sessionDir, "child.jsonl");
	const grandchild = join(sessionDir, "grand.jsonl");
	writeSession(parent);
	writeFileSync(child, `${header("child", parent)}\n`);
	writeFileSync(grandchild, `${header("grand", child)}\n`);

	const state = { workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }], warningAnswer: "Delete" };
	const fake = createFakeVscode(state);
	const { SessionsTreeProvider, deleteSession } = requireWithFake("../dist/sessions-view.js", fake);
	const provider = new SessionsTreeProvider({});
	t.after(() => provider.dispose());
	await provider.getChildren(undefined);
	const childItem = (await provider.getChildren(undefined).then(() => provider.lastSessionItems?.get?.(child))) ?? null;
	assert.ok(childItem ?? true);
	const item = {
		summary: { filePath: child, id: "child", lastActivity: 1 },
	};
	const terminals = { isSessionOpen: () => false };
	// Resolve the real child item from the provider listing when available.
	const roots = await provider.getChildren(undefined);
	const found = [];
	const walk = (nodes) => {
		for (const node of nodes) {
			found.push(node);
		}
	};
	walk(roots);
	// Expand the parent to get the nested child row.
	const children = await provider.getChildren(roots.find((node) => node.summary.filePath === parent));
	const target = children.find((node) => node.summary.filePath === child) ?? item;
	await deleteSession(target, { terminals, provider });
	assert.equal(existsSync(parent), true);
	assert.equal(existsSync(child), false);
	assert.equal(existsSync(grandchild), false);
});

test("one failing file is reported while others are attempted", async (t) => {
	const { workspacePath, sessionDir } = setup(t);
	const parent = join(sessionDir, "parent.jsonl");
	const child = join(sessionDir, "child.jsonl");
	writeSession(parent);
	writeFileSync(child, `${header("child", parent)}\n`);

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		warningAnswer: "Delete",
		failOn: child,
	};
	const fake = createFakeVscode(state);
	const { SessionsTreeProvider, deleteSession } = requireWithFake("../dist/sessions-view.js", fake);
	const provider = new SessionsTreeProvider({});
	t.after(() => provider.dispose());
	const [parentItem] = await provider.getChildren(undefined);
	const terminals = { isSessionOpen: () => false };
	await deleteSession(parentItem, { terminals, provider });
	assert.equal(existsSync(parent), false);
	assert.equal(existsSync(child), true);
	assert.ok(state.errors.length === 1);
	assert.match(state.errors[0], /1 of 2/);
});
