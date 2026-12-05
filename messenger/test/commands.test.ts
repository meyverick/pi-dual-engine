import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { registerMessengerCommand } from "../src/commands.ts";
import { startMessengerDaemon } from "../src/daemon/server.ts";
import { MessengerController } from "../src/hooks.ts";
import { IDENTITY_ENTRY_TYPE } from "../src/identity.ts";
import { projectKeyForCwd } from "../src/project.ts";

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

describe("/messenger command", () => {
  test("supports status, /messenger as <slug> preserving explicit identity, and read-only /messenger thread <slug>", async () => {
    const home = makeDir("cmd-home-");
    const project = makeDir("cmd-proj-");
    const daemon = await startMessengerDaemon({
      homeDir: home,
      projectCwd: project,
      graceMs: 5_000,
      sweepIntervalMs: 0,
      isPidAlive: () => true,
    });

    try {
      let handler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
      const appendedEntries: { type: string; data: unknown }[] = [];
      const notices: { message: string; type?: string }[] = [];
      const statuses: { key: string; text: string | undefined }[] = [];
      const sentMessages: unknown[] = [];

      const fakePi = {
        getFlag: () => undefined,
        getSessionName: () => undefined,
        registerCommand(name: string, opts: { handler: typeof handler }) {
          if (name === "messenger") handler = opts.handler;
        },
        registerMcpServer() {},
        unregisterMcpServer() {},
        appendEntry(type: string, data: unknown) {
          appendedEntries.push({ type, data });
        },
        sendMessage(msg: unknown) {
          sentMessages.push(msg);
        },
      } as unknown as ExtensionAPI;

      const fakeCtx = {
        cwd: project,
        hasUI: true,
        mode: "rpc",
        isIdle: () => true,
        sessionManager: { getBranch: () => [], getSessionId: () => "ctx-pi-1" },
        ui: {
          notify(message: string, type?: string) {
            notices.push({ message, type });
          },
          setStatus(key: string, text: string | undefined) {
            statuses.push({ key, text });
          },
        },
      } as unknown as ExtensionCommandContext;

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
      registerMessengerCommand(fakePi, controller);
      expect(handler).toBeDefined();

      // Pre-create an unread offline thread for @backend in the team its
      // upcoming session will resolve into.
      const { canonicalCwd } = projectKeyForCwd(project);
      const teamA = daemon.teams.resolve("ctx-pi-1", "backend").teamId;
      await daemon.store.createThread(teamA, canonicalCwd, "frontend", {
        topic: "api-sync",
        participants: ["backend"],
        body: "Need endpoint schema",
      });
      // A foreign-team thread naming @backend, plus one it cannot see.
      const teamB = "bbbbbbbb-0000-4000-8000-000000000002";
      await daemon.store.createThread(teamB, canonicalCwd, "other", {
        topic: "foreign-note",
        participants: ["backend"],
        body: "From another team",
      });
      await daemon.store.createThread(teamB, canonicalCwd, "other", {
        topic: "secret-note",
        participants: ["other"],
        body: "Not for backend",
      });

      await controller.onSessionStart(fakeCtx as unknown as ExtensionContext);
      expect(controller.client).toBeUndefined();
      expect(controller.stateSnapshot.handle).toBeUndefined();

      // /messenger with no identity reports messaging is off
      await handler?.("", fakeCtx);
      expect(notices.some((n) => n.message.includes("off") && n.type === "warning")).toBe(true);

      // /messenger as backend -> activates, updates handle, footer, persists entry, checks offline unread
      await handler?.("as backend", fakeCtx);
      expect(controller.stateSnapshot.handle).toBe("backend");
      expect(appendedEntries).toEqual([{ type: IDENTITY_ENTRY_TYPE, data: { handle: "backend" } }]);
      expect(statuses.some((s) => s.text?.includes("@backend"))).toBe(true);
      expect(sentMessages).toHaveLength(1);

      // /messenger thread api-sync displays messages without clearing unread count
      await handler?.("thread api-sync", fakeCtx);
      expect(notices.some((n) => n.message.includes("Need endpoint schema"))).toBe(true);
      // Inspecting does not advance cursors: api-sync plus the foreign thread stay unread.
      expect(await daemon.store.getUnreadTotal(teamA, canonicalCwd, "backend")).toBe(2);

      // A qualified ref reaches a foreign-team thread the caller participates in
      await handler?.(`thread foreign-note@${teamB.slice(0, 8)}`, fakeCtx);
      expect(notices.some((n) => n.message.includes("From another team"))).toBe(true);

      // A foreign-team thread the caller does not participate in is denied
      await handler?.("thread secret-note", fakeCtx);
      expect(notices.some((n) => n.type === "error" && n.message.includes("secret-note"))).toBe(true);

      // /messenger status displays peers and threads
      await handler?.("", fakeCtx);
      expect(
        notices.some((n) => n.message.includes("Messenger @backend") && n.message.includes("#api-sync")),
      ).toBe(true);

      await controller.onSessionShutdown(fakeCtx as unknown as ExtensionContext);
    } finally {
      await daemon.close();
    }
  });
});
