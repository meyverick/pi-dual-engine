const test = require("node:test");
const assert = require("node:assert/strict");
const { existsSync, mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const {
	installArgs,
	normalizeInstallSource,
	removeArgs,
	sessionArgs,
	updateArgs,
} = require("../dist/pi/commands.js");
const {
	findOnPath,
	MUTATING_TIMEOUT_MS,
	PiExecutableNotFoundError,
	PiExecutableResolver,
	PROBE_TIMEOUT_MS,
	runPi,
} = require("../dist/pi/executable.js");

test("update passes the source and no scope flag", () => {
	assert.deepEqual(updateArgs("npm:pi-mcp-adapter"), ["update", "npm:pi-mcp-adapter"]);
});

test("removal uses -l for workspace scope", () => {
	assert.deepEqual(removeArgs("npm:tool", "workspace"), ["remove", "npm:tool", "-l"]);
});

test("removal has no -l for global scope", () => {
	assert.deepEqual(removeArgs("npm:tool", "global"), ["remove", "npm:tool"]);
});

test("session arguments carry the absolute file when resuming", () => {
	assert.deepEqual(sessionArgs("/tmp/a.jsonl"), ["--session", "/tmp/a.jsonl"]);
	assert.deepEqual(sessionArgs(), []);
});

test("lead is appended after the session file, or alone for a new session", () => {
	assert.deepEqual(sessionArgs("/tmp/a.jsonl", { lead: true }), ["--session", "/tmp/a.jsonl", "--lead"]);
	assert.deepEqual(sessionArgs(undefined, { lead: true }), ["--lead"]);
	assert.deepEqual(sessionArgs("/tmp/a.jsonl", { lead: false }), ["--session", "/tmp/a.jsonl"]);
});

test("install adds -l only for the workspace scope", () => {
	assert.deepEqual(installArgs("npm:tool", "workspace"), ["install", "npm:tool", "-l"]);
	assert.deepEqual(installArgs("npm:tool", "global"), ["install", "npm:tool"]);
});

test("a bare package name becomes an npm source", () => {
	assert.equal(normalizeInstallSource("pi-token-speed"), "npm:pi-token-speed");
	assert.equal(normalizeInstallSource("  @scope/tool  "), "npm:@scope/tool");
});

test("a prefixed source is left alone", () => {
	assert.equal(normalizeInstallSource("npm:pi-token-speed"), "npm:pi-token-speed");
	assert.equal(normalizeInstallSource("git:github.com/user/repo"), "git:github.com/user/repo");
	assert.equal(normalizeInstallSource("git@github.com:user/repo.git"), "git@github.com:user/repo.git");
	assert.equal(normalizeInstallSource("https://github.com/user/repo"), "https://github.com/user/repo");
});

test("a local path is left alone", () => {
	assert.equal(normalizeInstallSource("./local/path"), "./local/path");
	assert.equal(normalizeInstallSource("~/plugins/tool"), "~/plugins/tool");
	assert.equal(normalizeInstallSource("/opt/tool"), "/opt/tool");
});

test("a pasted install command is reduced to its source", () => {
	assert.equal(normalizeInstallSource("pi install npm:pi-token-speed"), "npm:pi-token-speed");
	assert.equal(normalizeInstallSource("pi install pi-token-speed -l"), "npm:pi-token-speed");
	assert.equal(normalizeInstallSource("pi install npm:x --local"), "npm:x");
	assert.equal(normalizeInstallSource('  "pi install npm:x"  '), "npm:x");
});

test("quotes around a bare name are removed", () => {
	assert.equal(normalizeInstallSource("'pi-token-speed'"), "npm:pi-token-speed");
});

test("empty input installs nothing", () => {
	assert.equal(normalizeInstallSource(""), undefined);
	assert.equal(normalizeInstallSource("   "), undefined);
	assert.equal(normalizeInstallSource("pi install "), undefined);
});

function existsSet(paths) {
	return async (candidate) => paths.has(candidate);
}

test("finds an executable on PATH", async () => {
	const found = await findOnPath("pi", "/opt/bin:/usr/local/bin", existsSet(new Set(["/usr/local/bin/pi"])), "darwin");
	assert.equal(found, "/usr/local/bin/pi");
});

test("returns undefined when PATH has no match", async () => {
	assert.equal(await findOnPath("pi", "/usr/bin", existsSet(new Set()), "darwin"), undefined);
	assert.equal(await findOnPath("pi", undefined, existsSet(new Set()), "darwin"), undefined);
});

test("uses the configured path without probing the shell", async () => {
	let shellCalls = 0;
	const resolver = new PiExecutableResolver({
		env: { PATH: "/usr/bin" },
		platform: "darwin",
		exists: existsSet(new Set(["/custom/pi"])),
		runShell: async () => {
			shellCalls += 1;
			return "/from/shell";
		},
	});

	assert.equal(await resolver.resolve("/custom/pi"), "/custom/pi");
	assert.equal(shellCalls, 0);
});

test("prefers PATH over the login shell", async () => {
	let shellCalls = 0;
	const resolver = new PiExecutableResolver({
		env: { PATH: "/opt/bin" },
		platform: "darwin",
		exists: existsSet(new Set(["/opt/bin/pi"])),
		runShell: async () => {
			shellCalls += 1;
			return "/from/shell";
		},
	});

	assert.equal(await resolver.resolve(""), "/opt/bin/pi");
	assert.equal(shellCalls, 0);
});

test("falls back to the login shell and memoizes the result", async () => {
	let shellCalls = 0;
	const resolver = new PiExecutableResolver({
		env: { PATH: "" },
		platform: "darwin",
		exists: existsSet(new Set(["/usr/local/bin/pi"])),
		runShell: async (file, args) => {
			shellCalls += 1;
			assert.equal(file, "/bin/zsh");
			assert.deepEqual(args, ["-lic", "command -v pi"]);
			return "/usr/local/bin/pi\n";
		},
	});

	assert.equal(await resolver.resolve(""), "/usr/local/bin/pi");
	assert.equal(await resolver.resolve(""), "/usr/local/bin/pi");
	assert.equal(shellCalls, 1, "the shell probe must run at most once per window");

	resolver.invalidate();
	assert.equal(await resolver.resolve(""), "/usr/local/bin/pi");
	assert.equal(shellCalls, 2, "invalidating re-resolves");
});

test("reports an actionable error when nothing resolves", async () => {
	const resolver = new PiExecutableResolver({
		env: { PATH: "" },
		platform: "darwin",
		exists: existsSet(new Set()),
		runShell: async () => "",
	});

	await assert.rejects(() => resolver.resolve(""), (error) => {
		assert.ok(error instanceof PiExecutableNotFoundError);
		assert.match(error.message, /pi\.executablePath/);
		return true;
	});
});

test("a failed resolution is reused for five seconds", async () => {
	const available = new Set();
	let probes = 0;
	let clock = 1_000;
	const resolver = new PiExecutableResolver({
		env: { PATH: "/opt/bin" },
		platform: "darwin",
		exists: async (candidate) => {
			probes += 1;
			return available.has(candidate);
		},
		runShell: async () => "",
		now: () => clock,
	});

	await assert.rejects(() => resolver.resolve(""));
	const afterFirst = probes;
	assert.ok(afterFirst > 0, "the first attempt probes");

	await assert.rejects(() => resolver.resolve(""));
	assert.equal(probes, afterFirst, "a second attempt inside the window reuses the failure");

	available.add("/opt/bin/pi");
	clock += 5_000;
	assert.equal(await resolver.resolve(""), "/opt/bin/pi", "the window expiring finds an installed pi");
});

test("invalidating drops a remembered failure", async () => {
	const available = new Set();
	const resolver = new PiExecutableResolver({
		env: { PATH: "/opt/bin" },
		platform: "darwin",
		exists: async (candidate) => available.has(candidate),
		runShell: async () => "",
	});

	await assert.rejects(() => resolver.resolve(""));
	available.add("/opt/bin/pi");
	resolver.invalidate();
	assert.equal(await resolver.resolve(""), "/opt/bin/pi");
});

test("ignores an empty shell probe result", async () => {
	const resolver = new PiExecutableResolver({
		env: { PATH: "" },
		platform: "darwin",
		exists: existsSet(new Set()),
		runShell: async () => "   \n",
	});
	await assert.rejects(() => resolver.resolve(""));
});

test("runPi returns stdout on success and pi's stderr on failure", async () => {
	assert.equal(await runPi("/bin/sh", ["-c", "printf done"]), "done");
	await assert.rejects(
		() => runPi("/bin/sh", ["-c", "printf 'boom: bad source' >&2; exit 3"]),
		(error) => {
			assert.equal(error.message, "boom: bad source");
			return true;
		},
	);
});

test("probes and mutations use different budgets", () => {
	assert.equal(PROBE_TIMEOUT_MS, 5_000);
	assert.equal(MUTATING_TIMEOUT_MS, 600_000);
});

test("a hung command is terminated together with its children", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-timeout-"));
	const marker = join(dir, "survived");
	try {
		await assert.rejects(
			() => runPi("/bin/sh", ["-c", `( sleep 1; touch '${marker}' )`], undefined, 100),
			/timed out/,
		);
		await new Promise((resolve) => setTimeout(resolve, 1500));
		assert.equal(existsSync(marker), false, "the grandchild must not outlive the timeout");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("multi-byte output survives chunk boundaries", async () => {
	const out = await runPi("/bin/sh", ["-c", "printf 'é%.0s' $(seq 1 200000)"]);
	assert.equal(out.length, 200000);
	assert.equal(out, "é".repeat(200000));
});

test("output beyond the cap is truncated, not buffered", async () => {
	const out = await runPi(process.execPath, ["-e", 'process.stdout.write("x".repeat(1500000))']);
	assert.equal(out.length, 1024 * 1024);
});

test("an already-cancelled token rejects without spawning", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-cancel-"));
	const marker = join(dir, "spawned");
	try {
		const token = {
			isCancellationRequested: true,
			onCancellationRequested: () => ({ dispose: () => {} }),
		};
		await assert.rejects(
			() => runPi("/bin/sh", ["-c", `touch '${marker}'`], undefined, 1000, token),
			/cancelled/,
		);
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(existsSync(marker), false, "no child was spawned");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a cancelled command is killed even when it ignores SIGTERM", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-cancel-"));
	const marker = join(dir, "pid");
	const script = `trap "" TERM; echo $$ > '${marker}'; while true; do sleep 1; done`;
	let timer;
	const token = {
		isCancellationRequested: false,
		onCancellationRequested(listener) {
			timer = setTimeout(listener, 200);
			return { dispose: () => clearTimeout(timer) };
		},
	};
	try {
		const started = Date.now();
		await assert.rejects(
			() => runPi("/bin/sh", ["-c", script], undefined, 60_000, token),
			/cancelled/,
		);
		assert.ok(Date.now() - started < 5_000, "cancellation settles immediately");

		const pid = Number(readFileSync(marker, "utf8").trim());
		const deadline = Date.now() + 3_000;
		let alive = true;
		while (alive && Date.now() < deadline) {
			try {
				process.kill(pid, 0);
			} catch {
				alive = false;
			}
			if (alive) await new Promise((resolve) => setTimeout(resolve, 50));
		}
		assert.equal(alive, false, "the process group must not outlive the cancellation");
	} finally {
		try {
			process.kill(Number(readFileSync(marker, "utf8").trim()), "SIGKILL");
		} catch {
			// Already gone or never recorded.
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

test("PATH probing stops at the first match", async () => {
	const calls = [];
	const found = await findOnPath("pi", "/a:/b:/c", async (candidate) => {
		calls.push(candidate);
		return candidate === "/a/pi" || candidate === "/b/pi";
	});
	assert.equal(found, "/a/pi");
	assert.deepEqual(calls, ["/a/pi"], "directories after the match are not probed");
});

test("PATH precedence survives a miss before the match", async () => {
	const calls = [];
	const found = await findOnPath("pi", "/a:/b:/c", async (candidate) => {
		calls.push(candidate);
		return candidate === "/b/pi";
	});
	assert.equal(found, "/b/pi");
	assert.deepEqual(calls, ["/a/pi", "/b/pi"]);
});

test("overlapping cold resolves share one probe", async () => {
	let shellCalls = 0;
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const resolver = new PiExecutableResolver({
		env: { PATH: "" },
		platform: "darwin",
		exists: async (candidate) => candidate === "/usr/local/bin/pi",
		runShell: async () => {
			shellCalls += 1;
			await gate;
			return "/usr/local/bin/pi";
		},
	});

	const first = resolver.resolve("");
	const second = resolver.resolve("");
	release();
	assert.deepEqual(await Promise.all([first, second]), ["/usr/local/bin/pi", "/usr/local/bin/pi"]);
	assert.equal(shellCalls, 1);
});

test("a probe that lands after invalidate is not cached", async () => {
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	let shellCalls = 0;
	const resolver = new PiExecutableResolver({
		env: { PATH: "" },
		platform: "darwin",
		exists: async (candidate) => candidate === "/usr/local/bin/pi" || candidate === "/other/pi",
		runShell: async () => {
			shellCalls += 1;
			await gate;
			return "/usr/local/bin/pi";
		},
	});

	const stale = resolver.resolve("");
	resolver.invalidate();
	release();
	assert.equal(await stale, "/usr/local/bin/pi");

	assert.equal(await resolver.resolve("/other/pi"), "/other/pi", "the stale result must not win");
	assert.equal(shellCalls, 1);
});
