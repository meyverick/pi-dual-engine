import { afterEach, describe, expect, test } from "bun:test";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { AgentPersona } from "../src/roster.ts";
import {
  ENV_HUB_TOKEN,
  ENV_HUB_URL,
  ENV_WORKER_AGENT,
  ENV_WORKER_SESSION_ID,
  type SpawnChildOptions,
  WorkerManager,
} from "../src/workers.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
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

type FakeChild = Omit<ChildProcessWithoutNullStreams, "stdout" | "stderr"> & {
  stdout: PassThrough;
  stderr: PassThrough;
  stdinBuffer: () => string;
  stdinEnded: () => boolean;
  emitExit: (code: number | null, signal?: NodeJS.Signals | null) => void;
  signals: string[];
};

function createFakeChild(options: { autoExitOnStdinEnd?: boolean } = {}): FakeChild {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const chunks: Buffer[] = [];
  let ended = false;
  let exited = false;
  const signals: string[] = [];

  const emitExit = (code: number | null, signal: NodeJS.Signals | null = null) => {
    if (exited) return;
    exited = true;
    emitter.emit("exit", code, signal);
  };

  stdin.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
  stdin.on("end", () => {
    ended = true;
    if (options.autoExitOnStdinEnd !== false) {
      queueMicrotask(() => emitExit(0, null));
    }
  });

  const child = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    pid: 42424,
    signals,
    kill(signal = "SIGTERM") {
      signals.push(String(signal));
      queueMicrotask(() => emitExit(null, signal as NodeJS.Signals));
      return true;
    },
    stdinBuffer: () => Buffer.concat(chunks).toString("utf8"),
    stdinEnded: () => ended,
    emitExit,
  });

  return child as unknown as FakeChild;
}

function samplePersona(slug: string, meta: AgentPersona["metadata"] = {}): AgentPersona {
  return {
    slug,
    name: slug,
    role: `Role for ${slug}`,
    metadata: meta,
    agentsFile: `/project/.agents/${slug}/AGENTS.md`,
    body: `# ${slug}`,
  };
}

