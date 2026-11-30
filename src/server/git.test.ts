import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { getPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	killDetachedGits,
	lowPriorityCommand,
	runGit,
	runGitFull,
} from "./git";

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

describe("runGit timeoutMs", () => {
	// A shell alias stands in for a fetch that hangs: held until the test
	// releases it (so a run that waited for it fails on the test's timeout),
	// and gone within 50 ms of its git or its dir (nothing outlives the test).
	const dir = mkdtempSync(join(tmpdir(), "crb-git-test-"));
	const released = join(dir, "released");
	const slow = [
		"-c",
		`alias.slow=!while [ -d '${dir}' ] && [ ! -e '${released}' ] && kill -0 $PPID 2>/dev/null; do sleep 0.05; done`,
		"slow",
	];
	afterAll(() => {
		writeFileSync(released, "");
		rmSync(dir, { recursive: true, force: true });
	});

	it("kills git after the timeout and fails", async () => {
		await expect(runGit(".", slow, { timeoutMs: 200 })).rejects.toThrow(
			/timed out/,
		);
	});

	it("resolves empty with allowFailure", async () => {
		expect(
			await runGit(".", slow, { timeoutMs: 200, allowFailure: true }),
		).toBe("");
	});

	it("kills git's own children too (a helper that hangs)", async () => {
		const pidFile = join(dir, "sleep.pid");
		// git → sh (the alias) → sleep, a grandchild that writes its pid.
		const hang = [
			"-c",
			`alias.hang=!sleep 30 & echo $! > '${pidFile}'; wait`,
			"hang",
		];
		await expect(runGit(".", hang, { timeoutMs: 500 })).rejects.toThrow(
			/timed out/,
		);
		const pid = Number(readFileSync(pidFile, "utf8").trim());
		expect(pid).toBeGreaterThan(0);
		await expect
			.poll(() => alive(pid), { timeout: 2000, interval: 50 })
			.toBe(false);
	});

	/** A timed git whose alias leaves a grandchild, its pid in `pidFile`. */
	const hanging = (pidFile: string) => [
		"-c",
		`alias.hang=!sleep 30 & echo $! > '${pidFile}'; wait`,
		"hang",
	];
	const pidOf = async (pidFile: string) => {
		await expect
			.poll(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim(), {
				timeout: 5000,
				interval: 20,
			})
			.toBeTruthy();
		return Number(readFileSync(pidFile, "utf8").trim());
	};

	it("kills timed gits still running when crb shuts down (Ctrl-C misses their group)", async () => {
		const pidFile = join(dir, "shutdown.pid");
		const run = runGit(".", hanging(pidFile), { timeoutMs: 30_000 });
		const pid = await pidOf(pidFile);
		expect(alive(pid)).toBe(true);
		killDetachedGits();
		await expect(run).rejects.toThrow();
		await expect
			.poll(() => alive(pid), { timeout: 2000, interval: 50 })
			.toBe(false);
	});

	it("kills them when the process exits, however it exits", async () => {
		const pidFile = join(dir, "exit.pid");
		const script = join(dir, "exit.mts");
		writeFileSync(
			script,
			`import { readFileSync } from "node:fs";
import { runGit } from ${JSON.stringify(join(process.cwd(), "src/server/git.ts"))};
runGit(".", ${JSON.stringify(hanging(pidFile))}, { timeoutMs: 30_000 }).catch(() => {});
const wait = setInterval(() => {
	try {
		if (readFileSync(${JSON.stringify(pidFile)}, "utf8").trim()) {
			clearInterval(wait);
			process.exit(0);
		}
	} catch {}
}, 20);
`,
		);
		execFileSync(join(process.cwd(), "node_modules/.bin/tsx"), [script], {
			timeout: 20_000,
		});
		const pid = Number(readFileSync(pidFile, "utf8").trim());
		await expect
			.poll(() => alive(pid), { timeout: 2000, interval: 50 })
			.toBe(false);
	});

	it("stops git when aborted, and never starts it once aborted", async () => {
		const stop = new AbortController();
		const run = runGit(".", slow, { signal: stop.signal });
		setTimeout(() => stop.abort(), 100);
		await expect(run).rejects.toThrow(/stopped/);
		await expect(
			runGit(".", ["rev-parse", "HEAD"], { signal: stop.signal }),
		).rejects.toThrow(/stopped/);
		expect(
			await runGit(".", ["rev-parse", "HEAD"], {
				signal: stop.signal,
				allowFailure: true,
			}),
		).toBe("");
	});
});

