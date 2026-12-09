import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentActivity, LiveAgentSnapshot, SpawnAgentOutcome } from "./mcp.ts";
import type { AgentPersona } from "./roster.ts";
import { createLinkedSessionFile } from "./sessions.ts";

export const ENV_HUB_URL = "PI_TEAM_HUB_URL";
export const ENV_HUB_TOKEN = "PI_TEAM_TOKEN";
export const ENV_WORKER_AGENT = "PI_TEAM_AGENT";
export const ENV_WORKER_SESSION_ID = "PI_TEAM_SESSION_ID";
export const ENV_PI_BIN = "PI_TEAM_PI_BIN";
export const ENV_SPAWN_TIMEOUT_MS = "PI_TEAM_SPAWN_TIMEOUT_MS";

const MAX_STDERR_BYTES = 4096;

export type PiInvocation = {
  readonly command: string;
  readonly prefixArgs: readonly string[];
};

export type MainSessionLineage = {
  readonly sessionFile?: string;
  readonly sessionDir?: string;
};

export type SpawnChildOptions = {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
};

export type WorkerToolStartEvent = {
  readonly handle: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly args?: unknown;
};

export type WorkerToolEndEvent = {
  readonly handle: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly isError: boolean;
  readonly durationMs?: number;
};

export type WorkerManagerOptions = {
  readonly projectDir: string;
  readonly getHubEndpoint: () => { readonly url: string; readonly token: string };
  readonly getMainSessionLineage?: () => MainSessionLineage;
  readonly extensionPath?: string;
  readonly spawnTimeoutMs?: number;
  readonly graceTermMs?: number;
  readonly graceKillMs?: number;
  readonly resolvePiInvocationFn?: () => PiInvocation;
  readonly spawnProcessFn?: (options: SpawnChildOptions) => ChildProcessWithoutNullStreams;
  readonly onRegisterWorkerSession?: (hubSessionId: string, handle: string) => void;
  readonly onUnregisterWorkerSession?: (hubSessionId: string, handle: string) => void;
  readonly onStateChange?: () => void;
  readonly onWorkerOnline?: (handle: string) => void;
  readonly onWorkerDespawned?: (handle: string) => void;
  readonly onWorkerExit?: (handle: string) => void;
  readonly onWorkerToolStart?: (event: WorkerToolStartEvent) => void;
  readonly onWorkerToolEnd?: (event: WorkerToolEndEvent) => void;
  readonly onUnexpectedExit?: (
    handle: string,
    code: number | null,
    signal: NodeJS.Signals | null,
    stderr: string,
  ) => void;
};

type ManagedWorker = {
  readonly handle: string;
  readonly hubSessionId: string;
  readonly child: ChildProcessWithoutNullStreams;
  readonly sessionFile?: string;
  activity: AgentActivity;
  ready: boolean;
  closing: boolean;
  exited: boolean;
  readonly exitPromise: Promise<void>;
  resolveReady?: () => void;
  rejectReady?: (error: Error) => void;
};

export function resolveDefaultExtensionPath(): string {
  const selfFile = fileURLToPath(import.meta.url);
  const here = dirname(selfFile);
  // When bundled into dist/index.js, selfFile IS dist/index.js.
  if (basename(selfFile) === "index.js") return selfFile;
  const siblingTs = join(here, "index.ts");
  if (existsSync(siblingTs)) return siblingTs;
  return join(here, "..", "dist", "index.js");
}

export function resolveDefaultPiInvocation(env: NodeJS.ProcessEnv = process.env): PiInvocation {
  const override = env[ENV_PI_BIN]?.trim();
  if (override) {
    if (/\.[cm]?[jt]s$/i.test(override)) {
      return { command: process.execPath, prefixArgs: [override] };
    }
    return { command: override, prefixArgs: [] };
  }

  const execBase = basename(process.execPath)
    .replace(/\.exe$/i, "")
    .toLowerCase();
  if (execBase === "pi") {
    return { command: process.execPath, prefixArgs: [] };
  }

  const arg1 = process.argv[1];
  if (arg1 && existsSync(arg1) && !/\.test\.[cm]?[jt]sx?$/i.test(arg1)) {
    return { command: process.execPath, prefixArgs: [arg1] };
  }

  return { command: "pi", prefixArgs: [] };
}

