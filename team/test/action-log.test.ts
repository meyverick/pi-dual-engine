import { describe, expect, test } from "bun:test";
import {
  ActionLogStore,
  DEFAULT_ACTION_LOG_CAPACITY,
  MAX_ACTION_SUMMARY_LENGTH,
  summarizeToolExecution,
} from "../src/action-log.ts";

describe("summarizeToolExecution", () => {
  test("formats built-in and team tools concisely", () => {
    expect(summarizeToolExecution("bash", { command: "bun test\n  test/mcp.test.ts" })).toBe(
      "bash: bun test test/mcp.test.ts",
    );
    expect(summarizeToolExecution("read", { path: "src/hub.ts" })).toBe("read src/hub.ts");
    expect(summarizeToolExecution("write", { file_path: "src/new.ts", content: "x".repeat(500) })).toBe(
      "write src/new.ts",
    );
    expect(summarizeToolExecution("edit", { filePath: "src/mcp.ts" })).toBe("edit src/mcp.ts");
    expect(summarizeToolExecution("grep", { pattern: "ActionLogStore" })).toBe("grep ActionLogStore");
    expect(summarizeToolExecution("mcp__team__spawn_agent", { slug: "backend" })).toBe(
      "spawn_agent @backend",
    );
    expect(summarizeToolExecution("mcp__team__despawn_agent", { handle: "@backend" })).toBe(
      "despawn_agent @backend",
    );
    expect(summarizeToolExecution("mcp__team__read_messages", { conversation: "api" })).toBe(
      "read_messages #api",
    );
    expect(summarizeToolExecution("mcp__team__read_messages", {})).toBe("read_messages (inbox)");
    expect(summarizeToolExecution("mcp__team__get_agent_profile", { slug: "lead" })).toBe(
      "get_agent_profile @lead",
    );
    expect(summarizeToolExecution("mcp__team__list_agents", {})).toBe("list_agents");
  });

  test("formats fallback tools with up to 3 short primitive args and caps length at 160", () => {
    const summary = summarizeToolExecution("custom_tool", {
      a: "short",
      b: 42,
      c: true,
      d: "ignored-fourth",
      huge: "x".repeat(200),
      nested: { foo: "bar" },
    });
    expect(summary).toBe("custom_tool a=short b=42 c=true");

    const longCmd = summarizeToolExecution("bash", { command: `echo ${"a".repeat(250)}` });
    expect(longCmd.length).toBe(MAX_ACTION_SUMMARY_LENGTH);
    expect(longCmd.endsWith("...")).toBe(true);
    expect(longCmd.includes("\n")).toBe(false);
  });
});

