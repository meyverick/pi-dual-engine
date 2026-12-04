#!/usr/bin/env bun
/** Module gate: the contract for every package in modules/.
 * Heterogeneous toolchains: bun packages (messenger, team) run the shared
 * format/lint/test/build lanes; self-gated packages shipping their own
 * scripts/check.sh (e.g. pi-sidekick, npm/tsc VSCode extension) delegate
 * to that gate, which covers typecheck, tests, build, manifest, smoke
 * and clean-clone for its own toolchain. */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const quick = process.argv.includes("--quick");
const failures: string[] = [];
const git = (...args: string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const EPIGRAPH = "> *Architected and directed by Human Intelligence, **implemented by AI**.*";

function lane(slot: string, args: string[], cwd: string): void {
  console.log(`  $ ${args.join(" ")}`);
  const result = spawnSync(args[0] as string, args.slice(1), { cwd, stdio: "inherit" });
  if (result.status !== 0) failures.push(`${slot} (${cwd}) failed: ${args.join(" ")}`);
}

const packages = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name !== "scripts" && entry.name !== "wiki")
  .map((entry) => entry.name)
  .filter((name) => existsSync(join(root, name, "package.json")))
  .sort();

if (packages.length === 0) {
  console.error("FAIL: no extension packages found in modules/");
  process.exit(1);
}

console.log(`Discovered module packages: ${packages.join(", ")}`);

for (const name of packages) {
  const pkg = join(root, name);
  const selfGate = join(pkg, "scripts", "check.sh");
  if (existsSync(selfGate)) {
    console.log(`\n== [${name}] self-gated (scripts/check.sh) ==`);
    lane("slot 1-3", ["bash", selfGate, ...(quick ? ["--quick"] : [])], pkg);
    continue;
  }
  console.log(`\n== [${name}] 1/6 format ==`);
  lane("slot 1", ["bun", "run", "format"], pkg);

  console.log(`== [${name}] 2/6 lint ==`);
  lane("slot 2", ["bun", "run", "lint"], pkg);

  console.log(`== [${name}] 3/6 native lanes ==`);
  lane("slot 3", ["bun", "run", "test"], pkg);
  lane("slot 3", ["bun", "run", "build"], pkg);
}

console.log("\n== 4/6 tracked assets and docs ==");
const readmePath = join(root, "README.md");
if (!existsSync(readmePath)) {
  failures.push("README.md missing");
} else {
  const readme = readFileSync(readmePath, "utf8");
  const lines = readme.split("\n");
  if (lines[0] !== EPIGRAPH) failures.push("README.md line 1 is not the mandated epigraph");
  if (lines[1] !== "") failures.push("README.md line 2 must be blank");
  if (!lines[2]?.startsWith("# ")) failures.push("README.md line 3 must be the title");
  if (/^```/m.test(readme)) failures.push("README.md must contain no fenced code block");
}
const tracked = git("ls-files", "wiki").split("\n").filter(Boolean);
if (tracked.length === 0) failures.push("wiki/ is not tracked by git");

if (quick) {
  if (failures.length > 0) {
    for (const failure of failures) console.error(`  X ${failure}`);
    console.error("FAIL: module gate");
    process.exit(1);
  }
  console.log("fast checks passed; clean-clone and smoke tests skipped (--quick)");
  process.exit(0);
}

console.log("\n== 5/6 clean-clone sandbox ==");
const tmp = mkdtempSync(join(tmpdir(), "workspace-clone-"));
try {
  execFileSync("git", ["clone", "-q", ".", tmp], { cwd: root });
  if (!existsSync(join(tmp, "README.md"))) failures.push("README.md missing in clean clone");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log("\n== 6/6 smoke / runtime tests ==");
for (const name of packages) {
  if (existsSync(join(root, name, "scripts", "check.sh"))) {
    console.log(`-- smoke: ${name} -- (covered by its own scripts/check.sh)`);
    continue;
  }
  const smokePath = join(root, name, "scripts", "smoke.ts");
  if (!existsSync(smokePath)) {
    failures.push(`slot 6: ${name}/scripts/smoke.ts missing`);
    continue;
  }
  console.log(`-- smoke: ${name} --`);
  lane("slot 6", ["bun", smokePath], root);
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`  X ${failure}`);
  console.error("FAIL: module gate");
  process.exit(1);
}
console.log("lane: OK");
