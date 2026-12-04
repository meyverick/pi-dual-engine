import { resolve } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createTeamMcpServer } from "./mcp.ts";

function parseArgs(argv: readonly string[]): { projectDir: string; selfSlug?: string } {
  let projectDir: string | undefined;
  let selfSlug: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--self") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing value for --self");
      }
      selfSlug = next;
      i++;
      continue;
    }
    if (arg?.startsWith("--self=")) {
      const value = arg.slice("--self=".length);
      if (!value) {
        throw new Error("Missing value for --self");
      }
      selfSlug = value;
      continue;
    }
    if (arg?.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }
    if (arg) {
      if (projectDir) {
        throw new Error(`Unexpected argument: ${arg}`);
      }
      projectDir = arg;
    }
  }

  return {
    projectDir: resolve(projectDir ?? process.cwd()),
    selfSlug,
  };
}

async function main(): Promise<void> {
  const { projectDir, selfSlug } = parseArgs(process.argv.slice(2));
  const server = createTeamMcpServer(projectDir, selfSlug);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`pi-team MCP error: ${message}\n`);
  process.exit(1);
});
