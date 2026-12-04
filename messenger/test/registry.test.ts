import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionRegistry } from "../src/daemon/registry.ts";

describe("SessionRegistry", () => {
  test("enforces per-project unique handles while allowing same handle across projects", () => {
    const dirA = mkdtempSync(join(tmpdir(), "reg-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "reg-b-"));
    try {
      const registry = new SessionRegistry({ isPidAlive: () => true, sweepIntervalMs: 0 });
      const first = registry.register({ pid: 101, cwd: dirA, requestedHandle: "backend" });
      expect(first.conflict).toBe(false);
      expect(first.session.handle).toBe("backend");

      // Duplicate in same project falls back to ephemeral handle without displacing first
      const dup = registry.register({ pid: 102, cwd: dirA, requestedHandle: "backend" });
      expect(dup.conflict).toBe(true);
      expect(dup.conflictHandle).toBe("backend");
      expect(dup.session.handle).toMatch(/^session-/);
      expect(registry.getSession(first.session.sessionId)?.handle).toBe("backend");

      // Same handle in different project succeeds
      const otherProj = registry.register({ pid: 103, cwd: dirB, requestedHandle: "backend" });
      expect(otherProj.conflict).toBe(false);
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
      const s1 = registry2.register({ pid: 201, cwd: dirA, requestedHandle: "a" });
      const s2 = registry2.register({ pid: 202, cwd: dirB, requestedHandle: "b" });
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
      const s1 = registry.register({ pid: 301, cwd: dir, requestedHandle: "dev" });
      registry.unregister(s1.session.sessionId);

      // Reconnect within grace period (like /reload)
      await new Promise((r) => setTimeout(r, 20));
      const s2 = registry.register({ pid: 301, cwd: dir, requestedHandle: "dev" });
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

      const s1 = registry.register({ pid: 401, cwd: dir, requestedHandle: "a" });
      const fakeRes = { writableEnded: false, end() {} } as unknown as import("node:http").ServerResponse;
      expect(registry.attachSse(s1.session.sessionId, fakeRes)).toBe(true);
      registry.detachSse(s1.session.sessionId, fakeRes);
      expect(registry.size).toBe(0);

      // Register second session, then simulate SIGKILL via isPidAlive = false
      registry.register({ pid: 402, cwd: dir, requestedHandle: "b" });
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
