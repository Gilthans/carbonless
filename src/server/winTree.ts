import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { type Tracer, tracer } from "./trace.js";

/*
 * Windows has no process groups, and a process's parent pid is never
 * updated: once its parent dies, the pid can go to an unrelated process,
 * and an orphan of the dead one reads as the new one's child. `taskkill
 * /t` walks parent pids alone, so it took such strangers (CAR-499: a test
 * worker's git, killed by another worker's tree kill). And a process the
 * tree was starting as it went (an MSYS shell exec'ing its command, git
 * starting pack-objects) is created after any one look, under a parent
 * that then dies (CAR-349).
 *
 * So a tree is found from a look at every process (pid, parent pid,
 * CreationDate; PowerShell, the only part that is), and taken by rules
 * this file decides (TreeSweep, treeOf: tested on fixed tables):
 *
 * - A process is a tree's when its parent was taken and it started no
 *   earlier than that parent did (one under a reused pid is older than
 *   the pid's new owner), and before the parent was killed.
 * - A root's window opens SLACK_MS before `since` (a time crb took before
 *   the spawn): CreationDate is tick-grained, Date.now() isn't.
 * - crb's live root is the process under its pid only if it started by the
 *   time spawn() returned (`bornBy`): one that reused the pid after the
 *   root died started later.
 *
 * A process under a parent that died before the look (outside a TreeWatch)
 * is out of reach, as it was for taskkill. Two races remain, both narrow:
 *
 * - A pid reused between a look and its kill: a taken process exits by
 *   itself and its pid goes to another before it is killed. After a fresh
 *   look (FRESH_LOOK_MS at most) that is the look's tail and
 *   process.kill; after a slower one, each pid is checked again by its
 *   start inside the kill (checkedKill: Get-Process, then Stop-Process on
 *   that process), a few ms. No atomic check is to be had in Constrained
 *   Language Mode. crb's own roots are killed by their handle, never by
 *   pid.
 * - On crb's exit, one blocking look: what the trees start after it may
 *   outlive crb (every root still dies, by its handle).
 */

/**
 * Rounding between Date.now() and a process's CreationDate (one clock, but
 * CreationDate is tick-grained, ~15.6 ms): how far a window is stretched,
 * or a start matched.
 */
export const SLACK_MS = 100;

/** How many looks a sweep takes at most (each kills what the last missed). */
const SWEEP_PASSES = 10;
/**
 * A look longer than this (a stuck WMI) is dropped. On a slow, loaded
 * machine PowerShell's start and the CIM query take seconds: at 5 s a
 * kill's look was cut, and the tree's helpers outlived it (CAR-595).
 */
export const LOOK_TIMEOUT_MS = 15_000;
/**
 * A look that took longer than this is stale: what it took is killed only
 * once its start is checked again at the kill (checkedKill), since a pid
 * may have gone to another process meanwhile. A quicker one's pids are
 * killed at once (the narrow race the top of this file accepts).
 */
export const FRESH_LOOK_MS = 2_000;
/**
 * A tree kill's whole budget: no look starts after it, and each is bounded
 * by what is left of it (LOOK_TIMEOUT_MS at most), so whoever waits for
 * `swept` (a repo lock's holder, gh's clone error) waits this long at
 * most, plus one checked kill (CHECKED_KILL_MS).
 */
export const KILL_BUDGET_MS = 30_000;
/** A checked kill's bound: never less, whatever is left of the budget. */
export const CHECKED_KILL_MS = 5_000;
/**
 * After a kill's root was killed alone (no look in time), how many more
 * looks may fail quickly before its leftovers are given up. A look cut at
 * its bound ends them at once: another would be as slow.
 */
export const LATE_LOOKS = 3;
/** crb's exit waits this long at most for its one look. */
const EXIT_LOOK_MS = 3_000;

/** .NET ticks of the Unix epoch. */
const EPOCH_TICKS = 621_355_968_000_000_000n;

/** One process as a look saw it: `born` in epoch ms (fractional). */
export interface Proc {
	pid: number;
	ppid: number;
	born: number;
}

/**
 * The look's PowerShell: every process, one "pid ppid ticks" line each
 * (CreationDate in .NET ticks), then END. Cmdlets only: it runs the same
 * under Constrained Language Mode.
 */
export const LOOK_SCRIPT = `$ErrorActionPreference = 'Stop'
try {
  Get-CimInstance -ClassName Win32_Process -OperationTimeoutSec 12 -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object {
    if ($null -ne $_.CreationDate) { "$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.ToUniversalTime().Ticks)" }
  }
  'END'
} catch { exit 1 }`;

const LOOK_ARGS = ["-NoProfile", "-NonInteractive", "-Command", LOOK_SCRIPT];

