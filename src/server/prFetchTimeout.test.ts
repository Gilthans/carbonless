import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createGitFixture,
	GIT_TEST_TIMEOUTS,
	type GitFixture,
	testGitEnv,
} from "../../test/git-fixture";
import { closeCatFiles } from "./catFile";
import {
	clonePath,
	ensureCommit,
	FetchStallError,
	fetchPr,
	forgetFetchHistory,
	PR_FETCH_STALL_MS,
	prefetchPr,
	queuedPrAsks,
	withRepoLock,
} from "./clone";
import { resetFetchAuth } from "./fetchAuth";
import type { PrMeta } from "./gh";
import { EXIT_DRAIN_MS, gitChildren, runGitFull } from "./git";
import { AFTER_TRANSFER_STALL_MS, StderrReader } from "./gitStderr";

/*
 * CAR-432, CAR-447: a PR's fetch that makes no progress for
 * PR_FETCH_STALL_MS is stopped (git's tree killed) and tried once more; a
 * second stall lets the repo lock go with an error of its own, and the
 * next open fetches again. One that keeps making progress is never
 * stopped. The remote is a real one that sends a progress update and then
 * stalls, one more update per word of the test (test/stall-remote.mjs as
 * git's ssh), and the windows pass on a fake clock. Whether its
 * process is gone is told by its connection to the test, never by its
 * pid: Windows hands a dead process's pid to another one soon, so a pid
 * that answers may be a stranger's (CAR-507).
 */

// Real git and node processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: testGitEnv(),
	}).trim();

/** Forward slashes: git's ssh command runs in sh, on Windows too. */
const posix = (path: string) => path.replaceAll("\\", "/");

/**
 * A test with two stalls: each kill is a tree sweep, seconds on a loaded
 * Windows runner (winTree.ts), and so is each remote's start; one such
 * test took 30.7 s there (CAR-447), past GIT_TEST_TIMEOUTS' 30 s.
 */
const TWO_STALLS_MS = 90_000;

const STALL = posix(resolve(__dirname, "../../test/stall-remote.mjs"));

const meta = (number: number, headOid: string): PrMeta => ({
	owner: "acme",
	repo: "widget",
	number,
	url: `https://github.com/acme/widget/pull/${number}`,
	title: `PR ${number}`,
	baseBranch: "main",
	headBranch: `pr-${number}`,
	headRepo: "acme/widget",
	headOid,
	state: "OPEN",
});

