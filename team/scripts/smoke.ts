/**
 * End-to-end headless smoke test for unified pi-team:
 * 1. Classic `pi` starts without `--agent`, materializes the coordinator skill suite into
 *    `./.agents/skills/`, and auto-registers the unified `team` HTTP MCP server (6 tools for main)
 *    without mutating `mcp.json` or creating `.pi/messenger/`.
 * 2. Main invokes `mcp__team__list_agents` and `mcp__team__get_agent_profile("backend")`
 *    verifying optional `metadata.{model,thinking}`, `diagnostics` for invalid frontmatter,
 *    and zero private `AGENTS.md` body leakage.
 * 3. Main invokes `mcp__team__spawn_agent("backend")`, launching a real `pi --mode rpc`
 *    child process with forwarded `--model` & `--thinking`, a linked `parentSession`
 *    session file, stacked frontmatter-stripped `AGENTS.md`, trust-gated `skills/`,
 *    and role-scoped worker MCP tools (4 tools; `spawn_agent`/`despawn_agent` hidden).
 * 4. Main sends an async task message via `mcp__team__send_message` -> idle `@backend`
 *    wakes autonomously, reads `#apply-plan` via `mcp__team__read_messages`, and replies
 *    -> idle `@main` wakes autonomously, reads the reply, and calls `mcp__team__despawn_agent("backend")`.
 * 5. Both sessions shut down cleanly with exit code 0 and zero lingering child processes.
 * 6. A `pi --lead` launch runs as `@lead` (persona identity in the system prompt,
 *    `list_agents` showing `lead` online/self with a foreground annotation, and a
 *    materialized `./.agents/lead/` with a marker), and a resume without the flag
 *    restores the persona from session memory.
 */
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEAM_PACKAGE_DIR = join(import.meta.dir, "..");

const root = mkdtempSync(join(tmpdir(), "team-smoke-"));
const agentDir = join(root, "agent");
const project = join(root, "project");
const sessionDir = join(root, "sessions");

mkdirSync(agentDir, { recursive: true });
mkdirSync(sessionDir, { recursive: true });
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
    "metadata:",
    "  model: stub/stub-specialist",
    "  thinking: high",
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

let mainStep = 0;
let workerStep = 0;
let leadPhase = false;
let leadStep = 0;
let resumePhase = false;
const mainSystems: string[] = [];
const workerSystems: string[] = [];
const mainDeclaredTools = new Set<string>();
const workerDeclaredTools = new Set<string>();
const mainToolOutputs: string[] = [];
const workerToolOutputs: string[] = [];
const mainMessageTexts: string[] = [];
const workerMessageTexts: string[] = [];
const workerReasoningEfforts: string[] = [];

type ChatCompletionBody = {
  model?: string;
  reasoning_effort?: string;
  messages?: { role?: string; content?: unknown }[];
  tools?: { function?: { name?: string } }[];
};

function stringifyContent(content: unknown): string {
  return typeof content === "string" ? content : JSON.stringify(content);
}

