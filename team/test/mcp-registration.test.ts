import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  MCP_RUNTIME_REGISTER_EVENT,
  MCP_RUNTIME_TOOL_CALL_EVENT,
  registerTeamMcpServer,
  type TeamMcpRegistrationPi,
} from "../src/mcp-registration.ts";

const CONFIG = {
  url: "http://127.0.0.1:1234/mcp",
  headers: { Authorization: "Bearer tok", "X-Team-Session-Id": "sess-1" },
  description: "Unified team catalog.",
};

type RegisterBehavior = "ok" | "ok:false" | "no-answer" | "throw";
type WarmupBehavior = "ok" | "ok:false" | "reject" | "missing" | "never" | "throw";

interface Emitted {
  channel: string;
  data: Record<string, unknown>;
}

function makeFakePi(options: { register?: RegisterBehavior; warmup?: WarmupBehavior } = {}) {
  const emitted: Emitted[] = [];
  const registered: { name: string; config: Record<string, unknown> }[] = [];
  const unregistered: string[] = [];
  let adapterDisposeCount = 0;
  let adapterDisposeThrows = false;

  const pi = {
    events: {
      emit(channel: string, data: Record<string, unknown>) {
        emitted.push({ channel, data });
        if (channel === MCP_RUNTIME_REGISTER_EVENT) {
          const behavior = options.register ?? "no-answer";
          if (behavior === "throw") throw new Error("register emit exploded");
          if (behavior === "ok") {
            data.result = {
              ok: true,
              registration: {
                dispose: async () => {
                  adapterDisposeCount += 1;
                  if (adapterDisposeThrows) throw new Error("already disposed");
                },
              },
            };
          } else if (behavior === "ok:false") {
            data.result = { ok: false, error: new Error("collision") };
          }
          return;
        }
        if (channel === MCP_RUNTIME_TOOL_CALL_EVENT) {
          const behavior = options.warmup ?? "ok";
          if (behavior === "throw") throw new Error("warm-up emit exploded");
          if (behavior === "ok") {
            data.result = Promise.resolve({ ok: true, result: { content: [] } });
          } else if (behavior === "ok:false") {
            data.result = Promise.resolve({ ok: false, error: new Error("tool failed") });
          } else if (behavior === "reject") {
            data.result = Promise.reject(new Error("tool rejected"));
          } else if (behavior === "never") {
            data.result = new Promise(() => {});
          }
          // "missing": leave `result` unset, as an adapter that never answers would.
        }
      },
      on() {
        return () => {};
      },
    },
    registerMcpServer(name: string, config: Record<string, unknown>) {
      registered.push({ name, config });
    },
    unregisterMcpServer(name: string) {
      unregistered.push(name);
    },
  } as unknown as TeamMcpRegistrationPi;

  return {
    pi,
    emitted,
    registered,
    unregistered,
    get adapterDisposeCount() {
      return adapterDisposeCount;
    },
    setAdapterDisposeThrows(value: boolean) {
      adapterDisposeThrows = value;
    },
  };
}

function toolCallEmissions(emitted: readonly Emitted[]): Emitted[] {
  return emitted.filter((entry) => entry.channel === MCP_RUNTIME_TOOL_CALL_EVENT);
}

