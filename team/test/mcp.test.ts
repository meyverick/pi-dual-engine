import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ActionLogStore } from "../src/action-log.ts";
import { ConversationStore } from "../src/conversations.ts";
import {
  createTeamMcpServer,
  type LiveAgentSnapshot,
  type MessageCreatedEvent,
  type TeamSessionRole,
} from "../src/mcp.ts";

const tempDirs: string[] = [];
const openClosers: (() => Promise<void>)[] = [];

function makeProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-team-mcp-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openClosers.length > 0) {
    const close = openClosers.pop();
    if (close) await close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createHarness(projectDir: string) {
  const conversations = new ConversationStore();
  const actionLog = new ActionLogStore();
  const live = new Map<string, LiveAgentSnapshot>([
    ["main", { handle: "main", role: "main", activity: "idle" }],
  ]);
  const events: MessageCreatedEvent[] = [];

  const connectClient = async (handle: string, role: TeamSessionRole) => {
    const server = createTeamMcpServer(role, {
      projectDir,
      conversations,
      actionLog,
      resolveCaller: () => (live.has(handle) ? { handle, role } : undefined),
      listLiveAgents: () => live,
      spawnWorker: async (persona) => {
        const sessionFile = join(projectDir, `${persona.slug}.jsonl`);
        live.set(persona.slug, {
          handle: persona.slug,
          role: "worker",
          activity: "idle",
          sessionFile,
        });
        return {
          handle: persona.slug,
          status: "online",
          sessionFile,
          model: persona.metadata.model,
          thinking: persona.metadata.thinking,
        };
      },
      despawnWorker: async (target) => {
        live.delete(target);
      },
      onMessageCreated: (event) => {
        events.push(event);
      },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: `test-${handle}`, version: "0.1.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    openClosers.push(async () => {
      await client.close();
      await server.close();
    });
    return client;
  };

  return { conversations, actionLog, live, events, connectClient };
}

describe("unified team MCP server", () => {
  test("exposes 7 tools to main and 5 non-lifecycle tools to workers, enforcing role permissions", async () => {
    const projectDir = makeProject();
    const agentsDir = join(projectDir, ".agents");
    mkdirSync(join(agentsDir, "backend", "skills", "db-migrate"), { recursive: true });
    mkdirSync(join(agentsDir, "frontend"), { recursive: true });
    mkdirSync(join(agentsDir, "broken"), { recursive: true });

    const secretBody = "PRIVATE_BACKEND_PROMPT_BODY_DO_NOT_LEAK";
    writeFileSync(
      join(agentsDir, "backend", "AGENTS.md"),
      [
        "---",
        "name: backend-api",
        "description: Owns REST APIs and database migrations.",
        "metadata:",
        "  model: anthropic/claude-sonnet-4-5",
        "  thinking: xhigh",
        "---",
        "",
        secretBody,
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(agentsDir, "backend", "skills", "db-migrate", "SKILL.md"),
      "---\nname: db-migrate\ndescription: Run schema migrations safely.\n---\n# Migration\n",
      "utf8",
    );
    writeFileSync(
      join(agentsDir, "frontend", "AGENTS.md"),
      "---\nname: frontend-ui\ndescription: Owns React UI and styling.\n---\n# Frontend\n",
      "utf8",
    );
    writeFileSync(join(agentsDir, "broken", "AGENTS.md"), "---\nname: broken\n---\n# Missing desc\n", "utf8");

    const harness = createHarness(projectDir);
    const mainClient = await harness.connectClient("main", "main");

    const mainTools = await mainClient.listTools();
    expect(mainTools.tools.map((t) => t.name).sort()).toEqual([
      "despawn_agent",
      "get_action_log",
      "get_agent_profile",
      "list_agents",
      "read_messages",
      "send_message",
      "spawn_agent",
    ]);

    // Initial list_agents shows main online and catalog agents not_spawned + diagnostics
    const initialList = await mainClient.callTool({ name: "list_agents", arguments: {} });
    expect(initialList.isError).toBeUndefined();
    expect(initialList.structuredContent).toEqual({
      self: "main",
      agents: [
        {
          slug: "main",
          name: "main",
          role: "Main foreground Pi coordinator session.",
          skills: [],
          metadata: {},
          status: "online",
          activity: "idle",
          is_self: true,
        },
        {
          slug: "backend",
          name: "backend-api",
          role: "Owns REST APIs and database migrations.",
          skills: ["db-migrate"],
          metadata: { model: "anthropic/claude-sonnet-4-5", thinking: "xhigh" },
          status: "not_spawned",
          is_self: false,
        },
        {
          slug: "frontend",
          name: "frontend-ui",
          role: "Owns React UI and styling.",
          skills: [],
          metadata: {},
          status: "not_spawned",
          is_self: false,
        },
      ],
      diagnostics: [
        {
          slug: "broken",
          errors: ["frontmatter 'description' is required"],
        },
      ],
    });

    // Messaging an unspawned specialist fails fast directing caller to spawn_agent
    const preSpawnMsg = await mainClient.callTool({
      name: "send_message",
      arguments: { to: ["backend"], body: "Apply plan" },
    });
    expect(preSpawnMsg.isError).toBe(true);
    expect((preSpawnMsg.content as { text?: string }[])[0]?.text).toContain(
      'Call spawn_agent("backend") first',
    );

    // Spawn backend
    const spawned = await mainClient.callTool({
      name: "spawn_agent",
      arguments: { slug: "backend" },
    });
    expect(spawned.isError).toBeUndefined();
    expect(spawned.structuredContent).toMatchObject({
      handle: "backend",
      status: "online",
      model: "anthropic/claude-sonnet-4-5",
      thinking: "xhigh",
    });

    // Duplicate spawn is rejected
    const dupSpawn = await mainClient.callTool({
      name: "spawn_agent",
      arguments: { slug: "backend" },
    });
    expect(dupSpawn.isError).toBe(true);
    expect(JSON.stringify(dupSpawn.content)).toContain("already running");

    // Connect worker client and confirm spawn_agent / despawn_agent are hidden and rejected
    const backendClient = await harness.connectClient("backend", "worker");
    const workerTools = await backendClient.listTools();
    expect(workerTools.tools.map((t) => t.name).sort()).toEqual([
      "get_action_log",
      "get_agent_profile",
      "list_agents",
      "read_messages",
      "send_message",
    ]);

    const illegalSpawn = await backendClient
      .callTool({ name: "spawn_agent", arguments: { slug: "frontend" } })
      .catch((err: unknown) => ({ isError: true, error: String(err) }));
    expect(illegalSpawn.isError).toBe(true);

    // Profile omits private AGENTS.md body and marks is_self accurately
    const profile = await backendClient.callTool({
      name: "get_agent_profile",
      arguments: { slug: "backend" },
    });
    expect(profile.isError).toBeUndefined();
    expect(profile.structuredContent).toEqual({
      slug: "backend",
      name: "backend-api",
      role: "Owns REST APIs and database migrations.",
      metadata: { model: "anthropic/claude-sonnet-4-5", thinking: "xhigh" },
      status: "online",
      activity: "idle",
      is_self: true,
      skills: [{ name: "db-migrate", description: "Run schema migrations safely." }],
    });
    expect(JSON.stringify(profile)).not.toContain(secretBody);

    // Two-way async conversation between main and backend
    const sent = await mainClient.callTool({
      name: "send_message",
      arguments: { to: ["backend"], topic: "apply-plan", body: "Please run migration." },
    });
    expect(sent.isError).toBeUndefined();
    expect(harness.events).toHaveLength(1);
    expect(harness.events[0]).toEqual({
      conversation: "apply-plan",
      sender: "main",
      messageId: 1,
      participants: ["main", "backend"],
    });

    const inbox = await backendClient.callTool({ name: "read_messages", arguments: {} });
    expect(inbox.structuredContent).toMatchObject({
      conversations: [
        {
          conversation: "apply-plan",
          participants: ["main", "backend"],
          message_count: 1,
          unread_count: 1,
        },
      ],
    });

    const read = await backendClient.callTool({
      name: "read_messages",
      arguments: { conversation: "apply-plan" },
    });
    expect(read.isError).toBeUndefined();
    expect(JSON.stringify(read.content)).toContain("Please run migration.");

    const reply = await backendClient.callTool({
      name: "send_message",
      arguments: { to: ["main"], topic: "apply-plan", body: "Migration applied cleanly." },
    });
    expect(reply.isError).toBeUndefined();
    // Sender identity comes strictly from backendClient session
    expect(harness.events[1]?.sender).toBe("backend");

    // Spawning an agent with invalid frontmatter fails cleanly without launching a worker
    const brokenSpawn = await mainClient.callTool({
      name: "spawn_agent",
      arguments: { slug: "broken" },
    });
    expect(brokenSpawn.isError).toBe(true);
    expect(JSON.stringify(brokenSpawn.content)).toContain("'description' is required");
    expect(harness.live.has("broken")).toBe(false);

    // Despawn backend
    const despawned = await mainClient.callTool({
      name: "despawn_agent",
      arguments: { handle: "backend" },
    });
    expect(despawned.isError).toBeUndefined();
    expect(despawned.structuredContent).toEqual({ handle: "backend", status: "not_spawned" });
  });

  test("handles missing .agents/ directory and validates invalid slugs/handles cleanly", async () => {
    const projectDir = makeProject();
    const harness = createHarness(projectDir);
    const mainClient = await harness.connectClient("main", "main");

    const listed = await mainClient.callTool({ name: "list_agents", arguments: {} });
    expect(listed.structuredContent).toEqual({
      self: "main",
      agents: [
        {
          slug: "main",
          name: "main",
          role: "Main foreground Pi coordinator session.",
          skills: [],
          metadata: {},
          status: "online",
          activity: "idle",
          is_self: true,
        },
      ],
      diagnostics: [],
    });

    for (const badSlug of ["ghost", "../outside", "main"]) {
      const res = await mainClient.callTool({ name: "spawn_agent", arguments: { slug: badSlug } });
      expect(res.isError).toBe(true);
    }

    for (const badDespawn of ["main", "ghost"]) {
      const res = await mainClient.callTool({ name: "despawn_agent", arguments: { handle: badDespawn } });
      expect(res.isError).toBe(true);
    }

    const unknownMsg = await mainClient.callTool({
      name: "send_message",
      arguments: { to: ["ghost"], body: "Hello?" },
    });
    expect(unknownMsg.isError).toBe(true);
    expect(JSON.stringify(unknownMsg.content)).toContain("Unknown recipient");
  });
});

describe("foreground lead persona alias and guards", () => {
  test("spawn lead is rejected, roster annotates foreground, active row is self, and main resolves to lead", async () => {
    const projectDir = makeProject();
    const { anonymousForeground } = await import("../src/roster.ts");
    const foreground = {
      ...anonymousForeground(),
      handle: "lead",
      role: "Test lead role",
    };
    const harness = createHarness(projectDir);
    // Seed live map with lead foreground online
    harness.live.clear();
    harness.live.set("lead", { handle: "lead", role: "main", activity: "idle" });
    harness.live.set("backend", { handle: "backend", role: "worker", activity: "idle" });
    const { createTeamMcpServer: createServer } = await import("../src/mcp.ts");
    const { Client: McpClient } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport: Pair } = await import("@modelcontextprotocol/sdk/inMemory.js");
    let currentCaller: { handle: string; role: "main" | "worker" } = { handle: "lead", role: "main" };
    const server = createServer("main", {
      projectDir,
      foreground,
      conversations: harness.conversations,
      resolveCaller: () => currentCaller,
      listLiveAgents: () => harness.live,
      spawnWorker: async (persona) => {
        harness.live.set(persona.slug, { handle: persona.slug, role: "worker", activity: "idle" });
        return { handle: persona.slug, status: "online" as const };
      },
      despawnWorker: async (target) => {
        harness.live.delete(target);
      },
      onMessageCreated: (event) => {
        harness.events.push(event);
      },
    });
    const [ct, st] = Pair.createLinkedPair();
    const client = new McpClient({ name: "lead-test", version: "0.1.0" });
    await server.connect(st);
    await client.connect(ct);
    try {
      const spawnLead = await client.callTool({ name: "spawn_agent", arguments: { slug: "lead" } });
      expect(spawnLead.isError).toBe(true);
      expect(JSON.stringify(spawnLead.content)).toContain("pi --lead");

      const listed = await client.callTool({ name: "list_agents", arguments: {} });
      const structured = listed.structuredContent as {
        agents: { slug: string; is_self: boolean; launch?: string }[];
      };
      expect(structured.agents[0]?.slug).toBe("lead");
      expect(structured.agents[0]?.is_self).toBe(true);
      expect(structured.agents[0]?.launch).toBe("foreground");

      const profile = await client.callTool({ name: "get_agent_profile", arguments: { slug: "main" } });
      expect(profile.isError).toBeUndefined();
      expect(JSON.stringify(profile.structuredContent)).toContain("lead");

      for (const bad of ["main", "lead", "@main", "@lead"]) {
        const res = await client.callTool({ name: "despawn_agent", arguments: { handle: bad } });
        expect(res.isError).toBe(true);
      }

      currentCaller = { handle: "backend", role: "worker" };
      const sendToMain = await client.callTool({
        name: "send_message",
        arguments: { to: ["main"], body: "hello lead" },
      });
      expect(sendToMain.isError).toBeUndefined();
      expect(harness.events[0]?.participants).toEqual(["backend", "lead"]);
      const sendToLead = await client.callTool({
        name: "send_message",
        arguments: { to: ["lead"], body: "direct" },
      });
      expect(sendToLead.isError).toBeUndefined();
      expect(harness.events[1]?.participants).toEqual(["backend", "lead"]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("plain-session @lead reaches the foreground session and the lead persona row is not listed", async () => {
    const projectDir = makeProject();
    const agentsDir = join(projectDir, ".agents");
    mkdirSync(join(agentsDir, "lead"), { recursive: true });
    mkdirSync(join(agentsDir, "backend"), { recursive: true });
    writeFileSync(
      join(agentsDir, "lead", "AGENTS.md"),
      "---\nname: lead\ndescription: Project coordinator.\n---\n# Lead\n",
      "utf8",
    );
    writeFileSync(
      join(agentsDir, "backend", "AGENTS.md"),
      "---\nname: backend\ndescription: Owns the API.\n---\n# Backend\n",
      "utf8",
    );
    const harness = createHarness(projectDir);
    harness.live.set("backend", { handle: "backend", role: "worker", activity: "idle" });
    const workerClient = await harness.connectClient("backend", "worker");

    for (const alias of ["lead", "@lead", "main", "@main"]) {
      const sent = await workerClient.callTool({
        name: "send_message",
        arguments: { to: [alias], body: `hello via ${alias}` },
      });
      expect(sent.isError).toBeUndefined();
    }
    expect(harness.events.length).toBe(4);
    for (const event of harness.events) expect(event.participants).toEqual(["backend", "main"]);

    const mainClient = await harness.connectClient("main", "main");
    const listed = await mainClient.callTool({ name: "list_agents", arguments: {} });
    const structured = listed.structuredContent as { agents: { slug: string; launch?: string }[] };
    expect(structured.agents.map((agent) => agent.slug)).toEqual(["main", "backend"]);
    expect(JSON.stringify(listed.content)).toContain("also reachable as @lead");

    const profile = await mainClient.callTool({ name: "get_agent_profile", arguments: { slug: "lead" } });
    expect(profile.isError).toBeUndefined();
    expect((profile.structuredContent as { slug: string }).slug).toBe("main");

    const spawnLead = await mainClient.callTool({ name: "spawn_agent", arguments: { slug: "lead" } });
    expect(spawnLead.isError).toBe(true);
    expect(JSON.stringify(spawnLead.content)).toContain("pi --lead");
  });

  test("lead-session roster says the foreground is also reachable as @main", async () => {
    const projectDir = makeProject();
    const { anonymousForeground } = await import("../src/roster.ts");
    const harness = createHarness(projectDir);
    harness.live.clear();
    harness.live.set("lead", { handle: "lead", role: "main", activity: "idle" });
    const server = createTeamMcpServer("main", {
      projectDir,
      foreground: { ...anonymousForeground(), handle: "lead", role: "Test lead role" },
      conversations: harness.conversations,
      resolveCaller: () => ({ handle: "lead", role: "main" }),
      listLiveAgents: () => harness.live,
      spawnWorker: async (persona) => ({ handle: persona.slug, status: "online" as const }),
      despawnWorker: async () => {},
      onMessageCreated: () => {},
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "lead-alias", version: "0.1.0" });
    await server.connect(st);
    await client.connect(ct);
    openClosers.push(async () => {
      await client.close();
      await server.close();
    });
    const listed = await client.callTool({ name: "list_agents", arguments: {} });
    expect(JSON.stringify(listed.content)).toContain("also reachable as @main");
    for (const alias of ["lead", "main"]) {
      const profile = await client.callTool({ name: "get_agent_profile", arguments: { slug: alias } });
      expect((profile.structuredContent as { slug: string }).slug).toBe("lead");
    }
  });
});

describe("coordinator alias resolution", () => {
  const handles = ["main", "lead"];
  const inputs = ["main", "@main", "lead", "@lead", " lead ", "backend", "@backend", "ghost"];

  test("every coordinator alias resolves to the foreground handle and other handles are untouched", async () => {
    const { resolveHandle } = await import("../src/roster.ts");
    for (const foreground of handles) {
      for (const alias of ["main", "@main", "lead", "@lead", " lead "]) {
        expect(resolveHandle(foreground, alias)).toBe(foreground);
      }
      expect(resolveHandle(foreground, "@backend")).toBe("backend");
      expect(resolveHandle(foreground, "ghost")).toBe("ghost");
    }
  });

  test("resolution is idempotent: f(f(x)) equals f(x)", async () => {
    const { resolveHandle } = await import("../src/roster.ts");
    for (const foreground of handles) {
      for (const input of inputs) {
        const once = resolveHandle(foreground, input);
        expect(resolveHandle(foreground, once)).toBe(once);
      }
    }
  });

  test("foregroundAliases lists exactly the other coordinator handle", async () => {
    const { foregroundAliases } = await import("../src/roster.ts");
    expect(foregroundAliases("main")).toEqual(["lead"]);
    expect(foregroundAliases("lead")).toEqual(["main"]);
  });

  test("get_action_log supports main/worker access, omitted vs explicit limit, @/alias resolution, empty state, validation, and non-self-logging", async () => {
    const projectDir = makeProject();
    const harness = createHarness(projectDir);
    harness.live.set("backend", { handle: "backend", role: "worker", activity: "idle" });

    const mainClient = await harness.connectClient("main", "main");
    const backendClient = await harness.connectClient("backend", "worker");

    // Empty team log
    const emptyAll = await mainClient.callTool({ name: "get_action_log", arguments: {} });
    expect(emptyAll.isError).toBeUndefined();
    expect(emptyAll.structuredContent).toEqual({
      agent: null,
      entries: [],
      total_count: 0,
      returned_count: 0,
      truncated: false,
      buffer_capacity: 1000,
    });
    expect(JSON.stringify(emptyAll.content)).toContain("No recorded team actions yet.");

    // Seed actions
    harness.actionLog.recordLifecycle({
      agent: "backend",
      action: "online",
      nowIso: "2026-12-09T12:00:00.000Z",
    });
    harness.actionLog.recordToolStart({
      agent: "main",
      toolCallId: "m1",
      toolName: "bash",
      args: { command: "git status" },
    });
    harness.actionLog.recordToolEnd({
      agent: "main",
      toolCallId: "m1",
      toolName: "bash",
      isError: false,
      durationMs: 15,
      nowIso: "2026-12-09T12:00:01.000Z",
    });
    harness.actionLog.recordToolStart({
      agent: "backend",
      toolCallId: "b1",
      toolName: "read",
      args: { path: "src/app.ts" },
    });
    harness.actionLog.recordToolEnd({
      agent: "backend",
      toolCallId: "b1",
      toolName: "read",
      isError: false,
      durationMs: 5,
      nowIso: "2026-12-09T12:00:02.000Z",
    });

    // Omitting limit returns all retained actions in ascending chronological order
    const allRes = await backendClient.callTool({ name: "get_action_log", arguments: {} });
    expect(allRes.isError).toBeUndefined();
    const allStructured = allRes.structuredContent as {
      entries: { id: number; agent: string }[];
      total_count: number;
      returned_count: number;
      truncated: boolean;
    };
    expect(allStructured.entries.map((e) => e.id)).toEqual([1, 2, 3]);
    expect(allStructured.total_count).toBe(3);
    expect(allStructured.returned_count).toBe(3);
    expect(allStructured.truncated).toBe(false);

    // Explicit limit returns last N matching entries
    const limitedRes = await mainClient.callTool({ name: "get_action_log", arguments: { limit: 2 } });
    const limitedStructured = limitedRes.structuredContent as {
      entries: { id: number }[];
      total_count: number;
      returned_count: number;
      truncated: boolean;
    };
    expect(limitedStructured.entries.map((e) => e.id)).toEqual([2, 3]);
    expect(limitedStructured.total_count).toBe(3);
    expect(limitedStructured.returned_count).toBe(2);
    expect(limitedStructured.truncated).toBe(true);

    // Leading @ normalization
    const backendOnly = await mainClient.callTool({
      name: "get_action_log",
      arguments: { agent: "@backend", limit: 5 },
    });
    expect(
      (backendOnly.structuredContent as { entries: { agent: string }[]; total_count: number }).total_count,
    ).toBe(2);
    expect(
      (backendOnly.structuredContent as { entries: { agent: string }[] }).entries.every(
        (e) => e.agent === "backend",
      ),
    ).toBe(true);

    // Coordinator alias "lead" resolves to "main" in plain session
    const leadAliasRes = await backendClient.callTool({
      name: "get_action_log",
      arguments: { agent: "lead" },
    });
    expect(leadAliasRes.structuredContent).toMatchObject({
      agent: "main",
      total_count: 1,
      returned_count: 1,
    });

    // Empty agent filter
    const emptyQa = await mainClient.callTool({ name: "get_action_log", arguments: { agent: "qa" } });
    expect(emptyQa.isError).toBeUndefined();
    expect(emptyQa.structuredContent).toMatchObject({
      agent: "qa",
      entries: [],
      total_count: 0,
      returned_count: 0,
    });
    expect(JSON.stringify(emptyQa.content)).toContain("No recorded actions for @qa.");

    // Validation errors
    const zeroLimit = await mainClient
      .callTool({ name: "get_action_log", arguments: { limit: 0 } })
      .catch((err: unknown) => ({ isError: true, error: String(err) }));
    expect(zeroLimit.isError).toBe(true);

    const negLimit = await mainClient
      .callTool({ name: "get_action_log", arguments: { limit: -5 } })
      .catch((err: unknown) => ({ isError: true, error: String(err) }));
    expect(negLimit.isError).toBe(true);

    const blankAgent = await mainClient.callTool({ name: "get_action_log", arguments: { agent: "   " } });
    expect(blankAgent.isError).toBe(true);

    const blankAtAgent = await mainClient.callTool({
      name: "get_action_log",
      arguments: { agent: "@   " },
    });
    expect(blankAtAgent.isError).toBe(true);

    // Non-self-logging: simulate tool_execution_start/end for get_action_log and confirm count unchanged
    harness.actionLog.recordToolStart({
      agent: "main",
      toolCallId: "self-1",
      toolName: "mcp__team__get_action_log",
      args: {},
    });
    harness.actionLog.recordToolEnd({
      agent: "main",
      toolCallId: "self-1",
      toolName: "mcp__team__get_action_log",
      isError: false,
      durationMs: 2,
    });
    const afterSelf = await mainClient.callTool({ name: "get_action_log", arguments: {} });
    expect((afterSelf.structuredContent as { total_count: number }).total_count).toBe(3);

    // Coordinator alias "main" resolves to "lead" in --lead session
    const leadActionLog = new ActionLogStore();
    leadActionLog.recordToolStart({
      agent: "lead",
      toolCallId: "l1",
      toolName: "read",
      args: { path: "a.ts" },
    });
    leadActionLog.recordToolEnd({ agent: "lead", toolCallId: "l1", toolName: "read", isError: false });
    const leadServer = createTeamMcpServer("worker", {
      projectDir,
      foreground: { handle: "lead", role: "Lead" },
      conversations: new ConversationStore(),
      actionLog: leadActionLog,
      resolveCaller: () => ({ handle: "backend", role: "worker" }),
      listLiveAgents: () => new Map(),
      spawnWorker: async () => {
        throw new Error("unused");
      },
      despawnWorker: async () => {},
      onMessageCreated: () => {},
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const leadWorkerClient = new Client({ name: "lead-worker", version: "0.1.0" });
    await leadServer.connect(st);
    await leadWorkerClient.connect(ct);
    openClosers.push(async () => {
      await leadWorkerClient.close();
      await leadServer.close();
    });
    const mainAliasInLead = await leadWorkerClient.callTool({
      name: "get_action_log",
      arguments: { agent: "main" },
    });
    expect(mainAliasInLead.structuredContent).toMatchObject({
      agent: "lead",
      total_count: 1,
      returned_count: 1,
    });
  });
});