/** LOOK_SCRIPT's output; null without its END (a look cut or failed). */
export function parseTable(out: string): Proc[] | null {
	const lines = out.split(/\r?\n/).map((l) => l.trim());
	if (!lines.includes("END")) return null;
	const table: Proc[] = [];
	for (const line of lines) {
		const m = /^(\d+) (\d+) (\d+)$/.exec(line);
		if (!m) continue;
		table.push({
			pid: Number(m[1]),
			ppid: Number(m[2]),
			born: Number(BigInt(m[3] as string) - EPOCH_TICKS) / 10_000,
		});
	}
	return table;
}

/**
 * What a look answers: the table; null when it failed; "timeout" when it
 * was cut at LOOK_TIMEOUT_MS.
 */
export type LookAnswer = Proc[] | null | "timeout";

/** A look at every process; null when it failed or was cut. Never rejects. */
export async function look(): Promise<Proc[] | null> {
	const answer = await lookOrTimeout();
	return answer === "timeout" ? null : answer;
}

/** look(), saying when it was cut (at `timeoutMs`). Never rejects. */
async function lookOrTimeout(timeoutMs = LOOK_TIMEOUT_MS): Promise<LookAnswer> {
	if (process.platform !== "win32") return [];
	let self = -1;
	const run = await runBounded("powershell", LOOK_ARGS, {
		timeoutMs,
		capture: true,
		what: "a look at the process tree",
		onSpawn: (pid) => {
			self = pid;
		},
	});
	if (run.timedOut) return "timeout";
	const table = run.ok ? parseTable(run.out) : null;
	return table ? table.filter((p) => p.pid !== self) : null;
}

/** A Proc's CreationDate back in .NET ticks (the look's unit). */
const ticksOf = (born: number): bigint =>
	BigInt(Math.round(born * 10_000)) + EPOCH_TICKS;

/**
 * How far a process's StartTime may be from the CreationDate a look saw
 * (ticks): one clock, CreationDate in microseconds. 1 ms: a process that
 * reused a pid started after the look saw the pid's last owner alive.
 */
const START_MATCH_TICKS = 10_000;

/**
 * The checked kill's PowerShell: each (pid, ticks) is stopped only while
 * the process under that pid started then (Get-Process's StartTime), so
 * never one that reused it since the look. Says "STOPPED <pid>" for each
 * it stopped (parseStopped). Cmdlets only (Constrained
 * Language Mode); the pids and ticks are numbers crb parsed.
 */
export function checkedKillScript(procs: Proc[]): string {
	const list = procs
		.map((p) => `@(${Math.trunc(p.pid)}, ${ticksOf(p.born)})`)
		.join(", ");
	return `$ErrorActionPreference = 'SilentlyContinue'
foreach ($t in @(${list}, @(0, 0))) {
  if ($t[0] -eq 0) { continue }
  $p = Get-Process -Id $t[0]
  if ($null -eq $p) { continue }
  $d = $p.StartTime.ToUniversalTime().Ticks - $t[1]
  if ($d -ge -${START_MATCH_TICKS} -and $d -le ${START_MATCH_TICKS}) {
    Stop-Process -InputObject $p -Force
    if ($?) { "STOPPED $($t[0])" }
  }
}
'END'`;
}

/** The pids checkedKillScript's output says it stopped. */
export function parseStopped(out: string): number[] {
	const pids: number[] = [];
	for (const line of out.split(/\r?\n/)) {
		const m = /^STOPPED (\d+)$/.exec(line.trim());
		if (m) pids.push(Number(m[1]));
	}
	return pids;
}

/**
 * Kills each of `procs` that still runs under its pid with the start a
 * look saw (checkedKillScript), bounded by `timeoutMs`. Resolves the pids
 * it says it stopped (what it said before a cut too). Never rejects.
 */
async function checkedKill(
	procs: Proc[],
	timeoutMs: number,
): Promise<number[] | null> {
	if (process.platform !== "win32" || procs.length === 0) return [];
	const run = await runBounded(
		"powershell",
		["-NoProfile", "-NonInteractive", "-Command", checkedKillScript(procs)],
		{ timeoutMs, capture: true, what: "a checked kill of a process tree" },
	);
	return parseStopped(run.out);
}

/** look(), blocking (crb's exit); null when it failed or took `timeoutMs`. */
function lookSync(timeoutMs: number): Proc[] | null {
	const run = spawnSync("powershell", LOOK_ARGS, {
		encoding: "utf8",
		windowsHide: true,
		timeout: timeoutMs,
	});
	if (run.error || run.status !== 0) return null;
	const table = parseTable(`${run.stdout}`);
	return table ? table.filter((p) => p.pid !== run.pid) : null;
}

