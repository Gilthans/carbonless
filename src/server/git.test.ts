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
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { quietFor } from "../../test/sleep";
import { catFileCount, closeCatFiles, readObject } from "./catFile";
import {
	gitChildren,
	gitSlotStats,
	inBackground,
	killDetachedGits,
	lowPriorityCommand,
	runGit,
	runGitFull,
	useGitSlots,
} from "./git";
import { GitSlots } from "./gitSlots";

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

describe.skipIf(process.platform === "win32")(
	"how many gits run at once (CAR-368)",
	// Real gits on a loaded machine.
	{ timeout: 30_000 },
	() => {
		// Each held git's alias marks `<name>.started`, then waits for
		// `<name>.go` (or its dir going, or its git ending): real gits, held
		// until the test lets each one go.
		const dir = mkdtempSync(join(tmpdir(), "crb-slots-test-"));
		const hold = (name: string) => [
			"-c",
			`alias.hold=!f() { : > "$1.started"; while [ -d '${dir}' ] && [ ! -e "$1.go" ] && kill -0 $PPID 2>/dev/null; do sleep 0.02; done; }; f`,
			"hold",
			join(dir, name),
		];
		const started = (name: string) => existsSync(join(dir, `${name}.started`));
		const go = (name: string) => writeFileSync(join(dir, `${name}.go`), "");
		const waitStarted = (name: string) =>
			expect.poll(() => started(name), { timeout: 10_000 }).toBe(true);
		let restore: () => void = () => {};
		afterEach(async () => {
			restore();
			await closeCatFiles();
		});
		afterAll(() => rmSync(dir, { recursive: true, force: true }));

		it("never runs more than the slots; each exit starts the next", async () => {
			restore = useGitSlots(new GitSlots(2));
			const names = ["a0", "a1", "a2", "a3", "a4"];
			const runs = names.map((n) => runGit(".", hold(n)));
			await waitStarted("a0");
			await waitStarted("a1");
			await quietFor(200, "a third git starting while two hold the slots");
			expect(names.filter(started)).toEqual(["a0", "a1"]);
			expect(gitSlotStats()).toMatchObject({ running: 2, queuedForeground: 3 });
			// The leak check sees the queued ones too.
			expect(
				gitChildren().filter((c) => c.startsWith("(queued) ")),
			).toHaveLength(3);
			for (const [i, n] of names.entries()) {
				go(n);
				await runs[i];
				const next = names[i + 2];
				if (next) await waitStarted(next);
				expect(gitSlotStats().running).toBeLessThanOrEqual(2);
			}
			expect(gitSlotStats()).toMatchObject({ running: 0, peak: 2 });
		});

		it("a request's git queued behind background ones starts first", async () => {
			restore = useGitSlots(new GitSlots(2, 2));
			const f0 = runGit(".", hold("b-f0"));
			const f1 = runGit(".", hold("b-f1"));
			await waitStarted("b-f0");
			await waitStarted("b-f1");
			// Compaction's way in (inBackground), and maintenance's (lowPriority).
			const bg = inBackground(() => runGit(".", hold("b-bg")));
			const low = runGit(".", hold("b-low"), { lowPriority: true });
			const fg = runGit(".", hold("b-fg"));
			expect(gitSlotStats()).toMatchObject({
				queuedForeground: 1,
				queuedBackground: 2,
			});
			go("b-f0");
			await f0;
			await waitStarted("b-fg");
			expect(started("b-bg")).toBe(false);
			go("b-f1");
			await f1;
			await waitStarted("b-bg");
			for (const n of ["b-fg", "b-bg", "b-low"]) go(n);
			await Promise.all([fg, bg, low]);
		});

		it("cat-file --batch processes and attached gits take no slot: no deadlock with them open", async () => {
			restore = useGitSlots(new GitSlots(1));
			const head = (await runGit(".", ["rev-parse", "HEAD"])).trim();
			// A long-running reader stays open after the read.
			expect(await readObject(".", head)).not.toBeNull();
			expect(catFileCount()).toBe(1);
			expect(gitSlotStats().running).toBe(0);
			expect((await runGit(".", ["rev-parse", "HEAD"])).trim()).toBe(head);
			// The one slot held: an attached git (it may wait on the terminal)
			// still runs, and the reader still reads.
			const held = runGit(".", hold("c-held"));
			await waitStarted("c-held");
			expect(
				(
					await runGit(".", ["rev-parse", "HEAD"], {
						attached: true,
						timeoutMs: 30_000,
					})
				).trim(),
			).toBe(head);
			expect(await readObject(".", head)).not.toBeNull();
			go("c-held");
			await held;
		});

		it("a queued git's timeout counts from its start; an abort drops it from the queue", async () => {
			restore = useGitSlots(new GitSlots(1));
			const held = runGit(".", hold("t-held"));
			await waitStarted("t-held");
			let settled = false;
			// allowFailure: once started, a loaded machine may take its 200 ms.
			const timed = runGitFull(".", ["rev-parse", "HEAD"], {
				timeoutMs: 200,
				allowFailure: true,
			}).finally(() => {
				settled = true;
			});
			const stop = new AbortController();
			const aborted = runGit(".", hold("t-aborted"), { signal: stop.signal });
			expect(gitSlotStats().queuedForeground).toBe(2);
			stop.abort();
			await expect(aborted).rejects.toThrow(/stopped/);
			expect(gitSlotStats().queuedForeground).toBe(1);
			await quietFor(400, "the queued git timing out before it started");
			expect(settled).toBe(false);
			go("t-held");
			await held;
			await timed;
			expect(started("t-aborted")).toBe(false);
		});
	},
);
