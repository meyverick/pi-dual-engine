const test = require("node:test");
const assert = require("node:assert/strict");

const { buildSessionTree, collectSessionSubtree } = require("../dist/pi/session-tree.js");

function summary(filePath, lastActivity, parentSession) {
	return { filePath, id: filePath, lastActivity, ...(parentSession ? { parentSession } : {}) };
}

test("nests a child under its parent newest-first", () => {
	const parent = summary("/s/parent.jsonl", 300);
	const older = summary("/s/older.jsonl", 100, "/s/parent.jsonl");
	const newer = summary("/s/newer.jsonl", 200, "/s/parent.jsonl");
	const tree = buildSessionTree([older, parent, newer]);
	assert.equal(tree.length, 1);
	assert.equal(tree[0].summary.filePath, "/s/parent.jsonl");
	assert.deepEqual(
		tree[0].children.map((child) => child.summary.filePath),
		["/s/newer.jsonl", "/s/older.jsonl"],
	);
});

test("keeps an orphan at the top level with a badge flag", () => {
	const orphan = summary("/s/orphan.jsonl", 100, "/s/missing.jsonl");
	const tree = buildSessionTree([orphan]);
	assert.equal(tree.length, 1);
	assert.equal(tree[0].orphan, true);
	assert.equal(tree[0].children.length, 0);
});

test("a self-reference renders once at the top level", () => {
	const self = summary("/s/self.jsonl", 100, "/s/self.jsonl");
	const tree = buildSessionTree([self]);
	assert.equal(tree.length, 1);
	assert.equal(tree[0].children.length, 0);
});

test("a cycle renders every session once and terminates", () => {
	const a = summary("/s/a.jsonl", 200, "/s/b.jsonl");
	const b = summary("/s/b.jsonl", 100, "/s/a.jsonl");
	const tree = buildSessionTree([a, b]);
	const seen = [];
	const walk = (nodes) => {
		for (const node of nodes) {
			seen.push(node.summary.filePath);
			walk(node.children);
		}
	};
	walk(tree);
	assert.deepEqual([...seen].sort(), ["/s/a.jsonl", "/s/b.jsonl"]);
});

test("collects a subtree deepest-first", () => {
	const parent = summary("/s/parent.jsonl", 300);
	const child = summary("/s/child.jsonl", 200, "/s/parent.jsonl");
	const grandchild = summary("/s/grand.jsonl", 100, "/s/child.jsonl");
	const subtree = collectSessionSubtree("/s/parent.jsonl", [parent, child, grandchild]);
	assert.deepEqual(
		subtree.map((entry) => entry.filePath),
		["/s/grand.jsonl", "/s/child.jsonl", "/s/parent.jsonl"],
	);
});
