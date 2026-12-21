import { execFileSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testGitEnv } from "../../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../../test/pr-fixture";
import { seedStartedReviews } from "../../../test/started-seed";
import type { Cluster, Snapshot } from "../../shared/types.js";
import { clonePath, ensureClone, ensureRepoInit, fetchPr } from "../clone.js";
import { buildSnapshot, clearSnapshotCaches } from "../diff/snapshot.js";
import { runGit } from "../git.js";
import { listJoinable } from "../mcp/reviews.js";
import { cacheDir } from "../paths.js";
import { compactReview } from "../review/compact.js";
import { newEvent } from "../review/events.js";
import { foldProgress } from "../review/fold.js";
import { refsChanged } from "../review/refStamp.js";
import { RefStore } from "../review/refStore.js";
import { ReviewService } from "../review/reviews.js";
import type { BuildInfo } from "../version.js";
import type { StartedReview } from "./facts.js";
import { buildKey, coverageOf, StartedReviews, TRUST_MS } from "./started.js";

/** src/server, for a child process that imports crb's own modules. */
const SRC = join(import.meta.dirname, "..");

// Each fake gh call is a node process, and the scaling test starts 32
// reviews through them: give a loaded machine time.
vi.setConfig({ testTimeout: 60_000 });

// Pass-through spy, so a test can count the gits a scan starts.
vi.mock("../git.js", async (importOriginal) => {
	const git = await importOriginal<typeof import("../git.js")>();
	return { ...git, runGit: vi.fn(git.runGit) };
});
const gits = vi.mocked(runGit);

/** The build the scanners count as (a clean one: its coverage is kept on disk). */
const BUILD_A: BuildInfo = { version: "9.9.9-rc.1", commit: "a".repeat(40) };

/** The PR keys Home asks coverage for: acme/widget's PRs `numbers`. */
const prs = (...numbers: number[]) =>
	new Set(numbers.map((n) => `acme/widget#${n}`));

const PR = {
	owner: "acme",
	repo: "widget",
	number: 12,
	url: "https://github.com/acme/widget/pull/12",
	baseBranch: "main",
	headBranch: "feature",
	headRepo: "acme/widget",
};

describe("coverageOf (CAR-240)", () => {
	const REV = "e".repeat(64);
	const lines = (
		key: string,
		oldStart: number,
		r: number,
		newStart: number,
		a: number,
	): Cluster => ({
		key,
		kind: "lines",
		oldStart,
		oldCount: r,
		newStart,
		newCount: a,
		removed: Array.from({ length: r }, (_, i) => `${key} old ${i}`),
		added: Array.from({ length: a }, (_, i) => `${key} new ${i}`),
		lines: r + a,
	});
	const fileOf = (
		index: number,
		path: string,
		clusters: Cluster[],
		binary = false,
	) => ({
		index,
		path,
		status: "modified" as const,
		binary,
		submodule: false,
		additions: 0,
		deletions: 0,
		clusters,
	});
	/** a.ts: A removes o1..o4, B adds n40..n41; logo.png: a file-level change. */
	const snap: Snapshot = {
		base: "1".repeat(40),
		head: "2".repeat(40),
		revision: REV,
		files: [
			fileOf(0, "a.ts", [lines("A", 1, 4, 1, 0), lines("B", 50, 0, 40, 2)]),
			fileOf(
				1,
				"logo.png",
				[
					{
						...lines("P", 0, 0, 0, 0),
						kind: "file",
						label: "Binary file changed",
					},
				],
				true,
			),
		],
	};
	let ts = 1000;
	const events = [
		newEvent(
			"patchset-started",
			"dan",
			{
				patchset: 1,
				revision: REV,
				mergeBase: "1".repeat(40),
				head: "2".repeat(40),
			},
			"human",
			ts++,
		),
		// Every line of a.ts reviewed by hand.
		newEvent(
			"line-marks",
			"dan",
			{
				patchset: REV,
				files: [
					{
						path: "a.ts",
						marks: [{ state: "reviewed", old: [[1, 5]], new: [[40, 42]] }],
					},
				],
			},
			"human",
			ts++,
		),
	];
	const split = newEvent(
		"cluster-layout",
		"dan",
		{
			patchset: REV,
			path: "a.ts",
			cuts: [{ o: 3, n: null, by: "h" }],
			joins: [],
		},
		"human",
		ts++,
	);

	it("counts files while only lineless changes are left, never clusters; a split changes nothing (CAR-532)", () => {
		// Every line of a.ts reviewed; the image (no changed lines) left:
		// files stand in, so it never reads as done.
		const files = { done: 1, total: 2, unit: "files" };
		expect(coverageOf(snap, foldProgress(events))).toEqual(files);
		// A split in two: still lines and files only.
		expect(coverageOf(snap, foldProgress([...events, split]))).toEqual(files);
	});
});