describe("ActionLogStore", () => {
  test("defaults to 1,000 capacity and rejects invalid capacity", () => {
    const store = new ActionLogStore();
    expect(store.capacity).toBe(DEFAULT_ACTION_LOG_CAPACITY);
    expect(() => new ActionLogStore(0)).toThrow();
    expect(() => new ActionLogStore(-3)).toThrow();
  });

  test("records correlated tool calls in ascending chronological order with ISO-8601 timestamps", () => {
    const store = new ActionLogStore();

    store.recordToolStart({
      agent: "lead",
      toolCallId: "call-1",
      toolName: "read",
      args: { path: "src/index.ts" },
    });
    store.recordToolStart({
      agent: "backend",
      toolCallId: "call-1",
      toolName: "bash",
      args: { command: "bun test" },
    });

    const first = store.recordToolEnd({
      agent: "lead",
      toolCallId: "call-1",
      toolName: "read",
      isError: false,
      durationMs: 12.6,
      nowIso: "2026-12-09T12:00:00.000Z",
    });
    const second = store.recordToolEnd({
      agent: "backend",
      toolCallId: "call-1",
      toolName: "bash",
      isError: true,
      durationMs: 250,
      nowIso: "2026-12-09T12:00:01.000Z",
    });

    expect(first).toEqual({
      id: 1,
      timestamp: "2026-12-09T12:00:00.000Z",
      agent: "lead",
      kind: "tool",
      action: "read",
      summary: "read src/index.ts",
      status: "ok",
      duration_ms: 13,
    });
    expect(second).toEqual({
      id: 2,
      timestamp: "2026-12-09T12:00:01.000Z",
      agent: "backend",
      kind: "tool",
      action: "bash",
      summary: "bash: bun test",
      status: "error",
      duration_ms: 250,
    });

    const all = store.query();
    expect(all.entries.map((e) => e.id)).toEqual([1, 2]);
    expect(all.totalCount).toBe(2);
    expect(all.returnedCount).toBe(2);
    expect(all.truncated).toBe(false);
    expect(all.bufferCapacity).toBe(1000);
  });

  test("falls back to toolName summary when tool_execution_end has no matching start", () => {
    const store = new ActionLogStore();
    const entry = store.recordToolEnd({
      agent: "lead",
      toolCallId: "missing",
      toolName: "grep",
      isError: false,
      nowIso: "2026-12-09T12:00:02.000Z",
    });
    expect(entry?.summary).toBe("grep");
    expect(entry?.status).toBe("ok");
  });

  test("excludes get_action_log from recording", () => {
    const store = new ActionLogStore();
    store.recordToolStart({
      agent: "lead",
      toolCallId: "c1",
      toolName: "mcp__team__get_action_log",
      args: {},
    });
    const entry1 = store.recordToolEnd({
      agent: "lead",
      toolCallId: "c1",
      toolName: "mcp__team__get_action_log",
      isError: false,
    });
    store.recordToolStart({ agent: "backend", toolCallId: "c2", toolName: "get_action_log", args: {} });
    const entry2 = store.recordToolEnd({
      agent: "backend",
      toolCallId: "c2",
      toolName: "get_action_log",
      isError: true,
    });

    expect(entry1).toBeUndefined();
    expect(entry2).toBeUndefined();
    expect(store.query().entries).toEqual([]);
  });

  test("suppresses successful send_message tool duplicates while recording failed send_message", () => {
    const store = new ActionLogStore();

    store.recordToolStart({
      agent: "backend",
      toolCallId: "msg-ok",
      toolName: "mcp__team__send_message",
      args: { to: ["lead"], topic: "api", body: "Ready." },
    });
    const suppressed = store.recordToolEnd({
      agent: "backend",
      toolCallId: "msg-ok",
      toolName: "mcp__team__send_message",
      isError: false,
    });
    expect(suppressed).toBeUndefined();

    const messageEntry = store.recordMessage({
      sender: "backend",
      recipients: ["lead"],
      conversation: "api",
      messageId: 1,
      nowIso: "2026-12-09T12:01:00.000Z",
    });
    expect(messageEntry.kind).toBe("message");
    expect(messageEntry.summary).toBe("send_message -> @lead (#api, #1)");

    store.recordToolStart({
      agent: "lead",
      toolCallId: "msg-err",
      toolName: "mcp__team__send_message",
      args: { to: ["unknown"], body: "Hi" },
    });
    const failed = store.recordToolEnd({
      agent: "lead",
      toolCallId: "msg-err",
      toolName: "mcp__team__send_message",
      isError: true,
    });
    expect(failed?.kind).toBe("tool");
    expect(failed?.status).toBe("error");
    expect(store.query().entries).toHaveLength(2);
  });

  test("filters by agent, respects omitted vs explicit limit, and tracks per-agent eviction", () => {
    const store = new ActionLogStore(3);

    store.recordLifecycle({ agent: "backend", action: "online", nowIso: "2026-12-09T12:00:00.000Z" });
    store.recordLifecycle({ agent: "lead", action: "online", nowIso: "2026-12-09T12:00:01.000Z" });
    store.recordToolStart({ agent: "backend", toolCallId: "b1", toolName: "read", args: { path: "a.ts" } });
    store.recordToolEnd({
      agent: "backend",
      toolCallId: "b1",
      toolName: "read",
      isError: false,
      nowIso: "2026-12-09T12:00:02.000Z",
    });
    // 4th entry evicts backend's 1st entry (id=1).
    store.recordToolStart({ agent: "backend", toolCallId: "b2", toolName: "read", args: { path: "b.ts" } });
    store.recordToolEnd({
      agent: "backend",
      toolCallId: "b2",
      toolName: "read",
      isError: false,
      nowIso: "2026-12-09T12:00:03.000Z",
    });

    const all = store.query();
    expect(all.entries.map((e) => e.id)).toEqual([2, 3, 4]);
    expect(all.totalCount).toBe(3);
    expect(all.returnedCount).toBe(3);
    expect(all.truncated).toBe(true);
    expect(all.bufferCapacity).toBe(3);

    const backendAll = store.query({ agent: "backend" });
    expect(backendAll.entries.map((e) => e.id)).toEqual([3, 4]);
    expect(backendAll.totalCount).toBe(2);
    expect(backendAll.returnedCount).toBe(2);
    expect(backendAll.truncated).toBe(true);

    const leadAll = store.query({ agent: "lead" });
    expect(leadAll.entries.map((e) => e.id)).toEqual([2]);
    expect(leadAll.truncated).toBe(false);

    const backendLimited = store.query({ agent: "backend", limit: 1 });
    expect(backendLimited.entries.map((e) => e.id)).toEqual([4]);
    expect(backendLimited.totalCount).toBe(2);
    expect(backendLimited.returnedCount).toBe(1);
    expect(backendLimited.truncated).toBe(true);
  });

  test("clearPendingForAgent removes only that agent's pending tool calls", () => {
    const store = new ActionLogStore();
    store.recordToolStart({
      agent: "backend",
      toolCallId: "c1",
      toolName: "read",
      args: { path: "secret.ts" },
    });
    store.recordToolStart({ agent: "lead", toolCallId: "c1", toolName: "read", args: { path: "keep.ts" } });

    store.clearPendingForAgent("backend");

    const backendEnd = store.recordToolEnd({
      agent: "backend",
      toolCallId: "c1",
      toolName: "read",
      isError: false,
    });
    const leadEnd = store.recordToolEnd({
      agent: "lead",
      toolCallId: "c1",
      toolName: "read",
      isError: false,
    });

    expect(backendEnd?.summary).toBe("read");
    expect(leadEnd?.summary).toBe("read keep.ts");
  });
});
