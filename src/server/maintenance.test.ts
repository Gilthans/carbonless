import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { getPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../test/git-fixture";
import { catFileCount, closeCatFiles, readObject } from "./catFile";
import { withRepoLock } from "./clone";
import { gitChildren } from "./git";
import {
	countObjects,
	FIRST_PASS_MS,
	IDLE_MS,
	MAINTAINED_AT,
	MAINTENANCE_EVERY_MS,
	type MaintenanceResult,
	maintainClone,
	maintainClones,
	maintenanceCommands,
	maintenanceOn,
	PASS_EVERY_MS,
	startMaintenance,
} from "./maintenance";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const git = (cwd: string, args: string[], input?: string) =>
	execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: testGitEnv(),
		input,
	}).trim();

const day = MAINTENANCE_EVERY_MS;

interface Grown {
	clone: string;
	/** Commits fetched by ID that no ref holds (PR heads a force-push dropped). */
	dangling: string[];
	/** Loose objects crb wrote that no ref holds. */
	looseUnreachable: string[];
}

/**
 * A bare clone grown as crb grows one: `k` fetches (each its own pack, as
 * a fetch of 100+ objects is), half of them commits fetched by ID with no
 * ref, and `k` crb writes (loose blobs and commits on refs/crb, plus loose
 * objects no ref holds).
 *
 * Built in a handful of git calls whatever `k` (CAR-351: a fetch per pack
 * started ~380 processes at k = 32, past 30 s on a loaded Windows runner):
 * one fast-import whose every checkpoint closes a pack, as a fetch leaves
 * one, then the loose objects by hash-object and the refs by update-ref.
 */
function grow(tmp: string, k: number): Grown {
	const clone = join(tmp, "repos", "acme", "widget.git");
	mkdirSync(join(tmp, "repos", "acme"), { recursive: true });
	git(tmp, ["init", "--quiet", "--bare", clone]);
	git(clone, ["config", "gc.auto", "0"]);

	// The fetches: k commits on origin/main, and k commits fetched by ID
	// (on refs/tmp/*, dropped below: no ref holds them). A checkpoint after
	// each closes its pack.
	const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
	let stream = "";
	for (let i = 1; i <= k; i++) {
		stream += `commit refs/remotes/origin/main\nmark :${i}\ncommitter t <t@t> ${1_700_000_000 + i} +0000\n${data(`m${i}`)}`;
		if (i > 1) stream += `from :${i - 1}\n`;
		for (let f = 0; f < 3; f++) {
			const body = `file ${i} ${f}\n`;
			stream += `M 100644 inline f${i}-${f}\n${data(body)}`;
		}
		stream += "checkpoint\n";
		const lost = `force-pushed away ${i}\n`;
		stream += `commit refs/tmp/d${i}\nmark :${k + i}\ncommitter t <t@t> ${1_700_000_000 + i} +0000\n${data(`d${i}`)}M 100644 inline lost\n${data(lost)}`;
		stream += "checkpoint\n";
	}
	const marks = join(tmp, "marks");
	git(
		clone,
		[
			// Every pack is kept, as a real fetch of 100+ objects is.
			"-c",
			"fastimport.unpackLimit=1",
			"fast-import",
			"--quiet",
			`--export-marks=${marks}`,
		],
		stream,
	);
	const byMark = new Map(
		readFileSync(marks, "utf8")
			.trim()
			.split("\n")
			.map((line) => line.split(" ") as [string, string]),
	);
	const dangling = Array.from(
		{ length: k },
		(_, i) => byMark.get(`:${k + i + 1}`) as string,
	);

	// crb's writes: per fetch, a loose event commit on a review ref, and a
	// loose object nothing refers to.
	const files = join(tmp, "loose");
	mkdirSync(files);
	const hashFiles = (type: string, bodies: string[]) => {
		const paths = bodies.map((body, i) => {
			const path = join(files, `${type}${i}`);
			writeFileSync(path, body);
			return path;
		});
		return git(
			clone,
			["hash-object", "-t", type, "-w", "--stdin-paths"],
			`${paths.join("\n")}\n`,
		).split("\n");
	};
	const looseUnreachable = hashFiles(
		"blob",
		Array.from({ length: k }, (_, i) => `mark ${i} unreferenced\n`),
	);
	const empty = git(clone, ["hash-object", "-t", "tree", "-w", "--stdin"], "");
	const events = hashFiles(
		"commit",
		Array.from(
			{ length: k },
			(_, i) =>
				`tree ${empty}\nauthor crb <crb@crb> ${1_700_000_000 + i} +0000\ncommitter crb <crb@crb> ${1_700_000_000 + i} +0000\n\ncrb: event ${i}\n`,
		),
	);
	git(
		clone,
		["update-ref", "--stdin"],
		[
			...events.map((oid, i) => `create refs/crb/reviews/r${i}/meta ${oid}\n`),
			...dangling.map((_, i) => `delete refs/tmp/d${i + 1}\n`),
		].join(""),
	);
	return { clone, dangling, looseUnreachable };
}

