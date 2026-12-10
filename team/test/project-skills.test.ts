import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MANAGED_MARKER_FILE,
  MANAGED_PERSONAS,
  RETIRED_MANAGED_SKILLS,
  hashSkillTree,
  readManagedMarker,
  type ReconcileOptions,
  reconcileProjectSkills,
  resolveProjectRoot,
} from "../src/project-skills.ts";

let tempRoot: string;
let projectDir: string;
let personasSourceRoot: string;

function writePersonaSource(name: string, body: string): void {
  mkdirSync(join(personasSourceRoot, name), { recursive: true });
  writeFileSync(join(personasSourceRoot, name, "AGENTS.md"), body);
}

function writeSkillSource(persona: string, skill: string, body: string): void {
  const dir = join(personasSourceRoot, persona, "skills", skill);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), body);
}

function reconcile(overrides: Partial<ReconcileOptions> = {}) {
  return reconcileProjectSkills({
    cwd: projectDir,
    trusted: true,
    personasSourceRoot,
    version: "1.0.0",
    ...overrides,
  });
}

function personaTarget(persona: string): string {
  return join(projectDir, ".agents", persona);
}

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "pi-team-skills-"));
  projectDir = join(tempRoot, "project");
  personasSourceRoot = join(tempRoot, "source", "personas");
  mkdirSync(join(projectDir, ".git"), { recursive: true });
  for (const persona of MANAGED_PERSONAS) {
    writePersonaSource(
      persona,
      [
        "---",
        `name: ${persona}`,
        `description: Test ${persona} persona.`,
        "---",
        "",
        `# ${persona}`,
        "",
      ].join("\n"),
    );
    for (const skill of ["team-apply", "team-authoring", "team-staffing", "team-tasking"]) {
      writeSkillSource(persona, skill, `# ${skill}\n`);
    }
  }
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("reconcileProjectSkills", () => {
  test("creates the managed persona suite on first reconcile", () => {
    const result = reconcile();
    expect(result.projectRoot).toBe(projectDir);
    expect(result.skillsRoot).toBe(join(projectDir, ".agents", "skills"));
    expect(result.personaResults.every((entry) => entry.outcome === "created")).toBe(true);
    for (const persona of MANAGED_PERSONAS) {
      const dir = personaTarget(persona);
      expect(existsSync(join(dir, "AGENTS.md"))).toBe(true);
      expect(existsSync(join(dir, MANAGED_MARKER_FILE))).toBe(true);
      for (const skill of ["team-apply", "team-authoring", "team-staffing", "team-tasking"]) {
        expect(existsSync(join(dir, "skills", skill, "SKILL.md"))).toBe(true);
      }
      const marker = JSON.parse(readFileSync(join(dir, MANAGED_MARKER_FILE), "utf8")) as {
        schema: number;
      };
      expect(marker.schema).toBe(2);
    }
  });

  test("Unchanged source is not rewritten", () => {
    reconcile();
    const warnings: string[] = [];
    const second = reconcile({ warn: (message) => warnings.push(message) });
    expect(second.personaResults.every((entry) => entry.outcome === "unchanged")).toBe(true);
    expect(warnings).toHaveLength(0);
  });

  test("edited file is reset with a notice", () => {
    reconcile();
    const target = join(personaTarget("lead"), "skills", "team-tasking", "SKILL.md");
    writeFileSync(target, "# edited\n");

    const warnings: string[] = [];
    const result = reconcile({ warn: (message) => warnings.push(message) });
    expect(result.personaResults.find((entry) => entry.persona === "lead")?.outcome).toBe("reset");
    expect(readFileSync(target, "utf8")).toBe("# team-tasking\n");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("pi-team: reset managed lead");
  });

  test("added file is removed with a notice", () => {
    reconcile();
    const target = join(personaTarget("lead"), "skills", "team-authoring");
    writeFileSync(join(target, "user-extra.md"), "extra\n");

    const warnings: string[] = [];
    const result = reconcile({ warn: (message) => warnings.push(message) });
    expect(result.personaResults.find((entry) => entry.persona === "lead")?.outcome).toBe("reset");
    expect(existsSync(join(target, "user-extra.md"))).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("lead");
  });

  test("deleted file is restored with a notice", () => {
    reconcile();
    const target = join(personaTarget("lead"), "skills", "team-staffing", "SKILL.md");
    rmSync(target);

    const warnings: string[] = [];
    const result = reconcile({ warn: (message) => warnings.push(message) });
    expect(result.personaResults.find((entry) => entry.persona === "lead")?.outcome).toBe("reset");
    expect(readFileSync(target, "utf8")).toBe("# team-staffing\n");
    expect(warnings).toHaveLength(1);
  });

  test("added empty directory counts as drift", () => {
    reconcile();
    const target = join(personaTarget("lead"), "skills", "team-tasking");
    mkdirSync(join(target, "empty-dir"), { recursive: true });

    const warnings: string[] = [];
    const result = reconcile({ warn: (message) => warnings.push(message) });
    expect(result.personaResults.find((entry) => entry.persona === "lead")?.outcome).toBe("reset");
    expect(existsSync(join(target, "empty-dir"))).toBe(false);
    expect(warnings).toHaveLength(1);
  });

  test("added symlink counts as drift", () => {
    reconcile();
    const target = join(personaTarget("lead"), "skills", "team-tasking");
    symlinkSync(join(target, "SKILL.md"), join(target, "link.md"));

    const warnings: string[] = [];
    const result = reconcile({ warn: (message) => warnings.push(message) });
    expect(result.personaResults.find((entry) => entry.persona === "lead")?.outcome).toBe("reset");
    expect(existsSync(join(target, "link.md"))).toBe(false);
    expect(warnings).toHaveLength(1);
  });

  test("operating-system metadata files are ignored", () => {
    reconcile();
    const target = personaTarget("lead");
    for (const ignored of [".DS_Store", "Thumbs.db", "desktop.ini"]) {
      writeFileSync(join(target, ignored), "junk\n");
      writeFileSync(join(target, "skills", ignored), "junk\n");
    }

    const warnings: string[] = [];
    const result = reconcile({ warn: (message) => warnings.push(message) });
    expect(result.personaResults.find((entry) => entry.persona === "lead")?.outcome).toBe("unchanged");
    expect(warnings).toHaveLength(0);
    expect(existsSync(join(target, ".DS_Store"))).toBe(true);
  });

  test("package update over unmodified content is quiet", () => {
    reconcile();
    writeFileSync(join(personasSourceRoot, "lead", "skills", "team-staffing", "SKILL.md"), "# updated\n");
    writeFileSync(join(personasSourceRoot, "lead", "skills", "team-staffing", "new-file.md"), "new\n");

    const warnings: string[] = [];
    const result = reconcile({ version: "1.1.0", warn: (message) => warnings.push(message) });
    expect(result.personaResults.find((entry) => entry.persona === "lead")?.outcome).toBe("updated");
    expect(warnings).toHaveLength(0);
    const target = join(personaTarget("lead"), "skills", "team-staffing");
    expect(readFileSync(join(target, "SKILL.md"), "utf8")).toBe("# updated\n");
    expect(existsSync(join(target, "new-file.md"))).toBe(true);
    const marker = JSON.parse(readFileSync(join(personaTarget("lead"), MANAGED_MARKER_FILE), "utf8")) as {
      version: string;
      schema: number;
    };
    expect(marker.version).toBe("1.1.0");
    expect(marker.schema).toBe(2);
  });

  test("local edits plus a package update still reset with a notice", () => {
    reconcile();
    const target = join(personaTarget("lead"), "skills", "team-authoring");
    writeFileSync(join(target, "user-extra.md"), "extra\n");
    writeFileSync(join(personasSourceRoot, "lead", "skills", "team-authoring", "SKILL.md"), "# updated\n");

    const warnings: string[] = [];
    const result = reconcile({ version: "1.1.0", warn: (message) => warnings.push(message) });
    expect(result.personaResults.find((entry) => entry.persona === "lead")?.outcome).toBe("reset");
    expect(existsSync(join(target, "user-extra.md"))).toBe(false);
    expect(readFileSync(join(target, "SKILL.md"), "utf8")).toBe("# updated\n");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("pi-team: reset managed lead");
  });

  test("legacy schema 1 marker is refreshed quietly", () => {
    reconcile();
    const target = personaTarget("lead");
    const current = JSON.parse(readFileSync(join(target, MANAGED_MARKER_FILE), "utf8")) as {
      name: string;
      version: string;
      sourceHash: string;
    };
    writeFileSync(
      join(target, MANAGED_MARKER_FILE),
      `${JSON.stringify({ schema: 1, name: current.name, version: "1.0.0", sourceHash: "stale-legacy-hash" }, null, 2)}\n`,
    );

    const warnings: string[] = [];
    const result = reconcile({ warn: (message) => warnings.push(message) });
    expect(result.personaResults.find((entry) => entry.persona === "lead")?.outcome).toBe("updated");
    expect(warnings).toHaveLength(0);
    const refreshed = JSON.parse(readFileSync(join(target, MANAGED_MARKER_FILE), "utf8")) as {
      schema: number;
    };
    expect(refreshed.schema).toBe(2);
  });

  test("a second session after a reset stays unchanged", () => {
    reconcile();
    const target = join(personaTarget("lead"), "skills", "team-tasking", "SKILL.md");
    writeFileSync(target, "# edited\n");

    const firstWarnings: string[] = [];
    const first = reconcile({ warn: (message) => firstWarnings.push(message) });
    expect(first.personaResults.find((entry) => entry.persona === "lead")?.outcome).toBe("reset");
    expect(firstWarnings).toHaveLength(1);

    const secondWarnings: string[] = [];
    const second = reconcile({ warn: (message) => secondWarnings.push(message) });
    expect(second.personaResults.find((entry) => entry.persona === "lead")?.outcome).toBe("unchanged");
    expect(secondWarnings).toHaveLength(0);
  });

  test("never touches a foreign same-name persona directory", () => {
    const foreign = personaTarget("lead");
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "AGENTS.md"), "# mine\n");

    const warnings: string[] = [];
    const result = reconcile({ warn: (message) => warnings.push(message) });
    expect(result.personaResults.find((entry) => entry.persona === "lead")?.outcome).toBe("skipped-foreign");
    expect(readFileSync(join(foreign, "AGENTS.md"), "utf8")).toBe("# mine\n");
    expect(existsSync(join(foreign, MANAGED_MARKER_FILE))).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("lead");
  });

  test("restores a deleted managed persona", () => {
    reconcile();
    rmSync(personaTarget("lead"), { recursive: true });
    const result = reconcile();
    expect(result.personaResults.find((entry) => entry.persona === "lead")?.outcome).toBe("created");
  });

  test("resolves the repository root from a subdirectory session", () => {
    const nested = join(projectDir, "a", "b");
    mkdirSync(nested, { recursive: true });
    const result = reconcile({ cwd: nested });
    expect(result.projectRoot).toBe(projectDir);
    expect(existsSync(join(personaTarget("lead"), "AGENTS.md"))).toBe(true);
    expect(existsSync(join(nested, ".agents"))).toBe(false);
  });

  test("writes nothing when the project is untrusted", () => {
    const result = reconcile({ trusted: false });
    expect(result.personaResults.every((entry) => entry.outcome === "skipped-untrusted")).toBe(true);
    expect(result.retiredResults.every((entry) => entry.outcome === "skipped-untrusted")).toBe(true);
    expect(existsSync(join(projectDir, ".agents"))).toBe(false);
  });

  test("falls back to the working directory without a repository marker", () => {
    const standalone = join(tempRoot, "standalone");
    mkdirSync(standalone, { recursive: true });
    expect(resolveProjectRoot(standalone)).toBe(standalone);
  });

  test("every owned retired skill is removed with one notice", () => {
    for (const skill of RETIRED_MANAGED_SKILLS) {
      const retired = join(projectDir, ".agents", "skills", skill);
      mkdirSync(retired, { recursive: true });
      writeFileSync(join(retired, "SKILL.md"), `# old ${skill}\n`);
      const sourceHash = hashSkillTree(retired);
      writeFileSync(
        join(retired, MANAGED_MARKER_FILE),
        `${JSON.stringify({ schema: 2, name: skill, version: "1.0.0", sourceHash }, null, 2)}\n`,
      );
    }
    const warnings: string[] = [];
    const result = reconcile({ warn: (message) => warnings.push(message) });
    for (const skill of RETIRED_MANAGED_SKILLS) {
      expect(result.retiredResults.find((entry) => entry.skill === skill)?.outcome).toBe("retired");
      expect(existsSync(join(projectDir, ".agents", "skills", skill))).toBe(false);
      expect(warnings.filter((warning) => warning.includes(`removed retired managed ${skill}`))).toHaveLength(
        1,
      );
    }
  });

  test("marker-less retired-name folders are left untouched", () => {
    for (const skill of RETIRED_MANAGED_SKILLS) {
      const foreign = join(projectDir, ".agents", "skills", skill);
      mkdirSync(foreign, { recursive: true });
      writeFileSync(join(foreign, "SKILL.md"), "# mine\n");
    }
    const result = reconcile();
    for (const skill of RETIRED_MANAGED_SKILLS) {
      expect(result.retiredResults.find((entry) => entry.skill === skill)?.outcome).toBe("skipped-foreign");
      expect(readFileSync(join(projectDir, ".agents", "skills", skill, "SKILL.md"), "utf8")).toBe("# mine\n");
    }
  });

  test("retirement is idempotent", () => {
    const first = reconcile();
    for (const skill of RETIRED_MANAGED_SKILLS) {
      expect(first.retiredResults.find((entry) => entry.skill === skill)?.outcome).toBe("absent");
    }
    const warnings: string[] = [];
    const second = reconcile({ warn: (message) => warnings.push(message) });
    for (const skill of RETIRED_MANAGED_SKILLS) {
      expect(second.retiredResults.find((entry) => entry.skill === skill)?.outcome).toBe("absent");
    }
    expect(warnings.filter((warning) => warning.includes("retired"))).toHaveLength(0);
  });
});

