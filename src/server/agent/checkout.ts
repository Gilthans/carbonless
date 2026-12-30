import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { runGit } from "../git.js";
import { cacheDir } from "../paths.js";
import { isLowerUlid } from "../review/events.js";
import { pidAlive, readClaim } from "./claim.js";

/** `<cache>/agents`: one dir per review whose agent runs (or ran) here. */
export const agentsDir = (): string => join(cacheDir(), "agents");

/** The agent's own checkout of the PR: `<dir>/tree`; `dir` is the session's cwd. */
export interface Checkout {
	dir: string;
	tree: string;
	remove(): Promise<void>;
	/**
	 * Moves the tree to `head` (detached) when it is elsewhere: null when
	 * it is there, else why not (the agent's own changes in the way).
	 */
	moveTo(head: string): Promise<string | null>;
}

const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * The review's agent dir, `<agentsDir()>/<review id>`: the agent's cwd and
 * its checkout's parent. Known before the checkout is made, so the agent
 * starts while its tree is cloned (CAR-599).
 */
export function checkoutDir(reviewId: string): string {
	if (!isLowerUlid(reviewId)) throw new Error(`Invalid review id: ${reviewId}`);
	return join(agentsDir(), reviewId);
}

/**
 * A shared clone of the cache clone (`--shared --no-checkout`: objects
 * through alternates, so the base commit is there too), detached at `head`,
 * with `origin` the cache clone's origin URL (GitHub's; none if it has
 * none, never the cache clone itself) and an identity to commit with. It
 * gets refs/heads and refs/tags only: no refs/crb, so the agent is no
 * update-ref away from review state (why not `git worktree add`).
 */
export async function createCheckout(
	cacheClone: string,
	reviewId: string,
	head: string,
	/**
	 * Stops it (the agent's start failed, CAR-599): it settles once its git
	 * is gone and its partial tree removed. Windows can't remove a folder a
	 * git still runs in (CAR-625).
	 */
	signal?: AbortSignal,
): Promise<Checkout> {
	if (!OID.test(head)) throw new Error(`Invalid head: ${head}`);
	const dir = checkoutDir(reviewId);
	const tree = join(dir, "tree");
	await mkdir(dir, { recursive: true });
	// A tree left by a crashed server: start afresh.
	await rm(tree, { recursive: true, force: true });
	const git = (cwd: string, args: string[], allowFailure = false) => {
		if (signal?.aborted) throw new Error("The checkout was stopped");
		return runGit(cwd, args, {
			...(signal ? { signal, waitForExit: true } : {}),
			...(allowFailure ? { allowFailure } : {}),
		});
	};
	try {
		await git(dir, [
			"clone",
			"--quiet",
			"--shared",
			"--no-checkout",
			"--",
			cacheClone,
			"tree",
		]);
		await git(tree, ["checkout", "--quiet", "--detach", head]);
		const url = (
			await git(cacheClone, ["remote", "get-url", "origin"], true)
		).trim();
		if (url) await git(tree, ["remote", "set-url", "origin", url]);
		else await git(tree, ["remote", "remove", "origin"]);
		for (const [key, value] of [
			["commit.gpgsign", "false"],
			["user.name", "carbonless agent"],
			["user.email", "agent@crb"],
		] as const) {
			await git(tree, ["config", key, value]);
		}
		if (signal?.aborted) throw new Error("The checkout was stopped");
	} catch (error) {
		if (signal?.aborted) await rm(tree, { recursive: true, force: true });
		throw error;
	}
	return {
		dir,
		tree,
		remove: () => rm(tree, { recursive: true, force: true }),
		moveTo: async (to) => {
			if (!OID.test(to)) return `Invalid head: ${to}`;
			const at = (
				await runGit(tree, ["rev-parse", "HEAD"], { allowFailure: true })
			).trim();
			if (at === to) return null;
			try {
				await runGit(tree, ["checkout", "--quiet", "--detach", to]);
				return null;
			} catch (error) {
				return (error as Error).message;
			}
		},
	};
}

/**
 * What a review's agent dir keeps across servers (see join.ts): the spawn
 * flag, a joined session, and a leftover `acp-off` (ignored, never deleted).
 */
const KEEP = new Set(["acp-on", "acp-off", "joined.json"]);

/**
 * Removes `<agentsDir>/<review id>` dirs not in `live` whose claim is free
 * or names a dead pid (left by a server that stopped), all but their
 * `acp-on`, `acp-off` and `joined.json`. Other names are left alone.
 */
export async function sweepStaleCheckouts(
	live: ReadonlySet<string>,
): Promise<void> {
	let names: string[];
	try {
		names = await readdir(agentsDir());
	} catch {
		return;
	}
	await Promise.all(
		names
			.filter((name) => isLowerUlid(name) && !live.has(name))
			.map(async (name) => {
				const dir = join(agentsDir(), name);
				const claim = await readClaim(dir);
				if (claim && pidAlive(claim.pid)) return;
				// A joined session and the spawn flag outlive a server
				// (join.ts): only they stay.
				const entries = await readdir(dir).catch(() => [] as string[]);
				const kept = entries.filter((e) => KEEP.has(e));
				if (kept.length === 0) {
					await rm(dir, { recursive: true, force: true });
					return;
				}
				await Promise.all(
					entries
						.filter((e) => !KEEP.has(e))
						.map((e) => rm(join(dir, e), { recursive: true, force: true })),
				);
			}),
	);
}
