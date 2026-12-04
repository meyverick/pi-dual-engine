import type { AgentToolResult, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { RETRIEVAL_TOOL_CANDIDATES, resolveRetrievalTool } from "./families.ts";
import { dispatchHandle } from "./handles.ts";
import type { EngineId } from "./types.ts";

export type ToolContent = AgentToolResult<unknown>["content"];

export type EngineOutcome = {
  readonly content: ToolContent;
  readonly isError: boolean;
};

export const MAX_RECOVERY_ENTRIES = 64;

export type RecoveryBuffer = {
  record(toolCallId: string, content: ToolContent): void;
  peek(toolCallId: string): ToolContent | undefined;
  take(toolCallId: string): ToolContent | undefined;
  clear(): void;
};

/** Bounded FIFO buffer keyed by `toolCallId` for protecting `retrieve` payloads across hooks. */
export function createRecoveryBuffer(maxEntries = MAX_RECOVERY_ENTRIES): RecoveryBuffer {
  const entries = new Map<string, ToolContent>();
  return {
    record(toolCallId, content) {
      if (!toolCallId || maxEntries <= 0) return;
      if (entries.has(toolCallId)) entries.delete(toolCallId);
      entries.set(toolCallId, content);
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
    peek(toolCallId) {
      return entries.get(toolCallId);
    },
    take(toolCallId) {
      const entry = entries.get(toolCallId);
      if (entry !== undefined) entries.delete(toolCallId);
      return entry;
    },
    clear() {
      entries.clear();
    },
  };
}

function textBlocks(content: ToolContent): string[] {
  const blocks: string[] = [];
  for (const block of content) {
    if (block.type === "text") blocks.push(block.text);
  }
  return blocks;
}

function textBlocksMatch(recorded: ToolContent, current: ToolContent): boolean {
  const expected = textBlocks(recorded);
  const actual = textBlocks(current);
  if (expected.length !== actual.length) return false;
  return expected.every((value, index) => value === actual[index]);
}

/**
 * Returns restored content if `current`'s text blocks differ from `recorded`, or `undefined` when
 * unchanged. Non-text blocks on `current` (e.g. Pi-normalized images) are preserved.
 */
export function restoreContent(recorded: ToolContent, current: ToolContent): ToolContent | undefined {
  if (textBlocksMatch(recorded, current)) return undefined;
  const nonText = current.filter((block) => block.type !== "text");
  if (nonText.length === 0) return [...recorded];
  const recordedText = recorded.filter((block) => block.type === "text");
  return [...recordedText, ...nonText];
}

export type RetrieveDeps = {
  /** Calls the engine's own retrieval tool. Never rejects for tool failures. */
  readonly resolve: (engine: EngineId, handle: string, ctx: ExtensionToolContext) => Promise<EngineOutcome>;
  readonly recoveries?: RecoveryBuffer;
};

const parameters = Type.Object({
  handle: Type.String({
    description: "Recovery handle from a compression marker: ccr_... or 12-24 lowercase hex.",
  }),
});

function text(value: string): AgentToolResult<unknown> {
  return { content: [{ type: "text", text: value }], details: undefined };
}

/**
 * One model-visible retrieval tool. It owns no store: it dispatches by handle shape and returns
 * the owning engine's result unchanged.
 */
export function createRetrieveTool(deps: RetrieveDeps): ToolDefinition<typeof parameters> {
  return {
    name: "retrieve",
    label: "Retrieve",
    description:
      "Restore an original compressed by Caveman or Headroom. Pass the recovery handle exactly as it appeared in the marker.",
    parameters,
    prepareLoadout: (loadout) => ({
      hiddenDeclarations: Object.values(RETRIEVAL_TOOL_CANDIDATES)
        .flat()
        .filter((name) => loadout.registered.some((tool) => tool.name === name)),
    }),
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      const target = dispatchHandle(params.handle);
      if ("error" in target) {
        const failure = text(target.error);
        deps.recoveries?.record(toolCallId, failure.content);
        return { content: failure.content, details: undefined, isError: true };
      }
      const outcome = await deps.resolve(target.engine, target.handle, ctx);
      deps.recoveries?.record(toolCallId, outcome.content);
      return { content: outcome.content, details: undefined, isError: outcome.isError };
    },
  };
}

/** Run the engine's own tool through the same validation, hooks and permission checks. */
export async function executeEngineTool(
  ctx: ExtensionToolContext,
  engine: EngineId,
  handle: string,
): Promise<EngineOutcome> {
  const callable = Array.isArray(ctx.tools) ? ctx.tools : [];
  // Caveman's own retrieval tool takes `recovery_handle`; its schema rejects any other spelling.
  const outcome = await ctx.executeTool(resolveRetrievalTool(engine, callable), { recovery_handle: handle });
  return { content: outcome.result.content, isError: outcome.isError };
}