/** OIDs `cat-file --batch-check` can't find in `repo`. */
const missing = (repo: string, oids: string[]) =>
	git(repo, ["cat-file", "--batch-check"], `${oids.join("\n")}\n`)
		.split("\n")
		.filter((line) => line.endsWith(" missing"));

describe("clone maintenance", () => {
	let tmp: string;
	beforeEach(() => {
		tmp = mkdtempSync(join(tmpdir(), "crb-maint-"));
	});
	afterEach(async () => {
		// Windows keeps a running process's directory.
		await closeCatFiles();
		rmSync(tmp, { recursive: true, force: true });
	});

	it.each([
		[8, "geometric"],
		[32, "geometric"],
		[8, "git < 2.32"],
	] as const)(
		"packs a clone grown by %i fetches and writes into a few packs, losing nothing (%s)",
		async (k, plan) => {
			const grown = grow(join(tmp), k);
			const before = await countObjects(grown.clone);
			// Sanity: the clone grew as crb's do.
			expect(before.packs).toBeGreaterThanOrEqual(2 * k);
			expect(before.loose).toBeGreaterThanOrEqual(2 * k);

			const old = plan === "git < 2.32";
			const result = await maintainClone(grown.clone, {
				...(old ? { gitVersion: [2, 30] as [number, number] } : {}),
			});
			if (old) {
				// git's maintenance tasks finish each step on the next run. This
				// runs 2.30's plan on the installed git; on git 2.30.2 itself
				// (reviewed in Docker) it gave the same: 0 loose, nothing lost.
				expect(
					await maintainClone(grown.clone, {
						force: true,
						now: Date.now() + IDLE_MS + 1,
						gitVersion: [2, 30],
					}),
				).toMatchObject({ ran: true });
			}
			expect(result).toMatchObject({ ran: true });
			const after = await countObjects(grown.clone);
			expect(after.loose).toBe(0);
			// The same bound at k and 4k: the pack count no longer grows with use.
			// (Older git's incremental repack rolls small packs up only once
			// they add up to its batch size: it just doesn't add to them.)
			expect(after.packs).toBeLessThanOrEqual(old ? before.packs + 2 : 3);
			// Nothing is pruned: heads fetched by ID with no ref, and objects
			// crb wrote that nothing refers to, are all still there.
			expect(missing(grown.clone, grown.dangling)).toEqual([]);
			expect(missing(grown.clone, grown.looseUnreachable)).toEqual([]);
			expect(
				git(grown.clone, ["fsck", "--connectivity-only", "--no-dangling"]),
			).toBe("");
		},
	);

	it("keeps a review's old commits once a rewrite of its ref (compaction) leaves them unreachable, packed or loose", async () => {
		const grown = grow(tmp, 4);
		const { clone } = grown;
		const ident = ["-c", "user.name=crb", "-c", "user.email=crb@crb"];
		const empty = git(
			clone,
			["hash-object", "-t", "tree", "-w", "--stdin"],
			"",
		);
		/** A chain of `n` event commits on `ref`; returns them oldest first. */
		const chain = (ref: string, n: number) => {
			const commits: string[] = [];
			for (let i = 0; i < n; i++) {
				const parent = commits.at(-1);
				commits.push(
					git(clone, [
						...ident,
						"commit-tree",
						empty,
						...(parent ? ["-p", parent] : []),
						"-m",
						`crb: ${ref} ${i}`,
					]),
				);
			}
			git(clone, ["update-ref", ref, commits.at(-1) as string]);
			return commits;
		};
		/** Rewrites `ref` to one new commit, as compaction does (compare-and-swap). */
		const compact = (ref: string, old: string) => {
			const single = git(clone, [
				...ident,
				"commit-tree",
				empty,
				"-m",
				`crb: ${ref} compacted`,
			]);
			git(clone, ["update-ref", ref, single, old]);
		};
		// Packed while reachable (its own small pack, as a fetch of a
		// review's refs brings it), then made unreachable.
		const packed = chain("refs/crb/reviews/p/meta", 5);
		const name = git(
			clone,
			["pack-objects", "--quiet", join("objects", "pack", "pack")],
			`${packed.join("\n")}\n`,
		);
		git(clone, ["prune-packed"]);
		const ownPack = `pack-${name}.pack`;
		compact("refs/crb/reviews/p/meta", packed.at(-1) as string);
		// Still loose when it becomes unreachable.
		const loose = chain("refs/crb/reviews/l/meta", 5);
		compact("refs/crb/reviews/l/meta", loose.at(-1) as string);
		const packs = () => readdirSync(join(clone, "objects", "pack"));
		expect(packs()).toContain(ownPack);

		expect(await maintainClone(clone)).toMatchObject({ ran: true });
		expect((await countObjects(clone)).loose).toBe(0);
		// That pack was rolled up (its objects copied, the pack deleted),
		// its unreachable commits with it.
		expect(packs()).not.toContain(ownPack);
		expect(missing(clone, [...packed, ...loose])).toEqual([]);
		expect(
			missing(clone, [...grown.dangling, ...grown.looseUnreachable]),
		).toEqual([]);
	});

	it("closes the clone's long-running reader for the run; reads after start one again", async () => {
		const grown = grow(tmp, 2);
		const { clone } = grown;
		await readObject(clone, grown.dangling[0] as string);
		expect(catFileCount()).toBe(1);
		expect(await maintainClone(clone)).toMatchObject({ ran: true });
		// Closed before the repack, not reopened by it.
		expect(catFileCount()).toBe(0);
		expect((await readObject(clone, grown.dangling[1] as string))?.type).toBe(
			"commit",
		);
		expect(catFileCount()).toBe(1);
	});

	it("runs at most once a day per clone, and records when", async () => {
		const { clone } = grow(tmp, 2);
		const now = Date.now();
		expect(await maintainClone(clone, { now })).toMatchObject({ ran: true });
		const at = Number(git(clone, ["config", "--get", MAINTAINED_AT]));
		expect(at).toBeGreaterThan(0);
		expect(await maintainClone(clone, { now: at + day - 60_000 })).toEqual({
			ran: false,
			reason: "recent",
		});
		expect(await maintainClone(clone, { now: at + day + 1 })).toMatchObject({
			ran: true,
		});
	});

	it("skips a clone whose lock someone holds (an open or a fetch)", async () => {
		const { clone } = grow(tmp, 2);
		const before = await countObjects(clone);
		let release = () => {};
		const held = new Promise<void>((r) => {
			release = r;
		});
		let inside = () => {};
		const entered = new Promise<void>((r) => {
			inside = r;
		});
		const open = withRepoLock(clone, async () => {
			inside();
			await held;
		});
		await entered;
		// Doesn't wait for the open: a timeout of 0.
		expect(await maintainClone(clone, { now: Date.now() + IDLE_MS })).toEqual({
			ran: false,
			reason: "busy",
		});
		release();
		await open;
		expect(await countObjects(clone)).toEqual(before);
	});

	it("skips a clone this process used within the idle window", async () => {
		const { clone } = grow(tmp, 2);
		await withRepoLock(clone, async () => {});
		expect(await maintainClone(clone)).toEqual({ ran: false, reason: "busy" });
		expect(
			await maintainClone(clone, { now: Date.now() + IDLE_MS + 1 }),
		).toMatchObject({ ran: true });
	});

	it("never overlaps an open: one that comes during a run gets the lock once the run has given way", async () => {
		const { clone } = grow(tmp, 2);
		const order: string[] = [];
		// Held until the run is told to give way: only the open can end it.
		let locked = () => {};
		const holding = new Promise<void>((r) => {
			locked = r;
		});
		const gate = (signal: AbortSignal) => {
			locked();
			return signal.aborted
				? Promise.resolve()
				: new Promise<void>((r) =>
						signal.addEventListener("abort", () => r(), { once: true }),
					);
		};
		const run = maintainClone(clone, { gate }).then((r) => {
			order.push("maintenance done");
			return r;
		});
		// The run holds the lock (its gate is shut) before the open asks:
		// the gate is reached with the lock held, however long that took.
		await holding;
		expect(existsSync(`${clone}.lock`)).toBe(true);
		const open = withRepoLock(clone, async () => {
			order.push("open");
		});
		await Promise.all([run, open]);
		expect(order).toEqual(["maintenance done", "open"]);
		expect(await run).toEqual({ ran: false, reason: "yielded" });
	});

	it("goes through every clone one at a time, skipping what isn't one", async () => {
		const a = grow(join(tmp, "a"), 2);
		const reposRoot = join(tmp, "a", "repos");
		const b = join(reposRoot, "acme", "other.git");
		git(tmp, ["init", "--quiet", "--bare", b]);
		// A clone under way, and a stray file: never maintained.
		git(tmp, [
			"init",
			"--quiet",
			"--bare",
			join(reposRoot, "acme", "x.git.partial"),
		]);
		const lines: string[] = [];
		const results = await maintainClones({
			root: reposRoot,
			log: (m) => lines.push(m),
		});
		// In name order, each to its end before the next.
		expect([...results.keys()]).toEqual([b, a.clone]);
		expect([...results.values()].every((r) => r.ran)).toBe(true);
		expect(lines[1]).toMatch(
			/^maintenance acme\/widget\.git: \d+ loose, \d+ packs → 0 loose, \d+ packs/,
		);
	});
});

