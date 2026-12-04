import type { ExtensionContext, SessionStartEvent } from "@earendil-works/pi-coding-agent";

export const TEAM_AGENT_ENTRY_TYPE = "team-agent";

export type PersistedAgentState = {
  readonly found: boolean;
  readonly slug: string | null;
};

export type TargetSlugResolution = {
  readonly slug: string | null;
  readonly source: "cli" | "persisted" | "none";
};

export function readPersistedAgentEntry(
  branchEntries: ReturnType<ExtensionContext["sessionManager"]["getBranch"]> | undefined,
): PersistedAgentState {
  if (!branchEntries) return { found: false, slug: null };
  let found = false;
  let slug: string | null = null;
  for (const entry of branchEntries) {
    if (entry.type === "custom" && entry.customType === TEAM_AGENT_ENTRY_TYPE) {
      const data = entry.data as { slug?: unknown } | undefined;
      if (typeof data?.slug === "string") {
        found = true;
        slug = data.slug;
      } else if (data?.slug === null) {
        found = true;
        slug = null;
      }
    }
  }
  return { found, slug };
}

/**
 * Resolve which agent slug should be active for a session start/reload.
 * - On initial `"startup"`, CLI `--agent` takes precedence over persisted branch state.
 * - On `"reload" | "resume" | "fork" | "new"`, persisted branch entries override the preserved CLI flag
 *   so `/agent <slug>` and `/agent off` survive `/reload`.
 */
export function resolveTargetSlug(input: {
  readonly reason: SessionStartEvent["reason"];
  readonly flagValue: string | boolean | undefined;
  readonly branchEntries: ReturnType<ExtensionContext["sessionManager"]["getBranch"]> | undefined;
}): TargetSlugResolution {
  const cliSlug =
    typeof input.flagValue === "string" && input.flagValue.trim() ? input.flagValue.trim() : null;
  const persisted = readPersistedAgentEntry(input.branchEntries);

  if (input.reason === "startup") {
    if (cliSlug !== null) return { slug: cliSlug, source: "cli" };
    if (persisted.found) return { slug: persisted.slug, source: "persisted" };
    return { slug: null, source: "none" };
  }

  if (persisted.found) return { slug: persisted.slug, source: "persisted" };
  if (cliSlug !== null) return { slug: cliSlug, source: "cli" };
  return { slug: null, source: "none" };
}
