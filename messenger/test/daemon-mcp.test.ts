import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startMessengerDaemon } from "../src/daemon/server.ts";

const cleanupDirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

async function connectMcpClient(port: number, token: string, sessionId: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Messenger-Session-Id": sessionId,
      },
    },
  });
  const client = new Client({ name: "test-client", version: "0.1.0" });
  await client.connect(transport);
  return client;
}

describe("Messenger daemon HTTP, SSE, and MCP", () => {
  test("enforces bearer auth, rejects foreign projects, accepts symlink aliases, and serves all 7 MCP tools", async () => {
    const home = makeDir("daemon-home-");
    const projectA = makeDir("proj-a-");
    const projectB = makeDir("proj-b-");
    mkdirSync(join(projectA, ".agents", "qa"), { recursive: true });
    writeFileSync(join(projectA, ".agents", "qa", "AGENTS.md"), "# QA\n", "utf8");
    const linkA = join(tmpdir(), `proj-a-link-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    symlinkSync(projectA, linkA);
    cleanupDirs.push(linkA);

    const daemon = await startMessengerDaemon({
      homeDir: home,
      projectCwd: projectA,
      graceMs: 5_000,
      sweepIntervalMs: 0,
      isPidAlive: () => true,
    });

    try {
      const base = `http://127.0.0.1:${daemon.port}`;

      // Unauthorized request rejected with 401
      const unauth = await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pid: process.pid, cwd: projectA }),
      });
      expect(unauth.status).toBe(401);

      const authHeaders = {
        Authorization: `Bearer ${daemon.token}`,
        "Content-Type": "application/json",
      };

      const regFront = (await (
        await fetch(`${base}/api/sessions`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ pid: process.pid, cwd: projectA, requestedHandle: "frontend" }),
        })
      ).json()) as { sessionId: string; handle: string };

      const regBack = (await (
        await fetch(`${base}/api/sessions`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ pid: process.pid, cwd: projectA, requestedHandle: "backend" }),
        })
      ).json()) as { sessionId: string; handle: string };

      // Foreign project is rejected with 409 and creates no session
      const foreignResp = await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ pid: process.pid, cwd: projectB, requestedHandle: "backend" }),
      });
      expect(foreignResp.status).toBe(409);
      expect(daemon.registry.size).toBe(2);

      // Symlink alias to the same project is accepted
      const linkResp = await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ pid: process.pid, cwd: linkA, requestedHandle: "linkbot" }),
      });
      expect(linkResp.status).toBe(200);
      const linkReg = (await linkResp.json()) as { sessionId: string; handle: string };
      expect(linkReg.handle).toBe("linkbot");

      // Attach SSE listener on backend
      const sseController = new AbortController();
      const sseResp = await fetch(`${base}/api/sessions/${regBack.sessionId}/events`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
        signal: sseController.signal,
      });
      expect(sseResp.status).toBe(200);
      const reader = sseResp.body?.getReader();
      expect(reader).toBeDefined();

      const frontClient = await connectMcpClient(daemon.port, daemon.token, regFront.sessionId);
      const backClient = await connectMcpClient(daemon.port, daemon.token, regBack.sessionId);

      // list_agents includes frontend, backend, linkbot, and offline qa
      const agentsRes = await frontClient.callTool({ name: "list_agents", arguments: {} });
      const agentsStructured = agentsRes.structuredContent as {
        agents: { handle: string; status: string; source: string }[];
      };
      expect(agentsStructured.agents.map((a) => `${a.handle}:${a.status}`).sort()).toEqual(
        ["backend:online", "frontend:online", "linkbot:online", "qa:offline"].sort(),
      );

      // Unknown recipient fails cleanly
      const badCreate = await frontClient.callTool({
        name: "create_thread",
        arguments: { topic: "nope", participants: ["ghost"], body: "hello" },
      });
      expect(badCreate.isError).toBe(true);

      // Create thread with backend + offline qa
      const created = await frontClient.callTool({
        name: "create_thread",
        arguments: {
          topic: "UI Offset Issue",
          participants: ["backend", "qa"],
          body: "12px shift on mobile",
        },
      });
      expect(created.isError).not.toBe(true);

      // Verify SSE pushed message_created to backend
      let sseBuffer = "";
      const decoder = new TextDecoder();
      while (!sseBuffer.includes("message_created") && reader) {
        const { value, done } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });
      }
      expect(sseBuffer).toContain("event: message_created");
      expect(sseBuffer).toContain("ui-offset-issue");

      // Send 2 more messages and test pagination + read_cursor vs read-only inspect
      await frontClient.callTool({
        name: "send_message",
        arguments: { thread: "ui-offset-issue", body: "Message 2" },
      });
      await frontClient.callTool({
        name: "send_message",
        arguments: { thread: "ui-offset-issue", body: "Message 3" },
      });

      // Read-only inspect does not advance backend's unread count
      const inspectResp = await fetch(`${base}/api/sessions/${regBack.sessionId}/threads/ui-offset-issue`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      expect(inspectResp.status).toBe(200);

      const listBefore = (await backClient.callTool({ name: "list_threads", arguments: {} }))
        .structuredContent as { threads: { slug: string; unreadCount: number }[] };
      expect(listBefore.threads[0]?.unreadCount).toBe(3);

      // Paginated read_thread (limit: 2)
      const readPage1 = (
        await backClient.callTool({
          name: "read_thread",
          arguments: { thread: "ui-offset-issue", limit: 2 },
        })
      ).structuredContent as {
        messages: { id: number; sender: string }[];
        has_more: boolean;
        next_after_id: number | null;
      };
      expect(readPage1.messages.map((m) => m.id)).toEqual([1, 2]);
      expect(readPage1.has_more).toBe(true);
      expect(readPage1.next_after_id).toBe(2);

      // add_participants and resolve_thread
      const added = await backClient.callTool({
        name: "add_participants",
        arguments: { thread: "ui-offset-issue", participants: ["qa"] },
      });
      expect(added.isError).not.toBe(true);

      const resolved = await backClient.callTool({
        name: "resolve_thread",
        arguments: { thread: "ui-offset-issue" },
      });
      expect(resolved.isError).not.toBe(true);

      sseController.abort();
      await frontClient.close();
      await backClient.close();
    } finally {
      await daemon.close();
    }
  });

  test("two projects run independent daemons with independent ports, tokens, and lifetimes", async () => {
    const homeA = makeDir("daemon-a-");
    const homeB = makeDir("daemon-b-");
    const projectA = makeDir("two-a-");
    const projectB = makeDir("two-b-");

    const daemonA = await startMessengerDaemon({
      homeDir: homeA,
      projectCwd: projectA,
      graceMs: 200,
      sweepIntervalMs: 0,
      isPidAlive: () => true,
      writeStateFile: false,
    });
    const daemonB = await startMessengerDaemon({
      homeDir: homeB,
      projectCwd: projectB,
      graceMs: 60_000,
      sweepIntervalMs: 0,
      isPidAlive: () => true,
      writeStateFile: false,
    });

    try {
      expect(daemonA.port).not.toBe(daemonB.port);
      expect(daemonA.token).not.toBe(daemonB.token);

      const headersA = {
        Authorization: `Bearer ${daemonA.token}`,
        "Content-Type": "application/json",
      };
      const headersB = {
        Authorization: `Bearer ${daemonB.token}`,
        "Content-Type": "application/json",
      };

      // Each daemon serves its own project
      const regA = await fetch(`http://127.0.0.1:${daemonA.port}/api/sessions`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({ pid: process.pid, cwd: projectA, requestedHandle: "alpha" }),
      });
      expect(regA.status).toBe(200);
      const regABody = (await regA.json()) as { sessionId: string };

      const regB = await fetch(`http://127.0.0.1:${daemonB.port}/api/sessions`, {
        method: "POST",
        headers: headersB,
        body: JSON.stringify({ pid: process.pid, cwd: projectB, requestedHandle: "beta" }),
      });
      expect(regB.status).toBe(200);

      // Cross-project registration is rejected on both
      const crossA = await fetch(`http://127.0.0.1:${daemonA.port}/api/sessions`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({ pid: process.pid, cwd: projectB }),
      });
      expect(crossA.status).toBe(409);
      const crossB = await fetch(`http://127.0.0.1:${daemonB.port}/api/sessions`, {
        method: "POST",
        headers: headersB,
        body: JSON.stringify({ pid: process.pid, cwd: projectA }),
      });
      expect(crossB.status).toBe(409);

      // Unregistering A's last session lets A's grace period (200ms) expire and shut it
      // down on its own, while B keeps serving its project.
      const unregisterA = await fetch(
        `http://127.0.0.1:${daemonA.port}/api/sessions/${encodeURIComponent(regABody.sessionId)}`,
        { method: "DELETE", headers: { Authorization: `Bearer ${daemonA.token}` } },
      );
      expect(unregisterA.status).toBe(200);
      await new Promise((r) => setTimeout(r, 800));
      await expect(
        fetch(`http://127.0.0.1:${daemonA.port}/health`, {
          headers: { Authorization: `Bearer ${daemonA.token}` },
        }),
      ).rejects.toThrow();
      const stillB = await fetch(`http://127.0.0.1:${daemonB.port}/health`, {
        headers: { Authorization: `Bearer ${daemonB.token}` },
      });
      expect(stillB.status).toBe(200);
      const health = (await stillB.json()) as { activeSessions?: number };
      expect(health.activeSessions).toBe(1);
    } finally {
      await daemonA.close().catch(() => undefined);
      await daemonB.close();
    }
  });
});
