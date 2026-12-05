import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { registerAgentCommand } from "../src/commands.ts";
import { TeamController } from "../src/controller.ts";
import { TEAM_AGENT_ENTRY_TYPE } from "../src/state.ts";

const tempDirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-team-cmd-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("/agent command", () => {
  test("inspects, switches, clears with reload, and rejects unknown or invalid-frontmatter slugs without reloading", async () => {
    const cwd = makeDir();
    mkdirSync(join(cwd, ".agents", "backend"), { recursive: true });
    mkdirSync(join(cwd, ".agents", "qa", "skills"), { recursive: true });
    mkdirSync(join(cwd, ".agents", "broken"), { recursive: true });
    writeFileSync(
      join(cwd, ".agents", "backend", "AGENTS.md"),
      "---\nname: backend\ndescription: Owns backend APIs.\n---\n# Backend\n",
      "utf8",
    );
    writeFileSync(
      join(cwd, ".agents", "qa", "AGENTS.md"),
      "---\nname: qa\ndescription: Owns test coverage.\n---\n# QA\n",
      "utf8",
    );
    writeFileSync(
      join(cwd, ".agents", "broken", "AGENTS.md"),
      "---\nname: broken\n---\n# Missing desc\n",
      "utf8",
    );

    let handler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
    let completions: ((prefix: string) => { value: string }[] | null) | undefined;
    const appended: { type: string; data: unknown }[] = [];
    const emitted: { event: string; data: unknown }[] = [];
    const notices: { message: string; type?: string }[] = [];
    let reloadCount = 0;

    const fakePi = {
      getFlag: () => "backend",
      registerCommand(
        name: string,
        opts: { handler: typeof handler; getArgumentCompletions?: typeof completions },
      ) {
        if (name === "agent") {
          handler = opts.handler;
          completions = opts.getArgumentCompletions;
        }
      },
      appendEntry(type: string, data: unknown) {
        appended.push({ type, data });
      },
      events: {
        emit(event: string, data: unknown) {
          emitted.push({ event, data });
        },
      },
      registerMcpServer() {},
      unregisterMcpServer() {},
    } as unknown as ExtensionAPI;

    const fakeCtx = {
      cwd,
      mode: "tui",
      hasUI: true,
      isProjectTrusted: () => true,
      sessionManager: { getBranch: () => [] },
      async reload() {
        reloadCount += 1;
      },
      ui: {
        setStatus() {},
        setTitle() {},
        notify(message: string, type?: string) {
          notices.push({ message, type });
        },
      },
    } as unknown as ExtensionCommandContext;

    const controller = new TeamController(fakePi, { mcpEntryPath: "/mock/dist/mcp.js" });
    registerAgentCommand(fakePi, controller);
    controller.onSessionStart({ reason: "startup" }, fakeCtx);

    // Inspect active persona
    await handler?.("", fakeCtx);
    expect(notices[notices.length - 1]?.message).toContain("Active agent: @backend");

    // Unknown slug reports error and does NOT reload
    await handler?.("ghost", fakeCtx);
    expect(notices[notices.length - 1]?.type).toBe("error");
    expect(reloadCount).toBe(0);

    // Invalid frontmatter slug reports validation error and does NOT reload
    await handler?.("broken", fakeCtx);
    expect(notices[notices.length - 1]?.type).toBe("error");
    expect(notices[notices.length - 1]?.message).toContain("Invalid AGENTS.md frontmatter");
    expect(notices[notices.length - 1]?.message).toContain("'description' is required");
    expect(reloadCount).toBe(0);

    // Switch to qa -> appends entry, emits identity, reloads
    await handler?.("qa", fakeCtx);
    expect(appended[0]).toEqual({ type: TEAM_AGENT_ENTRY_TYPE, data: { slug: "qa" } });
    expect(emitted[emitted.length - 1]).toEqual({ event: "agent:identity", data: { handle: "qa" } });
    expect(reloadCount).toBe(1);

    // Clear with off -> appends null, reloads
    await handler?.("off", fakeCtx);
    expect(appended[1]).toEqual({ type: TEAM_AGENT_ENTRY_TYPE, data: { slug: null } });
    expect(reloadCount).toBe(2);

    // Autocomplete uses sessionCwd and includes off, add + valid project slugs
    expect(completions?.("o")?.map((c) => c.value)).toEqual(["off"]);
    expect(completions?.("b")?.map((c) => c.value)).toEqual(["backend"]);
    expect(completions?.("")?.map((c) => c.value)).toEqual(["off", "add", "backend", "qa"]);
  });
});

