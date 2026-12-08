const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const { readSessionSummary } = require("../dist/pi/sessions.js");

/**
 * A real executable stub shared by every test that needs one. Tests declare
 * `executablePath: "/fake/pi"` to say "any working pi"; resolving that
 * marker here (instead of in each test) keeps the suite independent of
 * whether pi happens to be installed on the machine running the tests.
 * One tiny shell script per test process is left for the OS to clean.
 */
let sharedStubBinary;
function stubExecutable() {
	if (!sharedStubBinary) {
		sharedStubBinary = join(mkdtempSync(join(tmpdir(), "pi-fake-bin-")), "pi");
		writeFileSync(sharedStubBinary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	}
	return sharedStubBinary;
}

/**
 * Minimal stand-in for the VS Code API. It covers exactly what activate() and
 * the tree providers touch, so wiring mistakes fail here instead of at runtime.
 */
function createFakeVscode(state) {
	if (state.executablePath === "/fake/pi") state.executablePath = stubExecutable();
	state.watchers ??= [];
	state.inputBoxes ??= [];
	state.messages ??= [];
	state.errors ??= [];
	state.warnings ??= [];
	state.terminals ??= [];
	state.sentText ??= [];
	state.views ??= [];
	state.commands ??= new Map();

	class EventEmitter {
		constructor() {
			this.listeners = [];
			this.disposed = false;
			this.event = (listener) => {
				this.listeners.push(listener);
				return { dispose: () => {} };
			};
		}
		fire(value) {
			if (this.disposed) throw new Error("emitter disposed");
			for (const listener of this.listeners) listener(value);
		}
		dispose() {
			this.disposed = true;
			this.listeners = [];
		}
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
		TerminalLocation: { Panel: 1, Editor: 2 },
		ProgressLocation: { Notification: 15 },
		workspace: {
			workspaceFolders: state.workspaceFolders,
			fs: {
				delete: async (uri, options) => {
					state.deletions ??= [];
					state.deletions.push({ path: uri.fsPath, options });
					rmSync(uri.fsPath, { force: true });
				},
			},
			getConfiguration: (section) => ({
				get: (key, fallback) => (section === "pi" && key === "executablePath" ? state.executablePath ?? fallback : fallback),
			}),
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
			registerTextDocumentContentProvider: () => ({ dispose: () => {} }),
			onDidChangeConfiguration: () => ({ dispose: () => {} }),
		},
		window: {
			createTreeView: (id, options) => {
				const view = { id, options, visibility: [] };
				state.views.push(view);
				return {
					onDidChangeVisibility: (handler) => {
						view.visibility.push(handler);
						return { dispose: () => {} };
					},
					dispose: () => {},
				};
			},
			onDidCloseTerminal: (handler) => {
				state.closeListeners ??= [];
				state.closeListeners.push(handler);
				return { dispose: () => {} };
			},
			terminals: state.windowTerminals ?? [],
			createTerminal: (options) => {
				state.terminals.push(options);
				state.terminalObjects ??= [];
				const terminal = { show: () => {}, sendText: (text) => state.sentText.push(text) };
				state.terminalObjects.push(terminal);
				return terminal;
			},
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
			showQuickPick: async (items) => items[0],
			showInputBox: async (options) => {
				state.inputBoxes.push(options ?? {});
				return state.inputBox;
			},
			withProgress: async (options, task) => {
				state.progressOptions ??= [];
				state.progressOptions.push(options);
				const listeners = [];
				const token = {
					get isCancellationRequested() {
						return state.progressCancelled === true;
					},
					onCancellationRequested: (listener) => {
						listeners.push(listener);
						return { dispose: () => {} };
					},
				};
				state.cancelProgress = () => {
					state.progressCancelled = true;
					for (const listener of listeners) listener();
				};
				return task({ report: () => {} }, token);
			},
		},
		commands: {
			registerCommand: (id, handler) => {
				state.commands.set(id, handler);
				return { dispose: () => {} };
			},
			executeCommand: async (id, ...args) => {
				state.executed ??= [];
				state.executed.push({ id, args });
				return undefined;
			},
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

/** Loads one compiled module against a fake vscode API, bypassing a stale cache. */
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

async function waitFor(predicate, timeoutMs = 2000) {
	const started = Date.now();
	while (!predicate()) {
		if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition");
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
}

function stubUpdates(pi, packageLookup = () => undefined) {
	const stub = {
		listeners: [],
		invalidated: 0,
		checked: 0,
		onDidChange: (listener) => {
			stub.listeners.push(listener);
			return { dispose: () => {} };
		},
		pi,
		package: packageLookup,
		ensureChecked: () => {
			stub.checked += 1;
		},
		invalidate: () => {
			stub.invalidated += 1;
		},
		dispose: () => {},
	};
	return stub;
}

function makeContext(root = mkdtempSync(join(tmpdir(), "pi-ext-"))) {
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

function identityDirFor(root) {
	return join(root, "global", "terminal-identity");
}

function activateFake(extension, updates = stubUpdates(), root) {
	extension.activate(makeContext(root), { updates });
	return updates;
}

function setup(t, { workspacePath }) {
	const root = mkdtempSync(join(tmpdir(), "pi-activation-"));
	const agent = join(root, "agent");
	const sessions = join(root, "sessions");
	mkdirSync(agent);
	mkdirSync(join(sessions, "ws"), { recursive: true });
	mkdirSync(join(workspacePath, ".pi"), { recursive: true });

	writeFileSync(
		join(sessions, "ws", "s.jsonl"),
		'{"type":"session","version":3,"id":"abc","timestamp":"2026-10-27T19:34:31.892Z","cwd":"/w"}\n' +
			JSON.stringify({ type: "message", message: { role: "user", content: "hello from the test" } }) +
			"\n" +
			JSON.stringify({ type: "session_info", name: "test-session" }) +
			"\n",
	);
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ packages: ["npm:pi-mcp-adapter@1.2.3"] }));
	writeFileSync(join(workspacePath, ".pi", "settings.json"), JSON.stringify({ packages: ["npm:local-tool"] }));

	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const previousSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
	process.env.PI_CODING_AGENT_DIR = agent;
	process.env.PI_CODING_AGENT_SESSION_DIR = join(sessions, "ws");

	t.after(() => {
		process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		process.env.PI_CODING_AGENT_SESSION_DIR = previousSessionDir;
		rmSync(root, { recursive: true, force: true });
	});

	return { root, agent, agentSettings: join(agent, "settings.json"), sessionsDir: join(sessions, "ws") };
}

test("activate registers the views and commands from the manifest", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	setup(t, { workspacePath });

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		views: [],
		commands: new Map(),
		terminals: [],
		sentText: [],
		messages: [],
		errors: [],
		warnings: [],
		executablePath: "",
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);

	const context = makeContext();
	extension.activate(context);

	assert.deepEqual(
		state.views.map((view) => view.id),
		["pi.sessionsView", "pi.extensionsView", "pi.configView"],
	);
	assert.deepEqual(
		[...state.commands.keys()].sort(),
		[
			"pi.config.refresh",
			"pi.extension.install",
			"pi.extension.uninstall",
			"pi.extension.update",
			"pi.self.update",
			"pi.session.delete",
			"pi.session.new",
			"pi.session.newLead",
			"pi.session.open",
			"pi.session.openLead",
			"pi.session.rename",
			"pi.session.view",
			"pi.subagents.open",
			"pi.updates.refresh",
		],
	);
	assert.ok(context.subscriptions.length >= 6, "registrations must be disposable");

	const sessionsProvider = state.views[0].options.treeDataProvider;
	const items = await sessionsProvider.getChildren();
	assert.equal(items.length, 1);
	assert.equal(items[0].label, "test-session");
	assert.equal(items[0].command.command, "pi.session.open");
	assert.equal(items[0].command.arguments[0].filePath.endsWith("s.jsonl"), true);
	assert.equal(items[0].command.arguments[0].cwd, workspacePath);

	const extensionsProvider = state.views[1].options.treeDataProvider;
	const groups = await extensionsProvider.getChildren();
	assert.deepEqual(
		groups.map((group) => group.label),
		["Workspace", "Global"],
	);
	const workspacePackages = await extensionsProvider.getChildren(groups[0]);
	assert.equal(workspacePackages.length, 1);
	assert.equal(workspacePackages[0].label, "npm:local-tool");
	const globalPackages = await extensionsProvider.getChildren(groups[1]);
	assert.equal(globalPackages[0].label, "npm:pi-mcp-adapter@1.2.3");
	assert.equal(globalPackages[0].description, "1.2.3");
	assert.equal(globalPackages[0].contextValue, "piPackageItem");
});

test("opening a session launches the editor terminal on the exact file", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	const { root } = setup(t, { workspacePath });

	const fakeBinary = join(root, "pi");
	writeFileSync(fakeBinary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		views: [],
		commands: new Map(),
		terminals: [],
		sentText: [],
		messages: [],
		errors: [],
		warnings: [],
		executablePath: fakeBinary,
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	activateFake(extension);

	await state.commands.get("pi.session.open")({
		filePath: "/tmp/session.jsonl",
		label: "labelled",
		cwd: workspacePath,
	});

	assert.equal(state.terminals.length, 1);
	assert.deepEqual(state.terminals[0].shellArgs.slice(0, 2), ["--session", "/tmp/session.jsonl"]);
	assert.equal(state.terminals[0].shellArgs[2], "-e");
	assert.match(state.terminals[0].shellArgs[3], /bridge[\\/]pi-session-bridge\.js$/);
	assert.match(state.terminals[0].env.PI_VSCODE_TERMINAL_ID, /^[0-9a-f-]{36}$/);
	assert.match(state.terminals[0].env.PI_VSCODE_IDENTITY_DIR, /terminal-identity$/);
	assert.equal(state.terminals[0].shellPath, fakeBinary);
	assert.equal(state.terminals[0].location, 2);
	assert.equal(state.terminals[0].name, undefined, "the title must stay owned by pi, not locked by the extension");
	assert.equal(state.terminals[0].cwd, workspacePath);
	assert.deepEqual(state.errors, []);
});

test("a failing pi surfaces its stderr and claims no success", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	const { root } = setup(t, { workspacePath });

	const failingBinary = join(root, "pi-failing");
	writeFileSync(failingBinary, "#!/bin/sh\nprintf 'boom: bad source\\n' >&2\nexit 3\n", { mode: 0o755 });

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		views: [],
		commands: new Map(),
		terminals: [],
		sentText: [],
		messages: [],
		errors: [],
		warnings: [],
		executablePath: failingBinary,
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	activateFake(extension);

	const provider = state.views[1].options.treeDataProvider;
	const groups = await provider.getChildren();
	const items = await provider.getChildren(groups[0]);
	await state.commands.get("pi.extension.update")(items[0]);

	assert.deepEqual(state.messages, []);
	assert.equal(state.errors.length, 1);
	assert.equal(state.errors[0], "Update failed: boom: bad source");
	assert.deepEqual(state.sentText, []);
});

