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

/**
 * The sweep's PowerShell. Plain language only (hashtables, DateTime
 * ticks), so it runs the same under Constrained Language Mode; any error
 * ends it (`Stop`, then exit 1), and every loop is bounded.
 *
 * A process is the tree's when its parent is one of the dead `pids` and it
 * started between `sinceMs` and `killedAt` (a later one is a stranger's
 * under a reused pid), or its parent is one the sweep found and it started
 * before the sweep killed that parent. Never the sweep itself.
 */
export function sweepScript(
	pids: number[],
	sinceMs: number,
	killedAt: number,
): string {
	return `
$ErrorActionPreference = 'Stop'
try {
  $dead = @{}
  foreach ($p in @(${pids.map((p) => Math.trunc(p)).join(",")})) { $dead[[int]$p] = $true }
  $mine = @{}
  $since = [long]${ticks(sinceMs - SLACK_MS)}
  $until = [long]${ticks(killedAt + SLACK_MS)}
  $slack = [long]${SLACK_MS * 10_000}
  for ($i = 0; $i -lt ${SWEEP_PASSES}; $i++) {
    $all = @(Get-CimInstance -ClassName Win32_Process -OperationTimeoutSec 10 -Property ProcessId,ParentProcessId,CreationDate)
    $found = @()
    for ($j = 0; $j -lt 64; $j++) {
      $grew = $false
      foreach ($p in $all) {
        $id = [int]$p.ProcessId
        $pp = [int]$p.ParentProcessId
        if ($id -eq $PID -or $dead.ContainsKey($id) -or $mine.ContainsKey($id) -or $null -eq $p.CreationDate) { continue }
        $at = $p.CreationDate.ToUniversalTime().Ticks
        if ($at -lt $since) { continue }
        if ($dead.ContainsKey($pp)) { $limit = $until }
        elseif ($mine.ContainsKey($pp)) { $limit = $mine[$pp] }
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
 * Kills every process `sweepScript` names as the tree's. Resolves once
 * done, or after `SWEEP_TIMEOUT_MS` (logged); never rejects (a failed
 * sweep leaves what it couldn't kill). Off Windows: nothing to do.
 */
export function sweepOrphans(
	pids: number[],
	sinceMs: number,
	killedAt = Date.now(),
	options: { detached?: boolean } = {},
): Promise<void> {
	if (process.platform !== "win32" || pids.length === 0)
		return Promise.resolve();
	return runBounded(
		"powershell",
		[
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			sweepScript(pids, sinceMs, killedAt),
		],
		{ ...options, timeoutMs: SWEEP_TIMEOUT_MS },
	);
}

/**
 * Runs a command to its end, or kills it after `timeoutMs` and says so.
 * Resolves either way. `detached`: it may outlive this process (unref'd,
 * its own job on Windows), so the timeout doesn't apply.
 */
export function runBounded(
	command: string,
	args: string[],
	options: {
		timeoutMs: number;
		detached?: boolean;
		log?: (line: string) => void;
	},
): Promise<void> {
	const log =
		options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
	return new Promise((resolve) => {
		const proc = spawn(command, args, {
			stdio: "ignore",
			windowsHide: true,
			detached: options.detached === true,
		});
		if (options.detached) {
			proc.unref();
			proc.once("error", () => {});
			resolve();
			return;
		}
		const timer = setTimeout(() => {
			log(
				`crb: the sweep for a killed git's processes was cut short after ${options.timeoutMs} ms`,
			);
			proc.kill();
			resolve();
		}, options.timeoutMs);
		const done = () => {
			clearTimeout(timer);
			resolve();
		};
		proc.once("error", done);
		proc.once("close", done);
	});
}
