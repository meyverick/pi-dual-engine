import { afterEach, describe, expect, test } from "bun:test";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startTeamHub, type TeamHubInstance } from "../src/hub.ts";
import type { MessageCreatedEvent } from "../src/mcp.ts";
import { TeamWorkerClient } from "../src/worker-client.ts";
import { ENV_HUB_TOKEN, ENV_HUB_URL, ENV_WORKER_AGENT, ENV_WORKER_SESSION_ID } from "../src/workers.ts";

const tempDirs: string[] = [];
const openHubs: TeamHubInstance[] = [];
const openWorkerClients: TeamWorkerClient[] = [];
const openMcpClients: Client[] = [];

function makeProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-team-hub-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openMcpClients.length > 0) {
    await openMcpClients
      .pop()
      ?.close()
      .catch(() => undefined);
  }
  while (openWorkerClients.length > 0) {
    openWorkerClients.pop()?.close();
  }
  while (openHubs.length > 0) {
    await openHubs.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

async function connectHttpMcpClient(baseUrl: string, token: string, sessionId: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Team-Session-Id": sessionId,
      },
    },
  });
  const client = new Client({ name: "hub-http-test", version: "0.1.0" });
  await client.connect(transport);
  openMcpClients.push(client);
  return client;
}

describe("startTeamHub and TeamWorkerClient", () => {
  test("rejects unauthenticated requests with 401 and invalid session IDs with 403/404", async () => {
    const projectDir = makeProject();
    const hub = await startTeamHub({ projectDir });
    openHubs.push(hub);

    const noAuthHealth = await fetch(`${hub.baseUrl}/health`);
    expect(noAuthHealth.status).toBe(401);

    const badTokenMcp = await fetch(`${hub.baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(badTokenMcp.status).toBe(401);

    const okHealth = await fetch(`${hub.baseUrl}/health`, {
      headers: { Authorization: `Bearer ${hub.token}` },
    });
    expect(okHealth.status).toBe(200);

    const badSessionMcp = await fetch(`${hub.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${hub.token}`,
        "X-Team-Session-Id": "unknown-session",
      },
    });
    expect(badSessionMcp.status).toBe(403);
  });

  test("completes worker SSE readiness handshake, streams message_created pushes, and isolates concurrent hubs", async () => {
    const projectDir = makeProject();
    mkdirSync(join(projectDir, ".agents", "backend"), { recursive: true });
    writeFileSync(
      join(projectDir, ".agents", "backend", "AGENTS.md"),
      "---\nname: backend\ndescription: Backend service specialist.\n---\n# Backend\n",
      "utf8",
    );

    const mainEvents1: MessageCreatedEvent[] = [];
    const workerEvents1: MessageCreatedEvent[] = [];
    let workerSessionId1 = "";

    const makeStubSpawn = (
      targetWorkerEvents: MessageCreatedEvent[],
      recordSession?: (id: string) => void,
    ) => {
      return (opts: { env: NodeJS.ProcessEnv }) => {
        const emitter = new EventEmitter();
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const sessionId = opts.env[ENV_WORKER_SESSION_ID] ?? "";
        recordSession?.(sessionId);

        let wc: TeamWorkerClient | undefined;
        void TeamWorkerClient.connect({
          hubUrl: opts.env[ENV_HUB_URL] ?? "",
          token: opts.env[ENV_HUB_TOKEN] ?? "",
          sessionId,
          handle: opts.env[ENV_WORKER_AGENT] ?? "",
          onMessageCreated: (ev) => targetWorkerEvents.push(ev),
        }).then((connected) => {
          wc = connected;
          openWorkerClients.push(connected);
        });

        stdin.resume();
        stdin.on("end", () => {
          wc?.close();
          queueMicrotask(() => emitter.emit("exit", 0, null));
        });

        return Object.assign(emitter, {
          stdin,
          stdout,
          stderr,
          pid: 51515,
          kill() {
            wc?.close();
            queueMicrotask(() => emitter.emit("exit", 0, "SIGTERM"));
            return true;
          },
        }) as unknown as ChildProcessWithoutNullStreams;
      };
    };

    const hub1 = await startTeamHub({
      projectDir,
      onMainMessage: (ev) => mainEvents1.push(ev),
      workerOptions: {
        spawnProcessFn: makeStubSpawn(workerEvents1, (id) => {
          workerSessionId1 = id;
        }),
      },
    });
    openHubs.push(hub1);

    const hub2 = await startTeamHub({
      projectDir,
      workerOptions: {
        spawnProcessFn: makeStubSpawn([]),
      },
    });
    openHubs.push(hub2);

    expect(hub1.port).not.toBe(hub2.port);

    const mainClient1 = await connectHttpMcpClient(hub1.baseUrl, hub1.token, hub1.mainSessionId);
    const mainClient2 = await connectHttpMcpClient(hub2.baseUrl, hub2.token, hub2.mainSessionId);

    // Both hubs can spawn @backend independently in the same project directory without colliding!
    const spawn1 = await mainClient1.callTool({ name: "spawn_agent", arguments: { slug: "backend" } });
    const spawn2 = await mainClient2.callTool({ name: "spawn_agent", arguments: { slug: "backend" } });
    expect(spawn1.isError).toBeUndefined();
    expect(spawn2.isError).toBeUndefined();

    // Main 1 sends a message -> Worker 1 receives real-time SSE push; Hub 2 sees nothing
    await mainClient1.callTool({
      name: "send_message",
      arguments: { to: ["backend"], topic: "plan", body: "Build endpoint" },
    });

    const deadline = Date.now() + 2_000;
    while (workerEvents1.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(workerEvents1).toHaveLength(1);
    expect(workerEvents1[0]?.conversation).toBe("plan");

    // Hub 2 conversations remain empty
    const hub2Inbox = await mainClient2.callTool({ name: "read_messages", arguments: {} });
    expect(hub2Inbox.structuredContent).toEqual({ conversations: [] });

    // Worker 1 replies over HTTP MCP -> Main 1 receives local callback + pending-nudge/ack works
    const workerMcp1 = await connectHttpMcpClient(hub1.baseUrl, hub1.token, workerSessionId1);
    const wc0 = openWorkerClients[0];
    if (!wc0) throw new Error("Expected connected worker client");
    const workerPending = await wc0.getPendingNudges();
    expect(workerPending.unreadTotal).toBe(1);
    await wc0.ackNotified(workerPending.items);
    const workerPendingAfterAck = await wc0.getPendingNudges();
    expect(workerPendingAfterAck.items).toEqual([]);

    await workerMcp1.callTool({
      name: "send_message",
      arguments: { to: ["main"], topic: "plan", body: "Endpoint ready" },
    });
    expect(mainEvents1).toHaveLength(1);
    expect(mainEvents1[0]?.sender).toBe("backend");

    // Closing hub tears down open SSE sockets promptly without hanging
    const closeStart = Date.now();
    await hub1.close();
    expect(Date.now() - closeStart).toBeLessThan(1_500);
  });

  test("records worker lifecycle, RPC tool calls, and messages per hub session in isolation", async () => {
    const projectDir = makeProject();
    mkdirSync(join(projectDir, ".agents", "backend"), { recursive: true });
    writeFileSync(
      join(projectDir, ".agents", "backend", "AGENTS.md"),
      "---\nname: backend\ndescription: Backend service specialist.\n---\n# Backend\n",
      "utf8",
    );

    const children1: { stdout: PassThrough }[] = [];
    const makeStub = (captureStdout?: { stdout: PassThrough }[]) => {
      return (opts: { env: NodeJS.ProcessEnv }) => {
        const emitter = new EventEmitter();
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        let wc: TeamWorkerClient | undefined;
        void TeamWorkerClient.connect({
          hubUrl: opts.env[ENV_HUB_URL] ?? "",
          token: opts.env[ENV_HUB_TOKEN] ?? "",
          sessionId: opts.env[ENV_WORKER_SESSION_ID] ?? "",
          handle: opts.env[ENV_WORKER_AGENT] ?? "",
          onMessageCreated: () => {},
        }).then((connected) => {
          wc = connected;
          openWorkerClients.push(connected);
        });
        stdin.resume();
        stdin.on("end", () => {
          wc?.close();
          queueMicrotask(() => emitter.emit("exit", 0, null));
        });
        captureStdout?.push({ stdout });
        return Object.assign(emitter, {
          stdin,
          stdout,
          stderr,
          pid: 51516,
          kill() {
            wc?.close();
            queueMicrotask(() => emitter.emit("exit", 0, "SIGTERM"));
            return true;
          },
        }) as unknown as ChildProcessWithoutNullStreams;
      };
    };

    const hub1 = await startTeamHub({
      projectDir,
      workerOptions: { spawnProcessFn: makeStub(children1) },
    });
    openHubs.push(hub1);

    const hub2 = await startTeamHub({
      projectDir,
      workerOptions: { spawnProcessFn: makeStub() },
    });
    openHubs.push(hub2);

    const main1 = await connectHttpMcpClient(hub1.baseUrl, hub1.token, hub1.mainSessionId);
    const main2 = await connectHttpMcpClient(hub2.baseUrl, hub2.token, hub2.mainSessionId);

    await main1.callTool({ name: "spawn_agent", arguments: { slug: "backend" } });
    await main2.callTool({ name: "spawn_agent", arguments: { slug: "backend" } });

    children1[0]?.stdout.write(
      `${JSON.stringify({
        type: "tool_execution_start",
        toolCallId: "rpc-1",
        toolName: "read",
        args: { path: "src/index.ts" },
      })}\n`,
    );
    children1[0]?.stdout.write(
      `${JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "rpc-1",
        toolName: "read",
        isError: false,
        durationMs: 9,
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 20));

    await main1.callTool({
      name: "send_message",
      arguments: { to: ["backend"], topic: "sync", body: "Ping" },
    });
    await main1.callTool({ name: "despawn_agent", arguments: { handle: "backend" } });

    const log1 = hub1.actionLog.query();
    expect(log1.entries.map((e) => [e.agent, e.kind, e.action])).toEqual([
      ["backend", "lifecycle", "online"],
      ["backend", "tool", "read"],
      ["main", "message", "send_message"],
      ["backend", "lifecycle", "despawned"],
    ]);
    expect(log1.entries[1]?.summary).toBe("read src/index.ts");
    expect(log1.entries[2]?.summary).toBe("send_message -> @backend (#sync, #1)");

    const log2 = hub2.actionLog.query();
    expect(log2.entries.map((e) => [e.agent, e.kind, e.action])).toEqual([
      ["backend", "lifecycle", "online"],
    ]);
  });
});