describe("/agent add spawns unstarted linked teammate sessions", () => {
  function setupRoster(cwd: string, slugs: string[]): void {
    for (const slug of slugs) {
      mkdirSync(join(cwd, ".agents", slug), { recursive: true });
      writeFileSync(
        join(cwd, ".agents", slug, "AGENTS.md"),
        `---\nname: ${slug}\ndescription: Owns ${slug}.\n---\n# ${slug}\n`,
        "utf8",
      );
    }
  }

  function setupHarness(options: {
    activeSlug?: string;
    roster: string[];
    sessionFile?: string | undefined;
    onMemberAdd?:
      | ((payload: {
          readonly members: readonly { readonly handle: string; readonly sessionId: string }[];
          done?: Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
        }) => void)
      | undefined;
  }): {
    handler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
    completions: ((prefix: string) => { value: string }[] | null) | undefined;
    notices: { message: string; type?: string }[];
    emitted: { event: string; data: unknown }[];
    fakeCtx: ExtensionCommandContext;
    sessionDir: string;
    leadFile: string | undefined;
    getReloadCount: () => number;
  } {
    const cwd = makeDir();
    setupRoster(cwd, options.roster);
    const sessionDir = makeDir();
    const leadFile = options.sessionFile === undefined ? undefined : join(makeDir(), "lead.jsonl");

    let handler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
    let completions: ((prefix: string) => { value: string }[] | null) | undefined;
    const notices: { message: string; type?: string }[] = [];
    const emitted: { event: string; data: unknown }[] = [];
    let reloadCount = 0;

    const fakePi = {
      getFlag: () => options.activeSlug,
      registerCommand(
        name: string,
        opts: { handler: typeof handler; getArgumentCompletions?: typeof completions },
      ) {
        if (name === "agent") {
          handler = opts.handler;
          completions = opts.getArgumentCompletions;
        }
      },
      appendEntry() {},
      events: {
        emit(event: string, data: unknown) {
          emitted.push({ event, data });
          options.onMemberAdd?.(data as Parameters<NonNullable<typeof options.onMemberAdd>>[0]);
        },
      },
      registerMcpServer() {},
      unregisterMcpServer() {},
    } as unknown as ExtensionAPI;

    const fakeCtx = {
      cwd,
      mode: "tui",
      hasUI: true,
      isProjectTrusted: () => true,
      sessionManager: {
        getBranch: () => [],
        getSessionFile: () => leadFile,
        getSessionDir: () => sessionDir,
      },
      async reload() {
        reloadCount += 1;
      },
      ui: {
        setStatus() {},
        setTitle() {},
        notify(message: string, type?: string) {
          notices.push({ message, type });
        },
      },
    } as unknown as ExtensionCommandContext;

    const controller = new TeamController(fakePi, { mcpEntryPath: "/mock/dist/mcp.js" });
    registerAgentCommand(fakePi, controller);
    controller.onSessionStart({ reason: "startup" }, fakeCtx);
    return {
      handler,
      completions,
      notices,
      emitted,
      fakeCtx,
      sessionDir,
      leadFile,
      getReloadCount: () => reloadCount,
    };
  }

  test("creates parented children, links them, and never replaces the current session", async () => {
    const h = setupHarness({
      activeSlug: "lead",
      roster: ["lead", "backend", "qa"],
      sessionFile: "lead",
      onMemberAdd: (payload) => {
        payload.done = Promise.resolve({ ok: true });
      },
    });
    expect(h.handler).toBeDefined();

    await h.handler?.("add backend qa", h.fakeCtx);
    expect(h.getReloadCount()).toBe(0);
    expect(h.notices.some((n) => n.type === "error")).toBe(false);

    const files = readdirSync(h.sessionDir);
    expect(files).toHaveLength(2);
    const memberAdd = h.emitted.find((e) => e.event === "messenger:member-add");
    expect(memberAdd).toBeDefined();
    const members = (memberAdd?.data as { members: { handle: string; sessionId: string }[] }).members;
    expect(members.map((m) => m.handle).sort()).toEqual(["backend", "qa"]);

    for (const m of members) {
      const file = join(h.sessionDir, files.find((f) => f.endsWith(`${m.sessionId}.jsonl`)) as string);
      expect(existsSync(file)).toBe(true);
      const loaded = SessionManager.open(file);
      expect(loaded.getHeader()?.parentSession).toBe(h.leadFile);
      expect(
        loaded.getEntries().filter((e) => e.type === "custom" && e.customType === TEAM_AGENT_ENTRY_TYPE),
      ).toHaveLength(1);
      expect(
        h.notices.some((n) => n.message.includes(file) && n.message.includes(`pi --session ${file}`)),
      ).toBe(true);
    }
    expect(h.notices.some((n) => n.message.includes("linked to this session"))).toBe(true);
  });

  test("unknown slug creates nothing", async () => {
    const h = setupHarness({
      activeSlug: "lead",
      roster: ["lead", "backend"],
      sessionFile: "lead",
    });
    await h.handler?.("add backend ghost", h.fakeCtx);
    expect(h.notices.some((n) => n.type === "error" && n.message.includes("ghost"))).toBe(true);
    expect(readdirSync(h.sessionDir)).toHaveLength(0);
    expect(h.emitted.some((e) => e.event === "messenger:member-add")).toBe(false);
    expect(h.getReloadCount()).toBe(0);
  });

  test("requires an active agent", async () => {
    const h = setupHarness({ roster: ["backend"], sessionFile: "lead" });
    await h.handler?.("add backend", h.fakeCtx);
    expect(h.notices.some((n) => n.type === "error" && n.message.includes("active agent"))).toBe(true);
    expect(readdirSync(h.sessionDir)).toHaveLength(0);
  });

  test("requires a persisted session", async () => {
    const h = setupHarness({ activeSlug: "lead", roster: ["lead", "backend"] });
    await h.handler?.("add backend", h.fakeCtx);
    expect(h.notices.some((n) => n.message.includes("persisted session"))).toBe(true);
    expect(readdirSync(h.sessionDir)).toHaveLength(0);
  });

  test("messenger absent yields persona-only children", async () => {
    const h = setupHarness({ activeSlug: "lead", roster: ["lead", "backend"], sessionFile: "lead" });
    await h.handler?.("add backend", h.fakeCtx);
    expect(h.getReloadCount()).toBe(0);
    expect(readdirSync(h.sessionDir)).toHaveLength(1);
    expect(h.notices.some((n) => n.message.includes("persona-only"))).toBe(true);
  });

  test("rejected bind removes the created files", async () => {
    const h = setupHarness({
      activeSlug: "lead",
      roster: ["lead", "backend", "qa"],
      sessionFile: "lead",
      onMemberAdd: (payload) => {
        payload.done = Promise.resolve({ ok: false, error: "taken" });
      },
    });
    await h.handler?.("add backend qa", h.fakeCtx);
    expect(h.notices.some((n) => n.type === "error" && n.message.includes("taken"))).toBe(true);
    expect(readdirSync(h.sessionDir)).toHaveLength(0);
  });

  test("add is reserved while --agent add still works", async () => {
    const h = setupHarness({ activeSlug: "lead", roster: ["lead", "add"], sessionFile: "lead" });
    await h.handler?.("add", h.fakeCtx);
    expect(h.notices.some((n) => n.type === "error")).toBe(true);
    expect(h.getReloadCount()).toBe(0);
    expect(h.completions?.("a")?.map((c) => c.value)).toContain("add");
  });
});
