const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const { listConfigDirectory, sortEntries } = require("../dist/pi/config-files.js");

function tempDir() {
	const dir = mkdtempSync(join(tmpdir(), "pi-config-"));
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("lists folders before files, each alphabetically", () => {
	const sorted = sortEntries([
		{ name: "settings.json", path: "/a/settings.json", directory: false },
		{ name: "sessions", path: "/a/sessions", directory: true },
		{ name: "auth.json", path: "/a/auth.json", directory: false },
		{ name: "extensions", path: "/a/extensions", directory: true },
	]);
	assert.deepEqual(
		sorted.map((entry) => entry.name),
		["extensions", "sessions", "auth.json", "settings.json"],
	);
});

test("reads the configuration folder without touching file contents", async () => {
	const { dir, cleanup } = tempDir();
	try {
		mkdirSync(join(dir, "sessions"));
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ packages: ["npm:x"] }));
		writeFileSync(join(dir, "auth.json"), JSON.stringify({ token: "secret" }));
		writeFileSync(join(dir, ".DS_Store"), "binary noise");

		const entries = await listConfigDirectory(dir);
		assert.deepEqual(
			entries.map((entry) => entry.name),
			["sessions", "auth.json", "settings.json"],
		);
		assert.equal(entries[0].directory, true);
		assert.equal(entries[2].directory, false);
	} finally {
		cleanup();
	}
});

test("a missing folder lists nothing", async () => {
	assert.deepEqual(await listConfigDirectory(join(tmpdir(), "pi-config-does-not-exist")), []);
});
