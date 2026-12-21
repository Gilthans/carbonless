import { mkdir, readdir, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import {
	COMPILE_CACHE_NAME,
	compileCacheRoot,
	nodeFolderPrefix,
} from "./compileCache.js";
import { runGit } from "./git.js";
import { cacheDir } from "./paths.js";
import { presetNoteDir } from "./preset/note.js";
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
 * Other builds' folders: every crb serve touches its compile-cache
 * folder (and its Node's folder in it) and its own engine version's
 * re-review folder when it starts and every TOUCH_EVERY_MS
 * (startCacheUpkeep), so a folder's mtime says when a serve last used it.
 * A sibling folder is deleted only once untouched for SIBLING_UNUSED_MS:
 * two serves of different builds sharing a cache (main and a branch
 * instance, or a build from before the shared compile cache) never delete
 * each other's.
 *
 * Never racing a write: every file here is written whole (a temporary
 * file renamed over it), and a read that loses its file to a prune
 * recomputes (a miss). Within this version's re-review folder a file read
 * or written in the last RECENT_MS is never cut by the size cap, and
 * temporary files are removed only once a day old.
 */

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/** A comparison read or written this recently is never cut by the size cap. */
const RECENT_MS = HOUR_MS;

/** How often a running crb serve touches its own folders. */
const TOUCH_EVERY_MS = HOUR_MS;

/**
 * Another build's or engine version's folder untouched this long is
 * deleted. A live serve touches its folder hourly, so a week is far past
 * any live one (a machine asleep for days included), and an old build's
 * leftovers cost at most a week of disk.
 */
export const SIBLING_UNUSED_MS = 7 * DAY_MS;

/**
 * This Node's bytes at most in the shared compile cache (CAR-461). A whole build's
 * entries take ~3 MB, its own modules ~1 MB of them: each update whose
 * install moves crb's files (pnpm) leaves about that much behind, so the
 * cap holds dozens of updates. Node never marks an entry it read, so past
 * the cap this Node's entries go all at once: the next start compiles
 * everything, once.
 */
export const COMPILE_CACHE_MAX_BYTES = 64 * 1024 * 1024;

/** A comparison not read for this long is dropped (computed again when asked). */
export const REREVIEW_MAX_AGE_MS = 30 * DAY_MS;

/** The comparisons kept at most, in bytes (oldest read dropped first). */
const REREVIEW_MAX_BYTES = 256 * 1024 * 1024;

/** A seen note written this recently is kept even when no clone holds its review. */
export const SEEN_GRACE_MS = DAY_MS;

/** A leftover temporary file (a write that died) older than this is removed. */
const TMP_MAX_AGE_MS = DAY_MS;

const ENTRY = /^[0-9a-f]{64}\.json$/;
const SEEN = /^([0-9a-hjkmnp-tv-z]{26})\.json$/;
const TMP = /\.tmp$/;

/** Where this crb's caches are. */
export interface CacheLayout {
	/** `<cache>`: its clones under `repos/`. */
	cache: string;
	compileRoot: string;
	/** The compile cache's folder name in compileRoot (COMPILE_CACHE_NAME). */
	compileName: string;
	rereviewRoot: string;
	/** This engine version's folder, in rereviewRoot. */
	rereviewDir: string;
	seenDir: string;
	/** Presets' dropped-marks notes (preset/note.ts), pruned as seen notes are. */
	presetDir?: string;
}

const defaultLayout = (): CacheLayout => ({
	cache: cacheDir(),
	compileRoot: compileCacheRoot(cacheDir()),
	compileName: COMPILE_CACHE_NAME,
	rereviewRoot: rereviewCacheRoot(),
	rereviewDir: rereviewCacheDir(),
	seenDir: seenDir(),
	presetDir: presetNoteDir(),
});

type Entry = { name: string; path: string; isDir: boolean };

const toEntries = (dir: string, found: import("node:fs").Dirent[]): Entry[] =>
	found.map((d) => ({
		name: d.name,
		path: join(dir, d.name),
		isDir: d.isDirectory(),
	}));

/** `dir`'s entries; none when it can't be listed (nothing judged in it). */
async function entries(dir: string): Promise<Entry[]> {
	const found = await readdir(dir, { withFileTypes: true }).catch(() => []);
	return toEntries(dir, found);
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
 * Marks this serve's own folders as in use (their mtime now): the
 * compile-cache folder and this Node's folders in it when there are (a
 * preset NODE_COMPILE_CACHE leaves them unmade), and this engine
 * version's re-review folder, made if need be. Never throws.
 */
export async function touchOwnFolders(
	layout: CacheLayout = defaultLayout(),
	now: Date = new Date(),
	prefix = nodeFolderPrefix(),
): Promise<void> {
	const compile = join(layout.compileRoot, layout.compileName);
	await utimes(compile, now, now).catch(() => {});
	for (const e of await entries(compile)) {
		if (e.isDir && e.name.startsWith(prefix)) {
			await utimes(e.path, now, now).catch(() => {});
		}
	}
	try {
		await mkdir(layout.rereviewDir, { recursive: true });
		await utimes(layout.rereviewDir, now, now);
	} catch {
		// Only ages: a week before another serve would judge it.
	}
}

/**
 * Deletes every entry of `root` but `keep` (file or folder) untouched for
 * SIBLING_UNUSED_MS: the folders of builds or versions no serve has used
 * in that time, and files of an older layout. Returns the names deleted.
 * The first pass after an upgrade can remove tens of thousands of files
 * (the old flat compile cache): once, in the background, on libuv's pool.
 */
async function pruneSiblings(
	root: string,
	keep: string,
	now = Date.now(),
	signal?: AbortSignal,
): Promise<string[]> {
	const deleted: string[] = [];
	for (const e of await entries(root)) {
		if (signal?.aborted) break;
		if (e.name === keep) continue;
		const s = await mtimeOf(e.path);
		if (!s || now - s.mtimeMs <= SIBLING_UNUSED_MS) continue;
		if (await remove(e.path)) deleted.push(e.name);
	}
	return deleted;
}

/** The bytes of the files in `dirs`. */
async function filesBytes(dirs: Entry[]): Promise<number> {
	let total = 0;
	for (const dir of dirs) {
		for (const f of await entries(dir.path)) {
			total += (await mtimeOf(f.path))?.size ?? 0;
		}
	}
	return total;
}

/**
 * The compile cache keeps its shared folder only (compileCache.ts): the
 * folders of the layouts before (one per crb build, CAR-338, and Node's
 * own straight under the root) go once unused for SIBLING_UNUSED_MS, like
 * another Node's folder in the shared one. Past `maxBytes` of this
 * Node's entries (COMPILE_CACHE_MAX_BYTES), they go: Node compiles them
 * again. Returns the names deleted, relative to `root`.
 */
export async function pruneCompileCache(
	root = compileCacheRoot(cacheDir()),
	keep = COMPILE_CACHE_NAME,
	now = Date.now(),
	signal?: AbortSignal,
	opts: { maxBytes?: number; prefix?: string } = {},
): Promise<string[]> {
	const deleted = await pruneSiblings(root, keep, now, signal);
	const shared = join(root, keep);
	const prefix = opts.prefix ?? nodeFolderPrefix();
	const own = (await entries(shared)).filter(
		(e) => e.isDir && e.name.startsWith(prefix),
	);
	// Another Node's folder: one Node is never another's.
	for (const e of await entries(shared)) {
		if (signal?.aborted) return deleted;
		if (own.some((o) => o.name === e.name)) continue;
		const s = await mtimeOf(e.path);
		if (!s || now - s.mtimeMs <= SIBLING_UNUSED_MS) continue;
		if (await remove(e.path)) deleted.push(join(keep, e.name));
	}
	if (signal?.aborted) return deleted;
	// This Node's entries only: another Node's, young or not, never
	// costs this one its warm start (it goes once unused for a week).
	if ((await filesBytes(own)) <= (opts.maxBytes ?? COMPILE_CACHE_MAX_BYTES))
		return deleted;
	// The folder stays: a serve writing into it still can.
	for (const dir of own) {
		let emptied = false;
		for (const f of await entries(dir.path)) {
			if (signal?.aborted) return deleted;
			if (await remove(f.path)) emptied = true;
		}
		if (emptied) deleted.push(join(keep, dir.name));
	}
	return deleted;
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
		signal?: AbortSignal;
	} = {},
): Promise<string[]> {
	const root = opts.root ?? rereviewCacheRoot();
	const dir = opts.dir ?? rereviewCacheDir();
	const now = opts.now ?? Date.now();
	const maxAgeMs = opts.maxAgeMs ?? REREVIEW_MAX_AGE_MS;
	const maxBytes = opts.maxBytes ?? REREVIEW_MAX_BYTES;
	const version = dir.slice(root.length + 1);
	const deleted = await pruneSiblings(root, version, now, opts.signal);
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
 * <repo>.git`), one `git for-each-ref` per clone, read through git's CLI.
 * Null on any doubt, so nothing is judged by half: a folder that can't be
 * listed (`repos/` missing included), no clone at all (more likely a
 * moved or emptied cache than every review gone), a clone git can't
 * list, or `signal` aborted.
 */
export async function heldReviewIds(
	cache = cacheDir(),
	signal?: AbortSignal,
): Promise<Set<string> | null> {
	const list = async (dir: string): Promise<Entry[] | null> => {
		try {
			return toEntries(dir, await readdir(dir, { withFileTypes: true }));
		} catch {
			return null;
		}
	};
	const repos = await list(join(cache, "repos"));
	if (!repos) return null;
	const clones: Entry[] = [];
	for (const owner of repos) {
		if (!owner.isDir) continue;
		const found = await list(owner.path);
		if (!found) return null;
		clones.push(...found.filter((e) => e.isDir && e.name.endsWith(".git")));
	}
	if (clones.length === 0) return null;
	const held = new Set<string>();
	for (const clone of clones) {
		if (signal?.aborted) return null;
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
	opts: {
		dir?: string;
		cache?: string;
		now?: number;
		signal?: AbortSignal;
	} = {},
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
	const held = await heldReviewIds(opts.cache ?? cacheDir(), opts.signal);
	if (!held || opts.signal?.aborted) return deleted;
	for (const { name, id } of stale) {
		if (held.has(id)) continue;
		// Written again since it was judged (the review was opened): kept.
		const s = await mtimeOf(join(dir, name));
		if (!s || now - s.mtimeMs <= SEEN_GRACE_MS) continue;
		if (await remove(join(dir, name))) deleted.push(name);
	}
	return deleted;
}

/** Every prune above, one after another, until `signal` aborts; never throws. */
export async function pruneDiskCaches(
	layout: CacheLayout = defaultLayout(),
	signal?: AbortSignal,
	now = Date.now(),
): Promise<void> {
	await pruneCompileCache(
		layout.compileRoot,
		layout.compileName,
		now,
		signal,
	).catch(() => {});
	if (signal?.aborted) return;
	await pruneRereviewCache({
		root: layout.rereviewRoot,
		dir: layout.rereviewDir,
		now,
		signal,
	}).catch(() => {});
	if (signal?.aborted) return;
	await pruneSeen({
		dir: layout.seenDir,
		cache: layout.cache,
		now,
		signal,
	}).catch(() => {});
	if (signal?.aborted || !layout.presetDir) return;
	await pruneSeen({
		dir: layout.presetDir,
		cache: layout.cache,
		now,
		signal,
	}).catch(() => {});
}

/** When crb serve first prunes after it starts, then how often. */
const PRUNE_DELAY_MS = 5 * 60_000;
const PRUNE_EVERY_MS = DAY_MS;

/**
 * crb serve's upkeep of its caches: touches its own folders now and every
 * TOUCH_EVERY_MS, prunes a while after the start, then every
 * PRUNE_EVERY_MS, one pass at a time; the timers never keep the process
 * up. The stop clears them, aborts a pass under way and resolves once it
 * has ended.
 */
export function startCacheUpkeep(
	opts: {
		layout?: CacheLayout;
		prune?: (layout: CacheLayout, signal: AbortSignal) => Promise<void>;
		touch?: (layout: CacheLayout) => Promise<void>;
		delayMs?: number;
		everyMs?: number;
		touchEveryMs?: number;
	} = {},
): () => Promise<void> {
	const layout = opts.layout ?? defaultLayout();
	const prune = opts.prune ?? pruneDiskCaches;
	const touch = opts.touch ?? ((l: CacheLayout) => touchOwnFolders(l));
	const abort = new AbortController();
	let timer: NodeJS.Timeout | null = null;
	let running: Promise<void> = Promise.resolve();
	void touch(layout);
	const touching = setInterval(
		() => void touch(layout),
		opts.touchEveryMs ?? TOUCH_EVERY_MS,
	);
	touching.unref();
	const run = (wait: number) => {
		timer = setTimeout(() => {
			running = (async () => {
				await touch(layout);
				await prune(layout, abort.signal).catch(() => {});
			})();
			void running.then(() => {
				if (!abort.signal.aborted) run(opts.everyMs ?? PRUNE_EVERY_MS);
			});
		}, wait);
		timer.unref();
	};
	run(opts.delayMs ?? PRUNE_DELAY_MS);
	return async () => {
		abort.abort();
		clearInterval(touching);
		if (timer) clearTimeout(timer);
		await running;
	};
}
