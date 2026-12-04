import { describe, expect, test } from "bun:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import {
  createRecoveryBuffer,
  createRetrieveTool,
  type EngineOutcome,
  executeEngineTool,
  MAX_RECOVERY_ENTRIES,
  restoreContent,
  type ToolContent,
} from "../src/retrieve.ts";

type Call = { engine: "caveman" | "headroom"; handle: string };

function tool(resolve: (engine: "caveman" | "headroom", handle: string) => EngineOutcome) {
  const calls: Call[] = [];
  const definition = createRetrieveTool({
    resolve: async (engine, handle) => {
      calls.push({ engine, handle });
      return resolve(engine, handle);
    },
  });
  const run = (handle: string) =>
    definition.execute?.(
      "call-1",
      { handle },
      undefined as never,
      undefined as never,
      {} as ExtensionToolContext,
    ) as Promise<{ content: { type: string; text: string }[]; isError?: boolean }>;
  return { definition, calls, run };
}

describe("single retrieval surface", () => {
  test("upstream retrieval declarations are hidden and stay active", () => {
    const { definition } = tool(() => ({ content: [], isError: false }));
    const changes = definition.prepareLoadout?.({
      declared: [],
      callable: [],
      registered: [
        { name: "caveman_retrieve" },
        { name: "mcp__headroom__headroom_retrieve" },
        { name: "read" },
      ],
      getExposure: () => "direct",
      getNamespace: () => undefined,
      getPromptGuidelines: () => [],
    } as never);
    expect(changes?.hiddenDeclarations).toEqual(["caveman_retrieve", "mcp__headroom__headroom_retrieve"]);
    expect(Object.keys(changes ?? {})).toEqual(["hiddenDeclarations"]);
  });

  test("an adapter that names the tool without the MCP prefix is hidden too", () => {
    const { definition } = tool(() => ({ content: [], isError: false }));
    const changes = definition.prepareLoadout?.({
      declared: [],
      callable: [],
      registered: [{ name: "caveman_retrieve" }, { name: "headroom_retrieve" }],
      getExposure: () => "direct",
      getNamespace: () => undefined,
      getPromptGuidelines: () => [],
    } as never);
    expect(changes?.hiddenDeclarations).toEqual(["caveman_retrieve", "headroom_retrieve"]);
  });

  test("a Caveman handle reaches Caveman and a Headroom handle reaches Headroom", async () => {
    const { calls, run } = tool((engine) => ({ content: [{ type: "text", text: engine }], isError: false }));
    await run("ccr_abc123");
    await run("0aa4e9800c25");
    expect(calls).toEqual([
      { engine: "caveman", handle: "ccr_abc123" },
      { engine: "headroom", handle: "0aa4e9800c25" },
    ]);
  });

  test("an unknown shape queries no engine and fails loudly", async () => {
    const { calls, run } = tool(() => ({ content: [], isError: false }));
    const result = await run("not-a-handle");
    expect(calls).toHaveLength(0);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Unrecognized recovery handle");
  });

  test("the engine's result is returned unchanged, including a large payload", async () => {
    const payload = "x".repeat(120_000);
    const { run } = tool(() => ({ content: [{ type: "text", text: payload }], isError: false }));
    const result = await run("ccr_abc123");
    expect(result.content).toHaveLength(1);
    expect(result.content[0]?.text).toBe(payload);
  });

  test("an engine error stays an error with its bytes intact", async () => {
    const { run } = tool(() => ({ content: [{ type: "text", text: "no such handle" }], isError: true }));
    const result = await run("0aa4e9800c25");
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe("no such handle");
  });

  test("the tool is named retrieve and takes a handle", () => {
    const { definition } = tool(() => ({ content: [], isError: false }));
    expect(definition.name).toBe("retrieve");
    expect(Object.keys(definition.parameters.properties)).toEqual(["handle"]);
  });
});

describe("engine dispatch through ctx.executeTool", () => {
  test("each engine is called by its own tool name and its bytes come back unchanged", async () => {
    const calls: { name: string; args: unknown }[] = [];
    const payload = "y".repeat(120_000);
    const ctx = {
      executeTool: async (name: string, args: unknown) => {
        calls.push({ name, args });
        return { result: { content: [{ type: "text", text: payload }] }, isError: false };
      },
    } as never;
    const caveman = await executeEngineTool(ctx, "caveman", "ccr_abc");
    const headroom = await executeEngineTool(ctx, "headroom", "0aa4e9800c25");
    expect(calls.map((call) => call.name)).toEqual(["caveman_retrieve", "mcp__headroom__headroom_retrieve"]);
    expect(calls[0]?.args).toEqual({ recovery_handle: "ccr_abc" });
    expect(caveman.content[0]).toEqual({ type: "text", text: payload });
    expect(headroom.isError).toBe(false);
  });

  test("a nested tool error is reported as an error, not thrown", async () => {
    const ctx = {
      executeTool: async () => ({ result: { content: [{ type: "text", text: "boom" }] }, isError: true }),
    } as never;
    const outcome = await executeEngineTool(ctx, "headroom", "0aa4e9800c25");
    expect(outcome.isError).toBe(true);
  });

  test("dispatch follows the name the runtime actually registered", async () => {
    const calls: string[] = [];
    const ctx = {
      tools: [{ name: "headroom_retrieve" }],
      executeTool: async (name: string) => {
        calls.push(name);
        return { result: { content: [{ type: "text", text: "ok" }] }, isError: false };
      },
    } as never;
    const outcome = await executeEngineTool(ctx, "headroom", "0aa4e9800c25");
    expect(calls).toEqual(["headroom_retrieve"]);
    expect(outcome.isError).toBe(false);
  });
});

