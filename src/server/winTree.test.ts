import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS } from "../../test/git-fixture";
import {
	killWindowsTree,
	parseTree,
	runBounded,
	settleDead,
	snapshotTree,
	sweepOrphans,
	sweepScript,
	sweepTree,
	type TreeMember,
	type TreeRoot,
	TreeWatch,
	treeScript,
} from "./winTree";

// Real processes (node, PowerShell's CIM look): see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const win = process.platform === "win32";

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
};

/**
 * Runs until killed, or until the test process is gone (watchOwner: a
 * runner killed mid-test never leaves these behind).
 */
const OWNER = new URL("../../scripts/owner.mjs", import.meta.url).href;
const HANG = `import(${JSON.stringify(OWNER)}).then((m) => m.watchOwner(() => process.exit(0))); setInterval(() => {}, 1000)`;

/** Pids the test started, killed after each test whatever happened. */
const strays: number[] = [];
afterEach(() => {
	vi.useRealTimers();
	for (const pid of strays.splice(0)) {
		try {
			process.kill(pid);
		} catch {
			// Gone.
		}
	}
});

/** A long-lived child of the test process (as crb's other children are). */
function sibling(options: { detached?: boolean } = {}): ChildProcess {
	const child = spawn(process.execPath, ["-e", HANG], {
		stdio: "ignore",
		windowsHide: true,
		...options,
	});
	strays.push(child.pid as number);
	return child;
}

/** Reads the first line a child prints. */
const firstLine = (child: ChildProcess) =>
	new Promise<string>((resolve) => {
		let out = "";
		child.stdout?.on("data", (d: Buffer) => {
			out += d.toString();
			if (out.includes("\n")) resolve(out.split("\n")[0] as string);
		});
	});

/**
 * A parent that starts a long-lived child, says both pids and exits: the
 * child is left an orphan of a dead pid, as a process a killed tree was
 * starting is. Detached: else Node's job object takes it with its parent.
 */
