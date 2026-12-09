import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { ActionLogStore } from "./action-log.ts";
import { ConversationStore } from "./conversations.ts";
import {
  type AgentActivity,
  handleTeamMcpHttpRequest,
  type LiveAgentSnapshot,
  type MessageCreatedEvent,
  type TeamSessionRole,
} from "./mcp.ts";
import { type ForegroundIdentity, anonymousForeground } from "./roster.ts";
import { type MainSessionLineage, WorkerManager, type WorkerManagerOptions } from "./workers.ts";

export type HubSseEvent =
  | { readonly type: "ready" }
  | ({ readonly type: "message_created" } & MessageCreatedEvent);

type HubSession = {
  readonly sessionId: string;
  readonly handle: string;
  readonly role: TeamSessionRole;
  sseResponse?: ServerResponse;
};

export type StartTeamHubOptions = {
  readonly projectDir: string;
  readonly foreground?: ForegroundIdentity;
  readonly getMainSessionLineage?: () => MainSessionLineage;
  readonly onMainMessage?: (event: MessageCreatedEvent) => void;
  readonly onStateChange?: () => void;
  readonly onUnexpectedWorkerExit?: WorkerManagerOptions["onUnexpectedExit"];
  readonly workerOptions?: Omit<
    WorkerManagerOptions,
    | "projectDir"
    | "getHubEndpoint"
    | "getMainSessionLineage"
    | "onRegisterWorkerSession"
    | "onUnregisterWorkerSession"
    | "onStateChange"
    | "onWorkerOnline"
    | "onWorkerDespawned"
    | "onWorkerExit"
    | "onWorkerToolStart"
    | "onWorkerToolEnd"
    | "onUnexpectedExit"
  >;
};

export type TeamHubInstance = {
  readonly server: Server;
  readonly port: number;
  readonly baseUrl: string;
  readonly token: string;
  readonly mainSessionId: string;
  readonly foreground: ForegroundIdentity;
  readonly foregroundHandle: string;
  readonly conversations: ConversationStore;
  readonly actionLog: ActionLogStore;
  readonly workers: WorkerManager;
  readonly setMainActivity: (activity: AgentActivity) => void;
  readonly listLiveAgents: () => ReadonlyMap<string, LiveAgentSnapshot>;
  readonly close: () => Promise<void>;
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  const maxBytes = 1024 * 1024;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error("Request body exceeds 1 MiB limit.");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return undefined;
  return JSON.parse(raw) as unknown;
}

