// Run output tests (task 3.2): bounded tails, missing output, truncation,
// and never modifying the source file.
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { mkdtempSync, writeFileSync, statSync, readFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const fakeVscode = {
	Uri: {
		parse: (value) => {
			const queryIndex = value.indexOf("?");
			return { toString: () => value, query: queryIndex === -1 ? "" : value.slice(queryIndex + 1) };
		},
	},
};

function requireWithFake(request) {
	const originalLoad = Module._load;
	Module._load = function (moduleName, parent, isMain) {
		if (moduleName === "vscode") return fakeVscode;
		return originalLoad.call(this, moduleName, parent, isMain);
	};
	try {
		delete require.cache[require.resolve(request)];
		return require(request);
	} finally {
		Module._load = originalLoad;
	}
}

const { readBoundedTail, openRunOutput, SubagentOutputProvider } = requireWithFake("../dist/subagent-output.js");

function writeTmp(name, content) {
	const dir = mkdtempSync(join(tmpdir(), "subagent-output-"));
	const path = join(dir, name);
	writeFileSync(path, content);
	return path;
}

function run(overrides = {}) {
	return {
		runId: "r1",
		sessionFile: "/s.jsonl",
		agent: "scout",
		state: "complete",
		startedAt: 1000,
		children: [],
		stale: false,
		...overrides,
	};
}

test("opens recorded output through the content provider", async () => {
	const path = writeTmp("out.log", "hello\nworld\n");
	const opened = [];
	const shown = [];
	const ok = await openRunOutput(run({ outputPath: path }), {
		openDocument: async (uri) => {
			opened.push(uri);
			return { uri };
		},
		showDocument: async (document) => {
			shown.push(document);
		},
		showMessage: async () => {
			throw new Error("no message expected");
		},
		provider: new SubagentOutputProvider(),
	});
	assert.equal(ok, true);
	assert.equal(opened.length, 1);
	assert.ok(String(opened[0]).startsWith("pi-subagent-output:r1?"));
	assert.equal(shown.length, 1);
});

test("missing or empty output shows a message and opens nothing", async () => {
	const messages = [];
	const opened = [];
	for (const output of [undefined, join(tmpdir(), "subagent-output-missing.log")]) {
		const ok = await openRunOutput(run({ outputPath: output }), {
			openDocument: async (uri) => {
				opened.push(uri);
				return { uri };
			},
			showDocument: async () => {
				throw new Error("must not show");
			},
			showMessage: async (message) => {
				messages.push(message);
			},
		});
		assert.equal(ok, false);
	}
	assert.equal(opened.length, 0);
	assert.deepEqual(messages, ["This run has no recorded output.", "This run has no recorded output."]);
});

test("large files open at a bounded tail with a header and stay unmodified", () => {
	const lines = [];
	for (let i = 0; i < 20000; i++) lines.push(`line ${i} with some padding text to grow the file`);
	const path = writeTmp("big.log", `${lines.join("\n")}\n`);
	const before = statSync(path);
	const beforeHash = require("node:crypto").createHash("sha256").update(readFileSync(path)).digest("hex");
	const tail = readBoundedTail(path, 4096);
	assert.ok(tail.truncated, "expected truncation");
	assert.ok(Buffer.byteLength(tail.content) <= 4096, "tail bounded");
	const provider = new SubagentOutputProvider();
	const text = provider.provideTextDocumentContent({ query: `path=${encodeURIComponent(path)}` });
	assert.ok(text.startsWith("… output truncated"), "truncation header first");
	assert.ok(Buffer.byteLength(text) < 512 * 1024 + 500, "preview bounded");
	const after = statSync(path);
	assert.equal(after.size, before.size, "source file size unchanged");
	assert.equal(after.mtimeMs, before.mtimeMs, "source file untouched");
	assert.equal(
		require("node:crypto").createHash("sha256").update(readFileSync(path)).digest("hex"),
		beforeHash,
		"source content unchanged",
	);
});

test("a missing file reads as absent, not as empty output", () => {
	assert.equal(readBoundedTail(join(tmpdir(), "subagent-output-nope.log")), undefined);
});
