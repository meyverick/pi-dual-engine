import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  BeforeAgentStartEvent,
  ExtensionAPI,
  ExtensionContext,
  ResourcesDiscoverResult,
  SessionBoundaryDraft,
  ToolExecutionEndEvent,
  ToolExecutionStartEvent,
} from "@earendil-works/pi-coding-agent";
import type { PendingNudgeItem } from "./conversations.ts";
import { parseAndValidateAgentFrontmatter } from "./frontmatter.ts";
import { type StartTeamHubOptions, startTeamHub, type TeamHubInstance } from "./hub.ts";
import type { MessageCreatedEvent } from "./mcp.ts";
import { registerTeamMcpServer, type TeamMcpServerHandle } from "./mcp-registration.ts";
import { reconcileProjectSkills, resolvePackageRoot } from "./project-skills.ts";
import {
  type AgentPersona,
  anonymousForeground,
  type ForegroundIdentity,
  isForegroundPersonaSlug,
  resolveAgentResult,
} from "./roster.ts";
import { type PendingNudgeResponse, TeamWorkerClient } from "./worker-client.ts";
import { ENV_HUB_TOKEN, ENV_HUB_URL, ENV_WORKER_AGENT, ENV_WORKER_SESSION_ID } from "./workers.ts";

export const ENV_MAX_AUTO_TURNS = "PI_TEAM_MAX_AUTO_TURNS";
export const DEFAULT_MAX_AUTO_TURNS = 40;
export const TEAM_NUDGE_CUSTOM_TYPE = "team-nudge";
export const TEAM_PERSONA_ENTRY_TYPE = "pi-team.persona";
export const PACKAGED_LEAD_LABEL = "pi-team:personas/lead/AGENTS.md";

export function readRememberedPersonaSlug(
  branchEntries:
    | readonly { readonly type?: unknown; readonly customType?: unknown; readonly data?: unknown }[]
    | undefined,
): string | undefined {
  if (!branchEntries) return undefined;
  let slug: string | undefined;
  for (const entry of branchEntries) {
    if (
      entry &&
      (entry as { type?: unknown }).type === "custom" &&
      (entry as { customType?: unknown }).customType === TEAM_PERSONA_ENTRY_TYPE
    ) {
      const data = (entry as { data?: unknown }).data as { slug?: unknown } | undefined;
      if (data && typeof data.slug === "string" && data.slug.trim().length > 0) {
        slug = data.slug.trim();
      }
    }
  }
  return slug;
}

export function loadPackagedLeadPersona(): AgentPersona | undefined {
  try {
    const packageRoot = resolvePackageRoot();
    const agentsFile = join(packageRoot, "resources", "personas", "lead", "AGENTS.md");
    const rawContent = readFileSync(agentsFile, "utf8");
    const parsed = parseAndValidateAgentFrontmatter(rawContent);
    if (!parsed.ok) return undefined;
    return {
      slug: "lead",
      name: parsed.frontmatter.name,
      role: parsed.frontmatter.description,
      metadata: parsed.frontmatter.metadata,
      agentsFile: PACKAGED_LEAD_LABEL,
      skillsDir: undefined,
      body: parsed.body,
    };
  } catch {
    return undefined;
  }
}

export function formatTeamNudgeText(items: readonly PendingNudgeItem[]): string {
  const summary = items
    .map((item) => {
      const senders = item.senders.map((s) => `@${s}`).join(", ");
      return `#${item.conversation} (${item.unreadCount} unread from ${senders})`;
    })
    .join("; ");
  return `[team] New messages in ${summary}. Use read_messages to read and respond if needed.`;
}

export function formatTeamFooterStatus(state: {
  readonly activeWorkers: number;
  readonly workingWorkers: number;
  readonly unreadTotal: number;
}): string | undefined {
  if (state.activeWorkers === 0 && state.unreadTotal === 0) {
    return undefined;
  }
  const workerLabel = `${state.activeWorkers} ${state.activeWorkers === 1 ? "agent" : "agents"}`;
  const workingPart = state.workingWorkers > 0 ? ` (${state.workingWorkers} working)` : "";
  return `team: ${workerLabel}${workingPart} | ${state.unreadTotal} unread`;
}

export type TeamRuntimeDeps = {
  readonly env?: NodeJS.ProcessEnv;
  readonly maxAutonomousWakeups?: number;
  readonly startHubFn?: (options: StartTeamHubOptions) => Promise<TeamHubInstance>;
  readonly connectWorkerFn?: typeof TeamWorkerClient.connect;
  readonly reconcileSkillsFn?: typeof reconcileProjectSkills;
  readonly writeStderr?: (text: string) => void;
};

