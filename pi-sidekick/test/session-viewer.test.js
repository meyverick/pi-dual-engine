const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { mkdtempSync, writeFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

function createFakeVscode() {
	class Uri {
		constructor(value) {
			this.value = value;
			this.query = value.includes("?") ? value.split("?")[1] : "";
		}
		static parse(value) {
			return new Uri(value);
		}
		static file(fsPath) {
			const uri = new Uri(`file://${fsPath}`);
			uri.fsPath = fsPath;
			return uri;
		}
	}
	return {
		Uri,
		workspace: {
			openTextDocument: async (uri) => ({ uri }),
		},
		window: {
			showTextDocument: async () => {},
			showInformationMessage: async () => {},
		},
	};
}

function loadViewer(fake) {
	const originalLoad = Module._load;
	Module._load = function (request, parent, isMain) {
		if (request === "vscode") return fake;
		return originalLoad.call(this, request, parent, isMain);
	};
	try {
		for (const key of Object.keys(require.cache)) {
			if (key.includes("/dist/")) delete require.cache[key];
		}
		return require("../dist/session-viewer.js");
	} finally {
		Module._load = originalLoad;
	}
}

test("renders file content through the provider", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-viewer-"));
	try {
		const file = join(dir, "s.jsonl");
		writeFileSync(
			file,
			`${JSON.stringify({ type: "session", id: "abc" })}\n${JSON.stringify({ type: "message", message: { role: "user", content: "hello viewer" } })}\n`,
		);
		const fake = createFakeVscode();
		const { SessionViewerProvider, sessionViewUri } = loadViewer(fake);
		const content = new SessionViewerProvider().provideTextDocumentContent(sessionViewUri(file));
		assert.match(content, /hello viewer/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("opening a child creates no terminal", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-viewer-"));
	try {
		const file = join(dir, "child.jsonl");
		writeFileSync(
			file,
			`${JSON.stringify({ type: "session", id: "child", parentSession: join(dir, "parent.jsonl") })}\n${JSON.stringify({ type: "message", message: { role: "user", content: "worker output" } })}\n`,
		);
		let opened = 0;
		let shown = 0;
		const fake = createFakeVscode();
		const { openSessionViewer } = loadViewer(fake);
		const ok = await openSessionViewer(file, {
			openDocument: async () => {
				opened += 1;
				return {};
			},
			showDocument: async () => {
				shown += 1;
			},
		});
		assert.equal(ok, true);
		assert.equal(opened, 1);
		assert.equal(shown, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
