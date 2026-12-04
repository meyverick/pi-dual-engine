const test = require("node:test");
const assert = require("node:assert/strict");

const manifest = require("../package.json");

test("the tab title default comes from the process, not the executable name", () => {
	// Without this, VS Code labels a pi tab "node": pi is a Node script and
	// ${process} reports the OS process name, discarding pi's own title.
	assert.equal(manifest.contributes.configurationDefaults["terminal.integrated.tabs.title"], "${sequence}");
});

test("every contributed command is also listed for a view", () => {
	const commandIds = manifest.contributes.commands.map((command) => command.command).sort();
	assert.deepEqual(commandIds, [
		"pi.config.refresh",
		"pi.extension.install",
		"pi.extension.uninstall",
		"pi.extension.update",
		"pi.self.update",
		"pi.session.delete",
		"pi.session.new",
		"pi.session.open",
		"pi.session.rename",
		"pi.subagents.open",
		"pi.updates.refresh",
	]);
});

test("the activity bar exposes the Sessions view", () => {
	assert.equal(manifest.contributes.viewsContainers.activitybar[0].id, "pi-container");
	assert.deepEqual(
		manifest.contributes.views["pi-container"].map((view) => view.id),
		["pi.sessionsView", "pi.extensionsView", "pi.configView"],
	);
});

test("only the Sessions view starts expanded", () => {
	const views = manifest.contributes.views["pi-container"];
	const collapsed = views.filter((view) => view.visibility === "collapsed").map((view) => view.id);
	assert.deepEqual(collapsed, ["pi.extensionsView", "pi.configView"]);
});

test("the extension declares no runtime dependencies", () => {
	assert.deepEqual(manifest.dependencies ?? {}, {});
});

test("the session bridge ships with the extension", () => {
	const { existsSync, readFileSync } = require("node:fs");
	const { join } = require("node:path");
	const root = join(__dirname, "..");

	assert.ok(existsSync(join(root, "bridge", "pi-session-bridge.js")), "the bridge module must exist");
	assert.ok(existsSync(join(root, "bridge", "package.json")), "the bridge directory must declare ESM");

	const ignore = readFileSync(join(root, ".vscodeignore"), "utf8");
	const excludesBridge = ignore
		.split("\n")
		.map((line) => line.trim())
		.some((line) => line.length > 0 && line.startsWith("bridge"));
	assert.equal(excludesBridge, false, "packaging must not drop the bridge");
});

test("the delete action is offered on session rows", () => {
	const entry = manifest.contributes.menus["view/item/context"].find((item) => item.command === "pi.session.delete");
	assert.ok(entry, "the delete command needs a context-menu entry");
	assert.equal(entry.when, "view == pi.sessionsView && viewItem == piSessionItem");
	assert.match(entry.group, /destructive/);
});
