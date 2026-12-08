import type { PendingNudgeItem } from "./conversations.ts";
import type { HubSseEvent } from "./hub.ts";
import type { MessageCreatedEvent } from "./mcp.ts";

export type PendingNudgeResponse = {
  readonly items: readonly PendingNudgeItem[];
  readonly unreadTotal: number;
};

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** The hub is always in-process on loopback; reject anything else before use. */
function normalizeLoopbackHubUrl(raw: string): string {
  const trimmed = raw.replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`Invalid team hub URL: ${raw}`);
  }
  const host = url.hostname;
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !loopback) {
    throw new Error(`Team hub URL must be loopback http(s): ${raw}`);
  }
  return trimmed;
}

export type TeamWorkerClientOptions = {
  readonly hubUrl: string;
  readonly token: string;
  readonly sessionId: string;
  readonly handle: string;
  readonly onMessageCreated?: (event: MessageCreatedEvent) => void;
  readonly onDisconnect?: () => void;
  readonly onReconnect?: () => void;
  /** Injected in tests; defaults to the global fetch. */
  readonly fetchFn?: FetchLike;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
};

/** Capped exponential backoff for event-stream reconnects. */
export function reconnectDelayMs(attempt: number, baseMs: number, maxMs: number): number {
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt));
}

export class TeamWorkerClient {
  readonly hubUrl: string;
  readonly token: string;
  readonly sessionId: string;
  readonly handle: string;
  private readonly onMessageCreated?: (event: MessageCreatedEvent) => void;
  private readonly onDisconnect?: () => void;
  private readonly onReconnect?: () => void;
  private readonly fetchFn: FetchLike;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private sseAbort: AbortController | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectAttempt = 0;
  private streamGeneration = 0;
  private closed = false;

  private constructor(options: TeamWorkerClientOptions) {
    this.hubUrl = normalizeLoopbackHubUrl(options.hubUrl);
    this.token = options.token;
    this.sessionId = options.sessionId;
    this.handle = options.handle;
    this.onMessageCreated = options.onMessageCreated;
    this.onDisconnect = options.onDisconnect;
    this.onReconnect = options.onReconnect;
    this.fetchFn = options.fetchFn ?? fetch;
    this.reconnectBaseMs = options.reconnectBaseMs ?? 250;
    this.reconnectMaxMs = options.reconnectMaxMs ?? 5_000;
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      ...extra,
    };
  }

  static async connect(options: TeamWorkerClientOptions): Promise<TeamWorkerClient> {
    const client = new TeamWorkerClient(options);
    await client.openEventStream();
    return client;
  }

  private async openEventStream(): Promise<void> {
    this.sseAbort?.abort();
    const controller = new AbortController();
    this.sseAbort = controller;
    const generation = ++this.streamGeneration;

    const resp = await this.fetchFn(
      `${this.hubUrl}/api/sessions/${encodeURIComponent(this.sessionId)}/events`,
      {
        headers: this.authHeaders(),
        signal: controller.signal,
      },
    );
    if (!resp.ok || !resp.body) {
      throw new Error(`Failed to connect worker SSE stream (HTTP ${resp.status})`);
    }
    this.reconnectAttempt = 0;

    void this.consumeStream(resp.body, controller.signal, generation);
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const delay = reconnectDelayMs(this.reconnectAttempt, this.reconnectBaseMs, this.reconnectMaxMs);
    this.reconnectAttempt += 1;
    const jitter = Math.floor(Math.random() * Math.min(delay, 250));
    this.reconnectTimer = setTimeout(
      () => {
        this.reconnectTimer = undefined;
        void this.reconnect();
      },
      Math.min(this.reconnectMaxMs, delay + jitter),
    );
  }

  private async reconnect(): Promise<void> {
    if (this.closed) return;
    try {
      await this.openEventStream();
      this.onReconnect?.();
    } catch {
      this.scheduleReconnect();
    }
  }

  private async consumeStream(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    generation: number,
  ): Promise<void> {
    try {
      const reader = body.getReader();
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
          this.dispatchFrame(frame);
          boundary = buffer.indexOf("\n\n");
        }
      }
    } catch {
      // A broken stream is handled like a clean end: reconnect below.
    }
    if (this.closed || signal.aborted || generation !== this.streamGeneration) return;
    this.onDisconnect?.();
    this.scheduleReconnect();
  }

  private dispatchFrame(frame: string): void {
    const dataLines: string[] = [];
    for (const line of frame.split("\n")) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    try {
      const parsed = JSON.parse(dataLines.join("\n")) as HubSseEvent;
      if (parsed.type === "message_created") {
        this.onMessageCreated?.(parsed);
      }
    } catch {
      // Ignore malformed SSE frame.
    }
  }

  async getPendingNudges(): Promise<PendingNudgeResponse> {
    const resp = await this.fetchFn(
      `${this.hubUrl}/api/sessions/${encodeURIComponent(this.sessionId)}/pending-nudge`,
      { headers: this.authHeaders() },
    );
    if (!resp.ok) {
      throw new Error(`pending-nudge failed (HTTP ${resp.status})`);
    }
    return (await resp.json()) as PendingNudgeResponse;
  }

  async ackNotified(items: readonly PendingNudgeItem[]): Promise<void> {
    if (items.length === 0) return;
    const resp = await this.fetchFn(
      `${this.hubUrl}/api/sessions/${encodeURIComponent(this.sessionId)}/ack-notified`,
      {
        method: "POST",
        headers: this.authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          acks: items.map((item) => ({
            conversation: item.conversation,
            latestMessageId: item.latestMessageId,
          })),
        }),
      },
    );
    if (!resp.ok) {
      throw new Error(`ack-notified failed (HTTP ${resp.status})`);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.sseAbort?.abort();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }
}
