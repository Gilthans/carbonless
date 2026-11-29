import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { compileCacheName, compileCacheRoot } from "./compileCache.js";
import { runGit } from "./git.js";
import { cacheDir } from "./paths.js";
import { rereviewCacheDir, rereviewCacheRoot } from "./rereview/cache.js";
import { seenDir } from "./seen.js";

/*
 * Keeps crb's derived disk caches bounded (CAR-338): Node's compile cache,
 * the re-review comparisons and the seen notes. Only what crb can make
 * again is ever deleted; nothing a reviewer made (review refs, marks in
 * git, config) is touched here. Runs off the request path (crb serve, a
 * while after it starts, then daily) and never fails anything: an entry
 * it can't judge or remove stays.
 *
 * Never racing a write: every file here is written whole (a temporary
 * file renamed over it), a read that loses its file to a prune recomputes
 * (a miss), and an entry changed in the last RECENT_MS may be another
 * live crb's (two serves during an update's restart) and is kept.
 */

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/** Changed this recently: maybe another live crb's, never deleted. */
export const RECENT_MS = HOUR_MS;

/** A comparison not read for this long is dropped (computed again when asked). */
export const REREVIEW_MAX_AGE_MS = 30 * DAY_MS;

/** The comparisons kept at most, in bytes (oldest read dropped first). */
export const REREVIEW_MAX_BYTES = 256 * 1024 * 1024;

/** A seen note written this recently is kept even when no clone holds its review. */
export const SEEN_GRACE_MS = DAY_MS;

/** A leftover temporary file (a write that died) older than this is removed. */
const TMP_MAX_AGE_MS = DAY_MS;

const ENTRY = /^[0-9a-f]{64}\.json$/;
const SEEN = /^([0-9a-hjkmnp-tv-z]{26})\.json$/;
const TMP = /\.tmp$/;

async function entries(
	dir: string,
): Promise<{ name: string; path: string; isDir: boolean }[]> {
	const found = await readdir(dir, { withFileTypes: true }).catch(() => []);
	return found.map((d) => ({
		name: d.name,
		path: join(dir, d.name),
		isDir: d.isDirectory(),
	}));
}

async function mtimeOf(
	path: string,
): Promise<{ mtimeMs: number; size: number } | null> {
	try {
		const s = await stat(path);
		return { mtimeMs: s.mtimeMs, size: s.size };
	} catch {
		return null;
	}
}

async function remove(path: string): Promise<boolean> {
	try {
		await rm(path, { recursive: true, force: true });
		return true;
	} catch {
		return false;
	}
}

/**
 * Deletes every entry of `root` but `keep` (file or folder) not changed in
 * the last RECENT_MS: the other builds' or versions' folders, and files of
 * an older layout. Returns the names deleted.
 */
export async function pruneSiblings(
	root: string,
	keep: string,
	now = Date.now(),
): Promise<string[]> {
	const deleted: string[] = [];
	for (const e of await entries(root)) {
		if (e.name === keep) continue;
		const s = await mtimeOf(e.path);
		if (!s || now - s.mtimeMs < RECENT_MS) continue;
		if (await remove(e.path)) deleted.push(e.name);
	}
	return deleted;
}

/**
 * The compile cache keeps this build's folder only (compileCache.ts): the
 * other builds' folders, and the files of the layout before (Node's
 * folders straight under the root), go.
 */
export function pruneCompileCache(
	root = compileCacheRoot(cacheDir()),
	keep = compileCacheName(),
	now = Date.now(),
): Promise<string[]> {
	return pruneSiblings(root, keep, now);
}

/**
 * The re-review cache: other versions' folders (and the flat files of the
 * layout before) go; in this version's folder, entries not read for
 * `maxAgeMs`, then the least recently read while they total more than
 * `maxBytes`, and temporary files a dead write left. Returns the paths
 * deleted, relative to `root`.
 */