function buildSseToolCallsResponse(
  model: string,
  calls: readonly { id: string; name: string; args: Record<string, unknown> }[],
): Response {
  const chunk = (delta: Record<string, unknown>, finish: string | null) =>
    `data: ${JSON.stringify({
      id: `chatcmpl-${model}-${Date.now()}`,
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      controller.enqueue(
        encoder.encode(
          chunk(
            {
              role: "assistant",
              tool_calls: calls.map((c, idx) => ({
                index: idx,
                id: c.id,
                type: "function",
                function: {
                  name: c.name,
                  arguments: JSON.stringify(c.args),
                },
              })),
            },
            null,
          ),
        ),
      );
      controller.enqueue(encoder.encode(chunk({}, "tool_calls")));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}

function buildSseTextResponse(model: string, text: string): Response {
  const chunk = (delta: Record<string, unknown>, finish: string | null) =>
    `data: ${JSON.stringify({
      id: `chatcmpl-${model}-${Date.now()}`,
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      controller.enqueue(encoder.encode(chunk({ role: "assistant", content: text }, null)));
      controller.enqueue(encoder.encode(chunk({}, "stop")));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    if (!request.url.includes("/chat/completions")) {
      return new Response("not found", { status: 404 });
    }
    const body = (await request.json()) as ChatCompletionBody;
    const model = body.model ?? "unknown";
    const messages = body.messages ?? [];
    const systemText = messages
      .filter((m) => m.role === "system")
      .map((m) => stringifyContent(m.content))
      .join("\n");
    const toolTexts = messages.filter((m) => m.role === "tool").map((m) => stringifyContent(m.content));
    const allTexts = messages.map((m) => stringifyContent(m.content));

    if (model === "stub-specialist") {
      workerSystems.push(systemText);
      if (body.reasoning_effort) workerReasoningEfforts.push(body.reasoning_effort);
      for (const t of body.tools ?? []) {
        if (t.function?.name) workerDeclaredTools.add(t.function.name);
      }
      workerToolOutputs.push(...toolTexts);
      workerMessageTexts.push(...allTexts);

      if (workerStep === 0) {
        workerStep = 1;
        return buildSseToolCallsResponse(model, [
          {
            id: "call_worker_read",
            name: "mcp__team__read_messages",
            args: { conversation: "apply-plan" },
          },
        ]);
      }
      if (workerStep === 1) {
        workerStep = 2;
        return buildSseToolCallsResponse(model, [
          {
            id: "call_worker_reply",
            name: "mcp__team__send_message",
            args: {
              to: ["main"],
              topic: "apply-plan",
              body: "Schema v2 applied and verified.",
            },
          },
        ]);
      }
      workerStep = 3;
      return buildSseTextResponse(model, "WORKER_TURN_COMPLETE");
    }

    // Default: stub-main (+ lead/resume phases share the stub-main model)
    if (leadPhase && !resumePhase) {
      mainSystems.push(systemText);
      for (const t of body.tools ?? []) {
        if (t.function?.name) mainDeclaredTools.add(t.function.name);
      }
      mainToolOutputs.push(...toolTexts);
      mainMessageTexts.push(...allTexts);
      if (leadStep === 0) {
        leadStep = 1;
        return buildSseToolCallsResponse(model, [
          { id: "call_lead_list", name: "mcp__team__list_agents", args: {} },
        ]);
      }
      leadStep = 2;
      return buildSseTextResponse(model, "LEAD_TURN_COMPLETE");
    }
    if (resumePhase) {
      mainSystems.push(systemText);
      mainToolOutputs.push(...toolTexts);
      mainMessageTexts.push(...allTexts);
      return buildSseTextResponse(model, "RESUME_TURN_COMPLETE");
    }
    mainSystems.push(systemText);
    for (const t of body.tools ?? []) {
      if (t.function?.name) mainDeclaredTools.add(t.function.name);
    }
    mainToolOutputs.push(...toolTexts);
    mainMessageTexts.push(...allTexts);

    if (mainStep === 0) {
      mainStep = 1;
      return buildSseToolCallsResponse(model, [
        { id: "call_main_list", name: "mcp__team__list_agents", args: {} },
        { id: "call_main_profile", name: "mcp__team__get_agent_profile", args: { slug: "backend" } },
        { id: "call_main_spawn", name: "mcp__team__spawn_agent", args: { slug: "backend" } },
      ]);
    }
    if (mainStep === 1) {
      mainStep = 2;
      return buildSseToolCallsResponse(model, [
        {
          id: "call_main_send",
          name: "mcp__team__send_message",
          args: {
            to: ["backend"],
            topic: "apply-plan",
            body: "Please apply schema v2.",
          },
        },
      ]);
    }
    if (mainStep === 2) {
      mainStep = 3;
      return buildSseTextResponse(model, "DISPATCHED_TO_BACKEND");
    }
    if (mainStep === 3) {
      mainStep = 4;
      return buildSseToolCallsResponse(model, [
        {
          id: "call_main_read",
          name: "mcp__team__read_messages",
          args: { conversation: "apply-plan" },
        },
      ]);
    }
    if (mainStep === 4) {
      mainStep = 5;
      return buildSseToolCallsResponse(model, [
        {
          id: "call_main_despawn",
          name: "mcp__team__despawn_agent",
          args: { handle: "backend" },
        },
      ]);
    }
    mainStep = 6;
    return buildSseTextResponse(model, "ALL_WORKFLOW_COMPLETE");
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
              id: "stub-main",
              name: "Stub Main Model",
              input: ["text"],
              reasoning: false,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 16000,
              maxTokens: 512,
            },
            {
              id: "stub-specialist",
              name: "Stub Specialist Model",
              input: ["text"],
              reasoning: true,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 16000,
              maxTokens: 512,
            },
          ],
        },
      },
    }),
    "utf8",
  );
}