/** A git step that never ends by itself: a shell alias (its own child, `sleep`). */
const hang = (tag: string) => ["-c", `alias.crbhang=!sleep 6${tag}`, "crbhang"];

/**
 * A tag for one test's hang, unique on the machine while this worker
 * lives (its whole pid: other suites run beside this one, CAR-385).
 */
const hangTag = (n: number) => `${process.pid}${n}`;

/**
 * How long to look for a step's git to start. Before it come a few gits
 * (count-objects, and for the first test the repack itself), at idle
 * priority (lowPriority): on a loaded Windows runner, with other test
 * files' processes beside them, they took past waitFor's default 1 s
 * (CAR-493). The wait ends as soon as the git shows.
 */
const STEP_START = { timeout: 15_000 };

/**
 * Pids of the hang's `sleep 6<tag>` still running: by pgrep, or on Windows
 * by its command line (git's shell and sleep are MSYS processes there).
 * Only pgrep's "none matched" (exit 1) reads as none: a failed query
 * throws, so it can never pass for "gone", nor give getPriority no pid
 * (which reads this process's own priority, 0: CAR-385).
 */
const sleepers = (tag: string): number[] => {
	let out: string;
	try {
		out =
			process.platform === "win32"
				? execFileSync(
						"powershell",
						[
							"-NoProfile",
							"-Command",
							`Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'sleep*' -and $_.CommandLine -match '\\s6${tag}\\s*$' } | ForEach-Object { $_.ProcessId }`,
						],
						{ encoding: "utf8", windowsHide: true },
					)
				: execFileSync("pgrep", ["-f", `^sleep 6${tag}$`], {
						encoding: "utf8",
					});
	} catch (error) {
		if (
			process.platform !== "win32" &&
			(error as { status?: number }).status === 1
		)
			return [];
		throw error;
	}
	return out.trim().split(/\s+/).filter(Boolean).map(Number);
};