async function orphan(): Promise<{ parent: number; child: number }> {
	const parent = spawn(
		process.execPath,
		[
			"-e",
			`const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(HANG)}], { detached: true, stdio: "ignore", windowsHide: true }); c.unref(); console.log(c.pid); process.exit(0);`,
		],
		{ stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
	);
	const line = firstLine(parent);
	await new Promise((r) => parent.once("close", r));
	const child = Number(await line);
	strays.push(child);
	return { parent: parent.pid as number, child };
}

describe.runIf(win)("killing a tree (Windows)", () => {
	it("kills a process left behind by a killed tree: its parent's pid is one taskkill named", async () => {
		const since = Date.now();
		const { parent, child } = await orphan();
		expect(alive(child)).toBe(true);
		await sweepOrphans([parent], since, Date.now());
		await vi.waitFor(() => expect(alive(child)).toBe(false));
	});

	it("leaves a process started after the kill: a stranger's, under a reused pid", async () => {
		const since = Date.now();
		const { parent, child } = await orphan();
		// As if the tree had gone long before this child started.
		await sweepOrphans([parent], since - 10_000, since - 5_000);
		expect(alive(child)).toBe(true);
	});

	it("leaves a process older than the tree", async () => {
		const { parent, child } = await orphan();
		await sweepOrphans([parent], Date.now() + 5_000, Date.now() + 10_000);
		expect(alive(child)).toBe(true);
	});

	it("killWindowsTree takes the tree and never crb's other children", async () => {
		const startedAt = Date.now();
		// crb's other child, started while the tree runs (a reader, an agent).
		const other = sibling();
		// The tree: a detached root (as a timed git is) with a child of its own.
		const root = spawn(
			process.execPath,
			[
				"-e",
				`const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(HANG)}], { stdio: "ignore", windowsHide: true }); console.log(c.pid); ${HANG}`,
			],
			{
				stdio: ["ignore", "pipe", "ignore"],
				windowsHide: true,
				detached: true,
			},
		);
		strays.push(root.pid as number);
		const grandchild = Number(await firstLine(root));
		strays.push(grandchild);

		const { killed, swept } = killWindowsTree(root, startedAt);
		expect(killed).toBe(true);
		await swept;
		await vi.waitFor(() => {
			expect(alive(root.pid as number)).toBe(false);
			expect(alive(grandchild)).toBe(false);
		});
		expect(alive(other.pid as number)).toBe(true);
	});

	it("runs the same under Constrained Language Mode (no .NET calls it refuses)", () => {
		const since = Date.now();
		return orphan().then(({ parent, child }) => {
			const run = spawnSync(
				"powershell",
				[
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					`$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'\n${sweepScript([{ pid: parent, since }], Date.now())}\nexit 7`,
				],
				{ encoding: "utf8", windowsHide: true },
			);
			// 7: it ran to its end; 1 would be an error it stopped on.
			expect(run.status).toBe(7);
			return vi.waitFor(() => expect(alive(child)).toBe(false));
		});
	});
});

describe.runIf(win)(
	"killing a tree after a pid was reused (Windows, CAR-499)",
	() => {
		/** A light process that lives 10 minutes at most (ping, ~3 MB). */
		const PING = ["-n", "600", "127.0.0.1"];

		/**
		 * `n` orphans: each a ping whose parent (a cmd that started it) is
		 * gone. Their parent pids, each with its orphan's pid.
		 */
		function orphans(n: number): Map<number, number> {
			const parents: number[] = [];
			for (let k = 0; k < n; k++) {
				const cmd = spawnSync(
					"cmd",
					["/d", "/s", "/c", `"start "" /b ping ${PING.join(" ")} >nul"`],
					{
						stdio: "ignore",
						windowsHide: true,
						windowsVerbatimArguments: true,
					},
				);
				parents.push(cmd.pid);
			}
			const look = spawnSync(
				"powershell",
				[
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					'Get-CimInstance -ClassName Win32_Process -Filter "Name=\'PING.EXE\'" | ForEach-Object { "$($_.ParentProcessId) $($_.ProcessId)" }',
				],
				{ encoding: "utf8", windowsHide: true },
			);
			const want = new Set(parents);
			const found = new Map<number, number>();
			for (const line of look.stdout.split(/\r?\n/)) {
				const [parent, pid] = line.trim().split(" ").map(Number);
				if (parent && pid && want.has(parent)) {
					found.set(parent, pid);
					strays.push(pid);
				}
			}
			return found;
		}

		it("an orphan whose dead parent's pid the tree's root reused survives that tree's kill; the tree goes", async () => {
			// Windows hands a freed pid out again, sooner or later: pings are
			// started (and stopped) until one gets a dead parent's.
			const dead = orphans(40);
			expect(dead.size).toBeGreaterThan(0);
			let tree: { root: ChildProcess; startedAt: number } | null = null;
			let tries = 0;
			for (; tries < 3_000 && !tree; tries++) {
				if (tries % 200 === 199)
					for (const [parent, pid] of orphans(20)) dead.set(parent, pid);
				const startedAt = Date.now();
				const root = spawn("ping", PING, {
					stdio: "ignore",
					windowsHide: true,
				});
				const pid = root.pid as number;
				strays.push(pid);
				if (dead.has(pid)) {
					tree = { root, startedAt };
					break;
				}
				const gone = new Promise((r) => root.once("close", r));
				root.kill();
				await gone;
			}
			if (!tree) throw new Error(`no pid reused in ${tries} starts`);
			// How long finding it took, for the CI log.
			console.log(
				`CAR-499: a dead parent's pid reused after ${tries + 1} starts`,
			);
			const root = tree.root;
			const stranger = dead.get(root.pid as number) as number;
			expect(alive(stranger)).toBe(true);
			const others = [...dead.values()].filter((p) => p !== stranger);
			const { killed, swept } = killWindowsTree(root, tree.startedAt);
			expect(killed).toBe(true);
			await swept;
			await vi.waitFor(() => expect(alive(root.pid as number)).toBe(false));
			// Its parent pid is the root's, but it is older than the root.
			expect(alive(stranger)).toBe(true);
			for (const pid of others) expect(alive(pid)).toBe(true);
		}, // Finding a reused pid takes up to a few thousand process starts
		// (about 30 ms each on a CI runner).
		240_000);
	},
);

describe("killing a tree (any platform)", () => {
	it("keeps only the named pids that are gone: a live one is outside the tree", async () => {
		const live = sibling();
		const dead = spawnSync(process.execPath, ["-e", ""]).pid;
		expect(await settleDead([dead, live.pid as number])).toEqual([dead]);
	});

	it("a sweep that hangs is cut short, killed and logged; the caller goes on", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const dir = mkdtempSync(join(tmpdir(), "crb-wintree-"));
		try {
			const pidFile = join(dir, "pid");
			const lines: string[] = [];
			let settled = false;
			const run = runBounded(
				process.execPath,
				[
					"-e",
					`require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); ${HANG}`,
				],
				{ timeoutMs: 20_000, log: (l) => lines.push(l) },
			).then(() => {
				settled = true;
			});
			// A process start: on a loaded runner, past waitFor's default 1 s.
			// Fake time moves 50 ms per check, so even 10 s of looking stays
			// under the 20 s cut-off.
			await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), {
				timeout: 10_000,
			});
			const pid = Number(readFileSync(pidFile, "utf8"));
			strays.push(pid);
			expect(settled).toBe(false);
			vi.advanceTimersByTime(20_000);
			await run;
			expect(lines).toEqual([
				"crb: the sweep for a killed process tree was cut short after 20000 ms",
			]);
			await vi.waitFor(() => expect(alive(pid)).toBe(false));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it.skipIf(win)("sweepOrphans does nothing off Windows", async () => {
		const { parent, child } = await orphan();
		await sweepOrphans([parent], 0, Date.now());
		expect(alive(child)).toBe(true);
	});
});

describe.runIf(win)(
	"a tree whose root exited by itself (Windows, CAR-411)",
	() => {
		it("snapshotTree lists the root's live descendants, each with its start", async () => {
			const since = Date.now();
			const root = spawn(
				process.execPath,
				[
					"-e",
					`const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(HANG)}], { stdio: "ignore", windowsHide: true }); console.log(c.pid); ${HANG}`,
				],
				{ stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
			);
			strays.push(root.pid as number);
			const child = Number(await firstLine(root));
			strays.push(child);
			const members = (await snapshotTree(root.pid as number, since)) ?? [];
			const seen = members.find((m) => m.pid === child);
			expect(seen).toBeDefined();
			// Its CreationDate, on the same clock: after the root's spawn, by now.
			expect(seen?.born).toBeGreaterThanOrEqual(since - 1_000);
			expect(seen?.born).toBeLessThanOrEqual(Date.now() + 1_000);
			expect(members.some((m) => m.pid === root.pid)).toBe(false);
		});

		it("a crash's leftovers are swept: a tool started after the snapshot, under a layer that died with the root; never crb's other children", async () => {
			const dir = mkdtempSync(join(tmpdir(), "crb-wintree-"));
			try {
				const go = join(dir, "go");
				const toolFile = join(dir, "tool");
				const since = Date.now();
				const other = sibling();
				// A layer (the agent under a .cmd shim) that starts a tool on cue.
				const layer = `const fs = require("node:fs"); const iv = setInterval(() => { if (!fs.existsSync(${JSON.stringify(go)})) return; clearInterval(iv); const t = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(HANG)}], { detached: true, stdio: "ignore", windowsHide: true }); t.unref(); fs.writeFileSync(${JSON.stringify(toolFile)}, String(t.pid)); }, 20); ${HANG}`;
				const root = spawn(
					process.execPath,
					[
						"-e",
						`const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(layer)}], { detached: true, stdio: "ignore", windowsHide: true }); c.unref(); console.log(c.pid); ${HANG}`,
					],
					{ stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
				);
				strays.push(root.pid as number);
				const mid = Number(await firstLine(root));
				strays.push(mid);
				const watch = new TreeWatch(root.pid as number, since);
				await watch.learn();
				writeFileSync(go, "");
				await vi.waitFor(() => expect(existsSync(toolFile)).toBe(true), {
					timeout: 10_000,
				});
				const tool = Number(readFileSync(toolFile, "utf8"));
				strays.push(tool);
				// The crash: the layer, then the root (the shim ends with it).
				process.kill(mid);
				await vi.waitFor(() => expect(alive(mid)).toBe(false));
				const exit = new Promise((r) => root.once("exit", r));
				root.kill();
				await exit;
				expect(alive(tool)).toBe(true);
				await watch.exited();
				await vi.waitFor(() => expect(alive(tool)).toBe(false));
				expect(alive(other.pid as number)).toBe(true);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

		/** A live parent with a child, and the parent's start as a snapshot sees it. */
		async function family(): Promise<{
			since: number;
			parent: number;
			child: number;
			born: number;
		}> {
			const since = Date.now();
			const parent = spawn(
				process.execPath,
				[
					"-e",
					`const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(HANG)}], { stdio: "ignore", windowsHide: true }); console.log(c.pid); ${HANG}`,
				],
				{ stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
			);
			strays.push(parent.pid as number);
			const child = Number(await firstLine(parent));
			strays.push(child);
			const seen = ((await snapshotTree(process.pid, since)) ?? []).find(
				(m) => m.pid === parent.pid,
			);
			expect(seen).toBeDefined();
			return {
				since,
				parent: parent.pid as number,
				child,
				born: seen?.born as number,
			};
		}

		it("a live process under a member's pid that started at another time reused it: it and its children are left", async () => {
			const { since, parent, child, born } = await family();
			await sweepTree(
				[{ pid: parent, since: since - 20_000, born: born - 10_000 }],
				Date.now(),
			);
			expect(alive(parent)).toBe(true);
			expect(alive(child)).toBe(true);
		});

		it("a member still running (it started at its snapshot's time) goes, with its children", async () => {
			const { since, parent, child, born } = await family();
			await sweepTree([{ pid: parent, since, born }], Date.now());
			await vi.waitFor(() => {
				expect(alive(parent)).toBe(false);
				expect(alive(child)).toBe(false);
			});
		});

		it("a later look still finds a known member whose parent died (by its pid and start), and its children; not one under its pid with another start", async () => {
			const since = Date.now();
			const parent = spawn(
				process.execPath,
				[
					"-e",
					`const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(`const g = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(HANG)}], { stdio: "ignore", windowsHide: true }); console.log(g.pid); ${HANG}`)}], { detached: true, stdio: ["ignore", "pipe", "ignore"], windowsHide: true }); c.stdout.once("data", (d) => { console.log(c.pid + " " + String(d).trim()); }); ${HANG}`,
				],
				{ stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
			);
			strays.push(parent.pid as number);
			const [member, grandchild] = (await firstLine(parent))
				.split(" ")
				.map(Number) as [number, number];
			strays.push(member, grandchild);
			const first = (await snapshotTree(parent.pid as number, since)) ?? [];
			const seen = first.find((m) => m.pid === member);
			expect(seen).toBeDefined();
			// Its parent dies: no longer under the root.
			const exit = new Promise((r) => parent.once("exit", r));
			parent.kill();
			await exit;
			// A root it isn't under, and nothing new under it: found as known.
			const later =
				(await snapshotTree(process.pid, Date.now(), [seen as TreeMember])) ??
				[];
			expect(later.map((m) => m.pid)).toEqual(
				expect.arrayContaining([member, grandchild]),
			);
			const stranger =
				(await snapshotTree(process.pid, Date.now(), [
					{ pid: member, born: (seen as TreeMember).born - 10_000 },
				])) ?? [];
			expect(stranger.map((m) => m.pid)).not.toContain(member);
		});

		it("both scripts run under Constrained Language Mode", async () => {
			const { since, parent, child, born } = await family();
			const clm = (script: string) =>
				spawnSync(
					"powershell",
					[
						"-NoProfile",
						"-NonInteractive",
						"-Command",
						`$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'\n${script}\nexit 7`,
					],
					{ encoding: "utf8", windowsHide: true },
				);
			const look = clm(treeScript(process.pid, since, [{ pid: parent, born }]));
			expect(look.status).toBe(7);
			expect(parseTree(look.stdout).map((m) => m.pid)).toContain(child);
			const sweep = clm(
				sweepScript([{ pid: parent, since, born }], Date.now()),
			);
			expect(sweep.status).toBe(7);
			await vi.waitFor(() => expect(alive(child)).toBe(false));
		});
	},
);

describe("a tree whose root exited by itself (any platform, CAR-411)", () => {
	it("parseTree reads treeScript's lines (pid, CreationDate ticks) and skips anything else", () => {
		const at = Date.UTC(2026, 11, 7, 10, 0, 0, 123);
		const ticks = (
			(BigInt(at) + 62_135_596_800_000n) * 10_000n +
			4_567n
		).toString();
		expect(
			parseTree(`4321 ${ticks}\r\nWARNING: x\n\n 8765 ${ticks} \n`),
		).toEqual([
			{ pid: 4321, born: at },
			{ pid: 8765, born: at },
		]);
	});

	it("sweepScript gives each root its own window, and a known start only where given", () => {
		const script = sweepScript(
			[
				{ pid: 11, since: 1_000 },
				{ pid: 22, since: 2_000, born: 2_000 },
			],
			3_000,
		);
		const t = (ms: number) =>
			((BigInt(ms) + 62_135_596_800_000n) * 10_000n).toString();
		expect(script).toContain(`$dead[11] = [long]${t(900)}`);
		expect(script).toContain("$born[11] = [long]0");
		expect(script).toContain(`$dead[22] = [long]${t(1_900)}`);
		expect(script).toContain(`$born[22] = [long]${t(2_000)}`);
		expect(script).toContain(`$end = [long]${t(3_100)}`);
	});

	/** A TreeWatch whose looks the test answers, with a set clock and a recorded sweep. */
	function watched(root = 100, spawnedAt = 5_000) {
		const looks: Array<{
			known: TreeMember[];
			give: (m: TreeMember[] | null) => void;
			fail: (e: Error) => void;
		}> = [];
		let clock = 0;
		const sweeps: Array<{ roots: TreeRoot[]; until: number }> = [];
		const watch = new TreeWatch(root, spawnedAt, {
			snapshot: (pid, since, known = []) => {
				expect([pid, since]).toEqual([root, spawnedAt]);
				return new Promise<TreeMember[] | null>((give, fail) => {
					looks.push({ known, give, fail });
				});
			},
			sweep: async (roots, until) => {
				sweeps.push({ roots, until });
			},
			now: () => clock,
		});
		/** The next look asked for. */
		const look = async () => {
			await vi.waitFor(() => expect(looks.length).toBeGreaterThan(0));
			return looks.shift() as (typeof looks)[number];
		};
		return {
			watch,
			sweeps,
			look,
			pending: () => looks.length,
			at: (t: number) => {
				clock = t;
			},
		};
	}

	it("an exit crb didn't ask for sweeps the root (its pid and spawn time) and every member a look saw, each in its own window, up to the exit", async () => {
		const w = watched();
		void w.watch.learn();
		const first = await w.look();
		expect(first.known).toEqual([]);
		const exited = w.watch.exited(9_000);
		expect(exited).not.toBeNull();
		// It waits for the look under way.
		await Promise.resolve();
		expect(w.sweeps).toEqual([]);
		first.give([{ pid: 200, born: 6_000 }]);
		await exited;
		expect(w.sweeps).toEqual([
			{
				roots: [
					{ pid: 100, since: 5_000 },
					{ pid: 200, since: 6_000, born: 6_000 },
				],
				until: 9_000,
			},
		]);
	});

	it("no look, a failed one or one that says nothing: the root alone", async () => {
		const bare = watched();
		await bare.watch.exited(9_000);
		expect(bare.sweeps[0]?.roots).toEqual([{ pid: 100, since: 5_000 }]);
		for (const answer of ["reject", "null"] as const) {
			const w = watched();
			void w.watch.learn();
			const look = await w.look();
			const exited = w.watch.exited(9_000);
			if (answer === "reject") look.fail(new Error("no CIM"));
			else look.give(null);
			await exited;
			expect(w.sweeps[0]?.roots).toEqual([{ pid: 100, since: 5_000 }]);
		}
	});

	it("a later look (a turn's) adds what started since, and is given the members it knows", async () => {
		const w = watched();
		void w.watch.learn();
		(await w.look()).give([{ pid: 200, born: 6_000 }]);
		// A layer session/new started after the first look.
		void w.watch.learn();
		const second = await w.look();
		expect(second.known).toEqual([{ pid: 200, born: 6_000 }]);
		second.give([
			{ pid: 200, born: 6_000 },
			{ pid: 300, born: 7_000 },
		]);
		expect((await w.watch.members()).map((m) => m.pid)).toEqual([200, 300]);
		await w.watch.exited(9_000);
		expect(w.sweeps[0]?.roots).toEqual([
			{ pid: 100, since: 5_000 },
			{ pid: 200, since: 6_000, born: 6_000 },
			{ pid: 300, since: 7_000, born: 7_000 },
		]);
	});

	it("a member a later look finds gone has its window closed at that look's end: its pid reused later is never taken for it", async () => {
		const w = watched();
		void w.watch.learn();
		(await w.look()).give([
			{ pid: 200, born: 6_000 },
			{ pid: 300, born: 6_500 },
		]);
		void w.watch.learn();
		const second = await w.look();
		w.at(8_000);
		// 200 died mid-session; 300 runs on.
		second.give([{ pid: 300, born: 6_500 }]);
		// A failed look closes nothing.
		void w.watch.learn();
		w.at(8_500);
		(await w.look()).give(null);
		// The gone one is no longer asked about.
		void w.watch.learn();
		const fourth = await w.look();
		expect(fourth.known).toEqual([{ pid: 300, born: 6_500 }]);
		// 200 again, under another start: a new member, its own window.
		w.at(8_800);
		fourth.give([
			{ pid: 300, born: 6_500 },
			{ pid: 200, born: 8_700 },
		]);
		await w.watch.exited(9_000);
		expect(w.sweeps[0]?.roots).toEqual([
			{ pid: 100, since: 5_000 },
			{ pid: 200, since: 8_700, born: 8_700 },
			{ pid: 300, since: 6_500, born: 6_500 },
		]);
		const w2 = watched();
		void w2.watch.learn();
		(await w2.look()).give([{ pid: 200, born: 6_000 }]);
		void w2.watch.learn();
		const gone = await w2.look();
		w2.at(8_000);
		gone.give([]);
		await w2.watch.exited(9_000);
		expect(w2.sweeps[0]?.roots).toEqual([
			{ pid: 100, since: 5_000 },
			{ pid: 200, since: 6_000, born: 6_000, until: 8_000 },
		]);
	});

	it("sweepScript closes a root's window at its own `until` when earlier than the end", () => {
		const t = (ms: number) =>
			((BigInt(ms) + 62_135_596_800_000n) * 10_000n).toString();
		const script = sweepScript(
			[
				{ pid: 11, since: 1_000, until: 2_000 },
				{ pid: 22, since: 1_000, until: 5_000 },
			],
			3_000,
		);
		expect(script).toContain(`$until[11] = [long]${t(2_100)}`);
		expect(script).toContain("$until[22] = $end");
	});

	it("parseTree drops a last line cut mid-way (a look cut short)", () => {
		const at = Date.UTC(2026, 11, 7, 10, 0, 0, 0);
		const ticks = ((BigInt(at) + 62_135_596_800_000n) * 10_000n).toString();
		expect(parseTree(`4321 ${ticks}\n8765 ${ticks.slice(0, 6)}`)).toEqual([
			{ pid: 4321, born: at },
		]);
	});

	it("a stop crb asked for (signalled) is its kill's to sweep: no look, no second sweep; nor a second exit", async () => {
		const w = watched();
		w.watch.signalled();
		expect(w.watch.exited(9_000)).toBeNull();
		await w.watch.learn();
		expect(w.pending()).toBe(0);
		const once = watched();
		await once.watch.exited(9_000);
		expect(once.watch.exited(9_500)).toBeNull();
		expect(once.sweeps).toHaveLength(1);
	});

	it("a look cut short logs as a look, not a sweep", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const lines: string[] = [];
		const run = runBounded(process.execPath, ["-e", HANG], {
			timeoutMs: 5_000,
			capture: true,
			what: "the look at an agent's process tree",
			log: (l) => lines.push(l),
		});
		vi.advanceTimersByTime(5_000);
		expect(await run).toMatchObject({ ok: false });
		expect(lines).toEqual([
			"crb: the look at an agent's process tree was cut short after 5000 ms",
		]);
	});

	it.skipIf(win)(
		"snapshotTree and sweepTree do nothing off Windows",
		async () => {
			const { parent, child } = await orphan();
			expect(await snapshotTree(process.pid, 0)).toEqual([]);
			await sweepTree([{ pid: parent, since: 0 }], Date.now());
			expect(alive(child)).toBe(true);
		},
	);
});