export class TeamRuntimeController {
  private readonly pi: ExtensionAPI;
  private readonly env: NodeJS.ProcessEnv;
  private readonly maxAutonomousWakeups: number;
  private readonly startHubFn: (options: StartTeamHubOptions) => Promise<TeamHubInstance>;
  private readonly connectWorkerFn: typeof TeamWorkerClient.connect;
  private readonly reconcileSkillsFn: typeof reconcileProjectSkills;
  private readonly writeStderr: (text: string) => void;

  hub: TeamHubInstance | undefined;
  workerClient: TeamWorkerClient | undefined;
  workerPersona: AgentPersona | undefined;
  foreground: ForegroundIdentity = anonymousForeground();
  sessionCwd: string | undefined;

  private lastCtx: ExtensionContext | undefined;
  private mcpHandle: TeamMcpServerHandle | undefined;
  private workerStartupFailed = false;
  private missingAgentsFileWarned = false;
  private unreadTotal = 0;
  private autonomousCount = 0;
  private wakeupInFlight: Promise<void> | undefined;
  private abortedPaused = false;
  private capWarned = false;

  constructor(pi: ExtensionAPI, deps: TeamRuntimeDeps = {}) {
    this.pi = pi;
    this.env = deps.env ?? process.env;
    this.maxAutonomousWakeups =
      deps.maxAutonomousWakeups ??
      Math.max(1, Number(this.env[ENV_MAX_AUTO_TURNS] ?? DEFAULT_MAX_AUTO_TURNS));
    this.startHubFn = deps.startHubFn ?? startTeamHub;
    this.connectWorkerFn = deps.connectWorkerFn ?? TeamWorkerClient.connect;
    this.reconcileSkillsFn = deps.reconcileSkillsFn ?? reconcileProjectSkills;
    this.writeStderr = deps.writeStderr ?? ((text) => process.stderr.write(text));
  }

  get isWorkerMode(): boolean {
    return Boolean(this.env[ENV_HUB_URL]?.trim());
  }

  get stateSnapshot() {
    return {
      mode: this.isWorkerMode ? ("worker" as const) : ("hub" as const),
      handle: this.isWorkerMode ? this.workerPersona?.slug : this.foreground.handle,
      activeWorkers: this.hub?.workers.activeCount ?? 0,
      unreadTotal: this.unreadTotal,
      autonomousCount: this.autonomousCount,
      abortedPaused: this.abortedPaused,
      mcpRegistered: this.mcpHandle !== undefined,
    };
  }

  private isInteractiveHubUi(ctx: ExtensionContext | undefined = this.lastCtx): boolean {
    return Boolean(ctx?.hasUI && ctx.mode !== "rpc" && !this.isWorkerMode);
  }

  refreshFooter(ctx: ExtensionContext | undefined = this.lastCtx): void {
    if (!ctx || !this.isInteractiveHubUi(ctx)) return;
    if (!this.hub) {
      ctx.ui.setStatus("team", undefined);
      return;
    }
    const snapshots = this.hub.workers.listReadySnapshots();
    const activeWorkers = snapshots.length;
    const workingWorkers = snapshots.filter((s) => s.activity === "working").length;
    this.unreadTotal = this.hub.conversations.getUnreadTotal(this.hub.foregroundHandle);
    ctx.ui.setStatus(
      "team",
      formatTeamFooterStatus({
        activeWorkers,
        workingWorkers,
        unreadTotal: this.unreadTotal,
      }),
    );
  }

  async onSessionStart(ctx: ExtensionContext): Promise<void> {
    this.lastCtx = ctx;
    this.sessionCwd = ctx.cwd;
    this.autonomousCount = 0;
    this.abortedPaused = false;
    this.capWarned = false;
    this.unreadTotal = 0;
    this.workerStartupFailed = false;
    this.missingAgentsFileWarned = false;
    this.foreground = anonymousForeground();

    if (this.isWorkerMode) {
      await this.startWorkerSession(ctx);
      return;
    }

    this.reconcileManagedSkills(ctx);
    const resolved = this.resolveForegroundPersona(ctx);
    if (!resolved.ok) {
      return;
    }
    await this.startHubSession(ctx);
  }

