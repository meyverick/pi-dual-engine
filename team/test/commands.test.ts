import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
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

    // Autocomplete uses sessionCwd and includes off + valid project slugs
    expect(completions?.("o")?.map((c) => c.value)).toEqual(["off"]);
    expect(completions?.("b")?.map((c) => c.value)).toEqual(["backend"]);
    expect(completions?.("")?.map((c) => c.value)).toEqual(["off", "backend", "qa"]);
  });
});