test("updating a package reports success and reloads open sessions", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	const { root } = setup(t, { workspacePath });

	const fakeBinary = join(root, "pi");
	writeFileSync(fakeBinary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		views: [],
		commands: new Map(),
		terminals: [],
		sentText: [],
		messages: [],
		errors: [],
		warnings: [],
		executablePath: fakeBinary,
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	activateFake(extension);

	await state.commands.get("pi.session.open")({
		filePath: "/tmp/session.jsonl",
		label: "open",
		cwd: workspacePath,
	});

	const provider = state.views[1].options.treeDataProvider;
	const groups = await provider.getChildren();
	const items = await provider.getChildren(groups[0]);
	await state.commands.get("pi.extension.update")(items[0]);

	assert.deepEqual(state.messages, ["Updated npm:local-tool."]);
	assert.deepEqual(state.errors, []);
	assert.deepEqual(state.sentText, ["/reload"]);
});

test("uninstall asks before removing and does nothing when dismissed", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	setup(t, { workspacePath });

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		views: [],
		commands: new Map(),
		terminals: [],
		sentText: [],
		messages: [],
		errors: [],
		warnings: [],
		executablePath: "/fake/pi",
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	activateFake(extension);

	const provider = state.views[1].options.treeDataProvider;
	const groups = await provider.getChildren();
	const items = await provider.getChildren(groups[0]);

	// The fake resolves the modal with undefined, i.e. the user dismissed it.
	await state.commands.get("pi.extension.uninstall")(items[0]);
	assert.equal(state.warnings.length, 1);
	assert.match(state.warnings[0], /Uninstall pi package "npm:local-tool"/);
	assert.deepEqual(state.errors, []);
});

