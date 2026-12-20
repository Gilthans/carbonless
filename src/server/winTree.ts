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
 *   itself and its pid goes to another before process.kill (tens to a few
 *   hundred ms; no atomic check is to be had in Constrained Language
 *   Mode). crb's own roots are killed by their handle, never by pid.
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
 * A look longer than this (a stuck WMI) is dropped. Generous: on a slow,
 * loaded machine PowerShell's start and the CIM query take seconds, and a
 * kill whose look was cut left the tree's helpers running (CAR-595).
 */
export const LOOK_TIMEOUT_MS = 30_000;
/**
 * After a kill's first look failed (its root then killed alone by its
 * handle), how many more looks may fail before its leftovers are given up.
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
  Get-CimInstance -ClassName Win32_Process -OperationTimeoutSec 25 -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object {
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

/** look(), saying when it was cut. Never rejects. */
async function lookOrTimeout(): Promise<LookAnswer> {
	if (process.platform !== "win32") return [];
	let self = -1;
	const run = await runBounded("powershell", LOOK_ARGS, {
		timeoutMs: LOOK_TIMEOUT_MS,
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
	#mine = new Map<number, { started: number; limit: number }>();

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

	/** `pids` were killed at `at`: a later child of theirs isn't theirs. */
	killed(pids: number[], at: number): void {
		for (const pid of pids) {
			const m = this.#mine.get(pid);
			if (m) m.limit = at + SLACK_MS;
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

/** What a sweep's looks did: a kill's span records it. */
interface SweepStats {
	/** Whether a look answered and found nothing more of the tree. */
	ok: boolean;
	looks: number;
	failedLooks: number;
	timedOutLooks: number;
	killed: number;
}

/**
 * Looks and kills until a look finds nothing of the tree (SWEEP_PASSES at
 * most). `kill` kills one pid (crb's own root by its handle). Gives up
 * (not `ok`) at the failed look past `failures` allowed. Never rejects.
 */
async function sweepLoop(
	sweep: TreeSweep,
	kill: (pid: number) => void,
	lookAt: () => Promise<LookAnswer> = lookOrTimeout,
	failures = 0,
): Promise<SweepStats> {
	const stats: SweepStats = {
		ok: true,
		looks: 0,
		failedLooks: 0,
		timedOutLooks: 0,
		killed: 0,
	};
	for (let pass = 0; pass < SWEEP_PASSES; pass++) {
		const answer = await lookAt().catch(() => null);
		stats.looks++;
		if (answer === null || answer === "timeout") {
			stats.failedLooks++;
			if (answer === "timeout") stats.timedOutLooks++;
			if (stats.failedLooks > failures) {
				stats.ok = false;
				return stats;
			}
			continue;
		}
		const pids = sweep.take(answer, Date.now());
		if (pids.length === 0) return stats;
		for (const pid of pids) kill(pid);
		stats.killed += pids.length;
		sweep.killed(pids, Date.now());
	}
	return stats;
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
 * first look answered (the root died at it); `late-look`, it didn't (cut
 * at LOOK_TIMEOUT_MS, or failed), so the root was killed alone by its
 * handle and a later look swept what it left; `root-alone`, no look
 * answered at all (LATE_LOOKS more tried).
 */
export type TreeKillFallback = "none" | "late-look" | "root-alone";

/** What a Windows tree kill did (its span's attributes). */
export interface TreeKillOutcome {
	fallback: TreeKillFallback;
	/** Whether a look was cut at its bound (LOOK_TIMEOUT_MS). */
	lookTimedOut: boolean;
	looks: number;
	failedLooks: number;
	/** Pids killed from the looks' tables (the root among them). */
	killed: number;
}

/**
 * Kills `child`'s tree (see the top of this file). The root dies at the
 * first look (its pid checked by its start), never before one ran: killed
 * first, a Node wrapper's job takes its child with it, leaving that
 * child's own children under a pid no look finds. A slow look is waited
 * for (LOOK_TIMEOUT_MS: generous, CAR-595). When it still fails, the root
 * is killed by its handle, and later looks (LATE_LOOKS may fail) sweep
 * what it left by the same rules: its children stay under its pid, checked
 * by their start, so one that reused the pid is never taken. Only when no
 * look answers at all may what it started outlive it (logged). Never a
 * `taskkill /t`: it walks parent pids alone (CAR-499), and once the root
 * is dead it finds nothing. `swept` settles once a look finds nothing of
 * the tree, `outcome` with it. A stop costs one look (about a second on a
 * loaded runner) before the tree goes. `roots`: more it starts from
 * (TreeWatch.roots). `detached`: crb is on its way out (killTreesSync).
 * `look`, `terminate` and `trace`: tests' fakes.
 */
export function killWindowsTree(
	child: ChildProcess,
	spawned: number | SpawnWindow,
	options: {
		detached?: boolean;
		roots?: TreeRoot[];
		look?: () => Promise<LookAnswer>;
		terminate?: (pid: number) => void;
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
	const root = child.pid;
	const sweep = new TreeSweep(
		rootsOf(root, spawned, options.roots),
		Number.POSITIVE_INFINITY,
	);
	// Gone by itself meanwhile: what started under its pid after this isn't
	// the tree's.
	child.once("exit", () => sweep.ended(root, Date.now()));
	const killRoot = () => killByHandle(child);
	const kill = options.terminate ?? terminate;
	const killOne = (pid: number) => (pid === root ? killRoot() : kill(pid));
	const span = (options.trace ?? traced).start("kill tree");
	const outcome = (async (): Promise<TreeKillOutcome> => {
		const first = await sweepLoop(sweep, killOne, options.look);
		let late: SweepStats | null = null;
		if (!first.ok) {
			// No look in time: the root goes now (a timed git holds its
			// clone's lock), and later looks find what it left under its pid.
			killRoot();
			late = await sweepLoop(sweep, killOne, options.look, LATE_LOOKS - 1);
			log(
				late.ok
					? "crb: a look at a process tree failed: its root was killed first, what it left swept by a later look"
					: "crb: no look at a process tree could be had: its root was killed alone",
			);
		}
		const all = [first, ...(late ? [late] : [])];
		const sum = (k: keyof Omit<SweepStats, "ok">) =>
			all.reduce((n, s) => n + s[k], 0);
		return {
			fallback: first.ok ? "none" : late?.ok ? "late-look" : "root-alone",
			lookTimedOut: sum("timedOutLooks") > 0,
			looks: sum("looks"),
			failedLooks: sum("failedLooks"),
			killed: sum("killed"),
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
	await sweepLoop(new TreeSweep(roots, untilMs), terminate);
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