export async function pruneRereviewCache(
	opts: {
		root?: string;
		dir?: string;
		maxAgeMs?: number;
		maxBytes?: number;
		now?: number;
	} = {},
): Promise<string[]> {
	const root = opts.root ?? rereviewCacheRoot();
	const dir = opts.dir ?? rereviewCacheDir();
	const now = opts.now ?? Date.now();
	const maxAgeMs = opts.maxAgeMs ?? REREVIEW_MAX_AGE_MS;
	const maxBytes = opts.maxBytes ?? REREVIEW_MAX_BYTES;
	const version = dir.slice(root.length + 1);
	const deleted = await pruneSiblings(root, version, now);
	const kept: { name: string; mtimeMs: number; size: number }[] = [];
	for (const e of await entries(dir)) {
		if (e.isDir) continue;
		const s = await mtimeOf(e.path);
		if (!s) continue;
		const age = now - s.mtimeMs;
		if (TMP.test(e.name)) {
			if (age > TMP_MAX_AGE_MS && (await remove(e.path))) {
				deleted.push(join(version, e.name));
			}
			continue;
		}
		if (!ENTRY.test(e.name)) continue;
		if (age > maxAgeMs && (await remove(e.path))) {
			deleted.push(join(version, e.name));
			continue;
		}
		kept.push({ name: e.name, ...s });
	}
	let total = kept.reduce((sum, f) => sum + f.size, 0);
	kept.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.name < b.name ? -1 : 1));
	for (const f of kept) {
		if (total <= maxBytes) break;
		if (now - f.mtimeMs < RECENT_MS) continue;
		if (await remove(join(dir, f.name))) {
			total -= f.size;
			deleted.push(join(version, f.name));
		}
	}
	return deleted;
}

/**
 * The review ids every clone of the cache holds (`<cache>/repos/<owner>/
 * <repo>.git`), one `git for-each-ref` per clone, read through git's CLI;
 * null when any clone can't be listed (so nothing is judged by half).
 */
export async function heldReviewIds(
	cache = cacheDir(),
): Promise<Set<string> | null> {
	const held = new Set<string>();
	const owners = (await entries(join(cache, "repos"))).filter((e) => e.isDir);
	const clones = (await Promise.all(owners.map((o) => entries(o.path))))
		.flat()
		.filter((e) => e.isDir && e.name.endsWith(".git"));
	for (const clone of clones) {
		let out: string;
		try {
			out = await runGit(clone.path, [
				"for-each-ref",
				"--format=%(refname)",
				"refs/crb/reviews/*/meta",
			]);
		} catch {
			return null;
		}
		for (const ref of out.split("\n")) {
			const id = /^refs\/crb\/reviews\/([^/]+)\/meta$/.exec(ref.trim())?.[1];
			if (id) held.add(id);
		}
	}
	return held;
}

/**
 * Seen notes (seen.ts) of reviews no clone holds anymore, written more
 * than SEEN_GRACE_MS ago, and leftover temporary files. Starts no git when
 * no note is old enough to judge. Returns the names deleted.
 */
export async function pruneSeen(
	opts: { dir?: string; cache?: string; now?: number } = {},
): Promise<string[]> {
	const dir = opts.dir ?? seenDir();
	const now = opts.now ?? Date.now();
	const deleted: string[] = [];
	const stale: { name: string; id: string }[] = [];
	for (const e of await entries(dir)) {
		if (e.isDir) continue;
		const s = await mtimeOf(e.path);
		if (!s) continue;
		if (TMP.test(e.name)) {
			if (now - s.mtimeMs > TMP_MAX_AGE_MS && (await remove(e.path))) {
				deleted.push(e.name);
			}
			continue;
		}
		const id = SEEN.exec(e.name)?.[1];
		if (id && now - s.mtimeMs > SEEN_GRACE_MS) stale.push({ name: e.name, id });
	}
	if (stale.length === 0) return deleted;
	const held = await heldReviewIds(opts.cache ?? cacheDir());
	if (!held) return deleted;
	for (const { name, id } of stale) {
		if (held.has(id)) continue;
		// Written again since it was judged (the review was opened): kept.
		const s = await mtimeOf(join(dir, name));
		if (!s || now - s.mtimeMs <= SEEN_GRACE_MS) continue;
		if (await remove(join(dir, name))) deleted.push(name);
	}
	return deleted;
}

/** Every prune above, one after another; never throws. */
export async function pruneDiskCaches(): Promise<void> {
	await pruneCompileCache().catch(() => {});
	await pruneRereviewCache().catch(() => {});
	await pruneSeen().catch(() => {});
}

/** When crb serve first prunes after it starts, then how often. */
export const PRUNE_DELAY_MS = 5 * 60_000;
export const PRUNE_EVERY_MS = DAY_MS;

/**
 * Prunes a while after the start, then every PRUNE_EVERY_MS, one pass at a
 * time; the timers never keep the process up. Returns the stop.
 */
export function schedulePrune(
	prune: () => Promise<void> = pruneDiskCaches,
	delayMs = PRUNE_DELAY_MS,
	everyMs = PRUNE_EVERY_MS,
): () => void {
	let timer: NodeJS.Timeout | null = null;
	let stopped = false;
	const run = (wait: number) => {
		timer = setTimeout(() => {
			void prune()
				.catch(() => {})
				.then(() => {
					if (!stopped) run(everyMs);
				});
		}, wait);
		timer.unref();
	};
	run(delayMs);
	return () => {
		stopped = true;
		if (timer) clearTimeout(timer);
	};
}
