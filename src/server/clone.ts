import { randomUUID } from "node:crypto";
import {
	type FileHandle,
	link,
	mkdir,
	open,
	readFile,
	rename,
	rm,
	stat,
	utimes,
} from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { PRESET_NAME } from "../shared/preset/marker.js";
import { Activity, beginStep, phase, runIn, waitOn } from "./activity.js";
import { readObject, readRef } from "./catFile.js";
import { GhError } from "./errors.js";
import { fetchAuthEnv, forgetFetchToken } from "./fetchAuth.js";
import type { PrMeta } from "./gh.js";
import { fetchPrMeta, GhStalledError, runGh } from "./gh.js";
import type { GitResult } from "./git.js";
import { GitError, inheritedEnv, runGit, runGitFull } from "./git.js";
import { AFTER_TRANSFER_STALL_MS } from "./gitStderr.js";
import { cacheDir } from "./paths.js";
import { errorLine } from "./scrub.js";
import { type SpanContext, tracer } from "./trace.js";

/**
 * carbonless's own bare clone of a GitHub repository. The reviewer's working
 * copies are never touched; everything happens here.
 */
export function clonePath(owner: string, repo: string): string {
	return clonePathIn(resolve(cacheDir(), "repos"), owner, repo);
}

/**
 * clonePath under the repos directory `reposRoot` (another cache's): a
 * GhError for names that aren't a GitHub owner and repo.
 */
export function clonePathIn(
	reposRoot: string,
	owner: string,
	repo: string,
): string {
	for (const segment of [owner, repo]) {
		// GitHub's own charset for owners and repos: never a separator, a
		// drive (`C:`) or a NUL, and never `.` or `..`.
		if (!GITHUB_NAME.test(segment) || segment === "." || segment === "..") {
			throw new GhError(`Not a GitHub owner/repo: ${owner}/${repo}`);
		}
	}
	const root = resolve(reposRoot);
	const path = resolve(root, owner.toLowerCase(), `${repo.toLowerCase()}.git`);
	// Under the cache's repos directory, whatever the names held.
	if (!path.startsWith(root + sep)) {
		throw new GhError(`Not a GitHub owner/repo: ${owner}/${repo}`);
	}
	return path;
}

/** A GitHub owner or repository name. */
const GITHUB_NAME = /^[A-Za-z0-9._-]+$/;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface LockOptions {
	/**
	 * How long to wait for another holder before giving up. A holder in
	 * this process while its stall-watched git or gh runs (followed)
	 * doesn't count against it: the wait goes on while that process does,
	 * and gets this long again from its end (CAR-596).
	 */
	timeoutMs?: number;
	/**
	 * Fails with a seen holder's clone failure (cloneFailed) rather than
	 * cloning again under the lock (CAR-596): a second open of a repo
	 * whose first clone GitHub stalled on twice, or gh couldn't make.
	 */
	adoptCloneFailure?: boolean;
	/** A lock whose mtime is older than this belongs to a hung or dead holder. */
	staleMs?: number;
	/** How often the holder refreshes the lock's mtime. */
	heartbeatMs?: number;
	/**
	 * Called once when someone in this process starts waiting for the lock
	 * while `fn` holds it: a holder that can give way (clone maintenance)
	 * stops, so the waiter gets the lock at once.
	 */
	onWaiter?: () => void;
	/**
	 * How many refusals in a row (lockCreateBusy's Windows EPERM/EACCES)
	 * the wait takes before it fails with the refusal: a delete-pending lock
	 * clears in milliseconds, a real permission denial never does.
	 */
	maxRefusals?: number;
}

const LOCK_DEFAULTS = {
	timeoutMs: 120_000,
	staleMs: 10 * 60_000,
	heartbeatMs: 30_000,
	// About 5 s: each look waits 100 ms or more.
	maxRefusals: 50,
};

const readLock = (lock: string) =>
	readFile(lock, "utf8").then(
		(text) => text,
		() => undefined,
	);