describe("hashSkillTree v2", () => {
  test("equal trees hash equally and the marker is excludable", () => {
    const a = mkdtempSync(join(tmpdir(), "pi-team-hash-a-"));
    const b = mkdtempSync(join(tmpdir(), "pi-team-hash-b-"));
    try {
      for (const dir of [a, b]) {
        mkdirSync(join(dir, "sub"), { recursive: true });
        writeFileSync(join(dir, "SKILL.md"), "# skill\n");
        writeFileSync(join(dir, "sub", "extra.md"), "extra\n");
      }
      expect(hashSkillTree(a)).toBe(hashSkillTree(b));

      writeFileSync(join(a, MANAGED_MARKER_FILE), '{"schema":2}\n');
      writeFileSync(join(b, MANAGED_MARKER_FILE), '{"schema":2}\n');
      expect(hashSkillTree(a)).toBe(hashSkillTree(b));
      expect(hashSkillTree(a, { excludeMarker: true })).toBe(hashSkillTree(b, { excludeMarker: true }));
      expect(hashSkillTree(a, { excludeMarker: true })).not.toBe(hashSkillTree(a));
    } finally {
      rmSync(a, { recursive: true, force: true });
      rmSync(b, { recursive: true, force: true });
    }
  });

  test("edited, added, and deleted files each change the hash", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-team-hash-edit-"));
    try {
      writeFileSync(join(dir, "SKILL.md"), "# v1\n");
      const base = hashSkillTree(dir);

      writeFileSync(join(dir, "SKILL.md"), "# v2\n");
      expect(hashSkillTree(dir)).not.toBe(base);

      writeFileSync(join(dir, "SKILL.md"), "# v1\n");
      expect(hashSkillTree(dir)).toBe(base);

      writeFileSync(join(dir, "added.md"), "added\n");
      expect(hashSkillTree(dir)).not.toBe(base);
      rmSync(join(dir, "added.md"));
      expect(hashSkillTree(dir)).toBe(base);

      rmSync(join(dir, "SKILL.md"));
      expect(hashSkillTree(dir)).not.toBe(base);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("added empty directories and symlinks change the hash", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-team-hash-entries-"));
    try {
      writeFileSync(join(dir, "SKILL.md"), "# skill\n");
      const base = hashSkillTree(dir);

      mkdirSync(join(dir, "empty-dir"));
      expect(hashSkillTree(dir)).not.toBe(base);
      rmSync(join(dir, "empty-dir"), { recursive: true });

      symlinkSync(join(dir, "SKILL.md"), join(dir, "link.md"));
      expect(hashSkillTree(dir)).not.toBe(base);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("operating-system metadata files do not change the hash", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-team-hash-ignore-"));
    try {
      writeFileSync(join(dir, "SKILL.md"), "# skill\n");
      mkdirSync(join(dir, "sub"), { recursive: true });
      const base = hashSkillTree(dir);

      for (const ignored of [".DS_Store", "Thumbs.db", "desktop.ini"]) {
        writeFileSync(join(dir, ignored), "junk\n");
        writeFileSync(join(dir, "sub", ignored), "junk\n");
      }
      expect(hashSkillTree(dir)).toBe(base);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("readManagedMarker", () => {
  test("reads schema 1 as legacy-managed and schema 2 as current", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-team-marker-"));
    try {
      writeFileSync(
        join(dir, MANAGED_MARKER_FILE),
        `${JSON.stringify({ schema: 1, name: "team-coordination", version: "1.0.0", sourceHash: "abc" }, null, 2)}\n`,
      );
      expect(readManagedMarker(dir, "team-coordination")?.schema).toBe(1);

      writeFileSync(
        join(dir, MANAGED_MARKER_FILE),
        `${JSON.stringify({ schema: 2, name: "team-coordination", version: "1.0.0", sourceHash: "abc" }, null, 2)}\n`,
      );
      expect(readManagedMarker(dir, "team-coordination")?.schema).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects a wrong name, an unknown schema, and a malformed file", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-team-marker-reject-"));
    try {
      writeFileSync(
        join(dir, MANAGED_MARKER_FILE),
        `${JSON.stringify({ schema: 2, name: "other", version: "1.0.0", sourceHash: "abc" }, null, 2)}\n`,
      );
      expect(readManagedMarker(dir, "team-coordination")).toBeUndefined();

      writeFileSync(
        join(dir, MANAGED_MARKER_FILE),
        `${JSON.stringify({ schema: 3, name: "team-coordination", version: "1.0.0", sourceHash: "abc" }, null, 2)}\n`,
      );
      expect(readManagedMarker(dir, "team-coordination")).toBeUndefined();

      writeFileSync(join(dir, MANAGED_MARKER_FILE), "not-json\n");
      expect(readManagedMarker(dir, "team-coordination")).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
