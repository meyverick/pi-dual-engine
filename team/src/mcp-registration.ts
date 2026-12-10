/**
 * Session-scoped registration of the unified `team` MCP server.
 *
 * Prefers the pi-mcp-adapter's runtime-register event (no `exposure` or
 * `lifecycle`, so the adapter prints no "ignored settings" warning) and
 * warms the connection with one best-effort `list_agents` call so the
 * server's tools are known before the first model turn. When no adapter
 * answers — or it rejects the registration — falls back to Pi's
 * `registerMcpServer` with `exposure: "direct"`, exactly as before.
 *
 * Only the adapter's versioned event names are used; there is no runtime
 * dependency on the adapter package.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const TEAM_MCP_SERVER_NAME = "team";
export const MCP_RUNTIME_REGISTER_EVENT = "pi-mcp-adapter:runtime-register:v1";
export const MCP_RUNTIME_TOOL_CALL_EVENT = "pi-mcp-adapter:runtime-tool-call:v1";
export const TEAM_MCP_WARMUP_TIMEOUT_MS = 3000;

export interface TeamMcpServerConfig {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly description: string;
  /** Bounded wait for the warm-up call. Defaults to {@link TEAM_MCP_WARMUP_TIMEOUT_MS}. */
  readonly warmupTimeoutMs?: number;
}

export interface TeamMcpServerHandle {
  /** True when the adapter owns the registration; false on the Pi-API fallback. */
  readonly viaAdapter: boolean;
  /**
   * Best-effort warm-up on the adapter path only. Never rejects — every
   * failure, `ok: false`, missing result, and timeout resolves silently.
   * Undefined on the fallback path, where no warm-up call is made.
   */
  readonly warmup: Promise<void> | undefined;
  /** Remove the registration. Idempotent and never rejects. */
  dispose(): Promise<void>;
}

/** The slice of the Pi extension API this helper needs (keeps unit tests adapter-free). */
export type TeamMcpRegistrationPi = Pick<
  ExtensionAPI,
  "events" | "registerMcpServer" | "unregisterMcpServer"
>;

interface RuntimeRegistration {
  dispose(): Promise<void>;
}

interface RuntimeRegisterRequest {
  version: 1;
  name: string;
  definition: { url: string; headers: Record<string, string>; description: string };
  result?: { ok: true; registration: RuntimeRegistration } | { ok: false; error: Error | string };
}

interface RuntimeToolCallResult {
  ok: boolean;
  result?: unknown;
  error?: Error | string;
}

interface RuntimeToolCallRequest {
  version: 1;
  server: string;
  tool: string;
  args: Record<string, unknown>;
  result?: Promise<RuntimeToolCallResult>;
}

/**
 * Register the `team` MCP server for this session, adapter-first with a
 * Pi-API fallback. The warm-up is started (adapter path only) but never
 * awaited here, so a slow adapter cannot hold up session start.
 */
export function registerTeamMcpServer(
  pi: TeamMcpRegistrationPi,
  config: TeamMcpServerConfig,
): TeamMcpServerHandle {
  let viaAdapter = false;
  let adapterRegistration: RuntimeRegistration | undefined;
  let disposePromise: Promise<void> | undefined;
  let warmupTimer: ReturnType<typeof setTimeout> | undefined;
  let settleWarmup: (() => void) | undefined;

  const clearWarmupTimer = (): void => {
    if (warmupTimer !== undefined) {
      clearTimeout(warmupTimer);
      warmupTimer = undefined;
    }
  };

  const startWarmup = (): Promise<void> =>
    new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearWarmupTimer();
        resolve();
      };
      settleWarmup = finish;

      let request: RuntimeToolCallRequest;
      try {
        request = {
          version: 1,
          server: TEAM_MCP_SERVER_NAME,
          tool: "list_agents",
          args: {},
        };
        pi.events?.emit(MCP_RUNTIME_TOOL_CALL_EVENT, request);
      } catch {
        finish();
        return;
      }

      const result = request.result;
      if (!result || typeof result.then !== "function") {
        finish();
        return;
      }

      const timeoutMs = config.warmupTimeoutMs ?? TEAM_MCP_WARMUP_TIMEOUT_MS;
      warmupTimer = setTimeout(finish, timeoutMs);
      // The warm-up must never keep the process alive on its own; dispose clears it.
      warmupTimer.unref?.();

      // `ok: false`, a rejection, and a late settlement after timeout/dispose
      // are all silent: the warm-up promise resolves either way and the
      // handlers here keep a late rejection from going unhandled.
      result.then(
        () => finish(),
        () => finish(),
      );
    });

  try {
    const request: RuntimeRegisterRequest = {
      version: 1,
      name: TEAM_MCP_SERVER_NAME,
      definition: {
        url: config.url,
        headers: config.headers,
        description: config.description,
      },
    };
    pi.events?.emit(MCP_RUNTIME_REGISTER_EVENT, request);
    if (request.result?.ok === true) {
      viaAdapter = true;
      adapterRegistration = request.result.registration;
    }
  } catch {
    // A throwing emit is treated like no answer; the fallback below reports
    // any real registration conflict through Pi's own path.
    viaAdapter = false;
    adapterRegistration = undefined;
  }

  if (!viaAdapter) {
    pi.registerMcpServer(TEAM_MCP_SERVER_NAME, {
      url: config.url,
      headers: config.headers,
      exposure: "direct",
      description: config.description,
    });
  }

  const warmup = viaAdapter ? startWarmup() : undefined;

  const dispose = (): Promise<void> => {
    if (disposePromise) return disposePromise;
    // Clear/settle any pending warm-up first so its timer cannot outlive the session.
    settleWarmup?.();
    clearWarmupTimer();
    disposePromise = (async () => {
      try {
        if (viaAdapter) {
          await adapterRegistration?.dispose();
        } else {
          pi.unregisterMcpServer(TEAM_MCP_SERVER_NAME);
        }
      } catch {
        // Tolerate an already disposed/unregistered server.
      } finally {
        adapterRegistration = undefined;
      }
    })();
    return disposePromise;
  };

  return { viaAdapter, warmup, dispose };
}
