import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { MessengerController } from "../src/hooks.ts";
import { startMessengerDaemon } from "../src/daemon/server.ts";
import { formatNudgeText, registerMessengerRenderers } from "../src/ui.ts";

const tempDirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("MessengerController hooks and guardrails", () => {
  test("queues while busy, nudges at agent_before_settle, wakes on idle, and enforces cap + Escape abort", async () => {
    const home = makeDir("hooks-home-");
    const project = makeDir("hooks-proj-");
    const daemon = await startMessengerDaemon({
      homeDir: home,
      projectCwd: project,
      graceMs: 5_000,
      sweepIntervalMs: 0,
      isPidAlive: () => true,
    });

    try {
      const sentMessages: { customType: string; content: unknown; triggerTurn?: boolean }[] = [];
      const notices: { message: string; type?: string }[] = [];
      const statuses: { key: string; text: string | undefined }[] = [];
      const mcpRegistrations: string[] = [];
      const mcpUnregistrations: string[] = [];
      let idle = true;

      const fakePi = {
        getFlag: () => "backend",
        getSessionName: () => undefined,
        registerMcpServer(name: string) {
          mcpRegistrations.push(name);
        },
        unregisterMcpServer(name: string) {
          mcpUnregistrations.push(name);
        },
        sendMessage(msg: { customType: string; content: unknown }, opts?: { triggerTurn?: boolean }) {
          sentMessages.push({ ...msg, triggerTurn: opts?.triggerTurn });
        },
      } as unknown as ExtensionAPI;

      const fakeCtx = {
        cwd: project,
        hasUI: true,
        mode: "tui",
        isIdle: () => idle,
        sessionManager: { getBranch: () => [], getSessionId: () => "ctx-pi-1" },
        ui: {
          notify(message: string, type?: string) {
            notices.push({ message, type });
          },
          setStatus(key: string, text: string | undefined) {
            statuses.push({ key, text });
          },
        },
      } as unknown as ExtensionContext;

      // Pre-populate an offline unread message for @backend from @frontend
      const { canonicalCwd, projectKey } = (await import("../src/project.ts")).projectKeyForCwd(project);
      await daemon.store.createThread(projectKey, canonicalCwd, "frontend", {
        topic: "startup-note",
        participants: ["backend"],
        body: "Missed while offline",
      });

      const controller = new MessengerController(fakePi, {
        homeDir: home,
        maxAutonomousWakeups: 2,
        ensureDaemonFn: async () => ({
          pid: process.pid,
          port: daemon.port,
          token: daemon.token,
          startedAt: Date.now(),
          version: "0.1.0",
        }),
      });

      await controller.onSessionStart(fakeCtx);
      await new Promise((r) => setTimeout(r, 70));
      expect(mcpRegistrations).toEqual(["messenger"]);
      // Offline unread triggered 1st wakeup when idle after startup tick
      expect(sentMessages).toHaveLength(1);
      expect(sentMessages[0]?.triggerTurn).toBe(true);
      expect(controller.stateSnapshot.autonomousCount).toBe(1);

      // While busy: SSE message_created shows toast and does NOT sendMessage immediately
      idle = false;
      await daemon.store.sendMessage(projectKey, canonicalCwd, "frontend", "startup-note", "Busy msg");
      await controller.handleSseEvent({
        type: "message_created",
        projectKey,
        thread: "startup-note",
        sender: "frontend",
        messageId: 2,
        participants: ["backend", "frontend"],
      });
      expect(
        notices.some((n) => n.message.includes("#startup-note") && n.message.includes("@frontend")),
      ).toBe(true);
      expect(sentMessages).toHaveLength(1);

      // At agent_before_settle: injects coalesced nudge + continue: true (autonomousCount -> 2)
      const settleRes = await controller.onAgentBeforeSettle([], fakeCtx);
      expect(settleRes?.continue).toBe(true);
      expect(settleRes?.entries).toHaveLength(1);
      expect(controller.stateSnapshot.autonomousCount).toBe(2);

      // Cap reached (2): next incoming idle message is suppressed and warns user
      idle = true;
      await daemon.store.sendMessage(projectKey, canonicalCwd, "frontend", "startup-note", "Cap msg");
      await controller.handleSseEvent({
        type: "message_created",
        projectKey,
        thread: "startup-note",
        sender: "frontend",
        messageId: 3,
        participants: ["backend", "frontend"],
      });
      expect(sentMessages).toHaveLength(1);
      expect(notices.some((n) => n.type === "warning" && n.message.includes("cap"))).toBe(true);

      // Human input resets cap
      controller.onHumanInput();
      expect(controller.stateSnapshot.autonomousCount).toBe(0);

      // Escape abort pauses auto-continuation
      controller.onAgentSettled(true, fakeCtx);
      expect(controller.stateSnapshot.abortedPaused).toBe(true);
      expect(await controller.onAgentBeforeSettle([], fakeCtx)).toBeUndefined();

      await controller.onSessionShutdown(fakeCtx);
      expect(mcpUnregistrations).toEqual(["messenger"]);
      expect(statuses[statuses.length - 1]).toEqual({ key: "messenger", text: undefined });
    } finally {
      await daemon.close();
    }
  });

  test("wakes idle agent immediately, skips duplicate settle nudge, retries HTTP 503, and runs safely headless", async () => {
    const home = makeDir("hooks-idle-home-");
    const project = makeDir("hooks-idle-proj-");
    const daemon = await startMessengerDaemon({
      homeDir: home,
      projectCwd: project,
      graceMs: 5_000,
      sweepIntervalMs: 0,
      isPidAlive: () => true,
    });

    try {
      const sentMessages: { customType: string; content: unknown; triggerTurn?: boolean }[] = [];
      const mcpRegistrations: string[] = [];

      const fakePi = {
        getFlag: () => "qa",
        getSessionName: () => undefined,
        registerMcpServer(name: string) {
          mcpRegistrations.push(name);
        },
        unregisterMcpServer() {},
        sendMessage(msg: { customType: string; content: unknown }, opts?: { triggerTurn?: boolean }) {
          sentMessages.push({ ...msg, triggerTurn: opts?.triggerTurn });
        },
      } as unknown as ExtensionAPI;

      // Headless context (hasUI: false)
      const headlessCtx = {
        cwd: project,
        hasUI: false,
        mode: "print",
        isIdle: () => true,
        sessionManager: { getBranch: () => [], getSessionId: () => "ctx-pi-2" },
        ui: {
          notify() {
            throw new Error("should not call ui.notify when hasUI is false");
          },
          setStatus() {
            throw new Error("should not call ui.setStatus when hasUI is false");
          },
        },
      } as unknown as ExtensionContext;

      const { SessionRegistrationError, MessengerSessionClient } = await import(
        "../src/client/session-client.ts"
      );
      let connectAttempts = 0;
      const controller = new MessengerController(fakePi, {
        homeDir: home,
        ensureDaemonFn: async () => ({
          pid: process.pid,
          port: daemon.port,
          token: daemon.token,
          startedAt: Date.now(),
          version: "0.1.0",
        }),
        connectClientFn: async (info, opts) => {
          connectAttempts += 1;
          if (connectAttempts === 1) {
            throw new SessionRegistrationError(503, "Daemon shutting down");
          }
          return MessengerSessionClient.connect(info, opts);
        },
      });

      await controller.onSessionStart(headlessCtx);
      expect(connectAttempts).toBe(2);
      expect(mcpRegistrations).toEqual(["messenger"]);

      // Idle wakeup on incoming SSE message
      const { canonicalCwd, projectKey } = (await import("../src/project.ts")).projectKeyForCwd(project);
      await daemon.store.createThread(projectKey, canonicalCwd, "frontend", {
        topic: "idle-ping",
        participants: ["qa"],
        body: "Please review",
      });
      await controller.handleSseEvent({
        type: "message_created",
        projectKey,
        thread: "idle-ping",
        sender: "frontend",
        messageId: 1,
        participants: ["qa", "frontend"],
      });
      expect(sentMessages).toHaveLength(1);
      expect(sentMessages[0]?.triggerTurn).toBe(true);

      // Watermark already advanced by idle wakeup -> onAgentBeforeSettle does NOT re-nudge
      expect(await controller.onAgentBeforeSettle([], headlessCtx)).toBeUndefined();

      await controller.onSessionShutdown(headlessCtx);
    } finally {
      await daemon.close();
    }
  });
});