/** Where a sweep starts: a process of the tree, live or dead. */
export interface TreeRoot {
	pid: number;
	/** Its children started no earlier than this (ms, less SLACK_MS). */
	since: number;
	/**
	 * When it started (ms, a CreationDate), when known: a live process
	 * under its pid started then is still it (a member that outlived the
	 * tree's root), so taken. Unknown: never taken.
	 */
	born?: number;
	/** Its children started no later than this (ms): it died by then. */
	until?: number;
	/**
	 * crb's live child: the process under its pid is it when it started by
	 * `bornBy` (ms, taken once spawn() returned; else the sweep's start).
	 */
	live?: boolean;
	bornBy?: number;
}

/**
 * The rules of a sweep, look by look: `take` names what to kill from a
 * look's table, `killed` says when they went. Pure: no process is touched.
 */
export class TreeSweep {
	/** `exact`: its end is a stranger's CreationDate (no rounding to allow). */
	#roots = new Map<number, TreeRoot & { until: number; exact?: boolean }>();
	/** Taken: its start (what its children start after) and kill time. */
	#mine = new Map<number, { started: number; limit: number; born: number }>();
	/** Taken, but its kill wasn't confirmed: taken again while it runs. */
	#again = new Set<number>();

	constructor(roots: TreeRoot[], untilMs: number) {
		for (const r of roots)
			this.#roots.set(r.pid, {
				...r,
				until: Math.min(r.until ?? untilMs, untilMs),
			});
	}

	/** Whether `pid` was taken (a root found live, or a descendant). */
	has(pid: number): boolean {
		return this.#mine.has(pid);
	}

	/** What to kill, from a look's `table`, at `now` (ms). */
	take(table: Proc[], now: number): number[] {
		const found: number[] = [];
		// A process whose kill wasn't confirmed: taken again while it runs
		// under its pid with the start it was taken with. Gone, or another
		// start under its pid, it died by then: a later child isn't its.
		for (const pid of this.#again) {
			const m = this.#mine.get(pid);
			if (!m) continue;
			const p = table.find((q) => q.pid === pid);
			if (p && Math.abs(p.born - m.born) <= 1) found.push(pid);
			// Never wider than a kill already recorded (a wrapper's git, gone
			// with the wrapper's job at its kill).
			else
				m.limit = Math.min(m.limit, p ? Math.min(p.born, now) : now + SLACK_MS);
		}
		this.#again.clear();
		for (const p of table) {
			const r = this.#roots.get(p.pid);
			if (!r || this.#mine.has(p.pid)) continue;
			const isIt = r.live
				? p.born <= (r.bornBy ?? now) + SLACK_MS
				: r.born !== undefined && Math.abs(p.born - r.born) <= SLACK_MS;
			if (isIt) {
				// A live root's children start after the tree did, too.
				const floor = r.live ? r.since - SLACK_MS : p.born;
				this.#mine.set(p.pid, {
					started: Math.max(p.born, floor),
					limit: Number.POSITIVE_INFINITY,
					born: p.born,
				});
				found.push(p.pid);
			} else if (p.born < r.until) {
				// A stranger under its pid: the root was gone before it came.
				r.until = p.born;
				r.exact = true;
			}
		}
		for (let grew = true; grew; ) {
			grew = false;
			for (const p of table) {
				if (this.#mine.has(p.pid) || this.#roots.has(p.pid)) continue;
				const parent = this.#mine.get(p.ppid);
				if (parent) {
					if (p.born < parent.started || p.born > parent.limit) continue;
				} else {
					const r = this.#roots.get(p.ppid);
					if (!r) continue;
					const end = r.exact
						? r.until
						: (r.live ? Math.min(r.until, now) : r.until) + SLACK_MS;
					if (p.born < r.since - SLACK_MS || p.born > end) continue;
				}
				this.#mine.set(p.pid, {
					started: p.born,
					limit: Number.POSITIVE_INFINITY,
					born: p.born,
				});
				found.push(p.pid);
				grew = true;
			}
		}
		return found;
	}

	/** Root `pid` exited by itself at `at`: its window ends there. */
	ended(pid: number, at: number): void {
		const r = this.#roots.get(pid);
		if (r && !r.exact && at < r.until) r.until = at;
	}

	/**
	 * `pids` were taken but their kill wasn't confirmed (a checked kill cut
	 * or failed): the next look takes each again if it still runs as it was.
	 */
	unconfirmed(pids: number[]): void {
		for (const pid of pids) if (this.#mine.has(pid)) this.#again.add(pid);
	}

	/** `pids` were killed at `at`: a later child of theirs isn't theirs. */
	killed(pids: number[], at: number): void {
		for (const pid of pids) {
			const m = this.#mine.get(pid);
			// Never later than a kill already recorded for it.
			if (m) m.limit = Math.min(m.limit, at + SLACK_MS);
		}
	}
}

/** Kills `pid` (TerminateProcess); gone already is fine. */
function terminate(pid: number): void {
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// Gone meanwhile.
	}
}