function constantTimeBearerMatch(provided: string | undefined, expectedToken: string): boolean {
  if (!provided) return false;
  const prefix = "Bearer ";
  if (!provided.startsWith(prefix)) return false;
  const candidate = provided.slice(prefix.length);
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expectedToken, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function writeSseEvent(res: ServerResponse | undefined, event: HubSseEvent): void {
  if (!res || res.writableEnded) return;
  try {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  } catch {
    // Broken pipe; close listener handles cleanup.
  }
}

export async function startTeamHub(options: StartTeamHubOptions): Promise<TeamHubInstance> {
  const token = randomBytes(32).toString("hex");
  const mainSessionId = randomUUID();
  const conversations = new ConversationStore();
  const actionLog = new ActionLogStore();
  const foreground = options.foreground ?? anonymousForeground();
  const foregroundHandle = foreground.handle;
  const sessions = new Map<string, HubSession>([
    [
      mainSessionId,
      {
        sessionId: mainSessionId,
        handle: foregroundHandle,
        role: "main",
      },
    ],
  ]);

  let mainActivity: AgentActivity = "idle";
  let port = 0;
  let closingPromise: Promise<void> | undefined;

  const getBaseUrl = () => `http://127.0.0.1:${port}`;

  const workers = new WorkerManager({
    ...options.workerOptions,
    projectDir: options.projectDir,
    getHubEndpoint: () => ({ url: getBaseUrl(), token }),
    getMainSessionLineage: options.getMainSessionLineage,
    onRegisterWorkerSession: (hubSessionId, handle) => {
      sessions.set(hubSessionId, {
        sessionId: hubSessionId,
        handle,
        role: "worker",
      });
    },
    onUnregisterWorkerSession: (hubSessionId) => {
      const existing = sessions.get(hubSessionId);
      sessions.delete(hubSessionId);
      if (existing?.sseResponse && !existing.sseResponse.writableEnded) {
        try {
          existing.sseResponse.end();
        } catch {
          // Ignore already closed socket.
        }
      }
    },
    onStateChange: options.onStateChange,
    onWorkerOnline: (handle) => {
      actionLog.recordLifecycle({ agent: handle, action: "online" });
    },
    onWorkerDespawned: (handle) => {
      actionLog.recordLifecycle({ agent: handle, action: "despawned" });
    },
    onWorkerExit: (handle) => {
      actionLog.clearPendingForAgent(handle);
    },
    onWorkerToolStart: (event) => {
      actionLog.recordToolStart({
        agent: event.handle,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: event.args,
      });
    },
    onWorkerToolEnd: (event) => {
      actionLog.recordToolEnd({
        agent: event.handle,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        isError: event.isError,
        durationMs: event.durationMs,
      });
    },
    onUnexpectedExit: (handle, code, signal, stderr) => {
      actionLog.recordLifecycle({ agent: handle, action: "exited" });
      options.onUnexpectedWorkerExit?.(handle, code, signal, stderr);
    },
  });

  const listLiveAgents = (): ReadonlyMap<string, LiveAgentSnapshot> => {
    const map = new Map<string, LiveAgentSnapshot>([
      [
        foregroundHandle,
        {
          handle: foregroundHandle,
          role: "main",
          activity: mainActivity,
        },
      ],
    ]);
    for (const snap of workers.listReadySnapshots()) {
      map.set(snap.handle, snap);
    }
    return map;
  };

  const notifyMessageCreated = (event: MessageCreatedEvent): void => {
    const recipients = event.participants.filter((participant) => participant !== event.sender);
    actionLog.recordMessage({
      sender: event.sender,
      recipients,
      conversation: event.conversation,
      messageId: event.messageId,
    });
    options.onStateChange?.();
    for (const participant of event.participants) {
      if (participant === event.sender) continue;
      if (participant === foregroundHandle) {
        options.onMainMessage?.(event);
        continue;
      }
      for (const session of sessions.values()) {
        if (session.role === "worker" && session.handle === participant) {
          writeSseEvent(session.sseResponse, {
            type: "message_created",
            ...event,
          });
        }
      }
    }
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = url.pathname;
      const method = req.method ?? "GET";

      if (!constantTimeBearerMatch(req.headers.authorization, token)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }

      if (path === "/health" && method === "GET") {
        sendJson(res, 200, {
          service: "pi-team",
          authenticated: true,
          port,
          activeWorkers: workers.activeCount,
        });
        return;
      }

      if (path === "/mcp") {
        const headerVal = req.headers["x-team-session-id"];
        const sessionId = Array.isArray(headerVal) ? headerVal[0] : headerVal;
        const session = sessionId ? sessions.get(sessionId) : undefined;
        if (!session) {
          sendJson(res, 403, { error: "Invalid or expired X-Team-Session-Id" });
          return;
        }
        const parsedBody = method === "POST" ? await readJsonBody(req) : undefined;
        await handleTeamMcpHttpRequest(
          req,
          res,
          session.role,
          {
            projectDir: options.projectDir,
            foreground,
            conversations,
            actionLog,
            resolveCaller: () => {
              const current = sessions.get(session.sessionId);
              return current ? { handle: current.handle, role: current.role } : undefined;
            },
            listLiveAgents,
            spawnWorker: (persona) => workers.spawnWorker(persona),
            despawnWorker: (handle) => workers.despawnWorker(handle),
            onMessageCreated: notifyMessageCreated,
          },
          parsedBody,
        );
        return;
      }

      const sessionMatch = /^\/api\/sessions\/([^/]+)(\/.*)?$/.exec(path);
      if (sessionMatch) {
        const sessionId = decodeURIComponent(sessionMatch[1] ?? "");
        const subPath = sessionMatch[2] ?? "";
        const session = sessions.get(sessionId);
        if (!session) {
          sendJson(res, 404, { error: "Session not found" });
          return;
        }

        if (subPath === "/events" && method === "GET") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
          });
          if (session.sseResponse && session.sseResponse !== res && !session.sseResponse.writableEnded) {
            try {
              session.sseResponse.end();
            } catch {
              // Ignore.
            }
          }
          session.sseResponse = res;
          writeSseEvent(res, { type: "ready" });
          if (session.role === "worker") {
            workers.markWorkerReady(session.sessionId);
          }
          req.on("close", () => {
            if (session.sseResponse === res) {
              session.sseResponse = undefined;
            }
          });
          return;
        }

        if (subPath === "/pending-nudge" && method === "GET") {
          const pending = conversations.getPendingNudges(session.handle);
          sendJson(res, 200, pending);
          return;
        }

        if (subPath === "/ack-notified" && method === "POST") {
          const body = (await readJsonBody(req)) as
            | { acks?: { conversation: string; latestMessageId: number }[] }
            | undefined;
          conversations.ackNotified(session.handle, body?.acks ?? []);
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (error) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  port = (server.address() as AddressInfo).port;

  const close = async (): Promise<void> => {
    if (closingPromise) return closingPromise;
    closingPromise = (async () => {
      await workers.shutdownAll();
      for (const session of sessions.values()) {
        if (session.sseResponse && !session.sseResponse.writableEnded) {
          try {
            session.sseResponse.end();
          } catch {
            // Ignore.
          }
        }
      }
      sessions.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    })();
    return closingPromise;
  };

  return {
    server,
    port,
    baseUrl: getBaseUrl(),
    token,
    mainSessionId,
    foreground,
    foregroundHandle,
    conversations,
    actionLog,
    workers,
    setMainActivity: (activity) => {
      if (mainActivity !== activity) {
        mainActivity = activity;
        options.onStateChange?.();
      }
    },
    listLiveAgents,
    close,
  };
}
