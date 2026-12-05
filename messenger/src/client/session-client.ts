import type { SseEvent } from "../daemon/registry.ts";
import type {
  AgentInfo,
  DaemonInfo,
  PendingNudgeItem,
  ThreadMessage,
  ThreadMetadata,
  ThreadSummary,
} from "../types.ts";

export type RegisterResponse = {
  readonly sessionId: string;
  readonly handle: string;
  readonly projectKey: string;
  readonly canonicalCwd: string;
  readonly teamId: string;
  readonly conflict: boolean;
  readonly conflictHandle?: string;
  readonly onlinePeers: number;
  readonly unreadTotal: number;
};

export type StatusSnapshot = {
  readonly self: string;
  readonly canonicalCwd: string;
  readonly teamId: string;
  readonly agents: readonly AgentInfo[];
  readonly threads: readonly ThreadSummary[];
  readonly unreadTotal: number;
};

export type PendingNudgeResponse = {
  readonly items: readonly PendingNudgeItem[];
  readonly unreadTotal: number;
  readonly onlinePeers: number;
};

export class SessionRegistrationError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
export type SessionClientHandlers = {
  readonly onEvent?: (event: SseEvent) => void;
  readonly onDisconnect?: () => void;
};

export class MessengerSessionClient {
  readonly info: DaemonInfo;
  readonly sessionId: string;
  handle: string;
  readonly projectKey: string;
  readonly canonicalCwd: string;
  readonly teamId: string;
  private readonly handlers: SessionClientHandlers;
  private sseAbort: AbortController | undefined;
  private closed = false;

  private constructor(info: DaemonInfo, reg: RegisterResponse, handlers: SessionClientHandlers) {
    this.info = info;
    this.sessionId = reg.sessionId;
    this.handle = reg.handle;
    this.projectKey = reg.projectKey;
    this.canonicalCwd = reg.canonicalCwd;
    this.teamId = reg.teamId;
    this.handlers = handlers;
  }