describe("StartedReviews", () => {
	let fx: PrFixture;
	let reviews: ReviewService;
	let snap: Snapshot;
	let builds: number;
	const scanner = (buildInfo: BuildInfo = BUILD_A) =>
		new StartedReviews({
			build: (...args) => {
				builds++;
				return buildSnapshot(...args);
			},
			buildInfo,
		});

	beforeEach(async () => {
		fx = createPrFixture();
		builds = 0;
		const repo = await ensureClone("acme", "widget");
		const { mergeBase, head } = await fetchPr(repo, {
			...PR,
			title: "t",
			headOid: fx.head(),
			state: "OPEN",
		});
		snap = await buildSnapshot(repo, mergeBase, head);
		reviews = new ReviewService(new RefStore(repo));
	});
	afterEach(() => fx.cleanup());

	const keys = () => snap.files.flatMap((f) => f.clusters.map((c) => c.key));

	it("after a Reset to preset, only the PR's review now is listed, not the one it replaced (CAR-334)", async () => {
		const id = await reviews.findOrCreateReview(PR, "octo");
		const [first] = keys();
		await reviews.recordStates(id, "octo", snap, [
			{ key: first as string, state: "reviewed" },
		]);
		const fresh = await reviews.startResetReview(PR, "octo", id, {
			preset: "x@1234567",
		});
		await reviews.recordStates(fresh, "octo", snap, [
			{ key: first as string, state: "reviewed" },
		]);
		expect(await reviews.moveLookup(PR, id, fresh)).toBe("moved");
		const listed = await scanner().list("octo");
		expect(listed.map((r) => r.id)).toEqual([fresh]);
	});

	it("a review opened but never acted on isn't started", async () => {
		await reviews.findOrCreateReview(PR, "octo");
		expect(await scanner().list("octo")).toEqual([]);
	});

	it("the viewer's first action starts it, with coverage and last action", async () => {
		const id = await reviews.findOrCreateReview(PR, "octo");
		const [first] = keys();
		const before = Date.now();
		await reviews.recordStates(id, "octo", snap, [
			{ key: first as string, state: "reviewed" },
		]);
		const [started, ...rest] = await scanner().list("octo");
		expect(rest).toEqual([]);
		const lines = snap.files
			.flatMap((f) => f.clusters)
			.reduce((n, c) => n + c.lines, 0);
		const firstLines = snap.files.flatMap((f) => f.clusters)[0]?.lines;
		expect(started).toMatchObject({
			owner: "acme",
			repo: "widget",
			number: 12,
			id,
			pinnedHead: null,
			head: snap.head,
			asOf: null,
			coverage: { done: firstLines, total: lines, unit: "lines" },
		});
		expect(Date.parse(started?.lastActedAt ?? "")).toBeGreaterThanOrEqual(
			before - 5,
		);
	});

	it("an old review's carries by cluster key count on Home, its earlier snapshot never built (CAR-373)", async () => {
		const repo = await ensureClone("acme", "widget");
		const store = new RefStore(repo);
		const id = await reviews.findOrCreateReview(PR, "octo");
		const ref = `refs/crb/reviews/${id}/reviewers/octo/progress`;
		const first = snap.files.flatMap((f) => f.clusters)[0];
		if (!first || first.lines === 0) throw new Error("no line cluster");
		const none = {
			since: null,
			shape: null,
			baseBranch: null,
			interdiff: null,
			carried: [],
		};
		await reviews.ensurePatchset(id, "octo", snap, none);
		await store.appendEvent(
			ref,
			"crb: old mark",
			newEvent("cluster-state", "octo", {
				patchset: snap.revision,
				cluster: first.key,
				path: "x",
				state: "reviewed",
			}),
			"octo",
		);
		const newHead = fx.moveHead({ "later.txt": "later\n" });
		const { mergeBase, head } = await fetchPr(repo, {
			...PR,
			title: "t",
			headOid: newHead,
			state: "OPEN",
		});
		const snap2 = await buildSnapshot(repo, mergeBase, head);
		await reviews.ensurePatchset(id, "octo", snap2, {
			...none,
			since: 1,
			shape: "S1",
			baseBranch: "main",
		});
		// The carry as a crb before line marks wrote it, by cluster key.
		await store.appendEvent(
			ref,
			"crb: old carry",
			newEvent(
				"carried",
				"octo",
				{
					from: 1,
					to: 2,
					rule: "exact",
					states: [{ key: first.key, state: "reviewed" }],
				},
				"auto",
			),
			"octo",
		);
		const heads: string[] = [];
		const s = new StartedReviews({
			build: (r, base, h) => {
				heads.push(h);
				return buildSnapshot(r, base, h);
			},
			buildInfo: { version: "9.9.9-rc.4", commit: "d".repeat(40) },
		});
		const [row] = await s.list("octo");
		expect(row?.coverage?.done).toBe(first.lines);
		expect(heads).not.toContain(snap.head);
	});

	it("an earlier patch set whose snapshot can't be built reads its old marks unreviewed, never costing the review its coverage (CAR-373)", async () => {
		const repo = await ensureClone("acme", "widget");
		const store = new RefStore(repo);
		const id = await reviews.findOrCreateReview(PR, "octo");
		await reviews.ensurePatchset(id, "octo", snap, {
			since: null,
			shape: null,
			baseBranch: null,
			interdiff: null,
			carried: [],
		});
		const first = snap.files.flatMap((f) => f.clusters)[0];
		if (!first || first.lines === 0) throw new Error("no line cluster");
		// PS1 marked as a crb before line marks did.
		await store.appendEvent(
			`refs/crb/reviews/${id}/reviewers/octo/progress`,
			"crb: old mark",
			newEvent("cluster-state", "octo", {
				patchset: snap.revision,
				cluster: first.key,
				path: "x",
				state: "reviewed",
			}),
			"octo",
		);
		// PS2 carries it by line.
		const newHead = fx.moveHead({ "later.txt": "later\n" });
		const { mergeBase, head } = await fetchPr(repo, {
			...PR,
			title: "t",
			headOid: newHead,
			state: "OPEN",
		});
		const snap2 = await buildSnapshot(repo, mergeBase, head);
		await reviews.ensurePatchset(id, "octo", snap2, {
			since: 1,
			shape: "S1",
			baseBranch: "main",
			interdiff: "available",
			carried: [
				{
					type: "carried",
					from: 1,
					rule: "exact",
					states: [{ key: first.key, state: "reviewed" }],
				},
			],
		});
		const [carried] = await scanner().list("octo");
		expect(carried?.coverage?.done).toBe(first.lines);
		// PS1's head is gone from the clone (a force-push GC'd): counted, the
		// carry unreviewed, never "not counted".
		const blind = new StartedReviews({
			build: (r, base, h) => {
				if (h === snap.head) return Promise.reject(new Error("gone"));
				return buildSnapshot(r, base, h);
			},
			buildInfo: { version: "9.9.9-rc.2", commit: "b".repeat(40) },
		});
		const [row] = await blind.list("octo");
		expect(row?.coverage).not.toBeNull();
		expect(row?.coverage?.done).toBe(0);
	});

	it("an old-format review converted by compaction reads the same on Home: last action and coverage (CAR-373)", async () => {
		const repo = await ensureClone("acme", "widget");
		const store = new RefStore(repo);
		const id = await reviews.findOrCreateReview(PR, "octo");
		await reviews.ensurePatchset(id, "octo", snap, {
			since: null,
			shape: null,
			baseBranch: null,
			interdiff: null,
			carried: [],
		});
		const [first, second] = snap.files.flatMap((f) => f.clusters);
		const ref = `refs/crb/reviews/${id}/reviewers/octo/progress`;
		for (const c of [first, second]) {
			if (!c) continue;
			await store.appendEvent(
				ref,
				"crb: old mark",
				newEvent("cluster-state", "octo", {
					patchset: snap.revision,
					cluster: c.key,
					path: "x",
					state: "reviewed",
				}),
				"octo",
			);
		}
		const [before] = await scanner().list("octo");
		await compactReview(store, id, "octo");
		const events = await store.readEvents(ref);
		expect(events.some((e) => e.type === "cluster-state")).toBe(false);
		expect(events.some((e) => e.type === "line-marks")).toBe(true);
		const [after] = await scanner({
			version: "9.9.9-rc.3",
			commit: "c".repeat(40),
		}).list("octo");
		expect(after?.lastActedAt).toBe(before?.lastActedAt);
		expect(after?.coverage).toEqual(before?.coverage);
	});

	it("reads the same after compaction: summary, last action, coverage, and MCP's listing (CAR-13)", async () => {
		const id = await reviews.findOrCreateReview(PR, "octo");
		const [first, second] = keys();
		for (const key of [first, second, first]) {
			await reviews.recordStates(id, "octo", snap, [
				{ key: key as string, state: "reviewed" },
			]);
		}
		const mcp = (list: StartedReview[]) =>
			listJoinable(
				{
					open: () => [],
					viewer: async () => "octo",
					started: async () => list,
					coverage: async (_slug, reviews) =>
						new Map(reviews.map((r) => [r.id, r.coverage ?? null])),
					cached: () => undefined,
					acpConfigured: async () => false,
					spawned: () => false,
					joinedOnDisk: () => false,
					attention: async () => new Map(),
				},
				"http://crb.test",
			);
		const before = await scanner().list("octo");
		const mcpBefore = await mcp(before);
		expect(before).toHaveLength(1);
		// Compacted a week later: the marker is dated then, which is not
		// the reviewer acting.
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 7 * 24 * 3_600_000);
		try {
			const done = await compactReview(
				new RefStore(clonePath("acme", "widget")),
				id,
				"octo",
			);
			expect(done.compacted.length).toBeGreaterThan(0);
		} finally {
			vi.useRealTimers();
		}
		const after = await scanner().list("octo");
		expect(after).toEqual(before);
		expect(await mcp(after)).toEqual(mcpBefore);
	});

	it("asked for one repo, scans only that repo's clone", async () => {
		const id = await reviews.findOrCreateReview(PR, "octo");
		const [first] = keys();
		await reviews.recordStates(id, "octo", snap, [
			{ key: first as string, state: "reviewed" },
		]);
		expect(await scanner().list("octo", undefined, "acme/other")).toEqual([]);
		expect(
			(await scanner().list("octo", undefined, "Acme/Widget")).map((s) => s.id),
		).toEqual([id]);
	});

	it("crossed-off lines leave the total; clusters stand in when lines look done", async () => {
		const id = await reviews.findOrCreateReview(PR, "octo");
		const all = keys();
		// new.txt's cluster has 1 line; cross off everything but one cluster.
		const [keep, ...others] = all;
		await reviews.recordStates(
			id,
			"octo",
			snap,
			others.map((key) => ({ key, state: "crossed-off" as const })),
		);
		const [s] = await scanner().list("octo");
		const keepLines = snap.files
			.flatMap((f) => f.clusters)
			.find((c) => c.key === keep)?.lines;
		expect(s?.coverage).toEqual({ done: 0, total: keepLines, unit: "lines" });
	});

	it("only the viewer's own progress counts", async () => {
		const id = await reviews.findOrCreateReview(PR, "octo");
		await reviews.recordStates(id, "someone-else", snap, [
			{ key: keys()[0] as string, state: "reviewed" },
		]);
		expect(await scanner().list("octo")).toEqual([]);
		expect(await scanner().list("someone-else")).toHaveLength(1);
	});

	it("as-of reviews never count; pinned ones do, with their head", async () => {
		const asOf = await reviews.findOrCreateReview(PR, "octo", {
			asOf: "2026-10-01T00:00:00Z",
		});
		const pinned = await reviews.findOrCreateReview(PR, "octo", {
			head: snap.head,
		});
		const change = [{ key: keys()[0] as string, state: "reviewed" as const }];
		await reviews.recordStates(asOf, "octo", snap, change);
		await reviews.recordStates(pinned, "octo", snap, change);
		const list = await scanner().list("octo");
		expect(list.map((s) => [s.id, s.pinnedHead])).toEqual([
			[pinned, snap.head],
		]);
	});

	it("reads coverage only for the PRs asked: none for one with no row (CAR-324)", async () => {
		const id = await reviews.findOrCreateReview(PR, "octo");
		await reviews.recordStates(id, "octo", snap, [
			{ key: keys()[0] as string, state: "reviewed" },
		]);
		const [outside] = await scanner().list("octo", new Set(["acme/api#12"]));
		expect(outside).toMatchObject({ id });
		expect(outside && "coverage" in outside).toBe(false);
		// Another PR of the same repo (its row shown, this one's not).
		const [otherPr] = await scanner().list("octo", prs(13));
		expect(otherPr).toMatchObject({ id });
		expect(otherPr && "coverage" in otherPr).toBe(false);
		expect(builds).toBe(0);
		const [inView] = await scanner().list("octo", prs(12));
		expect(inView?.coverage?.done).toBeGreaterThan(0);
	});

	it("caches the snapshot by (repo, merge base, head), coverage by progress", async () => {
		const id = await reviews.findOrCreateReview(PR, "octo");
		const [a, b] = keys();
		await reviews.recordStates(id, "octo", snap, [
			{ key: a as string, state: "reviewed" },
		]);
		const s = scanner();
		await s.list("octo");
		await s.list("octo");
		expect(builds).toBe(1);
		await reviews.recordStates(id, "octo", snap, [
			{ key: b as string, state: "reviewed" },
		]);
		const [after] = await s.list("octo");
		expect(builds).toBe(1);
		expect(after?.coverage?.done).toBeGreaterThan(0);
	});

	it.each([2, 8])(
		"a chain of %i patch sets carrying marks on: each earlier patch set built at most once, a recount after a mark builds nothing (CAR-443)",
		async (n) => {
			const repo = await ensureClone("acme", "widget");
			const id = await reviews.findOrCreateReview(PR, "octo");
			const original = snap.files.flatMap((f) => f.clusters);
			await reviews.recordStates(
				id,
				"octo",
				snap,
				original.map((c) => ({ key: c.key, state: "reviewed" as const })),
			);
			let latest = snap;
			for (let k = 2; k <= n; k++) {
				const newHead = fx.moveHead({ [`push${k}.txt`]: `push ${k}\n` });
				const { mergeBase, head } = await fetchPr(repo, {
					...PR,
					title: "t",
					headOid: newHead,
					state: "OPEN",
				});
				latest = await buildSnapshot(repo, mergeBase, head);
				// The PR's own clusters, unchanged, carried on from the last one.
				await reviews.ensurePatchset(id, "octo", latest, {
					since: k - 1,
					shape: "S1",
					baseBranch: "main",
					interdiff: "available",
					carried: [
						{
							type: "carried",
							from: k - 1,
							rule: "exact",
							states: original.map((c) => ({
								key: c.key,
								state: "reviewed" as const,
							})),
						},
					],
				});
			}
			const total = original.reduce((sum, c) => sum + c.lines, 0);
			const s = scanner();
			const [first] = await s.list("octo");
			// Not vacuous: the PR's clusters count, carried through every hop.
			expect(first?.coverage?.done).toBe(total);
			// The latest patch set, and each earlier one at most once.
			expect(builds).toBeLessThanOrEqual(n);
			const counted = builds;
			// Marks move the tip: each recount builds nothing again.
			const added = latest.files.flatMap((f) => f.clusters);
			const originalKeys = new Set(original.map((c) => c.key));
			for (const c of added
				.filter((c) => !originalKeys.has(c.key))
				.slice(0, 2)) {
				await reviews.recordStates(id, "octo", latest, [
					{ key: c.key, state: "reviewed" },
				]);
				const [row] = await s.list("octo");
				expect(row?.coverage?.done).toBeGreaterThan(total);
			}
			await reviews.recordStates(id, "octo", latest, [
				{ key: original[0]?.key as string, state: "reviewed" },
			]);
			const [last] = await s.list("octo");
			expect(last?.coverage?.done).toBeGreaterThanOrEqual(total);
			expect(builds).toBe(counted);
		},
	);

	it("a broken clone or review is skipped, not the whole scan", async () => {
		const id = await reviews.findOrCreateReview(PR, "octo");
		await reviews.recordStates(id, "octo", snap, [
			{ key: keys()[0] as string, state: "reviewed" },
		]);
		// Another clone whose progress ref's history is broken (a parent missing).
		const other = await ensureRepoInit("other", "tool");
		const git = (args: string[], input?: string) =>
			execFileSync("git", args, {
				cwd: other,
				input,
				encoding: "utf8",
				env: testGitEnv(),
			}).trim();
		const tree = git(["hash-object", "-w", "-t", "tree", "/dev/null"]);
		const broken = git(
			["hash-object", "-w", "-t", "commit", "--stdin"],
			`tree ${tree}\nparent ${"1".repeat(40)}\nauthor octo <octo@crb> 0 +0000\ncommitter crb <crb@crb> 0 +0000\n\ncrb: x\n`,
		);
		git([
			"update-ref",
			`refs/crb/reviews/${"0".repeat(26)}/reviewers/octo/progress`,
			broken,
		]);
		// And a directory that isn't a repo at all.
		mkdirSync(join(dirname(other), "junk.git"));
		const list = await scanner().list("octo");
		expect(list.map((s) => s.id)).toEqual([id]);
	});

	/** Starts `n` more reviews (PRs from `from` on), each with one mark. */
	const startMany = async (from: number, n: number) => {
		const [first] = keys();
		for (let i = 0; i < n; i++) {
			const id = await reviews.findOrCreateReview(
				{ ...PR, number: from + i, url: `${PR.url}${from + i}` },
				"octo",
			);
			await reviews.recordStates(id, "octo", snap, [
				{ key: first as string, state: "reviewed" },
			]);
		}
	};

	/** The gits one Home load's scan starts (view() asks for no coverage). */
	const homeScan = async (s: StartedReviews) => {
		gits.mockClear();
		const list = await s.list("octo", new Set());
		return { count: gits.mock.calls.length, list };
	};

	it("Home's scan starts as many gits with 32 started reviews as with 8 (CAR-307)", async () => {
		await startMany(100, 8);
		const eight = scanner();
		const cold8 = await homeScan(eight);
		const warm8 = await homeScan(eight);
		expect(cold8.list).toHaveLength(8);
		await startMany(200, 24);
		const many = scanner();
		const cold32 = await homeScan(many);
		const warm32 = await homeScan(many);
		expect(cold32.list).toHaveLength(32);
		expect(warm32.list).toHaveLength(32);
		// One clone: a for-each-ref, and a git log only when tips moved;
		// nothing written since: no git at all (CAR-326).
		expect(cold32.count).toBe(cold8.count);
		expect(warm32.count).toBe(warm8.count);
		expect(warm32.count).toBe(0);
		expect(cold32.count).toBe(2);
	});

	it("a repo's scan with coverage reads no git again while nothing moved", async () => {
		await startMany(100, 4);
		const s = scanner();
		const cold = await s.list("octo", prs(100, 101, 102, 103));
		expect(cold.every((r) => (r.coverage?.done ?? 0) > 0)).toBe(true);
		gits.mockClear();
		const warm = await s.list("octo", prs(100, 101, 102, 103), "acme/widget");
		expect(gits.mock.calls.length).toBe(0);
		expect(warm).toEqual(cold);
	});

	/** A scanner whose snapshots are `snap`, built without git. */
	const gitless = (build: () => Promise<Snapshot> = async () => snap) =>
		new StartedReviews({ build, buildInfo: BUILD_A });

	it("Home's view, then its repo's read on the same scanner: coverage with one git log", async () => {
		await startMany(100, 3);
		const s = gitless();
		const listed = await s.list("octo", new Set());
		// Not asked: no coverage at all, told apart from not counted (null).
		expect(listed.map((r) => "coverage" in r)).toEqual([false, false, false]);
		gits.mockClear();
		const repo = await s.list("octo", prs(100, 101, 102), "acme/widget");
		expect(repo).toHaveLength(3);
		expect(repo.every((r) => (r.coverage?.done ?? 0) > 0)).toBe(true);
		// No for-each-ref (nothing written since the view's), one git log of
		// the three progress tips.
		expect(gits.mock.calls.length).toBe(1);
		gits.mockClear();
		await s.list("octo", prs(100, 101, 102), "acme/widget");
		expect(gits.mock.calls.length).toBe(0);
	});

	it("coverage that couldn't be read is tried again from the kept events, no git log", async () => {
		await startMany(100, 1);
		let fail = true;
		const s = gitless(async () => {
			if (fail) {
				fail = false;
				throw new Error("commits not fetched");
			}
			return snap;
		});
		const [first] = await s.list("octo");
		// Not counted (null), never a count of nothing (CAR-336, principle 8).
		expect(first?.coverage).toBeNull();
		gits.mockClear();
		const [again] = await s.list("octo");
		expect(again?.coverage?.done).toBeGreaterThan(0);
		expect(gits.mock.calls.length).toBe(0);
	});

	it("a review with a broken history is skipped once, not read again while its tips stay", async () => {
		await startMany(100, 1);
		const broken = await reviews.findOrCreateReview(
			{ ...PR, number: 13, url: `${PR.url}3` },
			"octo",
		);
		const repo = await ensureClone("acme", "widget");
		const git = (args: string[], input?: string) =>
			execFileSync("git", args, {
				cwd: repo,
				input,
				encoding: "utf8",
				env: testGitEnv(),
			}).trim();
		const tree = git(["hash-object", "-w", "-t", "tree", "/dev/null"]);
		const commit = git(
			["hash-object", "-w", "-t", "commit", "--stdin"],
			`tree ${tree}\nparent ${"1".repeat(40)}\nauthor octo <octo@crb> 0 +0000\ncommitter crb <crb@crb> 0 +0000\n\ncrb: x\n`,
		);
		git([
			"update-ref",
			`refs/crb/reviews/${broken}/reviewers/octo/progress`,
			commit,
		]);
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const s = gitless();
		expect(await s.list("octo", new Set())).toHaveLength(1);
		expect(errors).toHaveBeenCalledTimes(1);
		gits.mockClear();
		expect(await s.list("octo", new Set())).toHaveLength(1);
		expect(gits.mock.calls.length).toBe(0);
		expect(errors).toHaveBeenCalledTimes(1);
		errors.mockRestore();
	});

	it("a review started, marked further or removed elsewhere shows on the next scan", async () => {
		const s = scanner();
		const [a, b] = keys();
		expect(await s.list("octo")).toEqual([]);
		// Started by another writer (another tab, the crb CLI): a new ref.
		const id = await reviews.findOrCreateReview(PR, "octo");
		await reviews.recordStates(id, "octo", snap, [
			{ key: a as string, state: "reviewed" },
		]);
		const [first] = await s.list("octo");
		expect(first?.id).toBe(id);
		// Marked further: the tip moved, coverage follows.
		await reviews.recordStates(id, "octo", snap, [
			{ key: b as string, state: "reviewed" },
		]);
		const [next] = await s.list("octo");
		expect(next?.coverage?.done).toBeGreaterThan(first?.coverage?.done ?? 0);
		expect(Date.parse(next?.lastActedAt ?? "")).toBeGreaterThanOrEqual(
			Date.parse(first?.lastActedAt ?? ""),
		);
		// Removed (its refs deleted, a write that says so): gone at once.
		const repo = await ensureClone("acme", "widget");
		execFileSync(
			"git",
			["update-ref", "-d", `refs/crb/reviews/${id}/reviewers/octo/progress`],
			{ cwd: repo, env: testGitEnv() },
		);
		await refsChanged(repo);
		expect(await s.list("octo")).toEqual([]);
	});

	it("a write by another process (the crb CLI) shows on the next scan, with no git while none came", async () => {
		await startMany(100, 1);
		const s = scanner();
		const [before] = await s.list("octo", new Set());
		gits.mockClear();
		expect(await s.list("octo", new Set())).toHaveLength(1);
		expect(gits.mock.calls.length).toBe(0);
		// Another process, as the crb CLI writes: its own RefStore.
		const repo = await ensureClone("acme", "widget");
		const script = [
			`import { RefStore } from ${JSON.stringify(pathToFileURL(join(SRC, "review/refStore.ts")).href)};`,
			`import { ReviewService } from ${JSON.stringify(pathToFileURL(join(SRC, "review/reviews.ts")).href)};`,
			// Its cat-file needs no closing: unreferenced, it ends with the process.
			`const reviews = new ReviewService(new RefStore(${JSON.stringify(repo)}));`,
			`const id = await reviews.findOrCreateReview(${JSON.stringify({ ...PR, number: 300, url: `${PR.url}300` })}, "octo");`,
			`await reviews.recordStates(id, "octo", ${JSON.stringify(snap)}, [{ key: ${JSON.stringify(keys()[0])}, state: "reviewed" }]);`,
		].join("\n");
		execFileSync(
			process.execPath,
			["--import", "tsx", "--input-type=module", "-e", script],
			{
				env: { ...process.env, ...testGitEnv() },
				stdio: "pipe",
			},
		);
		const after = await s.list("octo", new Set());
		expect(after.map((r) => r.number).sort()).toEqual([100, 300]);
		expect(after.find((r) => r.number === 100)).toEqual(before);
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"an unmark this server made shows on the next scan even when no stamp file can be written: Home never reads higher than the truth",
		async () => {
			const id = await reviews.findOrCreateReview(PR, "octo");
			const [a, b] = keys();
			await reviews.recordStates(id, "octo", snap, [
				{ key: a as string, state: "reviewed" },
				{ key: b as string, state: "reviewed" },
			]);
			const s = scanner();
			const [both] = await s.list("octo", prs(12));
			const stamps = join(cacheDir(), "ref-stamps");
			const errors = vi.spyOn(console, "error").mockImplementation(() => {});
			chmodSync(stamps, 0o555);
			try {
				await reviews.recordStates(id, "octo", snap, [
					{ key: b as string, state: "unreviewed" },
				]);
				const [one] = await s.list("octo", prs(12));
				expect(one?.coverage?.done).toBeLessThan(both?.coverage?.done ?? 0);
				expect(errors).toHaveBeenCalled();
			} finally {
				chmodSync(stamps, 0o755);
				errors.mockRestore();
			}
		},
	);

	it("a ref written past crb (no stamp) shows once TRUST_MS has passed", async () => {
		await startMany(100, 1);
		let now = 1_000_000;
		const s = new StartedReviews({ build: buildSnapshot, now: () => now });
		expect(await s.list("octo", new Set())).toHaveLength(1);
		const repo = await ensureClone("acme", "widget");
		const [only] = await s.list("octo", new Set());
		execFileSync(
			"git",
			[
				"update-ref",
				"-d",
				`refs/crb/reviews/${only?.id}/reviewers/octo/progress`,
			],
			{ cwd: repo, env: testGitEnv() },
		);
		now += TRUST_MS - 1;
		expect(await s.list("octo", new Set())).toHaveLength(1);
		now += 1;
		expect(await s.list("octo", new Set())).toEqual([]);
	});

	it("Home's scan with nothing written starts no git, with 8 clones as with 2", async () => {
		await startMany(100, 1);
		const source = await ensureClone("acme", "widget");
		/** `n` more clones, each holding the same started review. */
		const clones = async (from: number, n: number) => {
			for (let i = from; i < from + n; i++) {
				const repo = await ensureRepoInit("acme", `clone${i}`);
				execFileSync(
					"git",
					["fetch", "--quiet", source, "refs/crb/*:refs/crb/*", "HEAD"],
					{ cwd: repo, env: testGitEnv() },
				);
			}
		};
		const measure = async () => {
			const s = gitless();
			const cold = await homeScan(s);
			const warm = await homeScan(s);
			return { cold, warm };
		};
		await clones(0, 1);
		const few = await measure();
		await clones(1, 6);
		const many = await measure();
		expect(few.cold.list).toHaveLength(2);
		expect(many.cold.list).toHaveLength(8);
		expect(many.warm.list).toEqual(many.cold.list);
		// Cold: a for-each-ref per clone, and a git log per clone whose
		// summaries aren't kept on disk (the first two's are: CAR-367);
		// warm: none.
		expect(few.cold.count).toBe(4);
		expect(many.cold.count).toBe(8 + 6);
		expect(few.warm.count).toBe(0);
		expect(many.warm.count).toBe(0);
	});

	it("a clone made again never passes for the one listed before", async () => {
		await startMany(100, 1);
		const s = gitless();
		expect(await s.list("octo", new Set())).toHaveLength(1);
		const repo = await ensureClone("acme", "widget");
		rmSync(repo, { recursive: true, force: true });
		execFileSync("git", ["init", "--quiet", "--bare", repo], {
			env: testGitEnv(),
		});
		expect(await s.list("octo", new Set())).toEqual([]);
	});

	/** `k` started reviews written straight into the clone (PRs from `from`). */
	const seed = async (from: number, k: number) =>
		seedStartedReviews(await ensureClone("acme", "widget"), {
			owner: "acme",
			repo: "widget",
			slug: "octo",
			k,
			from,
			base: snap.base,
		});

	/** A cold scan of the Home repo view, its rows PRs 1..3 (CAR-324). */
	const repoView = async (s: StartedReviews) => {
		clearSnapshotCaches();
		gits.mockClear();
		builds = 0;
		const list = await s.list("octo", prs(1, 2, 3), "acme/widget");
		return { list, count: gits.mock.calls.length, built: builds };
	};

	it("a cold repo view counts coverage for its rows alone: as many builds and gits with 4x the started reviews (CAR-324)", async () => {
		await seed(1, 3);
		await seed(1000, 6);
		const small = await repoView(scanner());
		await seed(2000, 18);
		// Cold again: no coverage or summary kept from the first count.
		rmSync(join(cacheDir(), "coverage"), { recursive: true, force: true });
		rmSync(join(cacheDir(), "started"), { recursive: true, force: true });
		const large = await repoView(scanner());
		expect(small.list).toHaveLength(9);
		expect(large.list).toHaveLength(27);
		// Only the rows' three reviews have coverage, and only they are built.
		expect(large.list.filter((r) => r.coverage).map((r) => r.number)).toEqual(
			expect.arrayContaining([1, 2, 3]),
		);
		expect(large.list.filter((r) => r.coverage)).toHaveLength(3);
		expect(small.built).toBe(3);
		expect(large.built).toBe(3);
		expect(large.count).toBe(small.count);
	});

	it("a restart counts no coverage again while no tip moved; a moved tip is counted again (CAR-324)", async () => {
		await seed(1, 3);
		await seed(1000, 24);
		const first = await repoView(scanner());
		expect(first.built).toBe(3);
		// A second server (a restart): nothing in memory, the same refs.
		const again = await repoView(scanner());
		expect(again.built).toBe(0);
		expect(again.list).toEqual(first.list);
		// The for-each-ref alone: summaries are kept too (CAR-367).
		expect(again.count).toBe(1);
		// A review marked elsewhere: its progress tip moved, it alone is counted.
		const [one] = first.list.filter((r) => r.number === 1);
		const store = new RefStore(await ensureClone("acme", "widget"));
		await store.appendEvent(
			`refs/crb/reviews/${one?.id}/reviewers/octo/progress`,
			"crb: one more",
			newEvent("cluster-state", "octo", {
				patchset: "x",
				cluster: "d".repeat(64),
				path: "seed/f1.txt",
				state: "reviewed",
			} as never),
			"octo",
		);
		const moved = await repoView(scanner());
		expect(moved.built).toBe(1);
	});

	/** The git logs since the last mockClear, by the tips each read. */
	const logs = () =>
		gits.mock.calls
			.filter(([, args]) => args.includes("log"))
			.map(([, , opts]) => (opts?.input ?? "").toString().trim().split("\n"));

	/** A Home scan (no coverage) by a new scanner: a restart's first load. */
	const restartScan = async (buildInfo: BuildInfo = BUILD_A) => {
		gits.mockClear();
		const list = await scanner(buildInfo).list("octo", new Set());
		return { list, count: gits.mock.calls.length, logs: logs() };
	};

	it("a restart reads no review history while no tip moved, with 4x the started reviews as with N (CAR-367)", async () => {
		await seed(1, 6);
		const first = await restartScan();
		expect(first.logs).toHaveLength(1);
		const small = await restartScan();
		await seed(100, 18);
		// The 18 new ones are read once; the 6 kept are not read again.
		const grown = await restartScan();
		expect(grown.logs).toHaveLength(1);
		expect(grown.logs[0]).toHaveLength(18 * 2);
		const large = await restartScan();
		expect(small.list).toHaveLength(6);
		expect(large.list).toHaveLength(24);
		// The for-each-ref alone, however many reviews: no git log at all.
		expect(small.logs).toEqual([]);
		expect(large.logs).toEqual([]);
		expect(large.count).toBe(small.count);
		expect(large.count).toBe(1);
		// What the restart shows is what reading the refs shows.
		gits.mockClear();
		const fresh = await scanner({ ...BUILD_A, commit: "unknown" }).list(
			"octo",
			new Set(),
		);
		expect(logs()).toHaveLength(1);
		const byId = (l: StartedReview[]) =>
			[...l].sort((a, b) => a.id.localeCompare(b.id));
		expect(byId(large.list)).toEqual(byId(fresh));
	});

	it("an update keeps the summaries: a restart on the next build reads no history (CAR-367)", async () => {
		await seed(1, 4);
		await restartScan();
		const next = await restartScan({
			version: "9.9.9-rc.2",
			commit: "b".repeat(40),
		});
		expect(next.list).toHaveLength(4);
		expect(next.logs).toEqual([]);
	});

	it("a restart reads again only the review whose tip moved, and shows its new state (CAR-367)", async () => {
		const [one] = await seed(1, 4);
		const before = await restartScan();
		const store = new RefStore(await ensureClone("acme", "widget"));
		const progress = `refs/crb/reviews/${one?.id}/reviewers/octo/progress`;
		await store.appendEvent(
			progress,
			"crb: one more",
			newEvent("cluster-state", "octo", {
				patchset: "x",
				cluster: "d".repeat(64),
				path: "seed/f1.txt",
				state: "reviewed",
			} as never),
			"octo",
		);
		const tip = (await store.tips([progress])).get(progress);
		const moved = await restartScan();
		expect(moved.logs).toHaveLength(1);
		// Its meta and progress tips alone.
		expect(moved.logs[0]).toHaveLength(2);
		expect(moved.logs[0]).toContain(tip);
		const was = before.list.find((r) => r.id === one?.id);
		const now = moved.list.find((r) => r.id === one?.id);
		expect(Date.parse(now?.lastActedAt ?? "")).toBeGreaterThan(
			Date.parse(was?.lastActedAt ?? ""),
		);
		// Kept again: the next restart reads nothing.
		expect((await restartScan()).logs).toEqual([]);
	});

	/** The one summary file the scans wrote, parsed, with a writer back. */
	const summaryFile = () => {
		const dir = join(cacheDir(), "started");
		const [name] = readdirSync(dir).filter((f) => f.endsWith(".json"));
		const path = join(dir, name as string);
		return {
			data: JSON.parse(readFileSync(path, "utf8")),
			write: (value: unknown) => writeFileSync(path, JSON.stringify(value)),
			raw: (text: string) => writeFileSync(path, text),
		};
	};

	it("a summary file that can't be trusted is read fresh from the refs, never believed (principle 2, CAR-367)", async () => {
		const [a, b] = await seed(1, 2);
		const truth = await restartScan();
		const file = summaryFile();
		const original = file.data;
		const id = a?.id as string;
		const entry = original.reviews[id];
		const other = original.reviews[b?.id as string];
		const withEntry = (value: unknown, over: object = {}) => ({
			...original,
			...over,
			reviews: { ...original.reviews, [id]: value },
		});
		// A summary that, believed, would show something the refs don't.
		const lie = {
			...entry,
			review: { ...entry.review, number: 999, head: "e".repeat(40) },
		};
		const cases: [string, () => void][] = [
			["not JSON", () => file.raw("{not json")],
			["an array", () => file.raw("[]")],
			["another version", () => file.write(withEntry(lie, { version: 999 }))],
			[
				"another clone",
				() =>
					file.write(withEntry(lie, { repo: "/elsewhere/acme/widget.git" })),
			],
			[
				"another reviewer",
				() => file.write(withEntry(lie, { slug: "someone-else" })),
			],
			[
				"another meta tip",
				() => file.write(withEntry({ ...lie, metaTip: "e".repeat(40) })),
			],
			[
				"another progress tip",
				() => file.write(withEntry({ ...lie, progressTip: "f".repeat(40) })),
			],
			[
				"another review's summary",
				() => file.write(withEntry({ ...entry, review: other.review })),
			],
			[
				"not started, at tips it was",
				() => file.write(withEntry({ ...entry, review: null })),
			],
			[
				"no summary",
				() => file.write(withEntry({ ...entry, review: undefined })),
			],
			[
				"an empty owner",
				() =>
					file.write(
						withEntry({ ...entry, review: { ...entry.review, owner: "" } }),
					),
			],
			[
				"a repo that isn't a name",
				() =>
					file.write(
						withEntry({ ...entry, review: { ...entry.review, repo: "../x" } }),
					),
			],
			[
				"a pinned head that isn't a string",
				() =>
					file.write(
						withEntry({ ...entry, review: { ...entry.review, pinnedHead: 7 } }),
					),
			],
			[
				"a pinned head that isn't a sha",
				() =>
					file.write(
						withEntry({
							...entry,
							review: { ...entry.review, pinnedHead: "main" },
						}),
					),
			],
			[
				"as-of",
				() =>
					file.write(
						withEntry({
							...entry,
							review: { ...entry.review, asOf: "2020-01-01T00:00:00Z" },
						}),
					),
			],
			[
				"a head that isn't an OID",
				() =>
					file.write(
						withEntry({ ...entry, review: { ...entry.review, head: "main" } }),
					),
			],
			[
				"a number that isn't one",
				() =>
					file.write(
						withEntry({ ...entry, review: { ...entry.review, number: "12" } }),
					),
			],
			[
				"a date that isn't one",
				() =>
					file.write(
						withEntry({
							...entry,
							review: { ...entry.review, lastActedAt: "yesterday" },
						}),
					),
			],
		];
		const byId = (l: StartedReview[]) =>
			[...l].sort((x, y) => x.id.localeCompare(y.id));
		for (const [what, spoil] of cases) {
			spoil();
			const after = await restartScan();
			expect(after.logs, what).toHaveLength(1);
			expect(byId(after.list), what).toEqual(byId(truth.list));
		}
		// Rewritten by the fresh read: the next restart trusts it again.
		expect((await restartScan()).logs).toEqual([]);
	});

	it("a review that isn't started is never kept: each restart reads it again, so a kept 'not started' can't hide one (CAR-367)", async () => {
		await seed(1, 2);
		// A progress ref with no patch set: not started.
		const id = await reviews.findOrCreateReview(PR, "octo");
		const store = new RefStore(await ensureClone("acme", "widget"));
		await store.appendEvent(
			`refs/crb/reviews/${id}/reviewers/octo/progress`,
			"crb: a mark with no patch set",
			newEvent("cluster-state", "octo", {
				patchset: "x",
				cluster: "d".repeat(64),
				path: "seed/f1.txt",
				state: "reviewed",
			} as never),
			"octo",
		);
		const refs = [
			`refs/crb/reviews/${id}/meta`,
			`refs/crb/reviews/${id}/reviewers/octo/progress`,
		];
		const tips = [...(await store.tips(refs)).values()];
		expect((await restartScan()).list).toHaveLength(2);
		const again = await restartScan();
		expect(again.list).toHaveLength(2);
		// Its tips alone: the two started ones are kept.
		expect(again.logs).toHaveLength(1);
		expect([...(again.logs[0] ?? [])].sort()).toEqual([...tips].sort());
		expect(Object.keys(summaryFile().data.reviews)).not.toContain(id);
	});

	it("a broken history is never kept: each restart reads it again (CAR-367)", async () => {
		const repo = await ensureClone("acme", "widget");
		const git = (args: string[], input?: string) =>
			execFileSync("git", args, {
				cwd: repo,
				input,
				encoding: "utf8",
				env: testGitEnv(),
			}).trim();
		const tree = git(["hash-object", "-w", "-t", "tree", "/dev/null"]);
		const broken = git(
			["hash-object", "-w", "-t", "commit", "--stdin"],
			`tree ${tree}\nparent ${"1".repeat(40)}\nauthor octo <octo@crb> 0 +0000\ncommitter crb <crb@crb> 0 +0000\n\ncrb: x\n`,
		);
		const id = "0".repeat(26);
		git([
			"update-ref",
			`refs/crb/reviews/${id}/reviewers/octo/progress`,
			broken,
		]);
		git(["update-ref", `refs/crb/reviews/${id}/meta`, broken]);
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			expect((await restartScan()).logs).toHaveLength(1);
			const again = await restartScan();
			expect(again.list).toEqual([]);
			expect(again.logs).toHaveLength(1);
			// Its tips alone (meta and progress are the same commit here).
			expect(again.logs[0]).toEqual([broken]);
		} finally {
			errors.mockRestore();
		}
	});

	it("a kept summary other code made is corrected by the fold that counts its row, with no more git (principle 2, CAR-367)", async () => {
		await seed(1, 3);
		const truth = await repoView(scanner());
		const real = truth.list.find((r) => r.number === 1);
		// The gits of an update's first repo view, with no lie on disk.
		rmSync(join(cacheDir(), "coverage"), { recursive: true, force: true });
		const control = await repoView(scanner());
		const file = summaryFile();
		const entry = file.data.reviews[real?.id as string];
		// What another derivation might have said at the same tips: the PR's
		// new head (hiding Home's "head moved") and another last action.
		file.write({
			...file.data,
			reviews: {
				...file.data.reviews,
				[real?.id as string]: {
					...entry,
					review: {
						...entry.review,
						head: "e".repeat(40),
						lastActedAt: "2001-01-01T00:00:00.000Z",
					},
				},
			},
		});
		// An update: coverage counted again, so the rows' events are folded.
		rmSync(join(cacheDir(), "coverage"), { recursive: true, force: true });
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const after = await repoView(scanner());
			const row = after.list.find((r) => r.number === 1);
			expect(row?.head).toBe(real?.head);
			expect(row?.lastActedAt).toBe(real?.lastActedAt);
			expect(row?.coverage).toEqual(real?.coverage);
			// As many gits as with no lie: the check reads nothing more.
			expect(after.count).toBe(control.count);
		} finally {
			errors.mockRestore();
		}
		// Kept corrected: a Home scan of the next restart reads the truth.
		const next = await restartScan();
		expect(next.logs).toEqual([]);
		expect(next.list.find((r) => r.number === 1)?.head).toBe(real?.head);
	});

	it("a summary another build kept, beside this build's counted coverage, is a miss: the row shows the head its fold chose (principle 2, CAR-367)", async () => {
		await seed(1, 3);
		const truth = await repoView(scanner());
		const real = truth.list.find((r) => r.number === 1);
		// Another build on the same cache (a rollback, a branch instance)
		// summarized the same tips another way, after this build counted.
		const file = summaryFile();
		const entry = file.data.reviews[real?.id as string];
		file.write({
			...file.data,
			reviews: {
				...file.data.reviews,
				[real?.id as string]: {
					...entry,
					review: { ...entry.review, head: "e".repeat(40) },
				},
			},
		});
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			// A restart of this build: its coverage file holds these tips.
			const after = await repoView(scanner());
			const row = after.list.find((r) => r.number === 1);
			expect(row?.head).toBe(real?.head);
			expect(row?.coverage).toEqual(real?.coverage);
			// Only that row is counted again; the others' hits stand.
			expect(after.built).toBe(1);
		} finally {
			errors.mockRestore();
		}
		const next = await restartScan();
		expect(next.list.find((r) => r.number === 1)?.head).toBe(real?.head);
	});

	it("a quiet clone's summary file outlives 30 days of restarts while other clones write theirs (CAR-367)", async () => {
		await seed(1, 3);
		const quiet = await ensureClone("acme", "widget");
		await restartScan();
		const dir = join(cacheDir(), "started");
		const [mine] = readdirSync(dir);
		const path = join(dir, mine as string);
		const busy = await ensureRepoInit("acme", "busy");
		execFileSync("git", ["fetch", "--quiet", quiet, "HEAD"], {
			cwd: busy,
			env: testGitEnv(),
		});
		const day = 24 * 60 * 60;
		for (let d = 0; d < 30; d++) {
			// A day passes for the quiet clone's file...
			const { mtimeMs } = statSync(path);
			const aged = mtimeMs / 1000 - day;
			utimesSync(path, aged, aged);
			// ...and another clone starts a review: its file is written, and
			// the first write of a server prunes.
			seedStartedReviews(busy, {
				owner: "acme",
				repo: "busy",
				slug: "octo",
				k: 1,
				from: 100 + d,
				base: snap.base,
			});
			gits.mockClear();
			await scanner().list("octo", new Set());
			const quietLogs = gits.mock.calls.filter(
				([cwd, args]) => cwd === quiet && args.includes("log"),
			);
			expect(quietLogs, `day ${d + 1}`).toEqual([]);
		}
		expect(readdirSync(dir)).toContain(mine);
	});

	it("a build its commit doesn't name neither reads nor keeps summaries (CAR-367)", async () => {
		await seed(1, 2);
		for (const commit of [`${"a".repeat(40)}-dirty`, "unknown"]) {
			const dev = { ...BUILD_A, commit };
			expect((await restartScan(dev)).logs, commit).toHaveLength(1);
			expect((await restartScan(dev)).logs, commit).toHaveLength(1);
		}
		expect(readdirSync(cacheDir())).not.toContain("started");
	});

	/** The one coverage file the scans wrote, parsed, with a writer back. */
	const coverageFile = () => {
		const dir = join(cacheDir(), "coverage");
		const [name] = readdirSync(dir).filter((f) => f.endsWith(".json"));
		const path = join(dir, name as string);
		return {
			data: JSON.parse(readFileSync(path, "utf8")),
			write: (value: unknown) => writeFileSync(path, JSON.stringify(value)),
			raw: (text: string) => writeFileSync(path, text),
		};
	};

	it("a coverage file that can't be trusted is counted again, never believed (principle 2, CAR-324)", async () => {
		await startMany(1, 1);
		const truth = await repoView(scanner());
		const [review] = truth.list;
		const real = review?.coverage;
		expect(real?.done).toBeGreaterThan(0);
		const file = coverageFile();
		expect(file.data.version).toBe(buildKey(BUILD_A));
		const entry = file.data.reviews[review?.id as string];
		const tampered = (reviewsField: unknown, over: object = {}) => ({
			...file.data,
			...over,
			reviews: reviewsField,
		});
		const inflated = { ...entry.coverage, done: entry.coverage.total };
		const cases: [string, () => void][] = [
			["not JSON", () => file.raw("{not json")],
			[
				"another version",
				() =>
					file.write(
						tampered(
							{ [review?.id as string]: { ...entry, coverage: inflated } },
							{
								version: buildKey({ ...BUILD_A, commit: "b".repeat(40) }),
							},
						),
					),
			],
			[
				"another clone",
				() =>
					file.write(
						tampered(
							{ [review?.id as string]: { ...entry, coverage: inflated } },
							{ repo: "/elsewhere/acme/widget.git" },
						),
					),
			],
			[
				"done over total",
				() =>
					file.write(
						tampered({
							[review?.id as string]: {
								...entry,
								coverage: { ...entry.coverage, done: entry.coverage.total + 1 },
							},
						}),
					),
			],
			[
				"another reviewer",
				() =>
					file.write(
						tampered(
							{ [review?.id as string]: { ...entry, coverage: inflated } },
							{ slug: "someone-else" },
						),
					),
			],
			[
				"another meta tip",
				() =>
					file.write(
						tampered({
							[review?.id as string]: {
								...entry,
								metaTip: "e".repeat(40),
								coverage: inflated,
							},
						}),
					),
			],
			[
				"a tip that isn't an OID",
				() =>
					file.write(
						tampered({
							[review?.id as string]: {
								...entry,
								progressTip: ` ${entry.progressTip}`,
								coverage: inflated,
							},
						}),
					),
			],
			[
				"an unknown unit",
				() =>
					file.write(
						tampered({
							[review?.id as string]: {
								...entry,
								coverage: { ...inflated, unit: "hunks" },
							},
						}),
					),
			],
			[
				"another progress tip",
				() =>
					file.write(
						tampered({
							[review?.id as string]: {
								...entry,
								progressTip: "f".repeat(40),
								coverage: inflated,
							},
						}),
					),
			],
		];
		for (const [what, spoil] of cases) {
			spoil();
			const after = await repoView(scanner());
			expect(after.built, what).toBe(1);
			expect(after.list[0]?.coverage, what).toEqual(real);
		}
		// Rewritten by the recount: the next restart trusts it again.
		expect((await repoView(scanner())).built).toBe(0);
	});

	it("coverage counted by another build is never read: each build keeps its own file (CAR-324)", async () => {
		await startMany(1, 1);
		const a = await repoView(scanner());
		expect(a.built).toBe(1);
		// The next RC, or a branch instance on the same cache: counted again.
		const other = { version: "9.9.9-rc.2", commit: "b".repeat(40) };
		const b = await repoView(scanner(other));
		expect(b.built).toBe(1);
		expect(b.list).toEqual(a.list);
		// Neither overwrote the other's file.
		const files = readdirSync(join(cacheDir(), "coverage"));
		expect(files.filter((f) => f.endsWith(".json"))).toHaveLength(2);
		expect((await repoView(scanner())).built).toBe(0);
		expect((await repoView(scanner(other))).built).toBe(0);
	});

	it("a build its commit doesn't name (dirty tree, no git) neither reads nor keeps coverage (CAR-324)", async () => {
		await startMany(1, 1);
		await repoView(scanner());
		for (const commit of [`${"a".repeat(40)}-dirty`, "unknown"]) {
			const dev = { ...BUILD_A, commit };
			const first = await repoView(scanner(dev));
			expect(first.built, commit).toBe(1);
			expect((await repoView(scanner(dev))).built, commit).toBe(1);
		}
		// Only the clean build's file.
		const files = readdirSync(join(cacheDir(), "coverage"));
		expect(files).toHaveLength(1);
	});

	it("coverage files and crashed temp files not written for two weeks are deleted on the first write (CAR-324)", async () => {
		await startMany(1, 1);
		const dir = join(cacheDir(), "coverage");
		mkdirSync(dir, { recursive: true });
		const old = Date.now() / 1000 - 15 * 24 * 60 * 60;
		const stale = join(dir, `${"0".repeat(64)}.json`);
		const crashed = join(dir, `${"1".repeat(64)}.json.x.tmp`);
		const recent = join(dir, `${"2".repeat(64)}.json`);
		for (const f of [stale, crashed, recent]) writeFileSync(f, "{}");
		utimesSync(stale, old, old);
		utimesSync(crashed, old, old);
		await repoView(scanner());
		const left = readdirSync(dir);
		expect(left).toContain(`${"2".repeat(64)}.json`);
		expect(left).not.toContain(`${"0".repeat(64)}.json`);
		expect(left).not.toContain(`${"1".repeat(64)}.json.x.tmp`);
		expect(left).toHaveLength(2);
	});

	it("scans side by side count each review once, at most four builds at a time (CAR-324)", async () => {
		await seed(1, 8);
		let running = 0;
		let most = 0;
		let started = 0;
		const gate: (() => void)[] = [];
		const s = gitless(async () => {
			started++;
			running++;
			most = Math.max(most, running);
			await new Promise<void>((go) => gate.push(go));
			running--;
			return snap;
		});
		const want = prs(1, 2, 3, 4, 5, 6, 7, 8);
		const one = s.list("octo", want, "acme/widget");
		const two = s.list("octo", want, "acme/widget");
		// Let the builds through as they come, one at a time.
		while (started < 8 || gate.length > 0) {
			const go = gate.shift();
			if (go) go();
			await new Promise((r) => setImmediate(r));
		}
		const [a, b] = await Promise.all([one, two]);
		expect(started).toBe(8);
		expect(most).toBeLessThanOrEqual(4);
		expect(a.filter((r) => r.coverage)).toHaveLength(8);
		expect(b).toEqual(a);
	});

	it("the MCP door counts coverage only for the reviews it asks, after a list without (CAR-324)", async () => {
		await seed(1, 2);
		await seed(1000, 12);
		const s = scanner();
		const listed = await s.list("octo", new Set());
		expect(listed.every((r) => !("coverage" in r))).toBe(true);
		expect(builds).toBe(0);
		const picked = listed.filter((r) => r.number <= 2);
		gits.mockClear();
		const coverage = await s.coverage("octo", picked);
		expect([...coverage.keys()].sort()).toEqual(picked.map((r) => r.id).sort());
		expect([...coverage.values()].every((c) => c !== null)).toBe(true);
		expect(builds).toBe(2);
		// One git log of the two progress tips; the builds' own gits beside.
		const logs = gits.mock.calls.filter((c) => c[1]?.includes("log"));
		expect(logs).toHaveLength(1);
		// A restart: from disk, no build.
		const cold = scanner();
		await cold.list("octo", new Set());
		builds = 0;
		expect(await cold.coverage("octo", picked)).toEqual(coverage);
		expect(builds).toBe(0);
	});

	it("a reviewer who acted nowhere started nothing", async () => {
		expect(await new StartedReviews().list("nobody")).toEqual([]);
	});
});