function defaultSpawnProcess(options: SpawnChildOptions): ChildProcessWithoutNullStreams {
  return spawn(options.command, [...options.args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
  });
}

export class WorkerManager {
  private readonly projectDir: string;
  private readonly getHubEndpoint: () => { readonly url: string; readonly token: string };
  private readonly getMainSessionLineage: () => MainSessionLineage;
  private readonly extensionPath: string;
  private readonly spawnTimeoutMs: number;
  private readonly graceTermMs: number;
  private readonly graceKillMs: number;
  private readonly resolvePiInvocation: () => PiInvocation;
  private readonly spawnProcess: (options: SpawnChildOptions) => ChildProcessWithoutNullStreams;
  private readonly onRegisterWorkerSession?: (hubSessionId: string, handle: string) => void;
  private readonly onUnregisterWorkerSession?: (hubSessionId: string, handle: string) => void;
  private readonly onStateChange?: () => void;
  private readonly onWorkerOnline?: (handle: string) => void;
  private readonly onWorkerDespawned?: (handle: string) => void;
  private readonly onWorkerExit?: (handle: string) => void;
  private readonly onWorkerToolStart?: (event: WorkerToolStartEvent) => void;
  private readonly onWorkerToolEnd?: (event: WorkerToolEndEvent) => void;
  private readonly onUnexpectedExit?: (
    handle: string,
    code: number | null,
    signal: NodeJS.Signals | null,
    stderr: string,
  ) => void;

  private readonly workersByHandle = new Map<string, ManagedWorker>();
  private readonly workersBySessionId = new Map<string, ManagedWorker>();

  constructor(options: WorkerManagerOptions) {
    this.projectDir = options.projectDir;
    this.getHubEndpoint = options.getHubEndpoint;
    this.getMainSessionLineage = options.getMainSessionLineage ?? (() => ({}));
    this.extensionPath = options.extensionPath ?? resolveDefaultExtensionPath();
    this.spawnTimeoutMs =
      options.spawnTimeoutMs ?? Math.max(500, Number(process.env[ENV_SPAWN_TIMEOUT_MS] ?? 15_000));
    this.graceTermMs = options.graceTermMs ?? 3_000;
    this.graceKillMs = options.graceKillMs ?? 2_000;
    this.resolvePiInvocation = options.resolvePiInvocationFn ?? (() => resolveDefaultPiInvocation());
    this.spawnProcess = options.spawnProcessFn ?? defaultSpawnProcess;
    this.onRegisterWorkerSession = options.onRegisterWorkerSession;
    this.onUnregisterWorkerSession = options.onUnregisterWorkerSession;
    this.onStateChange = options.onStateChange;
    this.onWorkerOnline = options.onWorkerOnline;
    this.onWorkerDespawned = options.onWorkerDespawned;
    this.onWorkerExit = options.onWorkerExit;
    this.onWorkerToolStart = options.onWorkerToolStart;
    this.onWorkerToolEnd = options.onWorkerToolEnd;
    this.onUnexpectedExit = options.onUnexpectedExit;
  }

  get activeCount(): number {
    let count = 0;
    for (const worker of this.workersByHandle.values()) {
      if (worker.ready && !worker.exited) count += 1;
    }
    return count;
  }

  hasHandle(handle: string): boolean {
    return this.workersByHandle.has(handle);
  }

  listReadySnapshots(): LiveAgentSnapshot[] {
    const snapshots: LiveAgentSnapshot[] = [];
    for (const worker of this.workersByHandle.values()) {
      if (!worker.ready || worker.exited) continue;
      snapshots.push({
        handle: worker.handle,
        role: "worker",
        activity: worker.activity,
        sessionFile: worker.sessionFile,
      });
    }
    return snapshots;
  }

  markWorkerReady(hubSessionId: string): boolean {
    const worker = this.workersBySessionId.get(hubSessionId);
    if (!worker || worker.exited) return false;
    if (!worker.ready) {
      worker.ready = true;
      worker.resolveReady?.();
      this.onWorkerOnline?.(worker.handle);
      this.onStateChange?.();
    }
    return true;
  }

