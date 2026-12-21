import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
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
import { lowPriorityCommand, WRAPPER_PID_FD } from "./git";
import type { Tracer } from "./trace";
import {
	type BoundTimers,
	CHECKED_KILL_MS,
	checkedKillScript,
	FRESH_LOOK_MS,
	KILL_BUDGET_MS,
	killTreesSync,
	killWindowsTree,
	LATE_LOOKS,
	LOOK_SCRIPT,
	LOOK_TIMEOUT_MS,
	type LookAnswer,
	look,
	type Proc,
	parseStopped,
	parseTable,
	runBounded,
	SLACK_MS,
	snapshotTree,
	sweepOrphans,
	sweepTree,
	type TreeMember,
	type TreeRoot,
	TreeSweep,
	TreeWatch,
	treeOf,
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

	it("a first look cut at its bound (CAR-595): the root goes by its handle, and a later look takes its child and grandchild; never crb's other children", async () => {
		const startedAt = Date.now();
		const other = sibling();
		// A detached root (a timed git) whose child is outside its job (as
		// git's helpers are: git.exe has none), with a child of its own.
		const grandchildOf = `const g = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(HANG)}], { stdio: "ignore", windowsHide: true }); console.log(g.pid); ${HANG}`;
		const childOf = `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(grandchildOf)}], { detached: true, stdio: ["ignore", "pipe", "ignore"], windowsHide: true }); c.stdout.once("data", (d) => console.log(c.pid + " " + d.toString().trim())); ${HANG}`;
		const root = spawn(process.execPath, ["-e", childOf], {
			stdio: ["ignore", "pipe", "ignore"],
			windowsHide: true,
			detached: true,
		});
		const bornBy = Date.now();
		strays.push(root.pid as number);
		const [child, grandchild] = (await firstLine(root))
			.split(" ")
			.map(Number) as [number, number];
		strays.push(child, grandchild);
		let looks = 0;
		const { swept, outcome } = killWindowsTree(
			root,
			{ since: startedAt, bornBy },
			{
				look: () => (++looks === 1 ? Promise.resolve("timeout") : look()),
			},
		);
		await swept;
		expect(await outcome).toMatchObject({
			fallback: "late-look",
			lookTimedOut: true,
		});
		await vi.waitFor(() => {
			expect(alive(root.pid as number)).toBe(false);
			expect(alive(child)).toBe(false);
			expect(alive(grandchild)).toBe(false);
		});
		expect(alive(other.pid as number)).toBe(true);
	});

	it("a checked kill (CAR-595) stops a process only while it runs under its pid with the start the look saw, under Constrained Language Mode too", async () => {
		const target = sibling();
		const spared = sibling();
		const table = (await look()) ?? [];
		const t = table.find((p) => p.pid === target.pid) as Proc;
		const s = table.find((p) => p.pid === spared.pid) as Proc;
		expect(t).toBeDefined();
		expect(s).toBeDefined();
		const run = spawnSync(
			"powershell",
			[
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				`$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'\n${checkedKillScript(
					[
						t,
						// Another start under its pid: one that reused it.
						{ ...s, born: s.born + 2 * SLACK_MS },
					],
				)}`,
			],
			{ encoding: "utf8", windowsHide: true },
		);
		expect(run.stdout).toContain("END");
		expect(parseStopped(run.stdout)).toEqual([target.pid]);
		await vi.waitFor(() => expect(alive(target.pid as number)).toBe(false));
		expect(alive(spared.pid as number)).toBe(true);
	});

	it("the look runs the same under Constrained Language Mode (no .NET calls it refuses)", async () => {
		const { parent, child } = await orphan();
		const run = spawnSync(
			"powershell",
			[
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				`$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'\n${LOOK_SCRIPT}`,
			],
			{ encoding: "utf8", windowsHide: true },
		);
		expect(run.status).toBe(0);
		const table = parseTable(run.stdout) ?? [];
		expect(table.find((p) => p.pid === child)?.ppid).toBe(parent);
	});
});

