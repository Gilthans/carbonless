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
}

/**
 * The sweep's PowerShell. Plain language only (hashtables, DateTime
 * ticks), so it runs the same under Constrained Language Mode; any error
 * ends it (`Stop`, then exit 1), and every loop is bounded.
 *
 * A process is the tree's when its parent is one of the `roots` and it
 * started in that root's window, from its `since` to `untilMs` (a later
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
			return `  $dead[${pid}] = [long]${ticks(r.since - SLACK_MS)}; $until[${pid}] = $end; $born[${pid}] = [long]${born}`;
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

/**
 * The snapshot's PowerShell: every live descendant of `root` started
 * since `sinceMs` (each after its parent), one "pid ticks" line each, its
 * CreationDate in .NET ticks. Plain language, bounded, `exit 1` on error.
 */
export function treeScript(root: number, sinceMs: number): string {
	return `
$ErrorActionPreference = 'Stop'
try {
  $in = @{}
  $in[${Math.trunc(root)}] = [long]${ticks(sinceMs - SLACK_MS)}
  $all = @(Get-CimInstance -ClassName Win32_Process -OperationTimeoutSec 10 -Property ProcessId,ParentProcessId,CreationDate)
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

/** treeScript's lines; anything else is skipped. */
export function parseTree(out: string): TreeMember[] {
	const members: TreeMember[] = [];
	for (const line of out.split(/\r?\n/)) {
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
 * The live descendants of `root` (TreeMember), started since `sinceMs`.
 * Never rejects: a failed or cut look finds none. Off Windows: none.
 */
export async function snapshotTree(
	root: number,
	sinceMs: number,
): Promise<TreeMember[]> {
	if (process.platform !== "win32") return [];
	const out = await runBounded(
		"powershell",
		["-NoProfile", "-NonInteractive", "-Command", treeScript(root, sinceMs)],
		{ timeoutMs: SWEEP_TIMEOUT_MS, capture: true },
	);
	return parseTree(out ?? "");
}

/**
 * A Windows agent's tree after its root exited by itself (a crash, CAR-411):
 * no taskkill names its pids, and a process gone leaves no trace of its
 * children but their parent's pid. So, once the agent is up and before its first turn, `learn` takes
 * one snapshot of its members (the agent under a .cmd shim, its own
 * layers); once the root exits unsignalled, `exited` sweeps the children
 * of the root and of every member, each in its own window (the root's
 * start, or the member's, to the exit), a member still running included:
 * the root's pid and start time, so never a process that reused a pid.
 * After a `signalled` stop, killWindowsTree's sweep has it: none.
 */
export class TreeWatch {
	#members: Promise<TreeMember[]> = Promise.resolve([]);
	#signalled = false;
	#exited = false;

	constructor(
		private readonly root: number,
		private readonly spawnedAt: number,
		private readonly deps: {
			snapshot: typeof snapshotTree;
			sweep: typeof sweepTree;
		} = { snapshot: snapshotTree, sweep: sweepTree },
	) {}

	/**
	 * Takes the snapshot (once the tree is up); a later call takes it
	 * again. Settles once taken (never rejects).
	 */
	learn(): Promise<void> {
		if (this.#exited || this.#signalled) return Promise.resolve();
		this.#members = this.deps.snapshot(this.root, this.spawnedAt);
		return this.#members.then(
			() => {},
			() => {},
		);
	}

	/** crb signalled the tree: its kill sweeps it. */
	signalled(): void {
		this.#signalled = true;
	}

	/**
	 * The root exited (at `at`): the sweep of what it left, once the
	 * snapshot under way is done; null when signalled (or already swept).
	 * Never rejects.
	 */
	exited(at = Date.now()): Promise<void> | null {
		if (this.#signalled || this.#exited) return null;
		this.#exited = true;
		const root: TreeRoot = { pid: this.root, since: this.spawnedAt };
		return this.#members
			.catch(() => [])
			.then((members) =>
				this.deps.sweep(
					[
						root,
						...members.map((m) => ({
							pid: m.pid,
							since: m.born,
							born: m.born,
						})),
					],
					at,
				),
			)
			.catch(() => {});
	}
}

/**
 * Runs a command to its end, or kills it after `timeoutMs` and says so.
 * Resolves either way: with its stdout when `capture` (what it wrote before
 * a cut), else undefined. `detached`: it may outlive this process (unref'd,
 * its own job on Windows), so the timeout doesn't apply.
 */
export function runBounded(
	command: string,
	args: string[],
	options: {
		timeoutMs: number;
		detached?: boolean;
		capture?: boolean;
		log?: (line: string) => void;
	},
): Promise<string | undefined> {
	const log =
		options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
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
			resolve(undefined);
			return;
		}
		let out = "";
		proc.stdout?.on("data", (d: Buffer) => {
			out += d.toString();
		});
		const result = () => (capture ? out : undefined);
		const timer = setTimeout(() => {
			log(
				`crb: the sweep for a killed process tree was cut short after ${options.timeoutMs} ms`,
			);
			proc.kill();
			resolve(result());
		}, options.timeoutMs);
		const done = () => {
			clearTimeout(timer);
			resolve(result());
		};
		proc.once("error", done);
		proc.once("close", done);
	});
}
