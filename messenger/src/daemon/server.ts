import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { canonicalizeCwd, ensureStateDir } from "../project.ts";
import { MessengerStore, MessengerStoreError } from "../store.ts";
import { TeamRegistry, migrateLegacyThreads } from "../teams.ts";
import type { DaemonInfo } from "../types.ts";
import { handleMcpHttpRequest } from "./mcp.ts";
import { SessionRegistry } from "./registry.ts";

export const DAEMON_VERSION = "0.1.0";

export type DaemonInstance = {
  readonly server: Server;
  readonly port: number;
  readonly token: string;
  readonly registry: SessionRegistry;
  readonly store: MessengerStore;
  readonly teams: TeamRegistry;
  readonly close: () => Promise<void>;
};

export function daemonInfoPath(homeDir: string): string {
  return join(homeDir, "daemon.json");
}

export function readDaemonInfo(homeDir: string): DaemonInfo | undefined {
  try {
    const parsed = JSON.parse(readFileSync(daemonInfoPath(homeDir), "utf8")) as Partial<DaemonInfo>;
    if (
      typeof parsed.pid !== "number" ||
      typeof parsed.port !== "number" ||
      typeof parsed.token !== "string"
    ) {
      return undefined;
    }
    return {
      pid: parsed.pid,
      port: parsed.port,
      token: parsed.token,
      startedAt: parsed.startedAt ?? 0,
      version: parsed.version ?? DAEMON_VERSION,
    };
  } catch {
    return undefined;
  }
}

export function writeDaemonInfoAtomic(homeDir: string, info: DaemonInfo): void {
  ensureStateDir(homeDir);
  const target = daemonInfoPath(homeDir);
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, JSON.stringify(info, null, 2), { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(temp, 0o600);
  } catch {
    // Windows ignores POSIX mode bits.
  }
  renameSync(temp, target);
}

export function removeDaemonInfoIfOwned(homeDir: string, pid: number): void {
  const existing = readDaemonInfo(homeDir);
  if (!existing || existing.pid !== pid) return;
  rmSync(daemonInfoPath(homeDir), { force: true });
}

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

