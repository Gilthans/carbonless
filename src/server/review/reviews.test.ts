import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { createDiffFixture } from "../../../test/diff-fixture.js";
import {
	createBareRepo,
	GIT_TEST_TIMEOUTS,
	type GitFixture,
	testGitEnv,
} from "../../../test/git-fixture.js";
import { countSpawns } from "../../../test/spawn-count.js";
import { orderedRows } from "../../shared/displayOrder.js";
import {
	fileLayout,
	type LayoutEdit,
	type LayoutRow,
} from "../../shared/layout.js";
import { sinceMarkKey } from "../../shared/pieces.js";
import type { Cluster, Snapshot, StateChange } from "../../shared/types.js";
import { closeCatFiles } from "../catFile.js";
import { buildSnapshot } from "../diff/snapshot.js";
import { runGit } from "../git.js";
import { convertProgress } from "./compact.js";
import { buildReviewView } from "./coverage.js";
import { newEvent, parseEventLines } from "./events.js";
import { clusterStates, foldProgress, type ProgressState } from "./fold.js";
import { refStamp } from "./refStamp.js";
import { RefStore } from "./refStore.js";
import {
	findReviewById,
	InvalidChangeError,
	LayoutRefusedError,
	listReviews,
	MAX_SUBJECT,
	type PatchsetStart,
	prKey,
	ReadOnlyPatchsetError,
	RefusedChangeError,
	type ReviewPr,
	ReviewService,
	rememberReviewClone,
	StaleSnapshotError,
	subjectOf,
	UnknownClusterError,
} from "./reviews.js";

/** Snapshots a test built beside `snap` and `otherSnap`, for statesOf. */
const extraSnaps: Snapshot[] = [];

/**
 * The cluster states `progress` holds on `snapshot` (default: the latest
 * patch set's, among the snapshots the tests built).
 */
function statesOf(progress: ProgressState, snapshot?: Snapshot) {
	const target =
		snapshot ??
		[snap, otherSnap, ...extraSnaps].find(
			(s) => s.revision === progress.patchset?.revision,
		);
	return target ? clusterStates(progress, target) : new Map();
}

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const pr: ReviewPr = {
	owner: "Acme",
	repo: "Widgets",
	number: 42,
	url: "https://github.com/Acme/Widgets/pull/42",
	baseBranch: "main",
	headBranch: "feature",
	headRepo: "Acme/Widgets",
};

let fixture: GitFixture;
/** Same tree and parent as the PR head, different commit: a force-push. */
let rewrittenHead: string;
/** Same tree again, on top of the rewritten head: a third distinct head. */
let thirdHead: string;
let repo: string;
let cleanup: () => void;
let store: RefStore;
let svc: ReviewService;
let snap: Snapshot;
let otherSnap: Snapshot;
let k1: string;
let k2: string;
let id: string;

const fixtureGit = (...args: string[]) =>
	execFileSync("git", args, {
		cwd: fixture.path,
		encoding: "utf8",
		env: testGitEnv(),
	}).trim();

beforeAll(() => {
	fixture = createDiffFixture();
	const head = fixture.shas[1] as string;
	rewrittenHead = fixtureGit(
		"commit-tree",
		`${head}^{tree}`,
		"-p",
		fixture.shas[0] as string,
		"-m",
		"head, rebased",
	);
	fixtureGit("branch", "rewritten", rewrittenHead);
	thirdHead = fixtureGit(
		"commit-tree",
		`${head}^{tree}`,
		"-p",
		rewrittenHead,
		"-m",
		"head, rebased again",
	);
	fixtureGit("branch", "third", thirdHead);
});
afterAll(() => fixture.cleanup());

beforeEach(async () => {
	({ path: repo, cleanup } = createBareRepo());
	await runGit(repo, [
		"fetch",
		"--quiet",
		fixture.path,
		"main:refs/heads/main",
		"rewritten:refs/heads/rewritten",
		"third:refs/heads/third",
	]);
	store = new RefStore(repo);
	svc = new ReviewService(store);
	snap = await buildSnapshot(
		repo,
		fixture.shas[0] as string,
		fixture.shas[1] as string,
	);
	otherSnap = await buildSnapshot(
		repo,
		fixture.shas[0] as string,
		rewrittenHead,
	);
	const keys = snap.files.flatMap((f) => f.clusters.map((c) => c.key));
	[k1, k2] = keys as [string, string];
	id = await svc.findOrCreateReview(pr, "dan");
});
afterEach(() => cleanup());

const progressRef = (slug = "dan") =>
	`refs/crb/reviews/${id}/reviewers/${slug}/progress`;

describe("findOrCreateReview", () => {
	it("creates meta and lookup refs for a new PR", async () => {
		expect(id).toMatch(/^[0-9a-hjkmnp-tv-z]{26}$/);
		const hash = createHash("sha256").update("acme/widgets#42").digest("hex");
		const blob = await runGit(repo, [
			"cat-file",
			"blob",
			`refs/crb/lookup/github-pr/${hash}`,
		]);
		expect(blob.trim()).toBe(id);
		const [created] = await store.readEvents(`refs/crb/reviews/${id}/meta`);
		expect(created).toMatchObject({
			type: "review-created",
			by: "human",
			actor: "dan",
			source: "github-pr",
			key: "acme/widgets#42",
			pr,
		});
	});

	it("finds the same review for the same PR, ignoring owner/repo case", async () => {
		const again = await svc.findOrCreateReview(
			{ ...pr, owner: "ACME", repo: "widgets" },
			"eve",
		);
		expect(again).toBe(id);
		expect(await store.readEvents(`refs/crb/reviews/${id}/meta`)).toHaveLength(
			1,
		);
		expect(await svc.findOrCreateReview({ ...pr, number: 43 }, "dan")).not.toBe(
			id,
		);
	});

	it("keeps a review as of a cutoff apart from the PR's own, under its own key", async () => {
		const cutoff = "2026-09-15T11:35:52Z";
		expect(await svc.findReview(pr, { asOf: cutoff })).toBeNull();
		const asOf = await svc.findOrCreateReview(pr, "dan", { asOf: cutoff });
		expect(asOf).not.toBe(id);
		expect(await svc.findOrCreateReview(pr, "dan", { asOf: cutoff })).toBe(
			asOf,
		);
		expect(await svc.findReview(pr, { asOf: cutoff })).toBe(asOf);
		expect(await svc.findReview(pr)).toBe(id);
		const key = `acme/widgets#42@${cutoff}`;
		const hash = createHash("sha256").update(key).digest("hex");
		const blob = await runGit(repo, [
			"cat-file",
			"blob",
			`refs/crb/lookup/github-pr/${hash}`,
		]);
		expect(blob.trim()).toBe(asOf);
		const [created] = await store.readEvents(`refs/crb/reviews/${asOf}/meta`);
		expect(created).toMatchObject({ key, details: { asOf: cutoff } });
		// Progress on one never shows on the other.
		await svc.recordStates(asOf, "dan", snap, [{ key: k1, state: "reviewed" }]);
		expect((await svc.getProgress(id, "dan")).patchset).toBeNull();
		expect((await svc.getProgress(asOf, "dan")).patchset).not.toBeNull();
	});

	it("keeps a review pinned on a head apart from the PR's own and as-of ones, under its own key", async () => {
		const head = "c".repeat(40);
		const cutoff = "2026-09-15T11:35:52Z";
		expect(await svc.findReview(pr, { head })).toBeNull();
		const pinned = await svc.findOrCreateReview(pr, "dan", { head });
		expect(pinned).not.toBe(id);
		expect(await svc.findOrCreateReview(pr, "dan", { head })).toBe(pinned);
		expect(await svc.findReview(pr, { head })).toBe(pinned);
		// The PR's own review is found unchanged; another head is another review.
		expect(await svc.findReview(pr)).toBe(id);
		expect(await svc.findReview(pr, { head: "d".repeat(40) })).toBeNull();
		expect(await svc.findReview(pr, { asOf: cutoff })).toBeNull();
		const key = `acme/widgets#42^${head}`;
		expect(prKey(pr, { head })).toBe(key);
		const hash = createHash("sha256").update(key).digest("hex");
		const blob = await runGit(repo, [
			"cat-file",
			"blob",
			`refs/crb/lookup/github-pr/${hash}`,
		]);
		expect(blob.trim()).toBe(pinned);
		const [created] = await store.readEvents(`refs/crb/reviews/${pinned}/meta`);
		expect(created).toMatchObject({ key, details: { head } });
		expect(created?.details).not.toHaveProperty("asOf");
		await svc.recordStates(pinned, "dan", snap, [
			{ key: k1, state: "reviewed" },
		]);
		expect((await svc.getProgress(id, "dan")).patchset).toBeNull();
		expect((await svc.getProgress(pinned, "dan")).patchset).not.toBeNull();
	});

	it("two concurrent openings of a new PR agree on one review", async () => {
		const other = { ...pr, number: 7 };
		const ids = await Promise.all(
			Array.from({ length: 4 }, () => svc.findOrCreateReview(other, "dan")),
		);
		expect(new Set(ids).size).toBe(1);
		const metas = await runGit(repo, [
			"for-each-ref",
			"--format=%(refname)",
			"refs/crb/reviews/*/meta",
		]);
		expect(metas.trim().split("\n")).toHaveLength(2);
	});

	it("rejects an invalid actor slug", async () => {
		await expect(
			svc.findOrCreateReview({ ...pr, number: 9 }, "Dan"),
		).rejects.toThrow(/slug/);
	});
});

describe("a preset's tag (CAR-334)", () => {
	const tag = { preset: "x@1234567" };

	it("is on every event a tagged write writes, and the fold is the same without it", async () => {
		await svc.recordStates(
			id,
			"dan",
			snap,
			[
				{ key: k1, state: "reviewed" },
				{ key: k2, state: "unreviewed", reviewedLines: [[0, 1]] },
			],
			undefined,
			{ details: tag },
		);
		const events = await svc.progressEvents(id, "dan");
		expect(events.map((e) => e.type)).toEqual([
			"patchset-started",
			"line-marks",
		]);
		for (const e of events) {
			expect(e.details).toEqual(tag);
			expect(e.by).toBe("human");
		}
		const tagged = await svc.getProgress(id, "dan");
		const id2 = await svc.findOrCreateReview({ ...pr, number: 43 }, "dan");
		await svc.recordStates(id2, "dan", snap, [
			{ key: k1, state: "reviewed" },
			{ key: k2, state: "unreviewed", reviewedLines: [[0, 1]] },
		]);
		const plain = await svc.getProgress(id2, "dan");
		expect(buildReviewView(snap, tagged).files).toEqual(
			buildReviewView(snap, plain).files,
		);
		expect((await svc.progressEvents(id2, "dan"))[0]?.details).toBeUndefined();
	});

	it("tags a patch set start and its carries", async () => {
		await svc.ensurePatchset(
			id,
			"dan",
			snap,
			{
				since: null,
				shape: null,
				baseBranch: null,
				interdiff: null,
				carried: [],
			},
			{ details: { ...tag, presetPatchsets: 2 } },
		);
		const [start] = await svc.progressEvents(id, "dan");
		expect(start).toMatchObject({
			type: "patchset-started",
			details: { preset: "x@1234567", presetPatchsets: 2 },
		});
	});
});

