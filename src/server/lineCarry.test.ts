import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prView } from "../../test/fake-gh/scenario";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../test/pr-fixture";
import {
	type SincePiece,
	sinceOnlyPieces,
	sincePieceChanges,
	sinceToggleChange,
	sinceUnits,
	toggleChange,
} from "../shared/pieces";
import type {
	ClusterView,
	RereviewAnswer,
	ReviewView,
	StateChange,
} from "../shared/types";
import { Session } from "./session";

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

/*
 * CAR-195: a cluster reviewed in PS1 that PS2 grows. The base has a
 * constant and a blank line; PS1 adds a comment and a set after them, and
 * git's diff takes PS1's *second* blank as the added one (comment, set,
 * blank). PS2 adds a second constant above the blank and changes the
 * comment and the set: its diff takes the *first* blank as added (const,
 * blank, comment, set). The since view shows the const and the changed
 * lines; the blank is unchanged since PS1, where it was the base's blank,
 * the twin of the reviewed added blank (the same diff, slid by a line).
 * Ticking every piece must leave the cluster reviewed.
 */
const lines = (...body: string[]) =>
	`${[
		"class Kinds",
		"{",
		'    private const string Name = "kinds";',
		...body,
		"",
		"    public static bool IsPlain(string kind)",
		"    {",
		'        return kind == "a";',
		"    }",
		"}",
	].join("\n")}\n`;
const BASE = lines();
const PS1 = lines(
	"",
	"    // The plain kinds, any case.",
	'    private static readonly HashSet<string> Plain = new(["a", "b"]);',
);
const PS2_ADDED = [
	'    private const string Extra = "c";',
	"",
	"    // The plain kinds and the extra one, any case.",
	'    private static readonly HashSet<string> Plain = new(["a", "b", Extra]);',
];
const PS2 = lines(...PS2_ADDED);
const PATH = "Kinds.cs";

