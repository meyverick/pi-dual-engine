/**
 * Headless E2E smoke test:
 * Exercises multiple real `pi --print` sessions against a stub OpenAI-compatible provider:
 * 0. Session 0 (no identity in projectC) stays a lone wolf: no state, no daemon, no messenger tools.
 * 1. Session 1 (@frontend in projectA) starts projectA's daemon, calls list_agents & create_thread (targeting backend + offline qa).
 * 2. Session 2 (@backend in projectA) adopts projectA's daemon, receives the unread nudge, calls read_thread & send_message.
 * 3. Session 3 (@other in projectB) starts projectB's own daemon and verifies strict project isolation.
 * 4. Asserts per-project `.pi/messenger/` state (daemon.json + self-ignoring .gitignore), zero mcp.json mutation,
 *    read-only .agents/qa/AGENTS.md, untouched project root .gitignore, and clean daemon exit per project.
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

const BUILT = join(import.meta.dir, "..", "dist", "index.js");
const root = mkdtempSync(join(tmpdir(), "messenger-smoke-"));
const agentDir = join(root, "agent");
const projectA = join(root, "project-a");
const projectB = join(root, "project-b");
const projectC = join(root, "project-c");
const stateA = join(projectA, ".pi", "messenger");
const stateB = join(projectB, ".pi", "messenger");

mkdirSync(agentDir, { recursive: true });
mkdirSync(join(projectA, ".agents", "qa"), { recursive: true });
mkdirSync(join(projectA, ".agents", "backend"), { recursive: true });
mkdirSync(projectB, { recursive: true });
mkdirSync(projectC, { recursive: true });
writeFileSync(join(projectA, ".agents", "qa", "AGENTS.md"), "# QA Persona\n", "utf8");
writeFileSync(join(projectA, ".agents", "backend", "AGENTS.md"), "# Backend Persona\n", "utf8");
writeFileSync(join(projectA, ".gitignore"), "dist/\n", "utf8");

type CapturedRequest = {
  readonly messages: readonly { role?: string; content?: unknown }[];
  readonly tools?: readonly { function?: { name?: string }; name?: string }[];
};

const captured: CapturedRequest[] = [];
let activeScenario: "frontend" | "backend" | "other" | "lone" = "frontend";
let scenarioTurn = 0;

function streamSse(delta: Record<string, unknown>, finishReason: string): Response {
  const model = "stub-model";
  const chunk = (d: Record<string, unknown>, finish: string | null) =>
    `data: ${JSON.stringify({
      id: `chatcmpl-smoke-${captured.length}`,
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: d, finish_reason: finish }],
    })}\n\n`;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      controller.enqueue(encoder.encode(chunk({ role: "assistant", ...delta }, null)));
      controller.enqueue(encoder.encode(chunk({}, finishReason)));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}

function toolCallDelta(id: string, name: string, args: Record<string, unknown>): Record<string, unknown> {
  return {
    tool_calls: [
      {
        index: 0,
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  };
}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    if (!request.url.includes("/chat/completions")) return new Response("not found", { status: 404 });
    const body = (await request.json()) as CapturedRequest;
    captured.push(body);
    scenarioTurn += 1;

    // "lone" in projectC: no identity, so the model gets plain text and no tools.
    if (activeScenario === "lone") {
      return streamSse({ content: "lone done" }, "stop");
    }

    if (activeScenario === "frontend") {
      if (scenarioTurn === 1) {
        return streamSse(toolCallDelta("call_1", "mcp__messenger__list_agents", {}), "tool_calls");
      }
      if (scenarioTurn === 2) {
        return streamSse(
          toolCallDelta("call_2", "mcp__messenger__create_thread", {
            topic: "ui-offset",
            participants: ["backend", "qa"],
            body: "Checking 12px offset",
          }),
          "tool_calls",
        );
      }
      return streamSse({ content: "frontend done" }, "stop");
    }

    if (activeScenario === "backend") {
      if (scenarioTurn === 1) {
        return streamSse(
          toolCallDelta("call_3", "mcp__messenger__read_thread", { thread: "ui-offset" }),
          "tool_calls",
        );
      }
      if (scenarioTurn === 2) {
        return streamSse(
          toolCallDelta("call_4", "mcp__messenger__send_message", {
            thread: "ui-offset",
            body: "Verified padding fix",
          }),
          "tool_calls",
        );
      }
      return streamSse({ content: "backend done" }, "stop");
    }

    // "other" in projectB
    if (scenarioTurn === 1) {
      return streamSse(toolCallDelta("call_5", "mcp__messenger__list_agents", {}), "tool_calls");
    }
    if (scenarioTurn === 2) {
      return streamSse(toolCallDelta("call_6", "mcp__messenger__list_threads", {}), "tool_calls");
    }
    return streamSse({ content: "other done" }, "stop");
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

async function runPiSession(
  scenario: "frontend" | "backend" | "other" | "lone",
  cwd: string,
  agentSlug: string | undefined,
  prompt: string,
): Promise<{ readonly code: number; readonly stderr: string; readonly requests: CapturedRequest[] }> {
  activeScenario = scenario;
  scenarioTurn = 0;
  const startIndex = captured.length;
  const proc = Bun.spawn({
    cmd: [
      "pi",
      "--print",
      prompt,
      "--provider",
      "stub",
      "--model",
      "stub-model",
      "--extension",
      BUILT,
      ...(agentSlug === undefined ? [] : ["--messenger-agent", agentSlug]),
      "--no-session",
      "--no-skills",
      "--no-context-files",
      "--approve",
    ],
    cwd,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      PI_MESSENGER_GRACE_MS: "400",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill(), 60_000);
  const [, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  clearTimeout(timer);
  const code = await proc.exited;
  return { code, stderr, requests: captured.slice(startIndex) };
}

function toolResultTexts(requests: readonly CapturedRequest[]): string[] {
  const last = requests[requests.length - 1];
  if (!last) return [];
  return last.messages
    .filter((m) => m.role === "tool")
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
}

async function main(): Promise<number> {
  const port = server.port;
  if (!port) {
    console.error("smoke: stub provider server did not bind a port");
    return 1;
  }
  writeModels(port);

  // Lone wolf without an identity starts nothing: no state dir, no daemon, no messenger tools.
  const lone = await runPiSession("lone", projectC, undefined, "Just looking");
  if (lone.code !== 0) {
    console.error(`smoke: lone exited ${lone.code}\n${lone.stderr.slice(-1500)}`);
    return 1;
  }
  if (existsSync(join(projectC, ".pi"))) {
    console.error("smoke: lone-wolf session created project state");
    return 1;
  }
  const loneToolNames = lone.requests.flatMap((r) =>
    (r.tools ?? []).map((t) => t.function?.name ?? t.name ?? ""),
  );
  if (loneToolNames.some((n) => n.startsWith("mcp__messenger__"))) {
    console.error(`smoke: lone-wolf session saw messenger tools: ${loneToolNames.join(", ")}`);
    return 1;
  }

  const front = await runPiSession("frontend", projectA, "frontend", "Start discussion");
  if (front.code !== 0) {
    console.error(`smoke: frontend exited ${front.code}\n${front.stderr.slice(-1500)}`);
    return 1;
  }
  const frontToolResults = toolResultTexts(front.requests).join("\n");
  if (
    !frontToolResults.includes("@qa (offline, roster)") ||
    !frontToolResults.includes("Created #ui-offset")
  ) {
    console.error(`smoke: unexpected frontend tool results:\n${frontToolResults}`);
    return 1;
  }

  // Run backend within grace period so it adopts the running daemon
  const back = await runPiSession("backend", projectA, "backend", "Check messages");
  if (back.code !== 0) {
    console.error(`smoke: backend exited ${back.code}\n${back.stderr.slice(-1500)}`);
    return 1;
  }
  const backToolResults = toolResultTexts(back.requests).join("\n");
  if (
    !backToolResults.includes("Checking 12px offset") ||
    !backToolResults.includes("Sent #2 to #ui-offset")
  ) {
    console.error(`smoke: unexpected backend tool results:\n${backToolResults}`);
    return 1;
  }

  // projectA's daemon record is checked before projectB's session runs: its grace
  // period may elapse while the projectB session is in flight.
  if (!existsSync(join(stateA, "daemon.json"))) {
    console.error("smoke: project-a has no .pi/messenger/daemon.json while its daemon should run");
    return 1;
  }
  if (readFileSync(join(stateA, ".gitignore"), "utf8") !== "*\n") {
    console.error("smoke: project-a .pi/messenger/.gitignore is not self-ignoring");
    return 1;
  }
  const teamThreadFiles = (stateDir: string): string[] => {
    let names: string[] = [];
    try {
      names = readdirSync(stateDir);
    } catch {
      return [];
    }
    return names
      .filter((entry) => {
        if (entry === "threads") return false;
        try {
          return readdirSync(join(stateDir, entry)).includes("threads.json");
        } catch {
          return false;
        }
      })
      .map((entry) => join(stateDir, entry, "threads.json"));
  };
  // Threads live in per-team folders, never in a flat threads.json.
  if (existsSync(join(stateA, "threads.json"))) {
    console.error("smoke: projectA still has a flat threads.json instead of per-team storage");
    return 1;
  }
  const teamFilesA = teamThreadFiles(stateA);
  if (teamFilesA.length === 0) {
    console.error("smoke: projectA has no per-team threads.json");
    return 1;
  }
  for (const file of teamFilesA) {
    if (!readFileSync(file, "utf8").includes("ui-offset")) {
      console.error("smoke: projectA team threads file is missing the created thread");
      return 1;
    }
  }

  // Run third session in projectB to verify isolation
  const other = await runPiSession("other", projectB, "other", "List agents and threads");
  if (other.code !== 0) {
    console.error(`smoke: other exited ${other.code}\n${other.stderr.slice(-1500)}`);
    return 1;
  }
  const otherToolResults = toolResultTexts(other.requests).join("\n");
  if (otherToolResults.includes("frontend") || otherToolResults.includes("ui-offset")) {
    console.error(`smoke: project isolation leaked into projectB:\n${otherToolResults}`);
    return 1;
  }
  if (!existsSync(join(stateB, "daemon.json"))) {
    console.error("smoke: project-b has no .pi/messenger/daemon.json while its daemon should run");
    return 1;
  }
  if (readFileSync(join(stateB, ".gitignore"), "utf8") !== "*\n") {
    console.error("smoke: project-b .pi/messenger/.gitignore is not self-ignoring");
    return 1;
  }

  // Wait past PI_MESSENGER_GRACE_MS (400ms) and verify each project's daemon exited cleanly.
  await new Promise((r) => setTimeout(r, 900));
  if (existsSync(join(stateA, "daemon.json"))) {
    console.error("smoke: projectA daemon.json still present after last Pi process closed");
    return 1;
  }
  if (existsSync(join(stateB, "daemon.json"))) {
    console.error("smoke: projectB daemon.json still present after last Pi process closed");
    return 1;
  }
  if (readFileSync(join(projectA, ".gitignore"), "utf8") !== "dist/\n") {
    console.error("smoke: projectA root .gitignore was mutated");
    return 1;
  }
  if (existsSync(join(agentDir, "mcp.json"))) {
    console.error("smoke: mcp.json was unexpectedly created");
    return 1;
  }
  if (readFileSync(join(projectA, ".agents", "qa", "AGENTS.md"), "utf8") !== "# QA Persona\n") {
    console.error("smoke: .agents/qa/AGENTS.md was mutated");
    return 1;
  }

  console.log(
    "smoke: ok (4 headless Pi sessions, MCP tools, isolation, lone-wolf inert, zero mcp.json, daemon auto-exit)",
  );
  return 0;
}

try {
  process.exitCode = await main();
} finally {
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
}