describe("Reset to preset's storage (CAR-334)", () => {
	const refsOf = async (reviewId: string) =>
		(
			await runGit(repo, [
				"for-each-ref",
				"--format=%(objectname) %(refname)",
				`refs/crb/reviews/${reviewId}`,
			])
		).trim();

	it("starts a new review with the old one's agent threads and glossary, by OID; the old one stays byte for byte", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		const commit = (
			await runGit(repo, ["commit-tree", `${snap.head}^{tree}`, "-m", "t"], {
				env: {
					GIT_AUTHOR_NAME: "t",
					GIT_AUTHOR_EMAIL: "t@t",
					GIT_COMMITTER_NAME: "t",
					GIT_COMMITTER_EMAIL: "t@t",
				},
			})
		).trim();
		await runGit(repo, [
			"update-ref",
			`refs/crb/reviews/${id}/reviewers/dan/agent/threads`,
			commit,
		]);
		await runGit(repo, [
			"update-ref",
			`refs/crb/reviews/${id}/reviewers/bob/glossary`,
			commit,
		]);
		const before = await refsOf(id);
		const fresh = await svc.startResetReview(pr, "dan", id, {
			preset: "x@1234567",
		});
		expect(await refsOf(id)).toBe(before);
		const added = (await refsOf(fresh)).split("\n").map((l) => l.split(" "));
		expect(added.map(([, ref]) => ref?.replace(fresh, "NEW")).sort()).toEqual([
			"refs/crb/reviews/NEW/meta",
			"refs/crb/reviews/NEW/reviewers/bob/glossary",
			"refs/crb/reviews/NEW/reviewers/dan/agent/threads",
		]);
		for (const [oid, ref] of added) {
			if (!ref?.endsWith("/meta")) expect(oid).toBe(commit);
		}
		// The lookup still names the old review.
		expect(await svc.findReview(pr)).toBe(id);
		const [meta] = await new RefStore(repo).readEvents(
			`refs/crb/reviews/${fresh}/meta`,
		);
		expect(meta?.details).toEqual({ resetFrom: id, preset: "x@1234567" });
	});

	it("moves the lookup with compare-and-swap; a stale move moves nothing and names the winner", async () => {
		const a = await svc.startResetReview(pr, "dan", id, { preset: "x@1" });
		const b = await svc.startResetReview(pr, "dan", id, { preset: "x@1" });
		expect(await svc.moveLookup(pr, id, a)).toBe("moved");
		expect(await svc.findReview(pr)).toBe(a);
		expect(await svc.moveLookup(pr, id, b)).toEqual({ winner: a });
		expect(await svc.findReview(pr)).toBe(a);
		const stamp = await refStamp(repo);
		await svc.dropReview(b);
		expect(await refsOf(b)).toBe("");
		// Stamped: Home's listing sees the refs moved (S6).
		expect(await refStamp(repo)).not.toBe(stamp);
		expect(await svc.hasReview(b)).toBe(false);
		expect(await svc.hasReview(a)).toBe(true);
	});
});

