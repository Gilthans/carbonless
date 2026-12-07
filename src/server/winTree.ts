import { type ChildProcess, spawn, spawnSync } from "node:child_process";

/**
 * Windows has no process groups: `taskkill /t` kills the tree it sees at
 * that moment. A process the tree was starting just then (an MSYS shell
 * exec'ing its command, git starting pack-objects) is created after that
 * look, under a parent that then dies: no later `taskkill /t` reaches it,
 * and it runs on holding the clone (CAR-349: one kill in 50 landing ~50 ms
 * after git started left its alias's `sleep` behind on CI).
 *
 * So the tree goes in two steps: taskkill, which says every pid it killed,
 * then a sweep for processes whose parent is one of those pids, started
 * while the tree ran (not a later process that reused a pid), killed with
 * theirs, until a look finds none. `detached`: the sweep outlives crb (on
 * its way out); else it is crb's child and goes with it.
 */
export function killWindowsTree(
	child: ChildProcess,
	startedAt: number,
	options: { detached?: boolean } = {},
): { killed: boolean; swept: Promise<void> } {
	if (child.pid === undefined || child.exitCode !== null)
		return { killed: true, swept: Promise.resolve() };
	const kill = spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
		encoding: "utf8",
		windowsHide: true,
	});
	if (kill.error) return { killed: false, swept: Promise.resolve() };
	const killedAt = Date.now();
	const named = namedPids(child.pid, `${kill.stdout}`);
	if (options.detached) {
		// crb is exiting: no time to wait for the tree's pids to be gone.
		void sweepOrphans(named, startedAt, killedAt, options);
		return { killed: true, swept: Promise.resolve() };
	}
	return {
		killed: true,
		swept: settleDead(named).then((pids) =>
			sweepOrphans(pids, startedAt, killedAt),
		),
	};
}

/** How long the tree's pids get to be gone after taskkill. */
const SETTLE_MS = 2_000;

/**
 * The pids of the tree taskkill killed, from its output: "SUCCESS: The
 * process with PID 6160 (child process of PID 4060) has been terminated.",
 * localised, so every number on it. The root's line names its parent too:
 * crb, never one of them (the sweep must never take crb's other children).
 */
export function namedPids(root: number, out: string): number[] {
	const named = new Set<number>([root]);
	for (const n of out.match(/\d+/g) ?? []) named.add(Number(n));
	named.delete(process.pid);
	return [...named];
}

/**
 * Of `pids`, those gone once taskkill is done: a number that is still a
 * live process isn't the tree's (a parent outside it). A terminated
 * process can still answer for a moment, so each gets SETTLE_MS.
 */
export async function settleDead(pids: number[]): Promise<number[]> {
	const deadline = Date.now() + SETTLE_MS;
	let alive = pids.filter(isAlive);
	while (alive.length > 0 && Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 50));
		alive = alive.filter(isAlive);
	}
	return pids.filter((pid) => !alive.includes(pid));
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: there, just not ours to signal.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** How many looks a sweep takes at most (each kills what the last missed). */
const SWEEP_PASSES = 10;
/** A sweep longer than this (a stuck WMI) is stopped: what's left stays. */
const SWEEP_TIMEOUT_MS = 20_000;
/** Rounding between Date.now() and a process's CreationDate (one clock). */
const SLACK_MS = 100;

/** .NET ticks (100 ns since 0001-01-01 UTC) of an epoch time in ms. */
const ticks = (ms: number) =>
	((BigInt(Math.round(ms)) + 62_135_596_800_000n) * 10_000n).toString();

/** A dead process whose leftover children a sweep takes (see sweepScript). */
export interface TreeRoot {
	pid: number;
	/** Its children started no earlier than this (ms): when it started. */
	since: number;
	/**
	 * When it started (ms, from its CreationDate), when known: a live
	 * process under its pid started then is still it (a member of the tree
	 * that outlived the root), so killed too. Unknown: never killed.
	 */
	born?: number;
	/**
	 * Its children started no later than this (ms), when it is known to
	 * have died earlier than the sweep's end (TreeWatch: a member a later
	 * snapshot found gone).
	 */
	until?: number;
}

/**
 * The sweep's PowerShell. Plain language only (hashtables, DateTime
 * ticks), so it runs the same under Constrained Language Mode; any error
 * ends it (`Stop`, then exit 1), and every loop is bounded.
 *
 * A process is the tree's when its parent is one of the `roots` and it
 * started in that root's window, from its `since` to its `until` or
 * `untilMs`, whichever is first (a later
 * one is a stranger's under a reused pid), or its parent is one the sweep
 * found and it started before the sweep killed that parent. A live process
 * under a root's pid is the root itself when it started at its `born`
 * (killed, its children taken as the sweep's); else a stranger that reused
 * the pid: never killed, and the root's window ends where it started.
 * Never the sweep itself.
 */