/** What a kill's looks did, all its sweeps together: its span records it. */
interface SweepStats {
	looks: number;
	failedLooks: number;
	timedOutLooks: number;
	/** Pids killed from the looks' tables (the root among them). */
	killed: number;
	/** Of those, how many a checked kill confirmed (a stale look's). */
	checked: number;
	/** Taken, but a checked kill didn't confirm them (cut, or failed). */
	unconfirmed: number;
	/** The first look's duration, and the slowest one's (ms). */
	firstLookMs?: number;
	slowestLookMs: number;
	/** Whether the budget ran out before a look found nothing more. */
	budgetSpent: boolean;
}

const newStats = (): SweepStats => ({
	looks: 0,
	failedLooks: 0,
	timedOutLooks: 0,
	killed: 0,
	checked: 0,
	unconfirmed: 0,
	slowestLookMs: 0,
	budgetSpent: false,
});

/** How a sweep looks, kills and keeps time (tests fake each). */
interface SweepDeps {
	/** A look bounded by `timeoutMs`. */
	look: (timeoutMs: number) => Promise<LookAnswer>;
	/** Kills one pid at once (a fresh look's). */
	terminate: (pid: number) => void;
	/**
	 * Kills what a stale look took, each checked by its start; resolves
	 * the pids it stopped (null: none confirmed).
	 */
	checkedKill: (procs: Proc[], timeoutMs: number) => Promise<number[] | null>;
	now: () => number;
}

const realDeps: SweepDeps = {
	look: lookOrTimeout,
	terminate,
	checkedKill,
	now: () => Date.now(),
};

/**
 * Looks and kills until a look finds nothing of the tree (SWEEP_PASSES at
 * most). Pids in `byHandle` go to `killByHandle` (crb's own root); the rest
 * are terminated at once after a fresh look, or by a checked kill after a
 * stale one (FRESH_LOOK_MS). Gives up (false) at a look cut at its bound,
 * at the failed look past `failures` allowed, or at `deadline` (no look
 * starts after it; each is bounded by what is left). Never rejects.
 */
async function sweepLoop(
	sweep: TreeSweep,
	deps: SweepDeps,
	stats: SweepStats,
	options: {
		/** crb's own root, and what goes with it (a wrapper's git). */
		byHandle?: { pid: number; kill: () => void; also?: number[] };
		failures?: number;
		deadline?: number;
	} = {},
): Promise<boolean> {
	const deadline = options.deadline ?? Number.POSITIVE_INFINITY;
	let failed = 0;
	for (let pass = 0; pass < SWEEP_PASSES; pass++) {
		const left = deadline - deps.now();
		if (left <= 0) {
			stats.budgetSpent = true;
			return false;
		}
		const started = deps.now();
		const answer = await deps
			.look(Math.min(LOOK_TIMEOUT_MS, left))
			.catch(() => null);
		const took = deps.now() - started;
		stats.looks++;
		stats.firstLookMs ??= took;
		stats.slowestLookMs = Math.max(stats.slowestLookMs, took);
		if (answer === null || answer === "timeout") {
			stats.failedLooks++;
			failed++;
			if (answer === "timeout") {
				stats.timedOutLooks++;
				return false;
			}
			if (failed > (options.failures ?? 0)) return false;
			continue;
		}
		const pids = sweep.take(answer, deps.now());
		if (pids.length === 0) return true;
		const stale: Proc[] = [];
		const done: number[] = [];
		for (const pid of pids) {
			if (pid === options.byHandle?.pid) {
				options.byHandle.kill();
				// Gone now, whatever a checked kill takes after: a process
				// under its pid from here on (one that reused it) isn't its
				// child, nor its wrapper's git's (its job took git with it).
				sweep.killed([pid, ...(options.byHandle.also ?? [])], deps.now());
				stats.killed++;
			} else if (
				options.byHandle?.also?.includes(pid) &&
				pids.includes(options.byHandle.pid)
			) {
				// A wrapper's git taken with the wrapper: its job takes it as
				// the wrapper dies. Not by pid; a later look takes it again
				// only if it still runs as it was (its kill time stays the
				// wrapper's).
				sweep.unconfirmed([pid]);
			} else if (took <= FRESH_LOOK_MS) {
				deps.terminate(pid);
				done.push(pid);
			} else {
				const p = answer.find((q) => q.pid === pid);
				if (p) stale.push(p);
			}
		}
		sweep.killed(done, deps.now());
		stats.killed += done.length;
		if (stale.length > 0) {
			// Bounded by what is left of the budget once the look is in.
			const confirmed = new Set(
				(await deps
					.checkedKill(
						stale,
						Math.max(
							CHECKED_KILL_MS,
							Math.min(LOOK_TIMEOUT_MS, deadline - deps.now()),
						),
					)
					.catch(() => null)) ?? [],
			);
			const stopped = stale
				.map((p) => p.pid)
				.filter((pid) => confirmed.has(pid));
			const unsure = stale
				.map((p) => p.pid)
				.filter((pid) => !confirmed.has(pid));
			// Its own end, not the kill's: a stopped process's later
			// children never came.
			sweep.killed(stopped, deps.now());
			sweep.unconfirmed(unsure);
			stats.checked += stopped.length;
			stats.killed += stopped.length;
			stats.unconfirmed += unsure.length;
		}
	}
	return true;
}