  async spawnWorker(persona: AgentPersona): Promise<SpawnAgentOutcome> {
    if (this.workersByHandle.has(persona.slug)) {
      throw new Error(`Agent "@${persona.slug}" is already running.`);
    }

    const endpoint = this.getHubEndpoint();
    const hubSessionId = randomUUID();
    const lineage = this.getMainSessionLineage();
    const linked =
      lineage.sessionFile && lineage.sessionDir
        ? createLinkedSessionFile({
            cwd: this.projectDir,
            sessionDir: lineage.sessionDir,
            parentSessionFile: lineage.sessionFile,
          })
        : undefined;

    const invocation = this.resolvePiInvocation();
    const args: string[] = [
      ...invocation.prefixArgs,
      "--mode",
      "rpc",
      "--extension",
      this.extensionPath,
      ...(linked ? ["--session", linked.file] : ["--no-session"]),
      ...(persona.metadata.model ? ["--model", persona.metadata.model] : []),
      ...(persona.metadata.thinking ? ["--thinking", persona.metadata.thinking] : []),
    ];

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      [ENV_HUB_URL]: endpoint.url,
      [ENV_HUB_TOKEN]: endpoint.token,
      [ENV_WORKER_AGENT]: persona.slug,
      [ENV_WORKER_SESSION_ID]: hubSessionId,
    };

    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.spawnProcess({
        command: invocation.command,
        args,
        cwd: this.projectDir,
        env,
      });
    } catch (error) {
      if (linked) rmSync(linked.file, { force: true });
      throw new Error(
        `Failed to spawn @${persona.slug}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    let stderrTail = "";
    let stdoutRemainder = "";

    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    const worker: ManagedWorker = {
      handle: persona.slug,
      hubSessionId,
      child,
      sessionFile: linked?.file,
      activity: "idle",
      ready: false,
      closing: false,
      exited: false,
      exitPromise,
    };

    this.workersByHandle.set(persona.slug, worker);
    this.workersBySessionId.set(hubSessionId, worker);
    this.onRegisterWorkerSession?.(hubSessionId, persona.slug);

    // Actively drain stdout JSONL so rpc-mode waitForRawStdoutBackpressure() never stalls.
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutRemainder += chunk;
      let newlineIdx = stdoutRemainder.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = stdoutRemainder.slice(0, newlineIdx).trim();
        stdoutRemainder = stdoutRemainder.slice(newlineIdx + 1);
        if (line.startsWith("{")) {
          this.handleRpcStdoutLine(worker, line);
        }
        newlineIdx = stdoutRemainder.indexOf("\n");
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrTail += chunk;
      if (stderrTail.length > MAX_STDERR_BYTES) {
        stderrTail = stderrTail.slice(stderrTail.length - MAX_STDERR_BYTES);
      }
    });

    const cleanupFromMaps = () => {
      if (this.workersByHandle.get(persona.slug) === worker) {
        this.workersByHandle.delete(persona.slug);
      }
      if (this.workersBySessionId.get(hubSessionId) === worker) {
        this.workersBySessionId.delete(hubSessionId);
        this.onUnregisterWorkerSession?.(hubSessionId, persona.slug);
      }
    };

    child.on("error", (err) => {
      if (!worker.ready) {
        worker.rejectReady?.(new Error(`Failed to launch @${persona.slug}: ${err.message}`));
      }
    });

    child.on("exit", (code, signal) => {
      worker.exited = true;
      const wasReady = worker.ready;
      const wasClosing = worker.closing;
      cleanupFromMaps();
      this.onWorkerExit?.(persona.slug);
      resolveExit();
      this.onStateChange?.();

      if (!wasReady) {
        const detail = stderrTail.trim() ? `: ${stderrTail.trim()}` : "";
        worker.rejectReady?.(
          new Error(
            `Worker @${persona.slug} exited before connecting (code=${String(code)}, signal=${String(signal)})${detail}`,
          ),
        );
        return;
      }

      if (wasClosing) {
        this.onWorkerDespawned?.(persona.slug);
      } else {
        this.onUnexpectedExit?.(persona.slug, code, signal, stderrTail.trim());
      }
    });

    try {
      await new Promise<void>((resolve, reject) => {
        if (worker.ready) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          const detail = stderrTail.trim() ? ` Stderr: ${stderrTail.trim()}` : "";
          reject(
            new Error(
              `Timed out waiting ${this.spawnTimeoutMs} ms for worker @${persona.slug} to connect.${detail}`,
            ),
          );
        }, this.spawnTimeoutMs);

        worker.resolveReady = () => {
          clearTimeout(timer);
          resolve();
        };
        worker.rejectReady = (err) => {
          clearTimeout(timer);
          reject(err);
        };
      });
    } catch (error) {
      worker.closing = true;
      await this.terminateWorkerProcess(worker);
      cleanupFromMaps();
      if (linked) {
        rmSync(linked.file, { force: true });
      }
      throw error;
    }

    return {
      handle: persona.slug,
      status: "online",
      sessionFile: linked?.file,
      model: persona.metadata.model,
      thinking: persona.metadata.thinking,
    };
  }

  private handleRpcStdoutLine(worker: ManagedWorker, line: string): void {
    try {
      const event = JSON.parse(line) as {
        type?: unknown;
        toolCallId?: unknown;
        toolName?: unknown;
        args?: unknown;
        isError?: unknown;
        durationMs?: unknown;
      };
      if (event.type === "agent_start" && worker.activity !== "working") {
        worker.activity = "working";
        this.onStateChange?.();
      } else if (
        (event.type === "agent_end" || event.type === "agent_settled") &&
        worker.activity !== "idle"
      ) {
        worker.activity = "idle";
        this.onStateChange?.();
      } else if (event.type === "tool_execution_start") {
        const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
        const toolName = typeof event.toolName === "string" ? event.toolName : undefined;
        if (toolCallId && toolName) {
          this.onWorkerToolStart?.({
            handle: worker.handle,
            toolCallId,
            toolName,
            args: event.args,
          });
        }
      } else if (event.type === "tool_execution_end") {
        const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
        const toolName = typeof event.toolName === "string" ? event.toolName : undefined;
        if (toolCallId && toolName) {
          this.onWorkerToolEnd?.({
            handle: worker.handle,
            toolCallId,
            toolName,
            isError: Boolean(event.isError),
            durationMs: typeof event.durationMs === "number" ? event.durationMs : undefined,
          });
        }
      }
    } catch {
      // Ignore malformed stdout lines.
    }
  }

  private async terminateWorkerProcess(worker: ManagedWorker): Promise<void> {
    if (worker.exited) return;

    try {
      if (!worker.child.stdin.destroyed && worker.child.stdin.writable) {
        if (worker.activity === "working") {
          worker.child.stdin.write('{"type":"abort"}\n');
        }
        worker.child.stdin.end();
      }
    } catch {
      // Ignore broken stdin pipe.
    }

    let termTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const timeoutChain = new Promise<void>((resolve) => {
      termTimer = setTimeout(() => {
        if (!worker.exited) {
          try {
            worker.child.kill("SIGTERM");
          } catch {
            // Ignore already dead process.
          }
          killTimer = setTimeout(() => {
            if (!worker.exited) {
              try {
                worker.child.kill("SIGKILL");
              } catch {
                // Ignore already dead process.
              }
            }
            resolve();
          }, this.graceKillMs);
          killTimer.unref?.();
        } else {
          resolve();
        }
      }, this.graceTermMs);
      termTimer.unref?.();
    });

    await Promise.race([worker.exitPromise, timeoutChain]);
    if (termTimer) clearTimeout(termTimer);
    if (killTimer) clearTimeout(killTimer);
    await worker.exitPromise;
  }

  async despawnWorker(handle: string): Promise<void> {
    const worker = this.workersByHandle.get(handle);
    if (!worker) {
      throw new Error(`Agent "@${handle}" is not currently spawned.`);
    }
    worker.closing = true;
    await this.terminateWorkerProcess(worker);
  }

  async shutdownAll(): Promise<void> {
    const active = [...this.workersByHandle.values()];
    for (const worker of active) {
      worker.closing = true;
    }
    await Promise.all(active.map((worker) => this.terminateWorkerProcess(worker)));
  }
}