export function sweepScript(roots: TreeRoot[], untilMs: number): string {
	const set = roots
		.map((r) => {
			const pid = Math.trunc(r.pid);
			const born = r.born === undefined ? "0" : ticks(r.born);
			const until =
				r.until === undefined || r.until > untilMs
					? "$end"
					: `[long]${ticks(r.until + SLACK_MS)}`;
			return `  $dead[${pid}] = [long]${ticks(r.since - SLACK_MS)}; $until[${pid}] = ${until}; $born[${pid}] = [long]${born}`;
		})
		.join("\n");
	return `
$ErrorActionPreference = 'Stop'
try {
  $dead = @{}
  $until = @{}
  $born = @{}
  $end = [long]${ticks(untilMs + SLACK_MS)}
${set}
  $mine = @{}
  $slack = [long]${SLACK_MS * 10_000}
  for ($i = 0; $i -lt ${SWEEP_PASSES}; $i++) {
    $all = @(Get-CimInstance -ClassName Win32_Process -OperationTimeoutSec 10 -Property ProcessId,ParentProcessId,CreationDate)
    $found = @()
    foreach ($p in $all) {
      $id = [int]$p.ProcessId
      if (-not $dead.ContainsKey($id) -or $mine.ContainsKey($id) -or $id -eq $PID -or $null -eq $p.CreationDate) { continue }
      $at = $p.CreationDate.ToUniversalTime().Ticks
      $off = $at - $born[$id]
      if ($off -lt 0) { $off = -$off }
      if ($born[$id] -gt 0 -and $off -le $slack) {
        $mine[$id] = [long]::MaxValue
        $found += $id
      } elseif ($at -lt $until[$id]) { $until[$id] = $at }
    }
    for ($j = 0; $j -lt 64; $j++) {
      $grew = $false
      foreach ($p in $all) {
        $id = [int]$p.ProcessId
        $pp = [int]$p.ParentProcessId
        if ($id -eq $PID -or $dead.ContainsKey($id) -or $mine.ContainsKey($id) -or $null -eq $p.CreationDate) { continue }
        $at = $p.CreationDate.ToUniversalTime().Ticks
        if ($mine.ContainsKey($pp)) { $limit = $mine[$pp] }
        elseif ($dead.ContainsKey($pp)) {
          if ($at -lt $dead[$pp]) { continue }
          $limit = $until[$pp]
        }
        else { continue }
        if ($at -gt $limit) { continue }
        $mine[$id] = [long]::MaxValue
        $found += $id
        $grew = $true
      }
      if (-not $grew) { break }
    }
    if ($found.Count -eq 0) { break }
    foreach ($id in $found) {
      Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
      $mine[$id] = [datetime]::UtcNow.Ticks + $slack
    }
  }
} catch { exit 1 }
`;
}

/**
 * Kills every process `sweepScript` names as the tree's, for dead `pids`
 * that all started at `sinceMs`. Resolves once done, or after
 * `SWEEP_TIMEOUT_MS` (logged); never rejects (a failed sweep leaves what
 * it couldn't kill). Off Windows: nothing to do.
 */
export function sweepOrphans(
	pids: number[],
	sinceMs: number,
	killedAt = Date.now(),
	options: { detached?: boolean } = {},
): Promise<void> {
	return sweepTree(
		pids.map((pid) => ({ pid, since: sinceMs })),
		killedAt,
		options,
	);
}

/** sweepOrphans with a window per root (TreeRoot). */
export function sweepTree(
	roots: TreeRoot[],
	untilMs: number,
	options: { detached?: boolean } = {},
): Promise<void> {
	if (process.platform !== "win32" || roots.length === 0)
		return Promise.resolve();
	return runBounded(
		"powershell",
		["-NoProfile", "-NonInteractive", "-Command", sweepScript(roots, untilMs)],
		{ ...options, timeoutMs: SWEEP_TIMEOUT_MS },
	).then(() => {});
}

/** Epoch ms of .NET ticks (sweepScript's `ticks`, reversed). */
const fromTicks = (t: bigint) => Number(t / 10_000n) - 62_135_596_800_000;

/** A snapshot longer than this (a stuck WMI) is dropped: it only loses coverage. */
const SNAPSHOT_TIMEOUT_MS = 5_000;