describe("recordStates", () => {
	it("first state starts patch set 1 and pins its head", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		expect(
			await runGit(repo, [
				"rev-parse",
				`refs/crb/reviews/${id}/reviewers/dan/patchsets/1`,
			]),
		).toBe(`${snap.head}\n`);
		const progress = await svc.getProgress(id, "dan");
		expect(progress.patchset).toMatchObject({
			number: 1,
			revision: snap.revision,
			mergeBase: snap.base,
			head: snap.head,
			since: null,
			shape: null,
		});
		expect(progress.patchsets).toEqual([progress.patchset]);
		expect(statesOf(progress).get(k1)).toEqual({ state: "reviewed" });
	});

	it("writes a call's changes as one commit with a readable summary", async () => {
		const pathOf = (key: string) =>
			snap.files.find((f) => f.clusters.some((c) => c.key === key))?.path;
		await svc.recordStates(id, "dan", snap, [
			{ key: k1, state: "reviewed" },
			{ key: k2, state: "crossed-off", reason: "generated" },
		]);
		const log = async () =>
			(await runGit(repo, ["log", "--format=%s", progressRef()]))
				.trim()
				.split("\n");
		// The start, then both marks together.
		expect(await log()).toHaveLength(2);
		const where = pathOf(k1) === pathOf(k2) ? pathOf(k1) : "2 files";
		expect((await log())[0]).toBe(
			`crb: reviewed 1 cluster, crossed off 1 cluster in ${where}`,
		);
		expect((await log())[1]).toContain("crb: started PS1");
	});

	it("a write's subject counts alike parts, partial marks without line counts, capped", () => {
		const reviewed = { verb: "reviewed", clusters: true };
		const partial = (n: number) => ({
			verb: "marked lines of",
			clusters: true,
			alone: `marked ${n} of 9 lines of 1 cluster`,
		});
		expect(subjectOf([partial(3)], ["a.ts"])).toBe(
			"crb: marked 3 of 9 lines of 1 cluster in a.ts",
		);
		expect(
			subjectOf([reviewed, partial(3), reviewed, partial(4)], ["a.ts", "b.ts"]),
		).toBe("crb: reviewed 2 clusters, marked lines of 2 clusters in 2 files");
		const long = subjectOf([reviewed], [`${"d/".repeat(200)}x.ts`]);
		expect(long).toHaveLength(MAX_SUBJECT);
		expect(long.endsWith("…")).toBe(true);
		expect(long.startsWith("crb: reviewed 1 cluster in d/d/")).toBe(true);
	});

	it("a reset of several clusters lands whole: no reader sees it half done", async () => {
		await svc.recordStates(id, "dan", snap, [
			{ key: k1, state: "reviewed" },
			{ key: k2, state: "reviewed" },
		]);
		const before = (await runGit(repo, ["rev-parse", progressRef()])).trim();
		await svc.recordStates(id, "dan", snap, [
			{ key: k1, state: "unreviewed" },
			{ key: k2, state: "unreviewed" },
		]);
		// One commit on top: the ref never pointed at k1 reset and k2 still
		// reviewed (CAR-215: a reload read between two commits saw that).
		const after = (await runGit(repo, ["rev-parse", progressRef()])).trim();
		expect((await runGit(repo, ["rev-parse", `${after}^`])).trim()).toBe(
			before,
		);
		const states = statesOf(
			foldProgress(
				await store.readEvents(progressRef()),
				new Map([[snap.revision, snap]]),
			),
		);
		expect(states.get(k1)?.state).toBe("unreviewed");
		expect(states.get(k2)?.state).toBe("unreviewed");
		expect(
			(await runGit(repo, ["log", "-1", "--format=%s", progressRef()])).trim(),
		).toMatch(/^crb: reset 2 clusters in /);
	});

	it("returns the updated progress and appends to an existing patch set", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		const progress = await svc.recordStates(id, "dan", snap, [
			{ key: k1, state: "unreviewed" },
			{ key: k2, state: "reviewed" },
		]);
		expect(statesOf(progress).get(k1)?.state).toBe("unreviewed");
		expect(statesOf(progress).get(k2)?.state).toBe("reviewed");
		const events = await store.readEvents(progressRef());
		expect(events.filter((e) => e.type === "patchset-started")).toHaveLength(1);
	});

	it("a reset after a backward clock step still wins over the earlier state", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k2, state: "reviewed" }]);
		// A "reviewed" stamped a minute ahead, as if the clock then stepped back.
		const future = newEvent(
			"cluster-state",
			"dan",
			{ patchset: snap.revision, cluster: k1, path: "x", state: "reviewed" },
			"human",
			Date.now() + 60_000,
		);
		await store.appendEvent(progressRef(), "crb: future", future, "dan");
		expect(statesOf(await svc.getProgress(id, "dan")).get(k1)?.state).toBe(
			"reviewed",
		);
		const progress = await svc.recordStates(id, "dan", snap, [
			{ key: k1, state: "unreviewed" },
		]);
		expect(statesOf(progress).get(k1)?.state).toBe("unreviewed");
		const events = await store.readEvents(progressRef());
		expect(events.at(-1)?.ts).toBeGreaterThan(future.ts);
	});

	it("several changes to one cluster in one batch resolve to the last", async () => {
		const ch: StateChange[] = [
			{ key: k1, state: "reviewed" },
			{ key: k1, state: "unreviewed" },
			{ key: k1, state: "crossed-off", reason: "generated" },
			{ key: k1, state: "reviewed" },
			{ key: k1, state: "unreviewed" },
		];
		const progress = await svc.recordStates(id, "dan", snap, ch);
		expect(statesOf(progress).get(k1)?.state).toBe("unreviewed");
		const ts = (await store.readEvents(progressRef())).map((e) => e.ts);
		expect(ts).toEqual([...ts].sort((a, b) => a - b));
		expect(new Set(ts).size).toBe(ts.length);
	});

	it("rejects unknown cluster keys", async () => {
		await expect(
			svc.recordStates(id, "dan", snap, [
				{ key: k1, state: "reviewed" },
				{ key: "ghost", state: "reviewed" },
				{ key: "ghost2", state: "reviewed" },
			]),
		).rejects.toMatchObject({
			constructor: UnknownClusterError,
			keys: ["ghost", "ghost2"],
		});
		expect(await store.tip(progressRef())).toBeNull();
	});

	describe("partial marks", () => {
		/** A cluster of two lines (a line changed), and its file. */
		const big = () => {
			for (const f of snap.files) {
				const c = f.clusters.find((c) => c.kind === "lines" && c.lines === 2);
				if (c) return { c, path: f.path };
			}
			throw new Error("the fixture has no cluster of 2 lines");
		};
		const lastCommit = async () => {
			const message = await runGit(repo, [
				"log",
				"-1",
				"--format=%B",
				progressRef(),
			]);
			return parseEventLines(message);
		};

		it("a piece writes one commit of line marks: the cluster's lines, by real number; the view shows it partly marked", async () => {
			const { c, path } = big();
			const progress = await svc.recordStates(id, "dan", snap, [
				{ key: c.key, state: "unreviewed", reviewedLines: [[1, 2]] },
			]);
			expect(statesOf(progress).get(c.key)).toEqual({
				state: "unreviewed",
				lines: [[1, 2]],
			});
			// Its line 0 (the removed one) unreviewed, line 1 (the added) reviewed.
			expect(await lastCommit()).toMatchObject([
				{
					type: "line-marks",
					by: "human",
					patchset: snap.revision,
					files: [
						{
							path,
							marks: expect.arrayContaining([
								{ state: "unreviewed", old: [[c.oldStart, c.oldStart + 1]] },
								{ state: "reviewed", new: [[c.newStart, c.newStart + 1]] },
							]),
						},
					],
				},
			]);
			const subject = await runGit(repo, [
				"log",
				"-1",
				"--format=%s",
				progressRef(),
			]);
			expect(subject.trim()).toBe(
				`crb: marked 1 of 2 lines of 1 cluster in ${path}`,
			);
			const view = buildReviewView(snap, progress);
			const shown = view.files
				.flatMap((f) => f.clusters)
				.find((x) => x.key === c.key);
			expect(shown).toMatchObject({
				state: "unreviewed",
				reviewedLines: [[1, 2]],
			});
		});

		it("all lines reviewed, or all crossed off, reads as the whole mark", async () => {
			const { c } = big();
			let progress = await svc.recordStates(id, "dan", snap, [
				{ key: c.key, state: "unreviewed", reviewedLines: [[0, 2]] },
			]);
			expect(statesOf(progress).get(c.key)).toEqual({ state: "reviewed" });
			progress = await svc.recordStates(id, "dan", snap, [
				{ key: c.key, state: "unreviewed", crossedLines: [[0, 2]] },
			]);
			expect(statesOf(progress).get(c.key)).toEqual({ state: "crossed-off" });
			progress = await svc.recordStates(id, "dan", snap, [
				{ key: c.key, state: "unreviewed", reviewedLines: [] },
			]);
			expect(statesOf(progress).get(c.key)).toEqual({ state: "unreviewed" });
		});

		it("a piece crossed off next to one reviewed: done, counted reviewed with its crossed line", async () => {
			const { c } = big();
			const progress = await svc.recordStates(id, "dan", snap, [
				{
					key: c.key,
					state: "unreviewed",
					reviewedLines: [[0, 1]],
					crossedLines: [[1, 2]],
				},
			]);
			const shown = buildReviewView(snap, progress)
				.files.flatMap((f) => f.clusters)
				.find((x) => x.key === c.key);
			expect(shown).toMatchObject({
				state: "reviewed",
				crossedLines: [[1, 2]],
			});
		});

		it("unticking a piece of a reviewed cluster leaves the rest; a reader that skips line-marks sees nothing marked", async () => {
			const { c } = big();
			await svc.recordStates(id, "dan", snap, [
				{ key: c.key, state: "reviewed" },
			]);
			const rest: [number, number][] = [[1, 2]];
			const progress = await svc.recordStates(id, "dan", snap, [
				{ key: c.key, state: "unreviewed", reviewedLines: rest },
			]);
			expect(statesOf(progress).get(c.key)).toEqual({
				state: "unreviewed",
				lines: rest,
			});
			const older = foldProgress(
				(await store.readEvents(progressRef())).filter(
					(e) => e.type !== "line-marks",
				),
			);
			expect(statesOf(older).get(c.key)).toBeUndefined();
		});

		it("refuses, naming the cluster, lines past it, on a file-level cluster, with a reason, or with a state other than unreviewed; writes nothing", async () => {
			const { c } = big();
			const fileLevel = snap.files
				.flatMap((f) => f.clusters)
				.find((x) => x.kind === "file");
			const one: [number, number][] = [[0, 1]];
			const bad: StateChange[] = [
				{ key: c.key, state: "unreviewed", reviewedLines: [[0, c.lines + 1]] },
				{ key: c.key, state: "unreviewed", crossedLines: [[1, c.lines + 1]] },
				{ key: c.key, state: "reviewed", reviewedLines: one },
				{ key: c.key, state: "crossed-off", crossedLines: one },
				{ key: c.key, state: "unreviewed", crossedLines: one, reason: "x" },
				...(fileLevel
					? [
							{
								key: fileLevel.key,
								state: "unreviewed" as const,
								reviewedLines: one,
							},
						]
					: []),
			];
			for (const change of bad) {
				await expect(
					svc.recordStates(id, "dan", snap, [change]),
				).rejects.toMatchObject({
					constructor: InvalidChangeError,
					keys: [change.key],
				});
			}
			expect(await store.tip(progressRef())).toBeNull();
		});
	});

	describe("since marks", () => {
		const mark = (since: number, path = "gone.ts") => ({
			since,
			path,
			reviewed: { old: [[1, 2]] as [number, number][], new: [] },
			crossed: { old: [], new: [] },
		});
		const change = (since: number, path = "gone.ts"): StateChange => ({
			key: sinceMarkKey(since, path),
			state: "reviewed",
			sinceMark: mark(since, path),
		});

		it("records a mark against an earlier patch set: the view lists it, no cluster changes", async () => {
			await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
			const start: PatchsetStart = {
				since: 1,
				shape: "S1",
				baseBranch: "main",
				interdiff: "available",
				carried: [],
			};
			const progress = await svc.recordStates(
				id,
				"dan",
				otherSnap,
				[change(1)],
				start,
			);
			expect(progress.sinceMarks.get(otherSnap.revision)).toEqual([mark(1)]);
			expect(statesOf(progress).size).toBe(0);
			expect(buildReviewView(otherSnap, progress).sinceMarks).toEqual([
				mark(1),
			]);
		});

		it("takes a path as long as the limit", async () => {
			await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
			const start: PatchsetStart = {
				since: 1,
				shape: "S1",
				baseBranch: "main",
				interdiff: "available",
				carried: [],
			};
			const long = "a".repeat(4096);
			const progress = await svc.recordStates(
				id,
				"dan",
				otherSnap,
				[change(1, long)],
				start,
			);
			expect(progress.sinceMarks.get(otherSnap.revision)).toEqual([
				mark(1, long),
			]);
		});

		it("refuses a mark naming no earlier patch set, or its own", async () => {
			await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
			const tip = await store.tip(progressRef());
			for (const c of [change(1), change(7)]) {
				await expect(
					svc.recordStates(id, "dan", snap, [c]),
				).rejects.toMatchObject({
					constructor: InvalidChangeError,
					keys: [c.key],
				});
			}
			expect(await store.tip(progressRef())).toBe(tip);
		});

		// Each against PS2 with since 1, so the one thing wrong is the one named.
		it.each([
			["a control character in the path", change(1, "a\nb.ts")],
			["a DEL character in the path", change(1, "a\u007fb.ts")],
			["an empty path", change(1, "")],
			[
				"a key not its own",
				{ ...change(1, "x.ts"), key: sinceMarkKey(1, "y.ts") },
			],
			[
				"lines of a cluster too",
				{ ...change(1), reviewedLines: [[0, 1]] as [number, number][] },
			],
			["a path past the limit", change(1, "a".repeat(4097))],
			[
				"a side missing",
				{
					...change(1),
					sinceMark: { since: 1, path: "gone.ts", reviewed: mark(1).reviewed },
				} as unknown as StateChange,
			],
			[
				"a side that isn't ranges",
				{
					...change(1),
					sinceMark: { ...mark(1), reviewed: { old: [[2, 1]], new: [] } },
				} as StateChange,
			],
		])("refuses a mark with %s, writing nothing", async (_, bad) => {
			await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
			const start: PatchsetStart = {
				since: 1,
				shape: "S1",
				baseBranch: "main",
				interdiff: "available",
				carried: [],
			};
			// PS2 started, and a good mark takes: only `bad` is wrong.
			await svc.recordStates(id, "dan", otherSnap, [change(1, "ok.ts")], start);
			const tip = await store.tip(progressRef());
			await expect(
				svc.recordStates(id, "dan", otherSnap, [bad]),
			).rejects.toMatchObject({
				constructor: InvalidChangeError,
				keys: [bad.key],
			});
			expect(await store.tip(progressRef())).toBe(tip);
		});
	});

	it("rejects unknown states", async () => {
		await expect(
			svc.recordStates(id, "dan", snap, [{ key: k1, state: "done" as never }]),
		).rejects.toBeInstanceOf(InvalidChangeError);
		expect(await store.tip(progressRef())).toBeNull();
	});

	it("crosses off without a reason; a blank reason is not stored", async () => {
		const progress = await svc.recordStates(id, "dan", snap, [
			{ key: k1, state: "crossed-off" },
			{ key: k2, state: "crossed-off", reason: "  " },
		]);
		expect(statesOf(progress).get(k1)).toEqual({ state: "crossed-off" });
		expect(statesOf(progress).get(k2)).toEqual({ state: "crossed-off" });
		const view = buildReviewView(snap, progress);
		expect(view.progress.clusters.reviewed).toBe(0);
		expect(view.progress.clusters.crossedOff).toBe(2);
	});

	it("rejects writes against a different snapshot once a patch set exists", async () => {
		const ch = [{ key: k1, state: "reviewed" as const }];
		// Same content after a force-push, so the keys match; only the revision differs.
		expect(
			otherSnap.files.flatMap((f) => f.clusters.map((c) => c.key)),
		).toContain(k1);
		expect(otherSnap.revision).not.toBe(snap.revision);
		await svc.recordStates(id, "dan", snap, [{ key: k2, state: "reviewed" }]);
		await expect(
			svc.recordStates(id, "dan", otherSnap, ch),
		).rejects.toBeInstanceOf(StaleSnapshotError);
		expect(statesOf(await svc.getProgress(id, "dan")).has(k1)).toBe(false);
	});

	it("two tabs starting patch set 1 at once on the same snapshot both keep their states", async () => {
		await Promise.all([
			svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]),
			svc.recordStates(id, "dan", snap, [{ key: k2, state: "reviewed" }]),
		]);
		const progress = await svc.getProgress(id, "dan");
		expect(progress.patchset?.number).toBe(1);
		expect(statesOf(progress).get(k1)?.state).toBe("reviewed");
		expect(statesOf(progress).get(k2)?.state).toBe("reviewed");
	});

	it("two tabs starting patch set 1 at once on different snapshots: one gets a stale error", async () => {
		const results = await Promise.allSettled([
			svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]),
			svc.recordStates(id, "dan", otherSnap, [{ key: k2, state: "reviewed" }]),
		]);
		const rejected = results.filter((r) => r.status === "rejected");
		expect(rejected).toHaveLength(1);
		expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
			StaleSnapshotError,
		);
		const progress = await svc.getProgress(id, "dan");
		const winner = results[0]?.status === "fulfilled" ? snap : otherSnap;
		expect(progress.patchset?.revision).toBe(winner.revision);
		expect(statesOf(progress).size).toBe(1);
	});

	it("rejects invalid reviewer slugs and review ids", async () => {
		const ch = [{ key: k1, state: "reviewed" as const }];
		await expect(
			svc.recordStates(id, "dan/patchsets", snap, ch),
		).rejects.toThrow(/slug/);
		await expect(svc.recordStates("../x", "dan", snap, ch)).rejects.toThrow(
			/review id/,
		);
		await expect(svc.getProgress(id, "Dan")).rejects.toThrow(/slug/);
	});

	it("a reviewer's progress is their own", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		const eve = buildReviewView(snap, await svc.getProgress(id, "eve"));
		expect(eve.progress.clusters.reviewed).toBe(0);
	});

	it("a progress ref with a bad line and an ai cluster-state only loses those", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		const tip = (await store.tip(progressRef())) as string;
		let n = 0;
		const forged = (fields: Record<string, unknown>) =>
			JSON.stringify({
				v: 1,
				id: `01jb${"0".repeat(21)}${n++}`,
				type: "cluster-state",
				ts: Date.now() - 1000,
				by: "human",
				actor: "dan",
				patchset: snap.revision,
				path: "x",
				state: "reviewed",
				...fields,
			});
		const message = [
			"crb: forged",
			"",
			'{"v":1,"id":"not json',
			forged({ cluster: k2, by: "ai" }),
			forged({ cluster: k2, state: "crossed-off" }),
			forged({ cluster: k2, v: 2 }),
			forged({ cluster: k2, type: "cluster-state-v9" }),
			forged({ cluster: "ghost" }),
			"",
		].join("\n");
		const commit = (
			await runGit(
				repo,
				["commit-tree", await store.emptyTree(), "-p", tip, "-F", "-"],
				{
					input: message,
					env: {
						GIT_AUTHOR_NAME: "x",
						GIT_AUTHOR_EMAIL: "x@x",
						GIT_COMMITTER_NAME: "x",
						GIT_COMMITTER_EMAIL: "x@x",
					},
				},
			)
		).trim();
		await runGit(repo, ["update-ref", progressRef(), commit, tip]);
		const view = buildReviewView(snap, await svc.getProgress(id, "dan"));
		expect(view.progress.clusters.reviewed).toBe(1);
		// The human, reasonless cross-off is valid: it crosses k2 off, and
		// crossed off never counts as reviewed.
		expect(view.progress.clusters.crossedOff).toBe(1);
		// The reviewer can keep working on top of the foreign commit.
		await svc.recordStates(id, "dan", snap, [{ key: k2, state: "reviewed" }]);
		expect(
			buildReviewView(snap, await svc.getProgress(id, "dan")).progress.clusters
				.reviewed,
		).toBe(2);
	});

	it("the pinned head survives a force-push and gc", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		await runGit(repo, [
			"fetch",
			"--quiet",
			fixture.path,
			"+rewritten:refs/heads/main",
		]);
		const holders = await runGit(repo, [
			"for-each-ref",
			"--contains",
			snap.head,
			"--format=%(refname)",
		]);
		expect(holders).toBe(`refs/crb/reviews/${id}/reviewers/dan/patchsets/1\n`);
		await runGit(repo, ["reflog", "expire", "--expire=now", "--all"]);
		await runGit(repo, ["gc", "--quiet", "--prune=now"]);
		await expect(runGit(repo, ["cat-file", "-e", snap.head])).resolves.toBe("");
		const after = await buildSnapshot(repo, snap.base, snap.head);
		expect(after).toEqual(snap);
	});
});

