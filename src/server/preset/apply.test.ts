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
import {
	createBareRepo,
	createGitFixture,
	GIT_TEST_TIMEOUTS,
	type GitFixture,
} from "../../../test/git-fixture.js";
import type { PresetFile, PresetMark } from "../../shared/preset/file.js";
import type { Snapshot } from "../../shared/types.js";
import { closeCatFiles } from "../catFile.js";
import { buildSnapshot } from "../diff/snapshot.js";
import { runGit } from "../git.js";
import { buildReviewView } from "../review/coverage.js";
import { RefStore } from "../review/refStore.js";
import { type ReviewPr, ReviewService } from "../review/reviews.js";
import { applyPreset, applyTestHooks } from "./apply.js";
import type { LoadedPreset } from "./fetch.js";

vi.setConfig(GIT_TEST_TIMEOUTS);

const t = (...lines: string[]) => `${lines.join("\n")}\n`;
let fx: GitFixture;
let base: string;
let heads: [string, string, string];

beforeAll(() => {
	fx = createGitFixture([
		{ message: "base", files: { "a.txt": t("x"), "keep.txt": t("k") } },
		{
			message: "PS1",
			files: { "a.txt": t("x", "alpha", "beta"), "b.txt": t("one") },
		},
		{
			message: "PS2",
			files: { "a.txt": t("x", "alpha", "beta", "gamma") },
			delete: ["b.txt"],
		},
		{
			message: "PS3",
			files: { "a.txt": t("x", "alpha", "beta", "gamma", "delta") },
		},
	]);
	base = fx.shas[0] as string;
	heads = fx.shas.slice(1) as [string, string, string];
});
afterAll(() => fx.cleanup());

let repo: string;
let cleanup: () => void;
let svc: ReviewService;
let counter = 0;
const pr = (): ReviewPr => ({
	owner: "gilthans",
	repo: "carbonless-gallery",
	number: ++counter,
	url: `https://github.com/gilthans/carbonless-gallery/pull/${counter}`,
	baseBranch: "main",
	headBranch: "case/x",
	headRepo: "gilthans/carbonless-gallery",
});

beforeEach(async () => {
	({ path: repo, cleanup } = createBareRepo());
	await runGit(repo, ["fetch", "--quiet", fx.path, "main:refs/heads/main"]);
	svc = new ReviewService(new RefStore(repo));
});
afterEach(async () => {
	applyTestHooks.failAt = null;
	applyTestHooks.untagged = false;
	await closeCatFiles();
	cleanup();
});

const COMMIT = "c0ffee0".padEnd(40, "0");
const loaded = (
	marks: PresetMark[][],
): Extract<LoadedPreset, { ok: true }> => ({
	ok: true,
	name: "crb-preset/probe",
	commit: COMMIT,
	preset: {
		v: 1,
		patchsets: heads.map((head, i) => ({ head, base, marks: marks[i] ?? [] })),
	} satisfies PresetFile,
});

const CASE: PresetMark[][] = [
	[{ do: "review-remaining" }],
	[{ do: "tick", since: 1, file: "a.txt", lines: ["+ gamma"] }],
	[
		{ do: "review-remaining", since: 2, file: "a.txt" },
		{ do: "tick", file: "a.txt", lines: ["nope"] },
	],
];

const ctx = async (viewer = "dan") => ({
	repo,
	reviews: svc,
	reviewId: await svc.findOrCreateReview(pr(), viewer),
	viewer,
	baseBranch: "main",
});

const viewOf = async (reviewId: string, viewer: string, head: string) => {
	const snap: Snapshot = await buildSnapshot(repo, base, head);
	return buildReviewView(snap, await svc.getProgress(reviewId, viewer, [snap]));
};