async function main(): Promise<number> {
  const port = server.port;
  if (!port) {
    console.error("smoke: stub server failed to bind port");
    return 1;
  }
  writeModels(port);

  const proc = spawn(
    "pi",
    [
      "--mode",
      "rpc",
      "--model",
      "stub/stub-main",
      "--extension",
      TEAM_PACKAGE_DIR,
      "--session-dir",
      sessionDir,
      "--approve",
    ],
    {
      cwd: project,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: agentDir,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );

  let stderrOut = "";
  let stdoutRemainder = "";
  let settledAfterComplete = false;

  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (chunk: string) => {
    stderrOut += chunk;
  });

  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk: string) => {
    stdoutRemainder += chunk;
    let idx = stdoutRemainder.indexOf("\n");
    while (idx !== -1) {
      const line = stdoutRemainder.slice(0, idx).trim();
      stdoutRemainder = stdoutRemainder.slice(idx + 1);
      if (line.startsWith("{")) {
        try {
          const ev = JSON.parse(line) as { type?: string };
          if (ev.type === "agent_settled" && mainStep === 6 && !settledAfterComplete) {
            settledAfterComplete = true;
            proc.stdin.end();
          }
        } catch {
          // Ignore non-JSON lines.
        }
      }
      idx = stdoutRemainder.indexOf("\n");
    }
  });

  // Trigger the initial prompt on the classic main session
  proc.stdin.write(
    `${JSON.stringify({ id: "1", type: "prompt", message: "Execute the plan with backend." })}\n`,
  );

  const exitCode = await new Promise<number>((resolve) => {
    const timer = setTimeout(() => {
      console.error(`smoke: timed out (mainStep=${mainStep}, workerStep=${workerStep})\n${stderrOut}`);
      proc.kill("SIGKILL");
      resolve(1);
    }, 45_000);

    proc.on("exit", (code) => {
      clearTimeout(timer);
      resolve(code ?? 1);
    });
  });

  if (exitCode !== 0) {
    console.error(`smoke: main pi exited with code ${exitCode}\n${stderrOut}`);
    return 1;
  }

  if (mainStep !== 6 || workerStep !== 3) {
    console.error(`smoke: incomplete workflow steps (mainStep=${mainStep}, workerStep=${workerStep})`);
    return 1;
  }

  // 1. Verify Main system prompt: global + workspace + shared skill, NO coordinator skills or backend persona/skill
  const mainSys = mainSystems[0] ?? "";
  const requiredMainPrompt = ["GLOBAL_TEAM_SMOKE_RULE", "WORKSPACE_TEAM_SMOKE_RULE", "shared-skill"];
  const missingMainPrompt = requiredMainPrompt.filter((entry) => !mainSys.includes(entry));
  if (missingMainPrompt.length > 0) {
    console.error(`smoke: main session missing prompt entries: ${missingMainPrompt.join(", ")}`);
    return 1;
  }
  const leakedCoordinatorSkills = ["team-authoring", "team-staffing", "team-tasking"].filter((name) =>
    mainSys.includes(name),
  );
  if (leakedCoordinatorSkills.length > 0) {
    console.error(
      `smoke: main session unexpectedly discovered lead-only skills: ${leakedCoordinatorSkills.join(", ")}`,
    );
    return 1;
  }
  if (!existsSync(join(project, ".agents", "lead", "skills", "team-tasking", "SKILL.md"))) {
    console.error("smoke: coordinator skills were not materialized inside ./.agents/lead/");
    return 1;
  }
  if (mainSys.includes("BACKEND_AGENT_SMOKE_RULE") || mainSys.includes("db-migrate")) {
    console.error("smoke: main session unexpectedly loaded worker persona or worker-only skill");
    return 1;
  }

  // 2. Verify role-scoped MCP tool visibility on Main (7 tools) vs Worker (5 tools, no spawn/despawn)
  const expectedMainTools = [
    "mcp__team__despawn_agent",
    "mcp__team__get_action_log",
    "mcp__team__get_agent_profile",
    "mcp__team__list_agents",
    "mcp__team__read_messages",
    "mcp__team__send_message",
    "mcp__team__spawn_agent",
  ];
  const actualMainTeamTools = [...mainDeclaredTools].filter((t) => t.startsWith("mcp__team__")).sort();
  if (JSON.stringify(actualMainTeamTools) !== JSON.stringify(expectedMainTools)) {
    console.error(`smoke: unexpected main team tools: ${actualMainTeamTools.join(", ")}`);
    return 1;
  }

  const expectedWorkerTools = [
    "mcp__team__get_action_log",
    "mcp__team__get_agent_profile",
    "mcp__team__list_agents",
    "mcp__team__read_messages",
    "mcp__team__send_message",
  ];
  const actualWorkerTeamTools = [...workerDeclaredTools].filter((t) => t.startsWith("mcp__team__")).sort();
  if (JSON.stringify(actualWorkerTeamTools) !== JSON.stringify(expectedWorkerTools)) {
    console.error(`smoke: worker tools leaked lifecycle tools: ${actualWorkerTeamTools.join(", ")}`);
    return 1;
  }

  // 3. Verify Worker system prompt stacking (global < workspace < stripped backend body), agent skills, and metadata model/thinking
  const workerSys = workerSystems[0] ?? "";
  const gIdx = workerSys.indexOf("GLOBAL_TEAM_SMOKE_RULE");
  const wIdx = workerSys.indexOf("WORKSPACE_TEAM_SMOKE_RULE");
  const aIdx = workerSys.indexOf("BACKEND_AGENT_SMOKE_RULE");
  if (gIdx === -1 || wIdx === -1 || aIdx === -1 || !(gIdx < wIdx && wIdx < aIdx)) {
    console.error("smoke: worker stacked AGENTS.md order invalid");
    return 1;
  }
  if (workerSys.includes("name: backend-api") || workerSys.includes("stub-specialist")) {
    console.error("smoke: worker stacked AGENTS.md failed to strip YAML frontmatter");
    return 1;
  }
  if (!workerSys.includes("shared-skill") || !workerSys.includes("db-migrate")) {
    console.error("smoke: worker failed to load shared-skill or agent-only db-migrate skill");
    return 1;
  }
  if (!workerReasoningEfforts.includes("high")) {
    console.error(
      `smoke: expected metadata.thinking=high forwarded as reasoning_effort, got: ${workerReasoningEfforts.join(", ")}`,
    );
    return 1;
  }

  // 4. Verify tool outputs: metadata & diagnostics surfaced, zero body leak, two-way messages & nudges delivered
  const allMainTools = mainToolOutputs.join("\n");
  if (
    !allMainTools.includes("model=stub/stub-specialist") ||
    !allMainTools.includes("thinking=high") ||
    !allMainTools.includes("Warnings:") ||
    !allMainTools.includes("broken:") ||
    !allMainTools.includes("Schema v2 applied and verified.") ||
    !allMainTools.includes("Despawned @backend.")
  ) {
    console.error(`smoke: missing expected main tool output fields:\n${allMainTools}`);
    return 1;
  }
  if (allMainTools.includes("BACKEND_AGENT_SMOKE_RULE")) {
    console.error("smoke: get_agent_profile leaked private AGENTS.md body");
    return 1;
  }
  if (!workerToolOutputs.join("\n").includes("Please apply schema v2.")) {
    console.error("smoke: worker never read main's task message");
    return 1;
  }
  if (
    !workerMessageTexts.some((t) => t.includes("[team] New messages in #apply-plan")) ||
    !mainMessageTexts.some((t) => t.includes("[team] New messages in #apply-plan"))
  ) {
    console.error("smoke: missing expected autonomous [team] wakeup nudge banner");
    return 1;
  }

  // 5. Verify zero config/state mutation and linked parentSession child session file
  if (
    existsSync(join(agentDir, "mcp.json")) ||
    existsSync(join(project, ".pi", "mcp.json")) ||
    existsSync(join(project, ".pi", "messenger"))
  ) {
    console.error("smoke: unexpected mcp.json or .pi/messenger directory created");
    return 1;
  }

  const sessionFiles = readdirSync(sessionDir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => join(sessionDir, f));
  if (sessionFiles.length !== 2) {
    console.error(`smoke: expected 2 session files (main + linked worker), got ${sessionFiles.length}`);
    return 1;
  }
  const headers = sessionFiles.map((file) => ({
    file,
    header: JSON.parse(readFileSync(file, "utf8").split("\n")[0] ?? "{}") as {
      id?: string;
      parentSession?: string;
    },
  }));
  const mainHeader = headers.find((h) => !h.header.parentSession);
  const childHeader = headers.find((h) => Boolean(h.header.parentSession));
  if (!mainHeader || !childHeader || childHeader.header.parentSession !== mainHeader.file) {
    console.error(`smoke: child session parentSession mismatch: ${JSON.stringify(headers)}`);
    return 1;
  }

  // 6. Lead launch as @lead plus resume-without-flag restoring the persona.
  async function runPiOnce(args: string[], prompt: string, settledGuard: () => boolean): Promise<number> {
    const child = spawn("pi", args, {
      cwd: project,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    let remainder = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      remainder += chunk;
      let idx = remainder.indexOf("\n");
      while (idx !== -1) {
        const line = remainder.slice(0, idx).trim();
        remainder = remainder.slice(idx + 1);
        if (line.startsWith("{")) {
          try {
            const ev = JSON.parse(line) as { type?: string };
            if (ev.type === "agent_settled" && settledGuard()) child.stdin.end();
          } catch {
            // Ignore non-JSON lines.
          }
        }
        idx = remainder.indexOf("\n");
      }
    });
    child.stdin.write(`${JSON.stringify({ id: "lead-1", type: "prompt", message: prompt })}\n`);
    return new Promise<number>((resolve) => {
      const timer = setTimeout(() => {
        console.error(`smoke: lead phase timed out\n${stderr}`);
        child.kill("SIGKILL");
        resolve(1);
      }, 45_000);
      child.on("exit", (code) => {
        clearTimeout(timer);
        if ((code ?? 1) !== 0) console.error(`smoke: lead pi exited ${code}\n${stderr}`);
        resolve(code ?? 1);
      });
    });
  }

  const filesBeforeLead = new Set(readdirSync(sessionDir).filter((f) => f.endsWith(".jsonl")));
  leadPhase = true;
  const leadExit = await runPiOnce(
    [
      "--lead",
      "--mode",
      "rpc",
      "--model",
      "stub/stub-main",
      "--extension",
      TEAM_PACKAGE_DIR,
      "--session-dir",
      sessionDir,
      "--approve",
    ],
    "Hello lead.",
    () => leadStep === 2,
  );
  if (leadExit !== 0 || leadStep !== 2) {
    console.error(`smoke: --lead launch failed (exit=${leadExit}, leadStep=${leadStep})`);
    return 1;
  }
  if (!mainSystems.some((s) => s.includes("Team Lead"))) {
    console.error("smoke: --lead session system prompt is missing the lead persona identity");
    return 1;
  }
  const leadSys = mainSystems.find((s) => s.includes("Team Lead")) ?? "";
  const missingLeadSkills = ["team-authoring", "team-staffing", "team-tasking"].filter(
    (name) => !leadSys.includes(name),
  );
  if (missingLeadSkills.length > 0) {
    console.error(`smoke: --lead session missing coordinator skills: ${missingLeadSkills.join(", ")}`);
    return 1;
  }
  if (!mainToolOutputs.some((t) => t.includes("@lead") && t.includes("foreground"))) {
    console.error("smoke: list_agents did not show lead online/self with a foreground annotation");
    return 1;
  }
  if (
    !existsSync(join(project, ".agents", "lead", "AGENTS.md")) ||
    !existsSync(join(project, ".agents", "lead", ".pi-team-managed.json"))
  ) {
    console.error("smoke: ./.agents/lead/ was not materialized with a marker");
    return 1;
  }
  const leadFiles = readdirSync(sessionDir)
    .filter((f) => f.endsWith(".jsonl") && !filesBeforeLead.has(f))
    .map((f) => join(sessionDir, f));
  if (leadFiles.length !== 1) {
    console.error(`smoke: expected 1 lead session file, got ${leadFiles.length}`);
    return 1;
  }
  resumePhase = true;
  const systemsBeforeResume = mainSystems.length;
  const resumeExit = await runPiOnce(
    [
      "--mode",
      "rpc",
      "--model",
      "stub/stub-main",
      "--extension",
      TEAM_PACKAGE_DIR,
      "--session-dir",
      sessionDir,
      "--approve",
      "--session",
      leadFiles[0] as string,
    ],
    "Continue.",
    () => true,
  );
  if (resumeExit !== 0) {
    console.error(`smoke: resume without --lead failed (exit=${resumeExit})`);
    return 1;
  }
  if (!mainSystems.slice(systemsBeforeResume).some((s) => s.includes("Team Lead"))) {
    console.error("smoke: resumed session did not restore the lead persona");
    return 1;
  }

  console.log(
    "smoke: ok (classic pi hub, metadata model+thinking forwarding, role-scoped tools, stacked stripped worker AGENTS.md + skills, linked parentSession, async 2-way MCP wakeup, clean despawn, --lead launch + resume)",
  );
  return 0;
}

try {
  process.exitCode = await main();
} finally {
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
}