describe("listReviews and findReviewById", () => {
	const ASOF = "2026-01-03T10:00:00.000Z";
	const HEAD = "a".repeat(40);

	it("lists every review of a repo with its PR and view", async () => {
		const asOf = await svc.findOrCreateReview(pr, "dan", { asOf: ASOF });
		const pinned = await svc.findOrCreateReview(pr, "dan", { head: HEAD });
		const other = await svc.findOrCreateReview({ ...pr, number: 43 }, "eve");
		const listed = await listReviews(repo);
		const byId = new Map(listed.map((r) => [r.id, r]));
		expect(listed).toHaveLength(4);
		expect(byId.get(id)).toEqual({ id, key: "acme/widgets#42", pr });
		expect(byId.get(asOf)).toEqual({
			id: asOf,
			key: `acme/widgets#42@${ASOF}`,
			pr,
			asOf: ASOF,
		});
		expect(byId.get(pinned)).toEqual({
			id: pinned,
			key: `acme/widgets#42^${HEAD}`,
			pr,
			head: HEAD,
		});
		expect(byId.get(other)?.pr.number).toBe(43);
	});

	it("skips a review whose meta ref holds no review-created event", async () => {
		const junk = await store.commit(null, "junk", [], "dan");
		await store.transaction([
			{
				ref: "refs/crb/reviews/01jjjjjjjjjjjjjjjjjjjjjjjj/meta",
				newOid: junk,
				oldOid: null,
			},
		]);
		expect((await listReviews(repo)).map((r) => r.id)).toEqual([id]);
	});

	it("an empty repo has none", async () => {
		const empty = createBareRepo();
		try {
			expect(await listReviews(empty.path)).toEqual([]);
		} finally {
			empty.cleanup();
		}
	});

	it("finds a review by id among the cache's clones", async () => {
		const cache = mkdtempSync(join(tmpdir(), "crb-cache-"));
		try {
			const clone = join(cache, "repos", "acme", "widgets.git");
			const noise = join(cache, "repos", "acme", "other.git");
			mkdirSync(join(cache, "repos", "acme"), { recursive: true });
			execFileSync("git", ["clone", "--quiet", "--bare", repo, clone], {
				env: testGitEnv(),
			});
			execFileSync("git", ["init", "--quiet", "--bare", noise], {
				env: testGitEnv(),
			});
			await runGit(clone, ["fetch", "--quiet", repo, "refs/crb/*:refs/crb/*"]);
			expect(await findReviewById(cache, id)).toEqual({
				repoDir: clone,
				review: { id, key: "acme/widgets#42", pr },
			});
			expect(
				await findReviewById(cache, "01zzzzzzzzzzzzzzzzzzzzzzzz"),
			).toBeNull();
			expect(await findReviewById(cache, "../../etc")).toBeNull();
			expect(await findReviewById(join(cache, "nope"), id)).toBeNull();
		} finally {
			rmSync(cache, { recursive: true, force: true });
		}
	});

	describe("by its clone's hint (CAR-326)", () => {
		let cache: string;
		beforeEach(() => {
			cache = mkdtempSync(join(tmpdir(), "crb-cache-"));
		});
		afterEach(async () => {
			await closeCatFiles();
			rmSync(cache, { recursive: true, force: true });
		});
		/** Clones acme/c<from>… holding nothing, and acme/widgets holding the review. */
		const clones = async (from: number, n: number) => {
			for (let i = from; i < from + n; i++) {
				execFileSync(
					"git",
					[
						"init",
						"--quiet",
						"--bare",
						join(cache, "repos", "acme", `c${i}.git`),
					],
					{ env: testGitEnv() },
				);
			}
		};
		const holder = async () => {
			const clone = join(cache, "repos", "acme", "widgets.git");
			mkdirSync(join(cache, "repos", "acme"), { recursive: true });
			execFileSync("git", ["clone", "--quiet", "--bare", repo, clone], {
				env: testGitEnv(),
			});
			await runGit(clone, ["fetch", "--quiet", repo, "refs/crb/*:refs/crb/*"]);
			return clone;
		};
		/** The processes a lookup starts, and what it found. */
		const lookup = async () => {
			await closeCatFiles();
			const spawns = countSpawns();
			try {
				const found = await findReviewById(cache, id);
				return { found, shapes: [...spawns.shapes] };
			} finally {
				spawns.stop();
			}
		};
		const expected = (clone: string) => ({
			repoDir: clone,
			review: { id, key: "acme/widgets#42", pr },
		});

		it("a scan's hit leaves a hint: the next lookup starts the same processes with 4x the clones", async () => {
			const clone = await holder();
			await clones(0, 2);
			const first = await lookup();
			expect(first.found).toEqual(expected(clone));
			// No hint yet: a for-each-ref per clone.
			expect(first.shapes).toEqual(Array(3).fill("git for-each-ref"));
			const few = await lookup();
			await clones(2, 6);
			const many = await lookup();
			expect(few.found).toEqual(expected(clone));
			expect(many.found).toEqual(expected(clone));
			// The hinted clone's shared cat-file only (the open reuses it).
			expect(few.shapes).toEqual(["git cat-file --batch"]);
			expect(many.shapes).toEqual(few.shapes);
		});

		it("an opened review's hint (rememberReviewClone) finds it with no scan", async () => {
			const clone = await holder();
			await clones(0, 4);
			await rememberReviewClone(cache, id, "Acme", "Widgets");
			const { found, shapes } = await lookup();
			expect(found).toEqual(expected(clone));
			expect(shapes).toEqual(["git cat-file --batch"]);
		});

		it("a repo whose name starts with a dot (owner/.github) gets a hint like any", async () => {
			const clone = join(cache, "repos", "acme", ".github.git");
			mkdirSync(join(cache, "repos", "acme"), { recursive: true });
			execFileSync("git", ["clone", "--quiet", "--bare", repo, clone], {
				env: testGitEnv(),
			});
			await runGit(clone, ["fetch", "--quiet", repo, "refs/crb/*:refs/crb/*"]);
			await clones(0, 4);
			await rememberReviewClone(cache, id, "acme", ".github");
			const { found, shapes } = await lookup();
			expect(found?.repoDir).toBe(clone);
			expect(shapes).toEqual(["git cat-file --batch"]);
		});

		it("a wrong or odd hint costs a scan, never a wrong answer", async () => {
			const clone = await holder();
			await clones(0, 1);
			const hints = join(cache, "review-clones");
			mkdirSync(hints, { recursive: true });
			for (const bad of [
				"acme/c0",
				"../acme/widgets",
				"acme/../acme/widgets",
				"acme",
				"",
			]) {
				writeFileSync(join(hints, id), bad);
				expect(await findReviewById(cache, id), bad).toEqual(expected(clone));
				// The scan put the right one back.
				expect(readFileSync(join(hints, id), "utf8")).toBe("acme/widgets");
			}
			// A hint for a review no clone holds: none.
			const other = "01zzzzzzzzzzzzzzzzzzzzzzzz";
			writeFileSync(join(hints, other), "acme/widgets");
			expect(await findReviewById(cache, other)).toBeNull();
		});
	});
});