/** When crb spawned a process: before spawn() and once it returned. */
export interface SpawnWindow {
	since: number;
	bornBy?: number;
}

const log = (line: string) => process.stderr.write(`${line}\n`);

/** A tree kill's spans (trace.ts): a no-op unless tracing is on. */
const traced = tracer();

/**
 * How a tree kill went, as its span ("kill tree") records it: `none`, the
 * root died at a look that answered; `late-look`, no look answered in time
 * (cut at its bound, or failed), so the root was killed alone by its
 * handle and a later look swept what it left; `root-alone`, no look
 * answered at all, or a wrapper's git was out of reach: what the tree
 * started may outlive it.
 */
type TreeKillFallback = "none" | "late-look" | "root-alone";

/** What a Windows tree kill did (its span's attributes). */
export interface TreeKillOutcome {
	fallback: TreeKillFallback;
	/** Whether a look was cut at its bound. */
	lookTimedOut: boolean;
	looks: number;
	failedLooks: number;
	/** Pids killed from the looks' tables (the root among them). */
	killed: number;
	/** Of those, confirmed by a checked kill (a stale look's, FRESH_LOOK_MS). */
	checked: number;
	/**
	 * Taken by a stale look, but no checked kill confirmed them (cut or
	 * failed); each taken again by a later look while it ran as it was.
	 */
	unconfirmed: number;
	firstLookMs: number;
	slowestLookMs: number;
	/** Whether KILL_BUDGET_MS ran out first. */
	budgetSpent: boolean;
	/**
	 * A wrapper root (Windows' low-priority node): whether crb knew its
	 * git's pid (`known`, a root of the sweep) or not (`unknown`).
	 */
	wrapped?: "known" | "unknown";
}

/**
 * Kills `child`'s tree (see the top of this file). The root dies at the
 * first look that answers (its pid checked by its start), never before one
 * ran: killed first, a Node wrapper's job takes its child with it, leaving
 * that child's own children under a pid no look finds. When no look
 * answers in time (LOOK_TIMEOUT_MS), the root is killed by its handle and
 * later looks (until one is cut, LATE_LOOKS failing fast at most) sweep
 * what it left by the same rules: its children stay under its pid, checked
 * by their start, so one that reused the pid is never taken. A wrapper's
 * git (`roots`, live, from the pid the wrapper reports) is a root of the
 * sweep, so its children are found too; a `wrapped` root whose git crb
 * doesn't know is never killed first (it would leave git's children out of
 * reach), only at the end, alone. The whole kill takes KILL_BUDGET_MS at
 * most (plus one checked kill). Never a `taskkill /t`: it walks parent
 * pids alone (CAR-499), and once the root is dead it finds nothing.
 * `swept` settles once a look finds nothing of the tree or the budget is
 * spent; `outcome` with it. `roots`: more it starts from (TreeWatch.roots,
 * a wrapper's git). `detached`: crb is on its way out (killTreesSync).
 * `look`, `terminate`, `checkedKill`, `now` and `trace`: tests' fakes.
 */
