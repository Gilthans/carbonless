import { execFileSync } from "node:child_process";
import {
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
import {
	heldReviewIds,
	pruneCompileCache,
	pruneRereviewCache,
	pruneSeen,
	RECENT_MS,
	REREVIEW_MAX_AGE_MS,
	SEEN_GRACE_MS,
	schedulePrune,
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
	it("keeps this build's folder only; another build's, recently used, stays for now", async () => {
		const root = temp();
		for (const [name, ageMs] of [
			["crb-0.5.0-aaaa", 10 * DAY], // this build, however old
			["crb-0.4.0-bbbb", 2 * DAY], // an earlier build
			["v24.11.0-x64-1234", 30 * DAY], // the layout before: Node's own folder
			["crb-0.5.0-cccc", RECENT_MS / 2], // another live crb's (an update's restart)
		] as const) {
			mkdirSync(join(root, name, "v24", "x"), { recursive: true });
			writeFileSync(join(root, name, "v24", "x", "f"), "code");
			age(join(root, name), ageMs);
		}
		const deleted = await pruneCompileCache(root, "crb-0.5.0-aaaa", NOW);
		expect(deleted.sort()).toEqual(["crb-0.4.0-bbbb", "v24.11.0-x64-1234"]);
		expect(readdirSync(root).sort()).toEqual([
			"crb-0.5.0-aaaa",
			"crb-0.5.0-cccc",
		]);
		expect(await pruneCompileCache(join(root, "missing"), "x", NOW)).toEqual(
			[],
		);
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
		mkdirSync(join(root, "v3.7"));
		file(join(root, "v3.7", `${hex(5)}.json`), "{}", DAY);
		age(join(root, "v3.7"), DAY);
		file(join(root, `${hex(6)}.json`), "{}", 3 * DAY);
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

describe("schedulePrune", () => {
	it("prunes after the delay, then every interval, until stopped", async () => {
		vi.useFakeTimers();
		try {
			const prune = vi.fn(async () => {});
			const stop = schedulePrune(prune, 1000, 5000);
			await vi.advanceTimersByTimeAsync(999);
			expect(prune).toHaveBeenCalledTimes(0);
			await vi.advanceTimersByTimeAsync(1);
			expect(prune).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(5000);
			expect(prune).toHaveBeenCalledTimes(2);
			stop();
			await vi.advanceTimersByTimeAsync(50_000);
			expect(prune).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});
});