/** Lock content is `<host> <pid> <token>`; older or foreign content has no pid. */
function deadHolder(content: string): boolean {
	const [host, pid] = content.trim().split(" ");
	if (host !== hostname() || !pid || !/^\d+$/.test(pid)) return false;
	try {
		process.kill(Number(pid), 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

/** The pid of a lock's holder when it is a process alive on this host, else null. */
function liveHolder(content: string): number | null {
	const [host, pid] = content.trim().split(" ");
	if (host !== hostname() || !pid || !/^\d+$/.test(pid)) return null;
	try {
		process.kill(Number(pid), 0);
		return Number(pid);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM"
			? Number(pid)
			: null;
	}
}

/**
 * Removes `lock` only if it still holds `content`. The lock is first renamed
 * aside, so two waiters that both judged the same lock stale can't remove a
 * fresh lock the other one has just taken; a wrongly moved lock is put back.
 */
async function removeIfUnchanged(lock: string, content: string) {
	const aside = `${lock}.${randomUUID()}`;
	try {
		await rename(lock, aside);
	} catch {
		return;
	}
	if ((await readLock(aside)) !== content) {
		await link(aside, lock).catch(() => {});
	}
	await rm(aside, { force: true });
}

/** This process's holder of each repo lock: what a waiter shows. */
const lockHolders = new Map<string, Activity>();

/** This process's hold of a repo lock, as its waiters see it (CAR-596). */
interface RepoHold {
	/** The lock's content while it is this hold's. */
	content: string;
	/** Its stall-watched gits and gh clones running now (followed). */
	watched: number;
	/** Its clone's failure, for the waiters that adopt it (cloneFailed). */
	cloneFailure: Error | null;
}

/** This process's holds, by repo. */
const repoHolds = new Map<string, RepoHold>();

/**
 * Runs `run`, one stall-watched git or gh (CAR-447: a first clone, an
 * init-only repo's fill, a PR fetch) under `path`'s lock this process
 * holds, as followed work: the lock's waiters wait while it runs,
 * however long, since its watch kills it once it goes silent. Only the
 * watched process: a local step around it (a config read, a cat-file,
 * an rm) that hangs still ends a waiter's wait at its timeoutMs.
 */
export async function followed<T>(
	path: string,
	run: () => Promise<T>,
): Promise<T> {
	const hold = repoHolds.get(path);
	if (!hold) return run();
	hold.watched++;
	try {
		return await run();
	} finally {
		hold.watched--;
	}
}

/** Notes that the clone under `path`'s lock failed (adoptCloneFailure). */
function cloneFailed(path: string, error: Error): void {
	const hold = repoHolds.get(path);
	if (hold) hold.cloneFailure ??= error;
}

/** The holders that give way to a waiter (LockOptions.onWaiter), by repo. */
const yielders = new Map<string, () => void>();

/** When this process last took or released each repo's lock. */
const lockUsed = new Map<string, number>();

/**
 * When this process last held `path`'s lock (taken or released, epoch ms),
 * or undefined: how maintenance tells a clone in use from an idle one.
 */
export const repoLockLastUsed = (path: string): number | undefined =>
	lockUsed.get(path);

/**
 * Runs `fn` while holding `<path>.lock`, so concurrent crb processes never
 * clone or fetch into the same repository at once. The holder refreshes the
 * lock's mtime while `fn` runs; a lock is stale when that stopped long ago or
 * when its process on this host is gone (Ctrl-C, crash).
 */
export async function withRepoLock<T>(
	path: string,
	fn: () => Promise<T>,
	options: LockOptions = {},
): Promise<T> {
	const { timeoutMs, staleMs, heartbeatMs, maxRefusals } = {
		...LOCK_DEFAULTS,
		...options,
	};
	const adopt = options.adoptCloneFailure ?? false;
	const lock = `${path}.lock`;
	const mine = `${hostname()} ${process.pid} ${randomUUID()}\n`;
	await mkdir(dirname(lock), { recursive: true });
	let deadline = Date.now() + timeoutMs;
	// This process's holds it waited behind: one whose clone failed, an
	// adopting waiter fails so too.
	const seen = new Set<RepoHold>();
	// Waiting for another holder: what it does now, when it is this
	// process's (activity.ts); another crb's reads as the lock's wait.
	let endWait: (() => void) | null = null;
	// Windows refusals in a row; a holder's lock (EEXIST) ends the run.
	let refusals = 0;
	try {
		for (;;) {
			if (adopt) {
				for (const hold of seen) if (hold.cloneFailure) throw hold.cloneFailure;
			}
			const created = await tryCreate(lock, mine);
			if (created === true) break;
			refusals = created === false ? 0 : refusals + 1;
			// Still refused well past a delete-pending moment: a real
			// permission problem, said as such rather than waited on.
			if (created !== false && refusals >= maxRefusals) throw created;
			// A holder that gives way (maintenance) stops for us; asked on
			// every look, in case it took the lock just as we came.
			const yielder = yielders.get(path);
			yielders.delete(path);
			yielder?.();
			endWait ??= beginStep("wait", "crb: repo lock", undefined, () =>
				lockHolders.get(path),
			);
			const [content, mtime] = await Promise.all([
				readLock(lock),
				stat(lock).then(
					(s) => s.mtimeMs,
					() => Date.now(),
				),
			]);
			if (
				content !== undefined &&
				(Date.now() - mtime > staleMs || deadHolder(content))
			) {
				await removeIfUnchanged(lock, content);
				continue;
			}
			// This process's hold, while the lock is still its own (not
			// removed as stale, nor taken by another crb since): while its
			// stall-watched git or gh runs, which that watch kills once it
			// goes silent, the wait follows it rather than a clock. Any
			// other holder, or a lock that's no longer the hold's, is timed.
			const hold = repoHolds.get(path);
			if (hold && content === hold.content) {
				seen.add(hold);
				if (hold.watched > 0) deadline = Date.now() + timeoutMs;
			}
			if (Date.now() >= deadline) {
				// Refused at the deadline: said as such, not as a lock to
				// delete (maintenance, which never waits, reads it as busy).
				if (created !== false) throw created;
				// A live crb on this host holds it (a slow PR fetch or first
				// clone runs as long as it makes progress): busy, never a lock
				// to delete.
				const pid = content === undefined ? null : liveHolder(content);
				throw new GitError(
					pid !== null
						? `Timed out waiting for ${lock}: crb (pid ${pid}) is still using the repo; try again`
						: `Timed out waiting for ${lock}. If no other crb is running, delete it.`,
				);
			}
			await sleep(100);
		}
	} finally {
		endWait?.();
	}
	// What runs under the lock, in an Activity of its own: a waiter shows
	// it, never a call its holder makes beside it; the holder's request
	// waits on it, so it shows it too.
	const holder = new Activity();
	lockHolders.set(path, holder);
	const hold: RepoHold = { content: mine, watched: 0, cloneFailure: null };
	repoHolds.set(path, hold);
	lockUsed.set(path, Date.now());
	const { onWaiter } = options;
	if (onWaiter) yielders.set(path, onWaiter);
	const heartbeat = setInterval(() => {
		const now = new Date();
		readLock(lock).then((c) => {
			if (c === mine) utimes(lock, now, now).catch(() => {});
		});
	}, heartbeatMs);
	heartbeat.unref();
	try {
		return await waitOn(runIn(holder, fn), () => holder);
	} finally {
		if (lockHolders.get(path) === holder) lockHolders.delete(path);
		if (repoHolds.get(path) === hold) repoHolds.delete(path);
		if (onWaiter && yielders.get(path) === onWaiter) yielders.delete(path);
		lockUsed.set(path, Date.now());
		clearInterval(heartbeat);
		if ((await readLock(lock)) === mine) await rm(lock, { force: true });
	}
}

/**
 * Whether a refused create of the lock (its error code) means the lock is
 * someone else's for now, to wait for. EEXIST anywhere. On Windows also
 * EPERM and EACCES: a lock just removed while another handle (a reader's
 * look, a virus scan) still had it open stays "delete pending" a moment,
 * and creating it again is refused so (CAR-352). Elsewhere those mean a
 * cache dir crb can't write, which waiting won't fix: they fail at once,
 * as does every other error (ENOENT, ENOSPC, EROFS…).
 */
export function lockCreateBusy(
	code: string | undefined,
	platform: NodeJS.Platform = process.platform,
): boolean {
	if (code === "EEXIST") return true;
	return platform === "win32" && (code === "EPERM" || code === "EACCES");
}

/**
 * Creates `lock` with `content`: true once it's ours; false if someone
 * else holds it; a Windows refusal (lockCreateBusy) to wait on like a
 * holder, thrown if it outlasts the wait.
 */
async function tryCreate(
	lock: string,
	content: string,
): Promise<true | false | NodeJS.ErrnoException> {
	let handle: FileHandle;
	try {
		handle = await open(lock, "wx");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "EEXIST") return false;
		if (lockCreateBusy(code)) return error as NodeJS.ErrnoException;
		throw error;
	}
	try {
		await handle.writeFile(content);
	} catch (error) {
		await rm(lock, { force: true });
		throw error;
	} finally {
		await handle.close();
	}
	return true;
}

const exists = (path: string) =>
	stat(path).then(
		() => true,
		() => false,
	);

/** Config key marking a repo ensureRepoInit made and no clone has filled yet. */
const INIT_ONLY = "crb.initOnly";

/** Repos (`owner/repo`, lowercased) whose first clone runs now. */
const cloning = new Set<string>();
const repoKey = (owner: string, repo: string) =>
	`${owner}/${repo}`.toLowerCase();

/**
 * Whether crb is cloning `owner/repo` for the first time right now (an open
 * waiting on it shows so: CAR-291). True from ensureClone's `onClone` until
 * the clone is in place; never while an existing clone only fetches.
 */
export const isCloning = (owner: string, repo: string): boolean =>
	cloning.has(repoKey(owner, repo));

/** Runs a first clone of `owner/repo`, marked as cloning meanwhile. */
async function asCloning(
	owner: string,
	repo: string,
	run: () => Promise<void>,
): Promise<void> {
	const key = repoKey(owner, repo);
	cloning.add(key);
	try {
		await phase("crb: clone", { repo: `${owner}/${repo}` }, run);
	} finally {
		cloning.delete(key);
	}
}

/**
 * The bare clone of `owner/repo`, cloning it through `gh` the first time
 * (calling `onClone` just before; isCloning says so until it is done). A
 * repo ensureRepoInit made is filled the same way, its own refs (crb's)
 * kept.
 */
export async function ensureClone(
	owner: string,
	repo: string,
	onClone: () => void = () => {},
): Promise<string> {
	const path = clonePath(owner, repo);
	// Checked already: no lock, so an open never waits behind another's
	// fetch here (CAR-416).
	if (checkedClones.has(path) && (await exists(path))) return path;
	await withRepoLock(
		path,
		async () => {
			if (await exists(path)) {
				// Clones made before auto gc was turned off.
				await disableAutoGc(path);
				if (await isInitOnly(path)) {
					await asCloning(owner, repo, async () => {
						onClone();
						await fillInitOnly(owner, repo, path);
					});
				}
				checkedClones.add(path);
				return;
			}
			// Clone next to the target and rename on success, so a crash mid-clone
			// never leaves something at `path` that looks like a complete clone.
			await asCloning(owner, repo, async () => {
				onClone();
				await cloneAside(owner, repo, path, async (partial) => {
					await disableAutoGc(partial);
					await rename(partial, path);
					baseLedgers.delete(path);
				});
			});
			checkedClones.add(path);
		},
		// Another open's clone of it failed (GitHub stalled on it twice, a
		// repo gh can't see): this one fails so too, not cloning again.
		{ adoptCloneFailure: true },
	);
	return path;
}

/**
 * Clones ensureClone has checked in this process (filled, gc.auto off):
 * later calls need neither the lock nor a git. ensureRepoInit drops a
 * path it makes anew (a clone removed meanwhile). Another crb process on
 * the same cache that removes a clone and makes it anew init-only isn't
 * seen until this one restarts: one `crb serve` per cache dir, so only by
 * hand.
 */
const checkedClones = new Set<string>();

/** Forgets which clones were checked, as a new process would (tests). */
export function forgetCheckedClones(): void {
	checkedClones.clear();
}

/**
 * The clone of `owner/repo` if there is a filled one, checked as
 * ensureClone does, else null: never clones or fills (prefetchPr).
 */
async function existingClone(
	owner: string,
	repo: string,
): Promise<string | null> {
	const path = clonePath(owner, repo);
	if (!(await exists(path))) return null;
	if (checkedClones.has(path)) return path;
	return withRepoLock(path, async () => {
		if (!(await exists(path)) || (await isInitOnly(path))) return null;
		await disableAutoGc(path);
		checkedClones.add(path);
		return path;
	});
}

/**
 * The repo's bare repository, made empty (no fetch, no call to GitHub) when
 * there is none yet: enough to write crb refs, which use only the empty
 * tree (a Home annotation of a PR never opened). The next ensureClone
 * fetches the project into it.
 */
export async function ensureRepoInit(
	owner: string,
	repo: string,
): Promise<string> {
	const path = clonePath(owner, repo);
	// An existing repo needs nothing: never wait behind a clone or fetch
	// holding the lock (crb refs are compare-and-swap anyway).
	if (await exists(path)) return path;
	await withRepoLock(path, async () => {
		if (await exists(path)) return;
		checkedClones.delete(path);
		const partial = `${path}.init`;
		await rm(partial, { recursive: true, force: true });
		try {
			await runGit(dirname(path), ["init", "--quiet", "--bare", partial]);
			await disableAutoGc(partial);
			await runGit(partial, ["config", INIT_ONLY, "true"]);
			await rename(partial, path);
		} finally {
			await rm(partial, { recursive: true, force: true });
		}
	});
	return path;
}

const isInitOnly = async (path: string) =>
	(
		await runGit(path, ["config", "--get", INIT_ONLY], { allowFailure: true })
	).trim() === "true";

/**
 * Clones into `<path>.partial` through `gh` and hands it to `use`; the
 * partial clone is removed afterwards whatever happens. Only the lock
 * holder touches `.partial`, so a leftover is safe to wipe. A clone that
 * makes no progress for PR_FETCH_STALL_MS is stopped (gh and its git)
 * and started afresh once; a second stall fails with a FetchStallError
 * (CAR-447). A big clone that keeps going has no limit.
 */
async function cloneAside(
	owner: string,
	repo: string,
	path: string,
	use: (partial: string) => Promise<void>,
): Promise<void> {
	const partial = `${path}.partial`;
	const clone = async (): Promise<void> => {
		await rm(partial, { recursive: true, force: true });
		const noUpstream = ghHasNoUpstream ? ["--no-upstream"] : [];
		try {
			// The lock's waiters (a second open of the repo) follow it.
			await followed(path, () =>
				runGh(
					[
						"repo",
						"clone",
						`${owner}/${repo}`,
						partial,
						...noUpstream,
						// `--progress`, not `--quiet`: its updates are the stall watch's.
						"--",
						"--bare",
						"--progress",
					],
					{
						cwd: dirname(path),
						// gh runs git; GIT_DIR and friends must not redirect the clone.
						env: inheritedEnv(),
						// A first clone of a big repo can take long: no total limit.
						timeoutMs: 0,
						stallMs: PR_FETCH_STALL_MS,
						what: `${owner}/${repo}`,
					},
				),
			);
		} catch (error) {
			// A gh before 2.88 has no --no-upstream: as before, without it.
			if (!noUpstream.length || !NO_UPSTREAM_UNKNOWN.test(String(error))) {
				throw error;
			}
			ghHasNoUpstream = false;
			return clone();
		}
	};
	try {
		await clone()
			.catch((error) => {
				if (!(error instanceof GhStalledError)) throw error;
				return clone().catch((again) => {
					throw again instanceof GhStalledError
						? new FetchStallError("the repo")
						: again;
				});
			})
			.catch((error: Error) => {
				// A second open waiting for it fails so too (CAR-596).
				cloneFailed(path, error);
				throw error;
			});
		await use(partial);
	} finally {
		await rm(partial, { recursive: true, force: true });
	}
}

/**
 * Whether `gh repo clone` takes `--no-upstream` (gh 2.88+), until one
 * says it doesn't. A fork's clone otherwise adds its parent as `upstream`
 * and fetches it with no progress (gh runs that fetch quietly), which a
 * big parent could make look like a stall; crb never reads that remote.
 */
let ghHasNoUpstream = true;

/** gh's answer to a flag it doesn't know. */
const NO_UPSTREAM_UNKNOWN = /unknown flag: --no-upstream/;

/**
 * Fills an init-only repo from a fresh clone beside it: its branches, tags,
 * HEAD and remote, fetched locally, so crb refs written meanwhile stay
 * where they are. The mark goes last: a crash before it just fills again.
 */
async function fillInitOnly(owner: string, repo: string, path: string) {
	await cloneAside(owner, repo, path, async (partial) => {
		// Local, so never GitHub's stall: watched with the window git's own
		// work gets (AFTER_TRANSFER_STALL_MS), which a second open waiting
		// for the repo follows (CAR-596), as it does the clone before it.
		await followed(path, () =>
			runGitFull(
				path,
				[
					"fetch",
					"--progress",
					"--no-tags",
					partial,
					"+refs/heads/*:refs/heads/*",
					"+refs/tags/*:refs/tags/*",
				],
				{ stallMs: AFTER_TRANSFER_STALL_MS, waitForExit: true },
			),
		);
		const head = (
			await runGit(partial, ["symbolic-ref", "HEAD"], { allowFailure: true })
		).trim();
		if (head) await runGit(path, ["symbolic-ref", "HEAD", head]);
		const url = (
			await runGit(partial, ["config", "--get", "remote.origin.url"], {
				allowFailure: true,
			})
		).trim();
		if (url) await runGit(path, ["config", "remote.origin.url", url]);
		await runGit(path, ["config", "--unset", INIT_ONLY]);
	});
}

/**
 * PR heads are used by OID without a local ref (docs/review-data-storage.md),
 * so the `gc --auto` that a fetch can trigger must never prune them.
 */
async function disableAutoGc(path: string) {
	const current = await runGit(path, ["config", "--get", "gc.auto"], {
		allowFailure: true,
	});
	if (current.trim() !== "0") await runGit(path, ["config", "gc.auto", "0"]);
}

/** Makes `git fetch` authenticate with the reviewer's `gh` login. */
const GH_CREDENTIALS = [
	"-c",
	"credential.helper=",
	"-c",
	"credential.helper=!gh auth git-credential",
];

/**
 * What every fetch from origin runs with (CAR-416): gh's login, as a
 * header when fetchAuth has its token (the helper otherwise), and no
 * `maintenance run --auto` after it (a process for nothing: crb's clones
 * keep gc.auto=0 and have their own maintenance); noFetchHead's flag.
 */
const FETCH_ORIGIN = [
	...GH_CREDENTIALS,
	"-c",
	"maintenance.auto=false",
	"fetch",
	"--quiet",
	"--no-tags",
];

/**
 * `--no-write-fetch-head` where git has it (2.29+; crb names no minimum
 * git, so an older one fetches as before): nothing of crb reads
 * FETCH_HEAD, and two fetches of a clone may run at once (CAR-546), so no
 * shared file both write. The version is read once per process.
 */
let fetchHeadFlag: Promise<string[]> | null = null;
const noFetchHead = (path: string): Promise<string[]> => {
	fetchHeadFlag ??= runGit(path, ["version"]).then(
		(text) => {
			const m = /(\d+)\.(\d+)/.exec(text);
			const [major, minor] = m ? [Number(m[1]), Number(m[2])] : [0, 0];
			return major > 2 || (major === 2 && minor >= 29)
				? ["--no-write-fetch-head"]
				: [];
		},
		() => {
			// Asked again next time (a git that failed to start under load).
			fetchHeadFlag = null;
			return [];
		},
	);
	return fetchHeadFlag;
};

/**
 * The negotiation haves of every fetch: the project's branches, never
 * crb's `refs/crb/*` as a whole (GitHub has none of its own commits, and
 * they grow with the reviews: principle 3). Each fetch adds the PR's own
 * history (fetchOrigin's `tips`): without it GitHub would send a PR's
 * every commit again after a small push to a branch that isn't in
 * refs/heads (a fork's, one made after the clone).
 */
const BRANCH_TIPS = ["refs/heads/*", "refs/remotes/*"];

/** At most this many of a clone's known PR heads go as tips of a commit fetch. */
const COMMIT_FETCH_TIPS = 16;

/**
 * `git fetch origin <refspecs…>` in the clone at `path` (FETCH_ORIGIN),
 * negotiating with BRANCH_TIPS and `tips` (OIDs and globs: a PR's earlier
 * heads), its exit code with its output. A failure while gh's token was
 * handed over as a header (revoked, another account) drops the token and
 * runs once more through the credential helper (only then: a missing ref
 * fails the same either way).
 */
async function fetchOrigin(
	path: string,
	refspecs: string[],
	opts: {
		signal?: AbortSignal;
		timeoutMs?: number;
		/**
		 * Stops git after this long without progress (CAR-447): it then
		 * runs with `--progress` in place of `--quiet`, whose updates
		 * restart the watch (runGitFull's `stallMs`).
		 */
		stallMs?: number;
		waitForExit?: boolean;
		tips?: string[];
	} = {},
): Promise<GitResult> {
	const { tips = [], ...runOpts } = opts;
	// `--quiet` would silence the local side's "Receiving objects" too: a
	// long transfer would look like a stall.
	const fetchArgs =
		opts.stallMs === undefined
			? FETCH_ORIGIN
			: FETCH_ORIGIN.map((a) => (a === "--quiet" ? "--progress" : a));
	// An OID tip the clone lacks is fatal to git: only commits it has (read
	// through the clone's shared cat-file, no process of its own).
	const usable = await Promise.all(
		[...new Set(tips)].map(async (t) =>
			!OID.test(t) ||
			(await readObject(path, t).catch(() => null))?.type === "commit"
				? t
				: null,
		),
	);
	const negotiation = [
		...BRANCH_TIPS,
		...usable.filter((t): t is string => t !== null),
	].map((t) => `--negotiation-tip=${t}`);
	const quiet = await noFetchHead(path);
	const run = async (env: Record<string, string>) => {
		const fetch = () =>
			runGitFull(
				path,
				[...fetchArgs, ...quiet, ...negotiation, "origin", ...refspecs],
				{
					env: { GIT_TERMINAL_PROMPT: "0", ...env },
					allowFailure: true,
					...runOpts,
				},
			);
		// Stall-watched: the repo lock's waiters follow it (CAR-596).
		const result = await (opts.stallMs === undefined
			? fetch()
			: followed(path, fetch));
		// A tip that matches nothing yet (no refs/remotes in a fresh clone,
		// a review without patch sets) is only a warning: never the error.
		return { ...result, stderr: result.stderr.replace(TIP_WARNING, "") };
	};
	const auth = await fetchAuthEnv(path);
	const noted = baseLedger(path).begin(refspecs);
	let result: GitResult | null = null;
	try {
		result = await run(auth);
		if (loginRefused(result, auth, opts.signal)) {
			forgetFetchToken(path);
			result = await run({});
		}
		return result;
	} finally {
		noted(result?.code === 0);
	}
}

/** Whether a fetch failed because GitHub refused the login sent as a header. */
const loginRefused = (
	result: GitResult,
	auth: Record<string, string>,
	signal?: AbortSignal,
): boolean =>
	!(
		result.code === 0 ||
		result.timedOut ||
		result.stalled ||
		!auth.GIT_CONFIG_COUNT ||
		signal?.aborted ||
		!AUTH_FAILED.test(result.stderr)
	);

/**
 * git's words for a login GitHub refused (the header's token), or a
 * private repo it hid from that token's account (another gh login since:
 * GitHub answers "not found" rather than 401).
 */
const AUTH_FAILED =
	/Authentication failed for|Invalid username or token|could not read (Username|Password)|terminal prompts disabled|The requested URL returned error: 40[13]\b|repository '[^'\n]*' not found/i;

/** The base branch a refspec of prRefspecs updates in the clone. */
const BASE_REFSPEC = /^\+refs\/heads\/(.+):refs\/remotes\/origin\/(.+)$/;

/**
 * What is known of how current one clone's base refs
 * (refs/remotes/origin/<base>) are, from the fetches this process ran
 * (CAR-646). `merge-base(origin/<base>, head)` is the PR's own fork point
 * only when the ref was fetched after the head was made: a head that took
 * the base in (merged, or rebased onto it) since would else be diffed
 * against an older commit, the base's changes shown as the PR's and a base
 * change the PR undoes left out. baseCovers asks it. It keeps each head's
 * merge base too, so a base that takes the PR in later changes nothing.
 */
class BaseLedger {
	/** Counts the fetches begun: "a git that began after this moment". */
	clock = 0;
	/** When the fetch that last updated each base began (its clock). */
	readonly #brought = new Map<string, number>();
	/**
	 * Bases whose last fetch no other PR fetch has run beside or after:
	 * every commit in the clone was there before it, or came with it, but
	 * what the commits listed here reach (asked by OID beside or since).
	 */
	readonly #fresh = new Map<string, Set<string>>();
	readonly #running = new Set<FetchRun>();
	/** The heads compared so far, newest last (at most COVERED_HEADS). */
	readonly #settled = new Map<string, SettledHead>();

	/** A fetch's git starts; call the answer once it has ended. */
	begin(refspecs: string[]): (ok: boolean) => void {
		const bases = new Set(
			refspecs.flatMap((r) => {
				const m = BASE_REFSPEC.exec(r);
				return m?.[1] !== undefined && m[1] === m[2] ? [m[1]] : [];
			}),
		);
		const at = ++this.clock;
		const oids = refspecs.every((r) => OID.test(r)) ? refspecs : null;
		const run: FetchRun = { bases, oids, sure: new Set(bases), later: [] };
		// It may bring commits newer than any base fetched before it: those
		// the commits asked for reach, or any.
		if (oids) {
			for (const [base, later] of this.#fresh) {
				for (const oid of oids) later.add(oid);
				if (later.size > LATER_COMMITS) this.#fresh.delete(base);
			}
		} else this.#fresh.clear();
		for (const other of this.#running) {
			beside(run, other);
			beside(other, run);
		}
		this.#running.add(run);
		return (ok) => {
			this.#running.delete(run);
			if (!ok) return;
			for (const b of bases) this.#brought.set(b, at);
			for (const b of run.sure) this.#fresh.set(b, new Set(run.later));
		};
	}

	/** Whether `base`'s ref was updated by a git that began after `asked`. */
	since(base: string, asked: number): boolean {
		return (this.#brought.get(base) ?? 0) > asked;
	}

	/** The commits fetched by OID since `base`'s last fetch; null: anything may have come since. */
	fresh(base: string): string[] | null {
		const later = this.#fresh.get(base);
		return later ? [...later] : null;
	}

	settled(meta: PrMeta, head: string): SettledHead | undefined {
		return this.#settled.get(settledKey(meta, head));
	}

	settle(meta: PrMeta, head: string, found: SettledHead): void {
		const key = settledKey(meta, head);
		this.#settled.delete(key);
		this.#settled.set(key, found);
		if (this.#settled.size > COVERED_HEADS) {
			const oldest = this.#settled.keys().next().value;
			if (oldest !== undefined) this.#settled.delete(oldest);
		}
	}
}

/** A fetch under way, as BaseLedger follows it. */
interface FetchRun {
	bases: Set<string>;
	/** The commits it asks for by OID, when that is all it does. */
	oids: string[] | null;
	/** Its bases that no other PR fetch ran beside without bringing them. */
	sure: Set<string>;
	/** Commits asked for by OID beside it. */
	later: string[];
}

/** Notes on `run` that `other` runs beside it. */
function beside(run: FetchRun, other: FetchRun): void {
	if (other.oids) run.later.push(...other.oids);
	else for (const b of run.sure) if (!other.bases.has(b)) run.sure.delete(b);
}

/** A head's comparison, once known. */
interface SettledHead {
	mergeBase: string;
	/** The base oid GitHub gave with this head; null when it was another's. */
	baseOid: string | null;
	/** Taken from the base branch's ref, which then covers the head (baseCovers). */
	ref: boolean;
	/**
	 * It stands on GitHub saying the PR is open alone: GitHub marks a PR
	 * merged a moment after the branch has it. Read anew once it isn't open.
	 */
	whileOpen: boolean;
}

/** From GitHub's frozen base. */
const FROZEN = { ref: false, whileOpen: false };

const settledKey = (meta: PrMeta, head: string) =>
	`${head} ${meta.number} ${meta.baseBranch}`;

/** More commits fetched by OID than this since a base's fetch: not followed. */
const LATER_COMMITS = 200;

const COVERED_HEADS = 1024;

/** Each clone's ledger, by its path. */
const baseLedgers = new Map<string, BaseLedger>();

function baseLedger(path: string): BaseLedger {
	let ledger = baseLedgers.get(path);
	if (!ledger) {
		ledger = new BaseLedger();
		baseLedgers.set(path, ledger);
	}
	return ledger;
}

/** git's warning for a negotiation tip that matches no ref. */
const TIP_WARNING =
	/^warning: ignoring --negotiation-tip=\S* because it does not match any refs\r?\n?/gm;

/**
 * The heads fetched for each PR of a clone (clone path → PR number →
 * head), newest last: the next fetch of that PR, or of commits a
 * force-push dropped, negotiates with them. At most KNOWN_HEADS per clone.
 */
const knownHeads = new Map<string, Map<number, string>>();
const KNOWN_HEADS = 256;

function noteHead(path: string, number: number, head: string): void {
	let heads = knownHeads.get(path);
	if (!heads) {
		heads = new Map();
		knownHeads.set(path, heads);
	}
	heads.delete(number);
	heads.set(number, head);
	if (heads.size > KNOWN_HEADS) {
		const oldest = heads.keys().next().value;
		if (oldest !== undefined) heads.delete(oldest);
	}
}

/**
 * The negotiation tips for PR `number`'s fetch: the head fetched for it
 * last, and its review's patch set heads (every reviewer's: a glob over
 * that one review's few pin refs, never over all reviews).
 */
function prTips(
	path: string,
	number: number,
	review?: string | null,
): string[] {
	const tips: string[] = [];
	const last = knownHeads.get(path)?.get(number);
	if (last) tips.push(last);
	if (review && REVIEW_ID.test(review)) tips.push(patchsetTips(review));
	return tips;
}

/** A review id as crb makes them (a lowercase ULID). */
const REVIEW_ID = /^[0-9a-z]{1,64}$/;

/** The glob over one review's patch set pins (heads and merge bases). */
const patchsetTips = (review: string) =>
	`refs/crb/reviews/${review}/reviewers/*/patchsets/*`;

/**
 * The reviews whose PRs were fetched lately in each clone (clone path →
 * review ids, newest last, at most COMMIT_FETCH_TIPS): a commit fetch (a
 * force-push's dropped commits, threads' code) negotiates with their patch
 * sets, so after a restart it fetches what the old patch sets lack, not
 * their history again.
 */
const knownReviews = new Map<string, string[]>();

/** Notes that the clone at `path` serves `review` (fetchPr does). */
export function noteReview(path: string, review: string): void {
	if (!REVIEW_ID.test(review)) return;
	const ids = (knownReviews.get(path) ?? []).filter((r) => r !== review);
	ids.push(review);
	knownReviews.set(path, ids.slice(-COMMIT_FETCH_TIPS));
}

/** Forgets the heads, reviews and bases fetched, as a new process would (tests). */
export function forgetFetchHistory(): void {
	knownHeads.clear();
	knownReviews.clear();
	lastBase.clear();
	baseLedgers.clear();
}

const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** What fetchPr can be handed: the PR's refs fetched already, against `base`. */
export interface Prefetch {
	/** The base branch it fetched. */
	base: string;
	/** Resolves once fetched; rejects if the fetch failed. */
	done: Promise<void>;
}

/**
 * Fetches the PR's refs against a guessed base branch before GitHub has
 * said what the PR's is (CAR-416): opening a review runs it beside `gh pr
 * view`, and fetchPr skips its own fetch when the guess was right. Null
 * when there is no clone to fetch into yet (a first open clones first).
 * The guess: the base this process last fetched the PR against, else the
 * clone's default branch.
 */
export async function prefetchPr(
	owner: string,
	repo: string,
	number: number,
	options: {
		signal?: AbortSignal;
		/** The PR's review in the clone at `path`, if any (its patch sets negotiate). */
		review?: (path: string) => Promise<string | null>;
	} = {},
): Promise<(Prefetch & { path: string; review: string | null }) | null> {
	const path = await existingClone(owner, repo);
	if (!path) return null;
	const [base, review] = await Promise.all([
		lastBase.get(`${path}#${number}`) ?? defaultBranch(path),
		options.review?.(path).catch(() => null) ?? null,
	]);
	if (!base || base.includes(":") || !(await refFormatOk(path, base))) {
		return null;
	}
	// A guess either way: it may join a fetch under way (fetchPr fetches
	// again when that one lacks the head).
	const done = fetchPrRefs(path, base, number, {
		signal: options.signal,
		tips: prTips(path, number, review),
		join: true,
	}).then(() => {});
	// Its failure is fetchPr's to see (it then fetches itself), or nobody's.
	done.catch(() => {});
	return { path, base, done, review };
}

/**
 * The base each PR was last fetched against, by `<clone path>#<number>`,
 * the newest last: at most LAST_BASES (the oldest goes first).
 */
const lastBase = new Map<string, string>();
const LAST_BASES = 1024;

function noteBase(path: string, number: number, base: string): void {
	const key = `${path}#${number}`;
	lastBase.delete(key);
	lastBase.set(key, base);
	if (lastBase.size > LAST_BASES) {
		const oldest = lastBase.keys().next().value;
		if (oldest !== undefined) lastBase.delete(oldest);
	}
}

/** Each clone's default branch (its HEAD's), once read. */
const defaults = new Map<string, string>();

async function defaultBranch(path: string): Promise<string | null> {
	const known = defaults.get(path);
	if (known) return known;
	const head = (
		await runGit(path, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
			allowFailure: true,
		})
	).trim();
	if (!head) return null;
	defaults.set(path, head);
	return head;
}

/**
 * Fetches the PR's base branch and head into the bare clone and returns the
 * comparison endpoints: merge-base(origin/<base>, head) → head.
 *
 * As of a cutoff (`options.asOf`), `meta.headOid` is the head at the cutoff, which
 * refs/pull/<n>/head may have moved past (or force-pushed away): it is then
 * fetched by OID. The base is the base branch's tip at the cutoff, the last
 * first-parent commit committed by then.
 *
 * A `pinned` head (crb --head) takes the PR head's place against the base
 * branch's current tip; it is fetched by OID too when the clone lacks it (a
 * force-push dropped it from the PR).
 *
 * A merged or closed PR (GitHub's `state`, never ancestry) compares against
 * GitHub's `baseRefOid` (`meta.baseOid`: the base as of the PR's last
 * update, kept once it's merged or closed) in place of the base branch's
 * tip, which a merge commit or a rebase-and-merge would have moved past the
 * PR's changes (CAR-527); merge-base gives the PR's own fork point either
 * way. The tip still when GitHub gave none, or it can't be had.
 *
 * The refs' fetch is shared (fetchPrRefs): fetchPrs of one clone made
 * together share one, and one made while a fetch with its refs runs joins
 * it (fetching again of its own when that one missed the head), else
 * starts the next at once, beside it, under the same repo lock hold.
 * A `prefetched` fetch against the same base stands in for it when it
 * brought the head. Either is fetched again when the base it brought may
 * be older than the head (openMergeBase, CAR-646).
 */
export async function fetchPr(
	path: string,
	meta: PrMeta,
	options: {
		/** As of this cutoff (canonical ISO). */
		asOf?: string;
		/** Stops the fetch (a session closing). */
		signal?: AbortSignal;
		/** The head pinned by crb --head, in place of the PR's. */
		pinned?: string;
		/** prefetchPr's fetch into this clone. */
		prefetched?: Prefetch;
		/** The PR's review in this clone, if any: its patch sets negotiate. */
		review?: string | null;
		/** Reads the PR from GitHub again (openMergeBase). */
		reread?: () => Promise<PrMeta>;
	} = {},
): Promise<{ baseTip: string; head: string; mergeBase: string }> {
	const { asOf, signal, pinned, prefetched, review } = options;
	const asked = baseLedger(path).clock;
	if (review) noteReview(path, review);
	const base = meta.baseBranch;
	const head = pinned ?? meta.headOid;
	if (!OID.test(head)) {
		throw new GhError(`gh returned an unexpected PR head: ${head}`);
	}
	if (base.includes(":") || !(await refFormatOk(path, base))) {
		throw new GhError(`gh returned an invalid base branch name: ${base}`);
	}
	const baseRef = `refs/remotes/origin/${base}`;
	const present = () => hasCommit(path, head, signal);
	const early =
		prefetched?.base === base &&
		(await prefetched.done.then(
			() => true,
			(error) => {
				// GitHub stalled on it twice: no third try (CAR-447).
				if (error instanceof FetchStallError) throw error;
				return false;
			},
		));
	const refs = (join: boolean) =>
		fetchPrRefs(path, base, meta.number, {
			signal,
			tips: prTips(path, meta.number, review),
			join,
		});
	// A fetch under way with its refs serves it (CAR-546), unless it
	// started before the head moved: then once more, of its own.
	const joined = !early && (await refs(true));
	let have = await present();
	if (!have) {
		if (asOf || pinned) {
			// By OID (one batch with other asks: ensureCommit, within its
			// FETCH_COMMIT_TIMEOUT_MS). Never throws: a stop reads as one.
			await ensureCommit(path, head, signal);
			if (signal?.aborted) throw new GitError("git was stopped");
		} else if (early || joined) {
			// The head moved after the early or joined fetch started: once more.
			await refs(false);
		}
		have = await present();
	}
	if (!have) {
		throw new GhError(
			pinned
				? `Commit ${head} could not be fetched from GitHub`
				: asOf
					? `PR head ${head} as of ${asOf} could not be fetched from GitHub`
					: `PR head ${head} is not on GitHub yet (the PR may have just been updated); try again`,
		);
	}
	noteHead(path, meta.number, head);
	if (!asOf && meta.state === "OPEN") {
		return {
			head,
			...(await openMergeBase(path, meta, head, {
				asked,
				signal,
				review,
				reread: options.reread ?? (() => fetchPrMeta(meta, { signal })),
				headInBase: "branch",
			})),
		};
	}
	const frozen =
		!asOf && meta.baseOid ? await frozenBase(path, meta.baseOid, signal) : null;
	const baseTip =
		frozen ??
		(asOf ? await baseTipAt(path, baseRef, asOf) : await refTip(path, baseRef));
	const mergeBase = await mergeBaseOf(path, baseTip, head, signal);
	if (!mergeBase) throw new NoSharedHistoryError(head, base);
	if (frozen) settle(path, meta, head, mergeBase, FROZEN);
	return { baseTip, head, mergeBase };
}

/** The merge base of two commits; null when they share no history. */
const mergeBaseOf = async (
	path: string,
	tip: string,
	head: string,
	signal?: AbortSignal,
): Promise<string | null> =>
	(
		await runGit(path, ["merge-base", tip, head], {
			allowFailure: true,
			signal,
		})
	).trim() || null;

class NoSharedHistoryError extends GhError {
	constructor(head: string, base: string) {
		super(`PR head ${head} shares no history with ${base}`);
	}
}

const settle = (
	path: string,
	meta: PrMeta,
	head: string,
	mergeBase: string,
	from: Pick<SettledHead, "ref" | "whileOpen">,
) =>
	baseLedger(path).settle(meta, head, {
		mergeBase,
		baseOid: baseOidFor(meta, head),
		...from,
	});

/**
 * Whether `oid` is a commit in the clone, through its shared cat-file: no
 * process of its own (CAR-459). After a fetch, git rereads its packs for an
 * object it hadn't.
 */
const hasCommit = (
	path: string,
	oid: string,
	signal?: AbortSignal,
): Promise<boolean> =>
	readObject(path, oid, signal).then(
		(o) => o?.type === "commit",
		() => false,
	);

/** The base oid GitHub gave with `head`: only for the PR's head of that answer. */
const baseOidFor = (meta: PrMeta, head: string): string | null =>
	head === meta.headOid && meta.baseOid && OID.test(meta.baseOid)
		? meta.baseOid
		: null;

/**
 * Whether the clone's ref of `base` is current enough for `head` (a commit
 * in the clone): it holds every commit of the base `head` was made on or
 * took in, so their merge base is the one GitHub's three-dot comparison
 * has (CAR-646). Never told from the history's shape, only from:
 * - a base fetch whose git began after `asked` (a ledger clock), when the
 *   caller already knew `head`: the commit, so the base in it, was made by
 *   then;
 * - the clone's fetches: `head` was there before the last base fetch, or
 *   came with it (a commit fetched by OID since brings only what it reaches);
 * - GitHub's fact: the ref holds `baseOid`, its base as of the push of
 *   `head` (PrMeta.baseOid).
 * A head found covered stays so: the ref only gets newer. `baseOid` moving
 * under it (the base took some of its commits in) asks again. That case,
 * and a head that may have come after the base, cost a git process.
 */
async function baseCovers(
	path: string,
	meta: PrMeta,
	head: string,
	asked: number,
	signal?: AbortSignal,
): Promise<boolean> {
	const base = meta.baseBranch;
	const baseOid = baseOidFor(meta, head);
	const ledger = baseLedger(path);
	if (ledger.since(base, asked)) return true;
	const before = ledger.settled(meta, head);
	const known = before?.ref ? before : undefined;
	if (known && (baseOid === null || known.baseOid === baseOid)) return true;
	if (!known) {
		const later = ledger.fresh(base);
		if (later?.length === 0) return true;
		if (
			later &&
			!(await reachable(path, head, later, signal)) &&
			// No other fetch since the list was read.
			ledger.fresh(base)?.length === later.length
		) {
			return true;
		}
	}
	if (baseOid === null) return false;
	const tip = await refTip(path, `refs/remotes/origin/${base}`).catch(
		() => null,
	);
	return tip !== null && holds(path, tip, baseOid, signal);
}

/** Whether `commit` is among what `from` reach (those the clone lacks reach nothing); true when git can't say. */
const reachable = async (
	path: string,
	commit: string,
	from: string[],
	signal?: AbortSignal,
): Promise<boolean> =>
	runGit(
		path,
		["rev-list", "--ignore-missing", "--max-count=1", commit, "--not", ...from],
		{ signal },
	).then(
		(out) => out.trim() !== commit,
		() => true,
	);

/** Whether `tip`'s history holds `commit`; false when the clone lacks it. */
async function holds(
	path: string,
	tip: string,
	commit: string,
	signal?: AbortSignal,
): Promise<boolean> {
	if (tip === commit) return true;
	if (!(await hasCommit(path, commit, signal))) return false;
	return runGit(path, ["merge-base", "--is-ancestor", commit, tip], {
		signal,
	}).then(
		() => true,
		() => false,
	);
}

/** A commit neither the clone nor GitHub's PR refs have, nor GitHub by OID. */
export class MissingCommitError extends GhError {
	constructor(oid: string) {
		super(`commit ${oid} is not in crb's clone and can't be fetched`);
	}
}

/** What reading a head's merge base needs (openMergeBase, headMergeBase). */
interface HeadBaseOptions {
	signal?: AbortSignal;
	/** The PR's review: its patch sets negotiate the fetches. */
	review?: string | null;
	/** Reads the PR from GitHub again. */
	reread: () => Promise<PrMeta>;
}

/**
 * What an open PR whose head the base branch already holds is compared
 * with: the "branch" (no changes, as GitHub shows it: an open, a Refresh, a
 * head check), or "github"'s `baseRefOid` (a head opened by its commit: the
 * PR may have just been merged, GitHub not saying so yet).
 */
type HeadInBase = "branch" | "github";

/**
 * Brings `head` into the clone, and the PR's base branch to a tip no older
 * than it (baseCovers). Nothing runs when both are so already. Else the
 * PR's refs are fetched (fetchPrRefs: joining the one under way, once more
 * if that one began too early), and a commit they don't bring (a force-push
 * dropped it) by OID. Rejects when either can't be had.
 */
async function coverHead(
	path: string,
	meta: PrMeta,
	head: string,
	asked: number,
	{ signal, review }: Omit<HeadBaseOptions, "reread">,
): Promise<void> {
	const base = meta.baseBranch;
	const covered = async () =>
		(await hasCommit(path, head, signal)) &&
		(await baseCovers(path, meta, head, asked, signal));
	let join = true;
	while (!(await covered())) {
		if (baseLedger(path).since(base, asked)) {
			// The base is new enough; the PR's refs don't hold the commit.
			return needCommit(path, head, signal);
		}
		await fetchPrRefs(path, base, meta.number, {
			signal,
			tips: prTips(path, meta.number, review),
			join,
		});
		join = false;
	}
}

/** ensureCommit, rejecting when the commit can't be had. */
async function needCommit(
	path: string,
	oid: string,
	signal?: AbortSignal,
): Promise<void> {
	if (await haveCommit(path, oid, signal)) return;
	if (signal?.aborted) throw new GitError("git was stopped");
	throw new MissingCommitError(oid);
}

/**
 * The merge base of `head` and the base branch of a PR GitHub last said is
 * open (`meta`), the branch no older than the head (coverHead) and without
 * the PR itself: a merge landing after `meta` was read puts the head in the
 * branch, and the diff would be empty (CAR-646).
 *
 * GitHub's `baseRefOid` is the branch as of the PR's last push it told of,
 * so never holds the landing, and the ref is never older than the head's
 * base: where both give one merge base, it is right, whatever happened
 * since. Only where they differ is GitHub asked again, after the ref was
 * read: still open, the ref's stands (the head took in a newer base than
 * `meta` knew, or the base took some of its commits in); else GitHub's
 * frozen base does (frozenMergeBase).
 */
async function openMergeBase(
	path: string,
	meta: PrMeta,
	head: string,
	options: HeadBaseOptions & { asked: number; headInBase: HeadInBase },
): Promise<{ baseTip: string; mergeBase: string }> {
	const { signal, reread, headInBase } = options;
	let now = meta;
	let asked = options.asked;
	let refetched = false;
	for (;;) {
		await coverHead(path, now, head, asked, options);
		const baseTip = await refTip(path, `refs/remotes/origin/${now.baseBranch}`);
		const known = now.baseOid;
		if (known && known !== baseTip) await haveCommit(path, known, signal);
		const [mergeBase, before] = await Promise.all([
			mergeBaseOf(path, baseTip, head, signal),
			known && known !== baseTip
				? mergeBaseOf(path, known, head, signal)
				: null,
		]);
		if (signal?.aborted) throw new GitError("git was stopped");
		const done = () => {
			if (!mergeBase) throw new NoSharedHistoryError(head, now.baseBranch);
			const whileOpen = known !== baseTip && mergeBase !== before;
			// Not kept: a head opened by its commit isn't answered with it.
			if (!whileOpen || mergeBase !== head) {
				settle(path, now, head, mergeBase, { ref: true, whileOpen });
			}
			return { baseTip, mergeBase };
		};
		if (mergeBase !== null && mergeBase === before) return done();
		// The ref is the very base GitHub named beside an open PR.
		if (known === baseTip) return done();
		// GitHub always names a base; without one only a head the base holds
		// is in doubt.
		if (!known && mergeBase !== head) return done();
		const branch = now.baseBranch;
		const read = baseLedger(path).clock;
		now = await reread();
		if (now.state !== "OPEN") {
			return frozenMergeBase(path, now, head, signal);
		}
		await checkBranch(path, now.baseBranch);
		if (now.baseBranch === branch) {
			const named = now.baseOid;
			if (named) await haveCommit(path, named, signal);
			if (
				refetched ||
				!named ||
				named === baseTip ||
				!(await holds(path, named, baseTip, signal))
			) {
				if (headInBase === "github" && mergeBase === head && named) {
					return frozenMergeBase(path, now, head, signal);
				}
				return done();
			}
			// The base GitHub names has moved on from the ref: fetched once.
			// One the ref left behind, or a force-push dropped, stands.
			await fetchPrRefs(path, branch, now.number, {
				signal,
				tips: prTips(path, now.number, options.review),
			});
			refetched = true;
		} else {
			asked = read;
			refetched = false;
		}
	}
}

/** ensureCommit, without a process when the clone has it (hasCommit). */
const haveCommit = async (
	path: string,
	oid: string,
	signal?: AbortSignal,
): Promise<boolean> =>
	(await hasCommit(path, oid, signal)) || ensureCommit(path, oid, signal);

/** Throws unless `base` can be a branch's name: it goes into a refspec. */
async function checkBranch(path: string, base: string): Promise<void> {
	if (base.includes(":") || !(await refFormatOk(path, base))) {
		throw new GhError(`gh returned an invalid base branch name: ${base}`);
	}
}

/**
 * The merge base of `head` and GitHub's base (`baseRefOid`: the branch as
 * of the PR's last push) of a PR that is merged or closed, or whose head
 * the branch holds already (HeadInBase). An earlier head's base is part of
 * it too. Never the branch itself: it may hold
 * the PR. Rejects when GitHub's base can't be had.
 */
async function frozenMergeBase(
	path: string,
	meta: PrMeta,
	head: string,
	signal?: AbortSignal,
): Promise<{ baseTip: string; mergeBase: string }> {
	await needCommit(path, head, signal);
	const baseTip = meta.baseOid
		? await frozenBase(path, meta.baseOid, signal)
		: null;
	if (signal?.aborted) throw new GitError("git was stopped");
	if (!baseTip) {
		throw new GhError(
			`This PR is ${meta.state === "OPEN" ? "in its base branch" : meta.state.toLowerCase()}, and the base it was compared with can't be fetched from GitHub`,
		);
	}
	const mergeBase = await mergeBaseOf(path, baseTip, head, signal);
	if (!mergeBase) throw new NoSharedHistoryError(head, meta.baseBranch);
	settle(path, meta, head, mergeBase, FROZEN);
	return { baseTip, mergeBase };
}

/**
 * The merge base `head` (any commit of the PR) is compared from, as GitHub
 * takes it: with the base branch while the PR is open (openMergeBase), with
 * GitHub's frozen base once it is merged or closed. `meta` is GitHub's last
 * answer, however old. A head compared before costs nothing until GitHub
 * names another base for it. A head `meta` can't have known of (one it
 * doesn't name, isn't in the history of the head it names, and no patch set
 * has: `known`) is asked about first, beside the fetch: the PR may be on
 * another base branch by now. Rejects, never answers from a base that may be
 * older than the head or hold the PR (CAR-646).
 */
export async function headMergeBase(
	path: string,
	meta: PrMeta,
	head: string,
	options: HeadBaseOptions & {
		/** As of this cutoff: the base branch as it stood then. */
		asOf?: string;
		/** crb had this head before it read `meta` (a patch set's). */
		known?: boolean;
	},
): Promise<string> {
	const { signal, asOf } = options;
	const asked = baseLedger(path).clock;
	if (!OID.test(head)) throw new GhError(`Not a commit id: ${head}`);
	await checkBranch(path, meta.baseBranch);
	if (asOf) {
		await needCommit(path, head, signal);
		await refuseLater(path, meta, head, asOf, signal);
		const ref = `refs/remotes/origin/${meta.baseBranch}`;
		const tip = await baseTipAt(path, ref, asOf);
		const base = await mergeBaseOf(path, tip, head, signal);
		if (!base) throw new NoSharedHistoryError(head, meta.baseBranch);
		return base;
	}
	const before = baseLedger(path).settled(meta, head);
	const baseOid = baseOidFor(meta, head);
	if (
		before &&
		(baseOid === null || before.baseOid === baseOid) &&
		!(before.whileOpen && meta.state !== "OPEN")
	) {
		return before.mergeBase;
	}
	let now = meta;
	// Merged is for good: no later head, no other base.
	if (
		meta.state !== "MERGED" &&
		!options.known &&
		!(await holds(path, meta.headOid, head, signal))
	) {
		// Most likely the same branch: its fetch meanwhile. One that fails
		// (a branch deleted once the PR left it) is run again below if it is
		// still wanted, and fails there.
		if (meta.state === "OPEN") {
			coverHead(path, meta, head, asked, options).catch(() => {});
		}
		now = await options.reread();
		await checkBranch(path, now.baseBranch);
	}
	const { mergeBase } =
		now.state === "OPEN"
			? await openMergeBase(path, now, head, {
					...options,
					asked,
					headInBase: "github",
				})
			: await frozenMergeBase(path, now, head, signal);
	return mergeBase;
}

/**
 * Throws for a commit made after the cutoff of an as-of view: the base as
 * of then may be older than it. By its commit date, as the view's own head
 * is chosen (asOf.ts); that head and its history always pass.
 */
async function refuseLater(
	path: string,
	meta: PrMeta,
	head: string,
	asOf: string,
	signal?: AbortSignal,
): Promise<void> {
	if (await holds(path, meta.headOid, head, signal)) return;
	const made = Number(
		await runGit(
			path,
			// A signature line would come before the date.
			["-c", "log.showSignature=false", "show", "-s", "--format=%ct", head],
			{ signal },
		),
	);
	if (made * 1000 <= Date.parse(asOf)) return;
	throw new GhError(
		`Commit ${head.slice(0, 7)} was made after ${asOf}, the date this review is shown as of`,
	);
}

/**
 * A merged or closed PR's `baseRefOid` (`baseOid`), when the clone has it
 * (it normally does: the base branch's history holds it) or it can be
 * fetched by OID; null otherwise.
 */
async function frozenBase(
	path: string,
	oid: string,
	signal?: AbortSignal,
): Promise<string | null> {
	const has = () =>
		runGit(path, ["cat-file", "-e", `${oid}^{commit}`]).then(
			() => true,
			() => false,
		);
	if (await has()) return oid;
	await ensureCommit(path, oid, signal);
	return (await has()) ? oid : null;
}

/**
 * How long one fetch of PRs' refs (a review's open, Refresh or head
 * check), or a repo's first clone, may go without progress, counted from
 * git's start (not from the repo lock's wait before it): then git and
 * what it started are killed and it runs once more; a second stall lets
 * the lock go and fails each ask with a FetchStallError (CAR-447; tests
 * move a fake clock). Progress is anything git writes: `--progress`
 * updates come at least once a second while data flows, and GitHub's own
 * ("remote: Counting objects") before it. So a slow transfer that keeps
 * going is never stopped, however long it takes, while a stalled one
 * (the owner's Windows device once waited almost 5 minutes on one) ends
 * in a minute at most. A watch on git's output rather than git's
 * http.lowSpeedLimit/lowSpeedTime: those see only an HTTP transfer, not
 * an ssh remote (gh's `git_protocol ssh`), a stalled credential helper
 * or the wait for GitHub's first byte. There is no total limit. Once the
 * transfer is done, git's own silent work after it (ref updates, the
 * connectivity check) gets AFTER_TRANSFER_STALL_MS instead, and a git
 * that has exited is never a stall (EXIT_DRAIN_MS, git.ts).
 */
export const PR_FETCH_STALL_MS = 30_000;

/** A PR fetch (or first clone) that stalled twice: GitHub sent nothing. */
export class FetchStallError extends GhError {
	constructor(what = "the PR") {
		super(
			`GitHub stopped sending ${what} (nothing for ${PR_FETCH_STALL_MS / 1000} s, twice); try again`,
		);
	}
}

/**
 * Fetches `refs/heads/<base>` (to refs/remotes/origin/<base>) and
 * `refs/pull/<number>/head` into the clone: rejects with the fetch's
 * failure, or when `signal` stops it. Resolves false when the fetch that
 * served it started after this call; true when it `join`ed one whose git
 * had started before (its refs were in it already), which may have missed
 * a push GitHub took meanwhile: the caller fetches again (join false) if
 * it lacks the head.
 *
 * Asks are batched per clone (PrFetchBatcher), and never queue behind a
 * fetch under way (CAR-546): asks made together, or before the newest
 * fetch's git starts, go in one `git fetch`; an ask made later joins a
 * running fetch that has its refs (`join`), else starts the next fetch at
 * once, beside the running ones, under the same repo lock hold. Such a
 * fetch leaves out a base branch a running fetch is bringing (two gits
 * never update one ref), and its asks for that base are answered once that
 * fetch has ended too. N opens of one repo's PRs at once take one fetch,
 * or a few side by side, never N in a row. Each ask's trace has its wait
 * ("crb: fetch wait"), linked to the fetches ("crb: fetch pr") that
 * served it: those run in the trace of the ask that started them.
 */
function fetchPrRefs(
	path: string,
	base: string,
	number: number,
	{
		signal,
		tips = [],
		join = false,
		onBatch,
	}: {
		signal?: AbortSignal;
		tips?: string[];
		join?: boolean;
		/** Told the fetch that will serve it (a re-ask's waiter shows it). */
		onBatch?: (batch: PrBatch) => void;
	} = {},
): Promise<boolean> {
	if (signal?.aborted) return Promise.reject(new GitError("git was stopped"));
	let batcher = prBatchers.get(path);
	if (!batcher) {
		const made = new PrFetchBatcher(path, () => {
			if (prBatchers.get(path) === made) prBatchers.delete(path);
		});
		prBatchers.set(path, made);
		batcher = made;
	}
	noteBase(path, number, base);
	return batcher.ask({ base, number, tips, join }, signal, onBatch);
}

/** How many asks wait for a PR fetch of the clone whose git hasn't started (tests). */
export const queuedPrAsks = (path: string): number =>
	prBatchers.get(path)?.queued ?? 0;

/** How many asks wait for a PR fetch of the clone, whatever its state (tests). */
export const pendingPrAsks = (path: string): number =>
	prBatchers.get(path)?.pending ?? 0;

/** How many PR fetches of the clone run now, side by side (tests). */
export const runningPrFetches = (path: string): number =>
	prBatchers.get(path)?.running ?? 0;

/** Each clone's PR fetch batcher, while it has asks. */
const prBatchers = new Map<string, PrFetchBatcher>();

interface PrAsk {
	base: string;
	number: number;
	/** Its negotiation tips (prTips). */
	tips: string[];
	/** Whether it may join a fetch whose git started before it. */
	join: boolean;
	/** Ends its wait with the fetch's outcome (once; later calls do nothing). */
	answer: (error: Error | null) => void;
	/** Running fetches bringing its base branch, set when its own fetch starts. */
	after: PrBatch[];
}

interface PrBatch {
	asks: Set<PrAsk>;
	stop: AbortController;
	/** Its work's steps: what a request waiting on it shows. */
	activity: Activity;
	/**
	 * What its git fetches, fixed once it holds the lock; null before (an
	 * ask made meanwhile goes in it).
	 */
	refs: { bases: Set<string>; numbers: Set<number> } | null;
	/**
	 * While its fetch runs, a stall's one retry included (CAR-447): an ask
	 * for its refs may join it, answered by whichever try ends it.
	 */
	joinable: boolean;
	/** Its span (crb: fetch pr): every wait it serves links to it. */
	span: SpanContext | null;
	/** Asks of later fetches waiting for its base branches: it runs on for them. */
	dependents: Set<PrAsk>;
	/**
	 * The base branches it brought (its git updated their refs): a later
	 * fetch's ask for one it didn't bring (it failed, stalled, or was
	 * stopped) fetches the base itself.
	 */
	brought: Set<string>;
	/** Its git stalled twice (FetchStallError): GitHub stalled (no refetch after it). */
	stalled: Error | null;
	/** Resolves once it has answered all its asks. */
	settled: Promise<void>;
}

const newPrBatch = (): PrBatch => ({
	asks: new Set(),
	stop: new AbortController(),
	activity: new Activity(),
	refs: null,
	joinable: false,
	span: null,
	dependents: new Set(),
	brought: new Set(),
	stalled: null,
	settled: Promise.resolve(),
});

/** The batcher's hold of the clone's repo lock, shared by its fetches. */
interface LockHold {
	users: number;
	/** Resolves once the lock is held; rejects if it can't be had. */
	ready: Promise<void>;
	/** Lets the lock go (once no fetch uses it). */
	release: () => void;
	/** Settles once the lock is let go. */
	done: Promise<void>;
	/** When it was taken (epoch ms; 0 until then). */
	since: number;
	/** Someone else waits for the lock: no fetch joins it any more. */
	waited: boolean;
}

/**
 * At most this many PR fetches of one clone run side by side (CAR-546):
 * each git's index-pack costs the machine (CAR-368), and its negotiation
 * can't see what the others bring. Asks made meanwhile gather in the next.
 */
const MAX_PR_FETCHES = 2;

/**
 * A fetch joins the lock hold of those running only while it was taken
 * less than this long ago (well under the lock's wait, LOCK_DEFAULTS).
 * Then the next hold takes the lock HOLD_YIELD_MS after this one lets it
 * go: a waiter gets a gap at least this often however many opens keep
 * coming. One in this process (a commit fetch, ensureClone) is seen
 * (onWaiter) and gets the lock first; another crb's next look, every
 * 100 ms, falls in the gap, though nothing guarantees it the lock.
 */
const HOLD_JOIN_MS = 30_000;

/**
 * Clones whose next hold yields first (HOLD_YIELD_MS): the last one was
 * waited for, from this process, and ended before another fetch came.
 * Per clone, not per batcher: a batcher goes when idle.
 */
const yieldNext = new Set<string>();

/**
 * After a hold someone else waited for, the next one waits this long
 * before it takes the lock: the waiter, looking every 100 ms
 * (withRepoLock), gets it first.
 */
const HOLD_YIELD_MS = 250;

/** Answers `fetchPrRefs` asks for one clone (see there). */
class PrFetchBatcher {
	/** The fetch being formed: it starts on the next turn. */
	#next: PrBatch | null = null;
	readonly #running = new Set<PrBatch>();
	#scheduled = false;
	#hold: LockHold | null = null;
	/** The last hold's release: a new hold takes the lock after it. */
	#released: Promise<void> = Promise.resolve();

	constructor(
		private readonly path: string,
		private readonly idle: () => void,
	) {}

	/** Asks waiting for a fetch whose git hasn't started. */
	get queued(): number {
		let n = this.#next?.asks.size ?? 0;
		for (const b of this.#running) if (!b.refs) n += b.asks.size;
		return n;
	}

	/** Asks not answered yet. */
	get pending(): number {
		let n = this.#next?.asks.size ?? 0;
		for (const b of this.#running) n += b.asks.size;
		return n;
	}

	/** Fetches running now. */
	get running(): number {
		return this.#running.size;
	}

	ask(
		want: Pick<PrAsk, "base" | "number" | "tips" | "join">,
		signal?: AbortSignal,
		onBatch?: (batch: PrBatch) => void,
	): Promise<boolean> {
		const { batch, joined } = this.#batchFor(want);
		onBatch?.(batch);
		// The asker's wait, in its own trace: the fetch may be another's.
		const span = tracer().start("crb: fetch wait", {
			pr: want.number,
			joined,
		});
		// What a request waiting on it shows: its fetch, then the one
		// bringing its base.
		let shown = batch;
		const answered = new Promise<boolean>((resolve, reject) => {
			let done = false;
			let answeredOnce = false;
			const own = span.context?.traceId;
			const link = (b: PrBatch) => {
				// The fetch in its own trace is there already.
				if (b.span && b.span.traceId !== own) span.link(b.span);
			};
			const finish = (error: Error | null) => {
				if (done) return;
				done = true;
				signal?.removeEventListener("abort", onAbort);
				for (const other of ask.after) {
					other.dependents.delete(ask);
					this.#stopIfUnwanted(other);
				}
				link(batch);
				for (const other of ask.after) link(other);
				// Scrubbed (scrub.ts): a git failure's message is its stderr,
				// which may name a remote with its credentials.
				span.end(undefined, error ? errorLine(error.message) : undefined);
				if (error) reject(error);
				else resolve(joined);
			};
			const ask: PrAsk = {
				...want,
				after: [],
				answer: (error) => {
					if (answeredOnce) return;
					answeredOnce = true;
					if (error || ask.after.length === 0) return finish(error);
					// Its base branch comes with another fetch: once it ends too.
					const [other] = ask.after;
					if (other) shown = other;
					void Promise.all(ask.after.map((b) => b.settled)).then(() => {
						if (done) return;
						if (ask.after.every((b) => b.brought.has(ask.base))) {
							return finish(null);
						}
						// GitHub stalled on that fetch twice: no third try.
						const stalled = ask.after.find((b) => b.stalled)?.stalled;
						if (stalled) return finish(stalled);
						// That fetch failed or was stopped before its base came:
						// the base in a fetch of its own (it fails as that fetch
						// would have, if GitHub still won't). Through the clone's
						// batcher of now: this one may have gone idle meanwhile.
						const again = fetchPrRefs(this.path, want.base, want.number, {
							signal,
							tips: want.tips,
							join: false,
							onBatch: (b) => {
								shown = b;
							},
						});
						void again.then(
							() => finish(null),
							(e: Error) => finish(e),
						);
					});
				},
			};
			const onAbort = () => {
				batch.asks.delete(ask);
				finish(new GitError("git was stopped"));
				// Nobody waits on it any more: stop its git.
				this.#stopIfUnwanted(batch);
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			batch.asks.add(ask);
			if (batch === this.#next) this.#schedule();
		});
		return waitOn(answered, () => shown.activity);
	}

	/**
	 * The fetch for an ask: one whose git hasn't started yet, else (when
	 * it may join) a running one that has its refs, else the next one.
	 */
	#batchFor(want: Pick<PrAsk, "base" | "number" | "join">): {
		batch: PrBatch;
		joined: boolean;
	} {
		for (const b of this.#running) {
			if (!b.refs && !b.stop.signal.aborted) return { batch: b, joined: false };
		}
		if (want.join) {
			for (const b of this.#running) {
				if (
					b.joinable &&
					b.refs?.bases.has(want.base) &&
					b.refs.numbers.has(want.number) &&
					!b.stop.signal.aborted
				) {
					return { batch: b, joined: true };
				}
			}
		}
		this.#next ??= newPrBatch();
		return { batch: this.#next, joined: false };
	}

	/** Stops a running fetch's git once no ask, its own or a later one's, waits on it. */
	#stopIfUnwanted(batch: PrBatch): void {
		if (
			batch.asks.size === 0 &&
			batch.dependents.size === 0 &&
			this.#running.has(batch)
		) {
			batch.stop.abort();
		}
	}

	/**
	 * Starts the next fetch once this turn's asks are in, beside those
	 * running, while fewer than MAX_PR_FETCHES run (else once one ends).
	 */
	#schedule(): void {
		if (this.#scheduled) return;
		this.#scheduled = true;
		setImmediate(() => {
			this.#scheduled = false;
			const batch = this.#next;
			if (
				batch &&
				batch.asks.size > 0 &&
				this.#running.size >= MAX_PR_FETCHES
			) {
				return;
			}
			this.#next = null;
			if (!batch || batch.asks.size === 0) return this.#maybeIdle();
			this.#running.add(batch);
			batch.settled = runIn(batch.activity, () =>
				this.#holding(() =>
					// The phase under the lock: what a waiter on the lock shows too.
					phase("crb: fetch pr", {}, async () => {
						batch.span = tracer().current();
						this.#fix(batch);
						await answerPrBatch(this.path, batch);
					}),
				),
			)
				.catch((error: Error) => answerAll(batch.asks, error))
				.finally(() => {
					answerAll(batch.asks, new GitError("git was stopped"));
					this.#running.delete(batch);
					// Asks that gathered while the most ran: theirs now.
					if (this.#next) this.#schedule();
					this.#maybeIdle();
				});
		});
	}

	/**
	 * Fixes what `batch`'s git fetches: its asks' PR heads, and their base
	 * branches but those a running fetch brings (its asks for them wait
	 * for that fetch too).
	 */
	#fix(batch: PrBatch): void {
		const bringing = new Map<string, PrBatch>();
		for (const other of this.#running) {
			if (other === batch || !other.refs) continue;
			for (const b of other.refs.bases) bringing.set(b, other);
		}
		const bases = new Set<string>();
		const numbers = new Set<number>();
		for (const a of batch.asks) {
			numbers.add(a.number);
			const other = bringing.get(a.base);
			if (other) {
				a.after.push(other);
				other.dependents.add(a);
			} else bases.add(a.base);
		}
		batch.refs = { bases, numbers };
		batch.joinable = true;
	}

	#maybeIdle(): void {
		if (this.#running.size === 0 && !this.#next && !this.#hold) this.idle();
	}

	/**
	 * Runs `fn` holding the clone's repo lock: the hold of a fetch running
	 * already, else a new one, let go once no fetch uses it.
	 */
	async #holding(fn: () => Promise<void>): Promise<void> {
		let hold = this.#hold;
		// Held long enough, or wanted by someone else: a new hold, after it.
		let retired = false;
		if (
			hold &&
			(hold.waited ||
				(hold.since > 0 && Date.now() - hold.since > HOLD_JOIN_MS))
		) {
			hold = null;
			retired = true;
		}
		if (!hold) {
			let release = () => {};
			const released = new Promise<void>((r) => {
				release = r;
			});
			let held = () => {};
			const ready = new Promise<void>((resolve) => {
				held = resolve;
			});
			// After one waited for, or held its full turn: others first.
			const yieldFirst = retired || yieldNext.has(this.path);
			const after = this.#released.then(() =>
				yieldFirst
					? new Promise<void>((r) => setTimeout(r, HOLD_YIELD_MS))
					: undefined,
			);
			const done = after.then(() =>
				withRepoLock(
					this.path,
					() => {
						made.since = Date.now();
						yieldNext.delete(this.path);
						held();
						// A waiter on the lock shows the newest fetch's step.
						return waitOn(released, () => this.#shown());
					},
					{
						onWaiter: () => {
							made.waited = true;
						},
					},
				),
			);
			const made: LockHold = {
				users: 0,
				ready: Promise.race([ready, done]),
				release,
				done: done.then(
					() => {},
					() => {},
				),
				since: 0,
				waited: false,
			};
			hold = made;
			this.#hold = made;
			this.#released = made.done;
			// Never taken (a timeout): no fetch after it joins this hold.
			done.catch(() => {
				if (this.#hold === made) this.#hold = null;
			});
		}
		hold.users++;
		try {
			await hold.ready;
			await fn();
		} finally {
			if (--hold.users === 0) {
				if (this.#hold === hold) this.#hold = null;
				// The next hold, whenever it comes, lets that waiter in first.
				if (hold.waited) yieldNext.add(this.path);
				hold.release();
				// Its fetch ends once the lock is let go, as it did alone.
				await hold.done;
			}
		}
	}

	/** The running fetch whose step a waiter on the lock shows: the newest doing something. */
	#shown(): Activity | undefined {
		let shown: Activity | undefined;
		for (const b of this.#running) if (b.activity.current()) shown = b.activity;
		return shown;
	}
}

const answerAll = (asks: Iterable<PrAsk>, error: Error | null) => {
	for (const a of [...asks]) a.answer(error);
};

const askTips = (asks: Iterable<PrAsk>): string[] => [
	...new Set([...asks].flatMap((a) => a.tips)),
];

/** The refspecs for `asks`: their heads, and their bases among `bases` (all without). */
const prRefspecs = (asks: Iterable<PrAsk>, only?: Set<string>): string[] => {
	const bases = new Set<string>();
	const numbers = new Set<number>();
	for (const a of asks) {
		if (!only || only.has(a.base)) bases.add(a.base);
		numbers.add(a.number);
	}
	return [
		...[...bases].map((b) => `+refs/heads/${b}:refs/remotes/origin/${b}`),
		// The head comes from refs/pull/<n>/head, never the head branch: it
		// exists even when the branch or its fork has been deleted.
		...[...numbers].map((n) => `refs/pull/${n}/head`),
	];
};

/**
 * Answers every ask of `batch` (its refs fixed), under the repo lock its
 * batcher holds; throws only what the batcher answers them with.
 */
async function answerPrBatch(path: string, batch: PrBatch): Promise<void> {
	const signal = batch.stop.signal;
	const only = batch.refs?.bases;
	// Its own stall watch each (from git's start, PR_FETCH_STALL_MS); the
	// lock is let go only once a killed git has exited, its tree too. A
	// stall runs once more, for the whole shared fetch: one retry however
	// many opens wait on it (CAR-447).
	const fetch = async (asks: PrAsk[]) => {
		const run = () =>
			fetchOrigin(path, prRefspecs(asks, only), {
				signal,
				stallMs: PR_FETCH_STALL_MS,
				waitForExit: true,
				tips: askTips(asks),
			});
		const once = await run();
		return once.stalled && !signal.aborted ? run() : once;
	};
	const failure = (result: GitResult) =>
		result.stalled ? new FetchStallError() : new GitError(result.stderr.trim());
	const first = [...batch.asks];
	// Joinable until its last try ends: an ask joining during the retry is
	// answered by it.
	const result = await fetch(first).finally(() => {
		batch.joinable = false;
	});
	// Its asks now: those that joined it meanwhile (their refs were in it) too.
	const all = [...batch.asks];
	/** The bases of `asks` this fetch brought (a later fetch's asks wait on them). */
	const brought = (asks: Iterable<PrAsk>) => {
		for (const a of asks)
			if (!only || only.has(a.base)) batch.brought.add(a.base);
	};
	if (result.code === 0) {
		for (const b of only ?? []) batch.brought.add(b);
		return answerAll(all, null);
	}
	// A stalled GitHub (twice): no fetch per ask after it, each as slow.
	if (result.stalled) {
		batch.stalled = failure(result);
		return answerAll(all, batch.stalled);
	}
	// One ask's ref GitHub lacks (a deleted base branch) fails the
	// whole fetch: each ask's own refs again, alone.
	const groups = new Map<string, PrAsk[]>();
	for (const a of all) {
		const key = prRefspecs([a], only).join(" ");
		groups.set(key, [...(groups.get(key) ?? []), a]);
	}
	if (groups.size === 1) return answerAll(all, failure(result));
	for (const asks of groups.values()) {
		const live = asks.filter((a) => batch.asks.has(a));
		if (live.length === 0) continue;
		const alone = await fetch(live);
		if (alone.code === 0) brought(live);
		answerAll(live, alone.code === 0 ? null : failure(alone));
		if (alone.stalled) {
			batch.stalled = failure(alone);
			return answerAll(batch.asks, batch.stalled);
		}
	}
}

/**
 * How long fetching commits by OID may hold the repo lock: one budget for
 * a whole batch, its retries included (a commit GitHub doesn't have costs
 * one more fetch). Commits still unfetched when it runs out answer false
 * (cached until a Refresh), so the lock is never held longer.
 */
const FETCH_COMMIT_TIMEOUT_MS = 60_000;

/**
 * Whether `oid` is a commit in the clone, fetching it by OID from GitHub
 * if not (a commit a force-push dropped from the PR). Never throws.
 * Callers cache the answer (threadCode.ts), so a missing commit is asked
 * for once.
 *
 * Asks are batched per clone (CommitBatcher): those made together are
 * checked with one `git cat-file --batch-check`, and the missing ones are
 * fetched with one `git fetch origin <oid>…` under one repo lock hold,
 * within FETCH_COMMIT_TIMEOUT_MS. Asks made while a batch runs join it
 * when it already has their commit, else the next batch.
 */
export function ensureCommit(
	path: string,
	oid: string,
	/** Stops this ask (a session closing); then false. */
	signal?: AbortSignal,
): Promise<boolean> {
	if (!OID.test(oid) || signal?.aborted) return Promise.resolve(false);
	let batcher = batchers.get(path);
	if (!batcher) {
		const made = new CommitBatcher(path, () => {
			if (batchers.get(path) === made) batchers.delete(path);
		});
		batchers.set(path, made);
		batcher = made;
	}
	return batcher.ask(oid, signal);
}

/** Each clone's batcher, while it has asks. */
const batchers = new Map<string, CommitBatcher>();

/** One ask: answered once, false when its signal stops it first. */
interface CommitAsk {
	answer: (present: boolean) => void;
}

/** Commits asked for together; once running, stopped when every ask is. */
interface CommitBatch {
	/** The asks still waiting, by commit (an answered commit leaves). */
	asks: Map<string, Set<CommitAsk>>;
	/** What it found so far, by commit. */
	answers: Map<string, boolean>;
	stop: AbortController;
	/** What it does, once running (its asks show it). */
	activity?: Activity;
}

const newBatch = (): CommitBatch => ({
	asks: new Map(),
	answers: new Map(),
	stop: new AbortController(),
});

/** Answers `ensureCommit` asks for one clone, a batch at a time. */
class CommitBatcher {
	#next: CommitBatch | null = null;
	#running: CommitBatch | null = null;
	#scheduled = false;

	constructor(
		private readonly path: string,
		private readonly idle: () => void,
	) {}

	ask(oid: string, signal?: AbortSignal): Promise<boolean> {
		const running = this.#running;
		const known = running?.answers.get(oid);
		if (known !== undefined) return Promise.resolve(known);
		const batch = running?.asks.has(oid) ? running : this.#nextBatch();
		// Its batch's step while it waits; the running one's until then.
		const answered = new Promise<boolean>((resolve) => {
			let done = false;
			const ask: CommitAsk = {
				answer: (present) => {
					if (done) return;
					done = true;
					signal?.removeEventListener("abort", onAbort);
					resolve(present);
				},
			};
			const onAbort = () => {
				const same = batch.asks.get(oid);
				same?.delete(ask);
				if (same?.size === 0) batch.asks.delete(oid);
				ask.answer(false);
				// Nobody waits on it any more: stop its git. A batch not yet
				// running stays as it is: later asks may still join it.
				if (batch.asks.size === 0 && batch === this.#running) {
					batch.stop.abort();
				}
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			const same = batch.asks.get(oid) ?? new Set<CommitAsk>();
			same.add(ask);
			batch.asks.set(oid, same);
			if (batch === this.#next) this.#schedule();
		});
		return waitOn(answered, () => batch.activity ?? this.#running?.activity);
	}

	#nextBatch(): CommitBatch {
		if (!this.#next) this.#next = newBatch();
		return this.#next;
	}

	/** Runs the next batch once this turn's asks are in, after the running one. */
	#schedule(): void {
		if (this.#scheduled || this.#running) return;
		this.#scheduled = true;
		setImmediate(() => {
			this.#scheduled = false;
			const batch = this.#next;
			this.#next = null;
			if (!batch) return this.idle();
			this.#running = batch;
			batch.activity = new Activity();
			void runIn(batch.activity, () => answerBatch(this.path, batch)).finally(
				() => {
					this.#running = null;
					if (this.#next) this.#schedule();
					else this.idle();
				},
			);
		});
	}
}

/** Answers every ask of `batch`; never throws. */
async function answerBatch(path: string, batch: CommitBatch): Promise<void> {
	const signal = batch.stop.signal;
	const answer = (oid: string, present: boolean) => {
		if (batch.answers.has(oid)) return;
		batch.answers.set(oid, present);
		for (const ask of batch.asks.get(oid) ?? []) ask.answer(present);
		// No longer waiting: a stop of the rest stops the batch's git.
		batch.asks.delete(oid);
	};
	const asked = () => [...batch.asks.keys()];
	try {
		const have = await presentCommits(path, asked(), signal);
		for (const oid of have) answer(oid, true);
		if (asked().every((oid) => have.has(oid))) return;
		await withRepoLock(path, async () => {
			const missing = asked().filter((oid) => !have.has(oid));
			const now = await presentCommits(path, missing, signal);
			await phase("crb: fetch commits", {}, () =>
				fetchCommits(
					path,
					missing.filter((oid) => !now.has(oid)),
					signal,
				),
			);
		});
		const after = await presentCommits(path, asked(), signal);
		for (const oid of asked()) answer(oid, after.has(oid));
	} catch {
		// Answered false below.
	} finally {
		for (const oid of asked()) answer(oid, false);
	}
}

/**
 * Which of `oids` aren't commits in the clone at `path`: one `git cat-file
 * --batch-check`, the names on its stdin. Only full OIDs are asked; any
 * other string is left out of the answer.
 */
export async function missingCommits(
	path: string,
	oids: readonly string[],
	signal?: AbortSignal,
): Promise<string[]> {
	const wanted = [...new Set(oids)].filter((o) => OID.test(o));
	const present = await presentCommits(path, wanted, signal);
	return wanted.filter((o) => !present.has(o));
}

/** Which of `oids` are commits in the clone: one `cat-file --batch-check`. */
async function presentCommits(
	path: string,
	oids: string[],
	signal?: AbortSignal,
): Promise<Set<string>> {
	if (oids.length === 0) return new Set();
	const out = await runGit(path, ["cat-file", "--batch-check"], {
		input: oids.map((oid) => `${oid}^{commit}\n`).join(""),
		...(signal ? { signal } : {}),
	});
	// One line per input line, in order: "<oid> commit <size>" or "<input> missing".
	const lines = out.split(/\r?\n/);
	return new Set(oids.filter((_, i) => / commit \d+$/.test(lines[i] ?? "")));
}

/**
 * Fetches `oids` by OID in one `git fetch`, within FETCH_COMMIT_TIMEOUT_MS
 * in all. GitHub fails the whole fetch for one commit it doesn't have,
 * naming it: that one is dropped and the rest fetched again. A failure
 * that names none (the network, a timeout) falls back to one fetch per
 * commit while time is left. What it fetched is checked by the caller.
 */
async function fetchCommits(
	path: string,
	oids: string[],
	signal: AbortSignal,
): Promise<void> {
	const deadline = Date.now() + FETCH_COMMIT_TIMEOUT_MS;
	const fetch = async (wanted: string[]) => {
		const timeoutMs = deadline - Date.now();
		if (timeoutMs <= 0 || signal.aborted) return null;
		return fetchOrigin(path, wanted, {
			timeoutMs,
			signal,
			// The PR heads fetched lately and their reviews' patch sets: a
			// dropped commit's history is mostly theirs.
			tips: [
				...[...(knownHeads.get(path)?.values() ?? [])].slice(
					-COMMIT_FETCH_TIPS,
				),
				...(knownReviews.get(path) ?? []).map(patchsetTips),
			],
		});
	};
	// Within Windows' command line limit (32K characters).
	for (let i = 0; i < oids.length; i += FETCH_OIDS_MAX) {
		let wanted = oids.slice(i, i + FETCH_OIDS_MAX);
		while (wanted.length > 0) {
			const result = await fetch(wanted);
			if (!result) return;
			if (result.code === 0) break;
			// GitHub (as git's own upload-pack) fails the whole fetch and names
			// the first commit it doesn't have, whatever the locale: "fatal:
			// remote error: upload-pack: not our ref <full oid>" (probed on
			// github.com, 2026-11-24; nothing of the batch is fetched).
			const named = wanted.filter((oid) => result.stderr.includes(oid));
			if (named.length === 0) {
				if (wanted.length > 1) {
					for (const oid of wanted) {
						if (!(await fetch([oid]))) return;
					}
				}
				break;
			}
			wanted = wanted.filter((oid) => !named.includes(oid));
		}
	}
}

/** OIDs one `git fetch` asks for at most. */
const FETCH_OIDS_MAX = 200;

/** The base branch's tip at `cutoff`: its last first-parent commit by then. */
async function baseTipAt(
	path: string,
	baseRef: string,
	cutoff: string,
): Promise<string> {
	const tip = (
		await runGit(path, [
			"rev-list",
			"-1",
			"--first-parent",
			`--before=${cutoff}`,
			baseRef,
			"--",
		])
	).trim();
	if (!tip) {
		throw new GhError(`${baseRef} has no commit at or before ${cutoff}`);
	}
	return tip;
}

/**
 * The commit full ref name `ref` points at, through the clone's shared
 * cat-file (readRef: no process of its own) when its name is plain, else
 * `rev-parse --verify`. Throws when there is no such ref.
 */
async function refTip(path: string, ref: string): Promise<string> {
	const read = await readRef(path, ref).then(
		(o) => (o?.type === "commit" ? o.oid : undefined),
		() => undefined,
	);
	if (read) return read;
	return (await runGit(path, ["rev-parse", "--verify", ref])).trim();
}

/**
 * A branch name `check-ref-format` takes for sure: components of plain
 * characters, none starting with `.` or ending with `.` or `.lock`, no
 * `..`. Names beyond it are asked of git.
 */
const PLAIN_BRANCH =
	/^(?!.*\.\.)(?!.*\.(?:lock)?(?:\/|$))[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$/;

/** git's answers for names beyond PLAIN_BRANCH, by name (at most REF_FORMATS). */
const refFormats = new Map<string, boolean>();
const REF_FORMATS = 256;

/**
 * Whether `refs/heads/<base>` is a well-formed ref name. A plain name
 * needs no git (CAR-459: a process on every open, before its fetch, on
 * Windows ~0.1 s); any other is asked of `git check-ref-format` once.
 */
async function refFormatOk(path: string, base: string): Promise<boolean> {
	if (PLAIN_BRANCH.test(base)) return true;
	const known = refFormats.get(base);
	if (known !== undefined) return known;
	const ok = await runGit(path, [
		"check-ref-format",
		`refs/heads/${base}`,
	]).then(
		() => true,
		() => false,
	);
	if (refFormats.size >= REF_FORMATS) refFormats.clear();
	refFormats.set(base, ok);
	return ok;
}

// ---- preset branches (CAR-334) ---------------------------------------------

/** A preset branch's ls-remote ends within this: the banner's check never spins on. */
const LS_REMOTE_TIMEOUT_MS = 15_000;

/**
 * The tip of `branch` on origin, or null when origin has no such branch:
 * one `git ls-remote` with gh's login. Only a preset branch's name
 * (PRESET_NAME) is ever asked; any other is refused without running git.
 * Throws when git fails.
 */
export async function lsRemoteBranch(
	path: string,
	branch: string,
	signal?: AbortSignal,
): Promise<string | null> {
	if (!PRESET_NAME.test(branch)) throw new Error("not a preset branch");
	const ref = `refs/heads/${branch}`;
	const result = await runGitFull(
		path,
		[...GH_CREDENTIALS, "ls-remote", "origin", ref],
		{
			env: { GIT_TERMINAL_PROMPT: "0", ...(await fetchAuthEnv(path)) },
			allowFailure: true,
			timeoutMs: LS_REMOTE_TIMEOUT_MS,
			...(signal ? { signal } : {}),
		},
	);
	if (result.code !== 0 || result.timedOut) {
		throw new GitError(
			`git ls-remote failed: ${result.stderr.trim().split("\n")[0] ?? ""}`,
		);
	}
	for (const line of result.stdout.toString("utf8").split(/\r?\n/)) {
		const [oid, name] = line.split("\t");
		if (name === ref && oid && OID.test(oid)) return oid;
	}
	return null;
}

/**
 * Fetches preset branch `branch` into the clone by its tip's OID (no local
 * ref: what it names stays reachable from the commit fetched) and gives
 * that OID; null when origin has no such branch. The fetch runs under the
 * clone's lock, within FETCH_COMMIT_TIMEOUT_MS. Throws when git fails.
 */
export async function fetchBranchOid(
	path: string,
	branch: string,
	signal?: AbortSignal,
): Promise<string | null> {
	const tip = await lsRemoteBranch(path, branch, signal);
	if (tip === null) return null;
	if ((await missingCommits(path, [tip], signal)).length === 0) return tip;
	await withRepoLock(path, async () => {
		const result = await fetchOrigin(path, [tip], {
			timeoutMs: FETCH_COMMIT_TIMEOUT_MS,
			...(signal ? { signal } : {}),
		});
		if (result.code !== 0 || result.timedOut) {
			throw new GitError(
				`git fetch failed: ${result.stderr.trim().split("\n")[0] ?? ""}`,
			);
		}
	});
	return tip;
}