describe("a PR fetch GitHub stalls on", () => {
	let origin: GitFixture;
	let clone: string;
	let dir: string;
	let pidFile: string;
	let head: string;
	let server: Server;
	let port: number;
	/** The stalled remote's processes whose connection closed: gone. */
	let gone: Set<number>;
	let sockets: Set<Socket>;
	/** What crb has read of its stall-watched gits' stderr, in order. */
	let heard: string;
	/** What crb wrote to stderr meanwhile (winTree's lines). */
	let logged: string[];
	const saved: Record<string, string | undefined> = {};

	/** The stalled remote's processes so far (one per connection). */
	const stalls = () =>
		existsSync(pidFile)
			? readFileSync(pidFile, "utf8").trim().split("\n").map(Number)
			: [];

	/**
	 * How many of the remotes' progress updates crb has read (each
	 * restarted its git's stall watch in the same turn). By their text,
	 * never by counting what restarted the watch: git's own words do that
	 * too (its warning for a negotiation tip that matches no ref comes
	 * before the remote starts), and one taken for the remote's update
	 * moves the clock before the update is in (CAR-553).
	 */
	const updates = () =>
		heard.match(/Receiving objects: [^\r\n]*KiB\/s\r/g)?.length ?? 0;

	/**
	 * Waits (on the fake clock's checks) until `n` connections have
	 * started and crb has read each one's first progress update.
	 */
	const connected = async (n: number) => {
		// A process start: on a loaded runner, past waitFor's default 1 s.
		// Fake time moves 50 ms per check: 10 s of looking stays far under
		// the window.
		await vi.waitFor(() => expect(stalls()).toHaveLength(n), {
			timeout: 10_000,
		});
		await vi.waitFor(() => expect(updates()).toBeGreaterThanOrEqual(n), {
			timeout: 10_000,
		});
	};

	beforeEach(async () => {
		heard = "";
		const push = StderrReader.prototype.push;
		vi.spyOn(StderrReader.prototype, "push").mockImplementation(function (
			this: StderrReader,
			chunk: string,
		) {
			heard += chunk;
			return push.call(this, chunk);
		});
		logged = [];
		const write = process.stderr.write.bind(process.stderr) as (
			...a: unknown[]
		) => boolean;
		vi.spyOn(process.stderr, "write").mockImplementation(((
			chunk: unknown,
			...rest: unknown[]
		) => {
			logged.push(String(chunk));
			return write(chunk, ...rest);
		}) as typeof process.stderr.write);
		gone = new Set();
		sockets = new Set();
		server = createServer((socket) => {
			sockets.add(socket);
			let pid = 0;
			let line = "";
			socket.on("data", (chunk) => {
				line += chunk.toString();
				if (pid === 0 && line.includes("\n")) {
					pid = Number(line.split("\n")[0]);
				}
			});
			socket.on("error", () => {});
			socket.on("close", () => {
				gone.add(pid);
			});
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		port = (server.address() as { port: number }).port;
		resetFetchAuth();
		forgetFetchHistory();
		// The test's ssh command must be the one git runs.
		for (const key of ["GIT_SSH", "GIT_SSH_COMMAND", "GIT_SSH_VARIANT"]) {
			saved[key] = process.env[key];
			delete process.env[key];
		}
		origin = createGitFixture([{ message: "c0", files: { "a.txt": "a\n" } }]);
		head = git(
			origin.path,
			"commit-tree",
			`${origin.shas[0]}^{tree}`,
			"-p",
			"main",
			"-m",
			"pr 1",
		);
		git(origin.path, "update-ref", "refs/pull/1/head", head);
		clone = clonePath("acme", "widget");
		rmSync(clone, { recursive: true, force: true });
		git(tmpdir(), "clone", "--quiet", "--bare", origin.path, clone);
		dir = mkdtempSync(join(tmpdir(), "crb-stall-"));
		pidFile = join(dir, "pids");
		// origin now answers through a command that never does.
		git(clone, "remote", "set-url", "origin", "ssh://stall.invalid/widget.git");
		git(clone, "config", "ssh.variant", "simple");
		git(
			clone,
			"config",
			"core.sshCommand",
			`"${posix(process.execPath)}" "${STALL}" "${posix(pidFile)}" ${port}`,
		);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	});

	afterEach(async () => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		// Never a kill by pid (a dead stall's pid may be a stranger's by
		// now): a stall still running exits once its connection ends.
		for (const socket of sockets) socket.destroy();
		// Every stall gone before its clone is removed: on Windows a live
		// process in it (its cwd) refuses the delete (EPERM).
		await vi.waitFor(
			() => expect(stalls().filter((pid) => !gone.has(pid))).toEqual([]),
			{ timeout: 10_000 },
		);
		await new Promise<void>((r) => server.close(() => r()));
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await closeCatFiles();
		rmSync(clone, { recursive: true, force: true });
		rmSync(`${clone}.lock`, { force: true });
		rmSync(dir, { recursive: true, force: true });
		origin.cleanup();
	});

	/** `promise`'s outcome as it settles: its error, or null. */
	const watch = (promise: Promise<unknown>) => {
		const state: { done: boolean; error: Error | null } = {
			done: false,
			error: null,
		};
		promise.then(
			() => {
				state.done = true;
			},
			(error: Error) => {
				state.error = error;
				state.done = true;
			},
		);
		return state;
	};

	/**
	 * Waits for `state` to settle on checks that move fake time too (a
	 * bare await would leave a timer stopped). On Windows the kill is the
	 * sweep's PowerShell (winTree.ts), seconds on a loaded runner: 20 s of
	 * looking.
	 */
	const settled = (state: { done: boolean }) =>
		vi.waitFor(() => expect(state.done).toBe(true), { timeout: 20_000 });

	/**
	 * Moves the fake clock a whole stall window: what the window's checks
	 * moved it already (50 ms each) only brings the stall nearer.
	 */
	const stallWindow = () => vi.advanceTimersByTime(PR_FETCH_STALL_MS);

	/** The lock is free, the fetch's gits gone and each stall's tree with them. */
	const cleanedUp = async (pids: number[]) => {
		// Settled only once git had exited: none runs.
		expect(gitChildren()).toEqual([]);
		await vi.waitFor(() => expect(existsSync(`${clone}.lock`)).toBe(false));
		// Free to take, without a wait of its own. Looked at again for 5 s:
		// on Windows a lock file just removed may refuse its next create
		// (EPERM) a moment longer, though it no longer shows (lockCreateBusy),
		// and crb's opens take such refusals for about that long
		// (LOCK_DEFAULTS.maxRefusals in clone.ts): no stricter here. A lock
		// never let go still fails.
		await vi.waitFor(
			async () =>
				expect(
					await withRepoLock(clone, async () => "free", { timeoutMs: 0 }),
				).toBe("free"),
			{ timeout: 5000 },
		);
		// What git started (the remote's command) went with it: its
		// connection closed. Its end on a loaded runner: past waitFor's
		// default 1 s (fake time moves 50 ms per check, after the stall).
		for (const pid of pids) {
			expect(pid).toBeGreaterThan(0);
			await vi.waitFor(() => expect(gone.has(pid)).toBe(true), {
				timeout: 10_000,
			});
		}
		// The kill was a whole tree's: no look cut short, no root alone
		// (winTree.ts: a fake clock must never reach its look's bound).
		expect(logged.filter((l) => /cut short|killed alone/.test(l))).toEqual([]);
	};

	it("a stall is stopped after PR_FETCH_STALL_MS and tried once more, which gets the PR", async () => {
		const fetch = watch(fetchPr(clone, meta(1, head)));
		await connected(1);
		const [stall = 0] = stalls();
		expect(fetch.done).toBe(false);
		// Watched by its progress: `--progress`, never `--quiet`, which
		// would hide git's own updates (the remote here writes its own).
		const running = gitChildren().find((c) => c.includes(" fetch "));
		expect(running).toContain(" fetch --progress ");
		expect(running).not.toContain("--quiet");
		// GitHub answers again by the time the retry starts.
		git(clone, "remote", "set-url", "origin", origin.path);

		stallWindow();
		await settled(fetch);
		expect(fetch.error).toBeNull();
		expect(stalls()).toHaveLength(1);
		await cleanedUp([stall]);
	});

	it(
		"a second stall fails the fetch: git's trees killed, the lock let go, a stall error; the next fetch fetches again",
		async () => {
			const fetch = watch(fetchPr(clone, meta(1, head)));
			await connected(1);
			stallWindow();
			// The retry: a new git, a new connection.
			await connected(2);
			expect(fetch.done).toBe(false);
			stallWindow();
			await settled(fetch);
			expect(fetch.error).toBeInstanceOf(FetchStallError);
			expect(fetch.error?.message).toBe(
				"GitHub stopped sending the PR (nothing for 30 s, twice); try again",
			);
			await cleanedUp(stalls());

			// GitHub answers again: the next open fetches, and gets the PR.
			vi.useRealTimers();
			git(clone, "remote", "set-url", "origin", origin.path);
			const fetched = await fetchPr(clone, meta(1, head));
			expect(fetched.head).toBe(head);
			expect(stalls()).toHaveLength(2);
		},
		TWO_STALLS_MS,
	);

	it("a slow fetch that keeps making progress is never stopped, past the old 5 min total", async () => {
		const fetch = watch(fetchPr(clone, meta(1, head)));
		await connected(1);
		const [stall = 0] = stalls();
		// 13 steps of 25 s (short of the window, with room for the checks'
		// 50 ms each), a progress update after each: 325 s in all.
		for (let step = 0; step < 13; step++) {
			const before = updates();
			vi.advanceTimersByTime(25_000);
			for (const socket of sockets) socket.write("t");
			// The update reached crb (it restarted the watch).
			await vi.waitFor(() => expect(updates()).toBeGreaterThan(before), {
				timeout: 5000,
			});
		}
		expect(fetch.done).toBe(false);
		expect(stalls()).toHaveLength(1);
		expect(gitChildren().some((c) => c.includes(" fetch "))).toBe(true);
		// The remote goes away: a failure of its own, not a stall.
		for (const socket of sockets) socket.destroy();
		await settled(fetch);
		expect(fetch.error).not.toBeNull();
		expect(fetch.error).not.toBeInstanceOf(FetchStallError);
		await cleanedUp([stall]);
	});

	it("the repo lock's waiters wait for a fetch that keeps making progress, past the lock's old 120 s, until it ends (CAR-596)", async () => {
		// Date too: the lock's wait reads it.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const fetch = watch(fetchPr(clone, meta(1, head)));
		await connected(1);
		const [stall = 0] = stalls();
		const waiter = watch(withRepoLock(clone, async () => "got it"));
		// A commit the clone lacks: its fetch waits for the lock too.
		const commit = watch(ensureCommit(clone, "f".repeat(40)));
		// 8 steps of 25 s, a progress update after each: 200 s in all.
		for (let step = 0; step < 8; step++) {
			const before = updates();
			vi.advanceTimersByTime(25_000);
			for (const socket of sockets) socket.write("t");
			await vi.waitFor(() => expect(updates()).toBeGreaterThan(before), {
				timeout: 5000,
			});
		}
		expect(fetch.done).toBe(false);
		expect(waiter.done).toBe(false);
		expect(commit.done).toBe(false);
		// GitHub stops, and answers the retry: the fetch ends, the waiters go on.
		git(clone, "remote", "set-url", "origin", origin.path);
		stallWindow();
		await settled(fetch);
		expect(fetch.error).toBeNull();
		await settled(waiter);
		expect(waiter.error).toBeNull();
		await settled(commit);
		expect(commit.error).toBeNull();
		expect(stalls()).toHaveLength(1);
		await cleanedUp([stall]);
	});

	it(
		"counts from git's start: the time it waits for the repo lock isn't in it",
		async () => {
			let release = () => {};
			let locked = false;
			const held = withRepoLock(
				clone,
				() =>
					new Promise<void>((r) => {
						release = r;
						locked = true;
					}),
			);
			// The holder runs, so `release` is its own. The lock's file is
			// there before that: a release then let nothing go, and `held`
			// never ended, nor did the next tests' fetches behind its fetch
			// (CAR-553).
			await vi.waitFor(() => expect(locked).toBe(true));
			const fetch = watch(fetchPr(clone, meta(1, head)));
			// It has asked for its fetch, which waits for the lock.
			await vi.waitFor(() => expect(queuedPrAsks(clone)).toBe(1));
			// Past the window while the fetch waits for the lock (whose own
			// deadline is on the real clock): nothing ran, so nothing ends.
			vi.advanceTimersByTime(PR_FETCH_STALL_MS + 1);
			expect(stalls()).toHaveLength(0);
			release();
			await held;
			await connected(1);
			expect(fetch.done).toBe(false);
			// Short of a window from the remote's last update: still the first
			// git, for as long as 2 s of looking. The margin covers what the
			// checks move the clock (50 ms each: at most 10 s in connected(),
			// 2 s here).
			vi.advanceTimersByTime(PR_FETCH_STALL_MS - 15_000);
			await expect(
				vi.waitFor(() => expect(stalls()).toHaveLength(2), { timeout: 2000 }),
			).rejects.toThrow();
			expect(fetch.done).toBe(false);
			vi.advanceTimersByTime(PR_FETCH_STALL_MS);
			await connected(2);
			stallWindow();
			await settled(fetch);
			expect(fetch.error).toBeInstanceOf(FetchStallError);
			await cleanedUp(stalls());
		},
		TWO_STALLS_MS,
	);

	it(
		"a prefetch that stalled twice fails the open: no third try",
		async () => {
			// Watched, as it takes the repo lock: a bare await would leave a
			// wait for it on a clock that stands still.
			const prefetch = prefetchPr("acme", "widget", 1);
			await settled(watch(prefetch));
			const early = await prefetch;
			expect(early?.base).toBe("main");
			const fetch = watch(
				fetchPr(clone, meta(1, head), { prefetched: early ?? undefined }),
			);
			await connected(1);
			stallWindow();
			await connected(2);
			stallWindow();
			await settled(fetch);
			expect(fetch.error).toBeInstanceOf(FetchStallError);
			expect(stalls()).toHaveLength(2);
			await cleanedUp(stalls());
		},
		TWO_STALLS_MS,
	);

	it("once the transfer is done, git's silent work after it gets AFTER_TRANSFER_STALL_MS, not the stall window", async () => {
		const fetch = watch(fetchPr(clone, meta(1, head)));
		await connected(1);
		// Everything has arrived: git's own work follows, often silent.
		for (const socket of sockets) socket.write("d");
		await vi.waitFor(() => expect(heard).toMatch(/, done\.\n/), {
			timeout: 5000,
		});
		// Twice the stall window of silence: still the first git.
		vi.advanceTimersByTime(2 * PR_FETCH_STALL_MS);
		await expect(
			vi.waitFor(() => expect(stalls()).toHaveLength(2), { timeout: 2000 }),
		).rejects.toThrow();
		expect(fetch.done).toBe(false);
		expect(gitChildren().some((c) => c.includes(" fetch "))).toBe(true);
		// Past the longer window it is a stall too, and the retry gets the PR.
		git(clone, "remote", "set-url", "origin", origin.path);
		vi.advanceTimersByTime(AFTER_TRANSFER_STALL_MS);
		await settled(fetch);
		expect(fetch.error).toBeNull();
		expect(stalls()).toHaveLength(1);
		await cleanedUp(stalls());
	});

	it("a git that has exited is never a stall, though something it started still holds its stderr", async () => {
		// An alias whose shell leaves a process behind on git's stderr (an
		// ssh ControlPersist master, a credential daemon), then exits 0.
		let outcome: Awaited<ReturnType<typeof runGitFull>> | undefined;
		const result = watch(
			runGitFull(
				clone,
				[
					"-c",
					`alias.hold=!"${posix(process.execPath)}" "${STALL}" "${posix(pidFile)}" ${port} &`,
					"hold",
				],
				{ stallMs: PR_FETCH_STALL_MS, allowFailure: true, waitForExit: true },
			).then((r) => {
				outcome = r;
			}),
		);
		await vi.waitFor(() => expect(stalls()).toHaveLength(1), {
			timeout: 10_000,
		});
		// Settled from its exit, EXIT_DRAIN_MS after it: the checks move the
		// clock 50 ms each, far short of the stall window.
		await vi.waitFor(() => expect(result.done).toBe(true), {
			timeout: 10_000,
		});
		expect(result.error).toBeNull();
		expect(outcome?.code).toBe(0);
		expect(outcome?.stalled).toBeUndefined();
		// The process it left goes with its connection (afterEach).
		expect(EXIT_DRAIN_MS).toBeLessThan(PR_FETCH_STALL_MS);
	});
});