describe("registerTeamMcpServer (adapter-first, Pi-API fallback)", () => {
  test("adapter answers ok: no exposure/lifecycle sent, no fallback, dispose disposes the adapter registration once", async () => {
    const fake = makeFakePi({ register: "ok", warmup: "ok" });
    const handle = registerTeamMcpServer(fake.pi, CONFIG);

    expect(handle.viaAdapter).toBe(true);
    expect(fake.registered).toHaveLength(0);

    const registerEmission = fake.emitted.find((e) => e.channel === MCP_RUNTIME_REGISTER_EVENT);
    expect(registerEmission?.data.version).toBe(1);
    expect(registerEmission?.data.name).toBe("team");
    expect(registerEmission?.data.definition).toEqual({
      url: CONFIG.url,
      headers: CONFIG.headers,
      description: CONFIG.description,
    });
    const definition = registerEmission?.data.definition as Record<string, unknown>;
    expect("exposure" in definition).toBe(false);
    expect("lifecycle" in definition).toBe(false);

    // Warm-up is a single list_agents call on the adapter path.
    expect(handle.warmup).toBeDefined();
    await handle.warmup;
    const warmups = toolCallEmissions(fake.emitted);
    expect(warmups).toHaveLength(1);
    expect(warmups[0]?.data).toMatchObject({ version: 1, server: "team", tool: "list_agents", args: {} });

    await handle.dispose();
    expect(fake.adapterDisposeCount).toBe(1);
    expect(fake.unregistered).toHaveLength(0);

    // Idempotent: a second dispose tolerates the already-disposed registration.
    await handle.dispose();
    expect(fake.adapterDisposeCount).toBe(1);
  });

  test("adapter answers ok:false: falls back to Pi registration with exposure direct and makes no warm-up call", async () => {
    const fake = makeFakePi({ register: "ok:false" });
    const handle = registerTeamMcpServer(fake.pi, CONFIG);

    expect(handle.viaAdapter).toBe(false);
    expect(handle.warmup).toBeUndefined();
    expect(fake.registered).toEqual([
      {
        name: "team",
        config: {
          url: CONFIG.url,
          headers: CONFIG.headers,
          exposure: "direct",
          description: CONFIG.description,
        },
      },
    ]);
    expect(toolCallEmissions(fake.emitted)).toHaveLength(0);

    await handle.dispose();
    expect(fake.unregistered).toEqual(["team"]);
    await handle.dispose();
    expect(fake.unregistered).toEqual(["team"]);
  });

  test("no adapter answer: falls back to Pi registration with exposure direct and makes no warm-up call", async () => {
    const fake = makeFakePi({ register: "no-answer" });
    const handle = registerTeamMcpServer(fake.pi, CONFIG);

    expect(handle.viaAdapter).toBe(false);
    expect(handle.warmup).toBeUndefined();
    expect(fake.registered).toHaveLength(1);
    expect(fake.registered[0]?.config.exposure).toBe("direct");
    expect(toolCallEmissions(fake.emitted)).toHaveLength(0);

    await handle.dispose();
    expect(fake.unregistered).toEqual(["team"]);
  });

  test("register emit throws: falls back to Pi registration", async () => {
    const fake = makeFakePi({ register: "throw" });
    const handle = registerTeamMcpServer(fake.pi, CONFIG);

    expect(handle.viaAdapter).toBe(false);
    expect(fake.registered).toHaveLength(1);
    expect(fake.registered[0]?.config.exposure).toBe("direct");
    expect(toolCallEmissions(fake.emitted)).toHaveLength(0);
  });

  test("no event bus at all (existing fake Pi shape): falls back to Pi registration", async () => {
    const registered: { name: string; config: Record<string, unknown> }[] = [];
    const pi = {
      registerMcpServer(name: string, config: Record<string, unknown>) {
        registered.push({ name, config });
      },
      unregisterMcpServer() {},
    } as unknown as ExtensionAPI;
    const handle = registerTeamMcpServer(pi as unknown as TeamMcpRegistrationPi, CONFIG);
    expect(handle.viaAdapter).toBe(false);
    expect(registered).toHaveLength(1);
    await handle.dispose();
  });

  test("dispose tolerates an adapter registration whose dispose throws", async () => {
    const fake = makeFakePi({ register: "ok", warmup: "ok" });
    fake.setAdapterDisposeThrows(true);
    const handle = registerTeamMcpServer(fake.pi, CONFIG);
    await expect(handle.dispose()).resolves.toBeUndefined();
    await expect(handle.dispose()).resolves.toBeUndefined();
  });
});

describe("registerTeamMcpServer warm-up (best-effort, silent, bounded)", () => {
  test("warm-up rejection is silent and never rejects", async () => {
    const fake = makeFakePi({ register: "ok", warmup: "reject" });
    const handle = registerTeamMcpServer(fake.pi, CONFIG);
    await expect(handle.warmup).resolves.toBeUndefined();
    expect(handle.viaAdapter).toBe(true);
    await handle.dispose();
  });

  test("warm-up ok:false is silent and never rejects", async () => {
    const fake = makeFakePi({ register: "ok", warmup: "ok:false" });
    const handle = registerTeamMcpServer(fake.pi, CONFIG);
    await expect(handle.warmup).resolves.toBeUndefined();
    await handle.dispose();
  });

  test("warm-up with no result promise is silent and never rejects", async () => {
    const fake = makeFakePi({ register: "ok", warmup: "missing" });
    const handle = registerTeamMcpServer(fake.pi, CONFIG);
    await expect(handle.warmup).resolves.toBeUndefined();
    expect(toolCallEmissions(fake.emitted)).toHaveLength(1);
    await handle.dispose();
  });

  test("warm-up emit throwing is silent and never rejects", async () => {
    const fake = makeFakePi({ register: "ok", warmup: "throw" });
    const handle = registerTeamMcpServer(fake.pi, CONFIG);
    await expect(handle.warmup).resolves.toBeUndefined();
    await handle.dispose();
  });

  test("slow warm-up is bounded by the timeout and resolves silently", async () => {
    const fake = makeFakePi({ register: "ok", warmup: "never" });
    const handle = registerTeamMcpServer(fake.pi, { ...CONFIG, warmupTimeoutMs: 20 });
    const started = Date.now();
    await expect(handle.warmup).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1000);
    await handle.dispose();
  });

  test("dispose settles a pending warm-up promptly (timer cleared on shutdown, not waited out)", async () => {
    const fake = makeFakePi({ register: "ok", warmup: "never" });
    const handle = registerTeamMcpServer(fake.pi, { ...CONFIG, warmupTimeoutMs: 60_000 });
    const warmup = handle.warmup;
    if (!warmup) throw new Error("expected a warm-up promise on the adapter path");
    await handle.dispose();
    const outcome = await Promise.race([
      warmup.then(() => "settled" as const),
      new Promise<string>((resolve) => setTimeout(() => resolve("still-pending"), 100)),
    ]);
    expect(outcome).toBe("settled");
    expect(fake.adapterDisposeCount).toBe(1);
  });

  test("no warm-up is emitted on the fallback path", async () => {
    const fake = makeFakePi({ register: "no-answer", warmup: "ok" });
    const handle = registerTeamMcpServer(fake.pi, CONFIG);
    expect(handle.warmup).toBeUndefined();
    expect(toolCallEmissions(fake.emitted)).toHaveLength(0);
    await handle.dispose();
  });
});
