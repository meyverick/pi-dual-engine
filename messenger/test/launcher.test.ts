import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDaemon, startupLockPath } from "../src/client/launcher.ts";
import { daemonInfoPath, writeDaemonInfoAtomic } from "../src/daemon/server.ts";

const tempDirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-messenger-launch-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("ensureDaemon launcher", () => {
  test("adopts an already-running healthy daemon without spawning", async () => {
    const home = makeDir();
    writeDaemonInfoAtomic(home, {
      pid: 99999,
      port: 43210,
      token: "secret-token",
      startedAt: Date.now(),
      version: "0.1.0",
    });

    let spawned = 0;
    const info = await ensureDaemon({
      homeDir: home,
      projectCwd: home,
      isPidAlive: (pid) => pid === 99999,
      probeHealth: async (d) => d.token === "secret-token",
      spawnDaemon: () => {
        spawned += 1;
      },
    });
    expect(info.port).toBe(43210);
    expect(spawned).toBe(0);
  });

  test("daemon record is owner-only", () => {
    if (process.platform === "win32") return;
    const home = makeDir();
    writeDaemonInfoAtomic(home, {
      pid: process.pid,
      port: 43210,
      token: "secret-token",
      startedAt: Date.now(),
      version: "0.1.0",
    });
    expect(statSync(daemonInfoPath(home)).mode & 0o777).toBe(0o600);
  });

  test("reclaims stale startup lock and spawns once", async () => {
    const home = makeDir();
    writeFileSync(startupLockPath(home), JSON.stringify({ pid: 88888, startedAt: 1 }), "utf8");

    let spawned = 0;
    const info = await ensureDaemon({
      homeDir: home,
      projectCwd: home,
      timeoutMs: 1_000,
      isPidAlive: (pid) => pid === process.pid || pid === 77777,
      probeHealth: async () => true,
      spawnDaemon: () => {
        spawned += 1;
        writeDaemonInfoAtomic(home, {
          pid: 77777,
          port: 44444,
          token: "new-token",
          startedAt: Date.now(),
          version: "0.1.0",
        });
      },
      sleep: async () => {},
    });
    expect(spawned).toBe(1);
    expect(info.pid).toBe(77777);
  });

  test("refuses to adopt an unrelated listener on a recorded port", async () => {
    const home = makeDir();
    const stranger = createServer();
    await new Promise<void>((resolve) => stranger.listen(0, "127.0.0.1", () => resolve()));
    const strangerPort = (stranger.address() as { port: number }).port;

    try {
      writeDaemonInfoAtomic(home, {
        pid: process.pid,
        port: strangerPort,
        token: "stale-token",
        startedAt: Date.now(),
        version: "0.1.0",
      });

      let spawned = 0;
      const info = await ensureDaemon({
        homeDir: home,
        projectCwd: home,
        timeoutMs: 500,
        spawnDaemon: () => {
          spawned += 1;
          writeDaemonInfoAtomic(home, {
            pid: process.pid,
            port: 45555,
            token: "fresh-token",
            startedAt: Date.now(),
            version: "0.1.0",
          });
        },
        probeHealth: async (d) => d.port === 45555,
        sleep: async () => {},
      });
      expect(spawned).toBe(1);
      expect(info.port).toBe(45555);
    } finally {
      stranger.close();
    }
  });

  test("converges concurrent launches onto one spawn and contains spawn failures", async () => {
    const home = makeDir();
    let spawned = 0;
    const deps = {
      homeDir: home,
      projectCwd: home,
      timeoutMs: 1_500,
      isPidAlive: () => true,
      probeHealth: async () => true,
      spawnDaemon: () => {
        spawned += 1;
        setTimeout(() => {
          writeDaemonInfoAtomic(home, {
            pid: process.pid,
            port: 46666,
            token: "conv-token",
            startedAt: Date.now(),
            version: "0.1.0",
          });
        }, 30);
      },
    };

    const [a, b] = await Promise.all([ensureDaemon(deps), ensureDaemon(deps)]);
    expect(spawned).toBe(1);
    expect(a.port).toBe(46666);
    expect(b.port).toBe(46666);

    const failHome = makeDir();
    let tick = 0;
    await expect(
      ensureDaemon({
        homeDir: failHome,
        projectCwd: failHome,
        timeoutMs: 200,
        now: () => {
          tick += 100;
          return tick;
        },
        sleep: async () => {},
        spawnDaemon: () => {
          // Simulates failed spawn that never writes daemon.json
        },
      }),
    ).rejects.toThrow(/did not become healthy/);
  });

  test("throws timeout without spawning when another live process holds startup.lock past deadline", async () => {
    const home = makeDir();
    writeFileSync(
      startupLockPath(home),
      JSON.stringify({ pid: 55555, lockId: "other", startedAt: 1 }),
      "utf8",
    );

    let spawned = 0;
    let tick = 0;
    await expect(
      ensureDaemon({
        homeDir: home,
        projectCwd: home,
        timeoutMs: 150,
        isPidAlive: (pid) => pid === 55555,
        probeHealth: async () => false,
        now: () => {
          tick += 60;
          return tick;
        },
        sleep: async () => {},
        spawnDaemon: () => {
          spawned += 1;
        },
      }),
    ).rejects.toThrow(/Timed out waiting for messenger daemon startup/);
    expect(spawned).toBe(0);
  });

  test("two state directories take independent locks and spawn with their own project cwd", async () => {
    const homeA = makeDir();
    const homeB = makeDir();
    const projectA = makeDir();
    const projectB = makeDir();
    const calls: { entry: string; home: string; project: string }[] = [];

    const [infoA, infoB] = await Promise.all([
      ensureDaemon({
        homeDir: homeA,
        projectCwd: projectA,
        timeoutMs: 1_000,
        isPidAlive: () => true,
        probeHealth: async () => true,
        spawnDaemon: (entry, home, project) => {
          calls.push({ entry, home, project });
          setTimeout(() => {
            writeDaemonInfoAtomic(home, {
              pid: process.pid,
              port: home === homeA ? 47777 : 48888,
              token: home === homeA ? "token-a" : "token-b",
              startedAt: Date.now(),
              version: "0.1.0",
            });
          }, 20);
        },
        sleep: async (ms) => new Promise<void>((r) => setTimeout(r, ms)),
      }),
      ensureDaemon({
        homeDir: homeB,
        projectCwd: projectB,
        timeoutMs: 1_000,
        isPidAlive: () => true,
        probeHealth: async () => true,
        spawnDaemon: (entry, home, project) => {
          calls.push({ entry, home, project });
          setTimeout(() => {
            writeDaemonInfoAtomic(home, {
              pid: process.pid,
              port: home === homeA ? 47777 : 48888,
              token: home === homeA ? "token-a" : "token-b",
              startedAt: Date.now(),
              version: "0.1.0",
            });
          }, 20);
        },
        sleep: async (ms) => new Promise<void>((r) => setTimeout(r, ms)),
      }),
    ]);

    expect(infoA.port).toBe(47777);
    expect(infoB.port).toBe(48888);
    expect(calls).toHaveLength(2);
    expect(calls.find((c) => c.home === homeA)?.project).toBe(projectA);
    expect(calls.find((c) => c.home === homeB)?.project).toBe(projectB);
  });
});
