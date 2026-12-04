import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  test("enforces bearer auth, isolates projects, streams SSE, and serves all 7 MCP tools", async () => {
    const home = makeDir("daemon-home-");
    const projectA = makeDir("proj-a-");
    const projectB = makeDir("proj-b-");
    mkdirSync(join(projectA, ".agents", "qa"), { recursive: true });
    writeFileSync(join(projectA, ".agents", "qa", "AGENTS.md"), "# QA\n", "utf8");

    const daemon = await startMessengerDaemon({
      homeDir: home,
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

      const regOtherProj = (await (
        await fetch(`${base}/api/sessions`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ pid: process.pid, cwd: projectB, requestedHandle: "backend" }),
        })
      ).json()) as { sessionId: string; handle: string };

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
      const otherClient = await connectMcpClient(daemon.port, daemon.token, regOtherProj.sessionId);

      // list_agents includes frontend, backend, and offline qa, but NOT projectB
      const agentsRes = await frontClient.callTool({ name: "list_agents", arguments: {} });
      const agentsStructured = agentsRes.structuredContent as {
        agents: { handle: string; status: string; source: string }[];
      };
      expect(agentsStructured.agents.map((a) => `${a.handle}:${a.status}`)).toEqual([
        "backend:online",
        "frontend:online",
        "qa:offline",
      ]);

      // Other project only sees itself
      const otherAgents = (await otherClient.callTool({ name: "list_agents", arguments: {} }))
        .structuredContent as { agents: { handle: string }[] };
      expect(otherAgents.agents.map((a) => a.handle)).toEqual(["backend"]);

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
      await otherClient.close();
    } finally {
      await daemon.close();
    }
  });
});
