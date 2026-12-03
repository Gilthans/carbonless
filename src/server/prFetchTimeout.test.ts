import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
 * ssh), and the timeout's minutes pass on a fake clock.
 */

// Real git and node processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: testGitEnv(),
	}).trim();

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
};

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

	beforeEach(() => {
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
			`"${posix(process.execPath)}" "${STALL}" "${posix(pidFile)}"`,
		);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	});

	afterEach(async () => {
		vi.useRealTimers();
		for (const pid of stalls()) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// Gone, as it should be.
			}
		}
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

	it("ends after PR_FETCH_TIMEOUT_MS: git's tree killed, the lock let go, a timeout error; the next fetch fetches again", async () => {
		let settled = false;
		const failed = fetchPr(clone, meta(1, head)).then(
			() => null,
			(error: Error) => error,
		);
		void failed.then(() => {
			settled = true;
		});
		await connected(1);
		const [stall = 0] = stalls();
		expect(settled).toBe(false);
		expect(gitChildren().some((c) => c.includes(" fetch "))).toBe(true);

		vi.advanceTimersByTime(PR_FETCH_TIMEOUT_MS);
		const error = await failed;
		expect(error).toBeInstanceOf(FetchTimeoutError);
		expect(error?.message).toBe(
			"GitHub didn't send the PR within 5 min; try again",
		);
		// Settled only once git had exited: none runs.
		expect(gitChildren()).toEqual([]);
		// The lock goes as the fetch's hold of it ends: free for the next.
		await vi.waitFor(() => expect(existsSync(`${clone}.lock`)).toBe(false));
		await expect(
			withRepoLock(clone, async () => "free", { timeoutMs: 0 }),
		).resolves.toBe("free");
		// What git started (the remote's command) went with it.
		await vi.waitFor(() => expect(alive(stall)).toBe(false));

		// GitHub answers again: the next open fetches, and gets the PR.
		vi.useRealTimers();
		git(clone, "remote", "set-url", "origin", origin.path);
		const fetched = await fetchPr(clone, meta(1, head));
		expect(fetched.head).toBe(head);
		expect(stalls()).toHaveLength(1);
	});

	it("a prefetch that timed out fails the open: no second fetch as long", async () => {
		const early = await prefetchPr("acme", "widget", 1);
		expect(early?.base).toBe("main");
		const failed = fetchPr(clone, meta(1, head), {
			prefetched: early ?? undefined,
		}).then(
			() => null,
			(error: Error) => error,
		);
		await connected(1);
		vi.advanceTimersByTime(PR_FETCH_TIMEOUT_MS);
		expect(await failed).toBeInstanceOf(FetchTimeoutError);
		expect(gitChildren()).toEqual([]);
		expect(stalls()).toHaveLength(1);
	});
});