describe("WorkerManager", () => {
  test("passes --mode rpc, --extension, linked --session, --model, --thinking, and tracks stdout activity + clean despawn", async () => {
    const projectDir = makeTempDir("pi-team-wm-proj-");
    const sessionDir = makeTempDir("pi-team-wm-sess-");
    const parentSessionFile = join(sessionDir, "main.jsonl");

    const spawns: { opts: SpawnChildOptions; child: FakeChild }[] = [];
    const registered = new Map<string, string>();
    const unexpected: string[] = [];

    const manager = new WorkerManager({
      projectDir,
      extensionPath: "/ext/pi-team/dist/index.js",
      getHubEndpoint: () => ({ url: "http://127.0.0.1:19999", token: "tok-123" }),
      getMainSessionLineage: () => ({ sessionFile: parentSessionFile, sessionDir }),
      resolvePiInvocationFn: () => ({ command: "/usr/bin/node", prefixArgs: ["/opt/pi/cli.js"] }),
      onRegisterWorkerSession: (id, handle) => {
        registered.set(id, handle);
      },
      onUnregisterWorkerSession: (id) => {
        registered.delete(id);
      },
      onUnexpectedExit: (handle) => {
        unexpected.push(handle);
      },
      spawnProcessFn: (opts) => {
        const child = createFakeChild();
        spawns.push({ opts, child });
        const sessionId = opts.env[ENV_WORKER_SESSION_ID] ?? "";
        queueMicrotask(() => manager.markWorkerReady(sessionId));
        return child;
      },
    });

    const outcome = await manager.spawnWorker(
      samplePersona("backend", {
        model: "anthropic/claude-sonnet-4-5",
        thinking: "xhigh",
      }),
    );

    expect(outcome).toMatchObject({
      handle: "backend",
      status: "online",
      model: "anthropic/claude-sonnet-4-5",
      thinking: "xhigh",
    });
    expect(outcome.sessionFile).toBeDefined();
    if (outcome.sessionFile) {
      const header = JSON.parse(readFileSync(outcome.sessionFile, "utf8").trim()) as {
        parentSession?: string;
      };
      expect(header.parentSession).toBe(parentSessionFile);
    }

    const spawned = spawns[0];
    if (!spawned) throw new Error("Expected spawned child");
    expect(spawned.opts.command).toBe("/usr/bin/node");
    expect(spawned.opts.args).toEqual([
      "/opt/pi/cli.js",
      "--mode",
      "rpc",
      "--extension",
      "/ext/pi-team/dist/index.js",
      "--session",
      outcome.sessionFile as string,
      "--model",
      "anthropic/claude-sonnet-4-5",
      "--thinking",
      "xhigh",
    ]);
    expect(spawned.opts.env[ENV_HUB_URL]).toBe("http://127.0.0.1:19999");
    expect(spawned.opts.env[ENV_HUB_TOKEN]).toBe("tok-123");
    expect(spawned.opts.env[ENV_WORKER_AGENT]).toBe("backend");

    // Duplicate spawn rejected
    await expect(manager.spawnWorker(samplePersona("backend"))).rejects.toThrow("already running");

    // Activity tracking from RPC JSONL stdout
    expect(manager.listReadySnapshots()[0]?.activity).toBe("idle");
    spawned.child.stdout.write('{"type":"agent_start"}\n');
    expect(manager.listReadySnapshots()[0]?.activity).toBe("working");

    // Despawn while working sends abort JSONL command and closes stdin cleanly
    await manager.despawnWorker("backend");
    expect(spawned.child.stdinBuffer()).toContain('{"type":"abort"}');
    expect(spawned.child.stdinEnded()).toBe(true);
    expect(manager.listReadySnapshots()).toEqual([]);
    expect(registered.size).toBe(0);
    expect(unexpected).toEqual([]);
  });

  test("omits --model/--thinking when metadata is empty and uses --no-session when main is unpersisted", async () => {
    const projectDir = makeTempDir("pi-team-wm-nosess-");
    let capturedArgs: readonly string[] = [];

    const manager = new WorkerManager({
      projectDir,
      extensionPath: "/ext/index.js",
      getHubEndpoint: () => ({ url: "http://127.0.0.1:12345", token: "tok" }),
      getMainSessionLineage: () => ({}),
      resolvePiInvocationFn: () => ({ command: "pi", prefixArgs: [] }),
      spawnProcessFn: (opts) => {
        capturedArgs = opts.args;
        const child = createFakeChild();
        queueMicrotask(() => manager.markWorkerReady(opts.env[ENV_WORKER_SESSION_ID] ?? ""));
        return child;
      },
    });

    const outcome = await manager.spawnWorker(samplePersona("frontend", {}));
    expect(outcome.sessionFile).toBeUndefined();
    expect(capturedArgs).toEqual(["--mode", "rpc", "--extension", "/ext/index.js", "--no-session"]);
    await manager.shutdownAll();
  });

  test("cleans up process, slot, and linked session file on readiness timeout or early exit", async () => {
    const projectDir = makeTempDir("pi-team-wm-fail-");
    const sessionDir = makeTempDir("pi-team-wm-failsess-");
    const parentFile = join(sessionDir, "main.jsonl");

    // 1. Timeout case (child ignores stdin EOF, escalates to SIGTERM)
    let hungChild: FakeChild | undefined;
    const timeoutManager = new WorkerManager({
      projectDir,
      spawnTimeoutMs: 60,
      graceTermMs: 30,
      graceKillMs: 30,
      getHubEndpoint: () => ({ url: "http://127.0.0.1:12345", token: "tok" }),
      getMainSessionLineage: () => ({ sessionFile: parentFile, sessionDir }),
      resolvePiInvocationFn: () => ({ command: "pi", prefixArgs: [] }),
      spawnProcessFn: () => {
        hungChild = createFakeChild({ autoExitOnStdinEnd: false });
        hungChild.stderr.write("fatal model auth error\n");
        return hungChild;
      },
    });

    await expect(timeoutManager.spawnWorker(samplePersona("backend"))).rejects.toThrow(
      "fatal model auth error",
    );
    expect(hungChild?.signals).toContain("SIGTERM");
    expect(timeoutManager.hasHandle("backend")).toBe(false);

    // 2. Unexpected crash after ready notifies listener and frees slot for re-spawn
    const crashes: { handle: string; stderr: string }[] = [];
    let liveChild: FakeChild | undefined;
    const crashManager = new WorkerManager({
      projectDir,
      getHubEndpoint: () => ({ url: "http://127.0.0.1:12345", token: "tok" }),
      resolvePiInvocationFn: () => ({ command: "pi", prefixArgs: [] }),
      onUnexpectedExit: (handle, _code, _sig, stderr) => {
        crashes.push({ handle, stderr });
      },
      spawnProcessFn: (opts) => {
        liveChild = createFakeChild();
        queueMicrotask(() => crashManager.markWorkerReady(opts.env[ENV_WORKER_SESSION_ID] ?? ""));
        return liveChild;
      },
    });

    const spawned = await crashManager.spawnWorker(samplePersona("qa"));
    expect(spawned.sessionFile).toBeUndefined();
    liveChild?.stderr.write("worker panic");
    liveChild?.emitExit(1, null);
    expect(crashes).toEqual([{ handle: "qa", stderr: "worker panic" }]);
    expect(crashManager.hasHandle("qa")).toBe(false);
    expect(existsSync(join(sessionDir, "nonexistent"))).toBe(false);
  });

  test("emits RPC tool execution events and online/despawned/exit lifecycle hooks", async () => {
    const projectDir = makeTempDir("pi-team-wm-events-");
    const events: unknown[] = [];
    const children = new Map<string, FakeChild>();

    const manager = new WorkerManager({
      projectDir,
      getHubEndpoint: () => ({ url: "http://127.0.0.1:12345", token: "tok" }),
      resolvePiInvocationFn: () => ({ command: "pi", prefixArgs: [] }),
      onWorkerOnline: (handle) => events.push(["online", handle]),
      onWorkerDespawned: (handle) => events.push(["despawned", handle]),
      onWorkerExit: (handle) => events.push(["exit", handle]),
      onUnexpectedExit: (handle) => events.push(["unexpected", handle]),
      onWorkerToolStart: (ev) => events.push(["tool_start", ev.handle, ev.toolCallId, ev.toolName, ev.args]),
      onWorkerToolEnd: (ev) =>
        events.push(["tool_end", ev.handle, ev.toolCallId, ev.toolName, ev.isError, ev.durationMs]),
      spawnProcessFn: (opts) => {
        const child = createFakeChild();
        const slug = opts.env[ENV_WORKER_AGENT] ?? "";
        children.set(slug, child);
        queueMicrotask(() => manager.markWorkerReady(opts.env[ENV_WORKER_SESSION_ID] ?? ""));
        return child;
      },
    });

    await manager.spawnWorker(samplePersona("backend"));
    const backendChild = children.get("backend");
    backendChild?.stdout.write(
      `${JSON.stringify({
        type: "tool_execution_start",
        toolCallId: "t1",
        toolName: "read",
        args: { path: "src/hub.ts" },
      })}\n`,
    );
    backendChild?.stdout.write(
      `${JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "t1",
        toolName: "read",
        isError: false,
        durationMs: 14,
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 10));
    await manager.despawnWorker("backend");

    await manager.spawnWorker(samplePersona("qa"));
    children.get("qa")?.emitExit(1, null);

    expect(events).toEqual([
      ["online", "backend"],
      ["tool_start", "backend", "t1", "read", { path: "src/hub.ts" }],
      ["tool_end", "backend", "t1", "read", false, 14],
      ["exit", "backend"],
      ["despawned", "backend"],
      ["online", "qa"],
      ["exit", "qa"],
      ["unexpected", "qa"],
    ]);
  });
});
