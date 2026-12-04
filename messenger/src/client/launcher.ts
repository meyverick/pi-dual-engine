import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultIsPidAlive } from "../daemon/registry.ts";
import { readDaemonInfo } from "../daemon/server.ts";
import { ensureStateDir } from "../project.ts";
import type { DaemonInfo } from "../types.ts";

export type LauncherDeps = {
  readonly homeDir: string;
  readonly projectCwd: string;
  readonly daemonEntryPath?: string;
  readonly timeoutMs?: number;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly probeHealth?: (info: DaemonInfo) => Promise<boolean>;
  readonly spawnDaemon?: (daemonEntryPath: string, homeDir: string, projectCwd: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
};

type StartupLock = {
  readonly pid: number;
  readonly lockId: string;
  readonly startedAt: number;
};

export function startupLockPath(homeDir: string): string {
  return join(homeDir, "startup.lock");
}

export function defaultDaemonEntryPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // When bundled into dist/index.js, daemon.js sits alongside it in dist/daemon.js.
  const sibling = join(here, "daemon.js");
  if (existsSync(sibling)) return sibling;
  // Fallback for running unbundled in tests.
  return join(here, "..", "..", "dist", "daemon.js");
}

export async function defaultProbeHealth(info: DaemonInfo): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1_500);
    const resp = await fetch(`http://127.0.0.1:${info.port}/health`, {
      headers: { Authorization: `Bearer ${info.token}` },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!resp.ok) return false;
    const data = (await resp.json()) as { service?: string; authenticated?: boolean };
    return data.service === "pi-messenger" && data.authenticated === true;
  } catch {
    return false;
  }
}

export function defaultSpawnDaemon(daemonEntryPath: string, homeDir: string, projectCwd: string): void {
  const child = spawn(process.execPath, [daemonEntryPath, homeDir, projectCwd], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    shell: false,
    env: process.env,
  });
  child.on("error", () => {
    // Contained at spawn boundary; verify loop will report startup failure cleanly.
  });
  child.unref();
}

function tryAcquireLock(
  lockFile: string,
  lockId: string,
  isPidAlive: (pid: number) => boolean,
  now: () => number,
): boolean {
  mkdirSync(dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockFile, "wx", 0o600);
      try {
        const payload: StartupLock = { pid: process.pid, lockId, startedAt: now() };
        writeFileSync(fd, JSON.stringify(payload), "utf8");
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") return false;
      // Check if existing lock is stale
      try {
        const existing = JSON.parse(readFileSync(lockFile, "utf8")) as Partial<StartupLock>;
        if (typeof existing.pid === "number" && isPidAlive(existing.pid)) {
          return false;
        }
      } catch {
        // Corrupt or vanished lock file; remove and retry once
      }
      rmSync(lockFile, { force: true });
    }
  }
  return false;
}

function releaseStartupLock(lockFile: string, lockId: string): void {
  try {
    const existing = JSON.parse(readFileSync(lockFile, "utf8")) as Partial<StartupLock>;
    if (existing.lockId === lockId) {
      rmSync(lockFile, { force: true });
    }
  } catch {
    // Ignore already removed.
  }
}

async function verifyExistingDaemon(
  homeDir: string,
  isPidAlive: (pid: number) => boolean,
  probeHealth: (info: DaemonInfo) => Promise<boolean>,
): Promise<DaemonInfo | undefined> {
  const info = readDaemonInfo(homeDir);
  if (!info) return undefined;
  if (!isPidAlive(info.pid)) return undefined;
  const ok = await probeHealth(info);
  return ok ? info : undefined;
}

/**
 * Verify and adopt an already-running daemon, or acquire the startup lock and launch one.
 * Never kills or adopts an unrelated process on a port.
 */
export async function ensureDaemon(deps: LauncherDeps): Promise<DaemonInfo> {
  const timeoutMs = deps.timeoutMs ?? 6_000;
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
  const probeHealth = deps.probeHealth ?? defaultProbeHealth;
  const spawnDaemon = deps.spawnDaemon ?? defaultSpawnDaemon;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const daemonEntryPath = deps.daemonEntryPath ?? defaultDaemonEntryPath();

  ensureStateDir(deps.homeDir);

  const existing = await verifyExistingDaemon(deps.homeDir, isPidAlive, probeHealth);
  if (existing) return existing;

  const lockFile = startupLockPath(deps.homeDir);
  const lockId = randomUUID();
  const deadline = now() + timeoutMs;
  let acquired = tryAcquireLock(lockFile, lockId, isPidAlive, now);

  if (!acquired) {
    // Another Pi session is starting the daemon; wait for it to finish and adopt.
    while (now() < deadline) {
      await sleep(100);
      const adopted = await verifyExistingDaemon(deps.homeDir, isPidAlive, probeHealth);
      if (adopted) return adopted;
      if (tryAcquireLock(lockFile, lockId, isPidAlive, now)) {
        acquired = true;
        break;
      }
    }
    const adoptedAfterWait = await verifyExistingDaemon(deps.homeDir, isPidAlive, probeHealth);
    if (adoptedAfterWait) return adoptedAfterWait;
    if (!acquired) {
      throw new Error(`Timed out waiting for messenger daemon startup after ${timeoutMs} ms.`);
    }
  }

  try {
    // Double-check after acquiring lock in case the prior holder just finished.
    const adopted = await verifyExistingDaemon(deps.homeDir, isPidAlive, probeHealth);
    if (adopted) return adopted;

    spawnDaemon(daemonEntryPath, deps.homeDir, deps.projectCwd);

    while (now() < deadline) {
      await sleep(80);
      const verified = await verifyExistingDaemon(deps.homeDir, isPidAlive, probeHealth);
      if (verified) return verified;
    }
    throw new Error(`Messenger daemon did not become healthy within ${timeoutMs} ms.`);
  } finally {
    releaseStartupLock(lockFile, lockId);
  }
}
