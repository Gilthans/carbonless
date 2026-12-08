import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server, type Socket } from "node:net";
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
	FetchTimeoutError,
	fetchPr,
	forgetFetchHistory,
	PR_FETCH_TIMEOUT_MS,
	prefetchPr,
	withRepoLock,
} from "./clone";
import { resetFetchAuth } from "./fetchAuth";
import type { PrMeta } from "./gh";
import { gitChildren } from "./git";

/*
 * CAR-432: a PR's fetch that GitHub never answers ends after
 * PR_FETCH_TIMEOUT_MS from git's start, killing git's tree and letting the
 * repo lock go, with an error of its own; the next open fetches again. The
 * remote is a real one that never answers (test/stall-remote.mjs as git's
 * ssh), and the timeout's minutes pass on a fake clock. Whether its
 * process is gone is told by its connection to the test, never by its
 * pid: Windows hands a dead process's pid to the next one at once, so a
 * pid that answers may be a stranger's (CAR-507).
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

describe("a PR fetch GitHub never answers", () => {
	let origin: GitFixture;
	let clone: string;
	let dir: string;
	let pidFile: string;
	let head: string;
	let server: Server;
	let port: number;
	/** The stalled remote's processes still running, by their connection. */
	let live: Set<number>;
	/** Those whose connection closed: gone. */
	let gone: Set<number>;
	let sockets: Set<Socket>;
	const saved: Record<string, string | undefined> = {};

	/** The stalled remote's processes so far (one per connection). */
	const stalls = () =>
		existsSync(pidFile)
			? readFileSync(pidFile, "utf8").trim().split("\n").map(Number)
			: [];

	/** Waits (on the fake clock's checks) until `n` connections have started. */
	const connected = (n: number) =>
		// A process start: on a loaded runner, past waitFor's default 1 s.
		// Fake time moves 50 ms per check: 10 s of looking stays far under
		// the timeout.
		vi.waitFor(() => expect(stalls()).toHaveLength(n), { timeout: 10_000 });

	beforeEach(async () => {
		live = new Set();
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
					live.add(pid);
				}
			});
			socket.on("error", () => {});
			socket.on("close", () => {
				live.delete(pid);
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
		// Only one still connected: a pid whose process is gone may be a
		// stranger's by now.
		for (const pid of live) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// Gone meanwhile.
			}
		}
		// A stall that connected unseen ends with its connection.
		for (const socket of sockets) socket.destroy();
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

	it("ends after PR_FETCH_TIMEOUT_MS: git's tree killed, the lock let go, a timeout error; the next fetch fetches again", async () => {
		const fetch = watch(fetchPr(clone, meta(1, head)));
		await connected(1);
		const [stall = 0] = stalls();
		expect(fetch.done).toBe(false);
		expect(gitChildren().some((c) => c.includes(" fetch "))).toBe(true);

		vi.advanceTimersByTime(PR_FETCH_TIMEOUT_MS);
		await settled(fetch);
		expect(fetch.error).toBeInstanceOf(FetchTimeoutError);
		expect(fetch.error?.message).toBe(
			"GitHub didn't send the PR within 5 min; try again",
		);
		// Settled only once git had exited: none runs.
		expect(gitChildren()).toEqual([]);
		// The lock goes as the fetch's hold of it ends: free for the next.
		await vi.waitFor(() => expect(existsSync(`${clone}.lock`)).toBe(false));
		await expect(
			withRepoLock(clone, async () => "free", { timeoutMs: 0 }),
		).resolves.toBe("free");
		// What git started (the remote's command) went with it: its
		// connection closed. Its end on a loaded runner: past waitFor's
		// default 1 s (fake time moves 50 ms per check, after the timeout).
		expect(stall).toBeGreaterThan(0);
		await vi.waitFor(() => expect(gone.has(stall)).toBe(true), {
			timeout: 10_000,
		});

		// GitHub answers again: the next open fetches, and gets the PR.
		vi.useRealTimers();
		git(clone, "remote", "set-url", "origin", origin.path);
		const fetched = await fetchPr(clone, meta(1, head));
		expect(fetched.head).toBe(head);
		expect(stalls()).toHaveLength(1);
	});

	it("counts from git's start: the time it waits for the repo lock isn't in it", async () => {
		let release = () => {};
		const held = withRepoLock(
			clone,
			() =>
				new Promise<void>((r) => {
					release = r;
				}),
		);
		await vi.waitFor(() => expect(existsSync(`${clone}.lock`)).toBe(true));
		const fetch = watch(fetchPr(clone, meta(1, head)));
		// Past the limit while the fetch waits for the lock (whose own
		// deadline is on the real clock): nothing ran, so nothing ends.
		vi.advanceTimersByTime(PR_FETCH_TIMEOUT_MS + 1);
		expect(stalls()).toHaveLength(0);
		release();
		await held;
		await connected(1);
		expect(fetch.done).toBe(false);
		// Short of a full limit from git's start: still running, for as long
		// as 2 s of looking. The margin covers what the checks move the
		// clock (50 ms each: at most 10 s in connected(), 2 s here).
		vi.advanceTimersByTime(PR_FETCH_TIMEOUT_MS - 15_000);
		await expect(
			vi.waitFor(() => expect(fetch.done).toBe(true), { timeout: 2000 }),
		).rejects.toThrow();
		expect(gitChildren().some((c) => c.includes(" fetch "))).toBe(true);
		vi.advanceTimersByTime(15_000);
		await settled(fetch);
		expect(fetch.error).toBeInstanceOf(FetchTimeoutError);
	});

	it("a prefetch that timed out fails the open: no second fetch as long", async () => {
		const early = await prefetchPr("acme", "widget", 1);
		expect(early?.base).toBe("main");
		const fetch = watch(
			fetchPr(clone, meta(1, head), { prefetched: early ?? undefined }),
		);
		await connected(1);
		vi.advanceTimersByTime(PR_FETCH_TIMEOUT_MS);
		await settled(fetch);
		expect(fetch.error).toBeInstanceOf(FetchTimeoutError);
		expect(gitChildren()).toEqual([]);
		expect(stalls()).toHaveLength(1);
	});
});
