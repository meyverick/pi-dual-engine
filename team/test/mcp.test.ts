import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MCP_BUNDLE_PATH = resolve(__dirname, "..", "dist", "mcp.js");

const tempDirs: string[] = [];
const openClients: Client[] = [];

function makeProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-team-mcp-test-"));
  tempDirs.push(dir);
  return dir;
}

async function connectStdioClient(projectDir: string, selfSlug?: string): Promise<Client> {
  const args = [MCP_BUNDLE_PATH, projectDir, ...(selfSlug ? ["--self", selfSlug] : [])];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args,
  });
  const client = new Client({ name: "team-mcp-test-client", version: "0.1.0" });
  await client.connect(transport);
  openClients.push(client);
  return client;
}

afterEach(async () => {
  while (openClients.length > 0) {
    const client = openClients.pop();
    if (client) {
      await client.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("standalone stdio team MCP server", () => {
  test("list_team and get_agent_profile work over stdio with --self and omit AGENTS.md body", async () => {
    const projectDir = makeProject();
    const agentsDir = join(projectDir, ".agents");
    mkdirSync(join(agentsDir, "backend", "skills", "db-migrate"), { recursive: true });
    mkdirSync(join(agentsDir, "frontend"), { recursive: true });
    mkdirSync(join(agentsDir, "broken"), { recursive: true });

    const secretBody = "PRIVATE_BACKEND_PROMPT_BODY_DO_NOT_LEAK";
    writeFileSync(
      join(agentsDir, "backend", "AGENTS.md"),
      `---\nname: backend-api\ndescription: Owns REST APIs and database migrations.\n---\n\n${secretBody}\n`,
      "utf8",
    );
    writeFileSync(
      join(agentsDir, "backend", "skills", "db-migrate", "SKILL.md"),
      "---\nname: db-migrate\ndescription: Run schema migrations safely.\n---\n# Migration\n",
      "utf8",
    );
    writeFileSync(
      join(agentsDir, "frontend", "AGENTS.md"),
      "---\nname: frontend-ui\ndescription: Owns React UI and styling.\n---\n# Frontend\n",
      "utf8",
    );
    writeFileSync(join(agentsDir, "broken", "AGENTS.md"), "---\nname: broken\n---\n# Missing desc\n", "utf8");

    const client = await connectStdioClient(projectDir, "backend");
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual(["get_agent_profile", "list_team"]);

    const listed = await client.callTool({ name: "list_team", arguments: {} });
    expect(listed.isError).toBeUndefined();
    expect(listed.structuredContent).toEqual({
      agents: [
        {
          slug: "backend",
          name: "backend-api",
          role: "Owns REST APIs and database migrations.",
          skills: ["db-migrate"],
          is_self: true,
        },
        {
          slug: "frontend",
          name: "frontend-ui",
          role: "Owns React UI and styling.",
          skills: [],
          is_self: false,
        },
      ],
      diagnostics: [
        {
          slug: "broken",
          errors: ["frontmatter 'description' is required"],
        },
      ],
    });

    const backendProfile = await client.callTool({
      name: "get_agent_profile",
      arguments: { slug: "backend" },
    });
    expect(backendProfile.isError).toBeUndefined();
    expect(backendProfile.structuredContent).toEqual({
      slug: "backend",
      name: "backend-api",
      role: "Owns REST APIs and database migrations.",
      is_self: true,
      skills: [{ name: "db-migrate", description: "Run schema migrations safely." }],
    });
    expect(JSON.stringify(backendProfile)).not.toContain(secretBody);

    const frontendProfile = await client.callTool({
      name: "get_agent_profile",
      arguments: { slug: "frontend" },
    });
    expect(frontendProfile.structuredContent).toEqual({
      slug: "frontend",
      name: "frontend-ui",
      role: "Owns React UI and styling.",
      is_self: false,
      skills: [],
    });

    const ghost = await client.callTool({
      name: "get_agent_profile",
      arguments: { slug: "ghost" },
    });
    expect(ghost.isError).toBe(true);

    const traversal = await client.callTool({
      name: "get_agent_profile",
      arguments: { slug: "../outside" },
    });
    expect(traversal.isError).toBe(true);

    const broken = await client.callTool({
      name: "get_agent_profile",
      arguments: { slug: "broken" },
    });
    expect(broken.isError).toBe(true);
    expect(JSON.stringify(broken.content)).toContain("'description' is required");
  });

  test("rejects unknown CLI flags with exit code 1", async () => {
    const projectDir = makeProject();
    const proc = Bun.spawn({
      cmd: [process.execPath, MCP_BUNDLE_PATH, projectDir, "--slef", "backend"],
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("Unknown option: --slef");
  });

  test("standalone mode without --self marks is_self false for all agents and handles missing .agents/", async () => {
    const projectDir = makeProject();
    const client = await connectStdioClient(projectDir);

    const emptyList = await client.callTool({ name: "list_team", arguments: {} });
    expect(emptyList.structuredContent).toEqual({ agents: [], diagnostics: [] });

    mkdirSync(join(projectDir, ".agents", "qa"), { recursive: true });
    writeFileSync(
      join(projectDir, ".agents", "qa", "AGENTS.md"),
      "---\nname: qa-lead\ndescription: Owns integration tests.\n---\n# QA\n",
      "utf8",
    );

    const listed = await client.callTool({ name: "list_team", arguments: {} });
    expect(listed.structuredContent).toEqual({
      agents: [
        {
          slug: "qa",
          name: "qa-lead",
          role: "Owns integration tests.",
          skills: [],
          is_self: false,
        },
      ],
      diagnostics: [],
    });

    const qaProfile = await client.callTool({
      name: "get_agent_profile",
      arguments: { slug: "qa" },
    });
    expect(qaProfile.structuredContent).toEqual({
      slug: "qa",
      name: "qa-lead",
      role: "Owns integration tests.",
      is_self: false,
      skills: [],
    });
  });
});
