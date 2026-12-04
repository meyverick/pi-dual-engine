import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { normalizeSlug } from "./project.ts";

export const IDENTITY_ENTRY_TYPE = "messenger-identity";

export type IdentityResolutionInput = {
  readonly flagValue?: string | boolean;
  readonly env?: Record<string, string | undefined>;
  readonly argv?: readonly string[];
  readonly branchEntries?: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>;
  readonly sessionName?: string;
};

/**
 * Read `--agent <slug>` or `--agent=<slug>` from argv without calling `pi.registerFlag("agent")`,
 * avoiding flag-ownership conflicts with external persona extensions.
 */
export function parseAgentFromArgv(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg === "--agent") {
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) return next;
    } else if (arg.startsWith("--agent=")) {
      return arg.slice("--agent=".length);
    }
  }
  return undefined;
}

export function extractPersistedIdentity(
  branchEntries: ReturnType<ExtensionContext["sessionManager"]["getBranch"]> | undefined,
): string | undefined {
  if (!branchEntries) return undefined;
  let found: string | undefined;
  for (const entry of branchEntries) {
    if (entry.type === "custom" && entry.customType === IDENTITY_ENTRY_TYPE) {
      const handle = (entry.data as { handle?: unknown } | undefined)?.handle;
      if (typeof handle === "string") {
        found = handle;
      }
    }
  }
  return found;
}

export function resolveRequestedHandle(input: IdentityResolutionInput): {
  readonly handle: string | undefined;
  readonly explicit: boolean;
} {
  const env = input.env ?? process.env;
  const candidates: { readonly raw: string | undefined; readonly explicit: boolean }[] = [
    { raw: typeof input.flagValue === "string" ? input.flagValue : undefined, explicit: true },
    { raw: env.PI_AGENT_SLUG ?? env.PI_MESSENGER_AGENT, explicit: true },
    { raw: parseAgentFromArgv(input.argv ?? process.argv), explicit: true },
    { raw: extractPersistedIdentity(input.branchEntries), explicit: true },
    { raw: input.sessionName, explicit: false },
  ];

  for (const candidate of candidates) {
    if (!candidate.raw) continue;
    const normalized = normalizeSlug(candidate.raw);
    if (normalized) {
      return { handle: normalized, explicit: candidate.explicit };
    }
  }
  return { handle: undefined, explicit: false };
}
