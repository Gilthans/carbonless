import { execFileSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../test/git-fixture";
import { COMPILE_CACHE_NAME, nodeFolderPrefix } from "./compileCache";
import {
	type CacheLayout,
	COMPILE_CACHE_MAX_BYTES,
	heldReviewIds,
	pruneCompileCache,
	pruneDiskCaches,
	pruneRereviewCache,
	pruneSeen,
	REREVIEW_MAX_AGE_MS,
	SEEN_GRACE_MS,
	SIBLING_UNUSED_MS,
	startCacheUpkeep,
	touchOwnFolders,
} from "./diskCaches";

vi.setConfig(GIT_TEST_TIMEOUTS);

const DAY = 24 * 3_600_000;
const NOW = Date.UTC(2026, 10, 29, 12);

const dirs: string[] = [];
const temp = () => {
	const dir = mkdtempSync(join(tmpdir(), "crb-disk-caches-"));
	dirs.push(dir);
	return dir;
};
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Sets `path`'s mtime to `ageMs` before NOW. */
const age = (path: string, ageMs: number) => {
	const t = (NOW - ageMs) / 1000;
	utimesSync(path, t, t);
};

const file = (path: string, data: string, ageMs: number) => {
	writeFileSync(path, data);
	age(path, ageMs);
};

const hex = (n: number) => n.toString(16).padStart(64, "0");

describe("pruneCompileCache", () => {
	const NODE = nodeFolderPrefix();
	/** A Node folder `name` in `dir` holding `bytes` of entries, `ageMs` old. */
	const nodeFolder = (
		dir: string,
		name: string,
		bytes: number,
		ageMs: number,
	) => {
		mkdirSync(join(dir, name), { recursive: true });
		file(join(dir, name, "a1b2c3d4"), "x".repeat(bytes), ageMs);
		age(join(dir, name), ageMs);
	};

	it("keeps the shared folder; an old layout's folders go once unused for a week", async () => {
		const root = temp();
		for (const [name, ageMs] of [
			[COMPILE_CACHE_NAME, 30 * DAY], // every build's, however old
			["crb-0.4.0-bbbb", SIBLING_UNUSED_MS + DAY], // a build's own, unused for 8 days
			["crb-0.4.1-dddd", SIBLING_UNUSED_MS - DAY], // used 6 days ago (an older crb still running)
			["v24.11.0-x64-1234", 30 * DAY], // the layout before: Node's own folder
		] as const) {
			nodeFolder(join(root, name), `${NODE}abc`, 4, 0);
			age(join(root, name), ageMs);
		}
		const deleted = await pruneCompileCache(root, COMPILE_CACHE_NAME, NOW);
		expect(deleted.sort()).toEqual(["crb-0.4.0-bbbb", "v24.11.0-x64-1234"]);
		expect(readdirSync(root).sort()).toEqual([
			"crb-0.4.1-dddd",
			COMPILE_CACHE_NAME,
		]);
		expect(
			await pruneCompileCache(join(root, "missing"), COMPILE_CACHE_NAME, NOW),
		).toEqual([]);
	});

	it("in the shared folder: this Node's entries stay however old, another Node's go once unused for a week", async () => {
		const root = temp();
		const shared = join(root, COMPILE_CACHE_NAME);
		nodeFolder(shared, `${NODE}abc`, 4, 90 * DAY);
		nodeFolder(shared, "v22.0.0-x64-aaa", 4, SIBLING_UNUSED_MS + DAY);
		nodeFolder(shared, "v23.0.0-x64-bbb", 4, SIBLING_UNUSED_MS - DAY);
		const deleted = await pruneCompileCache(root, COMPILE_CACHE_NAME, NOW);
		expect(deleted).toEqual([join(COMPILE_CACHE_NAME, "v22.0.0-x64-aaa")]);
		expect(readdirSync(shared).sort()).toEqual(
			[`${NODE}abc`, "v23.0.0-x64-bbb"].sort(),
		);
		expect(readdirSync(join(shared, `${NODE}abc`))).toEqual(["a1b2c3d4"]);
	});

	it("stays under its byte cap however many updates pile up: past it, this Node's entries go and its folder stays", async () => {
		const root = temp();
		const shared = join(root, COMPILE_CACHE_NAME);
		const own = join(shared, `${NODE}abc`);
		mkdirSync(own, { recursive: true });
		// Each update leaves its build's entries behind (pnpm: a new path).
		const cap = 10_000;
		let peak = 0;
		for (let update = 0; update < 30; update++) {
			for (let m = 0; m < 10; m++) {
				file(join(own, `${update}-${m}`), "x".repeat(100), 0);
			}
			await pruneCompileCache(root, COMPILE_CACHE_NAME, NOW, undefined, {
				maxBytes: cap,
			});
			const bytes = readdirSync(own).length * 100;
			peak = Math.max(peak, bytes);
			expect(bytes).toBeLessThanOrEqual(cap);
		}
		expect(peak).toBeGreaterThan(cap / 2);
		expect(readdirSync(shared)).toEqual([`${NODE}abc`]);
		// The default cap holds dozens of a whole build's ~3 MB.
		expect(COMPILE_CACHE_MAX_BYTES).toBeGreaterThanOrEqual(
			20 * 3 * 1024 * 1024,
		);
	});

	it("caps this Node's bytes only: another Node's recently used folders past the cap never empty ours", async () => {
		const root = temp();
		const shared = join(root, COMPILE_CACHE_NAME);
		nodeFolder(shared, `${NODE}abc`, 4_000, DAY);
		// Another Node in use this week, its entries alone past the cap.
		nodeFolder(shared, "v26.0.0-x64-ccc", 20_000, DAY);
		nodeFolder(shared, "v25.0.0-x64-ddd", 20_000, DAY);
		const deleted = await pruneCompileCache(
			root,
			COMPILE_CACHE_NAME,
			NOW,
			undefined,
			{ maxBytes: 10_000 },
		);
		expect(deleted).toEqual([]);
		expect(readdirSync(join(shared, `${NODE}abc`))).toEqual(["a1b2c3d4"]);
	});
});

describe("two serves of different builds on one cache", () => {
	/**
	 * A serve's layout in the shared `root`: its build's folders. A build
	 * from before the shared compile cache (CAR-461) has a folder of its own.
	 */
	const layoutOf = (
		root: string,
		engine: string,
		compileName = COMPILE_CACHE_NAME,
	) => {
		const l: CacheLayout = {
			cache: join(root, "cache"),
			compileRoot: join(root, "compile-cache"),
			compileName,
			rereviewRoot: join(root, "rereview"),
			rereviewDir: join(root, "rereview", `v${engine}`),
			seenDir: join(root, "seen"),
		};
		// What Node and the comparisons write deep in each folder.
		const node = join(l.compileRoot, l.compileName, `${nodeFolderPrefix()}ab`);
		mkdirSync(node, { recursive: true });
		writeFileSync(join(node, "c"), "");
		mkdirSync(l.rereviewDir, { recursive: true });
		writeFileSync(join(l.rereviewDir, `${hex(1)}.json`), "{}");
		return l;
	};
	const day = (n: number) => n * DAY;

	it("never delete each other's folders while both run; one stopped for a week loses them", async () => {
		const root = temp();
		// A: an older crb, its compile cache in a folder of its own.
		const a = layoutOf(root, "3.9", "crb-0.5.0-aaaa");
		const b = layoutOf(root, "3.10");
		// Each serve, each day: its touches (startCacheUpkeep's), then its pass.
		const serveDay = async (l: CacheLayout, d: number) => {
			await touchOwnFolders(l, new Date(NOW + day(d)));
			await pruneDiskCaches(l, undefined, NOW + day(d) + 60_000);
		};
		for (let d = 0; d < 14; d++) {
			// Both running: both touch hourly, so by each pass both have.
			await touchOwnFolders(a, new Date(NOW + day(d)));
			await serveDay(b, d);
			await serveDay(a, d);
		}
		expect(readdirSync(a.compileRoot).sort()).toEqual([
			a.compileName,
			b.compileName,
		]);
		expect(readdirSync(a.rereviewRoot).sort()).toEqual(["v3.10", "v3.9"]);
		// A stops after day 13: B keeps its folders for a week, then drops them.
		// A last touched on day 13: kept through day 19 (6 days later)...
		for (let d = 14; d <= 19; d++) await serveDay(b, d);
		expect(readdirSync(a.compileRoot)).toContain(a.compileName);
		expect(readdirSync(a.rereviewRoot)).toContain("v3.9");
		// ...and gone on day 20, a week and a minute after.
		await serveDay(b, 20);
		expect(readdirSync(a.compileRoot)).toEqual([b.compileName]);
		expect(readdirSync(a.rereviewRoot)).toEqual(["v3.10"]);
	});
});

describe("pruneRereviewCache", () => {
	const layout = () => {
		const root = temp();
		const dir = join(root, "v3.8");
		mkdirSync(dir);
		return { root, dir };
	};

	it("drops entries not read within the limit, other versions and the flat layout before", async () => {
		const { root, dir } = layout();
		file(join(dir, `${hex(1)}.json`), "{}", REREVIEW_MAX_AGE_MS + DAY);
		file(join(dir, `${hex(2)}.json`), "{}", REREVIEW_MAX_AGE_MS - DAY);
		// A write that died long ago, and one under way.
		file(join(dir, `${hex(3)}.json.abc.tmp`), "{", 2 * DAY);
		file(join(dir, `${hex(4)}.json.def.tmp`), "{", 0);
		// Not ours to judge.
		file(join(dir, "notes.txt"), "x", 400 * DAY);
		// Another version's folder unused for 8 days, one used 2 days ago,
		// and a file of the flat layout before.
		mkdirSync(join(root, "v3.7"));
		file(join(root, "v3.7", `${hex(5)}.json`), "{}", DAY);
		age(join(root, "v3.7"), SIBLING_UNUSED_MS + DAY);
		mkdirSync(join(root, "v3.6"));
		age(join(root, "v3.6"), 2 * DAY);
		file(join(root, `${hex(6)}.json`), "{}", SIBLING_UNUSED_MS + DAY);
		const deleted = await pruneRereviewCache({ root, dir, now: NOW });
		expect(deleted.sort()).toEqual(
			[
				`${hex(6)}.json`,
				"v3.7",
				join("v3.8", `${hex(1)}.json`),
				join("v3.8", `${hex(3)}.json.abc.tmp`),
			].sort(),
		);
		expect(readdirSync(dir).sort()).toEqual(
			[`${hex(2)}.json`, `${hex(4)}.json.def.tmp`, "notes.txt"].sort(),
		);
		expect(readdirSync(root).sort()).toEqual(["v3.6", "v3.8"]);
	});

	it("stays under its byte cap however many entries pile up, the least recently read going first", async () => {
		const { root, dir } = layout();
		const body = "x".repeat(1000);
		for (let i = 0; i < 300; i++) {
			// Read i hours ago (all inside the age limit, past RECENT_MS but the newest).
			file(join(dir, `${hex(i)}.json`), body, (i + 2) * 3_600_000);
		}
		// Read just now: kept even over the cap.
		file(join(dir, `${hex(999)}.json`), body, 0);
		await pruneRereviewCache({ root, dir, now: NOW, maxBytes: 50_500 });
		const left = readdirSync(dir).sort();
		expect(left).toHaveLength(50);
		expect(left).toContain(`${hex(999)}.json`);
		// The 49 most recently read of the rest.
		for (let i = 0; i < 49; i++) expect(left).toContain(`${hex(i)}.json`);
	});
});

/** A bare clone at `<cache>/repos/acme/<name>.git` whose meta refs hold `ids`. */
function clone(cache: string, name: string, ids: string[]): string {
	const path = join(cache, "repos", "acme", `${name}.git`);
	mkdirSync(path, { recursive: true });
	const env = testGitEnv({
		GIT_AUTHOR_NAME: "t",
		GIT_AUTHOR_EMAIL: "t@example.com",
		GIT_COMMITTER_NAME: "t",
		GIT_COMMITTER_EMAIL: "t@example.com",
	});
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: path,
			env,
			encoding: "utf8",
			input: "",
		}).trim();
	git("init", "--bare", "-q");
	const tree = git("mktree");
	const commit = git("commit-tree", tree, "-m", "review-created");
	for (const id of ids)
		git("update-ref", `refs/crb/reviews/${id}/meta`, commit);
	// Another review's other refs never count.
	git(
		"update-ref",
		"refs/crb/reviews/zzzzzzzzzzzzzzzzzzzzzzzzzz/progress/me",
		commit,
	);
	return path;
}