  private get baseUrl(): string {
    return `http://127.0.0.1:${this.info.port}`;
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.info.token}`,
      ...extra,
    };
  }

  static async connect(
    info: DaemonInfo,
    options: {
      readonly pid: number;
      readonly cwd: string;
      readonly requestedHandle?: string;
      readonly piSessionId: string;
      readonly handlers?: SessionClientHandlers;
    },
  ): Promise<{ readonly client: MessengerSessionClient; readonly registration: RegisterResponse }> {
    const resp = await fetch(`http://127.0.0.1:${info.port}/api/sessions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${info.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        pid: options.pid,
        cwd: options.cwd,
        requestedHandle: options.requestedHandle,
        piSessionId: options.piSessionId,
      }),
    });
    if (!resp.ok) {
      let detail = `Failed to register messenger session (HTTP ${resp.status})`;
      try {
        const body = (await resp.json()) as { error?: unknown };
        if (typeof body.error === "string" && body.error) detail = body.error;
      } catch {
        // Fall back to the generic message when the body is unreadable.
      }
      throw new SessionRegistrationError(resp.status, detail);
    }
    const registration = (await resp.json()) as RegisterResponse;
    const client = new MessengerSessionClient(info, registration, options.handlers ?? {});
    client.startEventStream();
    return { client, registration };
  }

  startEventStream(): void {
    if (this.closed) return;
    this.sseAbort?.abort();
    const controller = new AbortController();
    this.sseAbort = controller;

    void this.consumeSseLoop(controller.signal);
  }

  private async consumeSseLoop(signal: AbortSignal): Promise<void> {
    try {
      const resp = await fetch(`${this.baseUrl}/api/sessions/${encodeURIComponent(this.sessionId)}/events`, {
        headers: this.authHeaders(),
        signal,
      });
      if (!resp.ok || !resp.body) {
        if (!this.closed && !signal.aborted) this.handlers.onDisconnect?.();
        return;
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (!this.closed && !signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          this.dispatchSseFrame(frame);
          boundary = buffer.indexOf("\n\n");
        }
      }
      if (!this.closed && !signal.aborted) {
        this.handlers.onDisconnect?.();
      }
    } catch {
      if (!this.closed && !signal.aborted) {
        this.handlers.onDisconnect?.();
      }
    }
  }

  private dispatchSseFrame(frame: string): void {
    const dataLines: string[] = [];
    for (const line of frame.split("\n")) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    try {
      const parsed = JSON.parse(dataLines.join("\n")) as SseEvent;
      this.handlers.onEvent?.(parsed);
    } catch {
      // Ignore malformed SSE frame.
    }
  }

  async rename(
    handle: string,
  ): Promise<
    | { readonly ok: true; readonly handle: string; readonly unreadTotal: number }
    | { readonly ok: false; readonly error: string }
  > {
    const resp = await fetch(`${this.baseUrl}/api/sessions/${encodeURIComponent(this.sessionId)}`, {
      method: "PATCH",
      headers: this.authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ handle }),
    });
    const body = (await resp.json()) as { handle?: string; unreadTotal?: number; error?: string };
    if (!resp.ok || !body.handle) {
      return { ok: false, error: body.error ?? `HTTP ${resp.status}` };
    }
    this.handle = body.handle;
    return { ok: true, handle: body.handle, unreadTotal: body.unreadTotal ?? 0 };
  }

  async getPendingNudges(mode: "notified" | "offline" = "notified"): Promise<PendingNudgeResponse> {
    const resp = await fetch(
      `${this.baseUrl}/api/sessions/${encodeURIComponent(this.sessionId)}/pending-nudge?mode=${mode}`,
      { headers: this.authHeaders() },
    );
    if (!resp.ok) {
      throw new Error(`pending-nudge failed (HTTP ${resp.status})`);
    }
    return (await resp.json()) as PendingNudgeResponse;
  }

  async ackNotified(items: readonly PendingNudgeItem[]): Promise<void> {
    if (items.length === 0) return;
    const resp = await fetch(
      `${this.baseUrl}/api/sessions/${encodeURIComponent(this.sessionId)}/ack-notified`,
      {
        method: "POST",
        headers: this.authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          acks: items.map((item) => ({ thread: item.thread, latestMessageId: item.latestMessageId })),
        }),
      },
    );
    if (!resp.ok) {
      throw new Error(`ack-notified failed (HTTP ${resp.status})`);
    }
  }

  async addTeamMembers(
    members: readonly { readonly handle: string; readonly sessionId: string }[],
  ): Promise<
    { readonly ok: true; readonly teamId: string } | { readonly ok: false; readonly error: string }
  > {
    const resp = await fetch(
      `${this.baseUrl}/api/sessions/${encodeURIComponent(this.sessionId)}/team/members`,
      {
        method: "POST",
        headers: this.authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ members }),
      },
    );
    const body = (await resp.json().catch(() => undefined)) as
      | { teamId?: string; error?: unknown }
      | undefined;
    if (!resp.ok) {
      const detail = typeof body?.error === "string" && body.error ? body.error : `HTTP ${resp.status}`;
      return { ok: false, error: detail };
    }
    return { ok: true, teamId: body?.teamId ?? this.teamId };
  }

  async getStatus(): Promise<StatusSnapshot> {
    const resp = await fetch(`${this.baseUrl}/api/sessions/${encodeURIComponent(this.sessionId)}/status`, {
      headers: this.authHeaders(),
    });
    if (!resp.ok) {
      throw new Error(`status failed (HTTP ${resp.status})`);
    }
    return (await resp.json()) as StatusSnapshot;
  }

  async inspectThread(
    slug: string,
  ): Promise<{ readonly thread: ThreadMetadata; readonly messages: readonly ThreadMessage[] }> {
    const resp = await fetch(
      `${this.baseUrl}/api/sessions/${encodeURIComponent(this.sessionId)}/threads/${encodeURIComponent(slug)}`,
      { headers: this.authHeaders() },
    );
    const body = (await resp.json()) as {
      thread?: ThreadMetadata;
      messages?: readonly ThreadMessage[];
      error?: string;
    };
    if (!resp.ok || !body.thread) {
      throw new Error(body.error ?? `HTTP ${resp.status}`);
    }
    return { thread: body.thread, messages: body.messages ?? [] };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.sseAbort?.abort();
    try {
      await fetch(`${this.baseUrl}/api/sessions/${encodeURIComponent(this.sessionId)}`, {
        method: "DELETE",
        headers: this.authHeaders(),
      });
    } catch {
      // Daemon may already be exiting.
    }
  }
}