export function killWindowsTree(
	child: ChildProcess,
	spawned: number | SpawnWindow,
	options: {
		detached?: boolean;
		roots?: TreeRoot[];
		wrapped?: boolean;
		look?: (timeoutMs: number) => Promise<LookAnswer>;
		terminate?: (pid: number) => void;
		checkedKill?: (
			procs: Proc[],
			timeoutMs: number,
		) => Promise<number[] | null>;
		now?: () => number;
		trace?: Tracer;
	} = {},
): {
	killed: boolean;
	swept: Promise<void>;
	outcome: Promise<TreeKillOutcome | null>;
} {
	const done = {
		killed: true,
		swept: Promise.resolve(),
		outcome: Promise.resolve(null),
	};
	if (child.pid === undefined || child.exitCode !== null) return done;
	if (options.detached) {
		killTreesSync([
			{ child, spawned, ...(options.roots ? { roots: options.roots } : {}) },
		]);
		return done;
	}
	const deps: SweepDeps = {
		look: options.look ?? realDeps.look,
		terminate: options.terminate ?? realDeps.terminate,
		checkedKill: options.checkedKill ?? realDeps.checkedKill,
		now: options.now ?? realDeps.now,
	};
	const root = child.pid;
	const sweep = new TreeSweep(
		rootsOf(root, spawned, options.roots),
		Number.POSITIVE_INFINITY,
	);
	// Gone by itself meanwhile: what started under its pid after this isn't
	// the tree's.
	child.once("exit", () => sweep.ended(root, deps.now()));
	// A wrapper's git, known: live roots of the sweep besides crb's own.
	const inner = (options.roots ?? []).filter((r) => r.live && r.pid !== root);
	const byHandle = {
		pid: root,
		kill: () => killByHandle(child),
		also: inner.map((r) => r.pid),
	};
	const wrapped = options.wrapped
		? inner.length > 0
			? ("known" as const)
			: ("unknown" as const)
		: undefined;
	const deadline = deps.now() + KILL_BUDGET_MS;
	const stats = newStats();
	const span = (options.trace ?? traced).start("kill tree");
	const outcome = (async (): Promise<TreeKillOutcome> => {
		let fallback: TreeKillFallback = "none";
		const answered = await sweepLoop(sweep, deps, stats, {
			byHandle,
			deadline,
		});
		// The root died at a look that answered: a later look's failure
		// leaves nothing to fall back on.
		if (!answered && !sweep.has(root)) {
			if (wrapped === "unknown") {
				// Killed first, its job would take git and leave git's
				// children out of reach: more looks first, the root last.
				const late = await sweepLoop(sweep, deps, stats, {
					byHandle,
					deadline,
					failures: LATE_LOOKS,
				});
				fallback = late && sweep.has(root) ? "none" : "root-alone";
				if (!sweep.has(root)) byHandle.kill();
			} else {
				// No look in time: the root goes now (a timed git holds its
				// clone's lock); later looks find what it left under its pid,
				// and under its git's when it is a wrapper.
				byHandle.kill();
				const at = deps.now();
				sweep.ended(root, at);
				sweep.killed([root, ...byHandle.also], at);
				for (const r of inner) sweep.ended(r.pid, at);
				const late = await sweepLoop(sweep, deps, stats, {
					deadline,
					failures: LATE_LOOKS - 1,
				});
				fallback = late ? "late-look" : "root-alone";
			}
			log(
				fallback === "late-look"
					? "crb: no look at a process tree in time: its root was killed first, what it left swept by a later look"
					: "crb: no look at a process tree could be had: its root was killed alone",
			);
		}
		return {
			fallback,
			lookTimedOut: stats.timedOutLooks > 0,
			looks: stats.looks,
			failedLooks: stats.failedLooks,
			killed: stats.killed,
			checked: stats.checked,
			unconfirmed: stats.unconfirmed,
			firstLookMs: Math.round(stats.firstLookMs ?? 0),
			slowestLookMs: Math.round(stats.slowestLookMs),
			budgetSpent: stats.budgetSpent,
			...(wrapped ? { wrapped } : {}),
		};
	})();
	void outcome.then((o) => span.end({ ...o }));
	return { killed: true, swept: outcome.then(() => {}), outcome };
}

/** What each module (git, the agent) has live, for crb's exit. */
const exitTrees = new Set<() => TreeToKill[]>();

/**
 * Registers `trees` (Windows) to be killed on crb's exit: one blocking
 * look for every module's trees together (killTreesSync).
 */
export function killTreesOnExit(trees: () => TreeToKill[]): void {
	if (exitTrees.size === 0)
		// However crb ends (a signal handler's exit, an uncaught error).
		process.on("exit", () => killTreesSync([...exitTrees].flatMap((t) => t())));
	exitTrees.add(trees);
}

/** One tree for killTreesSync. */
export interface TreeToKill {
	child: ChildProcess;
	spawned: number | SpawnWindow;
	roots?: TreeRoot[];
}

/**
 * crb's way out: one blocking look (EXIT_LOOK_MS at most) for every tree,
 * what it takes killed, then every root by its handle whatever the look
 * found: a root never outlives crb (a timed git holds its clone's lock).
 * What the trees start after the look may: the price of a synchronous exit.
 */
export function killTreesSync(trees: TreeToKill[]): void {
	const live = trees.filter(
		(t) => t.child.pid !== undefined && t.child.exitCode === null,
	);
	if (live.length === 0) return;
	const table = lookSync(EXIT_LOOK_MS);
	for (const t of live) {
		const root = t.child.pid as number;
		if (table) {
			const sweep = new TreeSweep(
				rootsOf(root, t.spawned, t.roots),
				Date.now(),
			);
			for (const pid of sweep.take(table, Date.now()))
				if (pid !== root) terminate(pid);
		}
		killByHandle(t.child);
	}
}

/** crb's own root, then `extra` (not the root again). */
function rootsOf(
	root: number,
	spawned: number | SpawnWindow,
	extra: TreeRoot[] = [],
): TreeRoot[] {
	const at = typeof spawned === "number" ? { since: spawned } : spawned;
	return [
		{
			pid: root,
			since: at.since,
			live: true,
			...(at.bornBy === undefined ? {} : { bornBy: at.bornBy }),
		},
		...extra.filter((r) => r.pid !== root),
	];
}