describe("patch set n+1", () => {
	const start = (over: Partial<PatchsetStart> = {}): PatchsetStart => ({
		since: 1,
		shape: "S4a",
		baseBranch: "main",
		interdiff: "available",
		carried: [],
		...over,
	});
	const pinRef = (n: number, base = false) =>
		`refs/crb/reviews/${id}/reviewers/dan/patchsets/${n}${base ? "-base" : ""}`;
	const tipOf = (ref: string) =>
		runGit(repo, ["rev-parse", "--verify", ref]).then((o) => o.trim());

	it("the first mark on a second snapshot starts PS2 with since 1 and both pin refs", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		const progress = await svc.recordStates(
			id,
			"dan",
			otherSnap,
			[{ key: k2, state: "reviewed" }],
			start(),
		);
		expect(progress.patchsets.map((p) => p.number)).toEqual([1, 2]);
		expect(progress.patchset).toMatchObject({
			number: 2,
			revision: otherSnap.revision,
			mergeBase: otherSnap.base,
			head: otherSnap.head,
			since: 1,
			shape: "S4a",
			baseBranch: "main",
			interdiff: "available",
		});
		expect(statesOf(progress).get(k2)).toEqual({ state: "reviewed" });
		expect(statesOf(progress).has(k1)).toBe(false);
		expect(statesOf(progress, snap).get(k1)).toEqual({
			state: "reviewed",
		});
		expect(await tipOf(pinRef(2))).toBe(otherSnap.head);
		expect(await tipOf(pinRef(2, true))).toBe(otherSnap.base);
		// PS1 got its base pin too.
		expect(await tipOf(pinRef(1, true))).toBe(snap.base);
	});

	it("the pinned base survives gc after the base branch is rewritten", async () => {
		// A snapshot whose base is the rewritten branch's tip: the only thing
		// that keeps it alive once the branch is gone is the -base pin.
		const onRewritten = await buildSnapshot(
			repo,
			rewrittenHead,
			fixture.shas[1] as string,
		);
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		await svc.ensurePatchset(id, "dan", onRewritten, start());
		await runGit(repo, ["update-ref", "-d", "refs/heads/rewritten"]);
		await runGit(repo, ["reflog", "expire", "--expire=now", "--all"]);
		await runGit(repo, ["gc", "--quiet", "--prune=now"]);
		expect(await tipOf(pinRef(2, true))).toBe(rewrittenHead);
		await expect(runGit(repo, ["cat-file", "-e", rewrittenHead])).resolves.toBe(
			"",
		);
		const again = await buildSnapshot(
			repo,
			rewrittenHead,
			fixture.shas[1] as string,
		);
		expect(again).toEqual(onRewritten);
	});

	it("a mark against an old patch set is refused as read-only", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		await svc.ensurePatchset(id, "dan", otherSnap, start());
		const write = svc.recordStates(id, "dan", snap, [
			{ key: k2, state: "reviewed" },
		]);
		await expect(write).rejects.toBeInstanceOf(ReadOnlyPatchsetError);
		await expect(write).rejects.toBeInstanceOf(StaleSnapshotError);
		// Even with a start: an old patch set never takes a write.
		await expect(
			svc.recordStates(
				id,
				"dan",
				snap,
				[{ key: k2, state: "reviewed" }],
				start(),
			),
		).rejects.toBeInstanceOf(ReadOnlyPatchsetError);
		const progress = await svc.getProgress(id, "dan");
		expect(statesOf(progress, snap).has(k2)).toBe(false);
	});

	it("a mark whose compare-and-swap loses to another process starting a patch set is refused as read-only, not landed on the old one (CAR-229)", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		// Another process (its own store) starts PS2 after this write read
		// the ref and before its compare-and-swap.
		const other = new ReviewService(new RefStore(repo));
		const transaction = store.transaction.bind(store);
		let raced = false;
		const spy = vi
			.spyOn(store, "transaction")
			.mockImplementation(async (updates) => {
				if (!raced && updates.some((u) => u.ref === progressRef())) {
					raced = true;
					await other.ensurePatchset(id, "dan", otherSnap, start());
				}
				return transaction(updates);
			});
		try {
			const write = svc.recordStates(id, "dan", snap, [
				{ key: k2, state: "reviewed" },
			]);
			await expect(write).rejects.toBeInstanceOf(ReadOnlyPatchsetError);
		} finally {
			spy.mockRestore();
		}
		expect(raced).toBe(true);
		const progress = await svc.getProgress(id, "dan");
		expect(progress.patchsets.map((p) => p.number)).toEqual([1, 2]);
		expect(statesOf(progress, snap).has(k2)).toBe(false);
		const events = await store.readEvents(progressRef());
		expect(events.at(-1)?.type).toBe("patchset-started");
	});

	it("a mark whose compare-and-swap loses to another mark retries with stamps after the new tip's", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		const other = new ReviewService(new RefStore(repo));
		const transaction = store.transaction.bind(store);
		let raced = false;
		const spy = vi
			.spyOn(store, "transaction")
			.mockImplementation(async (updates) => {
				if (!raced && updates.some((u) => u.ref === progressRef())) {
					raced = true;
					await other.recordStates(id, "dan", snap, [
						{ key: k1, state: "crossed-off" },
					]);
				}
				return transaction(updates);
			});
		try {
			await svc.recordStates(id, "dan", snap, [{ key: k2, state: "reviewed" }]);
		} finally {
			spy.mockRestore();
		}
		expect(raced).toBe(true);
		const events = await store.readEvents(progressRef());
		expect(events.slice(-2).map((e) => e.type)).toEqual([
			"line-marks",
			"line-marks",
		]);
		const [theirs, mine] = events.slice(-2) as [
			(typeof events)[number],
			(typeof events)[number],
		];
		expect(mine.ts).toBeGreaterThan(theirs.ts);
		const states = statesOf(await svc.getProgress(id, "dan"), snap);
		expect(states?.get(k1)?.state).toBe("crossed-off");
		expect(states?.get(k2)?.state).toBe("reviewed");
	});

	it("a mark against an unknown snapshot without a start is stale", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		const write = svc.recordStates(id, "dan", otherSnap, [
			{ key: k2, state: "reviewed" },
		]);
		await expect(write).rejects.toBeInstanceOf(StaleSnapshotError);
		await expect(write).rejects.not.toBeInstanceOf(ReadOnlyPatchsetError);
		expect((await svc.getProgress(id, "dan")).patchsets).toHaveLength(1);
		expect(await store.tip(pinRef(2))).toBeNull();
	});

	it("ensurePatchset is idempotent", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		const first = await svc.ensurePatchset(id, "dan", otherSnap, start());
		const second = await svc.ensurePatchset(
			id,
			"dan",
			otherSnap,
			start({ shape: "S1" }),
		);
		expect(second).toEqual(first);
		expect(second.patchsets.map((p) => p.number)).toEqual([1, 2]);
		const events = await store.readEvents(progressRef());
		expect(events.filter((e) => e.type === "patchset-started")).toHaveLength(2);
		// On the latest patch set it changes nothing either.
		expect(await svc.ensurePatchset(id, "dan", snap, start())).toEqual(first);
	});

	it("without a patch set, the first mark starts PS1 with no start given", async () => {
		const progress = await svc.recordStates(id, "dan", snap, [
			{ key: k1, state: "reviewed" },
		]);
		expect(progress.patchset).toMatchObject({ number: 1, since: null });
		expect(await tipOf(pinRef(1, true))).toBe(snap.base);
	});

	it("the carried events land in the start's commit and fold into PS2", async () => {
		await svc.recordStates(id, "dan", snap, [
			{ key: k1, state: "reviewed" },
			{ key: k2, state: "crossed-off", reason: "generated" },
		]);
		const progress = await svc.ensurePatchset(
			id,
			"dan",
			otherSnap,
			start({
				carried: [
					{
						type: "carried",
						from: 1,
						rule: "exact",
						states: [{ key: k1, fromKey: k1, state: "reviewed" }],
					},
					{
						type: "carried",
						from: 1,
						rule: "rename",
						states: [{ key: k2, fromKey: k2, state: "crossed-off" }],
					},
				],
			}),
		);
		expect(statesOf(progress).get(k1)).toEqual({
			state: "reviewed",
			carried: { from: 1, rule: "exact" },
		});
		expect(statesOf(progress).get(k2)).toEqual({
			state: "crossed-off",
			reason: "generated",
			carried: { from: 1, rule: "rename" },
		});
		const tip = (await store.tip(progressRef())) as string;
		const message = await runGit(repo, ["log", "-1", "--format=%B", tip]);
		const lines = message.trim().split("\n").slice(2);
		expect(lines.map((l) => JSON.parse(l).type)).toEqual([
			"patchset-started",
			"marks-carried",
		]);
		expect(lines.map((l) => JSON.parse(l).by)).toEqual(["human", "auto"]);
		expect(JSON.parse(lines[1] as string).to).toBe(2);
		// A human mark on PS2 then wins over the carry.
		const after = await svc.recordStates(id, "dan", otherSnap, [
			{ key: k1, state: "unreviewed" },
		]);
		expect(statesOf(after).get(k1)).toEqual({ state: "unreviewed" });
	});

	it("start writes layout-carried in the patchset-started commit, by auto", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		const carried = {
			path: "mod.ts",
			cuts: [
				{ o: 2, n: null, by: "h" },
				{ o: null, n: 2, by: "claude" },
			],
			joins: [],
		};
		const progress = await svc.ensurePatchset(
			id,
			"dan",
			otherSnap,
			start({
				carried: [
					{
						type: "carried",
						from: 1,
						rule: "exact",
						states: [{ key: k1, fromKey: k1, state: "reviewed" }],
					},
				],
				layoutCarried: { from: 1, files: [carried] },
			}),
		);
		const tip = (await store.tip(progressRef())) as string;
		const message = await runGit(repo, ["log", "-1", "--format=%B", tip]);
		const lines = message
			.trim()
			.split("\n")
			.slice(2)
			.map((l) => JSON.parse(l));
		expect(lines.map((e) => [e.type, e.by])).toEqual([
			["patchset-started", "human"],
			["marks-carried", "auto"],
			["layout-carried", "auto"],
		]);
		expect(lines[2]).toMatchObject({ from: 1, to: 2, files: [carried] });
		expect(progress.layouts.get(otherSnap.revision)?.get("mod.ts")).toEqual({
			cuts: carried.cuts,
			joins: [],
		});
		// The marks are the carry's alone: a layout moves none.
		expect(statesOf(progress).get(k1)).toEqual({
			state: "reviewed",
			carried: { from: 1, rule: "exact" },
		});
	});

	it("nothing carried → no event", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		const progress = await svc.ensurePatchset(id, "dan", otherSnap, start());
		const types = (await store.readEvents(progressRef())).map((e) => e.type);
		expect(types).not.toContain("layout-carried");
		expect(progress.layouts.get(otherSnap.revision)).toBeUndefined();
	});

	it("a carried entry whose source isn't a human state is written but never counts", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		const progress = await svc.ensurePatchset(
			id,
			"dan",
			otherSnap,
			start({
				carried: [
					{
						type: "carried",
						from: 1,
						rule: "exact",
						states: [{ key: k2, fromKey: k2, state: "reviewed" }],
					},
				],
			}),
		);
		expect(statesOf(progress).has(k2)).toBe(false);
		expect(
			buildReviewView(otherSnap, progress).progress.clusters.reviewed,
		).toBe(0);
	});

	it("refuses a patch set number that isn't one before touching git", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		for (const n of [0, -1, 1.5, Number.NaN, 2 ** 53]) {
			await expect(svc.patchsetPins(id, "dan", n)).rejects.toThrow(
				/patch set number/,
			);
		}
		expect((await store.readEvents(progressRef())).length).toBe(2);
		expect(await svc.patchsetPins(id, "dan", 1)).toEqual({
			head: snap.head,
			base: snap.base,
		});
		expect(await svc.patchsetPins(id, "dan", 7)).toEqual({
			head: null,
			base: null,
		});
	});

	it("two tabs starting PS2 at once end with one PS2 and one set of pins", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		const [a, b] = await Promise.all([
			svc.ensurePatchset(id, "dan", otherSnap, start()),
			svc.recordStates(
				id,
				"dan",
				otherSnap,
				[{ key: k2, state: "reviewed" }],
				start(),
			),
		]);
		expect(a.patchsets.map((p) => p.number)).toEqual([1, 2]);
		expect(b.patchsets.map((p) => p.number)).toEqual([1, 2]);
		expect(statesOf(b).get(k2)).toEqual({ state: "reviewed" });
		const events = await store.readEvents(progressRef());
		expect(events.filter((e) => e.type === "patchset-started")).toHaveLength(2);
		expect(await tipOf(pinRef(2))).toBe(otherSnap.head);
		expect(await store.tip(pinRef(3))).toBeNull();
	});

	it("a start that loses the progress ref to a mark retries and lands", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		// The mark (another process) lands between the start's read and its
		// compare-and-swap. The other order refuses the mark as read-only
		// (CAR-229, above).
		const other = new ReviewService(new RefStore(repo));
		const transaction = store.transaction.bind(store);
		let raced = false;
		const spy = vi
			.spyOn(store, "transaction")
			.mockImplementation(async (updates) => {
				if (!raced && updates.some((u) => u.oldOid === null)) {
					raced = true;
					await other.recordStates(id, "dan", snap, [
						{ key: k2, state: "reviewed" },
					]);
				}
				return transaction(updates);
			});
		let progress: ProgressState;
		try {
			progress = await svc.ensurePatchset(id, "dan", otherSnap, start());
		} finally {
			spy.mockRestore();
		}
		expect(raced).toBe(true);
		expect(progress.patchsets.map((p) => p.number)).toEqual([1, 2]);
		const final = await svc.getProgress(id, "dan");
		expect(statesOf(final, snap).get(k2)).toEqual({
			state: "reviewed",
		});
		expect(final.patchset?.number).toBe(2);
	});

	it("a start whose since isn't the latest patch set is stale, however it arrives", async () => {
		// PS1: k1 reviewed. PS2 carries it; the reviewer unticks it there.
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		const carryK1 = {
			type: "carried" as const,
			from: 1,
			rule: "exact" as const,
			states: [{ key: k1, fromKey: k1, state: "reviewed" as const }],
		};
		await svc.ensurePatchset(
			id,
			"dan",
			otherSnap,
			start({ carried: [carryK1] }),
		);
		await svc.recordStates(id, "dan", otherSnap, [
			{ key: k1, state: "unreviewed" },
		]);
		// A tab whose engine answer was computed while PS1 was the latest:
		// landing it would carry PS1's reviewed over PS2's untick.
		const third = await buildSnapshot(
			repo,
			fixture.shas[0] as string,
			thirdHead,
		);
		expect(third.revision).not.toBe(otherSnap.revision);
		const stale = svc.ensurePatchset(
			id,
			"dan",
			third,
			start({ since: 1, carried: [carryK1] }),
		);
		await expect(stale).rejects.toBeInstanceOf(StaleSnapshotError);
		await expect(stale).rejects.not.toBeInstanceOf(ReadOnlyPatchsetError);
		await expect(
			svc.recordStates(
				id,
				"dan",
				third,
				[
					{
						key: k1,
						state: "reviewed",
					},
				],
				start({ since: 1, carried: [carryK1] }),
			),
		).rejects.toBeInstanceOf(StaleSnapshotError);
		const progress = await svc.getProgress(id, "dan");
		expect(progress.patchsets.map((p) => p.number)).toEqual([1, 2]);
		expect(statesOf(progress).get(k1)).toEqual({ state: "unreviewed" });
		expect(await store.tip(pinRef(3))).toBeNull();
		// With the right since it lands as PS3.
		const landed = await svc.ensurePatchset(
			id,
			"dan",
			third,
			start({ since: 2 }),
		);
		expect(landed.patchset).toMatchObject({ number: 3, since: 2 });
	});

	it("a start for PS1 that names a since is stale, not an invalid event", async () => {
		const stale = svc.recordStates(
			id,
			"dan",
			snap,
			[{ key: k1, state: "reviewed" }],
			start({ since: 1 }),
		);
		await expect(stale).rejects.toBeInstanceOf(StaleSnapshotError);
		await expect(
			svc.ensurePatchset(id, "dan", snap, start({ since: 1 })),
		).rejects.toBeInstanceOf(StaleSnapshotError);
		expect((await svc.getProgress(id, "dan")).patchsets).toEqual([]);
		// since: null is PS1's start.
		const first = await svc.ensurePatchset(
			id,
			"dan",
			snap,
			start({ since: null }),
		);
		expect(first.patchset).toMatchObject({ number: 1, since: null });
	});

	it("writes the engine's carries as one marks-carried by line, the from* fields only when they differ; the fold carries them", async () => {
		await svc.recordStates(id, "dan", snap, [
			{ key: k1, state: "reviewed" },
			{ key: k2, state: "crossed-off" },
		]);
		const progress = await svc.ensurePatchset(
			id,
			"dan",
			otherSnap,
			start({
				carried: [
					{
						type: "carried",
						from: 1,
						rule: "exact",
						states: [
							{ key: k1, fromKey: k1, state: "reviewed" },
							{ key: k2, fromKey: k2, state: "crossed-off" },
						],
					},
					{
						type: "carried",
						from: 1,
						rule: "rename",
						// No such cluster: carries nothing.
						states: [{ key: "9".repeat(64), fromKey: k1, state: "reviewed" }],
					},
				],
			}),
		);
		const events = await store.readEvents(progressRef());
		expect(
			events.filter((e) => e.type === "carried" || e.type === "lines-carried"),
		).toEqual([]);
		const tip = (await store.tip(progressRef())) as string;
		const message = await runGit(repo, ["log", "-1", "--format=%B", tip]);
		const [, carried] = message
			.trim()
			.split("\n")
			.slice(2)
			.map((l) => JSON.parse(l));
		expect(carried.type).toBe("marks-carried");
		expect(carried.files).toHaveLength(2);
		for (const entry of carried.files) {
			expect(entry).not.toHaveProperty("fromPath");
			expect(entry).not.toHaveProperty("fromOld");
			expect(entry).not.toHaveProperty("fromNew");
		}
		expect(statesOf(progress).get(k1)).toEqual({
			state: "reviewed",
			carried: { from: 1, rule: "exact" },
		});
		expect(statesOf(progress).get(k2)).toEqual({
			state: "crossed-off",
			carried: { from: 1, rule: "exact" },
		});
	});

	it("storage: a start carrying 200 clusters, by line, is one small commit", async () => {
		const sizeOf = async (oid: string) => {
			const raw = await runGit(repo, ["cat-file", "commit", oid]);
			return {
				raw: Number((await runGit(repo, ["cat-file", "-s", oid])).trim()),
				deflated: deflateSync(Buffer.from(raw, "utf8")).length,
			};
		};
		const path = (i: number) => `src/module-${i % 40}/file-${i % 40}.ts`;
		// A cluster of 4 removed and 6 added lines, every 50 lines of a file.
		const entry = (i: number, moved: number, renamed: boolean) => {
			const at = 10 + Math.floor(i / 40) * 50;
			return {
				path: path(i),
				...(renamed ? { fromPath: `old/${path(i)}` } : {}),
				rule: renamed ? ("rename" as const) : ("exact" as const),
				state: i % 3 === 0 ? ("crossed-off" as const) : ("reviewed" as const),
				check: createHash("sha256")
					.update(`lines ${i}`)
					.digest("hex")
					.slice(0, 16),
				old: [[at + moved, at + moved + 4]] as [number, number][],
				new: [[at + moved, at + moved + 6]] as [number, number][],
				...(moved
					? {
							fromOld: [[at, at + 4]] as [number, number][],
							fromNew: [[at, at + 6]] as [number, number][],
						}
					: {}),
			};
		};
		const commitOf = (moved: number, renamed: boolean) =>
			store.commit(
				null,
				"crb: started PS2, carried 200 clusters from PS1",
				[
					newEvent(
						"marks-carried",
						"dan",
						{
							from: 1,
							to: 2,
							files: Array.from({ length: 200 }, (_, i) =>
								entry(i, moved, renamed),
							),
						},
						"auto",
					),
				],
				"dan",
			);
		const same = await sizeOf(await commitOf(0, false));
		const moved = await sizeOf(await commitOf(7, false));
		const renamed = await sizeOf(await commitOf(7, true));
		// Measured for docs/review-data-storage.md.
		console.log(
			`marks-carried, 200 clusters: same lines ${same.raw} raw / ${same.deflated} deflated; moved ${moved.raw} / ${moved.deflated}; moved and renamed ${renamed.raw} / ${renamed.deflated}`,
		);
		expect(same.raw).toBeLessThan(30 * 1024);
		expect(same.deflated).toBeLessThan(10 * 1024);
		expect(renamed.raw).toBeLessThan(50 * 1024);
		expect(renamed.deflated).toBeLessThan(20 * 1024);
	});

	it("storage: marks per piece, one commit each and a heavy review's worth", async () => {
		const hex = (i: number) =>
			createHash("sha256").update(`cluster ${i}`).digest("hex");
		const rev = snap.revision;
		const path = (f: number) => `src/module-${f}/file-${f}.ts`;
		// One piece ticked: the cluster reset, then its reviewed lines.
		const pieceEvents = (c: number, upTo: number) => [
			newEvent(
				"cluster-state",
				"dan",
				{
					patchset: rev,
					cluster: hex(c),
					path: path(c % 200),
					state: "unreviewed",
				},
				"human",
			),
			newEvent(
				"lines-state",
				"dan",
				{
					patchset: rev,
					cluster: hex(c),
					path: path(c % 200),
					state: "reviewed",
					lines: [[0, upTo * 8]] as [number, number][],
				},
				"human",
			),
		];
		const sinceEvent = (f: number) =>
			newEvent(
				"since-lines-state",
				"dan",
				{
					patchset: rev,
					since: 1,
					path: path(f),
					reviewed: { old: [[120, 126]] as [number, number][], new: [] },
					crossed: { old: [], new: [] },
				},
				"human",
			);
		const sizeOf = async (oid: string) => {
			const raw = await runGit(repo, ["cat-file", "commit", oid]);
			return {
				raw: Number((await runGit(repo, ["cat-file", "-s", oid])).trim()),
				deflated: deflateSync(Buffer.from(raw, "utf8")).length,
			};
		};
		const piece = await sizeOf(
			await store.commit(
				null,
				"crb: marked 8 of 40 lines of 1 cluster in x",
				pieceEvents(0, 1),
				"dan",
			),
		);
		const since = await sizeOf(
			await store.commit(
				null,
				"crb: marked pieces since PS1 in x",
				[sinceEvent(0)],
				"dan",
			),
		);
		console.log(
			`piece commit: ${piece.raw} bytes raw, ${piece.deflated} deflated; since mark commit: ${since.raw} raw, ${since.deflated} deflated`,
		);
		expect(piece.raw).toBeLessThan(1024);
		expect(since.raw).toBeLessThan(1024);
		// A file's since mark holds every marked piece of it: 25 pieces, half
		// crossed off, on both sides.
		const ranges = (from: number) =>
			Array.from({ length: 25 }, (_, i): [number, number] => [
				from + i * 10,
				from + i * 10 + 4,
			]);
		const busy = await sizeOf(
			await store.commit(
				null,
				"crb: marked pieces since PS1 in x",
				[
					newEvent(
						"since-lines-state",
						"dan",
						{
							patchset: rev,
							since: 1,
							path: path(0),
							reviewed: {
								old: ranges(1).slice(0, 13),
								new: ranges(5).slice(0, 13),
							},
							crossed: { old: ranges(1).slice(13), new: ranges(5).slice(13) },
						},
						"human",
					),
				],
				"dan",
			),
		);
		console.log(
			`since mark commit, 25 pieces in one file: ${busy.raw} bytes raw, ${busy.deflated} deflated`,
		);
		expect(busy.raw).toBeLessThan(2048);
		// Heavy: 200 files, 600 clusters, each in 5 pieces ticked one at a
		// time (4 piece commits, then the whole cluster reviewed), and one
		// since-only piece per file ticked: as pushed, squashed into one commit.
		const all = [];
		for (let c = 0; c < 600; c++) {
			for (let p = 1; p <= 4; p++) all.push(...pieceEvents(c, p));
			all.push(
				newEvent(
					"cluster-state",
					"dan",
					{
						patchset: rev,
						cluster: hex(c),
						path: path(c % 200),
						state: "reviewed",
					},
					"human",
				),
			);
		}
		for (let f = 0; f < 200; f++) all.push(sinceEvent(f));
		const heavy = await sizeOf(
			await store.commit(null, "crb: squashed", all, "dan"),
		);
		console.log(
			`heavy review (${all.length} events, squashed): ${heavy.raw} bytes raw, ${heavy.deflated} deflated`,
		);
		expect(heavy.deflated).toBeLessThan(100 * 1024);
	});
});

