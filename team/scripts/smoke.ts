/**
 * Headless E2E smoke test for pi-team:
 * 1. `pi --agent backend` stacks global + workspace + stripped .agents/backend/AGENTS.md
 *    in order and discovers .agents/backend/skills/db-migrate/SKILL.md alongside workspace skills.
 * 2. `pi` without --agent injects no agent instructions or agent skills.
 * 3. `pi --agent ghost` and invalid-frontmatter `pi --agent broken` fail fast with exit code 1 and 0 LLM calls.
 * 4. Pi auto-registers the `team` stdio MCP server (without mutating mcp.json) and executes
 *    `mcp__team__list_team` and `mcp__team__get_agent_profile` with `is_self`, `role`, skill summaries,
 *    diagnostics, and no body leakage.
 * 5. Loading pi-team alongside pi-messenger with `--agent backend` works with zero flag conflicts.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLinkedSessionFile } from "../src/sessions.ts";

const TEAM_PACKAGE_DIR = join(import.meta.dir, "..");
const TEAM_BUILT = join(TEAM_PACKAGE_DIR, "dist", "index.js");
const MESSENGER_BUILT = join(TEAM_PACKAGE_DIR, "..", "messenger", "dist", "index.js");
const MESSENGER_DAEMON_MAIN = join(TEAM_PACKAGE_DIR, "..", "messenger", "src", "daemon-main.ts");

const root = mkdtempSync(join(tmpdir(), "team-smoke-"));
const agentDir = join(root, "agent");
const project = join(root, "project");
const messengerHome = join(root, "messenger-home");

mkdirSync(agentDir, { recursive: true });
mkdirSync(join(project, ".agents", "skills", "shared-skill"), { recursive: true });
mkdirSync(join(project, ".agents", "backend", "skills", "db-migrate"), { recursive: true });
mkdirSync(join(project, ".agents", "frontend"), { recursive: true });
mkdirSync(join(project, ".agents", "broken"), { recursive: true });

writeFileSync(join(agentDir, "AGENTS.md"), "GLOBAL_TEAM_SMOKE_RULE\n", "utf8");
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }), "utf8");
writeFileSync(join(project, "AGENTS.md"), "WORKSPACE_TEAM_SMOKE_RULE\n", "utf8");
writeFileSync(
  join(project, ".agents", "skills", "shared-skill", "SKILL.md"),
  "---\nname: shared-skill\ndescription: Shared workspace skill\n---\nShared skill body.\n",
  "utf8",
);
writeFileSync(
  join(project, ".agents", "backend", "AGENTS.md"),
  [
    "---",
    "name: backend-api",
    "description: Owns REST APIs and database migrations.",
    "---",
    "",
    "BACKEND_AGENT_SMOKE_RULE",
    "",
  ].join("\n"),
  "utf8",
);
writeFileSync(
  join(project, ".agents", "backend", "skills", "db-migrate", "SKILL.md"),
  "---\nname: db-migrate\ndescription: Backend database migration skill\n---\nMigration body.\n",
  "utf8",
);
writeFileSync(
  join(project, ".agents", "frontend", "AGENTS.md"),
  "---\nname: frontend-ui\ndescription: Owns React UI and styling.\n---\nFRONTEND_AGENT_SMOKE_RULE\n",
  "utf8",
);
writeFileSync(
  join(project, ".agents", "broken", "AGENTS.md"),
  "---\nname: broken\n---\n# Missing required description\n",
  "utf8",
);

const capturedSystems: string[] = [];
const capturedToolOutputs: string[] = [];
const capturedContents: string[] = [];
let driveMcpToolCalls = false;
let leadRunActive = false;
let childRunActive = false;
let childReadsIssued = false;

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    if (!request.url.includes("/chat/completions")) return new Response("not found", { status: 404 });
    const body = (await request.json()) as {
      messages?: { role?: string; content?: unknown }[];
    };
    const messages = body.messages ?? [];
    const systemMsg = messages
      .filter((m) => m.role === "system")
      .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
      .join("\n");
    capturedSystems.push(systemMsg);

    const toolMsgs = messages.filter((m) => m.role === "tool");
    for (const msg of toolMsgs) {
      capturedToolOutputs.push(typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content));
    }
    for (const m of messages) {
      capturedContents.push(typeof m.content === "string" ? m.content : JSON.stringify(m.content));
    }

    const chunk = (delta: Record<string, unknown>, finish: string | null) =>
      `data: ${JSON.stringify({
        id: `chatcmpl-team-${capturedSystems.length}`,
        object: "chat.completion.chunk",
        created: 1,
        model: "stub-model",
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`;

    const shouldInvokeMcp = driveMcpToolCalls && toolMsgs.length === 0;
    const shouldLeadCreate = leadRunActive && toolMsgs.length === 0;
    const sawNudge = messages.some((m) =>
      (typeof m.content === "string" ? m.content : JSON.stringify(m.content)).includes("[messenger]"),
    );
    const shouldChildList = childRunActive && sawNudge && toolMsgs.length === 0;
    const shouldChildRead = childRunActive && toolMsgs.length > 0 && !childReadsIssued;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        if (shouldLeadCreate) {
          controller.enqueue(
            encoder.encode(
              chunk(
                {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_lead_create",
                      type: "function",
                      function: {
                        name: "mcp__messenger__create_thread",
                        arguments: JSON.stringify({
                          topic: "lead-briefing",
                          participants: ["backend"],
                          body: "Briefing for backend",
                        }),
                      },
                    },
                  ],
                },
                null,
              ),
            ),
          );
          controller.enqueue(encoder.encode(chunk({}, "tool_calls")));
        } else if (shouldChildList) {
          controller.enqueue(
            encoder.encode(
              chunk(
                {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_child_list",
                      type: "function",
                      function: { name: "mcp__messenger__list_agents", arguments: "{}" },
                    },
                  ],
                },
                null,
              ),
            ),
          );
          controller.enqueue(encoder.encode(chunk({}, "tool_calls")));
        } else if (shouldChildRead) {
          childReadsIssued = true;
          controller.enqueue(
            encoder.encode(
              chunk(
                {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_child_read",
                      type: "function",
                      function: {
                        name: "mcp__messenger__read_thread",
                        arguments: JSON.stringify({ thread: "lead-briefing", limit: 5 }),
                      },
                    },
                  ],
                },
                null,
              ),
            ),
          );
          controller.enqueue(encoder.encode(chunk({}, "tool_calls")));
        } else if (shouldInvokeMcp) {
          controller.enqueue(
            encoder.encode(
              chunk(
                {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_list_team",
                      type: "function",
                      function: { name: "mcp__team__list_team", arguments: "{}" },
                    },
                    {
                      index: 1,
                      id: "call_get_profile",
                      type: "function",
                      function: { name: "mcp__team__get_agent_profile", arguments: '{"slug":"backend"}' },
                    },
                  ],
                },
                null,
              ),
            ),
          );
          controller.enqueue(encoder.encode(chunk({}, "tool_calls")));
        } else {
          controller.enqueue(encoder.encode(chunk({ role: "assistant", content: "ok" }, null)));
          controller.enqueue(encoder.encode(chunk({}, "stop")));
        }
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  },
});

function writeModels(port: number): void {
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        stub: {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          api: "openai-completions",
          apiKey: "stub-key",
          models: [
            {
              id: "stub-model",
              name: "Stub Model",
              input: ["text"],
              reasoning: false,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 8000,
              maxTokens: 512,
            },
          ],
        },
      },
    }),
    "utf8",
  );
}

function runPi(extraArgs: readonly string[], extensions: readonly string[], withMcp = false) {
  return runPiSession(extraArgs, extensions, { withMcp });
}

function sessionPersistenceArgs(sessionDir: string | undefined, resuming: boolean): string[] {
  if (sessionDir) return ["--session-dir", sessionDir];
  if (resuming) return [];
  return ["--no-session"];
}

async function runPiSession(
  extraArgs: readonly string[],
  extensions: readonly string[],
  options: { sessionDir?: string; withMcp?: boolean } = {},
) {
  const cmd = [
    "pi",
    "--print",
    "say ok",
    "--provider",
    "stub",
    "--model",
    "stub-model",
    ...extensions.flatMap((ext) => ["--extension", ext]),
    ...sessionPersistenceArgs(options.sessionDir, extraArgs.includes("--session")),
    ...(options.withMcp ? [] : ["--no-mcp"]),
    "--approve",
    ...extraArgs,
  ];
  const proc = Bun.spawn({
    cmd,
    cwd: project,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      PI_MESSENGER_HOME: messengerHome,
      PI_MESSENGER_GRACE_MS: "200",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill(), 60_000);
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  clearTimeout(timer);
  const code = await proc.exited;
  return { code, stdout, stderr };
}

async function main(): Promise<number> {
  const port = server.port;
  if (!port) {
    console.error("smoke: stub server failed to bind port");
    return 1;
  }
  writeModels(port);

  // 1. Valid --agent backend stacks global + workspace + stripped agent AGENTS.md and loads agent skills
  const withAgent = await runPi(["--agent", "backend"], [TEAM_BUILT]);
  if (withAgent.code !== 0) {
    console.error(`smoke: --agent backend exited ${withAgent.code}\n${withAgent.stderr}`);
    return 1;
  }
  const sys1 = capturedSystems[0] ?? "";
  const gIdx = sys1.indexOf("GLOBAL_TEAM_SMOKE_RULE");
  const wIdx = sys1.indexOf("WORKSPACE_TEAM_SMOKE_RULE");
  const aIdx = sys1.indexOf("BACKEND_AGENT_SMOKE_RULE");
  if (gIdx === -1 || wIdx === -1 || aIdx === -1 || !(gIdx < wIdx && wIdx < aIdx)) {
    console.error(`smoke: expected stacked AGENTS.md order (global < workspace < agent), got:\n${sys1}`);
    return 1;
  }
  if (sys1.includes("name: backend-api")) {
    console.error("smoke: expected YAML frontmatter to be stripped from stacked AGENTS.md");
    return 1;
  }
  if (!sys1.includes("shared-skill") || !sys1.includes("db-migrate")) {
    console.error(`smoke: expected both shared-skill and db-migrate in system prompt, got:\n${sys1}`);
    return 1;
  }

  // 2. Omitted --agent leaves out agent AGENTS.md and agent skills
  const withoutAgent = await runPi([], [TEAM_BUILT]);
  if (withoutAgent.code !== 0) {
    console.error(`smoke: default pi exited ${withoutAgent.code}\n${withoutAgent.stderr}`);
    return 1;
  }
  const sys2 = capturedSystems[1] ?? "";
  if (sys2.includes("BACKEND_AGENT_SMOKE_RULE") || sys2.includes("db-migrate")) {
    console.error("smoke: default pi without --agent unexpectedly included backend persona or skill");
    return 1;
  }
  if (!sys2.includes("GLOBAL_TEAM_SMOKE_RULE") || !sys2.includes("WORKSPACE_TEAM_SMOKE_RULE")) {
    console.error("smoke: default pi missing global or workspace AGENTS.md");
    return 1;
  }

  // 3. Unknown --agent and invalid-frontmatter --agent fail fast with exit code 1 and zero LLM requests
  const requestsBeforeFailFast = capturedSystems.length;
  const unknown = await runPi(["--agent", "ghost"], [TEAM_BUILT]);
  if (
    unknown.code !== 1 ||
    !unknown.stderr.includes('Unknown agent "ghost"') ||
    !unknown.stderr.includes("backend")
  ) {
    console.error(`smoke: unexpected unknown-agent result (code=${unknown.code}):\n${unknown.stderr}`);
    return 1;
  }

  const broken = await runPi(["--agent", "broken"], [TEAM_BUILT]);
  if (broken.code !== 1 || !broken.stderr.includes("Invalid AGENTS.md frontmatter")) {
    console.error(`smoke: unexpected invalid-frontmatter result (code=${broken.code}):\n${broken.stderr}`);
    return 1;
  }

  if (capturedSystems.length !== requestsBeforeFailFast) {
    console.error("smoke: fail-fast agent checks should not have issued any LLM request");
    return 1;
  }

  // 4. Headless Pi invokes mcp__team__list_team and mcp__team__get_agent_profile without mutating mcp.json
  driveMcpToolCalls = true;
  const withMcp = await runPi(["--agent", "backend"], [TEAM_BUILT], true);
  driveMcpToolCalls = false;
  if (withMcp.code !== 0) {
    console.error(`smoke: MCP tool run exited ${withMcp.code}\n${withMcp.stderr}`);
    return 1;
  }
  const combinedTools = capturedToolOutputs.join("\n");
  if (
    !combinedTools.includes("@backend (backend-api) [you]") ||
    !combinedTools.includes("Owns REST APIs and database migrations.") ||
    !combinedTools.includes("@frontend (frontend-ui)") ||
    !combinedTools.includes("Warnings:") ||
    !combinedTools.includes("broken:") ||
    !combinedTools.includes("Backend database migration skill")
  ) {
    console.error(`smoke: missing expected MCP tool output fields:\n${combinedTools}`);
    return 1;
  }
  if (combinedTools.includes("BACKEND_AGENT_SMOKE_RULE")) {
    console.error("smoke: get_agent_profile leaked AGENTS.md body");
    return 1;
  }
  if (existsSync(join(agentDir, "mcp.json")) || existsSync(join(project, ".pi", "mcp.json"))) {
    console.error("smoke: team MCP registration unexpectedly created mcp.json");
    return 1;
  }

  // 5. Loading modules/team as a Pi package loads both the extension (--agent) and bundled skill
  const beforePkgIdx = capturedSystems.length;
  const asPackage = await runPi(["--agent", "backend"], [TEAM_PACKAGE_DIR]);
  if (asPackage.code !== 0) {
    console.error(`smoke: package load exited ${asPackage.code}\n${asPackage.stderr}`);
    return 1;
  }
  const sysPkg = capturedSystems[beforePkgIdx] ?? "";
  if (!sysPkg.includes("team-member-creation") || !sysPkg.includes("BACKEND_AGENT_SMOKE_RULE")) {
    console.error(
      `smoke: expected both bundled team-member-creation skill and --agent backend persona, got:\n${sysPkg}`,
    );
    return 1;
  }

  // 6. Co-loading pi-team + pi-messenger with --agent backend has zero flag conflicts
  if (existsSync(MESSENGER_BUILT)) {
    const coload = await runPi(["--agent", "backend"], [TEAM_BUILT, MESSENGER_BUILT]);
    if (coload.code !== 0 || coload.stderr.includes("conflicts with")) {
      console.error(`smoke: co-loading pi-team + pi-messenger failed:\n${coload.stderr}`);
      return 1;
    }
    await new Promise((r) => setTimeout(r, 400));
  }

  // 7. A lead session spawns a linked teammate child that resumes into the lead's team.
  const sessionDir = join(root, "sessions");
  mkdirSync(sessionDir, { recursive: true });
  leadRunActive = true;
  const lead = await runPiSession(["--agent", "frontend"], [TEAM_BUILT, MESSENGER_BUILT], {
    sessionDir,
    withMcp: true,
  });
  leadRunActive = false;
  if (lead.code !== 0) {
    console.error(`smoke: lead session exited ${lead.code}\n${lead.stderr.slice(-1500)}`);
    return 1;
  }
  const leadFiles = readdirSync(sessionDir).filter((f) => f.endsWith(".jsonl"));
  if (leadFiles.length !== 1 || !leadFiles[0]) {
    console.error(`smoke: expected exactly one lead session file, found: ${leadFiles.join(", ")}`);
    return 1;
  }
  const leadFile = join(sessionDir, leadFiles[0] as string);
  const leadHeader = JSON.parse(readFileSync(leadFile, "utf8").split("\n")[0] ?? "{}") as {
    id?: string;
    cwd?: string;
  };
  if (typeof leadHeader.id !== "string" || !leadHeader.id) {
    console.error("smoke: lead session file has no Pi session id");
    return 1;
  }
  const leadId: string = leadHeader.id;

  // Let the lead's daemon exit so the manually started daemon below owns the state dir.
  await new Promise((r) => setTimeout(r, 600));

  const manualDaemon = Bun.spawn([process.execPath, MESSENGER_DAEMON_MAIN, messengerHome, project], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  try {
    let daemonInfo: { pid?: number; port?: number; token?: string } | undefined;
    const daemonDeadline = Date.now() + 10_000;
    while (Date.now() < daemonDeadline) {
      await new Promise((r) => setTimeout(r, 100));
      try {
        daemonInfo = JSON.parse(readFileSync(join(messengerHome, "daemon.json"), "utf8"));
      } catch {
        continue;
      }
      if (daemonInfo?.pid === manualDaemon.pid) {
        const health = await fetch(`http://127.0.0.1:${daemonInfo.port}/health`, {
          headers: { Authorization: `Bearer ${daemonInfo.token}` },
        }).catch(() => undefined);
        if (health?.ok) break;
      }
      daemonInfo = undefined;
    }
    if (!daemonInfo?.port || !daemonInfo.token) {
      console.error("smoke: manually started messenger daemon never became healthy");
      return 1;
    }
    const mbase = `http://127.0.0.1:${daemonInfo.port}`;
    const mheaders = {
      Authorization: `Bearer ${daemonInfo.token}`,
      "Content-Type": "application/json",
    };
    const registerSession = async (handle: string, piSessionId: string) =>
      (await (
        await fetch(`${mbase}/api/sessions`, {
          method: "POST",
          headers: mheaders,
          body: JSON.stringify({ pid: process.pid, cwd: project, requestedHandle: handle, piSessionId }),
        })
      ).json()) as { sessionId: string; handle: string; teamId: string };

    // Re-register the lead session so it is live while the child is bound and resumed.
    const leadReg = await registerSession("frontend", leadId);
    if (!leadReg.sessionId) {
      console.error("smoke: lead session failed to register with the manual daemon");
      return 1;
    }
    const leadTeam: string = leadReg.teamId;

    // Create the child session file and bind it into the lead's team before it ever starts.
    const created = createLinkedSessionFile({
      cwd: project,
      sessionDir,
      parentSessionFile: leadFile,
      slug: "backend",
    });
    const bindResp = await fetch(
      `${mbase}/api/sessions/${encodeURIComponent(leadReg.sessionId)}/team/members`,
      {
        method: "POST",
        headers: mheaders,
        body: JSON.stringify({ members: [{ handle: "backend", sessionId: created.sessionId }] }),
      },
    );
    if (!bindResp.ok) {
      console.error(`smoke: binding the child failed: ${await bindResp.text()}`);
      return 1;
    }
    const teamsState = JSON.parse(readFileSync(join(messengerHome, "teams.json"), "utf8")) as {
      teams: Record<string, { members: { handle: string; sessionId: string }[] }>;
    };
    const childTeam = Object.entries(teamsState.teams).find(([, t]) =>
      t.members.some((m) => m.sessionId === created.sessionId),
    );
    if (!childTeam || childTeam[0] !== leadTeam) {
      console.error("smoke: child session is not listed in the lead's team before starting");
      return 1;
    }

    // Resume the child: persona loads from the seeded entry, messenger claims @backend
    // through the late-activation path, and the lead's thread is waiting as unread.
    const childSysIdx = capturedSystems.length;
    const childToolsIdx = capturedToolOutputs.length;
    const childContentIdx = capturedContents.length;
    childRunActive = true;
    const child = await runPiSession(["--session", created.file], [TEAM_BUILT, MESSENGER_BUILT], {
      withMcp: true,
    });
    childRunActive = false;
    if (child.code !== 0) {
      console.error(`smoke: child session exited ${child.code}\n${child.stderr.slice(-1500)}`);
      return 1;
    }
    const childSystems = capturedSystems.slice(childSysIdx).join("\n");
    if (!childSystems.includes("BACKEND_AGENT_SMOKE_RULE")) {
      console.error("smoke: resumed child did not load the backend persona");
      return 1;
    }
    const childTools = capturedToolOutputs.slice(childToolsIdx).join("\n");
    if (!childTools.includes("@backend") || !childTools.includes("[you]")) {
      console.error(`smoke: resumed child did not claim @backend:\n${childTools}`);
      return 1;
    }
    if (!childTools.includes("@frontend (online")) {
      console.error(`smoke: resumed child does not see @lead online:\n${childTools}`);
      return 1;
    }
    const childContent = capturedContents.slice(childContentIdx).join("\n");
    if (!childContent.includes("[messenger] New messages in #lead-briefing")) {
      console.error("smoke: resumed child was not nudged about the lead's thread");
      return 1;
    }
    if (!childTools.includes("Briefing for backend")) {
      console.error("smoke: resumed child never read the lead's thread");
      return 1;
    }
  } finally {
    manualDaemon.kill();
  }
  await new Promise((r) => setTimeout(r, 900));

  console.log(
    "smoke: ok (stacked stripped AGENTS.md, fail-fast validation, team MCP tools, bundled package skill, messenger co-load, linked teammate child)",
  );
  return 0;
}

try {
  process.exitCode = await main();
} finally {
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
}