describe("maintenance gives way", () => {
	let tmp: string;
	beforeEach(() => {
		tmp = mkdtempSync(join(tmpdir(), "crb-maint-yield-"));
	});
	afterEach(async () => {
		// A failed test's hang must not outlive it.
		for (const t of [0, 1]) {
			let pids: number[] = [];
			try {
				pids = sleepers(hangTag(t));
			} catch {
				// No query, nothing to kill by it.
			}
			for (const pid of pids) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					// Gone meanwhile.
				}
			}
		}
		await closeCatFiles();
		// Windows releases a killed process's handles (its working
		// directory here) a moment after it exits.
		rmSync(tmp, {
			recursive: true,
			force: true,
			maxRetries: 10,
			retryDelay: 100,
		});
	});

	it("to an open that starts waiting for the lock: its git is killed with its children, the open gets the lock, nothing is lost", async () => {
		const grown = grow(tmp, 4);
		const { clone } = grown;
		const tag = hangTag(0);
		const geometric = maintenanceCommands([2, 53])[0] as string[];
		const run = maintainClone(clone, { steps: [geometric, hang(tag)] });
		// The repack has run; the next step hangs, holding the lock.
		await vi.waitFor(
			() => expect(gitChildren().some((c) => c.includes(`6${tag}`))).toBe(true),
			STEP_START,
		);
		// Its pid, read once: a second query could find none, and
		// getPriority(undefined) is this process's own 0 (CAR-385).
		const sleeper = await vi.waitFor(
			() => {
				const pids = sleepers(tag);
				expect(pids).toHaveLength(1);
				return pids[0] as number;
			},
			{
				// Windows: one process query takes ~1 s there.
				timeout: 15_000,
				interval: 200,
			},
		);
		// lowPriority: what it starts runs at the lowest priority, from its
		// start (CAR-353). Windows maps its idle class to 19.
		expect(getPriority(sleeper)).toBe(19);
		// An open: it would wait 120 s, the hang far longer; it gets the lock now.
		const opened = await withRepoLock(clone, async () => "opened");
		expect(opened).toBe("opened");
		expect(await run).toEqual({ ran: false, reason: "yielded" });
		// The whole tree went (Windows: taskkill /t; a query takes ~1 s there).
		await vi.waitFor(() => expect(sleepers(tag)).toEqual([]), {
			timeout: 15_000,
			interval: 200,
		});
		// Not recorded: the next pass tries again.
		expect(
			git(clone, ["config", "--default", "", "--get", MAINTAINED_AT]),
		).toBe("");
		expect((await countObjects(clone)).loose).toBe(0);
		expect(
			missing(clone, [...grown.dangling, ...grown.looseUnreachable]),
		).toEqual([]);
	});

	it("to crb stopping: the signal kills its git and the run ends at once", async () => {
		const { clone } = grow(tmp, 2);
		const tag = hangTag(1);
		const stop = new AbortController();
		const run = maintainClone(clone, {
			steps: [hang(tag)],
			signal: stop.signal,
		});
		await vi.waitFor(
			() => expect(gitChildren().some((c) => c.includes(`6${tag}`))).toBe(true),
			STEP_START,
		);
		stop.abort();
		expect(await run).toEqual({ ran: false, reason: "yielded" });
		await vi.waitFor(() =>
			expect(gitChildren().filter((c) => c.includes(`6${tag}`))).toEqual([]),
		);
		// The whole tree went (Windows: taskkill /t; a query takes ~1 s there).
		await vi.waitFor(() => expect(sleepers(tag)).toEqual([]), {
			timeout: 15_000,
			interval: 200,
		});
		expect(existsSync(`${clone}.lock`)).toBe(false);
	});

	it("skips a clone without room for the repack's copy, and says why", async () => {
		const { clone } = grow(tmp, 2);
		const before = await countObjects(clone);
		const result = await maintainClone(clone, { freeBytes: async () => 1024 });
		expect(result).toMatchObject({ ran: false, reason: "disk" });
		expect(result.ran === false && result.error).toMatch(
			/MiB free, \d+ MiB needed/,
		);
		expect(await countObjects(clone)).toEqual(before);
		// Recorded: tried again in a day, not logged every hour.
		expect(git(clone, ["config", "--get", MAINTAINED_AT])).not.toBe("");
	});
});