test("an unnamed session is labelled with its identifier", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	const { sessionsDir } = setup(t, { workspacePath });
	writeFileSync(
		join(sessionsDir, "unnamed.jsonl"),
		'{"type":"session","version":3,"id":"01aabbcc-1111-2222-3333-444455556666","timestamp":"2026-10-27T19:34:31.892Z","cwd":"/w"}\n' +
			JSON.stringify({ type: "message", message: { role: "user", content: '<skill name="openspec-explore">Refer' } }) +
			"\n",
	);

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: "/fake/pi",
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	activateFake(extension);

	const provider = state.views[0].options.treeDataProvider;
	const labels = (await provider.getChildren()).map((item) => item.label);
	assert.deepEqual(labels, ["01aabbcc-1111-2222-3333-444455556666", "test-session"]);
	assert.ok(!labels.some((label) => label.includes("skill name")), "the injected prompt must not leak into the label");
});

test("rename writes pi's name record for a closed session", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	const { sessionsDir } = setup(t, { workspacePath });

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: "/fake/pi",
		inputBox: "renamed-by-test",
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	activateFake(extension);

	const provider = state.views[0].options.treeDataProvider;
	const items = await provider.getChildren();
	await state.commands.get("pi.session.rename")(items[0]);

	const file = join(sessionsDir, "s.jsonl");
	const lines = readFileSync(file, "utf8").trim().split("\n");
	assert.equal(JSON.parse(lines[lines.length - 1]).name, "renamed-by-test");
	assert.equal(state.messages[0], 'Renamed session to "renamed-by-test".');

	const relabelled = await provider.getChildren();
	assert.equal(relabelled[0].label, "renamed-by-test");
});

test("rename is refused while the session is open in a terminal", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	const { root, sessionsDir } = setup(t, { workspacePath });

	const fakeBinary = join(root, "pi");
	writeFileSync(fakeBinary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: fakeBinary,
		inputBox: "should-not-apply",
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	activateFake(extension);

	const file = join(sessionsDir, "s.jsonl");
	const before = readFileSync(file, "utf8");
	const provider = state.views[0].options.treeDataProvider;
	const [item] = await provider.getChildren();

	await state.commands.get("pi.session.open")({
		filePath: item.summary.filePath,
		label: item.label,
		cwd: workspacePath,
	});
	await state.commands.get("pi.session.rename")(item);

	assert.equal(readFileSync(file, "utf8"), before, "the file must not be touched");
	assert.equal(state.inputBoxes.length, 0, "the prompt must not even open");
	assert.match(state.messages[0], /\/name/);
});

