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

function textOf(res: unknown): string {
  return ((res as { content?: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
}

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

      // frontend and backend share one team via an explicit bind.
      const teamAB = daemon.teams.resolve("pi-mcp-front", "frontend");
      expect(
        daemon.teams.bindMembers(teamAB.teamId, [{ handle: "backend", sessionId: "pi-mcp-back" }]),
      ).toEqual({ ok: true });

      const regFront = (await (
        await fetch(`${base}/api/sessions`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            pid: process.pid,
            cwd: projectA,
            requestedHandle: "frontend",
            piSessionId: "pi-mcp-front",
          }),
        })
      ).json()) as { sessionId: string; handle: string; teamId: string };
      expect(regFront.teamId).toBe(teamAB.teamId);

      const regBack = (await (
        await fetch(`${base}/api/sessions`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            pid: process.pid,
            cwd: projectA,
            requestedHandle: "backend",
            piSessionId: "pi-mcp-back",
          }),
        })
      ).json()) as { sessionId: string; handle: string; teamId: string };
      expect(regBack.teamId).toBe(teamAB.teamId);

      // Foreign project is rejected with 409 and creates no session
      const foreignResp = await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          pid: process.pid,
          cwd: projectB,
          requestedHandle: "backend",
          piSessionId: "pi-mcp-foreign",
        }),
      });
      expect(foreignResp.status).toBe(409);
      expect(daemon.registry.size).toBe(2);

      // Missing handle is rejected with 400 and creates no session
      const noHandleResp = await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ pid: process.pid, cwd: projectA, piSessionId: "pi-mcp-nohandle" }),
      });
      expect(noHandleResp.status).toBe(400);
      expect(daemon.registry.size).toBe(2);

      // Duplicate handle is rejected with 409 and leaves the owner untouched
      const dupResp = await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          pid: process.pid,
          cwd: projectA,
          requestedHandle: "frontend",
          piSessionId: "pi-mcp-dup",
        }),
      });
      expect(dupResp.status).toBe(409);
      expect(daemon.registry.size).toBe(2);
      expect(daemon.registry.getSession(regFront.sessionId)?.handle).toBe("frontend");

      // Rename to a taken handle is refused
      const renameTaken = await fetch(`${base}/api/sessions/${regBack.sessionId}`, {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ handle: "frontend" }),
      });
      expect(renameTaken.status).toBe(409);
      expect(daemon.registry.getSession(regBack.sessionId)?.handle).toBe("backend");

      // Symlink alias to the same project is accepted
      const linkResp = await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          pid: process.pid,
          cwd: linkA,
          requestedHandle: "linkbot",
          piSessionId: "pi-mcp-link",
        }),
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

      // list_agents shows only the caller's team plus the offline roster: linkbot is invisible here
      const agentsRes = await frontClient.callTool({ name: "list_agents", arguments: {} });
      const agentsStructured = agentsRes.structuredContent as {
        agents: { handle: string; status: string; source: string }[];
      };
      expect(agentsStructured.agents.map((a) => `${a.handle}:${a.status}`).sort()).toEqual(
        ["backend:online", "frontend:online", "qa:offline"].sort(),
      );

      // Teammates see each other symmetrically
      const backAgents = (await backClient.callTool({ name: "list_agents", arguments: {} }))
        .structuredContent as { agents: { handle: string; status: string }[] };
      expect(backAgents.agents.map((a) => `${a.handle}:${a.status}`).sort()).toEqual(
        ["backend:online", "frontend:online", "qa:offline"].sort(),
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

      // A live session in another team is rejected exactly like an unknown handle
      const linkbotCreate = await frontClient.callTool({
        name: "create_thread",
        arguments: { topic: "other", participants: ["linkbot"], body: "hello" },
      });
      expect(linkbotCreate.isError).toBe(true);
      expect(textOf(linkbotCreate).split("linkbot").join("ghost")).toBe(textOf(badCreate));

      // qa joins live in its own team: no push arrives, but pull works
      const regQa = (await (
        await fetch(`${base}/api/sessions`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            pid: process.pid,
            cwd: projectA,
            requestedHandle: "qa",
            piSessionId: "pi-mcp-qa",
          }),
        })
      ).json()) as { sessionId: string; handle: string };
      expect(regQa.handle).toBe("qa");
      const qaSseController = new AbortController();
      const qaSseResp = await fetch(`${base}/api/sessions/${regQa.sessionId}/events`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
        signal: qaSseController.signal,
      });
      expect(qaSseResp.status).toBe(200);
      const qaReader = qaSseResp.body?.getReader();
      if (!qaReader) throw new Error("expected qa SSE reader");
      await frontClient.callTool({
        name: "send_message",
        arguments: { thread: "ui-offset-issue", body: "Message for the other team test" },
      });
      const qaSeen: string[] = [];
      const qaDeadline = Date.now() + 300;
      while (Date.now() < qaDeadline) {
        const remaining = Math.max(0, qaDeadline - Date.now());
        const outcome = await Promise.race([
          qaReader.read().then((r) => ({ kind: "chunk" as const, ...r })),
          new Promise<{ kind: "timeout" }>((r) => setTimeout(() => r({ kind: "timeout" }), remaining)),
        ]);
        if (outcome.kind === "timeout" || outcome.done) break;
        qaSeen.push(new TextDecoder().decode(outcome.value, { stream: true }));
      }
      expect(qaSeen.join("")).not.toContain("message_created");

      const qaClient = await connectMcpClient(daemon.port, daemon.token, regQa.sessionId);
      const qaThreads = (await qaClient.callTool({ name: "list_threads", arguments: {} }))
        .structuredContent as { threads: { slug: string }[] };
      expect(qaThreads.threads.map((t) => t.slug)).toContain("ui-offset-issue");
      const qaRead = await qaClient.callTool({
        name: "read_thread",
        arguments: { thread: "ui-offset-issue", limit: 1 },
      });
      expect(qaRead.isError).not.toBe(true);
      await qaClient.close();
      // Aborting qa's stream unregisters its session; keep it last.
      qaSseController.abort();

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

  test("team member binding lists members atomically or rejects without change", async () => {
    const home = makeDir("daemon-bind-");
    const project = makeDir("bind-proj-");
    const daemon = await startMessengerDaemon({
      homeDir: home,
      projectCwd: project,
      graceMs: 5_000,
      sweepIntervalMs: 0,
      isPidAlive: () => true,
    });
    try {
      const base = `http://127.0.0.1:${daemon.port}`;
      const headers = {
        Authorization: `Bearer ${daemon.token}`,
        "Content-Type": "application/json",
      };
      const register = async (handle: string, piSessionId: string) =>
        (await (
          await fetch(`${base}/api/sessions`, {
            method: "POST",
            headers,
            body: JSON.stringify({ pid: process.pid, cwd: project, requestedHandle: handle, piSessionId }),
          })
        ).json()) as { sessionId: string; handle: string; teamId: string };
      const lead = await register("lead", "pi-bind-lead");
      const bind = async (sessionId: string, members: unknown) =>
        await fetch(
          `http://127.0.0.1:${daemon.port}/api/sessions/${encodeURIComponent(sessionId)}/team/members`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ members }),
          },
        );

      // Missing members list is rejected.
      expect((await bind(lead.sessionId, undefined)).status).toBe(400);

      // A batch with a live handle is rejected and binds nothing.
      const live = await register("live", "pi-bind-live");
      expect(live.teamId).not.toBe(lead.teamId);
      const dupHandle = await bind(lead.sessionId, [
        { handle: "fresh", sessionId: "pi-bind-fresh" },
        { handle: "live", sessionId: "pi-bind-fresh2" },
      ]);
      expect(dupHandle.status).toBe(409);
      expect(daemon.teams.teamOf("pi-bind-fresh")).toBeUndefined();

      // An already-bound Pi session ID is rejected.
      const dupId = await bind(lead.sessionId, [{ handle: "other", sessionId: "pi-bind-lead" }]);
      expect(dupId.status).toBe(409);

      // A clean batch binds every member before the reply.
      const okResp = await bind(lead.sessionId, [
        { handle: "backend", sessionId: "pi-bind-back" },
        { handle: "qa", sessionId: "pi-bind-qa" },
      ]);
      expect(okResp.status).toBe(200);
      expect(daemon.teams.teamOf("pi-bind-back")).toBe(lead.teamId);
      expect(daemon.teams.teamOf("pi-bind-qa")).toBe(lead.teamId);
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
        body: JSON.stringify({
          pid: process.pid,
          cwd: projectA,
          requestedHandle: "alpha",
          piSessionId: "pi-2a",
        }),
      });
      expect(regA.status).toBe(200);
      const regABody = (await regA.json()) as { sessionId: string };

      const regB = await fetch(`http://127.0.0.1:${daemonB.port}/api/sessions`, {
        method: "POST",
        headers: headersB,
        body: JSON.stringify({
          pid: process.pid,
          cwd: projectB,
          requestedHandle: "beta",
          piSessionId: "pi-2b",
        }),
      });
      expect(regB.status).toBe(200);

      // Cross-project registration is rejected on both
      const crossA = await fetch(`http://127.0.0.1:${daemonA.port}/api/sessions`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({ pid: process.pid, cwd: projectB, piSessionId: "pi-2x" }),
      });
      expect(crossA.status).toBe(409);
      const crossB = await fetch(`http://127.0.0.1:${daemonB.port}/api/sessions`, {
        method: "POST",
        headers: headersB,
        body: JSON.stringify({ pid: process.pid, cwd: projectA, piSessionId: "pi-2y" }),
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

  test("team thread namespaces isolate slugs and qualified refs cross teams", async () => {
    const home = makeDir("daemon-ns-");
    const project = makeDir("ns-proj-");
    mkdirSync(join(project, ".agents", "qa"), { recursive: true });
    writeFileSync(join(project, ".agents", "qa", "AGENTS.md"), "# QA\n", "utf8");
    const daemon = await startMessengerDaemon({
      homeDir: home,
      projectCwd: project,
      graceMs: 5_000,
      sweepIntervalMs: 0,
      isPidAlive: () => true,
    });
    const headers = {
      Authorization: `Bearer ${daemon.token}`,
      "Content-Type": "application/json",
    };
    const register = async (handle: string, piSessionId: string) =>
      (await (
        await fetch(`http://127.0.0.1:${daemon.port}/api/sessions`, {
          method: "POST",
          headers,
          body: JSON.stringify({ pid: process.pid, cwd: project, requestedHandle: handle, piSessionId }),
        })
      ).json()) as { sessionId: string; handle: string; teamId: string };
    try {
      // frontend and backend share a team; outsider starts alone.
      const t = daemon.teams.resolve("pi-ns-front", "frontend");
      expect(daemon.teams.bindMembers(t.teamId, [{ handle: "backend", sessionId: "pi-ns-back" }])).toEqual({
        ok: true,
      });
      const front = await register("frontend", "pi-ns-front");
      const back = await register("backend", "pi-ns-back");
      expect(back.teamId).toBe(t.teamId);
      const other = await register("outsider", "pi-ns-out");
      expect(other.teamId).not.toBe(t.teamId);

      const frontClient = await connectMcpClient(daemon.port, daemon.token, front.sessionId);
      const otherClient = await connectMcpClient(daemon.port, daemon.token, other.sessionId);

      // Same slug in two teams: neither sees the other's thread.
      const c1 = await frontClient.callTool({
        name: "create_thread",
        arguments: { topic: "helloworld", participants: ["backend"], body: "team one" },
      });
      expect(c1.isError).not.toBe(true);
      const c2 = await otherClient.callTool({
        name: "create_thread",
        arguments: { topic: "helloworld", participants: ["outsider"], body: "team two" },
      });
      expect(c2.isError).not.toBe(true);
      const frontThreads = (await frontClient.callTool({ name: "list_threads", arguments: {} }))
        .structuredContent as { threads: { slug: string; home: string }[] };
      expect(frontThreads.threads.map((x) => x.slug)).toEqual(["helloworld"]);
      expect(frontThreads.threads.every((x) => x.home === t.teamId)).toBe(true);
      const otherThreads = (await otherClient.callTool({ name: "list_threads", arguments: {} }))
        .structuredContent as { threads: { slug: string; home: string }[] };
      expect(otherThreads.threads.map((x) => x.slug)).toEqual(["helloworld"]);
      expect(otherThreads.threads.every((x) => x.home !== t.teamId)).toBe(true);

      // Bare slug resolves the own-team thread.
      const ownRead = await frontClient.callTool({
        name: "read_thread",
        arguments: { thread: "helloworld" },
      });
      expect(ownRead.isError).not.toBe(true);
      expect(
        ((ownRead.structuredContent as { messages: { body: string }[] }).messages ?? []).map((m) => m.body),
      ).toEqual(["team one"]);

      // Non-participant gets nothing, even with the qualified form.
      const outsiderRead = await otherClient.callTool({
        name: "read_thread",
        arguments: { thread: `helloworld@${t.teamId.slice(0, 8)}` },
      });
      expect(outsiderRead.isError).toBe(true);
      expect(textOf(outsiderRead)).toContain("not a participant");

      await frontClient.close();
      await otherClient.close();
    } finally {
      await daemon.close();
    }
  });

  test("qualified refs reach foreign-team threads the caller participates in", async () => {
    const home = makeDir("daemon-qr-");
    const project = makeDir("qr-proj-");
    mkdirSync(join(project, ".agents", "qa"), { recursive: true });
    writeFileSync(join(project, ".agents", "qa", "AGENTS.md"), "# QA\n", "utf8");
    const daemon = await startMessengerDaemon({
      homeDir: home,
      projectCwd: project,
      graceMs: 5_000,
      sweepIntervalMs: 0,
      isPidAlive: () => true,
    });
    const headers = {
      Authorization: `Bearer ${daemon.token}`,
      "Content-Type": "application/json",
    };
    const register = async (handle: string, piSessionId: string) =>
      (await (
        await fetch(`http://127.0.0.1:${daemon.port}/api/sessions`, {
          method: "POST",
          headers,
          body: JSON.stringify({ pid: process.pid, cwd: project, requestedHandle: handle, piSessionId }),
        })
      ).json()) as { sessionId: string; handle: string; teamId: string };
    try {
      const t = daemon.teams.resolve("pi-qr-front", "frontend");
      expect(daemon.teams.bindMembers(t.teamId, [{ handle: "backend", sessionId: "pi-qr-back" }])).toEqual({
        ok: true,
      });
      const front = await register("frontend", "pi-qr-front");
      const back = await register("backend", "pi-qr-back");
      expect(back.teamId).toBe(t.teamId);
      const frontClient = await connectMcpClient(daemon.port, daemon.token, front.sessionId);
      const created = await frontClient.callTool({
        name: "create_thread",
        arguments: { topic: "shared", participants: ["backend", "qa"], body: "cross-team msg" },
      });
      expect(created.isError).not.toBe(true);

      // qa lives in another team but participates: bare slug resolves uniquely.
      const qa = await register("qa", "pi-qr-qa");
      expect(qa.teamId).not.toBe(t.teamId);
      const qaClient = await connectMcpClient(daemon.port, daemon.token, qa.sessionId);
      const qaList = (
        await qaClient.callTool({ name: "list_threads", arguments: { include_resolved: true } })
      ).structuredContent as { threads: { slug: string }[] };
      expect(qaList.threads.map((x) => x.slug)).toContain("shared");
      const bare = await qaClient.callTool({ name: "read_thread", arguments: { thread: "shared" } });
      expect(bare.isError).not.toBe(true);

      // The qualified form names the home team explicitly.
      const qualified = await qaClient.callTool({
        name: "read_thread",
        arguments: { thread: `shared@${t.teamId.slice(0, 8)}` },
      });
      expect(qualified.isError).not.toBe(true);
      expect(
        ((qualified.structuredContent as { messages: { body: string }[] }).messages ?? []).map((m) => m.body),
      ).toEqual(["cross-team msg"]);
      await qaClient.close();
      await frontClient.close();
    } finally {
      await daemon.close();
    }
  });
});
