import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { normalizeSlug, projectKeyForCwd } from "../project.ts";
import { discoverRosterSlugs } from "../roster.ts";
import type { AgentInfo } from "../types.ts";

export type LiveSession = {
  readonly sessionId: string;
  readonly pid: number;
  readonly projectKey: string;
  readonly canonicalCwd: string;
  handle: string;
  readonly connectedAt: number;
  sseResponse?: ServerResponse;
};

export type RegisterSessionInput = {
  readonly pid: number;
  readonly cwd: string;
  readonly requestedHandle?: string;
};

export type RegisterSessionResult = {
  readonly session: LiveSession;
  readonly conflict: boolean;
  readonly conflictHandle?: string;
};

export type SseEvent =
  | {
      readonly type: "presence";
      readonly projectKey: string;
      readonly onlineCount: number;
      readonly agents: readonly AgentInfo[];
    }
  | {
      readonly type: "message_created";
      readonly projectKey: string;
      readonly thread: string;
      readonly sender: string;
      readonly messageId: number;
      readonly participants: readonly string[];
    };

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

export class SessionRegistry {
  private readonly sessions = new Map<string, LiveSession>();
  private readonly graceMs: number;
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly onZeroSessions?: () => void;
  private graceTimer: ReturnType<typeof setTimeout> | undefined;
  private sweepTimer: ReturnType<typeof setInterval> | undefined;
  private shuttingDown = false;

  constructor(
    options: {
      readonly graceMs?: number;
      readonly sweepIntervalMs?: number;
      readonly isPidAlive?: (pid: number) => boolean;
      readonly onZeroSessions?: () => void;
    } = {},
  ) {
    this.graceMs = options.graceMs ?? Number(process.env.PI_MESSENGER_GRACE_MS ?? 5_000);
    this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
    this.onZeroSessions = options.onZeroSessions;

    const sweepMs = options.sweepIntervalMs ?? 5_000;
    if (sweepMs > 0) {
      this.sweepTimer = setInterval(() => this.sweepDeadPids(), sweepMs);
      this.sweepTimer.unref();
    }
  }

  get size(): number {
    return this.sessions.size;
  }

  get isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  markShuttingDown(): void {
    this.shuttingDown = true;
    this.cancelGraceTimer();
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
  }

  private cancelGraceTimer(): void {
    if (this.graceTimer) {
      clearTimeout(this.graceTimer);
      this.graceTimer = undefined;
    }
  }

  private scheduleGraceShutdownIfEmpty(): void {
    if (this.sessions.size > 0 || this.shuttingDown) return;
    if (this.graceTimer) return;
    this.graceTimer = setTimeout(() => {
      this.graceTimer = undefined;
      if (this.sessions.size === 0 && !this.shuttingDown) {
        this.markShuttingDown();
        this.onZeroSessions?.();
      }
    }, this.graceMs);
  }

  private makeEphemeralHandle(projectKey: string, sessionId: string): string {
    const base = `session-${sessionId.slice(0, 6)}`;
    if (!this.findByHandle(projectKey, base)) return base;
    return `session-${sessionId.slice(0, 10)}`;
  }

  findByHandle(projectKey: string, handle: string): LiveSession | undefined {
    for (const session of this.sessions.values()) {
      if (session.projectKey === projectKey && session.handle === handle) return session;
    }
    return undefined;
  }

  getSession(sessionId: string): LiveSession | undefined {
    return this.sessions.get(sessionId);
  }

  register(input: RegisterSessionInput): RegisterSessionResult {
    this.cancelGraceTimer();
    const { canonicalCwd, projectKey } = projectKeyForCwd(input.cwd);
    const sessionId = randomUUID();
    const normalized = input.requestedHandle ? normalizeSlug(input.requestedHandle) : undefined;

    let handle: string;
    let conflict = false;
    let conflictHandle: string | undefined;

    if (normalized) {
      const owner = this.findByHandle(projectKey, normalized);
      if (owner && this.isPidAlive(owner.pid)) {
        conflict = true;
        conflictHandle = normalized;
        handle = this.makeEphemeralHandle(projectKey, sessionId);
      } else {
        if (owner) this.unregister(owner.sessionId);
        handle = normalized;
      }
    } else {
      handle = this.makeEphemeralHandle(projectKey, sessionId);
    }

    const session: LiveSession = {
      sessionId,
      pid: input.pid,
      projectKey,
      canonicalCwd,
      handle,
      connectedAt: Date.now(),
    };
    this.sessions.set(sessionId, session);
    this.broadcastPresence(projectKey, canonicalCwd);
    return { session, conflict, conflictHandle };
  }