describe("applyPreset", () => {
	it("applies PS1…PS3 with the engine's carries, the since marks and the full-diff marks", async () => {
		const c = await ctx();
		const r = await applyPreset(c, loaded(CASE));
		expect(r).toMatchObject({ applied: 3, of: 3, stopped: null });
		const progress = await svc.getPatchsets(c.reviewId, "dan");
		expect(progress.patchsets.map((p) => p.head)).toEqual(heads);
		// PS1 all reviewed by review-remaining.
		const v1 = await viewOf(c.reviewId, "dan", heads[0]);
		expect(v1.progress.lines.reviewed).toBe(v1.progress.lines.total);
		// PS2: alpha and beta came by the engine's carry, gamma by the since tick.
		const v2 = await viewOf(c.reviewId, "dan", heads[1]);
		expect(v2.progress.lines.reviewed).toBe(v2.progress.lines.total);
		// PS3: delta by the since view's review-remaining: all of it.
		const v3 = await viewOf(c.reviewId, "dan", heads[2]);
		expect(v3.progress.lines.reviewed).toBe(v3.progress.lines.total);
	});

	it("without the since tick, PS2's gamma stays unreviewed: the carry alone never marks it", async () => {
		const c = await ctx();
		await applyPreset(c, loaded([CASE[0] as PresetMark[], [], []]));
		const v2 = await viewOf(c.reviewId, "dan", heads[1]);
		expect(v2.progress.lines.total - v2.progress.lines.reviewed).toBe(1);
	});

	it("tags every event; starts carry the count; marks are the human's", async () => {
		const c = await ctx();
		await applyPreset(c, loaded(CASE));
		const events = await svc.progressEvents(c.reviewId, "dan");
		expect(events.length).toBeGreaterThan(3);
		for (const e of events) expect(e.details?.preset).toBe("probe@c0ffee0");
		const starts = events.filter((e) => e.type === "patchset-started");
		expect(starts).toHaveLength(3);
		for (const s of starts) expect(s.details?.presetPatchsets).toBe(3);
		for (const e of events.filter((e) =>
			["line-marks", "since-lines-state"].includes(e.type),
		)) {
			expect(e.by).toBe("human");
		}
	});

	it("lists a dropped mark with its patch set, file, line and why; nothing else changes", async () => {
		const c = await ctx();
		const r = await applyPreset(c, loaded(CASE));
		expect(r.dropped).toEqual([
			{
				patchset: 3,
				file: "a.txt",
				line: "nope",
				why: 'no changed line "nope" in a.txt',
			},
		]);
	});

	it("a since tick of a gone piece writes since-lines-state, an owned one line-marks; the rest stays unreviewed", async () => {
		const c = await ctx();
		await applyPreset(
			c,
			loaded([
				[],
				[
					{ do: "tick", since: 1, file: "b.txt", lines: ["- one"] },
					{ do: "tick", since: 1, file: "a.txt", lines: ["gamma"] },
				],
				[],
			]),
		);
		const events = await svc.progressEvents(c.reviewId, "dan");
		const types = events.map((e) => e.type);
		expect(types).toContain("since-lines-state");
		expect(types).toContain("line-marks");
		// alpha and beta were never marked at PS1: still unreviewed at PS2.
		const v2 = await viewOf(c.reviewId, "dan", heads[1]);
		expect(v2.progress.lines.reviewed).toBe(1);
	});

	it("never writes into a review that has a patch set", async () => {
		const c = await ctx();
		const snap = await buildSnapshot(repo, base, heads[0]);
		await svc.ensurePatchset(c.reviewId, "dan", snap, {
			since: null,
			shape: null,
			baseBranch: "main",
			interdiff: null,
			carried: [],
		});
		const ref = `refs/crb/reviews/${c.reviewId}/reviewers/dan/progress`;
		const tip = await runGit(repo, ["rev-parse", ref]);
		expect(await applyPreset(c, loaded(CASE))).toMatchObject({
			applied: 0,
			stopped: "started",
		});
		expect(await runGit(repo, ["rev-parse", ref])).toBe(tip);
	});

	it("two applies at once on one review write one set of patch sets", async () => {
		const c = await ctx();
		const [a, b] = await Promise.all([
			applyPreset(c, loaded(CASE)),
			applyPreset(c, loaded(CASE)),
		]);
		expect([a.stopped, b.stopped].sort()).toEqual([null, "started"].sort());
		expect((await svc.getPatchsets(c.reviewId, "dan")).patchsets).toHaveLength(
			3,
		);
	});

	it("a failure on PS2 stops there: PS1 written, the rest not", async () => {
		const c = await ctx();
		applyTestHooks.failAt = 2;
		expect(await applyPreset(c, loaded(CASE))).toMatchObject({
			applied: 1,
			stopped: "failed",
		});
		expect((await svc.getPatchsets(c.reviewId, "dan")).patchsets).toHaveLength(
			1,
		);
	});

	it("refuses two patch sets of one snapshot before writing anything", async () => {
		const c = await ctx();
		const l = loaded(CASE);
		// The parse refuses the same pair twice; the apply checks the
		// snapshots (another base with the same merge base is the same).
		l.preset.patchsets[1] = { head: heads[0], base, marks: [] };
		const r = await applyPreset(c, l);
		expect(r).toMatchObject({ applied: 0, stopped: "failed" });
		expect(r.error).toMatch(/repeats patch set 1/);
		expect((await svc.getPatchsets(c.reviewId, "dan")).patchset).toBeNull();
	});

	it("storage (principle 3): the same refs as the case walked untagged; the bytes differ by the tags only", async () => {
		const sizes = async (reviewId: string) => {
			const refs = (
				await runGit(repo, [
					"for-each-ref",
					"--format=%(refname)",
					`refs/crb/reviews/${reviewId}/`,
				])
			)
				.trim()
				.split("\n")
				.map((r) => r.replace(reviewId, "ID"));
			const progress = `refs/crb/reviews/${reviewId}/reviewers/dan/progress`;
			const commits = (await runGit(repo, ["rev-list", progress]))
				.trim()
				.split("\n");
			let bytes = 0;
			// Events live in the commits' messages (refStore.ts).
			for (const commit of commits) {
				bytes += Number(
					(await runGit(repo, ["cat-file", "-s", commit])).trim(),
				);
			}
			return { refs, bytes };
		};
		const tagged = await ctx();
		await applyPreset(tagged, loaded(CASE));
		applyTestHooks.untagged = true;
		const hand = await ctx();
		await applyPreset(hand, loaded(CASE));
		const a = await sizes(tagged.reviewId);
		const b = await sizes(hand.reviewId);
		expect(a.refs).toEqual(b.refs);
		const events = await svc.progressEvents(tagged.reviewId, "dan");
		// A start's tag (with the count) is on its carries too.
		const starts = events.filter(
			(e) => e.details?.presetPatchsets !== undefined,
		).length;
		const markTag = ',"details":{"preset":"probe@c0ffee0"}'.length;
		const startTag = ',"details":{"preset":"probe@c0ffee0","presetPatchsets":3}'
			.length;
		expect(a.bytes - b.bytes).toBe(
			markTag * (events.length - starts) + startTag * starts,
		);
		console.log(
			`preset storage: ${a.refs.length} refs; progress events ${a.bytes} bytes tagged, ${b.bytes} bytes untagged (${events.length} events)`,
		);
	});

	it("S12: a since review-remaining marks a file-level change new since, as the page does", async () => {
		const mode = createGitFixture([
			{ message: "base", files: { "a.txt": t("x") } },
			{ message: "PS1", files: { "a.txt": t("x", "alpha") } },
			{
				message: "PS2",
				files: { "a.txt": t("x", "alpha", "beta") },
				chmod: { "a.txt": "755" },
			},
		]);
		try {
			await runGit(repo, [
				"fetch",
				"--quiet",
				mode.path,
				"main:refs/heads/mode",
			]);
			const [b0, h1, h2] = mode.shas as [string, string, string];
			const c = await ctx();
			const r = await applyPreset(c, {
				ok: true,
				name: "crb-preset/mode",
				commit: COMMIT,
				preset: {
					v: 1,
					patchsets: [
						{ head: h1, base: b0, marks: [{ do: "review-remaining" }] },
						{
							head: h2,
							base: b0,
							marks: [{ do: "review-remaining", since: 1, file: "a.txt" }],
						},
					],
				},
			});
			expect(r).toMatchObject({ applied: 2, stopped: null, dropped: [] });
			const snap = await buildSnapshot(repo, b0, h2);
			const view = buildReviewView(
				snap,
				await svc.getProgress(c.reviewId, "dan", [snap]),
			);
			const level = view.files
				.find((f) => f.path === "a.txt")
				?.clusters.filter((cl) => cl.kind === "file");
			expect(level?.length).toBeGreaterThan(0);
			for (const cl of level ?? []) expect(cl.state).toBe("reviewed");
		} finally {
			mode.cleanup();
		}
	});

	it("a since mark with no interdiff is dropped and counted, with a file or without (CAR-608)", async () => {
		// PS2 on a rewritten base: the two share no commit.
		const other = createGitFixture([
			{ message: "new root", files: { "a.txt": t("x"), "keep.txt": t("k") } },
			{ message: "PS2", files: { "a.txt": t("x", "alpha", "beta") } },
		]);
		try {
			await runGit(repo, [
				"fetch",
				"--quiet",
				other.path,
				"main:refs/heads/other",
			]);
			const [b2, h2] = other.shas as [string, string];
			const mark = { do: "review-remaining", since: 1 } as const;
			const r = await applyPreset(await ctx(), {
				ok: true,
				name: "crb-preset/no-interdiff",
				commit: COMMIT,
				preset: {
					v: 1,
					patchsets: [
						{ head: heads[0], base, marks: [{ do: "review-remaining" }] },
						{ head: h2, base: b2, marks: [{ ...mark, file: "a.txt" }, mark] },
					],
				},
			});
			expect(r.dropped).toEqual([
				{ patchset: 2, file: "a.txt", line: null, why: "no since view" },
				{ patchset: 2, file: null, line: null, why: "no since view" },
			]);
		} finally {
			other.cleanup();
		}
	});
});