describe("storage: line marks (CAR-373)", () => {
	it("a piece's tick, a file's Mark remaining and a heavy review's worth", async () => {
		const rev = snap.revision;
		const path = (f: number) => `src/module-${f}/file-${f}.ts`;
		const sizeOf = async (oid: string) => {
			const raw = await runGit(repo, ["cat-file", "commit", oid]);
			return {
				raw: Number((await runGit(repo, ["cat-file", "-s", oid])).trim()),
				deflated: deflateSync(Buffer.from(raw, "utf8")).length,
			};
		};
		/** Cluster `c` of its file: 10 removed and 30 added lines, every 100 lines. */
		const at = (c: number) => 10 + Math.floor(c / 200) * 100;
		const marks = (
			files: {
				path: string;
				marks: {
					state: "reviewed" | "crossed-off" | "unreviewed";
					old?: [number, number][];
					new?: [number, number][];
				}[];
			}[],
		) => newEvent("line-marks", "dan", { patchset: rev, files }, "human");
		// One piece ticked: its 8 added lines.
		const piece = await sizeOf(
			await store.commit(
				null,
				"crb: marked 8 of 40 lines of 1 cluster in x",
				[
					marks([
						{
							path: path(0),
							marks: [{ state: "reviewed", new: [[at(0), at(0) + 8]] }],
						},
					]),
				],
				"dan",
			),
		);
		// Mark remaining on a file of 30 clusters: one entry, 30 ranges a side.
		const ranges = (from: number, n: number) =>
			Array.from({ length: 30 }, (_, i): [number, number] => [
				from + i * 100,
				from + i * 100 + n,
			]);
		const remaining = await sizeOf(
			await store.commit(
				null,
				"crb: reviewed 30 clusters in x",
				[
					marks([
						{
							path: path(0),
							marks: [
								{ state: "reviewed", old: ranges(10, 10), new: ranges(10, 30) },
							],
						},
					]),
				],
				"dan",
			),
		);
		console.log(
			`line-marks: piece commit ${piece.raw} raw / ${piece.deflated} deflated; Mark remaining on 30 clusters ${remaining.raw} / ${remaining.deflated}`,
		);
		expect(piece.raw).toBeLessThan(1024);
		expect(remaining.raw).toBeLessThan(2048);
		// Heavy, as the old test's: 200 files, 600 clusters, each in 5
		// pieces ticked one at a time (4 piece writes, then the whole), and
		// a since-only piece per file: as pushed, squashed into one commit.
		const all = [];
		for (let c = 0; c < 600; c++) {
			const p = path(c % 200);
			for (let k = 1; k <= 4; k++) {
				all.push(
					marks([
						{
							path: p,
							marks: [{ state: "reviewed", new: [[at(c), at(c) + k * 8]] }],
						},
					]),
				);
			}
			all.push(
				marks([
					{
						path: p,
						marks: [
							{
								state: "reviewed",
								old: [[at(c), at(c) + 10]],
								new: [[at(c), at(c) + 30]],
							},
						],
					},
				]),
			);
		}
		for (let f = 0; f < 200; f++) {
			all.push(
				newEvent(
					"since-lines-state",
					"dan",
					{
						patchset: rev,
						since: 1,
						path: path(f),
						reviewed: { old: [[120, 126]] as [number, number][], new: [] },
						crossed: { old: [], new: [] },
					},
					"human",
				),
			);
		}
		const heavy = await sizeOf(
			await store.commit(null, "crb: squashed", all, "dan"),
		);
		console.log(
			`line-marks heavy review (${all.length} events, squashed): ${heavy.raw} bytes raw, ${heavy.deflated} deflated`,
		);
		expect(heavy.deflated).toBeLessThan(100 * 1024);
	});
});

