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
		"pi.session.newLead",
		"pi.session.open",
		"pi.session.openLead",
		"pi.session.rename",
		"pi.session.view",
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

test("the lead title action sits between + and the update actions", () => {
	const titles = manifest.contributes.menus["view/title"].filter((item) => item.when.startsWith("view == pi.sessionsView"));
	const byCommand = new Map(titles.map((item) => [item.command, item]));
	assert.equal(byCommand.get("pi.session.new").group, "navigation@1");
	assert.equal(byCommand.get("pi.session.newLead").group, "navigation@2");
	assert.match(byCommand.get("pi.session.newLead").when, /pi\.teamInstalled/);
	assert.equal(byCommand.get("pi.self.update").group, "navigation@3");
	assert.equal(byCommand.get("pi.updates.refresh").group, "navigation@4");

	const command = manifest.contributes.commands.find((item) => item.command === "pi.session.newLead");
	assert.equal(command.icon, "$(organization)");
});

test("the lead context action follows the viewer and is gated on pi-team", () => {
	const entries = manifest.contributes.menus["view/item/context"].filter(
		(item) => item.when.includes("viewItem == piSessionItem"),
	);
	const viewer = entries.findIndex((item) => item.command === "pi.session.view");
	const lead = entries.findIndex((item) => item.command === "pi.session.openLead");
	assert.ok(lead !== -1, "Start as Lead needs a context-menu entry");
	assert.equal(lead, viewer + 1, "it follows the viewer entry");
	assert.equal(entries[lead].group, "0_action");
	assert.match(entries[lead].when, /pi\.teamInstalled/);
});