describe("TUI renderers", () => {
  test("renders nudge text and overrides mcp__messenger__* tool rendering cleanly", () => {
    const text = formatNudgeText([
      {
        thread: "ui-offset",
        unreadCount: 2,
        senders: ["frontend"],
        latestMessageId: 4,
        ref: "ui-offset",
      },
    ]);
    expect(text).toContain("#ui-offset");
    expect(text).toContain("@frontend");

    let resolver:
      | ((toolName: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined)
      | undefined;
    const fakePi = {
      registerMessageRenderer() {},
      registerToolRenderer(fn: typeof resolver) {
        resolver = fn;
      },
    } as unknown as ExtensionAPI;
    registerMessengerRenderers(fakePi);

    expect(resolver).toBeDefined();
    const other = resolver?.("bash", () => undefined);
    expect(other).toBeUndefined();

    const msgRenderer = resolver?.("mcp__messenger__send_message", () => undefined);
    expect(msgRenderer).toBeDefined();
    const theme = {
      fg: (_color: string, s: string) => s,
      bold: (s: string) => s,
    };
    const comp = msgRenderer?.renderResult?.(
      {
        content: [{ type: "text", text: "Sent" }],
        details: undefined,
        structuredContent: {
          thread: "ui-offset",
          message: { sender: "frontend", body: "Fixed padding" },
        },
      } as never,
      { expanded: false, isPartial: false },
      theme as never,
      { keyHint: () => "Ctrl+O" } as never,
    );
    expect(comp?.render(100).join("\n")).toContain("@frontend -> #ui-offset: Fixed padding");
  });
});

describe("MessengerController default state directory", () => {
  test("resolves to <cwd>/.pi/messenger without an injected homeDir", async () => {
    const project = makeDir("hooks-default-proj-");
    const seen: { homeDir?: string; projectCwd?: string } = {};
    const fakePi = {
      getFlag: () => "tester",
      getSessionName: () => undefined,
      registerMcpServer() {},
      unregisterMcpServer() {},
      sendMessage() {},
    } as unknown as ExtensionAPI;
    const fakeCtx = {
      cwd: project,
      hasUI: false,
      mode: "print",
      isIdle: () => true,
      sessionManager: { getBranch: () => [], getSessionId: () => "ctx-pi-3" },
      ui: { notify() {}, setStatus() {} },
    } as unknown as ExtensionContext;

    const controller = new MessengerController(fakePi, {
      ensureDaemonFn: async (deps) => {
        seen.homeDir = deps.homeDir;
        seen.projectCwd = deps.projectCwd;
        return {
          pid: process.pid,
          port: 49999,
          token: "default-dir-token",
          startedAt: Date.now(),
          version: "0.1.0",
        };
      },
      connectClientFn: (async (_info: unknown, opts: { requestedHandle?: string }) => ({
        client: {
          handle: opts.requestedHandle ?? "session-abc123",
          info: { port: 49999, token: "default-dir-token" },
          sessionId: "sid-default",
          close: async () => {},
        },
        registration: {
          sessionId: "sid-default",
          handle: opts.requestedHandle ?? "session-abc123",
          projectKey: "x".repeat(32),
          canonicalCwd: project,
          conflict: false,
          onlinePeers: 1,
          unreadTotal: 0,
        },
      })) as never,
    });

    await controller.onSessionStart(fakeCtx);
    const { canonicalizeCwd } = await import("../src/project.ts");
    const canonical = canonicalizeCwd(project);
    expect(seen.projectCwd).toBe(canonical);
    expect(seen.homeDir).toBe(join(canonical, ".pi", "messenger"));
    await controller.onSessionShutdown(fakeCtx);
  });

  test("loading the extension without starting a session creates no state directory", async () => {
    const project = makeDir("hooks-nosession-proj-");
    const { default: messengerExtension } = await import("../src/index.ts");
    const handlers: Record<string, unknown> = {};
    const fakePi = {
      registerFlag() {},
      registerCommand() {},
      registerMessageRenderer() {},
      registerToolRenderer() {},
      registerMcpServer() {},
      unregisterMcpServer() {},
      appendEntry() {},
      sendMessage() {},
      getFlag: () => undefined,
      getSessionName: () => undefined,
      on(event: string, handler: unknown) {
        handlers[event] = handler;
      },
      events: { on() {} },
    } as unknown as ExtensionAPI;
    messengerExtension(fakePi);
    expect(handlers["session_start"]).toBeDefined();
    expect(existsSync(join(project, ".pi", "messenger"))).toBe(false);
    expect(existsSync(join(project, ".pi"))).toBe(false);
  });
});

describe("MessengerController member-add handshake", () => {
  test("done is set synchronously and the batch reaches the daemon unchanged", async () => {
    const home = makeDir("member-home-");
    const project = makeDir("member-proj-");
    const daemon = await startMessengerDaemon({
      homeDir: home,
      projectCwd: project,
      graceMs: 5_000,
      sweepIntervalMs: 0,
      isPidAlive: () => true,
    });
    try {
      const fakePi = {
        getFlag: () => "lead",
        getSessionName: () => undefined,
        registerMcpServer() {},
        unregisterMcpServer() {},
        sendMessage() {},
      } as unknown as ExtensionAPI;
      const fakeCtx = {
        cwd: project,
        hasUI: false,
        mode: "print",
        isIdle: () => true,
        sessionManager: { getBranch: () => [], getSessionId: () => "ctx-pi-member" },
        ui: { notify() {}, setStatus() {} },
      } as unknown as ExtensionContext;
      const controller = new MessengerController(fakePi, {
        homeDir: home,
        ensureDaemonFn: async () => ({
          pid: process.pid,
          port: daemon.port,
          token: daemon.token,
          startedAt: Date.now(),
          version: "0.1.0",
        }),
      });
      await controller.onSessionStart(fakeCtx);
      expect(controller.stateSnapshot.handle).toBe("lead");

      const payload: {
        readonly members: readonly { readonly handle: string; readonly sessionId: string }[];
        done?: Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
      } = {
        members: [
          { handle: "backend", sessionId: "pi-member-back" },
          { handle: "qa", sessionId: "pi-member-qa" },
        ],
      };
      controller.handleMemberAdd(payload);
      // Set synchronously: no await happened before this line.
      expect(payload.done).toBeInstanceOf(Promise);
      const result = await payload.done;
      expect(result).toEqual(expect.objectContaining({ ok: true }));
      const leadTeam = daemon.teams.teamOf("ctx-pi-member");
      expect(leadTeam).toBeDefined();
      expect(daemon.teams.teamOf("pi-member-back")).toBe(leadTeam);
      expect(daemon.teams.teamOf("pi-member-qa")).toBe(leadTeam);
      await controller.onSessionShutdown(fakeCtx);
    } finally {
      await daemon.close();
    }
  });

  test("inactive session rejects the bind without touching the daemon", async () => {
    const home = makeDir("member-idle-home-");
    const project = makeDir("member-idle-proj-");
    const daemon = await startMessengerDaemon({
      homeDir: home,
      projectCwd: project,
      graceMs: 5_000,
      sweepIntervalMs: 0,
      isPidAlive: () => true,
    });
    try {
      const fakePi = {
        getFlag: () => undefined,
        getSessionName: () => undefined,
        registerMcpServer() {},
        unregisterMcpServer() {},
        sendMessage() {},
      } as unknown as ExtensionAPI;
      const fakeCtx = {
        cwd: project,
        hasUI: true,
        mode: "rpc",
        isIdle: () => true,
        sessionManager: { getBranch: () => [], getSessionId: () => "ctx-pi-idle" },
        ui: { notify() {}, setStatus() {} },
      } as unknown as ExtensionContext;
      const controller = new MessengerController(fakePi, { homeDir: home });
      await controller.onSessionStart(fakeCtx);
      expect(controller.client).toBeUndefined();

      const payload: {
        readonly members: readonly { readonly handle: string; readonly sessionId: string }[];
        done?: Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
      } = { members: [{ handle: "backend", sessionId: "pi-member-x" }] };
      controller.handleMemberAdd(payload);
      expect(payload.done).toBeInstanceOf(Promise);
      const result = await payload.done;
      expect(result?.ok).toBe(false);
      if (result && !result.ok) {
        expect(result.error).toMatch(/not active/i);
      }
      expect(daemon.teams.teamOf("pi-member-x")).toBeUndefined();
      await controller.onSessionShutdown(fakeCtx);
    } finally {
      await daemon.close();
    }
  });
});

describe("MessengerController lone-wolf inert mode and late activation", () => {
  function loneWolfSetup(project: string, daemon: { port: number; token: string }) {
    const daemonCalls: unknown[] = [];
    const notices: { message: string; type?: string }[] = [];
    const mcpRegistrations: string[] = [];
    const fakePi = {
      getFlag: () => undefined,
      getSessionName: () => undefined,
      registerMcpServer(name: string) {
        mcpRegistrations.push(name);
      },
      unregisterMcpServer() {},
      sendMessage() {},
    } as unknown as ExtensionAPI;
    const fakeCtx = {
      cwd: project,
      hasUI: true,
      mode: "rpc",
      isIdle: () => true,
      sessionManager: { getBranch: () => [], getSessionId: () => "ctx-pi-4" },
      ui: {
        notify(message: string, type?: string) {
          notices.push({ message, type });
        },
        setStatus() {},
      },
    } as unknown as ExtensionContext;
    const controller = new MessengerController(fakePi, {
      ensureDaemonFn: async (deps) => {
        daemonCalls.push(deps);
        return {
          pid: process.pid,
          port: daemon.port,
          token: daemon.token,
          startedAt: Date.now(),
          version: "0.1.0",
        };
      },
    });
    return { controller, fakeCtx, daemonCalls, notices, mcpRegistrations };
  }

  test("session without an identity starts nothing", async () => {
    const home = makeDir("lone-home-");
    const project = makeDir("lone-proj-");
    const daemon = await startMessengerDaemon({
      homeDir: home,
      projectCwd: project,
      graceMs: 5_000,
      sweepIntervalMs: 0,
      isPidAlive: () => true,
    });
    try {
      const { controller, fakeCtx, daemonCalls, mcpRegistrations } = loneWolfSetup(project, daemon);
      await controller.onSessionStart(fakeCtx);
      expect(daemonCalls).toHaveLength(0);
      expect(mcpRegistrations).toEqual([]);
      expect(controller.client).toBeUndefined();
      expect(controller.stateSnapshot.handle).toBeUndefined();
      await controller.onSessionShutdown(fakeCtx);
      expect(mcpRegistrations).toEqual([]);
    } finally {
      await daemon.close();
    }
  });

  test("agent:identity after start activates, and event before start is honored", async () => {
    const home = makeDir("late-home-");
    const project = makeDir("late-proj-");
    const daemon = await startMessengerDaemon({
      homeDir: home,
      projectCwd: project,
      graceMs: 5_000,
      sweepIntervalMs: 0,
      isPidAlive: () => true,
    });
    try {
      // Event after start activates the lone wolf.
      const first = loneWolfSetup(project, daemon);
      await first.controller.onSessionStart(first.fakeCtx);
      expect(first.controller.client).toBeUndefined();
      await first.controller.onExternalIdentity("backend");
      expect(first.controller.stateSnapshot.handle).toBe("backend");
      expect(first.mcpRegistrations).toEqual(["messenger"]);
      await first.controller.onSessionShutdown(first.fakeCtx);

      // Event before start is remembered and applied at startup.
      const second = loneWolfSetup(project, daemon);
      await second.controller.onExternalIdentity("latent");
      expect(second.controller.client).toBeUndefined();
      await second.controller.onSessionStart(second.fakeCtx);
      expect(second.controller.stateSnapshot.handle).toBe("latent");
      expect(second.mcpRegistrations).toEqual(["messenger"]);
      await second.controller.onSessionShutdown(second.fakeCtx);
    } finally {
      await daemon.close();
    }
  });

  test("duplicate claim warns exactly once with no retry", async () => {
    const home = makeDir("dup-home-");
    const project = makeDir("dup-proj-");
    const daemon = await startMessengerDaemon({
      homeDir: home,
      projectCwd: project,
      graceMs: 5_000,
      sweepIntervalMs: 0,
      isPidAlive: () => true,
    });
    try {
      const ownerPi = {
        getFlag: () => "taken",
        getSessionName: () => undefined,
        registerMcpServer() {},
        unregisterMcpServer() {},
        sendMessage() {},
      } as unknown as ExtensionAPI;
      const ownerCtx = {
        cwd: project,
        hasUI: false,
        mode: "print",
        isIdle: () => true,
        sessionManager: { getBranch: () => [], getSessionId: () => "ctx-pi-5" },
        ui: { notify() {}, setStatus() {} },
      } as unknown as ExtensionContext;
      const owner = new MessengerController(ownerPi, {
        homeDir: home,
        ensureDaemonFn: async () => ({
          pid: process.pid,
          port: daemon.port,
          token: daemon.token,
          startedAt: Date.now(),
          version: "0.1.0",
        }),
      });
      await owner.onSessionStart(ownerCtx);
      expect(owner.stateSnapshot.handle).toBe("taken");

      const { controller, fakeCtx, notices } = loneWolfSetup(project, daemon);
      await controller.onSessionStart(fakeCtx);
      await controller.onExternalIdentity("taken");
      await controller.onExternalIdentity("taken");
      expect(notices.filter((n) => n.type === "warning")).toHaveLength(1);
      expect(controller.client).toBeUndefined();
      await controller.onSessionShutdown(fakeCtx);
      await owner.onSessionShutdown(ownerCtx);
    } finally {
      await daemon.close();
    }
  });
});
