import type { ExtensionAPI, ExtensionContext, SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import { ensureDaemon } from "./client/launcher.ts";
import {
  MessengerSessionClient,
  type RegisterResponse,
  SessionRegistrationError,
} from "./client/session-client.ts";
import type { SseEvent } from "./daemon/registry.ts";
import { resolveRequestedHandle } from "./identity.ts";
import { canonicalizeCwd, resolveMessengerHome } from "./project.ts";
import type { PendingNudgeItem } from "./types.ts";
import { NUDGE_CUSTOM_TYPE, formatNudgeText, notifyBusyToast, updateFooterStatus } from "./ui.ts";

export type MessengerRuntimeDeps = {
  readonly homeDir?: string;
  readonly maxAutonomousWakeups?: number;
  readonly ensureDaemonFn?: typeof ensureDaemon;
  readonly connectClientFn?: typeof MessengerSessionClient.connect;
};

export class MessengerController {
  private readonly pi: ExtensionAPI;
  private readonly deps: MessengerRuntimeDeps;
  private readonly maxAutonomousWakeups: number;

  client: MessengerSessionClient | undefined;
  private lastCtx: ExtensionContext | undefined;
  private pendingExternalHandle: string | undefined;
  private readonly refusedHandles = new Set<string>();
  private onlinePeers = 1;
  private unreadTotal = 0;
  private autonomousCount = 0;
  private abortedPaused = false;
  private capWarned = false;
  private mcpRegistered = false;
  private reconnecting = false;
  private startupNudgeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(pi: ExtensionAPI, deps: MessengerRuntimeDeps = {}) {
    this.pi = pi;
    this.deps = deps;
    this.maxAutonomousWakeups =
      deps.maxAutonomousWakeups ?? Math.max(1, Number(process.env.PI_MESSENGER_MAX_AUTO_TURNS ?? 10));
  }

  get stateSnapshot() {
    return {
      handle: this.client?.handle,
      onlinePeers: this.onlinePeers,
      unreadTotal: this.unreadTotal,
      autonomousCount: this.autonomousCount,
      abortedPaused: this.abortedPaused,
      mcpRegistered: this.mcpRegistered,
    };
  }

  private refreshFooter(ctx: ExtensionContext | undefined = this.lastCtx): void {
    if (!ctx) return;
    updateFooterStatus(ctx, {
      handle: this.client?.handle,
      onlinePeers: this.onlinePeers,
      unreadTotal: this.unreadTotal,
    });
  }

  private async triggerOfflineOrIdleNudge(
    ctx: ExtensionContext,
    mode: "notified" | "offline",
  ): Promise<void> {
    if (!this.client) return;
    if (this.abortedPaused) return;
    if (this.autonomousCount >= this.maxAutonomousWakeups) {
      if (!this.capWarned && ctx.hasUI) {
        this.capWarned = true;
        ctx.ui.notify(
          `Autonomous messenger wakeup cap (${this.maxAutonomousWakeups}) reached. Send a prompt to resume.`,
          "warning",
        );
      }
      return;
    }

    const pending = await this.client.getPendingNudges(mode);
    this.unreadTotal = pending.unreadTotal;
    this.onlinePeers = pending.onlinePeers;
    this.refreshFooter(ctx);
    if (pending.items.length === 0) return;

    await this.client.ackNotified(pending.items);
    this.autonomousCount += 1;
    this.sendNudgeCustomMessage(pending.items, true);
  }

  private sendNudgeCustomMessage(items: readonly PendingNudgeItem[], triggerTurn: boolean): void {
    this.pi.sendMessage(
      {
        customType: NUDGE_CUSTOM_TYPE,
        content: formatNudgeText(items),
        display: true,
        details: { items },
      },
      {
        triggerTurn,
        deliverAs: "followUp",
      },
    );
  }

  async checkOfflineUnread(ctx: ExtensionContext): Promise<void> {
    await this.triggerOfflineOrIdleNudge(ctx, "offline");
  }

  private async connectWithRetry(
    homeDir: string,
    projectCwd: string,
    ctx: ExtensionContext,
    requestedHandle: string | undefined,
  ): Promise<{ readonly client: MessengerSessionClient; readonly registration: RegisterResponse }> {
    const daemonFn = this.deps.ensureDaemonFn ?? ensureDaemon;
    const connectFn = this.deps.connectClientFn ?? MessengerSessionClient.connect;
    const connectOnce = async () => {
      const info = await daemonFn({ homeDir, projectCwd });
      return connectFn(info, {
        pid: process.pid,
        cwd: ctx.cwd,
        requestedHandle,
        piSessionId: ctx.sessionManager.getSessionId(),
        handlers: {
          onEvent: (event) => void this.handleSseEvent(event),
          onDisconnect: () => void this.handleDisconnect(),
        },
      });
    };

    try {
      return await connectOnce();
    } catch (error) {
      // Daemon may have just begun exiting at the end of its grace period (HTTP 503); retry once.
      if (error instanceof SessionRegistrationError && error.status === 503) {
        return connectOnce();
      }
      throw error;
    }
  }

  async onSessionStart(ctx: ExtensionContext): Promise<void> {
    this.lastCtx = ctx;
    this.autonomousCount = 0;
    this.abortedPaused = false;
    this.capWarned = false;

    const { handle } = resolveRequestedHandle({
      flagValue: this.pi.getFlag("messenger-agent"),
      branchEntries: ctx.sessionManager.getBranch(),
    });
    const pending = this.pendingExternalHandle;
    this.pendingExternalHandle = undefined;
    const effectiveHandle = handle ?? pending;
    if (!effectiveHandle) {
      // Lone wolf: no agent identity, no messenger.
      return;
    }

    try {
      const projectCwd = canonicalizeCwd(ctx.cwd);
      const homeDir = resolveMessengerHome(projectCwd, this.deps.homeDir);
      const { client, registration } = await this.connectWithRetry(homeDir, projectCwd, ctx, effectiveHandle);
      this.applyRegistration(client, registration, ctx);
      this.scheduleStartupNudge(ctx);
    } catch (error) {
      if (ctx.hasUI) {
        ctx.ui.notify(
          `Messenger unavailable: ${error instanceof Error ? error.message : String(error)}`,
          "warning",
        );
      }
    }
  }

  private applyRegistration(
    client: MessengerSessionClient,
    reg: RegisterResponse,
    ctx: ExtensionContext,
  ): void {
    this.client = client;
    this.onlinePeers = reg.onlinePeers;
    this.unreadTotal = reg.unreadTotal;

    if (reg.conflict && reg.conflictHandle && ctx.hasUI) {
      ctx.ui.notify(
        `Agent "@${reg.conflictHandle}" is already online in this project; connected as "@${reg.handle}".`,
        "warning",
      );
    }

    this.pi.registerMcpServer("messenger", {
      url: `http://127.0.0.1:${client.info.port}/mcp`,
      headers: {
        Authorization: `Bearer ${client.info.token}`,
        "X-Messenger-Session-Id": client.sessionId,
      },
      exposure: "direct",
      description: "Project-scoped inter-agent messenger for threaded discussions.",
    });
    this.mcpRegistered = true;
    this.refreshFooter(ctx);
  }

  async handleSseEvent(event: SseEvent): Promise<void> {
    const ctx = this.lastCtx;
    if (!ctx || !this.client) return;

    if (event.type === "presence") {
      this.onlinePeers = event.onlineCount;
      this.refreshFooter(ctx);
      return;
    }

    if (event.type === "message_created") {
      // Fresh incoming message clears post-abort pause.
      this.abortedPaused = false;
      this.unreadTotal += 1;
      this.refreshFooter(ctx);

      if (!ctx.isIdle()) {
        notifyBusyToast(ctx, event.thread, event.sender);
        return;
      }

      try {
        await this.triggerOfflineOrIdleNudge(ctx, "notified");
      } catch {
        // Best-effort wakeup; footer retains unread count.
      }
    }
  }

  private async handleDisconnect(): Promise<void> {
    if (this.reconnecting || !this.lastCtx || !this.client) return;
    this.reconnecting = true;
    const ctx = this.lastCtx;
    const previousHandle = this.client.handle;
    try {
      const projectCwd = canonicalizeCwd(ctx.cwd);
      const homeDir = resolveMessengerHome(projectCwd, this.deps.homeDir);
      const { client, registration } = await this.connectWithRetry(homeDir, projectCwd, ctx, previousHandle);
      this.applyRegistration(client, registration, ctx);
    } catch {
      this.client = undefined;
      this.refreshFooter(ctx);
    } finally {
      this.reconnecting = false;
    }
  }

  async onAgentBeforeSettle(
    entries: readonly SessionBoundaryDraft[],
    ctx: ExtensionContext,
  ): Promise<{ entries: SessionBoundaryDraft[]; continue: true } | undefined> {
    this.lastCtx = ctx;
    if (!this.client || this.abortedPaused) return undefined;

    if (this.autonomousCount >= this.maxAutonomousWakeups) {
      if (!this.capWarned && ctx.hasUI) {
        this.capWarned = true;
        ctx.ui.notify(
          `Autonomous messenger wakeup cap (${this.maxAutonomousWakeups}) reached. Send a prompt to resume.`,
          "warning",
        );
      }
      return undefined;
    }

    try {
      const pending = await this.client.getPendingNudges("notified");
      this.unreadTotal = pending.unreadTotal;
      this.onlinePeers = pending.onlinePeers;
      this.refreshFooter(ctx);
      if (pending.items.length === 0) return undefined;

      await this.client.ackNotified(pending.items);
      this.autonomousCount += 1;
      return {
        entries: [
          ...entries,
          {
            type: "custom_message",
            customType: NUDGE_CUSTOM_TYPE,
            content: formatNudgeText(pending.items),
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
    if (aborted) {
      this.abortedPaused = true;
    }
    void this.syncCounts();
  }

  private async syncCounts(): Promise<void> {
    if (!this.client) return;
    try {
      const pending = await this.client.getPendingNudges("notified");
      this.unreadTotal = pending.unreadTotal;
      this.onlinePeers = pending.onlinePeers;
      this.refreshFooter();
    } catch {
      // Ignore transient errors.
    }
  }

  private scheduleStartupNudge(ctx: ExtensionContext): void {
    this.startupNudgeTimer = setTimeout(() => {
      this.startupNudgeTimer = undefined;
      if (this.client && ctx.isIdle()) {
        void this.triggerOfflineOrIdleNudge(ctx, "offline");
      }
    }, 50);
    this.startupNudgeTimer.unref();
  }

  async activate(
    handle: string,
    ctx: ExtensionContext,
  ): Promise<
    { readonly ok: true; readonly handle: string } | { readonly ok: false; readonly error: string }
  > {
    this.lastCtx = ctx;
    if (this.client) {
      const renamed = await this.client.rename(handle);
      if (!renamed.ok) {
        return renamed;
      }
      this.unreadTotal = renamed.unreadTotal;
      this.refreshFooter(ctx);
      return { ok: true, handle: renamed.handle };
    }
    try {
      const projectCwd = canonicalizeCwd(ctx.cwd);
      const homeDir = resolveMessengerHome(projectCwd, this.deps.homeDir);
      const { client, registration } = await this.connectWithRetry(homeDir, projectCwd, ctx, handle);
      this.applyRegistration(client, registration, ctx);
      return { ok: true, handle: client.handle };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.refusedHandles.add(handle);
      if (ctx.hasUI) {
        ctx.ui.notify(`Messenger unavailable: ${message}`, "warning");
      }
      return { ok: false, error: message };
    }
  }

  /**
   * Synchronous handshake for spawning teammates: assigns `payload.done`
   * before returning so the emitter learns whether messenger handled the
   * bind. A missing handler means messenger is absent (persona-only child).
   */
  handleMemberAdd(payload: {
    readonly members: readonly { readonly handle: string; readonly sessionId: string }[];
    done?: Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
  }): void {
    if (!this.client) {
      payload.done = Promise.resolve({
        ok: false as const,
        error: "Messenger is not active in this session; start with an agent identity first.",
      });
      return;
    }
    payload.done = this.client.addTeamMembers(payload.members).catch((error: unknown) => ({
      ok: false as const,
      error: error instanceof Error ? error.message : String(error),
    }));
  }

  async onExternalIdentity(handle: string): Promise<void> {
    if (this.refusedHandles.has(handle)) return;
    if (this.client) {
      const renamed = await this.client.rename(handle);
      if (renamed.ok) {
        this.unreadTotal = renamed.unreadTotal;
        this.refreshFooter();
        if (this.lastCtx) {
          await this.checkOfflineUnread(this.lastCtx);
        }
      }
      return;
    }
    if (!this.lastCtx) {
      this.pendingExternalHandle = handle;
      return;
    }
    const activated = await this.activate(handle, this.lastCtx);
    if (activated.ok && this.lastCtx) {
      await this.checkOfflineUnread(this.lastCtx);
    }
  }

  async onSessionShutdown(ctx: ExtensionContext): Promise<void> {
    if (this.startupNudgeTimer) {
      clearTimeout(this.startupNudgeTimer);
      this.startupNudgeTimer = undefined;
    }
    if (this.mcpRegistered) {
      try {
        this.pi.unregisterMcpServer("messenger");
      } catch {
        // Ignore if already unregistered.
      }
      this.mcpRegistered = false;
    }
    updateFooterStatus(ctx, undefined);
    const client = this.client;
    this.client = undefined;
    this.lastCtx = undefined;
    if (client) {
      await client.close();
    }
  }
}