describe("old marks on hunks now cut (CAR-156)", () => {
	const hex = (i: number) =>
		createHash("sha256").update(`cluster ${i}`).digest("hex");
	/**
	 * `snap` as the old rule saw it (`before`: each file's line clusters
	 * whole) and as it is cut now (`after`: one line cluster of 6 + 6 lines
	 * split in three, its key the whole hunk's before). Same revision.
	 */
	function shapes() {
		const file = snap.files.find((f) =>
			f.clusters.some((c) => c.kind === "lines"),
		) as Snapshot["files"][number];
		const whole = file.clusters.find((c) => c.kind === "lines") as Cluster;
		const piece = (n: number, at: number): Cluster => ({
			...whole,
			key: hex(9000 + n),
			removed: ["x", "y"],
			added: ["X", "Y"],
			lines: 4,
			split: { key: whole.key, removedAt: at, addedAt: at, removed: 6 },
		});
		const after: Snapshot = {
			...snap,
			files: snap.files.map((f) =>
				f === file
					? {
							...f,
							clusters: f.clusters.flatMap((c) =>
								c === whole ? [piece(1, 0), piece(2, 2), piece(3, 4)] : [c],
							),
						}
					: f,
			),
		};
		return { whole, after, path: file.path };
	}

	/** An old-format mark on `key` of `snap`, as a crb before CAR-373 wrote it. */
	const oldMark = (
		key: string,
		state: "reviewed" | "crossed-off",
		reason?: string,
	) =>
		store.appendEvent(
			progressRef(),
			"crb: old mark",
			newEvent(
				"cluster-state",
				"dan",
				{
					patchset: snap.revision,
					cluster: key,
					path: "x",
					state,
					...(reason ? { reason } : {}),
				},
				"human",
			),
			"dan",
		);

	it("reads an old mark on a whole hunk on its pieces, writing nothing", async () => {
		const { whole, after } = shapes();
		await svc.recordStates(id, "dan", snap, [{ key: k2, state: "reviewed" }]);
		await oldMark(whole.key, "crossed-off", "vendored");
		const tip = await store.tip(progressRef());
		const progress = await svc.getProgress(id, "dan", [after]);
		const view = buildReviewView(after, progress);
		const pieces = view.files
			.flatMap((f) => f.clusters)
			.filter((c) => c.split !== undefined);
		expect(pieces.map((c) => [c.state, c.reason])).toEqual(
			Array(3).fill(["crossed-off", "vendored"]),
		);
		expect(await store.tip(progressRef())).toBe(tip);
		const events = await store.readEvents(progressRef());
		expect(events.filter((e) => e.type === "split-carried")).toHaveLength(0);
	});

	it("reads them on an earlier, read-only patch set too", async () => {
		const { whole, after } = shapes();
		await svc.recordStates(id, "dan", snap, [{ key: k2, state: "reviewed" }]);
		await oldMark(whole.key, "reviewed");
		await svc.ensurePatchset(id, "dan", otherSnap, {
			since: 1,
			shape: "S4a",
			baseBranch: "main",
			interdiff: "available",
			carried: [],
		});
		const progress = await svc.getProgress(id, "dan", [after]);
		expect(
			buildReviewView(after, progress)
				.files.flatMap((f) => f.clusters)
				.filter((c) => c.split)
				.map((c) => c.state),
		).toEqual(["reviewed", "reviewed", "reviewed"]);
	});
});

describe("compaction converts old marks to line marks (CAR-373)", () => {
	const FIRST: PatchsetStart = {
		since: null,
		shape: null,
		baseBranch: null,
		interdiff: null,
		carried: [],
	};
	/** PS1 on `snap` with k1 reviewed and part of k2 crossed off, as a crb before line marks wrote it. */
	async function oldReview() {
		await svc.ensurePatchset(id, "dan", snap, FIRST);
		const c2 = snap.files
			.flatMap((f) => f.clusters)
			.find((c) => c.key === k2) as Cluster;
		const events = [
			newEvent("cluster-state", "dan", {
				patchset: snap.revision,
				cluster: k1,
				path: "x",
				state: "reviewed",
			}),
			newEvent("cluster-state", "dan", {
				patchset: snap.revision,
				cluster: k2,
				path: "x",
				state: "unreviewed",
			}),
			...(c2.lines > 0
				? [
						newEvent("lines-state", "dan", {
							patchset: snap.revision,
							cluster: k2,
							path: "x",
							state: "crossed-off",
							lines: [[0, 1]] as [number, number][],
						}),
					]
				: []),
		];
		await store.appendEvents(progressRef(), "crb: old marks", events, "dan");
	}
	const view = async () =>
		buildReviewView(snap, await svc.getProgress(id, "dan", [snap]));

	const legacyIn = (events: { type: string }[]) =>
		events.filter((e) =>
			[
				"cluster-state",
				"lines-state",
				"carried",
				"lines-carried",
				"split-carried",
			].includes(e.type),
		);
	const lastActed = (events: { ts: number; type: string }[]) =>
		Math.max(...events.filter((e) => e.type !== "compacted").map((e) => e.ts));

	it("on open (CAR-383): converts an open review's old marks, every view and the last action the same; a second open writes nothing", async () => {
		await oldReview();
		const before = await view();
		const acted = lastActed(await store.readEvents(progressRef()));
		expect(await svc.convertOldMarks(id, "dan")).toBe(true);
		const events = await store.readEvents(progressRef());
		expect(legacyIn(events)).toEqual([]);
		expect(events.some((e) => e.type === "line-marks")).toBe(true);
		expect(await view()).toEqual(before);
		expect(lastActed(events)).toBe(acted);
		const tip = await store.tip(progressRef());
		expect(await svc.convertOldMarks(id, "dan")).toBe(false);
		expect(await store.tip(progressRef())).toBe(tip);
	});

	it("on open: a mark written while converting is kept (converted again on the new tip)", async () => {
		await oldReview();
		let raced = false;
		const done = await convertProgress(store, id, "dan", {
			beforeSwap: async () => {
				if (raced) return;
				raced = true;
				await svc.recordStates(id, "dan", snap, [
					{ key: k2, state: "reviewed" },
				]);
			},
		});
		expect(raced).toBe(true);
		expect(done).not.toBeNull();
		const events = await store.readEvents(progressRef());
		expect(legacyIn(events)).toEqual([]);
		const shown = (await view()).files.flatMap((f) => f.clusters);
		expect(shown.find((c) => c.key === k2)?.state).toBe("reviewed");
		expect(shown.find((c) => c.key === k1)?.state).toBe("reviewed");
	});

	it("on open: a snapshot that can't be built writes nothing (tried on the next open)", async () => {
		await oldReview();
		const tip = await store.tip(progressRef());
		expect(
			await convertProgress(store, id, "dan", {
				snapshots: async () => {
					throw new Error("commits not fetched");
				},
			}),
		).toBeNull();
		expect(await store.tip(progressRef())).toBe(tip);
		// The next open, with its snapshots, converts.
		expect(await svc.convertOldMarks(id, "dan")).toBe(true);
	});

	it("on open: a conversion that can't fold the same is recorded, and not tried again until an old mark lands on top", async () => {
		await oldReview();
		// A snapshot of another revision: the conversion can't hold.
		expect(
			await convertProgress(store, id, "dan", {
				snapshots: async () => otherSnap,
			}),
		).not.toBeNull();
		let events = await store.readEvents(progressRef());
		expect(legacyIn(events).length).toBeGreaterThan(0);
		expect(events.find((e) => e.type === "compacted")?.details).toEqual({
			unconverted: true,
		});
		const tip = await store.tip(progressRef());
		expect(await svc.convertOldMarks(id, "dan")).toBe(false);
		expect(await store.tip(progressRef())).toBe(tip);
		// An older crb writes an old mark on top: the next open tries again.
		await store.appendEvent(
			progressRef(),
			"crb: old mark",
			newEvent("cluster-state", "dan", {
				patchset: snap.revision,
				cluster: k2,
				path: "x",
				state: "reviewed",
			}),
			"dan",
		);
		expect(await svc.convertOldMarks(id, "dan")).toBe(true);
		events = await store.readEvents(progressRef());
		expect(legacyIn(events)).toEqual([]);
	});

	it("rewrites the progress ref with no old mark left; every view the same", async () => {
		await oldReview();
		const before = await view();
		const result = await svc.compact(id, "dan");
		expect(result.skipped).toEqual([]);
		const events = await store.readEvents(progressRef());
		expect(
			events.filter((e) =>
				["cluster-state", "lines-state", "carried", "lines-carried"].includes(
					e.type,
				),
			),
		).toEqual([]);
		expect(events.some((e) => e.type === "line-marks")).toBe(true);
		expect(await view()).toEqual(before);
		// Compacted again later: nothing left to convert, nothing rewritten.
		const tip = await store.tip(progressRef());
		await svc.compact(id, "dan");
		expect(await store.tip(progressRef())).toBe(tip);
	});

	it("converts a ref an older crb compacted, once, though nothing sits on it", async () => {
		await oldReview();
		const before = await view();
		// As an older crb compacted it: one root commit, old marks verbatim.
		const all = await store.readEvents(progressRef());
		const root = await store.commit(
			null,
			"crb: compacted 3 commits",
			all,
			"dan",
		);
		await store.transaction([
			{
				ref: progressRef(),
				newOid: root,
				oldOid: await store.tip(progressRef()),
			},
		]);
		await svc.compact(id, "dan");
		const events = await store.readEvents(progressRef());
		expect(events.some((e) => e.type === "cluster-state")).toBe(false);
		expect(await view()).toEqual(before);
	});

	it("keeps the lines when a snapshot can't be built, and tries again next time (no marker)", async () => {
		await oldReview();
		// The pin and the record point at nothing a snapshot can be built from.
		await runGit(repo, [
			"update-ref",
			"-d",
			`refs/crb/reviews/${id}/reviewers/dan/patchsets/1`,
		]);
		const original = await store.readEvents(progressRef());
		const forged = original.map((e) =>
			e.type === "patchset-started" ? { ...e, head: "f".repeat(40) } : e,
		);
		const root = await store.commit(null, "crb: forged", forged, "dan");
		await store.transaction([
			{
				ref: progressRef(),
				newOid: root,
				oldOid: await store.tip(progressRef()),
			},
		]);
		await svc.compact(id, "dan");
		const events = await store.readEvents(progressRef());
		expect(events.some((e) => e.type === "cluster-state")).toBe(true);
		// Nothing recorded, nothing rewritten: maybe a transient failure.
		expect(events.some((e) => e.type === "compacted")).toBe(false);
		expect(await store.tip(progressRef())).toBe(root);
	});

	it("records a conversion that can't fold the same, and doesn't try it again", async () => {
		await oldReview();
		// PS1's pin names another snapshot (the same tree, another head).
		await runGit(repo, [
			"update-ref",
			`refs/crb/reviews/${id}/reviewers/dan/patchsets/1`,
			rewrittenHead,
		]);
		await svc.compact(id, "dan");
		const events = await store.readEvents(progressRef());
		expect(events.some((e) => e.type === "cluster-state")).toBe(true);
		const marker = events.find((e) => e.type === "compacted");
		expect(marker?.details).toEqual({ unconverted: true });
		const tip = await store.tip(progressRef());
		await svc.compact(id, "dan");
		expect(await store.tip(progressRef())).toBe(tip);
	});
});

describe("reading old marks costs only what is asked (CAR-373)", () => {
	const FIRST: PatchsetStart = {
		since: null,
		shape: null,
		baseBranch: null,
		interdiff: null,
		carried: [],
	};
	const oldMark = (key: string) =>
		store.appendEvent(
			progressRef(),
			"crb: old mark",
			newEvent("cluster-state", "dan", {
				patchset: snap.revision,
				cluster: key,
				path: "x",
				state: "reviewed",
			}),
			"dan",
		);

	it("builds an earlier patch set's snapshot only for a view that reads it; an unchanged ref folds once", async () => {
		await svc.ensurePatchset(id, "dan", snap, FIRST);
		await oldMark(k1);
		await svc.ensurePatchset(id, "dan", otherSnap, {
			...FIRST,
			since: 1,
			shape: "S1",
		});
		const built: number[] = [];
		const counting = new ReviewService(store, async (record) => {
			built.push(record.number);
			return record.number === 1 ? snap : otherSnap;
		});
		// The latest (PS2) holds no old mark and carries nothing: no build.
		const latest = await counting.getProgress(id, "dan");
		expect(built).toEqual([]);
		expect(() => statesOf(latest, snap)).toThrow();
		// Asked for PS1: built once, and the unchanged ref's fold is kept.
		const ps1 = await counting.getProgress(id, "dan", [], [snap.revision]);
		expect(built).toEqual([1]);
		expect(statesOf(ps1, snap).get(k1)).toEqual({ state: "reviewed" });
		expect(await counting.getProgress(id, "dan", [], [snap.revision])).toBe(
			ps1,
		);
	});
});