const ID = (c: string) => c.repeat(26);

describe("pruneSeen", () => {
	it("drops old notes of reviews no clone holds; a held review's, a recent one's and others stay", async () => {
		const root = temp();
		const cache = join(root, "cache");
		const seen = join(root, "seen");
		mkdirSync(seen);
		clone(cache, "one", [ID("a")]);
		clone(cache, "two", [ID("b")]);
		const note = '{"head":"x","at":1}\n';
		file(join(seen, `${ID("a")}.json`), note, 90 * DAY); // held by one
		file(join(seen, `${ID("b")}.json`), note, 90 * DAY); // held by two
		file(join(seen, `${ID("c")}.json`), note, 90 * DAY); // nobody's
		file(join(seen, `${ID("d")}.json`), note, SEEN_GRACE_MS / 2); // nobody's, but recent
		file(join(seen, `${ID("e")}.json.1.tmp`), note, 2 * DAY); // a dead write
		file(join(seen, "README"), "x", 90 * DAY); // not ours to judge
		const deleted = await pruneSeen({ dir: seen, cache, now: NOW });
		expect(deleted.sort()).toEqual(
			[`${ID("c")}.json`, `${ID("e")}.json.1.tmp`].sort(),
		);
		expect(readdirSync(seen).sort()).toEqual(
			[
				`${ID("a")}.json`,
				`${ID("b")}.json`,
				`${ID("d")}.json`,
				"README",
			].sort(),
		);
	});

	it("drops nothing when a clone can't be listed", async () => {
		const root = temp();
		const cache = join(root, "cache");
		const seen = join(root, "seen");
		mkdirSync(seen);
		clone(cache, "one", [ID("a")]);
		// Not a repository (a clone being made, a broken one).
		mkdirSync(join(cache, "repos", "acme", "broken.git"), { recursive: true });
		file(join(seen, `${ID("c")}.json`), "{}", 90 * DAY);
		expect(await heldReviewIds(cache)).toBeNull();
		expect(await pruneSeen({ dir: seen, cache, now: NOW })).toEqual([]);
		expect(readdirSync(seen)).toEqual([`${ID("c")}.json`]);
	});

	it("drops nothing when a folder of clones can't be listed", async () => {
		const root = temp();
		const cache = join(root, "cache");
		const seen = join(root, "seen");
		mkdirSync(seen);
		clone(cache, "one", [ID("a")]);
		file(join(seen, `${ID("c")}.json`), "{}", 90 * DAY);
		// An owner folder that is a file (ENOTDIR on listing it)...
		writeFileSync(join(cache, "repos", "other"), "");
		// ...isn't a folder: skipped. An owner folder that can't be read is a doubt.
		expect(await heldReviewIds(cache)).not.toBeNull();
		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			mkdirSync(join(cache, "repos", "locked"));
			chmodSync(join(cache, "repos", "locked"), 0o000);
			try {
				expect(await heldReviewIds(cache)).toBeNull();
				expect(await pruneSeen({ dir: seen, cache, now: NOW })).toEqual([]);
			} finally {
				chmodSync(join(cache, "repos", "locked"), 0o755);
			}
		}
		// repos itself not a folder.
		const odd = join(root, "odd");
		mkdirSync(odd);
		writeFileSync(join(odd, "repos"), "");
		expect(await heldReviewIds(odd)).toBeNull();
		expect(await pruneSeen({ dir: seen, cache: odd, now: NOW })).toEqual([]);
		expect(readdirSync(seen)).toEqual([`${ID("c")}.json`]);
	});

	it("drops nothing from an empty or missing cache (moved or wiped, not every review gone)", async () => {
		const root = temp();
		const seen = join(root, "seen");
		mkdirSync(seen);
		file(join(seen, `${ID("c")}.json`), "{}", 90 * DAY);
		const missing = join(root, "missing");
		const empty = join(root, "empty");
		mkdirSync(join(empty, "repos", "acme"), { recursive: true });
		for (const cache of [missing, empty]) {
			expect(await heldReviewIds(cache)).toBeNull();
			expect(await pruneSeen({ dir: seen, cache, now: NOW })).toEqual([]);
		}
		expect(readdirSync(seen)).toEqual([`${ID("c")}.json`]);
	});

	it("lists every clone's reviews by their meta refs", async () => {
		const cache = join(temp(), "cache");
		clone(cache, "one", [ID("a"), ID("b")]);
		clone(cache, "two", [ID("c")]);
		expect([...((await heldReviewIds(cache)) ?? [])].sort()).toEqual([
			ID("a"),
			ID("b"),
			ID("c"),
		]);
	});
});