describe("recovery buffer and content restoration", () => {
  test("restoreContent returns undefined when text blocks match, even if image blocks changed", () => {
    const recorded: ToolContent = [
      { type: "text", text: "original payload" },
      { type: "image", data: "raw", mimeType: "image/png" },
    ];
    const current: ToolContent = [
      { type: "text", text: "original payload" },
      { type: "image", data: "resized", mimeType: "image/jpeg" },
    ];
    expect(restoreContent(recorded, current)).toBeUndefined();
  });

  test("restoreContent restores exact recorded text while preserving non-text blocks on current", () => {
    const recorded: ToolContent = [{ type: "text", text: "full recovered text" }];
    const current: ToolContent = [
      { type: "text", text: "[CommandResult] full: ccr://ccr_obj_new" },
      { type: "image", data: "resized", mimeType: "image/png" },
    ];
    expect(restoreContent(recorded, current)).toEqual([
      { type: "text", text: "full recovered text" },
      { type: "image", data: "resized", mimeType: "image/png" },
    ]);
  });

  test("restoreContent returns recorded blocks when current has only text", () => {
    const recorded: ToolContent = [
      { type: "text", text: "part 1" },
      { type: "text", text: "part 2" },
    ];
    const current: ToolContent = [{ type: "text", text: "[CommandResult] masked" }];
    expect(restoreContent(recorded, current)).toEqual(recorded);
  });

  test("buffer evicts oldest entries FIFO past capacity and supports peek/take/clear", () => {
    const buffer = createRecoveryBuffer(3);
    buffer.record("id-1", [{ type: "text", text: "one" }]);
    buffer.record("id-2", [{ type: "text", text: "two" }]);
    buffer.record("id-3", [{ type: "text", text: "three" }]);
    buffer.record("id-4", [{ type: "text", text: "four" }]);

    expect(buffer.peek("id-1")).toBeUndefined();
    expect(buffer.peek("id-2")).toEqual([{ type: "text", text: "two" }]);
    expect(buffer.take("id-2")).toEqual([{ type: "text", text: "two" }]);
    expect(buffer.peek("id-2")).toBeUndefined();

    buffer.clear();
    expect(buffer.peek("id-3")).toBeUndefined();
    expect(buffer.peek("id-4")).toBeUndefined();
  });

  test("default buffer capacity is MAX_RECOVERY_ENTRIES (64)", () => {
    expect(MAX_RECOVERY_ENTRIES).toBe(64);
    const buffer = createRecoveryBuffer();
    for (let index = 0; index < 65; index += 1) {
      buffer.record(`call-${index}`, [{ type: "text", text: `payload-${index}` }]);
    }
    expect(buffer.peek("call-0")).toBeUndefined();
    expect(buffer.peek("call-1")).toEqual([{ type: "text", text: "payload-1" }]);
    expect(buffer.peek("call-64")).toEqual([{ type: "text", text: "payload-64" }]);
  });

  test("createRetrieveTool records Caveman, Headroom, and error outcomes by toolCallId", async () => {
    const recoveries = createRecoveryBuffer();
    const definition = createRetrieveTool({
      recoveries,
      resolve: async (engine) =>
        engine === "caveman"
          ? { content: [{ type: "text", text: "caveman-bytes" }], isError: false }
          : { content: [{ type: "text", text: "headroom-error" }], isError: true },
    });

    await definition.execute?.(
      "call-cav",
      { handle: "ccr_abc123" },
      undefined as never,
      undefined as never,
      {} as ExtensionToolContext,
    );
    await definition.execute?.(
      "call-hdr",
      { handle: "0aa4e9800c25" },
      undefined as never,
      undefined as never,
      {} as ExtensionToolContext,
    );
    await definition.execute?.(
      "call-bad",
      { handle: "unknown-shape" },
      undefined as never,
      undefined as never,
      {} as ExtensionToolContext,
    );

    expect(recoveries.peek("call-cav")).toEqual([{ type: "text", text: "caveman-bytes" }]);
    expect(recoveries.peek("call-hdr")).toEqual([{ type: "text", text: "headroom-error" }]);
    expect(recoveries.peek("call-bad")).toBeDefined();
  });
});