  rename(
    sessionId: string,
    requestedHandle: string,
  ): { readonly ok: true; readonly session: LiveSession } | { readonly ok: false; readonly reason: string } {
    const session = this.sessions.get(sessionId);
    if (!session) return { ok: false, reason: "Session not found." };
    const normalized = normalizeSlug(requestedHandle);
    if (!normalized) return { ok: false, reason: "Invalid agent handle slug." };
    if (session.handle === normalized) return { ok: true, session };

    const owner = this.findByHandle(session.projectKey, normalized);
    if (owner && owner.sessionId !== sessionId) {
      if (this.isPidAlive(owner.pid)) {
        return { ok: false, reason: `Handle "@${normalized}" is already claimed in this project.` };
      }
      this.unregister(owner.sessionId);
    }

    session.handle = normalized;
    this.broadcastPresence(session.projectKey, session.canonicalCwd);
    return { ok: true, session };
  }

  unregister(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    this.sessions.delete(sessionId);
    if (session.sseResponse && !session.sseResponse.writableEnded) {
      try {
        session.sseResponse.end();
      } catch {
        // Ignore already-closed socket.
      }
    }
    this.broadcastPresence(session.projectKey, session.canonicalCwd);
    this.scheduleGraceShutdownIfEmpty();
    return true;
  }

  attachSse(sessionId: string, res: ServerResponse): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    if (session.sseResponse && session.sseResponse !== res && !session.sseResponse.writableEnded) {
      try {
        session.sseResponse.end();
      } catch {
        // Ignore.
      }
    }
    session.sseResponse = res;
    return true;
  }

  detachSse(sessionId: string, res: ServerResponse): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.sseResponse !== res) return;
    session.sseResponse = undefined;
    // Persistent SSE stream doubles as crash-safe liveness: closing it removes the session.
    this.unregister(sessionId);
  }

  listProjectAgents(projectKey: string, canonicalCwd: string): AgentInfo[] {
    const onlineByHandle = new Map<string, LiveSession>();
    for (const session of this.sessions.values()) {
      if (session.projectKey === projectKey) {
        onlineByHandle.set(session.handle, session);
      }
    }

    const rosterSlugs = new Set(discoverRosterSlugs(canonicalCwd));
    const agents: AgentInfo[] = [];

    for (const [handle, session] of onlineByHandle.entries()) {
      agents.push({
        handle,
        status: "online",
        source: rosterSlugs.has(handle) ? "roster" : "session",
        sessionId: session.sessionId,
      });
    }

    for (const slug of rosterSlugs) {
      if (!onlineByHandle.has(slug)) {
        agents.push({
          handle: slug,
          status: "offline",
          source: "roster",
        });
      }
    }

    return agents.sort((a, b) => {
      if (a.status !== b.status) return a.status === "online" ? -1 : 1;
      return a.handle.localeCompare(b.handle);
    });
  }

  onlineCountInProject(projectKey: string): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.projectKey === projectKey) count += 1;
    }
    return count;
  }

  private writeSse(res: ServerResponse | undefined, event: SseEvent): void {
    if (!res || res.writableEnded) return;
    try {
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    } catch {
      // Ignore broken pipe; close listener will clean up session.
    }
  }

  broadcastPresence(projectKey: string, canonicalCwd: string): void {
    const agents = this.listProjectAgents(projectKey, canonicalCwd);
    const onlineCount = agents.filter((a) => a.status === "online").length;
    const event: SseEvent = { type: "presence", projectKey, onlineCount, agents };
    for (const session of this.sessions.values()) {
      if (session.projectKey === projectKey) {
        this.writeSse(session.sseResponse, event);
      }
    }
  }

  notifyMessageCreated(
    projectKey: string,
    thread: string,
    sender: string,
    messageId: number,
    participants: readonly string[],
  ): void {
    const event: SseEvent = {
      type: "message_created",
      projectKey,
      thread,
      sender,
      messageId,
      participants,
    };
    for (const session of this.sessions.values()) {
      if (
        session.projectKey === projectKey &&
        session.handle !== sender &&
        participants.includes(session.handle)
      ) {
        this.writeSse(session.sseResponse, event);
      }
    }
  }

  sweepDeadPids(): void {
    const dead: string[] = [];
    for (const session of this.sessions.values()) {
      if (!this.isPidAlive(session.pid)) {
        dead.push(session.sessionId);
      }
    }
    for (const id of dead) {
      this.unregister(id);
    }
    if (this.sessions.size === 0) {
      this.scheduleGraceShutdownIfEmpty();
    }
  }
}