test("install normalizes the pasted command and targets the group's scope", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	const { root } = setup(t, { workspacePath });

	const argvFile = join(root, "argv.txt");
	const fakeBinary = join(root, "pi");
	writeFileSync(fakeBinary, '#!/bin/sh\nprintf "%s\\n" "$@" > "$PI_TEST_ARGV"\npwd >> "$PI_TEST_ARGV"\nexit 0\n', { mode: 0o755 });

	const previousArgv = process.env.PI_TEST_ARGV;
	process.env.PI_TEST_ARGV = argvFile;
	t.after(() => {
		if (previousArgv === undefined) delete process.env.PI_TEST_ARGV;
		else process.env.PI_TEST_ARGV = previousArgv;
	});

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: fakeBinary,
		inputBox: "pi install pi-token-speed -l",
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	activateFake(extension);

	const provider = state.views[1].options.treeDataProvider;
	const groups = await provider.getChildren();
	await state.commands.get("pi.extension.install")(groups[0]);

	const argv = readFileSync(argvFile, "utf8").trim().split("\n");
	assert.deepEqual(argv.slice(0, 3), ["install", "npm:pi-token-speed", "-l"]);
	assert.equal(argv[3], realpathSync(workspacePath), "pi must run inside the workspace folder, or project paths resolve against /");
	assert.deepEqual(state.messages, ["Installed npm:pi-token-speed."]);
	assert.deepEqual(state.errors, []);
});

test("workspace-scoped package changes are refused without a folder", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	setup(t, { workspacePath });

	const state = {
		workspaceFolders: [],
		executablePath: "/fake/pi",
		inputBox: "pi-token-speed",
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	activateFake(extension);

	const provider = state.views[1].options.treeDataProvider;
	const groups = await provider.getChildren();
	await state.commands.get("pi.extension.install")(groups[0]);

	assert.equal(state.terminals.length, 0);
	assert.equal(state.messages.length, 0);
	assert.equal(state.errors.length, 1);
	assert.match(state.errors[0], /Open a folder/);
});

test("a burst of session writes collapses into one refresh", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	setup(t, { workspacePath });

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: "/fake/pi",
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	activateFake(extension);

	const provider = state.views[0].options.treeDataProvider;
	await provider.getChildren();

	let refreshes = 0;
	provider.onDidChangeTreeData(() => {
		refreshes += 1;
	});

	const watcher = state.watchers.find((candidate) => candidate.glob?.pattern === "*.jsonl");
	assert.ok(watcher, "the provider must watch the workspace session folder");
	for (let index = 0; index < 8; index += 1) watcher.fireChange();

	assert.equal(refreshes, 0, "refreshes must be deferred, not immediate");
	await new Promise((resolve) => setTimeout(resolve, 900));
	assert.equal(refreshes, 1, "eight writes must produce exactly one rebuild");
});

test("a session restored by a window reload stays guarded", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	const { sessionsDir } = setup(t, { workspacePath });
	const sessionFile = join(sessionsDir, "s.jsonl");

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: "/fake/pi",
		inputBox: "should-not-apply",
		windowTerminals: [
			{ creationOptions: { shellPath: "/usr/local/bin/pi", shellArgs: ["--session", sessionFile] } },
			{ creationOptions: { shellArgs: ["-l"] } },
		],
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	activateFake(extension);

	const provider = state.views[0].options.treeDataProvider;
	const [item] = await provider.getChildren();
	await state.commands.get("pi.session.rename")(item);

	assert.equal(state.inputBoxes.length, 0, "the reloaded session must still be treated as open");
	assert.match(state.messages[0], /\/name/);
});

test("an available update marks the row and sets the header context key", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	setup(t, { workspacePath });

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: "/fake/pi",
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);

	const updates = activateFake(
		extension,
		stubUpdates({ installed: "1.4.0", latest: "1.5.0" }, () => ({ installed: "1.0.0", latest: "1.1.0" })),
	);

	const [initial] = state.executed;
	assert.deepEqual(initial, { id: "setContext", args: ["pi.piUpdateAvailable", true] });

	const provider = state.views[1].options.treeDataProvider;
	const groups = await provider.getChildren();
	const [item] = await provider.getChildren(groups[0]);
	assert.equal(item.contextValue, "piPackageItemUpdatable");
	assert.equal(item.description, "1.0.0 → 1.1.0");
	assert.match(item.tooltip, /Update available: 1\.0\.0 → 1\.1\.0/);

	// The service firing again refreshes the context key without a manual reload.
	const updateContexts = () =>
		state.executed.filter((entry) => entry.id === "setContext" && entry.args[0] === "pi.piUpdateAvailable");
	const before = updateContexts().length;
	updates.listeners[0]();
	assert.equal(updateContexts().length, before + 1);
});

test("a current package offers no inline update action", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	setup(t, { workspacePath });

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: "/fake/pi",
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	activateFake(extension, stubUpdates(undefined, () => undefined));

	const provider = state.views[1].options.treeDataProvider;
	const groups = await provider.getChildren();
	const [item] = await provider.getChildren(groups[0]);
	assert.equal(item.contextValue, "piPackageItem");
});

test("the refresh command re-runs the update check", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	setup(t, { workspacePath });

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: "/fake/pi",
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	const updates = activateFake(extension);

	await state.commands.get("pi.updates.refresh")();
	assert.equal(updates.invalidated, 1);
});

