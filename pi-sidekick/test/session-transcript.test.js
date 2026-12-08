const test = require("node:test");
const assert = require("node:assert/strict");

const { renderSessionTranscript, renderBoundedTranscript } = require("../dist/pi/session-transcript.js");

function header(id = "abc") {
	return JSON.stringify({ type: "session", id, timestamp: "2026-01-01T00:00:00.000Z", cwd: "/w" });
}

test("renders user and assistant turns with names and model changes", () => {
	const content = [
		header(),
		JSON.stringify({ type: "session_info", id: "i1", name: "linked work" }),
		JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "do the thing" } }),
		JSON.stringify({
			type: "message",
			id: "m2",
			message: { role: "assistant", content: [{ type: "text", text: "done" }], model: "claude-sonnet" },
		}),
		JSON.stringify({ type: "model_change", id: "mc1", provider: "anthropic", modelId: "claude-opus" }),
		JSON.stringify({ type: "thinking_level_change", id: "t1", thinkingLevel: "high" }),
		JSON.stringify({ type: "custom_message", id: "c1", customType: "my-ext", content: "injected note" }),
	].join("\n");
	const rendered = renderSessionTranscript(content);
	assert.match(rendered, /linked work/);
	assert.match(rendered, /do the thing/);
	assert.match(rendered, /done/);
	assert.match(rendered, /model changed to anthropic\/claude-opus/);
	assert.match(rendered, /thinking level changed to high/);
	assert.match(rendered, /injected note/);
});

test("skips malformed lines", () => {
	const content = [header(), "not json at all", JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "kept" } })].join(
		"\n",
	);
	const rendered = renderSessionTranscript(content);
	assert.match(rendered, /kept/);
});

test("bounds a large transcript with a truncation header", () => {
	const tail = JSON.stringify({ type: "message", id: "m9", message: { role: "user", content: "tail prompt" } });
	const filler = `{"type":"message","id":"x","message":{"role":"assistant","content":"${"z".repeat(2000)}"}}\n`;
	const content = `${header()}\n${filler.repeat(50)}${tail}\n`;
	const bounded = renderBoundedTranscript(content, 1024);
	assert.equal(bounded.truncated, true);
	assert.match(bounded.content, /truncated/);
	assert.match(bounded.content, /tail prompt/);
});