describe.runIf(win)(
	"killing a tree after a pid was reused (Windows, CAR-499)",
	() => {
		/** A root that starts a child at once (`detached`: outside its job). */
		async function rootWithChild(detached: boolean) {
			const since = Date.now();
			const root = spawn(
				process.execPath,
				[
					"-e",
					`const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(HANG)}], { detached: ${detached}, stdio: "ignore", windowsHide: true }); c.unref(); console.log(c.pid); ${HANG}`,
				],
				{ stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
			);
			const bornBy = Date.now();
			strays.push(root.pid as number);
			const child = Number(await firstLine(root));
			strays.push(child);
			return { root, child, since, bornBy };
		}

		// A real reuse can't be made on cue: on the CI runner no dead
		// parent's pid came back in 3000 process starts, nor right after it
		// died in 300 tries. So the reuse is played by the start times: the
		// tree as crb knows it starts more than 2 x SLACK_MS after the
		// root's child did, which then reads as an orphan of a dead parent
		// whose pid the root took (its parent pid the root's, older than
		// the tree). taskkill /t took it by its parent pid alone.
		it("a process under the root's pid that is older than the tree survives its kill; the root goes", async () => {
			const { root, child } = await rootWithChild(true);
			const seen = (await look())?.find((p) => p.pid === child);
			expect(seen).toBeDefined();
			const since = (seen as Proc).born + 2 * SLACK_MS + 1;
			const { killed, swept } = killWindowsTree(root, {
				since,
				bornBy: Date.now(),
			});
			expect(killed).toBe(true);
			await swept;
			await vi.waitFor(() => expect(alive(root.pid as number)).toBe(false));
			expect(alive(child)).toBe(true);
		});

		it("a child the root started at once (its start in the root's tick) goes with it", async () => {
			const { root, child, since, bornBy } = await rootWithChild(true);
			const { swept } = killWindowsTree(root, { since, bornBy });
			await swept;
			await vi.waitFor(() => {
				expect(alive(root.pid as number)).toBe(false);
				expect(alive(child)).toBe(false);
			});
		});

		it("crb's exit (killTreesSync): one blocking look, the tree killed by pid, the root by its handle, all before it returns", async () => {
			const { root, child, since, bornBy } = await rootWithChild(true);
			killTreesSync([{ child: root, spawned: { since, bornBy } }]);
			// Killed already: only the processes' going is waited for.
			await vi.waitFor(() => {
				expect(alive(root.pid as number)).toBe(false);
				expect(alive(child)).toBe(false);
			});
		});

		it("a process's CreationDate is never more than SLACK_MS before Date.now() taken before its spawn (the window's slack)", async () => {
			const starts: Array<{ pid: number; before: number }> = [];
			for (let n = 0; n < 20; n++) {
				const before = Date.now();
				const c = spawn(process.execPath, ["-e", HANG], {
					stdio: "ignore",
					windowsHide: true,
				});
				strays.push(c.pid as number);
				starts.push({ pid: c.pid as number, before });
			}
			const table = (await look()) ?? [];
			const early = starts.map(({ pid, before }) => {
				const p = table.find((q) => q.pid === pid);
				expect(p).toBeDefined();
				return before - (p as Proc).born;
			});
			for (const e of early) expect(e).toBeLessThan(SLACK_MS);
		});
	},
);

describe("the rules of a tree kill, on fixed process tables (any platform, CAR-499)", () => {
	const P = (pid: number, ppid: number, born: number): Proc => ({
		pid,
		ppid,
		born,
	});
	const sorted = (pids: number[]) => [...pids].sort((a, b) => a - b);

	it("a child of a taken process is taken only when it started no earlier than its parent: one in the same tick is, an older one under a reused pid isn't", () => {
		const sweep = new TreeSweep(
			[{ pid: 10, since: 1_000, live: true, bornBy: 1_005 }],
			Number.POSITIVE_INFINITY,
		);
		const table = [
			P(10, 1, 1_003),
			P(11, 10, 1_003), // same tick as the root
			P(12, 10, 1_500),
			P(13, 12, 1_600),
			P(14, 12, 1_499), // older than its parent 12: a stranger's
			P(20, 10, 900), // older than the root: an orphan under a reused pid
			P(21, 20, 950),
			P(30, 1, 1_200), // not the tree's
		];
		expect(sorted(sweep.take(table, 2_000))).toEqual([10, 11, 12, 13]);
	});

	it("a live root's children started after the tree did, less SLACK_MS", () => {
		const sweep = new TreeSweep(
			[{ pid: 10, since: 1_000, live: true, bornBy: 1_005 }],
			Number.POSITIVE_INFINITY,
		);
		const table = [
			P(10, 1, 500),
			P(11, 10, 1_000 - SLACK_MS - 1),
			P(12, 10, 1_000 - SLACK_MS),
		];
		expect(sorted(sweep.take(table, 2_000))).toEqual([10, 12]);
	});

	it("crb's live root is the process under its pid only when it started by spawn()'s return plus SLACK_MS: a later one reused the pid, and the root's window ends where it started", () => {
		const sweep = new TreeSweep(
			[{ pid: 10, since: 1_000, live: true, bornBy: 1_005 }],
			Number.POSITIVE_INFINITY,
		);
		const table = [
			P(10, 1, 1_005 + SLACK_MS + 1), // the reuser
			P(11, 10, 1_400), // the reuser's child
			P(12, 10, 1_050), // the dead root's orphan: still the tree's
		];
		expect(sweep.take(table, 2_000)).toEqual([12]);
		const exact = new TreeSweep(
			[{ pid: 10, since: 1_000, live: true, bornBy: 1_005 }],
			Number.POSITIVE_INFINITY,
		);
		expect(exact.take([P(10, 1, 1_005 + SLACK_MS)], 2_000)).toEqual([10]);
	});

	it("a dead root's window runs from since less SLACK_MS to its end plus SLACK_MS", () => {
		const sweep = new TreeSweep(
			[{ pid: 10, since: 1_000, until: 2_000 }],
			5_000,
		);
		const table = [
			P(11, 10, 1_000 - SLACK_MS - 1),
			P(12, 10, 1_000 - SLACK_MS),
			P(13, 10, 2_000 + SLACK_MS),
			P(14, 10, 2_000 + SLACK_MS + 1),
		];
		expect(sorted(sweep.take(table, 6_000))).toEqual([12, 13]);
	});

	it("a known member still running under its pid with its start is taken, with its children; under another start it is a stranger, never taken", () => {
		const sweep = new TreeSweep(
			[{ pid: 10, since: 1_000, born: 1_000 }],
			5_000,
		);
		expect(
			sorted(sweep.take([P(10, 2, 1_000 + SLACK_MS), P(11, 10, 1_200)], 3_000)),
		).toEqual([10, 11]);
		const other = new TreeSweep(
			[{ pid: 10, since: 1_000, born: 1_000 }],
			5_000,
		);
		expect(
			other.take([P(10, 2, 1_000 + SLACK_MS + 1), P(11, 10, 1_200)], 3_000),
		).toEqual([]);
	});

	it("a child started after its parent was killed (plus SLACK_MS) isn't the tree's", () => {
		const sweep = new TreeSweep(
			[{ pid: 10, since: 1_000, live: true, bornBy: 1_005 }],
			Number.POSITIVE_INFINITY,
		);
		expect(sweep.take([P(10, 1, 1_003)], 2_000)).toEqual([10]);
		sweep.killed([10], 3_000);
		const later = [
			P(10, 1, 1_003),
			P(15, 10, 3_000 + SLACK_MS),
			P(16, 10, 3_000 + SLACK_MS + 1),
		];
		expect(sweep.take(later, 4_000)).toEqual([15]);
		expect(sweep.take(later, 4_000)).toEqual([]);
	});

	it("a root that exited by itself ends its window there: what starts under its pid later isn't the tree's", () => {
		const sweep = new TreeSweep(
			[{ pid: 10, since: 1_000, live: true, bornBy: 1_005 }],
			Number.POSITIVE_INFINITY,
		);
		sweep.ended(10, 1_500);
		const table = [
			P(11, 10, 1_400),
			P(12, 10, 1_500 + SLACK_MS + 1), // under the pid's next owner
		];
		expect(sweep.take(table, 9_000)).toEqual([11]);
	});

	/** A fake ChildProcess: crb's handle on root 10. */
	function fakeRoot() {
		const child = Object.assign(new EventEmitter(), {
			pid: 10,
			exitCode: null as number | null,
			signalCode: null as string | null,
			kill: vi.fn(() => true),
		});
		return child;
	}

	it("a slow look never kills the root before it ran; once it answers, the git's children go with it (the wrapper's job would have taken git first)", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const child = fakeRoot();
		let answer: (t: Proc[] | null) => void = () => {};
		const table = [P(10, 1, 1_003), P(11, 10, 1_200), P(12, 11, 1_300)];
		let looks = 0;
		const terminated: number[] = [];
		const { swept } = killWindowsTree(
			child as unknown as ChildProcess,
			{ since: 1_000, bornBy: 1_005 },
			{
				look: () => {
					looks++;
					if (looks === 1)
						return new Promise<Proc[] | null>((r) => {
							answer = r;
						});
					return Promise.resolve(table);
				},
				terminate: (pid) => terminated.push(pid),
			},
		);
		// Far past any look's cap: no timer kills the root on its own.
		vi.advanceTimersByTime(60_000);
		await Promise.resolve();
		expect(child.kill).not.toHaveBeenCalled();
		answer(table);
		await swept;
		expect(child.kill).toHaveBeenCalledWith("SIGKILL");
		expect(terminated.sort()).toEqual([11, 12]);
	});

	/** A tracer that keeps what its spans end with (a kill's telemetry). */
	function spans() {
		const ended: { name: string; attrs: Record<string, unknown> }[] = [];
		const trace = {
			start: (name: string) => ({
				context: null,
				set: () => {},
				link: () => {},
				end: (attrs: Record<string, unknown> = {}) =>
					ended.push({ name, attrs }),
			}),
		} as unknown as Tracer;
		return { trace, ended };
	}

	/**
	 * A kill on fixed tables: `answers` in turn (a function is called at its
	 * look), each look taking `lookMs` on the kill's clock. What it
	 * terminated at once, what went through a checked kill, its outcome
	 * and its span.
	 */
	async function killOn(
		child: ReturnType<typeof fakeRoot>,
		answers: (LookAnswer | (() => LookAnswer))[],
		options: {
			lookMs?: number[];
			/** How long each checked kill takes, and which pids it confirms. */
			killMs?: number[];
			confirm?: (procs: Proc[]) => number[] | null;
			roots?: TreeRoot[];
			wrapped?: boolean;
		} = {},
	) {
		const base = Date.now();
		let t = 0;
		const now = () => base + t;
		const terminated: number[] = [];
		const checked: Proc[] = [];
		const { trace, ended } = spans();
		let looks = 0;
		const timeouts: number[] = [];
		const killTimeouts: number[] = [];
		const { swept, outcome } = killWindowsTree(
			child as unknown as ChildProcess,
			{ since: 1_000, bornBy: 1_005 },
			{
				look: (timeoutMs) => {
					timeouts.push(timeoutMs);
					t += options.lookMs?.[looks] ?? 0;
					looks++;
					const a = answers.length > 0 ? answers.shift() : [];
					return Promise.resolve(
						typeof a === "function" ? a() : (a as LookAnswer),
					);
				},
				terminate: (pid) => terminated.push(pid),
				checkedKill: (procs, timeoutMs) => {
					t += Math.min(options.killMs?.[killTimeouts.length] ?? 0, timeoutMs);
					killTimeouts.push(timeoutMs);
					checked.push(...procs);
					return Promise.resolve(
						options.confirm ? options.confirm(procs) : procs.map((p) => p.pid),
					);
				},
				now,
				trace,
				...(options.roots ? { roots: options.roots } : {}),
				...(options.wrapped ? { wrapped: true } : {}),
			},
		);
		await swept;
		const o = await outcome;
		expect(ended).toEqual([{ name: "kill tree", attrs: o }]);
		return {
			terminated,
			checked,
			outcome: o,
			looks,
			timeouts,
			killTimeouts,
			elapsed: t,
		};
	}

	it("no look to be had: the root alone, by its handle, after LATE_LOOKS more tries; its span says so", async () => {
		const child = fakeRoot();
		const run = await killOn(child, [null, null, null, null, null, null]);
		expect(child.kill).toHaveBeenCalledWith("SIGKILL");
		expect(run.terminated).toEqual([]);
		expect(run.looks).toBe(1 + LATE_LOOKS);
		expect(run.outcome).toMatchObject({
			fallback: "root-alone",
			lookTimedOut: false,
			looks: 1 + LATE_LOOKS,
			failedLooks: 1 + LATE_LOOKS,
			killed: 0,
		});
	});

	it("a look cut at its bound (CAR-595): the root goes alone by its handle, then a later look takes the children and grandchildren it left; never a process that reused its pid, nor one older than the tree", async () => {
		const child = fakeRoot();
		const events: string[] = [];
		child.kill.mockImplementation(() => {
			events.push("root");
			child.exitCode = 1;
			child.emit("exit", 1, null);
			return true;
		});
		const later = Date.now() + 60_000;
		const run = await killOn(child, [
			"timeout",
			null, // a failed late look is tried again
			[
				// The root is gone: its pid went to a stranger after its exit.
				P(10, 1, later),
				P(11, 10, 1_200), // git-remote-https, under the dead root
				P(12, 11, 1_300), // and what it started
				P(13, 10, 500), // an orphan under the root's pid, older than the tree
				P(14, 10, later + 100), // the stranger's child
				P(15, 14, later + 200),
			],
			[P(10, 1, later), P(13, 10, 500)],
		]);
		for (const pid of run.terminated) events.push(String(pid));
		expect(events[0]).toBe("root");
		expect(events.slice(1).sort()).toEqual(["11", "12"]);
		expect(run.outcome).toMatchObject({
			fallback: "late-look",
			lookTimedOut: true,
			looks: 4,
			failedLooks: 2,
			killed: 2,
			checked: 0,
		});
	});

	it("a look that answers: no fallback, the root at the look; its span says so, with the looks' durations", async () => {
		const child = fakeRoot();
		const run = await killOn(child, [[P(10, 1, 1_003), P(11, 10, 1_200)], []], {
			lookMs: [1_500, 700],
		});
		expect(run.outcome).toEqual({
			fallback: "none",
			lookTimedOut: false,
			looks: 2,
			failedLooks: 0,
			killed: 2,
			checked: 0,
			unconfirmed: 0,
			firstLookMs: 1_500,
			slowestLookMs: 1_500,
			budgetSpent: false,
		});
	});

	it("the root died at the first look, later looks failed: no fallback, no late looks, nothing logged as the root alone (review probe A)", async () => {
		const child = fakeRoot();
		const run = await killOn(child, [
			[P(10, 1, 1_003), P(11, 10, 1_200)],
			null,
			null,
			null,
			null,
		]);
		expect(child.kill).toHaveBeenCalledTimes(1);
		expect(run.terminated).toEqual([11]);
		expect(run.looks).toBe(2);
		expect(run.outcome).toMatchObject({
			fallback: "none",
			failedLooks: 1,
			killed: 2,
		});
	});

	it("a stale look (slower than FRESH_LOOK_MS): what it took is killed by a checked kill, each with the start the look saw; the root by its handle (CAR-595)", async () => {
		const child = fakeRoot();
		const run = await killOn(
			child,
			[[P(10, 1, 1_003), P(11, 10, 1_200), P(12, 11, 1_300)], []],
			{ lookMs: [FRESH_LOOK_MS + 1, 100] },
		);
		expect(child.kill).toHaveBeenCalledWith("SIGKILL");
		expect(run.terminated).toEqual([]);
		expect(run.checked).toEqual([P(11, 10, 1_200), P(12, 11, 1_300)]);
		expect(run.outcome).toMatchObject({
			fallback: "none",
			killed: 3,
			checked: 2,
			firstLookMs: FRESH_LOOK_MS + 1,
		});
	});

	it("after a stale look the root's kill counts from the moment it died, not from the checked kill's end: a stranger's child under its reused pid isn't taken (re-review probe D)", async () => {
		const child = fakeRoot(); // no exit event comes
		const run = await killOn(
			child,
			[
				[P(10, 1, 1_003), P(11, 10, 1_200)],
				// Meanwhile the root's pid went to R, which started S.
				() => [P(10, 99, Date.now() + 4_000), P(30, 10, Date.now() + 5_000)],
				[],
			],
			{ lookMs: [3_000, 100, 100], killMs: [8_000] },
		);
		expect(run.checked.map((p) => p.pid)).toEqual([11]);
		expect(run.terminated).toEqual([]);
	});

	it("the whole kill ends within KILL_BUDGET_MS plus one checked kill: a checked kill's bound is what is left once its look is in (re-review probe E)", async () => {
		const child = fakeRoot();
		const run = await killOn(
			child,
			[[P(10, 1, 1_003), P(11, 10, 1_200)], [P(12, 11, 1_300)], []],
			{ lookMs: [14_900, 14_900, 100], killMs: [0, LOOK_TIMEOUT_MS] },
		);
		expect(run.killTimeouts).toEqual([LOOK_TIMEOUT_MS, CHECKED_KILL_MS]);
		expect(run.elapsed).toBeLessThanOrEqual(KILL_BUDGET_MS + CHECKED_KILL_MS);
		expect(run.outcome).toMatchObject({ budgetSpent: true, checked: 2 });
	});

	it("a checked kill that confirms only some: the rest count as unconfirmed, and a later look takes each again while it runs as it was; never one under its pid with another start, nor that one's child (S2)", async () => {
		const child = fakeRoot();
		const later = Date.now() + 60_000;
		const run = await killOn(
			child,
			[
				[P(10, 1, 1_003), P(11, 10, 1_200), P(12, 10, 1_300)],
				[
					P(11, 10, 1_200), // still itself: taken again
					P(12, 7, later), // its pid reused by a stranger
					P(13, 12, later + 10), // the stranger's child
				],
				[],
			],
			{
				lookMs: [FRESH_LOOK_MS + 1, 100, 100],
				confirm: () => [],
			},
		);
		expect(run.checked.map((p) => p.pid).sort()).toEqual([11, 12]);
		expect(run.terminated).toEqual([11]);
		expect(run.outcome).toMatchObject({
			fallback: "none",
			checked: 0,
			unconfirmed: 2,
			killed: 2, // the root, and 11 at the fresh look
		});
	});

	it("a known wrapper's git goes with the wrapper's kill: never by pid nor by a checked kill, and its window ends at that kill, whatever later looks find (re-review probe F)", async () => {
		const child = fakeRoot(); // no exit event comes
		const run = await killOn(
			child,
			[
				[P(10, 1, 1_003), P(11, 10, 1_050), P(12, 11, 1_200)],
				// git's pid went to R, which started S and exited.
				() => [P(30, 11, Date.now() + 5_000)],
				[],
			],
			{
				lookMs: [3_000, 100, 100],
				killMs: [4_000],
				wrapped: true,
				roots: [{ pid: 11, since: 1_000, live: true, bornBy: 1_100 }],
			},
		);
		expect(child.kill).toHaveBeenCalledTimes(1);
		expect(run.checked.map((p) => p.pid)).toEqual([12]);
		expect(run.terminated).toEqual([]);
		expect(run.outcome).toMatchObject({ fallback: "none", wrapped: "known" });
	});

	it("a known wrapper's git that outlived the wrapper's kill is taken again while it runs as it was", async () => {
		const child = fakeRoot();
		const run = await killOn(
			child,
			[[P(10, 1, 1_003), P(11, 10, 1_050)], [P(11, 10, 1_050)], []],
			{
				lookMs: [3_000, 100, 100],
				wrapped: true,
				roots: [{ pid: 11, since: 1_000, live: true, bornBy: 1_100 }],
			},
		);
		expect(run.checked).toEqual([]);
		expect(run.terminated).toEqual([11]);
	});

	it("a fresh look's pids are terminated at once, no checked kill", async () => {
		const child = fakeRoot();
		const run = await killOn(child, [[P(10, 1, 1_003), P(11, 10, 1_200)], []], {
			lookMs: [FRESH_LOOK_MS, 100],
		});
		expect(run.terminated).toEqual([11]);
		expect(run.checked).toEqual([]);
	});

	it("a wrapper's git it reported is a root: killed first, the wrapper's job takes git, and git's children are found under its pid (review probe B)", async () => {
		const child = fakeRoot();
		child.kill.mockImplementation(() => {
			child.exitCode = 1;
			child.emit("exit", 1, null);
			return true;
		});
		const run = await killOn(
			child,
			[
				"timeout",
				// git (11) died with the wrapper's job; pack-objects under it.
				[P(12, 11, 1_300), P(13, 11, 500)],
				[],
			],
			{
				wrapped: true,
				roots: [{ pid: 11, since: 1_000, live: true, bornBy: 1_010 }],
			},
		);
		expect(run.terminated).toEqual([12]);
		expect(run.outcome).toMatchObject({
			fallback: "late-look",
			wrapped: "known",
			killed: 1,
		});
	});

	it("a wrapper whose git crb doesn't know is never killed first: more looks, then the tree by the rules; the root alone, said so, only when none answers", async () => {
		const found = fakeRoot();
		const run = await killOn(
			found,
			["timeout", [P(10, 1, 1_003), P(11, 10, 1_100), P(12, 11, 1_300)], []],
			{ wrapped: true },
		);
		expect(run.terminated.sort()).toEqual([11, 12]);
		expect(run.outcome).toMatchObject({ fallback: "none", wrapped: "unknown" });

		const lost = fakeRoot();
		const answers: LookAnswer[] = ["timeout", "timeout"];
		let leftAtKill = -1;
		lost.kill.mockImplementation(() => {
			leftAtKill = answers.length;
			return true;
		});
		const none = await killOn(lost, answers, { wrapped: true });
		// Killed once, after every look.
		expect(lost.kill).toHaveBeenCalledTimes(1);
		expect(leftAtKill).toBe(0);
		expect(none.looks).toBe(2);
		expect(none.outcome).toMatchObject({
			fallback: "root-alone",
			wrapped: "unknown",
		});
	});

	it("the late looks stop at the first one cut at its bound: a stuck look costs two bounds, not four", async () => {
		const child = fakeRoot();
		const run = await killOn(child, ["timeout", "timeout", null, null], {
			lookMs: [LOOK_TIMEOUT_MS, LOOK_TIMEOUT_MS],
		});
		expect(run.looks).toBe(2);
		expect(child.kill).toHaveBeenCalledTimes(1);
		expect(run.outcome).toMatchObject({
			fallback: "root-alone",
			lookTimedOut: true,
			failedLooks: 2,
		});
	});

	it("one budget for the whole kill: each look is bounded by what is left of it, and none starts after it", async () => {
		const child = fakeRoot();
		// Slow looks that answer, each finding one more process.
		const slow = KILL_BUDGET_MS / 3 + 1;
		const run = await killOn(
			child,
			[
				[P(10, 1, 1_003), P(11, 10, 1_200)],
				[P(12, 11, 1_300)],
				[P(13, 12, 1_400)],
				[P(14, 13, 1_500)],
			],
			{ lookMs: [slow, slow, slow, slow] },
		);
		expect(run.looks).toBe(3);
		expect(run.timeouts[0]).toBe(LOOK_TIMEOUT_MS);
		expect(run.timeouts[2]).toBe(KILL_BUDGET_MS - 2 * slow);
		expect(run.outcome).toMatchObject({ fallback: "none", budgetSpent: true });
	});

	it("after the root's kill its window ends at the kill, not at a slow late look nor its exit event: a stranger's child under its reused pid isn't taken (review probe C)", async () => {
		const child = fakeRoot(); // no exit event comes
		const run = await killOn(
			child,
			["timeout", () => [P(20, 10, Date.now() + 1_000)], []],
			{ lookMs: [0, 5_000] },
		);
		expect(child.kill).toHaveBeenCalledTimes(1);
		expect(run.terminated).toEqual([]);
		expect(run.checked).toEqual([]);
	});

	it("treeOf: under the root since less SLACK_MS, each no earlier than its parent; a known member by its start, with its own", () => {
		const table = [
			P(11, 10, 1_000 - SLACK_MS),
			P(12, 10, 1_000 - SLACK_MS - 1),
			P(13, 11, 899), // older than its parent 11
			P(14, 11, 950),
			P(20, 5, 700), // a known member whose parent died
			P(21, 20, 800),
			P(22, 6, 700), // another start under a known pid's twin
		];
		expect(
			sorted(
				treeOf(table, 10, 1_000, [
					{ pid: 20, born: 700 },
					{ pid: 22, born: 700 + SLACK_MS + 1 },
				]).map((m) => m.pid),
			),
		).toEqual([11, 14, 20, 21]);
	});

	it("parseTable reads the look's lines, epoch ms from ticks, and only a look that ran to its END", () => {
		const at = Date.UTC(2026, 11, 7, 10, 0, 0, 123);
		const ticks = (
			(BigInt(at) + 62_135_596_800_000n) * 10_000n +
			5_000n
		).toString();
		expect(
			parseTable(
				`4321 4 ${ticks}\r\nWARNING: x\n 8765 4321 ${ticks} \nEND\r\n`,
			),
		).toEqual([
			{ pid: 4321, ppid: 4, born: at + 0.5 },
			{ pid: 8765, ppid: 4321, born: at + 0.5 },
		]);
		expect(
			parseTable(`4321 4 ${ticks}\n8765 4321 ${ticks.slice(0, 6)}`),
		).toBeNull();
	});
});

