const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require("node:fs");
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
	state.watchers ??= [];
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

function setup(t) {
	const root = mkdtempSync(join(tmpdir(), "pi-linked-view-"));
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

test("child sessions nest with viewer commands and orphans stay visible", async (t) => {
	const { workspacePath, sessionDir } = setup(t);
	const parent = join(sessionDir, "parent.jsonl");
	const child = join(sessionDir, "child.jsonl");
	const orphan = join(sessionDir, "orphan.jsonl");
	writeFileSync(parent, `${header("parent")}\n`);
	writeFileSync(child, `${header("child", parent)}\n`);
	writeFileSync(orphan, `${header("orphan", join(sessionDir, "missing.jsonl"))}\n`);

	const state = { workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }] };
	const fake = createFakeVscode(state);
	const { SessionsTreeProvider } = requireWithFake("../dist/sessions-view.js", fake);
	const provider = new SessionsTreeProvider({ findRoots: () => [], listRuns: () => [] });
	t.after(() => provider.dispose());

	const roots = await provider.getChildren(undefined);
	const paths = roots.map((item) => item.summary.filePath);
	assert.ok(paths.includes(parent), "parent at top level");
	assert.ok(paths.includes(orphan), "orphan stays at top level");
	assert.ok(!paths.includes(child), "child nests under its parent");

	const parentItem = roots.find((item) => item.summary.filePath === parent);
	assert.equal(parentItem.command.command, "pi.session.open");
	const expanded = await provider.getChildren(parentItem);
	const nested = expanded.find((item) => item.summary?.filePath === child);
	assert.ok(nested, "child row under parent");
	assert.equal(nested.command.command, "pi.session.view");

	const orphanItem = roots.find((item) => item.summary.filePath === orphan);
	assert.match(orphanItem.description, /orphan/);
	assert.equal(orphanItem.command.command, "pi.session.view");
});
