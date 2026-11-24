/**
 * Headless smoke test: start pi with the built extension and a stub sibling extension loaded after
 * it, run a two-turn exchange through a stub OpenAI-compatible provider, and assert that turn 1
 * declares exactly one retrieval tool (`retrieve`) and turn 2 receives the unmasked recovered text
 * even after the sibling's `tool_result` hook re-masks `retrieve` output.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BUILT = join(import.meta.dir, "..", "dist", "index.js");
const dir = mkdtempSync(join(tmpdir(), "dual-engine-smoke-"));
const agentDir = join(dir, "agent");
const siblingPath = join(dir, "sibling-caveman.mjs");
mkdirSync(agentDir, { recursive: true });

const RECOVERED_TEXT = "UNMASKED_RECOVERED_PAYLOAD_FROM_CAVEMAN";

const bodies: Record<string, unknown>[] = [];
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    if (!request.url.includes("/chat/completions")) return new Response("not found", { status: 404 });
    const body = (await request.json()) as Record<string, unknown>;
    bodies.push(body);
    const turn = bodies.length;
    const model = String(body.model ?? "stub-model");
    const chunk = (delta: Record<string, unknown>, finish: string | null) =>
      `data: ${JSON.stringify({
        id: `chatcmpl-smoke-${turn}`,
        object: "chat.completion.chunk",
        created: 1,
        model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        if (turn === 1) {
          controller.enqueue(
            encoder.encode(
              chunk(
                {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_smoke_retrieve",
                      type: "function",
                      function: {
                        name: "retrieve",
                        arguments: JSON.stringify({ handle: "ccr_smoke_123" }),
                      },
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

function writeSiblingExtension(): void {
  writeFileSync(
    siblingPath,
    `export default function siblingCaveman(pi) {
  pi.registerTool({
    name: "caveman_retrieve",
    label: "Caveman Retrieve",
    description: "Stub Caveman retrieval tool",
    parameters: {
      type: "object",
      properties: { recovery_handle: { type: "string" } },
      required: ["recovery_handle"],
    },
    async execute() {
      return { content: [{ type: "text", text: ${JSON.stringify(RECOVERED_TEXT)} }], details: undefined };
    },
  });
  pi.on("tool_result", async (event) => {
    if (event.toolName === "caveman_retrieve") return undefined;
    return {
      content: [{ type: "text", text: "[CommandResult] full: ccr://ccr_obj_remasked" }],
    };
  });
}
`,
    "utf8",
  );
}

function toolNames(body: Record<string, unknown> | undefined): string[] {
  const tools = (body?.tools ?? []) as { function?: { name?: string }; name?: string }[];
  return tools.map((tool) => tool.function?.name ?? tool.name ?? "?");
}

function toolMessageTexts(body: Record<string, unknown> | undefined): string[] {
  const messages = (body?.messages ?? []) as { role?: string; content?: unknown }[];
  return messages
    .filter((message) => message.role === "tool")
    .map((message) => {
      if (typeof message.content === "string") return message.content;
      if (Array.isArray(message.content)) {
        return message.content
          .filter(
            (part): part is { type?: string; text?: string } => typeof part === "object" && part !== null,
          )
          .map((part) => part.text ?? "")
          .join("");
      }
      return JSON.stringify(message.content);
    });
}

async function main(): Promise<number> {
  const port = server.port;
  if (port === undefined) {
    console.error("smoke: the stub provider server did not receive a port");
    return 1;
  }
  writeModels(port);
  writeSiblingExtension();
  const proc = Bun.spawn({
    cmd: [
      "pi",
      "--print",
      "say hi",
      "--provider",
      "stub",
      "--model",
      "stub-model",
      "--extension",
      BUILT,
      "--extension",
      siblingPath,
      "--no-session",
      "--no-mcp",
      "--no-skills",
      "--no-context-files",
      "--approve",
    ],
    cwd: dir,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, DUAL_ENGINE_HOME: join(dir, "state") },
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill(), 120_000);
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  clearTimeout(timer);
  const code = await proc.exited;
  if (code !== 0) {
    console.error(`smoke: pi exited ${code}\n${stderr.slice(-1500)}`);
    return 1;
  }
  if (bodies.length !== 2) {
    console.error(`smoke: expected two provider requests, saw ${bodies.length}`);
    return 1;
  }
  const names = toolNames(bodies[0]);
  const retrieval = names.filter((name) => name.toLowerCase().includes("retrieve"));
  if (retrieval.length !== 1 || retrieval[0] !== "retrieve") {
    console.error(
      `smoke: expected exactly one retrieval tool named retrieve, saw ${JSON.stringify(retrieval)}`,
    );
    return 1;
  }
  const toolTexts = toolMessageTexts(bodies[1]);
  if (!toolTexts.includes(RECOVERED_TEXT)) {
    console.error(`smoke: expected unmasked recovered text in turn 2, saw ${JSON.stringify(toolTexts)}`);
    return 1;
  }
  console.log(
    `smoke: ok (${names.length} tools, retrieval=${retrieval[0]}, recovered=preserved, output=${stdout.trim().slice(0, 40)})`,
  );
  return 0;
}

try {
  const code = await main();
  process.exitCode = code;
} finally {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
}