/** TerminateProcess on crb's own handle: never another process. */
function killByHandle(child: ChildProcess): void {
	if (child.exitCode === null && child.signalCode === null)
		child.kill("SIGKILL");
}

/**
 * Kills every process `sweepTree`'s rules take from `roots` (dead ones,
 * none crb's own), all started at `sinceMs`. Resolves once done; never
 * rejects. Off Windows: nothing to do.
 */
export function sweepOrphans(
	pids: number[],
	sinceMs: number,
	untilMs = Date.now(),
): Promise<void> {
	return sweepTree(
		pids.map((pid) => ({ pid, since: sinceMs })),
		untilMs,
	);
}

/** Sweeps from `roots`, their windows ending at `untilMs` at the latest. */
export async function sweepTree(
	roots: TreeRoot[],
	untilMs: number,
): Promise<void> {
	if (process.platform !== "win32" || roots.length === 0) return;
	await sweepLoop(new TreeSweep(roots, untilMs), realDeps, newStats());
}

/** A live member of a tree, as a look saw it: its pid and start (ms). */
export interface TreeMember {
	pid: number;
	born: number;
}

/**
 * The tree under `root` in `table`: every process started since `sinceMs`
 * (less SLACK_MS) under it, each no earlier than its parent; and every
 * `known` member still running under its pid with its start (one whose
 * parent died is no longer under the root), with its own. Not the root.
 */
export function treeOf(
	table: Proc[],
	root: number,
	sinceMs: number,
	known: TreeMember[] = [],
): TreeMember[] {
	const into = new Map<number, number>([[root, sinceMs - SLACK_MS]]);
	const out: TreeMember[] = [];
	const bornOf = new Map(known.map((m) => [m.pid, m.born]));
	for (const p of table) {
		const born = bornOf.get(p.pid);
		if (born === undefined || into.has(p.pid)) continue;
		if (Math.abs(p.born - born) > SLACK_MS) continue;
		into.set(p.pid, p.born);
		out.push({ pid: p.pid, born: p.born });
	}
	for (let grew = true; grew; ) {
		grew = false;
		for (const p of table) {
			if (into.has(p.pid)) continue;
			const floor = into.get(p.ppid);
			if (floor === undefined || p.born < floor) continue;
			into.set(p.pid, p.born);
			out.push({ pid: p.pid, born: p.born });
			grew = true;
		}
	}
	return out;
}

/**
 * The live tree under `root` (treeOf), from one look. Null when the look
 * failed or was cut (it says nothing of who is gone). Never rejects. Off
 * Windows: none.
 */
export async function snapshotTree(
	root: number,
	sinceMs: number,
	known: TreeMember[] = [],
): Promise<TreeMember[] | null> {
	if (process.platform !== "win32") return [];
	const table = await look();
	return table && treeOf(table, root, sinceMs, known);
}

/** A member TreeWatch keeps: its start, and when a look found it gone. */
export interface Known extends TreeMember {
	gone?: number;
}

/**
 * A Windows agent's tree after its root exited by itself (a crash, CAR-411):
 * no taskkill names its pids, and a process gone leaves no trace of its
 * children but their parent's pid. So `learn` looks at the tree's members
 * (the agent under a .cmd shim, its own layers) once the agent is up, and
 * again at every turn's start; once the root exits unsignalled, `exited`
 * sweeps the children of the root and of every member, each in its own
 * window: its start (the root's spawn time, a member's CreationDate) to
 * the exit, or to the look that found it gone. A member still running is
 * taken too. So never a process that reused a pid, but for one that did so
 * between the member's death and the next look, and whose own child is
 * still there at the sweep.
 *
 * Known gap: a process born in a turn after its look (a shell the agent's
 * tool runs), which dies with the agent, leaves its children unreachable.
 * After a `signalled` stop, killWindowsTree's sweep has the tree: none.
 */
export class TreeWatch {
	#members = new Map<number, Known>();
	#look: Promise<void> = Promise.resolve();
	#signalled = false;
	#exited = false;

	constructor(
		private readonly root: number,
		private readonly spawnedAt: number,
		private readonly deps: {
			snapshot: typeof snapshotTree;
			sweep: typeof sweepTree;
			now: () => number;
		} = { snapshot: snapshotTree, sweep: sweepTree, now: Date.now },
	) {}