describe("startCacheUpkeep", () => {
	it("prunes after the delay, then every interval; the stop waits for a pass under way and aborts it", async () => {
		vi.useFakeTimers();
		try {
			let release = () => {};
			const signals: AbortSignal[] = [];
			const prune = vi.fn(async (_l: CacheLayout, signal: AbortSignal) => {
				signals.push(signal);
				if (signals.length === 2) {
					await new Promise<void>((r) => {
						release = r;
					});
				}
			});
			const layout: CacheLayout = {
				cache: join(temp(), "c"),
				compileRoot: join(temp(), "cc"),
				compileName: "crb-x",
				rereviewRoot: join(temp(), "r"),
				rereviewDir: join(temp(), "r", "v1"),
				seenDir: join(temp(), "s"),
			};
			const touch = vi.fn(async () => {});
			const stop = startCacheUpkeep({
				layout,
				prune,
				touch,
				delayMs: 1000,
				everyMs: 5000,
				touchEveryMs: 3000,
			});
			// Touched at once, then every touchEveryMs (and before each pass).
			expect(touch).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(999);
			expect(prune).toHaveBeenCalledTimes(0);
			await vi.advanceTimersByTimeAsync(1);
			expect(prune).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(5000);
			expect(prune).toHaveBeenCalledTimes(2);
			// At 0, 1000 (pass), 3000, 6000 (pass and interval).
			expect(touch.mock.calls.length).toBeGreaterThanOrEqual(5);
			// The second pass is held: the stop aborts it and waits for it.
			let stopped = false;
			const stopping = stop().then(() => {
				stopped = true;
			});
			await vi.advanceTimersByTimeAsync(0);
			expect(signals[1]?.aborted).toBe(true);
			expect(stopped).toBe(false);
			release();
			await stopping;
			expect(stopped).toBe(true);
			await vi.advanceTimersByTimeAsync(50_000);
			expect(prune).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});
});