test("pi self-update is refused while a session is running", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	const { root } = setup(t, { workspacePath });

	const argvFile = join(root, "self-argv.txt");
	const fakeBinary = join(root, "pi");
	writeFileSync(fakeBinary, '#!/bin/sh\nprintf "%s\\n" "$@" > "$PI_TEST_ARGV"\nexit 0\n', { mode: 0o755 });

	const previousArgv = process.env.PI_TEST_ARGV;
	process.env.PI_TEST_ARGV = argvFile;
	t.after(() => {
		if (previousArgv === undefined) delete process.env.PI_TEST_ARGV;
		else process.env.PI_TEST_ARGV = previousArgv;
	});

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: fakeBinary,
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	const updates = activateFake(extension, stubUpdates({ installed: "1.0.0", latest: "1.1.0" }));

	await state.commands.get("pi.session.open")({
		filePath: "/tmp/running.jsonl",
		label: "running",
		cwd: workspacePath,
	});
	await state.commands.get("pi.self.update")();

	assert.equal(state.warnings.length, 1);
	assert.match(state.warnings[0], /Close the open pi session tabs/);
	assert.throws(() => readFileSync(argvFile, "utf8"), "pi must not be spawned while a session runs");
	assert.equal(updates.invalidated, 0);
});

test("pi self-update runs when no session is open", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	const { root } = setup(t, { workspacePath });

	const argvFile = join(root, "self-argv-ok.txt");
	const fakeBinary = join(root, "pi-ok");
	writeFileSync(fakeBinary, '#!/bin/sh\nprintf "%s\\n" "$@" > "$PI_TEST_ARGV"\nexit 0\n', { mode: 0o755 });

	const previousArgv = process.env.PI_TEST_ARGV;
	process.env.PI_TEST_ARGV = argvFile;
	t.after(() => {
		if (previousArgv === undefined) delete process.env.PI_TEST_ARGV;
		else process.env.PI_TEST_ARGV = previousArgv;
	});

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: fakeBinary,
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	const updates = activateFake(extension, stubUpdates({ installed: "1.0.0", latest: "1.1.0" }));

	await state.commands.get("pi.self.update")();

	const argv = readFileSync(argvFile, "utf8").trim().split("\n");
	assert.deepEqual(argv, ["update"]);
	assert.equal(updates.invalidated, 1);
	assert.match(state.messages[0], /Restart open sessions/);
});

test("the config view lists the agent folder and expands subfolders", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	const { agent } = setup(t, { workspacePath });
	mkdirSync(join(agent, "secrets"));
	writeFileSync(join(agent, "secrets", "token"), "not read by the view");

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: "/fake/pi",
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	activateFake(extension);

	const provider = state.views[2].options.treeDataProvider;
	const entries = await provider.getChildren();
	const labels = entries.map((entry) => entry.label);
	assert.ok(labels.includes("settings.json"));
	assert.ok(labels.includes("secrets"));

	const folder = entries.find((entry) => entry.label === "secrets");
	assert.equal(folder.collapsibleState, 1, "folders start collapsed");
	assert.equal(folder.contextValue, "piConfigFolder");

	const children = await provider.getChildren(folder);
	assert.deepEqual(children.map((child) => child.label), ["token"]);
	assert.equal(children[0].command.command, "vscode.open");
});

test("the sessions view reuses summaries for unchanged session files", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	setup(t, { workspacePath });

	const state = { workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }] };
	const fake = createFakeVscode(state);
	const { SessionsTreeProvider } = requireWithFake("../dist/sessions-view.js", fake);

	let reads = 0;
	const provider = new SessionsTreeProvider({
		readSummary: async (filePath, lastActivity) => {
			reads += 1;
			return readSessionSummary(filePath, lastActivity);
		},
	});

	const first = await provider.getChildren();
	assert.equal(reads, 1);
	const second = await provider.getChildren();
	assert.equal(reads, 1, "the second refresh must not read the session again");
	assert.deepEqual(
		second.map((item) => item.label),
		first.map((item) => item.label),
	);
});

test("overlapping session refreshes never list at the same time", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	const { sessionsDir } = setup(t, { workspacePath });
	const sessionFile = join(sessionsDir, "s.jsonl");

	const state = { workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }] };
	const fake = createFakeVscode(state);
	const { SessionsTreeProvider } = requireWithFake("../dist/sessions-view.js", fake);

	const gates = [];
	let inFlight = 0;
	let peak = 0;
	const provider = new SessionsTreeProvider({
		readSummary: async (filePath, lastActivity) => {
			inFlight += 1;
			peak = Math.max(peak, inFlight);
			await new Promise((resolve) => gates.push(resolve));
			inFlight -= 1;
			return readSessionSummary(filePath, lastActivity);
		},
	});

	const first = provider.getChildren();
	await waitFor(() => gates.length === 1);

	const second = provider.getChildren();
	gates[0]();
	appendFileSync(sessionFile, `${JSON.stringify({ type: "session_info", name: "renamed-later" })}\n`);

	await first;
	await waitFor(() => gates.length === 2);
	gates[1]();

	const rows = await second;
	assert.equal(peak, 1, "two listings must never run at once");
	assert.equal(rows[0].label, "renamed-later", "the queued listing must see the write");
});