  /** Resolve the foreground persona after reconcile and before the hub starts.
   * Worker mode is handled by the caller. Returns `{ ok: false }` when the launch
   * was rejected (invalid explicit flag) and the hub must not start. */
  private resolveForegroundPersona(ctx: ExtensionContext): { ok: boolean } {
    let explicitFlag = false;
    try {
      explicitFlag = Boolean(this.pi.getFlag("lead"));
    } catch {
      explicitFlag = false;
    }
    const trusted = ctx.isProjectTrusted();
    const branchEntries = ctx.sessionManager.getBranch?.() as
      | readonly { readonly type?: unknown; readonly customType?: unknown; readonly data?: unknown }[]
      | undefined;

    if (explicitFlag) {
      return this.resolveExplicitLead(ctx, trusted);
    }

    const remembered = readRememberedPersonaSlug(branchEntries);
    if (!remembered) {
      this.foreground = anonymousForeground();
      return { ok: true };
    }
    if (!isForegroundPersonaSlug(remembered)) {
      this.warnRememberedInvalid(ctx, remembered, ["Unknown foreground persona '" + remembered + "'"]);
      this.foreground = anonymousForeground();
      return { ok: true };
    }
    if (!trusted) {
      const packaged = loadPackagedLeadPersona();
      if (!packaged) {
        this.warnRememberedInvalid(ctx, remembered, ["Packaged lead persona is unavailable"]);
        this.foreground = anonymousForeground();
        return { ok: true };
      }
      this.foreground = { handle: packaged.slug, role: packaged.role, persona: packaged };
      return { ok: true };
    }
    const result = resolveAgentResult(ctx.cwd, remembered);
    if (result.ok) {
      const persona = result.persona;
      this.foreground = { handle: persona.slug, role: persona.role, persona };
      return { ok: true };
    }
    this.warnRememberedInvalid(ctx, remembered, [...result.errors]);
    this.foreground = anonymousForeground();
    return { ok: true };
  }

  private resolveExplicitLead(ctx: ExtensionContext, trusted: boolean): { ok: boolean } {
    const slug = "lead";
    if (!trusted) {
      const packaged = loadPackagedLeadPersona();
      if (!packaged) {
        this.writeStderr("pi-team: packaged lead persona is unavailable.\n");
        process.exitCode = 1;
        ctx.shutdown?.();
        return { ok: false };
      }
      this.foreground = { handle: packaged.slug, role: packaged.role, persona: packaged };
      this.recordPersonaSlug(ctx, slug);
      return { ok: true };
    }
    const result = resolveAgentResult(ctx.cwd, slug);
    if (result.ok) {
      const persona = result.persona;
      this.foreground = { handle: persona.slug, role: persona.role, persona };
      this.recordPersonaSlug(ctx, slug);
      return { ok: true };
    }
    if (result.reason === "not_found") {
      const packaged = loadPackagedLeadPersona();
      if (!packaged) {
        this.writeStderr("pi-team: packaged lead persona is unavailable.\n");
        process.exitCode = 1;
        ctx.shutdown?.();
        return { ok: false };
      }
      this.foreground = { handle: packaged.slug, role: packaged.role, persona: packaged };
      this.recordPersonaSlug(ctx, slug);
      return { ok: true };
    }
    this.writeStderr(`Invalid lead persona in ${ctx.cwd}: ${result.errors.join("; ")}\n`);
    process.exitCode = 1;
    ctx.shutdown?.();
    return { ok: false };
  }

  private warnRememberedInvalid(ctx: ExtensionContext, slug: string, errors: readonly string[]): void {
    const detail = errors.length > 0 ? ` (${errors.join("; ")})` : "";
    const message = `Persisted lead persona "@${slug}" is unavailable${detail}; running without persona.`;
    if (ctx.hasUI) {
      ctx.ui.notify?.(message, "warning");
    } else {
      this.writeStderr(`pi-team: ${message}\n`);
    }
  }

  private recordPersonaSlug(ctx: ExtensionContext, slug: string): void {
    try {
      const sessionFile = ctx.sessionManager.getSessionFile?.();
      if (!sessionFile) return;
      const branchEntries = ctx.sessionManager.getBranch?.() as
        | readonly { readonly type?: unknown; readonly customType?: unknown; readonly data?: unknown }[]
        | undefined;
      const latest = readRememberedPersonaSlug(branchEntries);
      if (latest === slug) return;
      this.pi.appendEntry(TEAM_PERSONA_ENTRY_TYPE, { slug });
    } catch {
      // Best-effort session memory; a failed record must not fail the launch.
    }
  }

