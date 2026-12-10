import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_AUTO_TURNS, TEAM_NUDGE_CUSTOM_TYPE, TeamRuntimeController } from "../src/hooks.ts";
import { MCP_RUNTIME_REGISTER_EVENT, MCP_RUNTIME_TOOL_CALL_EVENT } from "../src/mcp-registration.ts";
import { reconcileProjectSkills } from "../src/project-skills.ts";
import { ENV_HUB_TOKEN, ENV_HUB_URL, ENV_WORKER_AGENT, ENV_WORKER_SESSION_ID } from "../src/workers.ts";

const tempDirs: string[] = [];
const controllers: { ctrl: TeamRuntimeController; ctx: ExtensionContext }[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-team-hooks-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  process.exitCode = 0;
  while (controllers.length > 0) {
    const item = controllers.pop();
    if (item) await item.ctrl.onSessionShutdown(item.ctx);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("TeamRuntimeController (Hub Mode vs Worker Mode)", () => {
  test("factory/constructor is completely inert until session_start, and Hub Mode starts loopback hub without mutating mcp.json", async () => {
    const cwd = makeDir();
    const registeredMcp: { name: string; config: Record<string, unknown> }[] = [];
    const unregisteredMcp: string[] = [];
    const statuses: { key: string; text: string | undefined }[] = [];
    const sentMessages: { msg: Record<string, unknown>; opts: Record<string, unknown> }[] = [];
    const notices: { message: string; type?: string }[] = [];
    let isIdle = true;

    const fakePi = {
      registerMcpServer(name: string, config: Record<string, unknown>) {
        registeredMcp.push({ name, config });
      },
      unregisterMcpServer(name: string) {
        unregisteredMcp.push(name);
      },
      sendMessage(msg: Record<string, unknown>, opts: Record<string, unknown>) {
        sentMessages.push({ msg, opts });
      },
    } as unknown as ExtensionAPI;

    const fakeCtx = {
      cwd,
      mode: "tui",
      hasUI: true,
      isIdle: () => isIdle,
      isProjectTrusted: () => true,
      sessionManager: {
        getSessionFile: () => join(cwd, "main.jsonl"),
        getSessionDir: () => cwd,
      },
      ui: {
        setStatus(key: string, text: string | undefined) {
          statuses.push({ key, text });
        },
        notify(message: string, type?: string) {
          notices.push({ message, type });
        },
      },
    } as unknown as ExtensionContext;

    // Constructor starts nothing (non-session Pi invocations stay inert)
    const reconciled: { cwd: string; trusted: boolean }[] = [];
    const ctrl = new TeamRuntimeController(fakePi, {
      env: {},
      maxAutonomousWakeups: 2,
      reconcileSkillsFn: (options) => {
        reconciled.push({ cwd: options.cwd, trusted: options.trusted });
        return {
          projectRoot: options.cwd,
          skillsRoot: join(options.cwd, ".agents", "skills"),
          personasRoot: join(options.cwd, ".agents"),
          personaResults: [],
          retiredResults: [],
        };
      },
    });
    expect(ctrl.hub).toBeUndefined();
    expect(registeredMcp).toHaveLength(0);

    await ctrl.onSessionStart(fakeCtx);
    controllers.push({ ctrl, ctx: fakeCtx });

    expect(reconciled).toEqual([{ cwd, trusted: true }]);

    expect(ctrl.hub).toBeDefined();
    expect(registeredMcp).toHaveLength(1);
    expect(registeredMcp[0]?.name).toBe("team");
    expect(String(registeredMcp[0]?.config.url)).toContain("http://127.0.0.1:");
    expect(registeredMcp[0]?.config.exposure).toBe("direct");
    expect(existsSync(join(cwd, "mcp.json"))).toBe(false);
    expect(existsSync(join(cwd, ".pi"))).toBe(false);

    // Hub Mode leaves prompt contextFiles untouched and contributes no persona skills to a plain session
    const contextFiles = [{ path: join(cwd, "AGENTS.md"), content: "workspace" }];
    ctrl.onBeforeAgentStart({ systemPromptOptions: { contextFiles } as never }, fakeCtx);
    expect(contextFiles).toHaveLength(1);
    expect(ctrl.onResourcesDiscover(fakeCtx)).toBeUndefined();

    // Idle wakeup when message arrives for main
    const hub = ctrl.hub;
    if (!hub) throw new Error("Expected hub");
    const msg1 = hub.conversations.sendMessage({
      sender: "backend",
      to: ["main"],
      topic: "plan",
      body: "Step 1 done",
    });
    await ctrl.handleIncomingMessage({
      conversation: msg1.conversation,
      sender: "backend",
      messageId: msg1.message.id,
      participants: msg1.participants,
    });
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]?.msg.customType).toBe(TEAM_NUDGE_CUSTOM_TYPE);
    expect(sentMessages[0]?.opts).toEqual({ triggerTurn: true, deliverAs: "followUp" });

    // Busy run shows arrival toast without interrupting turn, then coalesces at agent_before_settle
    isIdle = false;
    const msg2 = hub.conversations.sendMessage({
      sender: "backend",
      to: ["main"],
      topic: "plan",
      body: "Step 2 done",
    });
    const msg3 = hub.conversations.sendMessage({
      sender: "frontend",
      to: ["main"],
      topic: "ui",
      body: "UI ready",
    });
    await ctrl.handleIncomingMessage({
      conversation: msg2.conversation,
      sender: "backend",
      messageId: msg2.message.id,
      participants: msg2.participants,
    });
    await ctrl.handleIncomingMessage({
      conversation: msg3.conversation,
      sender: "frontend",
      messageId: msg3.message.id,
      participants: msg3.participants,
    });
    expect(sentMessages).toHaveLength(1); // No mid-turn sendMessage
    expect(notices.some((n) => n.message.includes("#plan"))).toBe(true);

    const settle1 = await ctrl.onAgentBeforeSettle([], fakeCtx);
    expect(settle1?.continue).toBe(true);
    expect(settle1?.entries).toHaveLength(1);
    expect(JSON.stringify(settle1?.entries[0])).toContain("#plan");
    expect(JSON.stringify(settle1?.entries[0])).toContain("#ui");

    // Re-entering agent_before_settle with no newer messages returns undefined (watermark prevents loop)
    expect(await ctrl.onAgentBeforeSettle([], fakeCtx)).toBeUndefined();

    // Autonomous wakeup cap (2) reached -> suppresses 3rd wakeup and warns once
    const msg4 = hub.conversations.sendMessage({
      sender: "backend",
      to: ["main"],
      topic: "plan",
      body: "Step 3",
    });
    isIdle = true;
    await ctrl.handleIncomingMessage({
      conversation: msg4.conversation,
      sender: "backend",
      messageId: msg4.message.id,
      participants: msg4.participants,
    });
    expect(sentMessages).toHaveLength(1);
    expect(notices.some((n) => n.message.includes("wakeup cap (2) reached"))).toBe(true);

    // Human input resets cap; Escape abort pauses until newer message or human prompt
    ctrl.onHumanInput();
    expect(ctrl.stateSnapshot.autonomousCount).toBe(0);
    ctrl.onAgentSettled(true, fakeCtx);
    expect(ctrl.stateSnapshot.abortedPaused).toBe(true);
    expect(await ctrl.onAgentBeforeSettle([], fakeCtx)).toBeUndefined();

    // Shutdown unregisters MCP and clears footer
    await ctrl.onSessionShutdown(fakeCtx);
    controllers.pop();
    expect(unregisteredMcp).toEqual(["team"]);
    expect(statuses[statuses.length - 1]).toEqual({ key: "team", text: undefined });
  });

  test("Worker Mode connects to parent's hub, stacks stripped AGENTS.md, gates skills on trust, and skips nested hub & TUI", async () => {
    const cwd = makeDir();
    mkdirSync(join(cwd, ".agents", "backend", "skills", "db-migrate"), { recursive: true });
    writeFileSync(
      join(cwd, ".agents", "backend", "AGENTS.md"),
      [
        "---",
        "name: backend",
        "description: Backend specialist.",
        "metadata:",
        "  model: anthropic/claude-sonnet-4-5",
        "  thinking: xhigh",
        "---",
        "",
        "# Backend Worker Prompt",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(cwd, ".agents", "backend", "skills", "db-migrate", "SKILL.md"),
      "---\nname: db-migrate\ndescription: Run migrations.\n---\n# Body\n",
      "utf8",
    );
    // A lead persona with its own skills must not leak into a spawned worker.
    mkdirSync(join(cwd, ".agents", "lead", "skills", "coord"), { recursive: true });
    writeFileSync(
      join(cwd, ".agents", "lead", "skills", "coord", "SKILL.md"),
      "---\nname: coord\ndescription: Coordination skill.\n---\n# Body\n",
      "utf8",
    );

    const registeredMcp: { name: string; config: Record<string, unknown> }[] = [];
    let trusted = true;
    let closedClient = false;
    const workerSent: unknown[] = [];
    let pendingItems: {
      conversation: string;
      latestMessageId: number;
      unreadCount: number;
      senders: string[];
    }[] = [];
    let ackCount = 0;
    let reconnectCallback: (() => void) | undefined;
    let failSend = false;

    const fakePi = {
      registerMcpServer(name: string, config: Record<string, unknown>) {
        registeredMcp.push({ name, config });
      },
      unregisterMcpServer() {},
      sendMessage(message: unknown) {
        if (failSend) throw new Error("send failed");
        workerSent.push(message);
      },
    } as unknown as ExtensionAPI;

    const rpcCtx = {
      cwd,
      mode: "rpc",
      hasUI: true, // RPC mode provides an extension UI bridge; worker MUST still skip TUI calls!
      isIdle: () => true,
      isProjectTrusted: () => trusted,
      sessionManager: {},
      ui: {
        setStatus() {
          throw new Error("Worker must never call ctx.ui.setStatus");
        },
        notify() {
          throw new Error("Worker must never call ctx.ui.notify");
        },
      },
    } as unknown as ExtensionContext;

    const workerCtrl = new TeamRuntimeController(fakePi, {
      env: {
        [ENV_HUB_URL]: "http://127.0.0.1:43210",
        [ENV_HUB_TOKEN]: "tok-abc",
        [ENV_WORKER_AGENT]: "backend",
        [ENV_WORKER_SESSION_ID]: "sess-99",
      },
      reconcileSkillsFn: () => {
        throw new Error("Worker must never reconcile project skills");
      },
      connectWorkerFn: async (options) => {
        reconnectCallback = options.onReconnect;
        return {
          getPendingNudges: async () => ({ items: pendingItems, unreadTotal: pendingItems.length }),
          ackNotified: async () => {
            ackCount += 1;
            pendingItems = [];
          },
          close: () => {
            closedClient = true;
          },
        } as never;
      },
    });

    await workerCtrl.onSessionStart(rpcCtx);
    controllers.push({ ctrl: workerCtrl, ctx: rpcCtx });

    expect(workerCtrl.hub).toBeUndefined();
    expect(registeredMcp).toEqual([
      {
        name: "team",
        config: {
          url: "http://127.0.0.1:43210/mcp",
          headers: {
            Authorization: "Bearer tok-abc",
            "X-Team-Session-Id": "sess-99",
          },
          exposure: "direct",
          description: "Unified team catalog and async peer messaging.",
        },
      },
    ]);

    // Trusted vs untrusted skill discovery
    expect(workerCtrl.onResourcesDiscover(rpcCtx)).toEqual({
      skillPaths: [join(cwd, ".agents", "backend", "skills")],
    });
    trusted = false;
    expect(workerCtrl.onResourcesDiscover(rpcCtx)).toBeUndefined();

    // Stacked frontmatter-stripped AGENTS.md without duplication across turns
    const contextFiles = [
      { path: "/global/AGENTS.md", content: "global" },
      { path: join(cwd, "AGENTS.md"), content: "workspace" },
    ];
    workerCtrl.onBeforeAgentStart({ systemPromptOptions: { contextFiles } as never }, rpcCtx);
    workerCtrl.onBeforeAgentStart({ systemPromptOptions: { contextFiles } as never }, rpcCtx);
    expect(contextFiles).toHaveLength(3);
    expect(contextFiles[2]).toEqual({
      path: join(cwd, ".agents", "backend", "AGENTS.md"),
      content: "# Backend Worker Prompt",
    });

    // A reconnect sweep delivers a nudge that arrived while the stream was down
    pendingItems = [{ conversation: "plan", latestMessageId: 7, unreadCount: 1, senders: ["main"] }];
    reconnectCallback?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(workerSent).toHaveLength(1);
    expect(ackCount).toBe(1);

    // The settle sweep recovers a message that arrived after the last boundary
    pendingItems = [{ conversation: "plan", latestMessageId: 8, unreadCount: 1, senders: ["main"] }];
    workerCtrl.onAgentSettled(false, rpcCtx);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(workerSent).toHaveLength(2);
    expect(ackCount).toBe(2);

    // A failed send leaves the nudge unacknowledged so the next sweep retries it
    pendingItems = [{ conversation: "plan", latestMessageId: 9, unreadCount: 1, senders: ["main"] }];
    failSend = true;
    workerCtrl.onAgentSettled(false, rpcCtx);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(workerSent).toHaveLength(2);
    expect(ackCount).toBe(2);
    failSend = false;
    workerCtrl.onAgentSettled(false, rpcCtx);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(workerSent).toHaveLength(3);
    expect(ackCount).toBe(3);

    // Nothing pending: no duplicate nudge
    workerCtrl.onAgentSettled(false, rpcCtx);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(workerSent).toHaveLength(3);

    await workerCtrl.onSessionShutdown(rpcCtx);
    controllers.pop();
    expect(closedClient).toBe(true);
  });

  test("Hub Mode registers through the adapter when one answers, warms up with list_agents, and disposes on shutdown", async () => {
    const cwd = makeDir();
    const emitted: { channel: string; data: Record<string, unknown> }[] = [];
    const registeredMcp: { name: string; config: Record<string, unknown> }[] = [];
    const unregisteredMcp: string[] = [];
    let adapterDisposed = 0;
    const fakePi = {
      events: {
        emit(channel: string, data: Record<string, unknown>) {
          emitted.push({ channel, data });
          if (channel === MCP_RUNTIME_REGISTER_EVENT) {
            data.result = {
              ok: true,
              registration: {
                dispose: async () => {
                  adapterDisposed += 1;
                },
              },
            };
          } else if (channel === MCP_RUNTIME_TOOL_CALL_EVENT) {
            data.result = Promise.resolve({ ok: true, result: { content: [] } });
          }
        },
        on() {
          return () => {};
        },
      },
      registerMcpServer(name: string, config: Record<string, unknown>) {
        registeredMcp.push({ name, config });
      },
      unregisterMcpServer(name: string) {
        unregisteredMcp.push(name);
      },
      sendMessage() {},
    } as unknown as ExtensionAPI;
    const ctx = {
      cwd,
      mode: "tui",
      hasUI: true,
      isIdle: () => true,
      isProjectTrusted: () => true,
      sessionManager: {
        getSessionFile: () => join(cwd, "main.jsonl"),
        getSessionDir: () => cwd,
      },
      ui: { setStatus() {}, notify() {} },
    } as unknown as ExtensionContext;

    const ctrl = new TeamRuntimeController(fakePi, {
      env: {},
      reconcileSkillsFn: (() => ({
        projectRoot: cwd,
        skillsRoot: join(cwd, ".agents", "skills"),
        personasRoot: join(cwd, ".agents"),
        personaResults: [],
        retiredResults: [],
      })) as never,
    });
    await ctrl.onSessionStart(ctx);
    controllers.push({ ctrl, ctx });

    expect(ctrl.hub).toBeDefined();
    expect(ctrl.stateSnapshot.mcpRegistered).toBe(true);
    expect(registeredMcp).toHaveLength(0);
    const registerEmission = emitted.find((e) => e.channel === MCP_RUNTIME_REGISTER_EVENT);
    expect(registerEmission?.data.name).toBe("team");
    const definition = registerEmission?.data.definition as Record<string, unknown>;
    expect(String(definition.url)).toContain("http://127.0.0.1:");
    expect("exposure" in definition).toBe(false);
    const warmups = emitted.filter((e) => e.channel === MCP_RUNTIME_TOOL_CALL_EVENT);
    expect(warmups).toHaveLength(1);
    expect(warmups[0]?.data).toMatchObject({ version: 1, server: "team", tool: "list_agents", args: {} });

    await ctrl.onSessionShutdown(ctx);
    controllers.pop();
    expect(adapterDisposed).toBe(1);
    expect(unregisteredMcp).toHaveLength(0);
    expect(ctrl.stateSnapshot.mcpRegistered).toBe(false);
  });

  test("Worker Mode registers through the adapter when one answers, warms up, and disposes on shutdown", async () => {
    const cwd = makeDir();
    mkdirSync(join(cwd, ".agents", "backend"), { recursive: true });
    writeFileSync(
      join(cwd, ".agents", "backend", "AGENTS.md"),
      ["---", "name: backend", "description: Backend specialist.", "---", "", "# Backend Worker Prompt"].join(
        "\n",
      ),
      "utf8",
    );
    const emitted: { channel: string; data: Record<string, unknown> }[] = [];
    const registeredMcp: { name: string; config: Record<string, unknown> }[] = [];
    const unregisteredMcp: string[] = [];
    let adapterDisposed = 0;
    const fakePi = {
      events: {
        emit(channel: string, data: Record<string, unknown>) {
          emitted.push({ channel, data });
          if (channel === MCP_RUNTIME_REGISTER_EVENT) {
            data.result = {
              ok: true,
              registration: {
                dispose: async () => {
                  adapterDisposed += 1;
                },
              },
            };
          } else if (channel === MCP_RUNTIME_TOOL_CALL_EVENT) {
            data.result = Promise.resolve({ ok: true, result: { content: [] } });
          }
        },
        on() {
          return () => {};
        },
      },
      registerMcpServer(name: string, config: Record<string, unknown>) {
        registeredMcp.push({ name, config });
      },
      unregisterMcpServer(name: string) {
        unregisteredMcp.push(name);
      },
      sendMessage() {},
    } as unknown as ExtensionAPI;
    const rpcCtx = {
      cwd,
      mode: "rpc",
      hasUI: true,
      isIdle: () => true,
      isProjectTrusted: () => true,
      sessionManager: {},
      ui: {
        setStatus() {
          throw new Error("Worker must never call ctx.ui.setStatus");
        },
        notify() {
          throw new Error("Worker must never call ctx.ui.notify");
        },
      },
    } as unknown as ExtensionContext;

    const workerCtrl = new TeamRuntimeController(fakePi, {
      env: {
        [ENV_HUB_URL]: "http://127.0.0.1:43210",
        [ENV_HUB_TOKEN]: "tok-abc",
        [ENV_WORKER_AGENT]: "backend",
        [ENV_WORKER_SESSION_ID]: "sess-99",
      },
      connectWorkerFn: async () =>
        ({
          getPendingNudges: async () => ({ items: [], unreadTotal: 0 }),
          ackNotified: async () => {},
          close: () => {},
        }) as never,
    });
    await workerCtrl.onSessionStart(rpcCtx);
    controllers.push({ ctrl: workerCtrl, ctx: rpcCtx });

    expect(workerCtrl.stateSnapshot.mcpRegistered).toBe(true);
    expect(registeredMcp).toHaveLength(0);
    const registerEmission = emitted.find((e) => e.channel === MCP_RUNTIME_REGISTER_EVENT);
    expect(registerEmission?.data.definition).toEqual({
      url: "http://127.0.0.1:43210/mcp",
      headers: {
        Authorization: "Bearer tok-abc",
        "X-Team-Session-Id": "sess-99",
      },
      description: "Unified team catalog and async peer messaging.",
    });
    const warmups = emitted.filter((e) => e.channel === MCP_RUNTIME_TOOL_CALL_EVENT);
    expect(warmups).toHaveLength(1);
    expect(warmups[0]?.data).toMatchObject({ version: 1, server: "team", tool: "list_agents", args: {} });

    await workerCtrl.onSessionShutdown(rpcCtx);
    controllers.pop();
    expect(adapterDisposed).toBe(1);
    expect(unregisteredMcp).toHaveLength(0);
    expect(workerCtrl.stateSnapshot.mcpRegistered).toBe(false);
  });

  test("Hub Mode runs safely in non-interactive headless print mode (hasUI: false) without touching TUI widgets", async () => {
    const cwd = makeDir();
    const sentMessages: unknown[] = [];

    const fakePi = {
      registerMcpServer() {},
      unregisterMcpServer() {},
      sendMessage(msg: unknown) {
        sentMessages.push(msg);
      },
    } as unknown as ExtensionAPI;

    let isIdle = false;
    const printCtx = {
      cwd,
      mode: "print",
      hasUI: false,
      isIdle: () => isIdle,
      isProjectTrusted: () => true,
      sessionManager: {},
      ui: {
        setStatus() {
          throw new Error("Headless print Hub Mode must never call ctx.ui.setStatus");
        },
        notify() {
          throw new Error("Headless print Hub Mode must never call ctx.ui.notify");
        },
      },
    } as unknown as ExtensionContext;

    const ctrl = new TeamRuntimeController(fakePi, { env: {}, maxAutonomousWakeups: 1 });
    await ctrl.onSessionStart(printCtx);
    controllers.push({ ctrl, ctx: printCtx });

    const hub = ctrl.hub;
    if (!hub) throw new Error("Expected hub in print mode");

    // Busy incoming message skips toast; settle injects nudge; hitting cap skips warning toast
    const m1 = hub.conversations.sendMessage({
      sender: "backend",
      to: ["main"],
      topic: "ci",
      body: "Build green",
    });
    await ctrl.handleIncomingMessage({
      conversation: m1.conversation,
      sender: "backend",
      messageId: m1.message.id,
      participants: m1.participants,
    });
    const settled = await ctrl.onAgentBeforeSettle([], printCtx);
    expect(settled?.continue).toBe(true);

    // Cap reached while idle in headless mode suppresses wakeup without calling ctx.ui.notify
    isIdle = true;
    const m2 = hub.conversations.sendMessage({
      sender: "backend",
      to: ["main"],
      topic: "ci",
      body: "Second update",
    });
    await ctrl.handleIncomingMessage({
      conversation: m2.conversation,
      sender: "backend",
      messageId: m2.message.id,
      participants: m2.participants,
    });
    expect(sentMessages).toHaveLength(0);

    await ctrl.onSessionShutdown(printCtx);
    controllers.pop();
  });

  test("default autonomous wakeup cap allows 40 consecutive wakeups before suppressing", async () => {
    expect(DEFAULT_MAX_AUTO_TURNS).toBe(40);
    const cwd = makeDir();
    const sentMessages: unknown[] = [];
    const notices: { message: string; type?: string }[] = [];

    const fakePi = {
      registerMcpServer() {},
      unregisterMcpServer() {},
      sendMessage(msg: unknown) {
        sentMessages.push(msg);
      },
    } as unknown as ExtensionAPI;

    const fakeCtx = {
      cwd,
      mode: "tui",
      hasUI: true,
      isIdle: () => true,
      isProjectTrusted: () => true,
      sessionManager: {
        getSessionFile: () => join(cwd, "main.jsonl"),
        getSessionDir: () => cwd,
      },
      ui: {
        setStatus() {},
        notify(message: string, type?: string) {
          notices.push({ message, type });
        },
      },
    } as unknown as ExtensionContext;

    const ctrl = new TeamRuntimeController(fakePi, {
      env: {},
      reconcileSkillsFn: (options) => ({
        projectRoot: options.cwd,
        skillsRoot: join(options.cwd, ".agents", "skills"),
        personasRoot: join(options.cwd, ".agents"),
        personaResults: [],
        retiredResults: [],
      }),
    });
    await ctrl.onSessionStart(fakeCtx);
    controllers.push({ ctrl, ctx: fakeCtx });

    const hub = ctrl.hub;
    if (!hub) throw new Error("Expected hub");

    for (let i = 1; i <= DEFAULT_MAX_AUTO_TURNS; i += 1) {
      const sent = hub.conversations.sendMessage({
        sender: "backend",
        to: ["main"],
        topic: "unattended-run",
        body: `Update ${i}`,
      });
      await ctrl.handleIncomingMessage({
        conversation: sent.conversation,
        sender: "backend",
        messageId: sent.message.id,
        participants: sent.participants,
      });
    }

    expect(sentMessages).toHaveLength(DEFAULT_MAX_AUTO_TURNS);
    expect(ctrl.stateSnapshot.autonomousCount).toBe(DEFAULT_MAX_AUTO_TURNS);
    expect(notices.filter((n) => n.type === "warning")).toHaveLength(0);

    const overflow = hub.conversations.sendMessage({
      sender: "backend",
      to: ["main"],
      topic: "unattended-run",
      body: "Update 41",
    });
    await ctrl.handleIncomingMessage({
      conversation: overflow.conversation,
      sender: "backend",
      messageId: overflow.message.id,
      participants: overflow.participants,
    });

    expect(sentMessages).toHaveLength(DEFAULT_MAX_AUTO_TURNS);
    expect(notices.some((n) => n.type === "warning" && n.message.includes("(40)"))).toBe(true);

    await ctrl.onSessionShutdown(fakeCtx);
    controllers.pop();
  });

  test("reset managed persona surfaces a stderr notice and contributes no skill paths to a plain session", async () => {
    const cwd = makeDir();
    mkdirSync(join(cwd, ".git"), { recursive: true });
    const personasSourceRoot = join(cwd, "source", "personas");
    mkdirSync(join(personasSourceRoot, "lead"), { recursive: true });
    writeFileSync(
      join(personasSourceRoot, "lead", "AGENTS.md"),
      "---\nname: lead\ndescription: Test lead.\n---\n\nBody\n",
    );

    reconcileProjectSkills({ cwd, trusted: true, personasSourceRoot, version: "1.0.0" });
    writeFileSync(join(cwd, ".agents", "lead", "AGENTS.md"), "# edited\n");

    const stderr: string[] = [];
    const fakePi = {
      registerMcpServer() {},
      unregisterMcpServer() {},
      sendMessage() {},
    } as unknown as ExtensionAPI;
    const ctx = {
      cwd,
      mode: "print",
      hasUI: false,
      isIdle: () => true,
      isProjectTrusted: () => true,
      sessionManager: {},
      ui: {
        setStatus() {},
        notify() {},
      },
    } as unknown as ExtensionContext;

    const ctrl = new TeamRuntimeController(fakePi, {
      env: {},
      reconcileSkillsFn: (options) =>
        reconcileProjectSkills({ ...options, personasSourceRoot, version: "1.0.0" }),
      writeStderr: (text) => {
        stderr.push(text);
      },
    });
    await ctrl.onSessionStart(ctx);
    controllers.push({ ctrl, ctx });

    expect(stderr.some((line) => line.includes("pi-team: reset managed lead"))).toBe(true);
    expect(ctrl.onResourcesDiscover(ctx)).toBeUndefined();

    await ctrl.onSessionShutdown(ctx);
    controllers.pop();
  });
});

describe("lead persona flag, resolution, injection, and memory", () => {
  function makeFakePi(flags: Record<string, unknown> = {}) {
    const appended: { type: string; data: unknown }[] = [];
    return {
      appended,
      getFlag: (name: string) => flags[name],
      registerMcpServer() {},
      unregisterMcpServer() {},
      sendMessage() {},
      appendEntry: (customType: string, data: unknown) => {
        appended.push({ type: customType, data });
      },
    };
  }

  function makeCtx(
    cwd: string,
    opts: {
      trusted?: boolean;
      branch?: unknown[];
      sessionFile?: string | undefined;
      hasUI?: boolean;
    } = {},
  ) {
    const notices: { message: string; type?: string }[] = [];
    return {
      notices,
      ctx: {
        cwd,
        mode: "tui",
        hasUI: opts.hasUI ?? false,
        isIdle: () => true,
        isProjectTrusted: () => opts.trusted ?? true,
        sessionManager: {
          getSessionFile: () => (opts.sessionFile === undefined ? join(cwd, "main.jsonl") : opts.sessionFile),
          getSessionDir: () => cwd,
          getBranch: () => opts.branch ?? [],
        },
        ui: {
          setStatus() {},
          notify(message: string, type?: string) {
            notices.push({ message, type });
          },
        },
      } as unknown as ExtensionContext,
    };
  }

  function writeLeadPersona(cwd: string, body = "# Lead body\n") {
    mkdirSync(join(cwd, ".agents", "lead"), { recursive: true });
    writeFileSync(
      join(cwd, ".agents", "lead", "AGENTS.md"),
      ["---", "name: lead", "description: Test lead coordinator.", "---", "", body].join("\n"),
      "utf8",
    );
  }

  test("workers ignore the flag and anonymous sessions keep main", async () => {
    const cwd = makeDir();
    const fakePi = makeFakePi({ lead: true }) as unknown as ExtensionAPI;
    const { ctx } = makeCtx(cwd);
    const ctrl = new TeamRuntimeController(fakePi, {
      env: {
        [ENV_HUB_URL]: "http://127.0.0.1:1",
        [ENV_HUB_TOKEN]: "t",
        [ENV_WORKER_AGENT]: "backend",
        [ENV_WORKER_SESSION_ID]: "s",
      },
      reconcileSkillsFn: (() => ({
        projectRoot: cwd,
        skillsRoot: join(cwd, ".agents", "skills"),
        personasRoot: join(cwd, ".agents"),
        personaResults: [],
        retiredResults: [],
      })) as never,
      connectWorkerFn: (async () => {
        throw new Error("no hub");
      }) as never,
    });
    // Worker path ignores flag; startup fails only due to stubbed connection
    await ctrl.onSessionStart(ctx);
    expect(ctrl.foreground.handle).toBe("main");
    controllers.push({ ctrl, ctx });
  });

  test("flag resolves project persona, injects once after workspace rules, and records memory", async () => {
    const cwd = makeDir();
    writeLeadPersona(cwd);
    const fakePi = makeFakePi({ lead: true }) as unknown as ExtensionAPI;
    const { ctx } = makeCtx(cwd);
    const ctrl = new TeamRuntimeController(fakePi, { env: {} });
    await ctrl.onSessionStart(ctx);
    controllers.push({ ctrl, ctx });
    expect(ctrl.hub).toBeDefined();
    expect(ctrl.foreground.handle).toBe("lead");
    const contextFiles = [
      { path: "/global/AGENTS.md", content: "global" },
      { path: join(cwd, "AGENTS.md"), content: "workspace" },
    ];
    ctrl.onBeforeAgentStart({ systemPromptOptions: { contextFiles } as never }, ctx);
    ctrl.onBeforeAgentStart({ systemPromptOptions: { contextFiles } as never }, ctx);
    expect(contextFiles).toHaveLength(3);
    expect(contextFiles[2]?.path).toBe(join(cwd, ".agents", "lead", "AGENTS.md"));
    expect((fakePi as unknown as { appended: unknown[] }).appended).toHaveLength(1);
  });

  test("invalid explicit persona fails fast with exit 1 and no hub", async () => {
    const cwd = makeDir();
    mkdirSync(join(cwd, ".agents", "lead"), { recursive: true });
    writeFileSync(
      join(cwd, ".agents", "lead", "AGENTS.md"),
      "---\nname: lead\n---\n# missing desc\n",
      "utf8",
    );
    const stderr: string[] = [];
    let shutdown = false;
    const fakePi = makeFakePi({ lead: true }) as unknown as ExtensionAPI;
    const { ctx } = makeCtx(cwd);
    (ctx as { shutdown?: () => void }).shutdown = () => {
      shutdown = true;
    };
    const ctrl = new TeamRuntimeController(fakePi, {
      env: {},
      writeStderr: (t) => stderr.push(t),
    });
    process.exitCode = 0;
    await ctrl.onSessionStart(ctx);
    controllers.push({ ctrl, ctx });
    expect(ctrl.hub).toBeUndefined();
    expect(process.exitCode).toBe(1);
    expect(shutdown).toBe(true);
    expect(stderr.join("")).toContain("Invalid lead persona");
    process.exitCode = 0;
  });

  test("missing folder resolves via reconciled managed copy; untrusted falls back to packaged with no write", async () => {
    {
      const cwd = makeDir();
      const fakePi = makeFakePi({ lead: true }) as unknown as ExtensionAPI;
      const { ctx } = makeCtx(cwd, { trusted: true });
      const ctrl = new TeamRuntimeController(fakePi, { env: {} });
      await ctrl.onSessionStart(ctx);
      controllers.push({ ctrl, ctx });
      expect(ctrl.hub).toBeDefined();
      expect(ctrl.foreground.handle).toBe("lead");
      expect(ctrl.foreground.persona?.agentsFile).toBe(join(cwd, ".agents", "lead", "AGENTS.md"));
      await ctrl.onSessionShutdown(ctx);
      controllers.pop();
    }
    {
      const cwd = makeDir();
      const fakePi = makeFakePi({ lead: true }) as unknown as ExtensionAPI;
      const { ctx } = makeCtx(cwd, { trusted: false });
      const ctrl = new TeamRuntimeController(fakePi, { env: {} });
      await ctrl.onSessionStart(ctx);
      controllers.push({ ctrl, ctx });
      expect(ctrl.hub).toBeDefined();
      expect(ctrl.foreground.handle).toBe("lead");
      expect(ctrl.foreground.persona?.agentsFile).toContain("pi-team:");
      const contextFiles: { path: string; content: string }[] = [];
      ctrl.onBeforeAgentStart({ systemPromptOptions: { contextFiles } as never }, ctx);
      expect(contextFiles).toHaveLength(1);
      expect(contextFiles[0]?.path).toContain("pi-team:");
      expect(existsSync(join(cwd, ".agents", "lead"))).toBe(false);
      await ctrl.onSessionShutdown(ctx);
      controllers.pop();
    }
  });

  test("resume restores remembered persona, explicit wins, invalid degrades, no-session skips record", async () => {
    const cwd = makeDir();
    writeLeadPersona(cwd);
    const branch = [{ type: "custom", customType: "pi-team.persona", data: { slug: "lead" } }];
    // Restore without flag
    {
      const fakePi = makeFakePi({}) as unknown as ExtensionAPI;
      const { ctx } = makeCtx(cwd, { branch });
      const ctrl = new TeamRuntimeController(fakePi, { env: {} });
      await ctrl.onSessionStart(ctx);
      controllers.push({ ctrl, ctx });
      expect(ctrl.foreground.handle).toBe("lead");
      await ctrl.onSessionShutdown(ctx);
      controllers.pop();
    }
    // Invalid remembered degrades to anonymous with warning
    {
      const fakePi = makeFakePi({}) as unknown as ExtensionAPI;
      const { ctx, notices } = makeCtx(cwd, {
        hasUI: true,
        branch: [{ type: "custom", customType: "pi-team.persona", data: { slug: "ghost" } }],
      });
      const ctrl = new TeamRuntimeController(fakePi, { env: {} });
      await ctrl.onSessionStart(ctx);
      controllers.push({ ctrl, ctx });
      expect(ctrl.foreground.handle).toBe("main");
      expect(notices.some((n) => n.message.includes("ghost") || n.message.includes("without persona"))).toBe(
        true,
      );
      await ctrl.onSessionShutdown(ctx);
      controllers.pop();
    }
    // Explicit flag wins and does not duplicate the record
    {
      const fakePi = makeFakePi({ lead: true }) as unknown as ExtensionAPI;
      const { ctx } = makeCtx(cwd, { branch });
      const ctrl = new TeamRuntimeController(fakePi, { env: {} });
      await ctrl.onSessionStart(ctx);
      controllers.push({ ctrl, ctx });
      expect(ctrl.foreground.handle).toBe("lead");
      expect((fakePi as unknown as { appended: unknown[] }).appended).toHaveLength(0);
      await ctrl.onSessionShutdown(ctx);
      controllers.pop();
    }
    // --no-session (no session file) records nothing
    {
      const fakePi = makeFakePi({ lead: true }) as unknown as ExtensionAPI;
      const { ctx } = makeCtx(cwd, { sessionFile: undefined });
      // Force undefined session file
      (ctx.sessionManager as { getSessionFile: () => undefined }).getSessionFile = () => undefined;
      const ctrl = new TeamRuntimeController(fakePi, { env: {} });
      await ctrl.onSessionStart(ctx);
      controllers.push({ ctrl, ctx });
      expect(ctrl.foreground.handle).toBe("lead");
      expect((fakePi as unknown as { appended: unknown[] }).appended).toHaveLength(0);
      await ctrl.onSessionShutdown(ctx);
      controllers.pop();
    }
  });

  test("persona skills are contributed only when trusted", async () => {
    const cwd = makeDir();
    writeLeadPersona(cwd);
    mkdirSync(join(cwd, ".agents", "lead", "skills", "coord"), { recursive: true });
    writeFileSync(
      join(cwd, ".agents", "lead", "skills", "coord", "SKILL.md"),
      "---\nname: coord\ndescription: Coordination skill.\n---\n# Body\n",
      "utf8",
    );
    const fakePi = makeFakePi({ lead: true }) as unknown as ExtensionAPI;
    const { ctx } = makeCtx(cwd, { trusted: true });
    const ctrl = new TeamRuntimeController(fakePi, { env: {} });
    await ctrl.onSessionStart(ctx);
    controllers.push({ ctrl, ctx });
    const discovered = ctrl.onResourcesDiscover(ctx);
    expect(discovered?.skillPaths).toContain(join(cwd, ".agents", "lead", "skills"));
    await ctrl.onSessionShutdown(ctx);
    controllers.pop();

    // A plain session (no --lead) in the same project never discovers the persona's skills.
    const plainPi = makeFakePi({}) as unknown as ExtensionAPI;
    const plain = makeCtx(cwd, { trusted: true });
    const plainCtrl = new TeamRuntimeController(plainPi, { env: {} });
    await plainCtrl.onSessionStart(plain.ctx);
    controllers.push({ ctrl: plainCtrl, ctx: plain.ctx });
    expect(plainCtrl.foreground.handle).toBe("main");
    expect(plainCtrl.onResourcesDiscover(plain.ctx)).toBeUndefined();
    await plainCtrl.onSessionShutdown(plain.ctx);
    controllers.pop();

    const fakePi2 = makeFakePi({ lead: true }) as unknown as ExtensionAPI;
    const untrusted = makeCtx(cwd, { trusted: false });
    const ctrl2 = new TeamRuntimeController(fakePi2, { env: {} });
    await ctrl2.onSessionStart(untrusted.ctx);
    controllers.push({ ctrl: ctrl2, ctx: untrusted.ctx });
    // Untrusted falls back to packaged (no skillsDir), so no persona skills contributed
    expect(ctrl2.foreground.persona?.skillsDir).toBeUndefined();
    await ctrl2.onSessionShutdown(untrusted.ctx);
    controllers.pop();
  });

  test("records foreground tool executions in hub mode under foregroundHandle and no-ops in worker mode", async () => {
    const cwd = makeDir();
    writeLeadPersona(cwd);

    // 1. Lead hub mode records under "lead"
    const leadPi = makeFakePi({ lead: true }) as unknown as ExtensionAPI;
    const { ctx: leadCtx } = makeCtx(cwd, { trusted: true });
    const leadCtrl = new TeamRuntimeController(leadPi, { env: {} });
    await leadCtrl.onSessionStart(leadCtx);
    controllers.push({ ctrl: leadCtrl, ctx: leadCtx });

    leadCtrl.onToolExecutionStart({
      toolCallId: "fg-1",
      toolName: "bash",
      args: { command: "bun test" },
    });
    leadCtrl.onToolExecutionEnd({
      toolCallId: "fg-1",
      toolName: "bash",
      isError: false,
      durationMs: 42,
    });

    const leadEntries = leadCtrl.hub?.actionLog.query().entries ?? [];
    expect(leadEntries).toHaveLength(1);
    expect(leadEntries[0]).toMatchObject({
      agent: "lead",
      kind: "tool",
      action: "bash",
      summary: "bash: bun test",
      status: "ok",
      duration_ms: 42,
    });
    await leadCtrl.onSessionShutdown(leadCtx);
    controllers.pop();

    // 2. Plain hub mode records under "main"
    const mainPi = makeFakePi({}) as unknown as ExtensionAPI;
    const { ctx: mainCtx } = makeCtx(cwd, { trusted: true });
    const mainCtrl = new TeamRuntimeController(mainPi, { env: {} });
    await mainCtrl.onSessionStart(mainCtx);
    controllers.push({ ctrl: mainCtrl, ctx: mainCtx });

    mainCtrl.onToolExecutionStart({
      toolCallId: "fg-2",
      toolName: "read",
      args: { path: "README.md" },
    });
    mainCtrl.onToolExecutionEnd({
      toolCallId: "fg-2",
      toolName: "read",
      isError: true,
      durationMs: 5,
    });

    const mainEntries = mainCtrl.hub?.actionLog.query().entries ?? [];
    expect(mainEntries).toHaveLength(1);
    expect(mainEntries[0]).toMatchObject({
      agent: "main",
      kind: "tool",
      action: "read",
      summary: "read README.md",
      status: "error",
      duration_ms: 5,
    });
    await mainCtrl.onSessionShutdown(mainCtx);
    controllers.pop();

    // 3. Worker mode is a safe no-op
    const workerPi = makeFakePi({}) as unknown as ExtensionAPI;
    const workerCtrl = new TeamRuntimeController(workerPi, {
      env: {
        PI_TEAM_HUB_URL: "http://127.0.0.1:19999",
        PI_TEAM_TOKEN: "tok",
        PI_TEAM_AGENT: "backend",
        PI_TEAM_SESSION_ID: "sess-1",
      },
    });
    expect(workerCtrl.isWorkerMode).toBe(true);
    expect(() => {
      workerCtrl.onToolExecutionStart({ toolCallId: "w-1", toolName: "bash", args: { command: "ls" } });
      workerCtrl.onToolExecutionEnd({ toolCallId: "w-1", toolName: "bash", isError: false, durationMs: 1 });
    }).not.toThrow();
  });
});