	/**
	 * Takes a look (after any under way): new members are added, a member
	 * it doesn't find is closed at the look's end. Settles once taken
	 * (never rejects); nothing need wait for it.
	 */
	learn(): Promise<void> {
		if (this.#exited || this.#signalled) return this.#look;
		this.#look = this.#look.then(async () => {
			const known = [...this.#members.values()]
				.filter((m) => m.gone === undefined)
				.map(({ pid, born }) => ({ pid, born }));
			const seen = await this.deps
				.snapshot(this.root, this.spawnedAt, known)
				.catch(() => null);
			// A failed look says nothing of who is gone.
			if (seen === null) return;
			const at = this.deps.now();
			const live = new Set(seen.map((m) => m.pid));
			for (const m of known)
				if (!live.has(m.pid)) {
					const kept = this.#members.get(m.pid);
					if (kept) kept.gone = at;
				}
			for (const m of seen) {
				const kept = this.#members.get(m.pid);
				// A pid again under another start: a new member.
				if (!kept || kept.gone !== undefined || kept.born !== m.born)
					this.#members.set(m.pid, { ...m });
			}
		});
		return this.#look;
	}

	/** The members once the look under way is done (tests). */
	async members(): Promise<Known[]> {
		await this.#look;
		return [...this.#members.values()].map((m) => ({ ...m }));
	}

	/**
	 * The members as sweep roots, as known now (each with its start, and
	 * its end once a look found it gone): a kill's sweep takes their
	 * children too, though their parent died before the kill (CAR-499).
	 */
	roots(): TreeRoot[] {
		return [...this.#members.values()].map((m) => ({
			pid: m.pid,
			since: m.born,
			born: m.born,
			...(m.gone === undefined ? {} : { until: m.gone }),
		}));
	}

	/** crb signalled the tree: its kill sweeps it. */
	signalled(): void {
		this.#signalled = true;
	}

	/**
	 * The root exited (at `at`): the sweep of what it left, once the look
	 * under way is done; null when signalled (or already swept). Never
	 * rejects.
	 */
	exited(at = this.deps.now()): Promise<void> | null {
		if (this.#signalled || this.#exited) return null;
		this.#exited = true;
		const root: TreeRoot = { pid: this.root, since: this.spawnedAt };
		return this.#look
			.then(() => this.deps.sweep([root, ...this.roots()], at))
			.catch(() => {});
	}
}

/** The timer functions runBounded's bound runs on. */
export interface BoundTimers {
	setTimeout: (fn: () => void, ms: number) => unknown;
	clearTimeout: (timer: unknown) => void;
}

/** The real timers, as this module loaded (before any test fakes them). */
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const REAL_TIMERS: BoundTimers = {
	setTimeout: (fn, ms) => realSetTimeout(fn, ms),
	clearTimeout: (t) => realClearTimeout(t as ReturnType<typeof setTimeout>),
};

/**
 * Runs a command to its end, or kills it after `timeoutMs` and says so
 * (naming `what`, a sweep by default). Resolves either way: `ok` when it
 * ran to its end with exit 0, its stdout when `capture` (what it wrote
 * before a cut). `detached`: it may outlive this process (unref'd, its own
 * job on Windows), so the timeout doesn't apply.
 */
export function runBounded(
	command: string,
	args: string[],
	options: {
		timeoutMs: number;
		/**
		 * Its timeout's clock: the real one, taken at load, by default. A
		 * test's fake setTimeout (vi.useFakeTimers after import) then never
		 * cuts a real look short as it jumps a crb timer that started the
		 * kill (CAR-447); a test of the bound itself passes the fake one.
		 */
		timers?: BoundTimers;
		detached?: boolean;
		capture?: boolean;
		what?: string;
		log?: (line: string) => void;
		/** Its pid, once spawned. */
		onSpawn?: (pid: number) => void;
	},
): Promise<{ ok: boolean; out: string; timedOut?: boolean }> {
	const log =
		options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
	const what = options.what ?? "the sweep for a killed process tree";
	return new Promise((resolve) => {
		const capture = options.capture === true && !options.detached;
		const proc = spawn(command, args, {
			stdio: ["ignore", capture ? "pipe" : "ignore", "ignore"],
			windowsHide: true,
			detached: options.detached === true,
		});
		if (proc.pid !== undefined) options.onSpawn?.(proc.pid);
		if (options.detached) {
			proc.unref();
			proc.once("error", () => {});
			resolve({ ok: true, out: "" });
			return;
		}
		let out = "";
		proc.stdout?.on("data", (d: Buffer) => {
			out += d.toString();
		});
		const timers = options.timers ?? REAL_TIMERS;
		const timer = timers.setTimeout(() => {
			log(`crb: ${what} was cut short after ${options.timeoutMs} ms`);
			proc.kill();
			resolve({ ok: false, out, timedOut: true });
		}, options.timeoutMs);
		proc.once("error", () => {
			timers.clearTimeout(timer);
			resolve({ ok: false, out });
		});
		proc.once("close", (code) => {
			timers.clearTimeout(timer);
			resolve({ ok: code === 0, out });
		});
	});
}
