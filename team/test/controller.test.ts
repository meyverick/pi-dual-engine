import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { TeamController } from "../src/controller.ts";

const tempDirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-team-ctrl-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  process.exitCode = 0;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("TeamController lifecycle hooks", () => {
  test("stacks stripped AGENTS.md without duplication, gates skills on trust, registers/unregisters MCP, and emits agent:identity", () => {
    const cwd = makeDir();
    mkdirSync(join(cwd, ".agents", "backend", "skills", "db-migrate"), { recursive: true });
    writeFileSync(
      join(cwd, ".agents", "backend", "AGENTS.md"),
      "---\nname: backend-api\ndescription: Owns REST APIs.\n---\n\n# Backend Rules\n",
      "utf8",
    );
    writeFileSync(
      join(cwd, ".agents", "backend", "skills", "db-migrate", "SKILL.md"),
      "---\nname: db-migrate\ndescription: Migrate database schemas.\n---\n# Migrate\n",
      "utf8",
    );

    const emitted: { event: string; data: unknown }[] = [];
    const statuses: { key: string; text: string | undefined }[] = [];
    const titles: string[] = [];
    const registeredMcp: { name: string; config: unknown }[] = [];
    const unregisteredMcp: string[] = [];
    let trusted = true;

    const fakePi = {
      getFlag: (name: string) => (name === "agent" ? "backend" : undefined),
      events: {
        emit(event: string, data: unknown) {
          emitted.push({ event, data });
        },
      },
      registerMcpServer(name: string, config: unknown) {
        registeredMcp.push({ name, config });
      },
      unregisterMcpServer(name: string) {
        unregisteredMcp.push(name);
      },
    } as unknown as ExtensionAPI;

    const fakeCtx = {
      cwd,
      mode: "tui",
      hasUI: true,
      isProjectTrusted: () => trusted,
      sessionManager: { getBranch: () => [] },
      shutdown() {},
      ui: {
        setStatus(key: string, text: string | undefined) {
          statuses.push({ key, text });
        },
        setTitle(title: string) {
          titles.push(title);
        },
        notify() {},
      },
    } as unknown as ExtensionContext;

    const controller = new TeamController(fakePi, { mcpEntryPath: "/mock/dist/mcp.js" });
    controller.onSessionStart({ reason: "startup" }, fakeCtx);

    expect(controller.activeAgent?.slug).toBe("backend");
    expect(emitted).toEqual([{ event: "agent:identity", data: { handle: "backend" } }]);
    expect(statuses).toEqual([{ key: "team", text: "@backend" }]);
    expect(titles[0]).toContain("@backend");
    expect(registeredMcp).toEqual([
      {
        name: "team",
        config: {
          command: process.execPath,
          args: ["/mock/dist/mcp.js", cwd, "--self", "backend"],
          exposure: "direct",
        },
      },
    ]);

    // Trusted -> skills discovered
    expect(controller.onResourcesDiscover(fakeCtx)).toEqual({
      skillPaths: [join(cwd, ".agents", "backend", "skills")],
    });

    // Untrusted -> skills withheld
    trusted = false;
    expect(controller.onResourcesDiscover(fakeCtx)).toBeUndefined();

    // Stacks stripped body after global & workspace without duplicating across turns
    const contextFiles = [
      { path: "/home/.pi/agent/AGENTS.md", content: "global" },
      { path: join(cwd, "AGENTS.md"), content: "workspace" },
    ];
    controller.onBeforeAgentStart({ systemPromptOptions: { contextFiles } as never }, fakeCtx);
    controller.onBeforeAgentStart({ systemPromptOptions: { contextFiles } as never }, fakeCtx);
    expect(contextFiles).toHaveLength(3);
    expect(contextFiles[2]?.path).toBe(join(cwd, ".agents", "backend", "AGENTS.md"));
    expect(contextFiles[2]?.content).toBe("# Backend Rules");

    controller.onSessionShutdown(fakeCtx);
    expect(unregisteredMcp).toEqual(["team"]);
    expect(statuses[statuses.length - 1]).toEqual({ key: "team", text: undefined });
    expect(controller.activeAgent).toBeUndefined();
  });

  test("fails fast with stderr + exit(1) on unknown or invalid-frontmatter agent without registering MCP", () => {
    const cwd = makeDir();
    mkdirSync(join(cwd, ".agents", "qa"), { recursive: true });
    mkdirSync(join(cwd, ".agents", "broken"), { recursive: true });
    writeFileSync(
      join(cwd, ".agents", "qa", "AGENTS.md"),
      "---\nname: qa\ndescription: Owns integration testing.\n---\n# QA\n",
      "utf8",
    );
    writeFileSync(
      join(cwd, ".agents", "broken", "AGENTS.md"),
      "---\nname: broken\n---\n# Missing desc\n",
      "utf8",
    );

    let targetFlag = "ghost";
    const registeredMcp: unknown[] = [];
    const unregisteredMcp: string[] = [];
    const fakePi = {
      getFlag: () => targetFlag,
      events: { emit() {} },
      registerMcpServer(name: string, config: unknown) {
        registeredMcp.push({ name, config });
      },
      unregisterMcpServer(name: string) {
        unregisteredMcp.push(name);
      },
    } as unknown as ExtensionAPI;

    const stderrChunks: string[] = [];
    let exitedCode: number | undefined;
    let shutdownCalls = 0;

    const controller = new TeamController(fakePi, {
      mcpEntryPath: "/mock/dist/mcp.js",
      writeStderr: (t) => stderrChunks.push(t),
      exitProcess: (code) => {
        exitedCode = code;
      },
    });

    const printCtx = {
      cwd,
      mode: "print",
      hasUI: false,
      isProjectTrusted: () => true,
      sessionManager: { getBranch: () => [] },
      shutdown() {
        shutdownCalls += 1;
      },
    } as unknown as ExtensionContext;

    controller.onSessionStart({ reason: "startup" }, printCtx);
    expect(exitedCode).toBe(1);
    expect(shutdownCalls).toBe(0);
    expect(registeredMcp).toHaveLength(0);
    expect(stderrChunks.join("")).toContain('Unknown agent "ghost"');
    expect(stderrChunks.join("")).toContain("qa");
    expect(controller.onResourcesDiscover(printCtx)).toBeUndefined();

    // Invalid frontmatter also fails fast without registering MCP
    targetFlag = "broken";
    exitedCode = undefined as number | undefined;
    stderrChunks.length = 0;
    controller.onSessionStart({ reason: "startup" }, printCtx);
    expect(exitedCode).toBe(1);
    expect(registeredMcp).toHaveLength(0);
    expect(stderrChunks.join("")).toContain('Invalid AGENTS.md frontmatter for agent "broken"');
    expect(stderrChunks.join("")).toContain("'description' is required");

    // TUI mode calls ctx.shutdown() and notifies UI instead of process.exit()
    targetFlag = "ghost";
    exitedCode = undefined;
    const tuiNotices: { message: string; type?: string }[] = [];
    const tuiCtx = {
      ...printCtx,
      mode: "tui",
      hasUI: true,
      ui: {
        setStatus() {},
        setTitle() {},
        notify(message: string, type?: string) {
          tuiNotices.push({ message, type });
        },
      },
    } as unknown as ExtensionContext;
    controller.onSessionStart({ reason: "startup" }, tuiCtx);
    expect(exitedCode).toBeUndefined();
    expect(shutdownCalls).toBe(1);
    expect(registeredMcp).toHaveLength(0);
    expect(tuiNotices[0]?.type).toBe("error");
    expect(tuiNotices[0]?.message).toContain('Unknown agent "ghost"');

    controller.onSessionShutdown(tuiCtx);
    expect(unregisteredMcp).toHaveLength(0);
  });

  test("registers team MCP without --self when --agent is omitted and runs safely headless", () => {
    const cwd = makeDir();
    const registeredMcp: { name: string; config: unknown }[] = [];
    const fakePi = {
      getFlag: () => undefined,
      events: { emit() {} },
      registerMcpServer(name: string, config: unknown) {
        registeredMcp.push({ name, config });
      },
      unregisterMcpServer() {},
    } as unknown as ExtensionAPI;
    const headlessCtx = {
      cwd,
      mode: "print",
      hasUI: false,
      isProjectTrusted: () => true,
      sessionManager: { getBranch: () => [] },
      ui: {
        setStatus() {
          throw new Error("should not call setStatus headless");
        },
        setTitle() {
          throw new Error("should not call setTitle headless");
        },
        notify() {
          throw new Error("should not call notify headless");
        },
      },
    } as unknown as ExtensionContext;

    const controller = new TeamController(fakePi, { mcpEntryPath: "/mock/dist/mcp.js" });
    controller.onSessionStart({ reason: "startup" }, headlessCtx);
    expect(controller.activeAgent).toBeUndefined();
    expect(registeredMcp).toEqual([
      {
        name: "team",
        config: {
          command: process.execPath,
          args: ["/mock/dist/mcp.js", cwd],
          exposure: "direct",
        },
      },
    ]);
    const contextFiles = [{ path: join(cwd, "AGENTS.md"), content: "ws" }];
    controller.onBeforeAgentStart({ systemPromptOptions: { contextFiles } as never }, headlessCtx);
    expect(contextFiles).toHaveLength(1);
  });

  test("handles missing persisted persona, untrusted skills notice, /agent off title reset, and deleted AGENTS.md", () => {
    const cwd = makeDir();
    mkdirSync(join(cwd, ".agents", "backend", "skills"), { recursive: true });
    const agentsFile = join(cwd, ".agents", "backend", "AGENTS.md");
    writeFileSync(
      agentsFile,
      "---\nname: backend\ndescription: Owns backend services.\n---\n# Backend\n",
      "utf8",
    );

    const notices: { message: string; type?: string }[] = [];
    const titles: string[] = [];
    let branch: unknown[] = [];

    const fakePi = {
      getFlag: () => undefined,
      events: { emit() {} },
      registerMcpServer() {},
      unregisterMcpServer() {},
    } as unknown as ExtensionAPI;

    const ctx = {
      cwd,
      mode: "tui",
      hasUI: true,
      isProjectTrusted: () => false,
      sessionManager: { getBranch: () => branch },
      shutdown() {},
      ui: {
        setStatus() {},
        setTitle(title: string) {
          titles.push(title);
        },
        notify(message: string, type?: string) {
          notices.push({ message, type });
        },
      },
    } as unknown as ExtensionContext;

    const controller = new TeamController(fakePi, { mcpEntryPath: "/mock/dist/mcp.js" });

    // 1. Deleted persisted persona on resume warns cleanly without exiting
    branch = [
      {
        type: "custom",
        id: "1",
        parentId: null,
        timestamp: "t",
        customType: "team-agent",
        data: { slug: "deleted" },
      },
    ];
    controller.onSessionStart({ reason: "resume" }, ctx);
    expect(controller.activeAgent).toBeUndefined();
    expect(notices[0]?.type).toBe("warning");
    expect(notices[0]?.message).toContain("@deleted");

    // 2. Untrusted project with skills/ emits info notice
    branch = [
      {
        type: "custom",
        id: "2",
        parentId: null,
        timestamp: "t",
        customType: "team-agent",
        data: { slug: "backend" },
      },
    ];
    controller.onSessionStart({ reason: "reload" }, ctx);
    expect(controller.activeAgent?.slug).toBe("backend");
    expect(notices[1]?.type).toBe("info");
    expect(notices[1]?.message).toContain("not trusted");

    // 3. Deleting AGENTS.md mid-session warns once without throwing
    rmSync(agentsFile);
    const contextFiles: { path: string; content: string }[] = [];
    controller.onBeforeAgentStart({ systemPromptOptions: { contextFiles } as never }, ctx);
    controller.onBeforeAgentStart({ systemPromptOptions: { contextFiles } as never }, ctx);
    expect(contextFiles).toHaveLength(0);
    expect(notices.filter((n) => n.message.includes("Failed to read"))).toHaveLength(1);

    // 4. /agent off resets terminal title cleanly
    branch = [
      {
        type: "custom",
        id: "3",
        parentId: null,
        timestamp: "t",
        customType: "team-agent",
        data: { slug: null },
      },
    ];
    controller.onSessionStart({ reason: "reload" }, ctx);
    expect(titles[titles.length - 1]).not.toContain("@backend");
  });
});