describe("startMaintenance", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("runs a pass after FIRST_PASS_MS and hourly, never two at once; stop aborts the pass under way and waits for it", async () => {
		vi.useFakeTimers();
		const signals: AbortSignal[] = [];
		let end = () => {};
		const pass = vi.fn(
			(options: { signal?: AbortSignal } = {}) =>
				new Promise<Map<string, MaintenanceResult>>((resolve) => {
					if (options.signal) signals.push(options.signal);
					end = () => resolve(new Map());
					options.signal?.addEventListener("abort", () => end());
				}),
		);
		const m = startMaintenance({ pass, root: "/nowhere" });
		await vi.advanceTimersByTimeAsync(FIRST_PASS_MS - 1);
		expect(pass).toHaveBeenCalledTimes(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(pass).toHaveBeenCalledTimes(1);
		// Still under way an hour later: no second pass beside it.
		await vi.advanceTimersByTimeAsync(PASS_EVERY_MS);
		expect(pass).toHaveBeenCalledTimes(1);
		end();
		await vi.advanceTimersByTimeAsync(PASS_EVERY_MS);
		expect(pass).toHaveBeenCalledTimes(2);
		expect(signals[1]?.aborted).toBe(false);
		await m.stop();
		expect(signals[1]?.aborted).toBe(true);
		await vi.advanceTimersByTimeAsync(3 * PASS_EVERY_MS);
		expect(pass).toHaveBeenCalledTimes(2);
	});

	it("is on for crb serve, off under the test harness", () => {
		expect(maintenanceOn(null)).toBe(true);
		expect(maintenanceOn("0123456789abcdef0123456789abcdef")).toBe(false);
	});
});

describe("maintenanceCommands", () => {
	it.each([[[2, 30]], [[2, 32]], [[2, 53]], [[3, 0]]] as [[number, number]][])(
		"never prunes, on git %j",
		(version) => {
			const all = maintenanceCommands(version).flat();
			for (const banned of ["gc", "prune", "-a", "-A", "--prune", "--cruft"]) {
				expect(all).not.toContain(banned);
			}
			expect(all.some((a) => a.startsWith("--expire"))).toBe(false);
		},
	);

	it("rolls packs up geometrically from git 2.32, with maintenance tasks before", () => {
		expect(maintenanceCommands([2, 32])[0]).toContain("--geometric=2");
		expect(maintenanceCommands([2, 31])[0]).toContain(
			"--task=incremental-repack",
		);
	});
});