describe("lowPriority (CAR-353)", () => {
	// git's first child, an alias's shell, says its own niceness: started
	// before crb could set it on git's pid, it must already have it.
	const niceOfChild = ["-c", "alias.nice=!ps -o ni= -p $$", "nice"];
	const posix = process.platform !== "win32";

	it("POSIX: starts git under nice -n 19, and runGitFull does", async () => {
		expect(lowPriorityCommand(["-C", "x", "status"], "linux", {})).toEqual({
			command: "nice",
			args: ["-n", "19", "git", "-C", "x", "status"],
			env: {},
		});
		if (!posix) return;
		// A stand-in `nice` first on PATH says how it was called.
		const dir = mkdtempSync(join(tmpdir(), "crb-nice-"));
		try {
			writeFileSync(join(dir, "nice"), '#!/bin/sh\necho "nice $*"\n', {
				mode: 0o755,
			});
			const { stdout } = await runGitFull(".", ["--version"], {
				lowPriority: true,
				timeoutMs: 30_000,
				env: { PATH: `${dir}:${process.env.PATH}` },
			});
			expect(stdout.toString().trim()).toBe("nice -n 19 git -C . --version");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it.skipIf(!posix)(
		"git's children run at the lowest priority from their start",
		async () => {
			const { code, stdout } = await runGitFull(".", niceOfChild, {
				lowPriority: true,
				timeoutMs: 30_000,
			});
			expect(code).toBe(0);
			expect(stdout.toString().trim()).toBe("19");
		},
	);

	it.skipIf(!posix)("without it, they run at crb's own", async () => {
		const { stdout } = await runGitFull(".", niceOfChild);
		expect(Number(stdout.toString().trim())).toBe(getPriority());
	});

	it("Windows' wrapper lowers its own priority before git starts, keeps git's output and exit code, and runs without crb's NODE_OPTIONS", () => {
		// The wrapper is plain node: it runs the same here. A NODE_OPTIONS
		// that would stop any node at start is crb's, never the wrapper's.
		const { command, args, env } = lowPriorityCommand(
			["-c", "alias.exit3=!echo out; exit 3", "exit3"],
			"win32",
			{ ...process.env, NODE_OPTIONS: "--require /nonexistent/crb-probe" },
		);
		expect(command).toBe(process.execPath);
		expect(env.NODE_OPTIONS).toBeUndefined();
		expect(env.PATH).toBe(process.env.PATH);
		const run = spawnSync(command, args, { encoding: "utf8", env });
		expect(run.stdout.trim()).toBe("out");
		expect(run.status).toBe(3);
		if (posix) {
			const child = lowPriorityCommand(niceOfChild, "win32", process.env);
			expect(
				spawnSync(child.command, child.args, {
					encoding: "utf8",
					env: child.env,
				}).stdout.trim(),
			).toBe("19");
		}
	});

	// Last in the file: once `nice` is found missing, low priority stays
	// plain git for this process.
	it.skipIf(!posix)(
		"with no nice on PATH, git runs at normal priority rather than not at all, said once",
		async () => {
			// A PATH with git and nothing else.
			const dir = mkdtempSync(join(tmpdir(), "crb-no-nice-"));
			const lines: string[] = [];
			const write = process.stderr.write.bind(process.stderr);
			process.stderr.write = ((chunk: string | Uint8Array) => {
				lines.push(String(chunk));
				return true;
			}) as typeof process.stderr.write;
			try {
				const git = execFileSync("sh", ["-c", "command -v git"], {
					encoding: "utf8",
				}).trim();
				symlinkSync(git, join(dir, "git"));
				const env = { PATH: dir };
				for (let i = 0; i < 2; i++) {
					const { code, stdout } = await runGitFull(".", ["--version"], {
						lowPriority: true,
						timeoutMs: 30_000,
						env,
					});
					expect(code).toBe(0);
					expect(stdout.toString()).toMatch(/^git version/);
				}
			} finally {
				process.stderr.write = write;
				rmSync(dir, { recursive: true, force: true });
			}
			expect(lines.filter((l) => l.includes("no `nice` on PATH"))).toHaveLength(
				1,
			);
		},
	);
});