describe("line carry from the compared patch set (CAR-195)", () => {
	let pr: PrFixture;
	beforeEach(() => {
		pr = createPrFixture();
	});
	afterEach(() => pr.cleanup());

	const repoGit = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: pr.repo.path,
			encoding: "utf8",
			env: testGitEnv(),
		}).trim();
	/** A commit on `parent` with these files (a worktree of the GitHub-side repo). */
	const commitOn = (parent: string, files: Record<string, string>) => {
		const dir = mkdtempSync(join(tmpdir(), "crb-carry-"));
		repoGit("worktree", "add", "--quiet", "--detach", dir, parent);
		const w = (...args: string[]) =>
			execFileSync("git", args, {
				cwd: dir,
				encoding: "utf8",
				env: testGitEnv(),
			}).trim();
		for (const [name, content] of Object.entries(files)) {
			mkdirSync(dirname(join(dir, name)), { recursive: true });
			writeFileSync(join(dir, name), content);
		}
		w("add", "--all");
		w("commit", "--quiet", "-m", "change");
		const sha = w("rev-parse", "HEAD");
		repoGit("worktree", "remove", "--force", dir);
		rmSync(dir, { recursive: true, force: true });
		return sha;
	};
	/** The PR's head is `head` (GitHub's ref and the fake gh's view). */
	const push = (head: string) => {
		repoGit("update-ref", "refs/pull/12/head", head);
		pr.scenario({
			prs: {
				12: { view: prView({ headRefOid: head, baseRefName: "main" }) },
			},
		});
		return head;
	};
	/** The answer for `head` since patch set `since`, once the engine has it. */
	const settled = async (s: Session, head: string, since = 1) => {
		for (;;) {
			const answer = await s.rereview(since, { head });
			if (!("pending" in answer)) return answer;
			await new Promise((r) => setTimeout(r, 20));
		}
	};
	const fileOf = (view: ReviewView, path = PATH) => {
		const f = view.files.find((f) => f.path === path);
		if (!f) throw new Error(`no ${path}`);
		return f;
	};
	/** The cluster PS2 grew: its added lines are PS2_ADDED. */
	const grown = (view: ReviewView): ClusterView => {
		const c = fileOf(view).clusters.find((c) => c.added[0] === PS2_ADDED[0]);
		if (!c) throw new Error("no grown cluster");
		return c;
	};

	/**
	 * Main gets the base, PS1 is pushed and marked (`mark` says how, from
	 * its review), then PS2 (`ps2` builds it) is viewed since PS1.
	 */
	async function toPs2(
		mark: (view: ReviewView) => StateChange[],
		ps2: (base: string, ps1: string) => string = (_, ps1) =>
			commitOn(ps1, { [PATH]: PS2 }),
		extra: Record<string, string> = {},
	) {
		const base = commitOn(pr.mergeBase, { [PATH]: BASE });
		pr.moveMain(base);
		const ps1 = push(commitOn(base, { [PATH]: PS1, ...extra }));
		const s = await Session.open(pr.arg, process.cwd());
		const first = await s.review();
		await s.setStates(first.revision, mark(first));
		const head = push(ps2(base, ps1));
		await s.checkHead();
		const answer = await settled(s, head);
		expect(answer.interdiff).toBe("available");
		const view = await s.viewHead(head);
		const since = await s.interdiffHunks(1, view.revision, fileOf(view).index);
		return { s, view, since, answer };
	}

	/**
	 * Ticks every since-view piece of the file, as the page does: the grown
	 * cluster's pieces on its lines, the rest (PS1's lines PS2 changed) on
	 * the file's since mark.
	 */
	async function tickEveryPiece(
		s: Session,
		start: ReviewView,
		pieces: readonly SincePiece[],
	): Promise<ReviewView> {
		let view = start;
		const key = grown(view).key;
		const owned = pieces.filter((p) => p.key === key && p.owns);
		expect(owned.length).toBeGreaterThan(1);
		for (const p of owned) {
			// As the page does: a piece's rest with it (CAR-429).
			view = await s.setStates(
				view.revision,
				sincePieceChanges(grown(view), p, view.sinceMarks, 1, PATH),
			);
		}
		const keys = new Set(fileOf(view).clusters.map((c) => c.key));
		for (const p of sinceOnlyPieces(pieces, keys)) {
			view = await s.setStates(view.revision, [
				sinceToggleChange(view.sinceMarks, 1, PATH, p),
			]);
		}
		return view;
	}

	const wholeFile = (view: ReviewView): StateChange[] =>
		fileOf(view).clusters.map((c) => ({ key: c.key, state: "reviewed" }));
	/** The since view's units of the file still to read (what its counts and "done" go by). */
	const openUnits = (answer: RereviewAnswer, view: ReviewView) =>
		sinceUnits(
			answer.files,
			1,
			(i) => view.files.find((f) => f.index === i)?.clusters ?? [],
			view.sinceMarks,
		).filter((u) => u.path === PATH && u.open > 0);

	/** The view's marks on the grown cluster, as compared. */
	const marksOfGrown = (view: ReviewView) => {
		const { state, reviewedLines, crossedLines, linesCarried } = grown(view);
		return { state, reviewedLines, crossedLines, linesCarried };
	};

	it("reproduces: the blank reviewed in PS1 carries as reviewed without a tick; ticking the shown pieces finishes the cluster", async () => {
		const { s, view, since, answer } = await toPs2(wholeFile);
		expect(grown(view).added).toEqual(PS2_ADDED);
		// Before any mark on PS2 (provisional): the blank, index 1, carried.
		expect(marksOfGrown(view)).toEqual({
			state: "unreviewed",
			reviewedLines: [[1, 2]],
			crossedLines: undefined,
			linesCarried: { from: 1, lines: [[1, 2]] },
		});
		// No piece owns it: it is no unit of the since view.
		const owned = (since.pieces ?? []).flatMap((p) =>
			p.key === grown(view).key ? (p.owns ?? []) : [],
		);
		expect(owned).toEqual([
			[0, 1],
			[2, 4],
		]);
		const after = await tickEveryPiece(s, view, since.pieces ?? []);
		expect(openUnits(answer, after)).toEqual([]);
		// Done, and the blank still the engine's carry, not a tick (CAR-333).
		expect(marksOfGrown(after)).toEqual({
			state: "reviewed",
			reviewedLines: undefined,
			crossedLines: undefined,
			linesCarried: { from: 1, lines: [[1, 2]] },
		});
		expect(after.progress.clusters.reviewed).toBe(
			after.progress.clusters.total,
		);
		// A fresh open reads the same.
		const again = await Session.open(pr.arg, process.cwd());
		expect(grown(await again.review()).state).toBe("reviewed");
	});

	it("the carry is stored when PS2 starts: kept with no tick of its own, and undone by a mark in the full diff", async () => {
		// PS1 marks the cluster and another file; PS2's first mark is on the
		// other file, so the grown cluster holds nothing but the carry.
		const { s, view, answer } = await toPs2(
			(v) =>
				[...fileOf(v).clusters, ...fileOf(v, "other.txt").clusters].map(
					(c) => ({ key: c.key, state: "reviewed" }),
				),
			(_, ps1) => commitOn(ps1, { [PATH]: PS2, "other.txt": "other, again\n" }),
			{ "other.txt": "other\n" },
		);
		const started = await s.setStates(view.revision, [
			{
				key: fileOf(view, "other.txt").clusters[0]?.key ?? "",
				state: "reviewed",
			},
		]);
		expect(started.patchset).toBe(2);
		const carried = {
			state: "unreviewed",
			reviewedLines: [[1, 2]],
			crossedLines: undefined,
			linesCarried: { from: 1, lines: [[1, 2]] },
		};
		expect(marksOfGrown(started)).toEqual(carried);
		const again = await Session.open(pr.arg, process.cwd());
		expect(marksOfGrown(await again.review())).toEqual(carried);
		// Undo in the full diff: the box (mixed) marks all, then none.
		const all = await s.setStates(started.revision, [
			{ key: grown(started).key, state: "reviewed" },
		]);
		expect(grown(all).linesCarried).toBeUndefined();
		const none = await s.setStates(all.revision, [
			{ key: grown(all).key, state: "unreviewed" },
		]);
		expect(marksOfGrown(none)).toEqual({
			state: "unreviewed",
			reviewedLines: undefined,
			crossedLines: undefined,
			linesCarried: undefined,
		});
		// The blank is to read again in the full diff (principle 2); the
		// since view shows only what changed since PS1, which it didn't
		// (CAR-444).
		expect(grown(none).state).toBe("unreviewed");
		expect(openUnits(answer, none).filter((u) => u.rest === true)).toEqual([]);
	});

	it("a line not marked in PS1 doesn't carry: the since view shows nothing of it, the full diff has it to read (CAR-444)", async () => {
		// PS1 marks only another file: nothing of the cluster was reviewed.
		const { s, view, since, answer } = await toPs2(
			(v) =>
				fileOf(v, "other.txt").clusters.map((c) => ({
					key: c.key,
					state: "reviewed",
				})),
			undefined,
			{ "other.txt": "other\n" },
		);
		expect(grown(view).linesCarried).toBeUndefined();
		const pieces = since.pieces ?? [];
		// No piece owns the blank (line 1): it is unchanged since PS1.
		for (const p of pieces) {
			if (p.key === grown(view).key) expect(p.owns).not.toContainEqual([1, 2]);
		}
		const after = await tickEveryPiece(s, view, pieces);
		expect(grown(after)).toMatchObject({
			state: "unreviewed",
			reviewedLines: [
				[0, 1],
				[2, 4],
			],
		});
		// The since view reads done; the full diff still has the blank.
		expect(openUnits(answer, after)).toEqual([]);
		const done = await s.setStates(after.revision, [
			{ key: grown(after).key, state: "reviewed" },
		]);
		expect(grown(done).state).toBe("reviewed");
	});

	/** PS1's one cluster: comment (0), set (1), blank (2), marked line by line. */
	const ps1Lines =
		(reviewedLines: [number, number][], crossedLines: [number, number][]) =>
		(v: ReviewView): StateChange[] => [
			{
				key: (fileOf(v).clusters[0] as ClusterView).key,
				state: "unreviewed",
				reviewedLines,
				crossedLines,
			},
		];

	it("carries line by line: the blank reviewed in a mark of part of PS1's cluster carries", async () => {
		const { s, view, since } = await toPs2(ps1Lines([[1, 3]], [[0, 1]]));
		expect(grown(view).linesCarried).toEqual({ from: 1, lines: [[1, 2]] });
		const after = await tickEveryPiece(s, view, since.pieces ?? []);
		expect(grown(after).state).toBe("reviewed");
	});

	it("a line crossed off in PS1 carries as crossed off: ticking the shown pieces leaves it crossed, the file done", async () => {
		const { s, view, since, answer } = await toPs2(
			ps1Lines([[0, 2]], [[2, 3]]),
		);
		expect(marksOfGrown(view)).toEqual({
			state: "unreviewed",
			reviewedLines: undefined,
			crossedLines: [[1, 2]],
			linesCarried: { from: 1, lines: [[1, 2]] },
		});
		const after = await tickEveryPiece(s, view, since.pieces ?? []);
		// Done with a line crossed off: it counts as reviewed, as a file does.
		expect(grown(after)).toMatchObject({
			state: "reviewed",
			crossedLines: [[1, 2]],
		});
		expect(openUnits(answer, after)).toEqual([]);
	});

	it("carries across a rebase: the base moved on between PS1 and PS2", async () => {
		const later = (text: string) => text.replace('kind == "a"', 'kind == "b"');
		const { s, view, since, answer } = await toPs2(wholeFile, (base) => {
			const moved = commitOn(base, { [PATH]: later(BASE) });
			pr.moveMain(moved);
			return commitOn(moved, { [PATH]: later(PS2) });
		});
		expect(answer.shape.code).not.toBe("S1");
		expect(grown(view).added).toEqual(PS2_ADDED);
		expect(grown(view).linesCarried).toEqual({ from: 1, lines: [[1, 2]] });
		const after = await tickEveryPiece(s, view, since.pieces ?? []);
		expect(grown(after).state).toBe("reviewed");
		expect(openUnits(answer, after)).toEqual([]);
	});
	describe("ticking other lines of a cluster holding a line carry (CAR-333)", () => {
		/** PS3: PS2 (`ps2`, its head) and a file of its own (the grown cluster unchanged), viewed since PS2. */
		async function toPs3(s: Session, ps2: string) {
			const head = push(commitOn(ps2, { "third.txt": "third\n" }));
			await s.checkHead();
			expect((await settled(s, head, 2)).interdiff).toBe("available");
			const view = await s.viewHead(head);
			const since = await s.interdiffHunks(
				2,
				view.revision,
				fileOf(view).index,
			);
			return { view, since };
		}

		/** PS1 reviewed whole, PS2's grown cluster holding the blank's carry. */
		async function carriedPs2() {
			const out = await toPs2(wholeFile);
			expect(grown(out.view).linesCarried).toEqual({
				from: 1,
				lines: [[1, 2]],
			});
			return { ...out, ps2: out.answer.toHead };
		}
		const ownedPieces = (view: ReviewView, pieces: readonly SincePiece[]) =>
			pieces.filter((p) => p.key === grown(view).key && p.owns);

		it("ticking another line keeps the blank carried, in the full diff and on a fresh open", async () => {
			const { s, view, since } = await carriedPs2();
			const [first] = ownedPieces(view, since.pieces ?? []);
			const after = await s.setStates(view.revision, [
				toggleChange(grown(view), first?.owns ?? []),
			]);
			expect(marksOfGrown(after)).toEqual({
				state: "unreviewed",
				reviewedLines: [[0, 2]],
				crossedLines: undefined,
				linesCarried: { from: 1, lines: [[1, 2]] },
			});
			const again = await Session.open(pr.arg, process.cwd());
			expect(grown(await again.review()).linesCarried).toEqual({
				from: 1,
				lines: [[1, 2]],
			});
		});

		it("the server keeps a covering change by lines while the carry stands, whatever the client's view knew", async () => {
			const { s, view } = await carriedPs2();
			// A client whose view has no carry: it sends every line by lines.
			const after = await s.setStates(view.revision, [
				{
					key: grown(view).key,
					state: "unreviewed",
					reviewedLines: [[0, 4]],
				},
			]);
			expect(marksOfGrown(after)).toEqual({
				state: "reviewed",
				reviewedLines: undefined,
				crossedLines: undefined,
				linesCarried: { from: 1, lines: [[1, 2]] },
			});
		});

		it("the next push carries the lines the reviewer ticked and the blank carried into PS2 (CAR-443): nothing of it to read", async () => {
			const { s, view, since, ps2 } = await carriedPs2();
			const done = await tickEveryPiece(s, view, since.pieces ?? []);
			expect(grown(done).state).toBe("reviewed");
			const ps3 = await toPs3(s, ps2);
			// The cluster is no whole carry (its lines came two ways), but
			// every line of it carries: PS2's own ticks and its carried blank.
			expect(grown(ps3.view).carried).toBeUndefined();
			expect(marksOfGrown(ps3.view)).toEqual({
				state: "reviewed",
				reviewedLines: undefined,
				crossedLines: undefined,
				linesCarried: { from: 2, lines: [[0, 4]] },
			});
			// The since view (PS3 since PS2) has no box for it: the blank carried (CAR-443).
			const blank = (ps3.since.pieces ?? []).filter(
				(p) => p.key === grown(ps3.view).key && p.owns,
			);
			expect(blank).toEqual([]);
		});

		it("the whole-cluster box confirms the blank as the reviewer's: the next push carries the cluster whole", async () => {
			const { s, view, ps2 } = await carriedPs2();
			const done = await s.setStates(view.revision, [
				toggleChange(grown(view)),
			]);
			expect(marksOfGrown(done)).toEqual({
				state: "reviewed",
				reviewedLines: undefined,
				crossedLines: undefined,
				linesCarried: undefined,
			});
			const ps3 = await toPs3(s, ps2);
			expect(grown(ps3.view)).toMatchObject({
				state: "reviewed",
				carried: { from: 2 },
			});
		});

		it("unticking the blank makes it unreviewed; ticking it again makes it the reviewer's, and it carries", async () => {
			const { s, view, since, ps2 } = await carriedPs2();
			const done = await tickEveryPiece(s, view, since.pieces ?? []);
			const blank: [number, number][] = [[1, 2]];
			const unticked = await s.setStates(done.revision, [
				toggleChange(grown(done), blank),
			]);
			expect(marksOfGrown(unticked)).toEqual({
				state: "unreviewed",
				reviewedLines: [
					[0, 1],
					[2, 4],
				],
				crossedLines: undefined,
				linesCarried: undefined,
			});
			const ticked = await s.setStates(unticked.revision, [
				toggleChange(grown(unticked), blank),
			]);
			expect(marksOfGrown(ticked)).toEqual({
				state: "reviewed",
				reviewedLines: undefined,
				crossedLines: undefined,
				linesCarried: undefined,
			});
			const ps3 = await toPs3(s, ps2);
			expect(grown(ps3.view)).toMatchObject({
				state: "reviewed",
				carried: { from: 2 },
			});
		});
	});

	describe("carries through any number of patch sets (CAR-443)", () => {
		/**
		 * Pushes a commit on `parent` with `files`, waits for the engine's
		 * answer since patch set `since` and views the new head (not yet a
		 * patch set: the engine's provisional carries laid over it).
		 */
		async function pushNext(
			s: Session,
			parent: string,
			since: number,
			files: Record<string, string>,
		) {
			const head = push(commitOn(parent, files));
			await s.checkHead();
			const answer = await settled(s, head, since);
			expect(answer.interdiff).toBe("available");
			const view = await s.viewHead(head);
			const pieces =
				(await s.interdiffHunks(since, view.revision, fileOf(view).index))
					.pieces ?? [];
			return { head, view, answer, pieces };
		}
		/** Starts the viewed head's patch set: a mark on `path`'s clusters. */
		const startOn = (s: Session, view: ReviewView, path: string) =>
			s.setStates(
				view.revision,
				fileOf(view, path).clusters.map((c) => ({
					key: c.key,
					state: "reviewed" as const,
				})),
			);
		/** The grown cluster's lines still to read in `view`. */
		const unread = (view: ReviewView): [number, number][] => {
			const c = grown(view);
			if (c.state === "reviewed") return [];
			const marked = [...(c.reviewedLines ?? []), ...(c.crossedLines ?? [])]
				.slice()
				.sort((a, b) => a[0] - b[0]);
			const out: [number, number][] = [];
			let at = 0;
			for (const [a, b] of marked) {
				if (a > at) out.push([at, a]);
				at = Math.max(at, b);
			}
			if (at < c.lines) out.push([at, c.lines]);
			return out;
		};
		/** The since view's boxes on the grown cluster (lines unchanged since, left to read). */
		const boxes = (view: ReviewView, pieces: readonly SincePiece[]) =>
			pieces.filter((p) => p.key === grown(view).key && p.owns);

		/**
		 * PS1 reviewed whole; PS2 changes two lines of it and the reviewer
		 * ticks only what the since view shows: the blank stays PS1's carry.
		 */
		async function reviewedPs2(
			pick: (pieces: SincePiece[]) => SincePiece[] = (p) => p,
		) {
			const { s, view, since, answer } = await toPs2(wholeFile);
			expect(grown(view).linesCarried).toEqual({ from: 1, lines: [[1, 2]] });
			// As tickEveryPiece, on the pieces picked.
			let ticked = view;
			const pieces = pick(since.pieces ?? []);
			const key = grown(view).key;
			for (const p of pieces.filter((p) => p.key === key && p.owns)) {
				ticked = await s.setStates(
					ticked.revision,
					sincePieceChanges(grown(ticked), p, ticked.sinceMarks, 1, PATH),
				);
			}
			const keys = new Set(fileOf(ticked).clusters.map((c) => c.key));
			for (const p of sinceOnlyPieces(pieces, keys)) {
				ticked = await s.setStates(ticked.revision, [
					sinceToggleChange(ticked.sinceMarks, 1, PATH, p),
				]);
			}
			return { s, ps2: answer.toHead, view: ticked };
		}

		it("three patch sets: the whole cluster counts as reviewed at the next head, in its progress and once it is a patch set", async () => {
			const { s, ps2, view } = await reviewedPs2();
			expect(grown(view).state).toBe("reviewed");
			const ps3 = await pushNext(s, ps2, 2, { "third.txt": "third\n" });
			// The head, before it is a patch set (its progress).
			expect(unread(ps3.view)).toEqual([]);
			expect(fileOf(ps3.view).clusters.map((c) => c.state)).toEqual(
				fileOf(ps3.view).clusters.map(() => "reviewed"),
			);
			// The since view: nothing of it left unreviewed at PS2.
			expect(boxes(ps3.view, ps3.pieces)).toEqual([]);
			// PS3 started: the full view, and a fresh open, read the same.
			const started = await startOn(s, ps3.view, "third.txt");
			expect(started.patchset).toBe(3);
			expect(unread(started)).toEqual([]);
			expect(
				fileOf(started).clusters.every((c) => c.state === "reviewed"),
			).toBe(true);
			expect(started.progress.clusters.reviewed).toBe(
				started.progress.clusters.total,
			);
			const again = await Session.open(pr.arg, process.cwd());
			expect(unread(await again.review())).toEqual([]);
		});

		it("four patch sets: the lines carried into PS2 still count at PS4", async () => {
			const { s, ps2 } = await reviewedPs2();
			const ps3 = await pushNext(s, ps2, 2, { "third.txt": "third\n" });
			const at3 = await startOn(s, ps3.view, "third.txt");
			expect(unread(at3)).toEqual([]);
			const ps4 = await pushNext(s, ps3.head, 3, { "fourth.txt": "fourth\n" });
			expect(unread(ps4.view)).toEqual([]);
			expect(boxes(ps4.view, ps4.pieces)).toEqual([]);
			const at4 = await startOn(s, ps4.view, "fourth.txt");
			expect(at4.patchset).toBe(4);
			expect(unread(at4)).toEqual([]);
			expect(at4.progress.clusters.reviewed).toBe(at4.progress.clusters.total);
		});

		it("a line PS2 changed and the reviewer didn't tick stays to read at PS3", async () => {
			let skipped: SincePiece | undefined;
			const { s, ps2, view } = await reviewedPs2((pieces) => {
				const owned = pieces.filter((p) => p.owns && p.key !== undefined);
				skipped = owned[0];
				return pieces.filter((p) => p !== skipped);
			});
			expect(skipped?.owns).toEqual([[0, 1]]);
			expect(unread(view)).toEqual([[0, 1]]);
			const ps3 = await pushNext(s, ps2, 2, { "third.txt": "third\n" });
			expect(unread(ps3.view)).toEqual([[0, 1]]);
			const started = await startOn(s, ps3.view, "third.txt");
			expect(unread(started)).toEqual([[0, 1]]);
		});

		it("a carried line the reviewer unticked at PS2 doesn't come back from PS1", async () => {
			const { s, ps2, view } = await reviewedPs2();
			const blank: [number, number][] = [[1, 2]];
			const unticked = await s.setStates(view.revision, [
				toggleChange(grown(view), blank),
			]);
			expect(unread(unticked)).toEqual(blank);
			const ps3 = await pushNext(s, ps2, 2, { "third.txt": "third\n" });
			expect(unread(ps3.view)).toEqual(blank);
			const started = await startOn(s, ps3.view, "third.txt");
			expect(unread(started)).toEqual(blank);
			// Nor at PS4, with PS1 two patch sets further back.
			const ps4 = await pushNext(s, ps3.head, 3, { "fourth.txt": "fourth\n" });
			expect(unread(ps4.view)).toEqual(blank);
		});

		it("carries across a rebase between PS2 and PS3 (a new merge base)", async () => {
			const { s, ps2 } = await reviewedPs2();
			const later = (text: string) =>
				text.replace('kind == "a"', 'kind == "b"');
			const base = repoGit("rev-parse", `${ps2}~2`);
			const moved = commitOn(base, { [PATH]: later(BASE) });
			pr.moveMain(moved);
			const ps3 = await pushNext(s, moved, 2, {
				[PATH]: later(PS2),
				"third.txt": "third\n",
			});
			expect(ps3.answer.shape.code).not.toBe("S1");
			expect(grown(ps3.view).added).toEqual(PS2_ADDED);
			expect(unread(ps3.view)).toEqual([]);
			const started = await startOn(s, ps3.view, "third.txt");
			expect(unread(started)).toEqual([]);
		});

		it("a cluster PS2 carried whole from PS1 and PS3 reworks: its unchanged lines carry from PS2", async () => {
			// PS1: the original cluster, reviewed whole (and another file).
			const base = commitOn(pr.mergeBase, { [PATH]: BASE });
			pr.moveMain(base);
			const ps1 = push(commitOn(base, { [PATH]: PS1, "other.txt": "other\n" }));
			const s = await Session.open(pr.arg, process.cwd());
			const first = await s.review();
			await s.setStates(first.revision, wholeFile(first));
			// PS2 changes only the other file: the cluster carries whole.
			const two = await pushNext(s, ps1, 1, { "other.txt": "other, again\n" });
			const at2 = await startOn(s, two.view, "other.txt");
			expect(at2.patchset).toBe(2);
			const original = fileOf(at2).clusters[0] as ClusterView;
			expect(original).toMatchObject({
				state: "reviewed",
				carried: { from: 1 },
			});
			// PS3 grows it: the blank, unchanged since PS2, carries from PS2.
			const three = await pushNext(s, two.head, 2, { [PATH]: PS2 });
			expect(grown(three.view).linesCarried).toEqual({
				from: 2,
				lines: [[1, 2]],
			});
		});
	});
});
