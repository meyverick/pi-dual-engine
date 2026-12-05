import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionRegistry } from "../src/daemon/registry.ts";
import { TeamRegistry } from "../src/teams.ts";

describe("SessionRegistry", () => {
  test("enforces per-project unique handles while allowing same handle across projects", () => {
    const dirA = mkdtempSync(join(tmpdir(), "reg-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "reg-b-"));
    try {
      const registry = new SessionRegistry({ isPidAlive: () => true, sweepIntervalMs: 0 });
      const first = registry.register({
        pid: 101,
        cwd: dirA,
        requestedHandle: "backend",
        piSessionId: "pi-reg-1",
      });
      expect(first.ok).toBe(true);
      if (!first.ok) throw new Error("expected registration to succeed");
      expect(first.session.handle).toBe("backend");

      // Duplicate in same project is rejected without displacing the owner
      const dup = registry.register({
        pid: 102,
        cwd: dirA,
        requestedHandle: "backend",
        piSessionId: "pi-reg-2",
      });
      expect(dup).toEqual({ ok: false, reason: "handle_taken" });
      expect(registry.getSession(first.session.sessionId)?.handle).toBe("backend");
      expect(registry.size).toBe(1);

      // Missing handle is rejected and creates no session
      const missing = registry.register({ pid: 104, cwd: dirA, piSessionId: "pi-reg-3" });
      expect(missing).toEqual({ ok: false, reason: "missing_handle" });
      const invalid = registry.register({
        pid: 105,
        cwd: dirA,
        requestedHandle: "---",
        piSessionId: "pi-reg-4",
      });
      expect(invalid).toEqual({ ok: false, reason: "missing_handle" });
      expect(registry.size).toBe(1);

      // Dead owner's handle is reclaimed
      const dead = new SessionRegistry({ isPidAlive: () => false, sweepIntervalMs: 0 });
      const d1 = dead.register({ pid: 106, cwd: dirA, requestedHandle: "backend", piSessionId: "pi-reg-5" });
      expect(d1.ok).toBe(true);
      if (!d1.ok) throw new Error("expected registration to succeed");
      const d2 = dead.register({ pid: 107, cwd: dirA, requestedHandle: "backend", piSessionId: "pi-reg-6" });
      expect(d2.ok).toBe(true);
      if (!d2.ok) throw new Error("expected registration to succeed");
      expect(dead.size).toBe(1);
      expect(dead.getSession(d2.session.sessionId)?.handle).toBe("backend");

      // Same handle in different project succeeds
      const otherProj = registry.register({
        pid: 103,
        cwd: dirB,
        requestedHandle: "backend",
        piSessionId: "pi-reg-7",
      });
      expect(otherProj.ok).toBe(true);
      if (!otherProj.ok) throw new Error("expected registration to succeed");
      expect(otherProj.session.handle).toBe("backend");

      // Closing one project keeps registry alive
      let zeroFired = false;
      const registry2 = new SessionRegistry({
        graceMs: 30,
        sweepIntervalMs: 0,
        isPidAlive: () => true,
        onZeroSessions: () => {
          zeroFired = true;
        },
      });
      const s1 = registry2.register({ pid: 201, cwd: dirA, requestedHandle: "a", piSessionId: "pi-reg-8" });
      const s2 = registry2.register({ pid: 202, cwd: dirB, requestedHandle: "b", piSessionId: "pi-reg-9" });
      if (!s1.ok || !s2.ok) throw new Error("expected registrations to succeed");
      registry2.unregister(s1.session.sessionId);
      expect(registry2.size).toBe(1);
      expect(zeroFired).toBe(false);
      registry2.unregister(s2.session.sessionId);
      expect(registry2.size).toBe(0);
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  test("cancels grace shutdown on reload reconnect and fires when zero persists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reg-grace-"));
    try {
      let zeroCount = 0;
      const registry = new SessionRegistry({
        graceMs: 60,
        sweepIntervalMs: 0,
        isPidAlive: () => true,
        onZeroSessions: () => {
          zeroCount += 1;
        },
      });
      const s1 = registry.register({ pid: 301, cwd: dir, requestedHandle: "dev", piSessionId: "pi-reg-10" });
      if (!s1.ok) throw new Error("expected registration to succeed");
      registry.unregister(s1.session.sessionId);

      // Reconnect within grace period (like /reload)
      await new Promise((r) => setTimeout(r, 20));
      const s2 = registry.register({ pid: 301, cwd: dir, requestedHandle: "dev", piSessionId: "pi-reg-11" });
      if (!s2.ok) throw new Error("expected registration to succeed");
      await new Promise((r) => setTimeout(r, 70));
      expect(zeroCount).toBe(0);

      // Now close for real
      registry.unregister(s2.session.sessionId);
      await new Promise((r) => setTimeout(r, 100));
      expect(zeroCount).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("triggers grace shutdown on SSE disconnect and dead-PID sweep", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reg-crash-"));
    try {
      let alive = true;
      let zeroCount = 0;
      const registry = new SessionRegistry({
        graceMs: 40,
        sweepIntervalMs: 0,
        isPidAlive: () => alive,
        onZeroSessions: () => {
          zeroCount += 1;
        },
      });

      const s1 = registry.register({ pid: 401, cwd: dir, requestedHandle: "a", piSessionId: "pi-reg-12" });
      if (!s1.ok) throw new Error("expected registration to succeed");
      const fakeRes = { writableEnded: false, end() {} } as unknown as import("node:http").ServerResponse;
      expect(registry.attachSse(s1.session.sessionId, fakeRes)).toBe(true);
      registry.detachSse(s1.session.sessionId, fakeRes);
      expect(registry.size).toBe(0);

      // Register second session, then simulate SIGKILL via isPidAlive = false
      registry.register({ pid: 402, cwd: dir, requestedHandle: "b", piSessionId: "pi-reg-13" });
      alive = false;
      registry.sweepDeadPids();
      expect(registry.size).toBe(0);

      await new Promise((r) => setTimeout(r, 80));
      expect(zeroCount).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("SessionRegistry team scoping", () => {
  test("presence is limited to the caller's team and roster shows elsewhere as offline", () => {
    const home = mkdtempSync(join(tmpdir(), "reg-teams-"));
    const dirA = mkdtempSync(join(tmpdir(), "reg-team-a-"));
    try {
      mkdirSync(join(dirA, ".agents", "qa"), { recursive: true });
      writeFileSync(join(dirA, ".agents", "qa", "AGENTS.md"), "# QA\n", "utf8");

      const teams = new TeamRegistry(home);
      const registry = new SessionRegistry({ isPidAlive: () => true, sweepIntervalMs: 0, teams });

      // frontend and backend share one team via an explicit bind.
      const t = teams.resolve("pi-front", "frontend");
      expect(teams.bindMembers(t.teamId, [{ handle: "backend", sessionId: "pi-back" }])).toEqual({
        ok: true,
      });

      const front = registry.register({
        pid: 501,
        cwd: dirA,
        requestedHandle: "frontend",
        piSessionId: "pi-front",
      });
      const back = registry.register({
        pid: 502,
        cwd: dirA,
        requestedHandle: "backend",
        piSessionId: "pi-back",
      });
      if (!front.ok || !back.ok) throw new Error("expected registrations to succeed");
      expect(front.session.teamId).toBe(t.teamId);
      expect(back.session.teamId).toBe(t.teamId);

      // A roster slug running in another team and a solo non-roster handle.
      const qa = registry.register({ pid: 503, cwd: dirA, requestedHandle: "qa", piSessionId: "pi-qa" });
      const solo = registry.register({
        pid: 504,
        cwd: dirA,
        requestedHandle: "solo",
        piSessionId: "pi-solo",
      });
      if (!qa.ok || !solo.ok) throw new Error("expected registrations to succeed");
      expect(qa.session.teamId).not.toBe(t.teamId);

      const seenByFront = registry.listProjectAgents(
        front.session.projectKey,
        front.session.canonicalCwd,
        front.session.teamId,
      );
      expect(seenByFront.map((a) => `${a.handle}:${a.status}:${a.source}`).sort()).toEqual(
        ["backend:online:session", "frontend:online:session", "qa:offline:roster"].sort(),
      );

      // Reload with the same Pi session ID lands in the same team.
      registry.unregister(front.session.sessionId);
      const frontAgain = registry.register({
        pid: 501,
        cwd: dirA,
        requestedHandle: "frontend",
        piSessionId: "pi-front",
      });
      if (!frontAgain.ok) throw new Error("expected registration to succeed");
      expect(frontAgain.session.teamId).toBe(t.teamId);

      // A different Pi session ID starts alone.
      const stranger = registry.register({
        pid: 505,
        cwd: dirA,
        requestedHandle: "newcomer",
        piSessionId: "pi-new",
      });
      if (!stranger.ok) throw new Error("expected registration to succeed");
      expect(stranger.session.teamId).not.toBe(t.teamId);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(dirA, { recursive: true, force: true });
    }
  });

  test("message push reaches only participants in the thread's home team", () => {
    const home = mkdtempSync(join(tmpdir(), "reg-push-"));
    const dirA = mkdtempSync(join(tmpdir(), "reg-push-a-"));
    try {
      const teams = new TeamRegistry(home);
      const registry = new SessionRegistry({ isPidAlive: () => true, sweepIntervalMs: 0, teams });

      const t = teams.resolve("pi-front", "frontend");
      teams.bindMembers(t.teamId, [{ handle: "backend", sessionId: "pi-back" }]);
      const front = registry.register({
        pid: 601,
        cwd: dirA,
        requestedHandle: "frontend",
        piSessionId: "pi-front",
      });
      const back = registry.register({
        pid: 602,
        cwd: dirA,
        requestedHandle: "backend",
        piSessionId: "pi-back",
      });
      const outsider = registry.register({
        pid: 603,
        cwd: dirA,
        requestedHandle: "qa",
        piSessionId: "pi-qa",
      });
      if (!front.ok || !back.ok || !outsider.ok) throw new Error("expected registrations to succeed");

      const received: Record<"backend" | "qa", string[]> = { backend: [], qa: [] };
      for (const [reg, key] of [
        [back, "backend"],
        [outsider, "qa"],
      ] as const) {
        const res = {
          writableEnded: false,
          write(chunk: unknown) {
            received[key].push(String(chunk));
          },
          end() {},
        } as unknown as import("node:http").ServerResponse;
        expect(registry.attachSse(reg.session.sessionId, res)).toBe(true);
      }

      registry.notifyMessageCreated(
        front.session.projectKey,
        "ui-offset",
        "frontend",
        1,
        ["frontend", "backend", "qa"],
        front.session.teamId,
      );
      expect(received.backend.some((c) => c.includes("message_created"))).toBe(true);
      expect(received.qa.some((c) => c.includes("message_created"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(dirA, { recursive: true, force: true });
    }
  });
});