describe("recordLayout (CAR-240)", () => {
	const human = { by: "human" } as const;
	const agent = { name: "claude", version: "1" };
	/** mod.ts: two clusters (lines 2 and 9), each a removed and an added line. */
	const file = () => {
		const f = snap.files.find((x) => x.path === "mod.ts");
		if (!f) throw new Error("no mod.ts");
		return f;
	};
	const rows = () => orderedRows(file().clusters).rows;
	const ids = () =>
		fileLayout(file().clusters, undefined).clusters.map((c) => c.id);
	/** Split mod.ts's first cluster after its first row. */
	const splitFirst = () => {
		const [first] = rows();
		return { op: "split", from: first, to: first } as LayoutEdit;
	};
	const events = () => store.readEvents(progressRef());
	const layoutOf = (progress: ProgressState, s = snap) =>
		progress.layouts.get(s.revision)?.get("mod.ts");
	const subjects = async () =>
		(await runGit(repo, ["log", "--format=%s", progressRef()]))
			.trim()
			.split("\n");

	it("split writes one cluster-layout, by human, no mark changes", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		const before = await svc.getProgress(id, "dan", [snap]);
		const marks = structuredClone(before.marks.get(snap.revision));
		const count = (await events()).length;
		const after = await svc.recordLayout(
			id,
			"dan",
			snap,
			"mod.ts",
			splitFirst(),
			human,
		);
		expect(after.marks.get(snap.revision)).toEqual(marks);
		expect(statesOf(after)).toEqual(statesOf(before));
		const written = (await events()).slice(count);
		expect(written).toHaveLength(1);
		const [e] = written;
		expect(e).toMatchObject({
			type: "cluster-layout",
			by: "human",
			actor: "dan",
			patchset: snap.revision,
			path: "mod.ts",
			joins: [],
		});
		expect(e).not.toHaveProperty("state");
		expect(e).not.toHaveProperty("agent");
		const cuts = (e as { cuts: { by: string }[] }).cuts;
		expect(cuts.length).toBeGreaterThan(0);
		expect(cuts.every((c) => c.by === "h")).toBe(true);
		expect(layoutOf(after)?.cuts).toEqual(cuts);
		expect((await subjects())[0]).toBe("crb: split clusters in mod.ts");
	});

	it("merge and reset: their subjects; a reset of nothing writes nothing", async () => {
		const [a, b] = ids();
		await svc.recordLayout(
			id,
			"dan",
			snap,
			"mod.ts",
			{ op: "merge", ids: [a as string, b as string] },
			human,
		);
		expect((await subjects())[0]).toBe("crb: merged clusters in mod.ts");
		const merged = await svc.getProgress(id, "dan", [snap]);
		expect(fileLayout(file().clusters, layoutOf(merged)).clusters).toHaveLength(
			1,
		);
		const reset = await svc.recordLayout(
			id,
			"dan",
			snap,
			"mod.ts",
			{ op: "reset" },
			human,
		);
		expect((await subjects())[0]).toBe("crb: reset clusters in mod.ts");
		expect(layoutOf(reset)).toBeUndefined();
		expect((await events()).at(-1)).toMatchObject({
			type: "cluster-layout",
			cuts: null,
			joins: null,
		});
		const count = (await events()).length;
		await svc.recordLayout(id, "dan", snap, "mod.ts", { op: "reset" }, human);
		expect(await events()).toHaveLength(count);
	});

	it("an edit on a snapshot that is no patch set yet starts it, in the same commit history", async () => {
		const progress = await svc.recordLayout(
			id,
			"dan",
			snap,
			"mod.ts",
			splitFirst(),
			human,
		);
		expect(progress.patchset).toMatchObject({
			number: 1,
			revision: snap.revision,
		});
		expect((await events()).map((e) => e.type)).toEqual([
			"patchset-started",
			"cluster-layout",
		]);
		// A later snapshot with a start starts PS2, then takes the layout.
		const next = await svc.recordLayout(
			id,
			"dan",
			otherSnap,
			"mod.ts",
			splitFirst(),
			human,
			{
				since: 1,
				shape: "S1",
				baseBranch: "main",
				interdiff: "available",
				carried: [],
			},
		);
		expect(next.patchset?.number).toBe(2);
		expect(layoutOf(next, otherSnap)).toBeDefined();
		expect((await events()).slice(-2).map((e) => e.type)).toEqual([
			"patchset-started",
			"cluster-layout",
		]);
	});

	it("a merge of carried clusters on a snapshot that is no patch set yet is checked against the carried layout, and lands", async () => {
		await svc.recordLayout(id, "dan", snap, "mod.ts", splitFirst(), human);
		const split = layoutOf(await svc.getProgress(id, "dan", [snap]));
		if (!split) throw new Error("no split");
		// otherSnap has snap's diff: the split carries as it is.
		const carried = fileLayout(file().clusters, split).clusters.map(
			(c) => c.id,
		);
		expect(carried).toHaveLength(3);
		const [a, b] = carried;
		const progress = await svc.recordLayout(
			id,
			"dan",
			otherSnap,
			"mod.ts",
			{ op: "merge", ids: [a as string, b as string] },
			human,
			{
				since: 1,
				shape: "S1",
				baseBranch: "main",
				interdiff: "available",
				carried: [],
				layoutCarried: { from: 1, files: [{ path: "mod.ts", ...split }] },
			},
		);
		expect(progress.patchset?.number).toBe(2);
		expect((await events()).slice(-3).map((e) => [e.type, e.by])).toEqual([
			["patchset-started", "human"],
			["layout-carried", "auto"],
			["cluster-layout", "human"],
		]);
		// Merged back to the default clusters: nothing stored (undo, not a
		// stack).
		const merged = layoutOf(progress, otherSnap);
		expect(merged).toBeUndefined();
		expect(
			fileLayout(file().clusters, merged).clusters.map((c) => c.id),
		).toEqual(ids());
	});

	it("an unknown snapshot without a start, once a patch set exists, is stale", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		const write = svc.recordLayout(
			id,
			"dan",
			otherSnap,
			"mod.ts",
			splitFirst(),
			human,
		);
		await expect(write).rejects.toBeInstanceOf(StaleSnapshotError);
		await expect(write).rejects.not.toBeInstanceOf(ReadOnlyPatchsetError);
	});

	it("an earlier patch set is read-only", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		await svc.ensurePatchset(id, "dan", otherSnap, {
			since: 1,
			shape: "S1",
			baseBranch: "main",
			interdiff: "available",
			carried: [],
		});
		const count = (await events()).length;
		await expect(
			svc.recordLayout(id, "dan", snap, "mod.ts", splitFirst(), human),
		).rejects.toBeInstanceOf(ReadOnlyPatchsetError);
		expect(await events()).toHaveLength(count);
	});

	it("refused edit names the ids, and writes nothing", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		const count = (await events()).length;
		const [a] = ids();
		const write = svc.recordLayout(
			id,
			"dan",
			snap,
			"mod.ts",
			{ op: "merge", ids: [a as string, "o999", "n998"] },
			human,
		);
		await expect(write).rejects.toBeInstanceOf(LayoutRefusedError);
		const error = (await write.catch((e) => e)) as LayoutRefusedError;
		expect(error.ids).toEqual(["o999", "n998"]);
		expect(error.reason).toContain("o999");
		expect(error).not.toBeInstanceOf(RefusedChangeError);
		expect(await events()).toHaveLength(count);
	});

	it("a merge refused on a snapshot that is no patch set yet starts nothing", async () => {
		const [a] = ids();
		const write = svc.recordLayout(
			id,
			"dan",
			snap,
			"mod.ts",
			{ op: "merge", ids: [a as string, "o999"] },
			human,
		);
		await expect(write).rejects.toBeInstanceOf(LayoutRefusedError);
		expect(((await write.catch((e) => e)) as LayoutRefusedError).ids).toEqual([
			"o999",
		]);
		expect(await events()).toEqual([]);
	});

	it("a split refused on a snapshot that is no patch set yet starts nothing", async () => {
		const write = svc.recordLayout(
			id,
			"dan",
			snap,
			"mod.ts",
			{ op: "split", from: ["n", 999], to: ["n", 999] },
			human,
		);
		await expect(write).rejects.toBeInstanceOf(LayoutRefusedError);
		expect(await events()).toEqual([]);
	});

	it("an unknown path, or a file with no line clusters, is refused", async () => {
		const noLines = snap.files.find((f) =>
			f.clusters.every((c) => c.kind !== "lines"),
		);
		expect(noLines).toBeDefined();
		for (const path of ["nope.ts", noLines?.path as string]) {
			await expect(
				svc.recordLayout(id, "dan", snap, path, { op: "reset" }, human),
			).rejects.toBeInstanceOf(LayoutRefusedError);
		}
		expect(await events()).toEqual([]);
	});

	it("an ai edit records the agent", async () => {
		await svc.recordLayout(id, "dan", snap, "mod.ts", splitFirst(), {
			by: "ai",
			agent,
		});
		const e = (await events()).at(-1);
		expect(e).toMatchObject({ type: "cluster-layout", by: "ai", agent });
		const cuts = (e as { cuts: { by: string }[] }).cuts;
		expect(cuts.every((c) => c.by === "claude")).toBe(true);
	});

	it("concurrent split and mark both land", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		// Another process marks after this layout write read the ref and
		// before its compare-and-swap: the layout is built again and lands.
		const other = new ReviewService(new RefStore(repo));
		const transaction = store.transaction.bind(store);
		let raced = false;
		const spy = vi
			.spyOn(store, "transaction")
			.mockImplementation(async (updates) => {
				if (!raced && updates.some((u) => u.ref === progressRef())) {
					raced = true;
					await other.recordStates(id, "dan", snap, [
						{ key: k2, state: "reviewed" },
					]);
				}
				return transaction(updates);
			});
		try {
			await svc.recordLayout(id, "dan", snap, "mod.ts", splitFirst(), human);
		} finally {
			spy.mockRestore();
		}
		expect(raced).toBe(true);
		const progress = await svc.getProgress(id, "dan", [snap]);
		expect(statesOf(progress).get(k2)).toEqual({ state: "reviewed" });
		expect(layoutOf(progress)?.cuts.length).toBeGreaterThan(0);
		expect((await events()).slice(-2).map((e) => e.type)).toEqual([
			"line-marks",
			"cluster-layout",
		]);
	});

	it("two layout writes that race compose: the loser edits the winner's layout", async () => {
		await svc.recordStates(id, "dan", snap, [{ key: k1, state: "reviewed" }]);
		const r = rows();
		// The second cluster's first row: split it off from its second.
		const second = orderedRows(file().clusters);
		const at = second.piece.findIndex((p) => p !== second.piece[0]);
		const other = new ReviewService(new RefStore(repo));
		const transaction = store.transaction.bind(store);
		let raced = false;
		const spy = vi
			.spyOn(store, "transaction")
			.mockImplementation(async (updates) => {
				if (!raced && updates.some((u) => u.ref === progressRef())) {
					raced = true;
					await other.recordLayout(
						id,
						"dan",
						snap,
						"mod.ts",
						{
							op: "split",
							from: r[at] as LayoutRow,
							to: r[at] as LayoutRow,
						},
						human,
					);
				}
				return transaction(updates);
			});
		try {
			await svc.recordLayout(id, "dan", snap, "mod.ts", splitFirst(), human);
		} finally {
			spy.mockRestore();
		}
		expect(raced).toBe(true);
		const progress = await svc.getProgress(id, "dan", [snap]);
		// Both clusters split in two: four.
		expect(
			fileLayout(file().clusters, layoutOf(progress)).clusters,
		).toHaveLength(4);
	});
});
