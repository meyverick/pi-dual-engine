import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessengerSessionClient } from "../src/client/session-client.ts";
import type { SseEvent } from "../src/daemon/registry.ts";
import { startMessengerDaemon } from "../src/daemon/server.ts";

const cleanupDirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("MessengerSessionClient", () => {
  test("connects, receives SSE events, renames handle, and closes cleanly", async () => {
    const home = makeDir("sc-home-");
    const project = makeDir("sc-proj-");
    const daemon = await startMessengerDaemon({
      homeDir: home,
      projectCwd: project,
      graceMs: 5_000,
      sweepIntervalMs: 0,
      isPidAlive: () => true,
    });

    try {
      // Pre-bind both sessions into one team so presence covers both.
      const prebound = daemon.teams.resolve("sc-alpha", "alpha");
      expect(daemon.teams.bindMembers(prebound.teamId, [{ handle: "beta", sessionId: "sc-beta" }])).toEqual({
        ok: true,
      });

      const events: SseEvent[] = [];
      let disconnected = false;
      const { client: c1, registration } = await MessengerSessionClient.connect(
        {
          pid: process.pid,
          port: daemon.port,
          token: daemon.token,
          startedAt: Date.now(),
          version: "0.1.0",
        },
        {
          pid: process.pid,
          cwd: project,
          requestedHandle: "alpha",
          piSessionId: "sc-alpha",
          handlers: {
            onEvent: (ev) => events.push(ev),
            onDisconnect: () => {
              disconnected = true;
            },
          },
        },
      );
      expect(registration.handle).toBe("alpha");
      expect(registration.teamId).toBe(prebound.teamId);
      expect(c1.teamId).toBe(prebound.teamId);

      const { client: c2, registration: reg2 } = await MessengerSessionClient.connect(
        {
          pid: process.pid,
          port: daemon.port,
          token: daemon.token,
          startedAt: Date.now(),
          version: "0.1.0",
        },
        {
          pid: process.pid,
          cwd: project,
          requestedHandle: "beta",
          piSessionId: "sc-beta",
        },
      );
      expect(reg2.teamId).toBe(prebound.teamId);

      await new Promise((r) => setTimeout(r, 40));
      expect(events.some((e) => e.type === "presence" && e.onlineCount === 2)).toBe(true);

      const renamed = await c1.rename("alpha-2");
      expect(renamed.ok).toBe(true);
      expect(c1.handle).toBe("alpha-2");

      const status = await c1.getStatus();
      expect(status.self).toBe("alpha-2");

      // Binding through the client lists the member in the caller's team before replying.
      const bound = await c1.addTeamMembers([{ handle: "gamma", sessionId: "sc-gamma" }]);
      expect(bound).toEqual({ ok: true, teamId: prebound.teamId });
      expect(daemon.teams.teamOf("sc-gamma")).toBe(prebound.teamId);

      const { client: c3 } = await MessengerSessionClient.connect(
        {
          pid: process.pid,
          port: daemon.port,
          token: daemon.token,
          startedAt: Date.now(),
          version: "0.1.0",
        },
        {
          pid: process.pid,
          cwd: project,
          requestedHandle: "gamma",
          piSessionId: "sc-gamma",
        },
      );
      expect(c3.teamId).toBe(prebound.teamId);

      await c1.close();
      await c2.close();
      await c3.close();
      expect(disconnected).toBe(false);
    } finally {
      await daemon.close();
    }
  });
});