test("activation waits for a Pi view before checking for updates", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	setup(t, { workspacePath });

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: "/fake/pi",
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	const updates = activateFake(extension);

	assert.equal(updates.checked, 0, "activation must not reach the registry");

	const show = (id) => {
		const view = state.views.find((candidate) => candidate.id === id);
		for (const handler of view.visibility) handler({ visible: true });
	};

	show("pi.configView");
	assert.equal(updates.checked, 0, "the config view shows no update state");

	show("pi.sessionsView");
	assert.equal(updates.checked, 1);
	show("pi.sessionsView");
	show("pi.extensionsView");
	assert.equal(updates.checked, 1, "the check must start only once");
});

test("the extensions view reads the inventory once per refresh", async (t) => {	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	setup(t, { workspacePath });

	const state = { workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }] };
	const fake = createFakeVscode(state);
	const { ExtensionsTreeProvider } = requireWithFake("../dist/extensions-view.js", fake);

	let loads = 0;
	const provider = new ExtensionsTreeProvider(stubUpdates(), async () => {
		loads += 1;
		return [{ source: "npm:shared", scope: "global", kind: "package" }];
	});

	const groups = await provider.getChildren();
	await provider.getChildren(groups[0]);
	await provider.getChildren(groups[1]);
	assert.equal(loads, 1, "both scope groups must share one read");

	await provider.getChildren(groups[1]);
	assert.equal(loads, 1, "an expand without a refresh must reuse the read");

	provider.refresh();
	await provider.getChildren(groups[0]);
	assert.equal(loads, 2, "a refresh must read the inventory again");
});


test("the pi.teamInstalled context follows both settings files", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	const { agent, agentSettings } = setup(t, { workspacePath });

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: "/fake/pi",
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	activateFake(extension);

	const teamContexts = () =>
		state.executed
			.filter((entry) => entry.id === "setContext" && entry.args[0] === "pi.teamInstalled")
			.map((entry) => entry.args[1]);
	await waitFor(() => teamContexts().length === 1);
	assert.deepEqual(teamContexts(), [false], "neither settings file lists pi-team");

	const settingsWatcher = (base) =>
		state.watchers.find(
			(candidate) => candidate.glob?.pattern === "settings.json" && candidate.glob.base.fsPath === base,
		);
	const globalWatcher = settingsWatcher(agent);
	const workspaceWatcher = settingsWatcher(join(workspacePath, ".pi"));
	assert.ok(globalWatcher, "the global settings file must be watched");
	assert.ok(workspaceWatcher, "the workspace settings file must be watched");

	writeFileSync(agentSettings, JSON.stringify({ packages: ["npm:@meyverick/pi-team@0.3.0"] }));
	globalWatcher.fireChange();
	await waitFor(() => teamContexts().at(-1) === true);

	writeFileSync(agentSettings, JSON.stringify({ packages: ["npm:pi-mcp-adapter@1.2.3"] }));
	globalWatcher.fireChange();
	await waitFor(() => teamContexts().at(-1) === false);

	const workspaceSettings = join(workspacePath, ".pi", "settings.json");
	writeFileSync(workspaceSettings, JSON.stringify({ packages: ["npm:@meyverick/pi-team"] }));
	workspaceWatcher.fireChange();
	await waitFor(() => teamContexts().at(-1) === true);

	writeFileSync(workspaceSettings, JSON.stringify({ packages: ["npm:local-tool"] }));
	workspaceWatcher.fireChange();
	await waitFor(() => teamContexts().at(-1) === false);
});

test("folders sharing one session directory produce a single row", async (t) => {
	const first = mkdtempSync(join(tmpdir(), "pi-ws-a-"));
	const second = mkdtempSync(join(tmpdir(), "pi-ws-b-"));
	setup(t, { workspacePath: first });

	const state = {
		workspaceFolders: [
			{ name: "first", uri: { fsPath: first } },
			{ name: "second", uri: { fsPath: second } },
		],
		executablePath: "/fake/pi",
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	activateFake(extension);

	const provider = state.views[0].options.treeDataProvider;
	const items = await provider.getChildren();
	assert.equal(items.length, 1, "a shared session directory must not duplicate rows");
	assert.equal(new Set(items.map((item) => item.id)).size, 1);
	assert.match(items[0].description, /first/, "the first folder owns the row label");
});

test("a session whose terminal process exited can be renamed", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	const { sessionsDir } = setup(t, { workspacePath });
	const sessionFile = join(sessionsDir, "s.jsonl");

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: "/fake/pi",
		inputBox: "after-exit",
		windowTerminals: [
			{ creationOptions: { shellPath: "/usr/local/bin/pi", shellArgs: ["--session", sessionFile] }, exitStatus: { code: 0 } },
		],
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	activateFake(extension);

	const provider = state.views[0].options.treeDataProvider;
	const [item] = await provider.getChildren();
	await state.commands.get("pi.session.rename")(item);

	const lines = readFileSync(sessionFile, "utf8").trim().split("\n");
	assert.equal(JSON.parse(lines[lines.length - 1]).name, "after-exit");
});

test("a reloaded new-session terminal still blocks the pi update", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	setup(t, { workspacePath });

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: "/fake/pi",
		windowTerminals: [{ creationOptions: { shellPath: "/usr/local/bin/pi", shellArgs: [] } }],
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	const updates = activateFake(extension, stubUpdates({ installed: "1.0.0", latest: "1.1.0" }));

	await state.commands.get("pi.self.update")();

	assert.equal(state.warnings.length, 1);
	assert.match(state.warnings[0], /Close the open pi session tabs/);
	assert.equal(updates.invalidated, 0);
});