/** The (faked) global timers of the moment: a test of runBounded's own bound. */
const fakeTimers = (): BoundTimers => ({
	setTimeout: (fn, ms) => setTimeout(fn, ms),
	clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
});

describe("killing a tree (any platform)", () => {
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
				// The bound itself under test: on the fake clock.
				{ timeoutMs: 20_000, log: (l) => lines.push(l), timers: fakeTimers() },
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

	it("runBounded's default bound is on the real clock (REAL_TIMERS, CAR-447): a fake one jumping past it never cuts a run short, and a run ended otherwise isn't called timed out", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		let pid = -1;
		let settled = false;
		const run = runBounded(process.execPath, ["-e", HANG], {
			timeoutMs: LOOK_TIMEOUT_MS,
			capture: true,
			log: () => {},
			onSpawn: (p) => {
				pid = p;
				strays.push(p);
			},
		}).then((r) => {
			settled = true;
			return r;
		});
		vi.advanceTimersByTime(10 * LOOK_TIMEOUT_MS);
		await Promise.resolve();
		expect(settled).toBe(false);
		expect(pid).toBeGreaterThan(0);
		process.kill(pid);
		expect(await run).toMatchObject({ ok: false });
		expect((await run).timedOut).toBeUndefined();
	});

	it("Windows' low-priority wrapper says its child's pid on WRAPPER_PID_FD (CAR-595), and runs as before without it", async () => {
		const { command, args } = lowPriorityCommand([], "win32", {});
		// Its child: node printing its own pid, in place of git.
		args.splice(3, 1, process.execPath, "-e", "console.log(process.pid)");
		const wrapper = spawn(command, args, {
			stdio: ["ignore", "pipe", "ignore", "pipe"],
			windowsHide: true,
		});
		const fd = wrapper.stdio[WRAPPER_PID_FD] as NodeJS.ReadableStream;
		const said = new Promise<string>((resolve) => {
			let text = "";
			fd.on("data", (d: Buffer) => {
				text += d.toString();
			});
			fd.on("end", () => resolve(text));
		});
		const printed = await firstLine(wrapper);
		expect((await said).trim()).toBe(printed.trim());
		await new Promise((r) => wrapper.once("close", r));
		const plain = spawnSync(command, args, { encoding: "utf8" });
		expect(plain.status).toBe(0);
		expect(plain.stdout.trim()).toMatch(/^\d+$/);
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
	},
);

describe("a tree whose root exited by itself (any platform, CAR-411)", () => {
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

	it("roots(): the members as a kill's sweep roots, each from its start, a gone one to its end (CAR-499)", async () => {
		const w = watched();
		expect(w.watch.roots()).toEqual([]);
		void w.watch.learn();
		(await w.look()).give([
			{ pid: 200, born: 6_000 },
			{ pid: 300, born: 6_500 },
		]);
		void w.watch.learn();
		const second = await w.look();
		w.at(8_000);
		second.give([{ pid: 300, born: 6_500 }]);
		await w.watch.members();
		expect(w.watch.roots()).toEqual([
			{ pid: 200, since: 6_000, born: 6_000, until: 8_000 },
			{ pid: 300, since: 6_500, born: 6_500 },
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
			timers: fakeTimers(),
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
