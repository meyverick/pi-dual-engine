const test = require("node:test");
const assert = require("node:assert/strict");
const { join } = require("node:path");

const {
	encodeWorkspaceFolder,
	getAgentDir,
	getGlobalSettingsPath,
	getWorkspaceSessionDir,
	getWorkspaceSettingsPath,
} = require("../dist/pi/paths.js");

test("encodes a posix workspace path the way pi does", () => {
	assert.equal(encodeWorkspaceFolder("/Users/dev/app"), "--Users-dev-app--");
});

test("encodes a windows workspace path the way pi does", () => {
	// pi replaces both the drive colon and the following separator, giving a double dash.
	assert.equal(encodeWorkspaceFolder("C:\\Users\\dev\\app"), "--C--Users-dev-app--");
});

test("encodes a path containing a colon", () => {
	assert.equal(encodeWorkspaceFolder("/a:b/c"), "--a-b-c--");
});

test("ignores trailing separators", () => {
	assert.equal(encodeWorkspaceFolder("/Users/dev/app/"), "--Users-dev-app--");
});

test("prefers PI_CODING_AGENT_DIR for the agent directory", () => {
	assert.equal(getAgentDir({ PI_CODING_AGENT_DIR: "/custom/agent" }, "/home/me"), "/custom/agent");
});

test("expands a tilde in the agent directory override", () => {
	assert.equal(getAgentDir({ PI_CODING_AGENT_DIR: "~/custom" }, "/home/me"), join("/home/me", "custom"));
});

test("defaults the agent directory under the home folder", () => {
	assert.equal(getAgentDir({}, "/home/me"), join("/home/me", ".pi", "agent"));
});

test("derives the workspace session directory from the encoded folder", () => {
	const dir = getWorkspaceSessionDir({ cwd: "/Users/dev/app", env: {}, home: "/home/me" });
	assert.equal(dir, join("/home/me", ".pi", "agent", "sessions", "--Users-dev-app--"));
});

test("a session directory override replaces the encoded path", () => {
	const dir = getWorkspaceSessionDir({
		cwd: "/Users/dev/app",
		env: { PI_CODING_AGENT_SESSION_DIR: "/sessions" },
		home: "/home/me",
	});
	assert.equal(dir, "/sessions");
});

test("the settings session directory is used when no environment override exists", () => {
	const dir = getWorkspaceSessionDir({
		cwd: "/Users/dev/app",
		env: {},
		home: "/home/me",
		settingsSessionDir: "/from/settings",
	});
	assert.equal(dir, "/from/settings");
});

test("settings paths follow pi's layout", () => {
	assert.equal(getGlobalSettingsPath("/home/me/.pi/agent"), join("/home/me/.pi/agent", "settings.json"));
	assert.equal(getWorkspaceSettingsPath("/Users/dev/app"), join("/Users/dev/app", ".pi", "settings.json"));
});
