import { afterEach, describe, expect, test } from "bun:test";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { registerTeamCommand } from "../src/commands.ts";
import { formatTeamFooterStatus, TEAM_NUDGE_CUSTOM_TYPE, TeamRuntimeController } from "../src/hooks.ts";
import { startTeamHub } from "../src/hub.ts";
import { resolveAgentPersona } from "../src/roster.ts";
import { registerTeamRenderers } from "../src/ui.ts";
import { ENV_WORKER_SESSION_ID } from "../src/workers.ts";

const tempDirs: string[] = [];
const controllers: { ctrl: TeamRuntimeController; ctx: ExtensionCommandContext }[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-team-cmd-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (controllers.length > 0) {
    const item = controllers.pop();
    if (item) await item.ctrl.onSessionShutdown(item.ctx);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("/team command and TUI renderers", () => {
  test("inspects status, views chat history without advancing LLM cursors, completes args, and manually despawns workers", async () => {
    const cwd = makeDir();
    mkdirSync(join(cwd, ".agents", "backend"), { recursive: true });
    mkdirSync(join(cwd, ".agents", "frontend"), { recursive: true });
    writeFileSync(
      join(cwd, ".agents", "backend", "AGENTS.md"),
      "---\nname: backend\ndescription: Backend specialist.\n---\n# Backend\n",
      "utf8",
    );
    writeFileSync(
      join(cwd, ".agents", "frontend", "AGENTS.md"),
      "---\nname: frontend\ndescription: Frontend specialist.\n---\n# Frontend\n",
      "utf8",
    );

    let cmdHandler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
    let completions: ((prefix: string) => { value: string }[] | null) | undefined;
    const notices: { message: string; type?: string }[] = [];
    const statuses: (string | undefined)[] = [];

    const fakePi = {
      registerCommand(
        name: string,
        opts: { handler: typeof cmdHandler; getArgumentCompletions?: typeof completions },
      ) {
        if (name === "team") {
          cmdHandler = opts.handler;
          completions = opts.getArgumentCompletions;
        }
      },
      registerMcpServer() {},
      unregisterMcpServer() {},
      sendMessage() {},
    } as unknown as ExtensionAPI;

    const fakeCtx = {
      cwd,
      mode: "tui",
      hasUI: true,
      isIdle: () => true,
      isProjectTrusted: () => true,
      sessionManager: {},
      ui: {
        setStatus(_key: string, text: string | undefined) {
          statuses.push(text);
        },
        notify(message: string, type?: string) {
          notices.push({ message, type });
        },
      },
    } as unknown as ExtensionCommandContext;

    const controller = new TeamRuntimeController(fakePi, {
      env: {},
      startHubFn: (opts) =>
        startTeamHub({
          ...opts,
          workerOptions: {
            spawnProcessFn: (spawnOpts) => {
              const emitter = new EventEmitter();
              const stdin = new PassThrough();
              const stdout = new PassThrough();
              const stderr = new PassThrough();
              stdin.resume();
              stdin.on("end", () => queueMicrotask(() => emitter.emit("exit", 0, null)));
              queueMicrotask(() => {
                controller.hub?.workers.markWorkerReady(spawnOpts.env[ENV_WORKER_SESSION_ID] ?? "");
              });
              return Object.assign(emitter, {
                stdin,
                stdout,
                stderr,
                pid: 60606,
                kill: () => true,
              }) as unknown as ChildProcessWithoutNullStreams;
            },
          },
        }),
    });

    registerTeamCommand(fakePi, controller);
    await controller.onSessionStart(fakeCtx);
    controllers.push({ ctrl: controller, ctx: fakeCtx });

    const hub = controller.hub;
    const backendPersona = resolveAgentPersona(cwd, "backend");
    if (!hub || !backendPersona) throw new Error("Expected hub and backendPersona");
    await hub.workers.spawnWorker(backendPersona);

    // Post an unread message addressed to main
    hub.conversations.sendMessage({
      sender: "backend",
      to: ["main"],
      topic: "apply-plan",
      body: "Applied migration #1.",
    });

    // /team inspects spawned agents, catalog, and conversations
    await cmdHandler?.("", fakeCtx);
    const statusText = notices[notices.length - 1]?.message ?? "";
    expect(statusText).toContain("Spawned agents: @backend [idle]");
    expect(statusText).toContain("@backend (online/idle)");
    expect(statusText).toContain("@frontend (not_spawned)");
    expect(statusText).toContain("#apply-plan (1 unread, 1 total)");

    // /team chat <conversation> displays history WITHOUT advancing main's read_cursor
    await cmdHandler?.("chat apply-plan", fakeCtx);
    expect(notices[notices.length - 1]?.message).toContain("[#1] @backend: Applied migration #1.");
    expect(hub.conversations.getUnreadTotal("main")).toBe(1);

    // Completions suggest chat conversations and running workers for despawn
    expect(completions?.("")?.map((c) => c.value)).toEqual(["chat", "despawn"]);
    expect(completions?.("chat ")?.map((c) => c.value)).toEqual(["chat apply-plan"]);
    expect(completions?.("despawn ")?.map((c) => c.value)).toEqual(["despawn backend"]);

    // /team despawn backend stops the worker cleanly
    await cmdHandler?.("despawn backend", fakeCtx);
    expect(notices[notices.length - 1]?.message).toContain("Despawned @backend.");
    expect(hub.workers.hasHandle("backend")).toBe(false);

    // Error branches
    await cmdHandler?.("despawn main", fakeCtx);
    expect(notices[notices.length - 1]?.type).toBe("error");
    await cmdHandler?.("despawn frontend", fakeCtx);
    expect(notices[notices.length - 1]?.type).toBe("error");
    await cmdHandler?.("chat missing", fakeCtx);
    expect(notices[notices.length - 1]?.type).toBe("error");
    await cmdHandler?.("unknown-sub", fakeCtx);
    expect(notices[notices.length - 1]?.type).toBe("error");
  });

  test("registers nudge message renderer, mcp__team__* tool renderers, and footer formatting", () => {
    expect(formatTeamFooterStatus({ activeWorkers: 0, workingWorkers: 0, unreadTotal: 0 })).toBeUndefined();
    expect(formatTeamFooterStatus({ activeWorkers: 2, workingWorkers: 1, unreadTotal: 3 })).toBe(
      "team: 2 agents (1 working) | 3 unread",
    );

    let msgRenderer:
      | ((msg: unknown, opts: { outputPad: number }, theme: unknown) => { text?: string })
      | undefined;
    let toolFactory:
      | ((name: string, next: () => unknown) => Record<string, (...args: unknown[]) => unknown>)
      | undefined;

    const fakePi = {
      registerMessageRenderer(type: string, fn: typeof msgRenderer) {
        if (type === TEAM_NUDGE_CUSTOM_TYPE) msgRenderer = fn;
      },
      registerToolRenderer(fn: typeof toolFactory) {
        toolFactory = fn;
      },
    } as unknown as ExtensionAPI;

    registerTeamRenderers(fakePi);
    expect(msgRenderer).toBeDefined();
    expect(toolFactory).toBeDefined();

    const theme = {
      fg: (_color: string, s: string) => s,
      bold: (s: string) => s,
    };

    const nudgeComp = msgRenderer?.(
      { content: "[team] New messages in #plan (1 unread from @backend)." },
      { outputPad: 0 },
      theme,
    );
    expect(JSON.stringify(nudgeComp)).toContain("New messages in #plan");

    // Non-team tools pass through to next()
    let passedThrough = false;
    toolFactory?.("bash", () => {
      passedThrough = true;
      return {};
    });
    expect(passedThrough).toBe(true);

    const spawnRenderer = toolFactory?.("mcp__team__spawn_agent", () => ({}));
    const spawnCall = spawnRenderer?.renderCall?.({ slug: "backend" }, theme, {});
    expect(JSON.stringify(spawnCall)).toContain("team:spawn_agent");
    expect(JSON.stringify(spawnCall)).toContain("@backend");

    const spawnRes = spawnRenderer?.renderResult?.(
      {
        content: [{ type: "text", text: "Spawned @backend" }],
        structuredContent: {
          handle: "backend",
          model: "anthropic/claude-sonnet-4-5",
          thinking: "xhigh",
        },
      },
      { expanded: false, isPartial: false },
      theme,
      {},
    );
    expect(JSON.stringify(spawnRes)).toContain("Spawned @backend");
    expect(JSON.stringify(spawnRes)).toContain("anthropic/claude-sonnet-4-5:xhigh");

    const sendRenderer = toolFactory?.("mcp__team__send_message", () => ({}));
    const sendRes = sendRenderer?.renderResult?.(
      {
        content: [{ type: "text", text: "Sent" }],
        structuredContent: {
          conversation: "plan",
          message: { sender: "main", body: "Please execute wave 1." },
        },
      },
      { expanded: false, isPartial: false },
      theme,
      {},
    );
    expect(JSON.stringify(sendRes)).toContain("@main -> #plan: Please execute wave 1.");

    // Partial, error, despawn_agent, and read_messages renderer branches
    const spawnPartial = spawnRenderer?.renderResult?.(
      { content: [] },
      { expanded: false, isPartial: true },
      theme,
      {},
    );
    expect(JSON.stringify(spawnPartial)).toContain("Spawning...");

    const spawnErr = spawnRenderer?.renderResult?.(
      { isError: true, content: [{ type: "text", text: "Unknown specialist" }] },
      { expanded: false, isPartial: false },
      theme,
      {},
    );
    expect(JSON.stringify(spawnErr)).toContain("Unknown specialist");

    const despawnRenderer = toolFactory?.("mcp__team__despawn_agent", () => ({}));
    const despawnCall = despawnRenderer?.renderCall?.({ handle: "backend" }, theme, {});
    expect(JSON.stringify(despawnCall)).toContain("team:despawn_agent");
    expect(JSON.stringify(despawnCall)).toContain("@backend");
    const despawnPartial = despawnRenderer?.renderResult?.(
      { content: [] },
      { expanded: false, isPartial: true },
      theme,
      {},
    );
    expect(JSON.stringify(despawnPartial)).toContain("Stopping...");
    const despawnRes = despawnRenderer?.renderResult?.(
      { content: [], structuredContent: { handle: "backend" } },
      { expanded: false, isPartial: false },
      theme,
      {},
    );
    expect(JSON.stringify(despawnRes)).toContain("Despawned @backend");

    const readRenderer = toolFactory?.("mcp__team__read_messages", () => ({}));
    expect(JSON.stringify(readRenderer?.renderCall?.({}, theme, {}))).toContain("inbox");
    expect(JSON.stringify(readRenderer?.renderCall?.({ conversation: "plan" }, theme, {}))).toContain(
      "#plan",
    );

    const fiveMessages = [1, 2, 3, 4, 5].map((id) => ({
      id,
      sender: id % 2 === 0 ? "backend" : "main",
      body: `Message #${id}`,
    }));
    const collapsedRead = readRenderer?.renderResult?.(
      { content: [], structuredContent: { messages: fiveMessages } },
      { expanded: false, isPartial: false },
      theme,
      {},
    );
    expect(JSON.stringify(collapsedRead)).toContain("1 earlier");
    expect(JSON.stringify(collapsedRead)).toContain("Message #5");

    const expandedRead = readRenderer?.renderResult?.(
      { content: [], structuredContent: { messages: fiveMessages } },
      { expanded: true, isPartial: false },
      theme,
      {},
    );
    expect(JSON.stringify(expandedRead)).toContain("Message #1");
    expect(JSON.stringify(expandedRead)).not.toContain("1 earlier");

    const logRenderer = toolFactory?.("mcp__team__get_action_log", () => ({}));
    const logCallFiltered = logRenderer?.renderCall?.({ agent: "@backend", limit: 10 }, theme, {});
    expect(JSON.stringify(logCallFiltered)).toContain("team:get_action_log");
    expect(JSON.stringify(logCallFiltered)).toContain("@backend");
    expect(JSON.stringify(logCallFiltered)).toContain("(last 10)");

    const logCallAll = logRenderer?.renderCall?.({}, theme, {});
    expect(JSON.stringify(logCallAll)).toContain("all");

    const sevenLogLines = [1, 2, 3, 4, 5, 6, 7].map(
      (i) => `[#${i}] 2026-12-09T12:00:0${i}.000Z @backend [tool] read f${i}.ts (ok, ${i}ms)`,
    );
    const collapsedLog = logRenderer?.renderResult?.(
      { content: [{ type: "text", text: sevenLogLines.join("\n") }] },
      { expanded: false, isPartial: false },
      theme,
      {},
    );
    expect(JSON.stringify(collapsedLog)).toContain("2 earlier");
    expect(JSON.stringify(collapsedLog)).toContain("f7.ts");
    expect(JSON.stringify(collapsedLog)).not.toContain("f1.ts");

    const expandedLog = logRenderer?.renderResult?.(
      { content: [{ type: "text", text: sevenLogLines.join("\n") }] },
      { expanded: true, isPartial: false },
      theme,
      {},
    );
    expect(JSON.stringify(expandedLog)).toContain("f1.ts");
    expect(JSON.stringify(expandedLog)).toContain("f7.ts");
    expect(JSON.stringify(expandedLog)).not.toContain("earlier");
  });
});