  private reconcileManagedSkills(ctx: ExtensionContext): void {
    try {
      this.reconcileSkillsFn({
        cwd: ctx.cwd,
        trusted: ctx.isProjectTrusted(),
        warn: (message) => this.writeStderr(`${message}\n`),
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.writeStderr(`pi-team: project skill reconciliation failed: ${detail}\n`);
    }
  }

  private async startHubSession(ctx: ExtensionContext): Promise<void> {
    try {
      const hub = await this.startHubFn({
        projectDir: ctx.cwd,
        foreground: this.foreground,
        getMainSessionLineage: () => ({
          sessionFile: ctx.sessionManager.getSessionFile?.(),
          sessionDir: ctx.sessionManager.getSessionDir?.(),
        }),
        onMainMessage: (event) => {
          void this.handleIncomingMessage(event);
        },
        onStateChange: () => {
          this.refreshFooter();
        },
        onUnexpectedWorkerExit: (handle, code, signal, stderr) => {
          this.refreshFooter();
          if (this.isInteractiveHubUi()) {
            const detail = stderr ? ` (${stderr.slice(0, 120)})` : "";
            this.lastCtx?.ui.notify(
              `Worker @${handle} exited unexpectedly (code=${String(code)}, signal=${String(signal)})${detail}`,
              "warning",
            );
          }
        },
      });

      this.hub = hub;
      // Not awaited: registerTeamMcpServer starts the best-effort warm-up
      // internally on the adapter path without holding up session start.
      this.mcpHandle = registerTeamMcpServer(this.pi, {
        url: `${hub.baseUrl}/mcp`,
        headers: {
          Authorization: `Bearer ${hub.token}`,
          "X-Team-Session-Id": hub.mainSessionId,
        },
        description: "Unified team specialist catalog, worker spawning, and async messaging.",
      });
      this.refreshFooter(ctx);
    } catch (error) {
      if (this.isInteractiveHubUi(ctx)) {
        ctx.ui.notify(
          `Team hub unavailable: ${error instanceof Error ? error.message : String(error)}`,
          "warning",
        );
      }
    }
  }

  private async startWorkerSession(ctx: ExtensionContext): Promise<void> {
    const hubUrl = this.env[ENV_HUB_URL]?.trim();
    const token = this.env[ENV_HUB_TOKEN]?.trim();
    const slug = this.env[ENV_WORKER_AGENT]?.trim();
    const sessionId = this.env[ENV_WORKER_SESSION_ID]?.trim();

    if (!hubUrl || !token || !slug || !sessionId) {
      this.workerStartupFailed = true;
      this.writeStderr("Missing required PI_TEAM_* worker handshake environment variables.\n");
      process.exitCode = 1;
      ctx.shutdown?.();
      return;
    }

    const resolved = resolveAgentResult(ctx.cwd, slug);
    if (!resolved.ok) {
      this.workerStartupFailed = true;
      this.writeStderr(`Worker @${slug} failed validation: ${resolved.errors.join("; ")}\n`);
      process.exitCode = 1;
      ctx.shutdown?.();
      return;
    }

    this.workerPersona = resolved.persona;

    try {
      this.workerClient = await this.connectWorkerFn({
        hubUrl,
        token,
        sessionId,
        handle: resolved.persona.slug,
        onMessageCreated: (event) => {
          void this.handleIncomingMessage(event);
        },
        onReconnect: () => {
          void this.sweepPendingNudges();
        },
      });

      this.mcpHandle = registerTeamMcpServer(this.pi, {
        url: `${hubUrl.replace(/\/+$/, "")}/mcp`,
        headers: {
          Authorization: `Bearer ${token}`,
          "X-Team-Session-Id": sessionId,
        },
        description: "Unified team catalog and async peer messaging.",
      });
    } catch (error) {
      this.workerStartupFailed = true;
      this.writeStderr(
        `Worker @${slug} failed to connect to team hub: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
      ctx.shutdown?.();
    }
  }

  onResourcesDiscover(ctx: ExtensionContext): ResourcesDiscoverResult | undefined {
    if (!this.isWorkerMode) {
      const personaSkills = this.foreground.persona?.skillsDir;
      if (personaSkills && ctx.isProjectTrusted()) {
        return { skillPaths: [personaSkills] };
      }
      return undefined;
    }
    if (this.workerStartupFailed) return undefined;
    if (!ctx.isProjectTrusted()) return undefined;

    if (!this.workerPersona) {
      const slug = this.env[ENV_WORKER_AGENT]?.trim();
      if (!slug) return undefined;
      const resolved = resolveAgentResult(ctx.cwd, slug);
      if (!resolved.ok) return undefined;
      this.workerPersona = resolved.persona;
    }

    if (!this.workerPersona.skillsDir) return undefined;
    return {
      skillPaths: [this.workerPersona.skillsDir],
    };
  }

  onBeforeAgentStart(
    event: Pick<BeforeAgentStartEvent, "systemPromptOptions"> & { readonly messageType?: string },
    ctx: ExtensionContext,
  ): void {
    this.lastCtx = ctx;
    if (event.messageType === "user") {
      this.onHumanInput();
    }

    if (!this.isWorkerMode) {
      this.hub?.setMainActivity("working");
      const persona = this.foreground.persona;
      if (persona) {
        const contextFiles = event.systemPromptOptions.contextFiles;
        const targetPath = persona.agentsFile;
        if (!contextFiles.some((file) => file.path === targetPath)) {
          if (targetPath === PACKAGED_LEAD_LABEL) {
            contextFiles.push({ path: targetPath, content: persona.body });
          } else {
            try {
              const rawContent = readFileSync(targetPath, "utf8");
              const parsed = parseAndValidateAgentFrontmatter(rawContent);
              if (parsed.ok) {
                contextFiles.push({ path: targetPath, content: parsed.body });
              }
            } catch {
              // A project persona that disappears mid-session is skipped; resume re-resolves it.
            }
          }
        }
      }
      return;
    }

    if (this.workerStartupFailed || !this.workerPersona) return;
    const agentsFile = this.workerPersona.agentsFile;
    const contextFiles = event.systemPromptOptions.contextFiles;
    if (contextFiles.some((file) => file.path === agentsFile)) return;

    try {
      const rawContent = readFileSync(agentsFile, "utf8");
      const parsed = parseAndValidateAgentFrontmatter(rawContent);
      if (!parsed.ok) {
        if (!this.missingAgentsFileWarned) {
          this.missingAgentsFileWarned = true;
          this.writeStderr(`Invalid AGENTS.md frontmatter in ${agentsFile}: ${parsed.errors.join("; ")}\n`);
        }
        return;
      }
      contextFiles.push({ path: agentsFile, content: parsed.body });
    } catch (error) {
      if (!this.missingAgentsFileWarned) {
        this.missingAgentsFileWarned = true;
        this.writeStderr(
          `Failed to read ${agentsFile}: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    }
  }

  private async fetchPendingNudges(): Promise<PendingNudgeResponse | undefined> {
    if (this.isWorkerMode) {
      if (!this.workerClient) return undefined;
      return this.workerClient.getPendingNudges();
    }
    if (!this.hub) return undefined;
    return this.hub.conversations.getPendingNudges(this.hub.foregroundHandle);
  }

  private async acknowledgeNudges(items: readonly PendingNudgeItem[]): Promise<void> {
    if (items.length === 0) return;
    if (this.isWorkerMode) {
      await this.workerClient?.ackNotified(items);
      return;
    }
    this.hub?.conversations.ackNotified(
      this.hub?.foregroundHandle ?? this.foreground.handle,
      items.map((item) => ({
        conversation: item.conversation,
        latestMessageId: item.latestMessageId,
      })),
    );
  }

  private notifyWakeupCapIfNeeded(ctx: ExtensionContext): void {
    if (!this.capWarned && this.isInteractiveHubUi(ctx)) {
      this.capWarned = true;
      ctx.ui.notify(
        `Autonomous team wakeup cap (${this.maxAutonomousWakeups}) reached. Send a prompt to resume.`,
        "warning",
      );
    }
  }

  async handleIncomingMessage(event: MessageCreatedEvent): Promise<void> {
    this.abortedPaused = false;
    const ctx = this.lastCtx;
    this.refreshFooter(ctx);
    if (!ctx) return;

    const isIdle = typeof ctx.isIdle === "function" ? ctx.isIdle() : true;
    if (!isIdle) {
      if (this.isInteractiveHubUi(ctx)) {
        ctx.ui.notify(`New message in #${event.conversation} from @${event.sender}`, "info");
      }
      return;
    }

    await this.sweepPendingNudges();
  }

  /** Runs at most one wakeup sweep at a time across the push, reconnect, and settle paths. */
  private sweepPendingNudges(): Promise<void> {
    if (this.wakeupInFlight) return this.wakeupInFlight;
    const run = this.deliverPendingNudges().finally(() => {
      if (this.wakeupInFlight === run) this.wakeupInFlight = undefined;
    });
    this.wakeupInFlight = run;
    return run;
  }

  private async deliverPendingNudges(): Promise<void> {
    const ctx = this.lastCtx;
    if (!ctx || this.abortedPaused) return;

    if (this.autonomousCount >= this.maxAutonomousWakeups) {
      this.notifyWakeupCapIfNeeded(ctx);
      return;
    }

    try {
      const pending = await this.fetchPendingNudges();
      if (!pending) return;
      this.unreadTotal = pending.unreadTotal;
      this.refreshFooter(ctx);
      if (pending.items.length === 0) return;

      this.pi.sendMessage(
        {
          customType: TEAM_NUDGE_CUSTOM_TYPE,
          content: formatTeamNudgeText(pending.items),
          display: true,
          details: { items: pending.items },
        },
        {
          triggerTurn: true,
          deliverAs: "followUp",
        },
      );
      this.autonomousCount += 1;
      await this.acknowledgeNudges(pending.items);
    } catch {
      // Best-effort wakeup; an unacknowledged nudge is retried by the next sweep.
    }
  }

  async onAgentBeforeSettle(
    entries: readonly SessionBoundaryDraft[],
    ctx: ExtensionContext,
  ): Promise<{ entries: SessionBoundaryDraft[]; continue: true } | undefined> {
    this.lastCtx = ctx;
    if (this.abortedPaused) return undefined;

    if (this.autonomousCount >= this.maxAutonomousWakeups) {
      this.notifyWakeupCapIfNeeded(ctx);
      return undefined;
    }

    try {
      const pending = await this.fetchPendingNudges();
      if (!pending) return undefined;
      this.unreadTotal = pending.unreadTotal;
      this.refreshFooter(ctx);
      if (pending.items.length === 0) return undefined;

      await this.acknowledgeNudges(pending.items);
      this.autonomousCount += 1;
      return {
        entries: [
          ...entries,
          {
            type: "custom_message",
            customType: TEAM_NUDGE_CUSTOM_TYPE,
            content: formatTeamNudgeText(pending.items),
            display: true,
            details: { items: pending.items },
          },
        ],
        continue: true,
      };
    } catch {
      return undefined;
    }
  }

  onHumanInput(): void {
    this.autonomousCount = 0;
    this.abortedPaused = false;
    this.capWarned = false;
  }

  onAgentSettled(aborted: boolean, ctx: ExtensionContext): void {
    this.lastCtx = ctx;
    this.hub?.setMainActivity("idle");
    if (aborted) {
      this.abortedPaused = true;
    }
    this.refreshFooter(ctx);
    void this.sweepPendingNudges();
  }

  onToolExecutionStart(event: Pick<ToolExecutionStartEvent, "toolCallId" | "toolName" | "args">): void {
    if (this.isWorkerMode || !this.hub) return;
    this.hub.actionLog.recordToolStart({
      agent: this.hub.foregroundHandle,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      args: event.args,
    });
  }

  onToolExecutionEnd(
    event: Pick<ToolExecutionEndEvent, "toolCallId" | "toolName" | "isError" | "durationMs">,
  ): void {
    if (this.isWorkerMode || !this.hub) return;
    this.hub.actionLog.recordToolEnd({
      agent: this.hub.foregroundHandle,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      isError: event.isError,
      durationMs: event.durationMs,
    });
  }

  async onSessionShutdown(ctx: ExtensionContext): Promise<void> {
    const mcpHandle = this.mcpHandle;
    this.mcpHandle = undefined;
    if (mcpHandle) {
      // Disposes the adapter registration or unregisters the fallback; also
      // clears any pending warm-up timer. Tolerates an already disposed handle.
      await mcpHandle.dispose();
    }

    if (this.isInteractiveHubUi(ctx)) {
      ctx.ui.setStatus("team", undefined);
    }

    const wc = this.workerClient;
    this.workerClient = undefined;
    wc?.close();

    const hub = this.hub;
    this.hub = undefined;
    this.workerPersona = undefined;
    this.lastCtx = undefined;
    if (hub) {
      await hub.close();
    }
  }
}