/**
 * The snapshot's PowerShell: every live descendant of `root` started
 * since `sinceMs` (each after its parent), and every `known` member still
 * running under its pid with its start (one whose parent died is no
 * longer under the root), with their descendants too. One "pid ticks"
 * line each, its CreationDate in .NET ticks. Plain language, bounded,
 * `exit 1` on error.
 */
export function treeScript(
	root: number,
	sinceMs: number,
	known: TreeMember[] = [],
): string {
	const seeds = known
		.map((m) => `  $known[${Math.trunc(m.pid)}] = [long]${ticks(m.born)}`)
		.join("\n");
	return `
$ErrorActionPreference = 'Stop'
try {
  $in = @{}
  $in[${Math.trunc(root)}] = [long]${ticks(sinceMs - SLACK_MS)}
  $known = @{}
${seeds}
  $slack = [long]${SLACK_MS * 10_000}
  $all = @(Get-CimInstance -ClassName Win32_Process -OperationTimeoutSec 4 -Property ProcessId,ParentProcessId,CreationDate)
  foreach ($p in $all) {
    $id = [int]$p.ProcessId
    if (-not $known.ContainsKey($id) -or $in.ContainsKey($id) -or $null -eq $p.CreationDate) { continue }
    $at = $p.CreationDate.ToUniversalTime().Ticks
    $off = $at - $known[$id]
    if ($off -lt 0) { $off = -$off }
    if ($off -gt $slack) { continue }
    $in[$id] = $at
    "$id $at"
  }
  for ($j = 0; $j -lt 64; $j++) {
    $grew = $false
    foreach ($p in $all) {
      $id = [int]$p.ProcessId
      $pp = [int]$p.ParentProcessId
      if ($id -eq $PID -or $in.ContainsKey($id) -or -not $in.ContainsKey($pp) -or $null -eq $p.CreationDate) { continue }
      $at = $p.CreationDate.ToUniversalTime().Ticks
      if ($at -lt $in[$pp]) { continue }
      $in[$id] = $at
      "$id $at"
      $grew = $true
    }
    if (-not $grew) { break }
  }
} catch { exit 1 }
`;
}

/** A live member of a tree, as a snapshot saw it: its pid and start (ms). */
export interface TreeMember {
	pid: number;
	born: number;
}

/**
 * treeScript's lines; anything else is skipped, and so is a last line with
 * no newline after it (a look cut mid-line).
 */
export function parseTree(out: string): TreeMember[] {
	const members: TreeMember[] = [];
	const lines = out.split(/\r?\n/);
	lines.pop();
	for (const line of lines) {
		const m = /^(\d+) (\d+)$/.exec(line.trim());
		if (!m) continue;
		members.push({
			pid: Number(m[1]),
			born: fromTicks(BigInt(m[2] as string)),
		});
	}
	return members;
}

/**
 * The live descendants of `root` started since `sinceMs`, and the `known`
 * members still running (TreeMember). Null when the look failed or was
 * cut (it says nothing of who is gone). Never rejects. Off Windows: none.
 */
export async function snapshotTree(
	root: number,
	sinceMs: number,
	known: TreeMember[] = [],
): Promise<TreeMember[] | null> {
	if (process.platform !== "win32") return [];
	const run = await runBounded(
		"powershell",
		[
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			treeScript(root, sinceMs, known),
		],
		{
			timeoutMs: SNAPSHOT_TIMEOUT_MS,
			capture: true,
			what: "the look at an agent's process tree",
		},
	);
	return run.ok ? parseTree(run.out) : null;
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
			.then(() =>
				this.deps.sweep(
					[
						root,
						...[...this.#members.values()].map((m) => ({
							pid: m.pid,
							since: m.born,
							born: m.born,
							...(m.gone === undefined ? {} : { until: m.gone }),
						})),
					],
					at,
				),
			)
			.catch(() => {});
	}
}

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
		detached?: boolean;
		capture?: boolean;
		what?: string;
		log?: (line: string) => void;
	},
): Promise<{ ok: boolean; out: string }> {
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
		const timer = setTimeout(() => {
			log(`crb: ${what} was cut short after ${options.timeoutMs} ms`);
			proc.kill();
			resolve({ ok: false, out });
		}, options.timeoutMs);
		proc.once("error", () => {
			clearTimeout(timer);
			resolve({ ok: false, out });
		});
		proc.once("close", (code) => {
			clearTimeout(timer);
			resolve({ ok: code === 0, out });
		});
	});
}