test("a restored terminal that is not pi is left alone", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	setup(t, { workspacePath });

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: "/fake/pi",
		inputBox: "not-blocked",
		windowTerminals: [{ creationOptions: { shellPath: "/bin/zsh", shellArgs: [] } }],
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	const updates = activateFake(extension, stubUpdates({ installed: "1.0.0", latest: "1.1.0" }));

	await state.commands.get("pi.self.update")();

	assert.equal(state.warnings.length, 0, "a shell tab must not count as a running session");
	assert.equal(updates.invalidated, 1);
});

test("disposing the context releases both view providers", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	setup(t, { workspacePath });

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: "/fake/pi",
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	const context = makeContext();
	extension.activate(context, { updates: stubUpdates() });

	const extensionsProvider = state.views[1].options.treeDataProvider;
	const configProvider = state.views[2].options.treeDataProvider;

	assert.ok(context.subscriptions.includes(extensionsProvider), "the extensions provider must be registered");
	assert.ok(context.subscriptions.includes(configProvider), "the config provider must be registered");

	for (const subscription of context.subscriptions) subscription.dispose();
	assert.throws(() => extensionsProvider.refresh(), /emitter disposed/);
	assert.throws(() => configProvider.refresh(), /emitter disposed/);
});

function reportSwitch(root, terminalId, sessionFile) {
	const dir = identityDirFor(root);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, `${terminalId}.json`),
		JSON.stringify({ terminalId, sessionFile, reason: "resume", updatedAt: new Date().toISOString() }),
	);
}

test("switching the session inside a terminal unlocks the one it left", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	const { root: setupRoot, sessionsDir } = setup(t, { workspacePath });
	const left = join(sessionsDir, "s.jsonl");
	const entered = join(sessionsDir, "other.jsonl");
	writeFileSync(entered, '{"type":"session","version":3,"id":"other","timestamp":"2026-10-27T19:34:31.892Z","cwd":"/w"}\n');

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: "/fake/pi",
		inputBox: "after-switch",
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	// The identity directory lives under the extension's storage root.
	const root = mkdtempSync(join(tmpdir(), "pi-ext-switch-"));
	activateFake(extension, stubUpdates(), root);
	void setupRoot;

	await state.commands.get("pi.session.open")({ filePath: left, label: "left", cwd: workspacePath });
	const terminalId = state.terminals[0].env.PI_VSCODE_TERMINAL_ID;
	reportSwitch(root, terminalId, entered);

	const items = await state.views[0].options.treeDataProvider.getChildren();
	const leftItem = items.find((item) => item.summary.filePath === left);
	await state.commands.get("pi.session.rename")(leftItem);

	assert.equal(state.inputBoxes.length, 1, "the session the terminal left must be renameable");
	const lines = readFileSync(left, "utf8").trim().split("\n");
	assert.equal(JSON.parse(lines[lines.length - 1]).name, "after-switch");
});

test("switching to a session inside a terminal locks the new one", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	const { sessionsDir } = setup(t, { workspacePath });
	const launched = join(sessionsDir, "s.jsonl");
	const entered = join(sessionsDir, "other.jsonl");
	writeFileSync(entered, '{"type":"session","version":3,"id":"other","timestamp":"2026-10-27T19:34:31.892Z","cwd":"/w"}\n');

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: "/fake/pi",
		inputBox: "should-not-apply",
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	const root = mkdtempSync(join(tmpdir(), "pi-ext-switch-"));
	activateFake(extension, stubUpdates(), root);

	await state.commands.get("pi.session.open")({ filePath: launched, label: "launched", cwd: workspacePath });
	reportSwitch(root, state.terminals[0].env.PI_VSCODE_TERMINAL_ID, entered);

	const items = await state.views[0].options.treeDataProvider.getChildren();
	const enteredItem = items.find((item) => item.summary.filePath === entered);
	await state.commands.get("pi.session.rename")(enteredItem);

	assert.equal(state.inputBoxes.length, 0, "the session switched to must be guarded");
	assert.match(state.messages[0], /\/name/);
});

test("closing a terminal forgets its session report", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	const { sessionsDir } = setup(t, { workspacePath });
	const sessionFile = join(sessionsDir, "s.jsonl");

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: "/fake/pi",
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	const root = mkdtempSync(join(tmpdir(), "pi-ext-close-"));
	activateFake(extension, stubUpdates(), root);

	await state.commands.get("pi.session.open")({ filePath: sessionFile, label: "s", cwd: workspacePath });
	const terminalId = state.terminals[0].env.PI_VSCODE_TERMINAL_ID;
	reportSwitch(root, terminalId, `${sessionFile}.moved`);

	const dir = identityDirFor(root);
	assert.equal(existsSync(join(dir, `${terminalId}.json`)), true);

	for (const handler of state.closeListeners) handler(state.terminalObjects[0]);
	assert.equal(existsSync(join(dir, `${terminalId}.json`)), false, "closing the tab removes the report");
});