function constantTimeTokenMatch(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const prefix = "Bearer ";
  if (!provided.startsWith(prefix)) return false;
  const token = provided.slice(prefix.length);
  const a = Buffer.from(token, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function startMessengerDaemon(options: {
  readonly homeDir: string;
  readonly projectCwd: string;
  readonly graceMs?: number;
  readonly sweepIntervalMs?: number;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly writeStateFile?: boolean;
  readonly onShutdown?: () => void;
}): Promise<DaemonInstance> {
  const token = randomBytes(32).toString("hex");
  const boundProject = canonicalizeCwd(options.projectCwd);
  const store = new MessengerStore(options.homeDir);
  const teams = new TeamRegistry(options.homeDir);
  migrateLegacyThreads(options.homeDir, teams);
  const hasTeamThreads = (teamId: string): boolean => {
    try {
      const raw = JSON.parse(readFileSync(join(options.homeDir, teamId, "threads.json"), "utf8")) as {
        threads?: Record<string, unknown>;
      };
      return Object.keys(raw.threads ?? {}).length > 0;
    } catch {
      return false;
    }
  };

  let serverRef: Server | undefined;
  let closingPromise: Promise<void> | undefined;

  const closeDaemon = async (): Promise<void> => {
    if (closingPromise) return closingPromise;
    closingPromise = (async () => {
      registry.markShuttingDown();
      if (options.writeStateFile !== false) {
        removeDaemonInfoIfOwned(options.homeDir, process.pid);
      }
      if (serverRef) {
        await new Promise<void>((resolve) => {
          serverRef?.close(() => resolve());
          // Force-close idle keep-alive/SSE sockets promptly.
          serverRef?.closeAllConnections?.();
        });
      }
      options.onShutdown?.();
    })();
    return closingPromise;
  };

  const registry = new SessionRegistry({
    graceMs: options.graceMs,
    sweepIntervalMs: options.sweepIntervalMs,
    isPidAlive: options.isPidAlive,
    onZeroSessions: () => {
      void closeDaemon();
    },
    teams,
    onUnregister: (session) => {
      teams.release(session.piSessionId, hasTeamThreads);
    },
  });

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = url.pathname;
      const method = req.method ?? "GET";
      const authorized = constantTimeTokenMatch(req.headers.authorization, token);

      if (path === "/health" && method === "GET") {
        if (!authorized) {
          sendJson(res, 200, { service: "pi-messenger", version: DAEMON_VERSION });
          return;
        }
        const addr = server.address() as AddressInfo | null;
        sendJson(res, 200, {
          service: "pi-messenger",
          version: DAEMON_VERSION,
          authenticated: true,
          pid: process.pid,
          port: addr?.port ?? 0,
          activeSessions: registry.size,
        });
        return;
      }

      if (!authorized) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }

      if (path === "/mcp") {
        const sessionIdHeader = req.headers["x-messenger-session-id"];
        const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;
        if (!sessionId || !registry.getSession(sessionId)) {
          sendJson(res, 403, { error: "Invalid or expired X-Messenger-Session-Id" });
          return;
        }
        const parsedBody = method === "POST" ? await readJsonBody(req) : undefined;
        await handleMcpHttpRequest(req, res, sessionId, registry, store, parsedBody);
        return;
      }

      if (path === "/api/sessions" && method === "POST") {
        if (registry.isShuttingDown) {
          sendJson(res, 503, { error: "Daemon is shutting down" });
          return;
        }
        const body = (await readJsonBody(req)) as
          | { pid?: number; cwd?: string; requestedHandle?: string; piSessionId?: string }
          | undefined;
        if (!body || typeof body.pid !== "number" || typeof body.cwd !== "string") {
          sendJson(res, 400, { error: "Missing pid or cwd" });
          return;
        }
        if (typeof body.piSessionId !== "string" || body.piSessionId.length === 0) {
          sendJson(res, 400, { error: "Missing Pi session id" });
          return;
        }
        if (canonicalizeCwd(body.cwd) !== boundProject) {
          sendJson(res, 409, {
            error: "Daemon is bound to a different project.",
          });
          return;
        }
        const registered = registry.register({
          pid: body.pid,
          cwd: body.cwd,
          requestedHandle: body.requestedHandle,
          piSessionId: body.piSessionId,
        });
        if (!registered.ok) {
          if (registered.reason === "handle_taken") {
            sendJson(res, 409, {
              error: `Handle "${body.requestedHandle}" is already claimed in this project.`,
            });
          } else {
            sendJson(res, 400, { error: "Missing agent handle" });
          }
          return;
        }
        const onlinePeers = registry.onlineCountInProject(
          registered.session.projectKey,
          registered.session.teamId,
        );
        const unreadTotal = await store.getUnreadTotal(
          registered.session.teamId,
          registered.session.canonicalCwd,
          registered.session.handle,
        );
        sendJson(res, 200, {
          sessionId: registered.session.sessionId,
          handle: registered.session.handle,
          projectKey: registered.session.projectKey,
          canonicalCwd: registered.session.canonicalCwd,
          teamId: registered.session.teamId,
          conflict: false,
          onlinePeers,
          unreadTotal,
        });
        return;
      }

      const sessionMatch = /^\/api\/sessions\/([^/]+)(\/.*)?$/.exec(path);
      if (sessionMatch) {
        const sessionId = decodeURIComponent(sessionMatch[1] ?? "");
        const subPath = sessionMatch[2] ?? "";
        const session = registry.getSession(sessionId);
        if (!session) {
          sendJson(res, 404, { error: "Session not found" });
          return;
        }

        if (subPath === "" && method === "PATCH") {
          const body = (await readJsonBody(req)) as { handle?: string } | undefined;
          if (!body || typeof body.handle !== "string") {
            sendJson(res, 400, { error: "Missing handle" });
            return;
          }
          const renamed = registry.rename(sessionId, body.handle);
          if (!renamed.ok) {
            sendJson(res, 409, { error: renamed.reason });
            return;
          }
          const unreadTotal = await store.getUnreadTotal(
            renamed.session.teamId,
            renamed.session.canonicalCwd,
            renamed.session.handle,
          );
          sendJson(res, 200, { handle: renamed.session.handle, unreadTotal });
          return;
        }

        if (subPath === "/team/members" && method === "POST") {
          const body = (await readJsonBody(req)) as
            | { members?: { handle?: unknown; sessionId?: unknown }[] }
            | undefined;
          const members = body?.members;
          if (!Array.isArray(members) || members.length === 0) {
            sendJson(res, 400, { error: "Missing members" });
            return;
          }
          const entries: { handle: string; sessionId: string }[] = [];
          for (const member of members) {
            if (typeof member?.handle !== "string" || typeof member?.sessionId !== "string") {
              sendJson(res, 400, { error: "Each member needs a handle and a Pi session id" });
              return;
            }
            if (registry.isHandleTaken(session.projectKey, member.handle)) {
              sendJson(res, 409, {
                error: `Handle "${member.handle}" is already claimed in this project.`,
              });
              return;
            }
            entries.push({ handle: member.handle, sessionId: member.sessionId });
          }
          const bound = teams.bindMembers(session.teamId, entries);
          if (!bound.ok) {
            sendJson(res, 409, { error: bound.reason });
            return;
          }
          sendJson(res, 200, { ok: true, teamId: session.teamId });
          return;
        }

        if (subPath === "" && method === "DELETE") {
          registry.unregister(sessionId);
          sendJson(res, 200, { ok: true });
          return;
        }

        if (subPath === "/events" && method === "GET") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
          });
          registry.attachSse(sessionId, res);
          const agents = registry.listProjectAgents(session.projectKey, session.canonicalCwd, session.teamId);
          const onlineCount = agents.filter((a) => a.status === "online").length;
          res.write(
            `event: presence\ndata: ${JSON.stringify({ type: "presence", projectKey: session.projectKey, onlineCount, agents })}\n\n`,
          );
          req.on("close", () => {
            registry.detachSse(sessionId, res);
          });
          return;
        }

        if (subPath === "/pending-nudge" && method === "GET") {
          const modeParam = url.searchParams.get("mode");
          const mode = modeParam === "offline" ? "offline" : "notified";
          const items = await store.getPendingNudges(
            session.teamId,
            session.canonicalCwd,
            session.handle,
            mode,
          );
          const unreadTotal = await store.getUnreadTotal(
            session.teamId,
            session.canonicalCwd,
            session.handle,
          );
          const onlinePeers = registry.onlineCountInProject(session.projectKey, session.teamId);
          sendJson(res, 200, { items, unreadTotal, onlinePeers });
          return;
        }

        if (subPath === "/ack-notified" && method === "POST") {
          const body = (await readJsonBody(req)) as
            | { acks?: { thread: string; latestMessageId: number }[] }
            | undefined;
          await store.ackNotified(session.teamId, session.canonicalCwd, session.handle, body?.acks ?? []);
          sendJson(res, 200, { ok: true });
          return;
        }

        if (subPath === "/status" && method === "GET") {
          const agents = registry.listProjectAgents(session.projectKey, session.canonicalCwd, session.teamId);
          const threads = await store.listThreads(session.teamId, session.canonicalCwd, session.handle, {
            includeResolved: true,
          });
          const unreadTotal = await store.getUnreadTotal(
            session.teamId,
            session.canonicalCwd,
            session.handle,
          );
          sendJson(res, 200, {
            self: session.handle,
            canonicalCwd: session.canonicalCwd,
            teamId: session.teamId,
            agents,
            threads,
            unreadTotal,
          });
          return;
        }

        const threadMatch = /^\/threads\/([^/]+)$/.exec(subPath);
        if (threadMatch && method === "GET") {
          const slug = decodeURIComponent(threadMatch[1] ?? "").replace(/^#/, "");
          try {
            const inspected = await store.inspectThread(
              session.teamId,
              session.canonicalCwd,
              session.handle,
              slug,
            );
            sendJson(res, 200, inspected);
          } catch (error) {
            if (error instanceof MessengerStoreError && error.code === "NOT_FOUND") {
              sendJson(res, 404, { error: error.message });
              return;
            }
            throw error;
          }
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

  serverRef = server;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const port = addr.port;
  if (options.writeStateFile !== false) {
    ensureStateDir(options.homeDir);
    writeDaemonInfoAtomic(options.homeDir, {
      pid: process.pid,
      port,
      token,
      startedAt: Date.now(),
      version: DAEMON_VERSION,
    });
  }

  return {
    server,
    port,
    token,
    registry,
    store,
    teams,
    close: closeDaemon,
  };
}
