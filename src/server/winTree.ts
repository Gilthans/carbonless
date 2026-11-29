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
 * theirs, until a look finds none.
 */
export function killWindowsTree(
	child: ChildProcess,
	startedAt: number,
): { killed: boolean; swept: Promise<void> } {
	if (child.pid === undefined || child.exitCode !== null)
		return { killed: true, swept: Promise.resolve() };
	const kill = spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
		encoding: "utf8",
		windowsHide: true,
	});
	if (kill.error) return { killed: false, swept: Promise.resolve() };
	// "SUCCESS: The process with PID 6160 (child process of PID 4060) has
	// been terminated.", localised: every number on a line is a pid of the
	// tree (the parent's too).
	const pids = new Set<number>([child.pid]);
	for (const n of `${kill.stdout}`.match(/\d+/g) ?? []) pids.add(Number(n));
	return {
		killed: true,
		swept: sweepOrphans([...pids], startedAt, Date.now()),
	};
}

/** How many looks a sweep takes at most (each kills what the last missed). */
const SWEEP_PASSES = 10;

/**
 * Kills every process whose parent is one of the dead `pids` (killed by
 * `killedAt`), or one this sweep kills, with theirs. A child of `pids` was
 * started between `sinceMs` and `killedAt`: a later one is a stranger's
 * that reused the pid. Resolves once done; never rejects (a failed sweep
 * leaves what it couldn't kill).
 */
export function sweepOrphans(
	pids: number[],
	sinceMs: number,
	killedAt = Date.now(),
): Promise<void> {
	if (process.platform !== "win32" || pids.length === 0)
		return Promise.resolve();
	// A second of slack each way: CreationDate and Date.now() round apart.
	const script = `
$dead = [System.Collections.Generic.HashSet[int]]::new()
foreach ($p in '${pids.join(",")}'.Split(',')) { [void]$dead.Add([int]$p) }
$mine = [System.Collections.Generic.HashSet[int]]::new()
$since = ${Math.floor(sinceMs) - 1000}
$until = ${Math.ceil(killedAt) + 1000}
for ($i = 0; $i -lt ${SWEEP_PASSES}; $i++) {
  $all = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate)
  $found = [System.Collections.Generic.List[int]]::new()
  do {
    $grew = $false
    foreach ($p in $all) {
      $id = [int]$p.ProcessId; $pp = [int]$p.ParentProcessId
      if ($dead.Contains($id) -or $mine.Contains($id)) { continue }
      $at = ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds()
      if ($at -lt $since) { continue }
      if (-not ($mine.Contains($pp) -or ($dead.Contains($pp) -and $at -le $until))) { continue }
      [void]$mine.Add($id); $found.Add($id); $grew = $true
    }
  } while ($grew)
  if ($found.Count -eq 0) { break }
  foreach ($id in $found) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
}
`;
	return new Promise((resolve) => {
		const sweep = spawn(
			"powershell",
			["-NoProfile", "-NonInteractive", "-Command", script],
			{ stdio: "ignore", windowsHide: true },
		);
		sweep.once("error", () => resolve());
		sweep.once("close", () => resolve());
	});
}