test("deleting a session confirms, uses the trash, and removes the row", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	const { sessionsDir } = setup(t, { workspacePath });
	const sessionFile = join(sessionsDir, "s.jsonl");

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: "/fake/pi",
		warningAnswer: "Delete",
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	activateFake(extension);

	const provider = state.views[0].options.treeDataProvider;
	const [item] = await provider.getChildren();
	await state.commands.get("pi.session.delete")(item);

	assert.equal(state.warnings.length, 1);
	assert.match(state.warnings[0], /Delete session "test-session"\?/);
	assert.equal(state.deletions.length, 1);
	assert.equal(state.deletions[0].path, sessionFile);
	assert.equal(state.deletions[0].options.useTrash, true, "the platform trash must be used");
	assert.deepEqual(await provider.getChildren(), []);
	assert.match(state.messages.at(-1), /Deleted "test-session"/);
});

test("dismissing the delete confirmation removes nothing", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	setup(t, { workspacePath });

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: "/fake/pi",
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	activateFake(extension);

	const provider = state.views[0].options.treeDataProvider;
	const [item] = await provider.getChildren();
	await state.commands.get("pi.session.delete")(item);

	assert.equal(state.warnings.length, 1);
	assert.equal(state.deletions, undefined, "no delete call may be made");
	assert.equal((await provider.getChildren()).length, 1);
});

test("deleting a running session is refused before any dialog", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	const { sessionsDir } = setup(t, { workspacePath });
	const sessionFile = join(sessionsDir, "s.jsonl");

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: "/fake/pi",
		warningAnswer: "Delete",
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	activateFake(extension);

	const provider = state.views[0].options.treeDataProvider;
	const [item] = await provider.getChildren();
	await state.commands.get("pi.session.open")({ filePath: sessionFile, label: "s", cwd: workspacePath });
	await state.commands.get("pi.session.delete")(item);

	assert.equal(state.warnings.length, 0, "a refusal must not ask for confirmation");
	assert.equal(state.deletions, undefined);
	assert.match(state.messages.at(-1), /Close the terminal tab running "test-session"/);
});

test("a session whose terminal exited can be deleted", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	const { sessionsDir } = setup(t, { workspacePath });
	const sessionFile = join(sessionsDir, "s.jsonl");

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: "/fake/pi",
		warningAnswer: "Delete",
		windowTerminals: [
			{ creationOptions: { shellPath: "/usr/local/bin/pi", shellArgs: ["--session", sessionFile] }, exitStatus: { code: 0 } },
		],
	};
	const fake = createFakeVscode(state);
	const extension = loadExtensionWith(fake);
	activateFake(extension);

	const [item] = await state.views[0].options.treeDataProvider.getChildren();
	await state.commands.get("pi.session.delete")(item);

	assert.equal(state.deletions.length, 1);
	assert.equal(state.deletions[0].path, sessionFile);
});

test("row-scoped commands invoked without a row do nothing", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	setup(t, { workspacePath });

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: "/fake/pi",
	};
	const extension = loadExtensionWith(createFakeVscode(state));
	activateFake(extension);

	for (const id of ["pi.session.rename", "pi.session.delete", "pi.extension.update", "pi.extension.uninstall"]) {
		await state.commands.get(id)(undefined);
	}

	assert.deepEqual(state.inputBoxes, [], "no prompt opens");
	assert.deepEqual(state.errors, [], "no error is reported");
	assert.deepEqual(state.warnings, [], "no confirmation is asked");
	assert.deepEqual(state.messages, [], "nothing is announced");
	assert.deepEqual(state.terminals, [], "no terminal is opened");
	assert.deepEqual(state.sentText, [], "no session receives input");
});

test("a cancelled install warns, refreshes the list, and reloads nothing", async (t) => {
	const workspacePath = mkdtempSync(join(tmpdir(), "pi-ws-"));
	const { root, sessionsDir } = setup(t, { workspacePath });
	const fakeBinary = join(root, "pi-slow");
	writeFileSync(fakeBinary, '#!/bin/sh\ntrap "" TERM\nsleep 30\n', { mode: 0o755 });

	const state = {
		workspaceFolders: [{ name: "ws", uri: { fsPath: workspacePath } }],
		executablePath: fakeBinary,
		inputBox: "npm:pi-cancelled",
	};
	const extension = loadExtensionWith(createFakeVscode(state));
	const updates = activateFake(extension);

	await state.commands.get("pi.session.open")({
		filePath: join(sessionsDir, "s.jsonl"),
		label: "s",
		cwd: workspacePath,
	});
	const provider = state.views[1].options.treeDataProvider;
	const [workspaceGroup] = await provider.getChildren();
	await provider.getChildren(workspaceGroup);

	writeFileSync(
		join(workspacePath, ".pi", "settings.json"),
		JSON.stringify({ packages: ["npm:local-tool", "npm:pi-cancelled"] }),
	);

	const pending = state.commands.get("pi.extension.install")(workspaceGroup);
	setTimeout(() => state.cancelProgress(), 150);
	await pending;

	assert.match(state.warnings.at(-1), /cancelled/);
	assert.equal(state.errors.length, 0, "a cancellation is not a failure");
	assert.equal(state.sentText.includes("/reload"), false, "a cancelled install must not reload sessions");
	assert.equal(updates.invalidated, 0);

	const rows = await provider.getChildren(workspaceGroup);
	assert.ok(
		rows.some((row) => row.label === "npm:pi-cancelled"),
		"the list is refreshed from disk after a cancelled install",
	);
});
