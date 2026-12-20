import { describe, expect, it } from "vitest";
import { clustersAfter, type SincePiece } from "../../shared/pieces";
import { reviewProgress } from "../../shared/progress";
import type {
	ClusterView,
	DiffLine,
	RereviewAnswer,
	ReviewView,
	SinceMark,
	StateChange,
} from "../../shared/types";
import { splitModel, UNPLACED } from "./model";
import { chapter, file, ID, lines, split } from "./modelFixture";
import { partBody } from "./partRuns";
import { type SincePart, sinceModel } from "./sinceModel";
import {
	restPiece,
	rowOf,
	type SincePartFile,
	sincePartFinishes,
	sincePartMarks,
	sincePartReset,
	sinceRuns,
} from "./sinceRuns";

const ctx = (n: number): DiffLine => ({
	kind: "context",
	oldNo: n,
	newNo: n,
	text: `c${n}`,
});
/** A removed line: `oldNo` numbers the compared patch set, `baseNo` the full diff's row. */
const del = (oldNo: number, baseNo: number | null, key?: string): DiffLine => ({
	kind: "del",
	oldNo,
	baseNo,
	text: `d${oldNo}`,
	...(key ? { clusterKey: key } : {}),
});
const add = (n: number, key: string): DiffLine => ({
	kind: "add",
	newNo: n,
	text: `a${n}`,
	clusterKey: key,
});

// k: old 2-3 removed, new 2-4 added (indexes 0,1 removed; 2,3,4 added).
const k = lines("k", 2, 2, 2, 3);
const hunk = {
	lines: [
		ctx(1),
		del(12, 2, "k"),
		del(13, 3, "k"),
		// The rest of piece 0: a line only the compared patch set had.
		del(14, null, "k"),
		add(2, "k"),
		add(3, "k"),
		add(4, "k"),
		ctx(5),
		// Piece 1, since-only: removed since.
		del(20, null),
		ctx(6),
	],
};
const pieces: SincePiece[] = [
	{
		hunk: 0,
		line: 1,
		key: "k",
		owns: [[0, 5]],
		old: [[12, 15]],
		new: [[2, 5]],
		rest: { old: [[14, 15]], new: [] },
	},
	{ hunk: 0, line: 8, owns: null, old: [[20, 21]], new: [], kind: "removed" },
];
const unit = { index: 0, path: "f", kind: "reworked" as const, lines: 1 };
/** A owns k's 0-2 and carries the rest; B owns 3-4 and the since-only piece. */
const partA: SincePart = {
	chapter: "A",
	index: 0,
	path: "f",
	pieces: [{ key: "k", owns: [[0, 3]] }],
	whole: [],
	rests: [0],
	units: [{ ...unit, state: "unreviewed", open: 4 }],
};
const partB: SincePart = {
	chapter: "B",
	index: 0,
	path: "f",
	pieces: [{ key: "k", owns: [[3, 5]] }],
	whole: [1],
	rests: [],
	units: [{ ...unit, state: "unreviewed", open: 2 }],
};
const parts = [partA, partB];

const fileOf = (
	clusters: ClusterView[] = [k],
	marks?: SinceMark[],
): SincePartFile => ({
	clusters,
	pieces,
	marks,
	since: 1,
	path: "f",
	interdiff: true,
	parts,
	after: () => parts,
});

describe("rowOf", () => {
	it("a removed line's row is its baseNo, never its oldNo", () => {
		expect(rowOf(del(12, 2, "k"))).toBe(2);
		expect(rowOf(del(14, null, "k"))).toBeUndefined();
		expect(rowOf(add(3, "k"))).toBe(3);
	});
});

describe("sinceRuns", () => {
	it("a piece in two chapters gives each card its lines and the fold row for the rest", () => {
		const a = sinceRuns(hunk, 0, [k], pieces, parts, "A");
		const at = (i: number) => a.runs.get(hunk.lines[i] as DiffLine);
		// Placed by baseNo (2, 3: indexes 0, 1), never oldNo (12, 13).
		expect(at(1)).toMatchObject({ kind: "here", key: "k", owns: [[0, 2]] });
		// The rest it carries: a box of its own, on the since mark.
		expect(at(3)).toMatchObject({ kind: "here" });
		expect(a.pieces.get(hunk.lines[3] as DiffLine)).toEqual(
			restPiece(pieces[0] as SincePiece),
		);
		expect(at(4)).toMatchObject({ kind: "here", key: "k", owns: [[2, 3]] });
		expect(at(5)).toMatchObject({
			kind: "elsewhere",
			chapter: "B",
			lines: 2,
			first: { side: "RIGHT", line: 3 },
		});
		expect(at(8)).toMatchObject({ kind: "elsewhere", chapter: "B", lines: 1 });
		expect(a.runs.size).toBe(5);

		const b = sinceRuns(hunk, 0, [k], pieces, parts, "B");
		const bt = (i: number) => b.runs.get(hunk.lines[i] as DiffLine);
		// A's two lines, the rest A carries and A's added line: one row.
		expect(bt(1)).toMatchObject({
			kind: "elsewhere",
			chapter: "A",
			lines: 4,
			first: { side: "LEFT", line: 2 },
		});
		expect(bt(5)).toMatchObject({ kind: "here", key: "k", owns: [[3, 5]] });
		// The since-only piece, whole here: drawn as on All.
		expect(bt(8)).toMatchObject({ kind: "here" });
		expect(b.pieces.get(hunk.lines[8] as DiffLine)).toBe(pieces[1]);
		expect(b.runs.size).toBe(3);
	});

	it("a piece wholly in the part is one run with its own box, as on All", () => {
		const whole: SincePart = {
			...partA,
			pieces: [{ key: "k", owns: [[0, 5]] }],
			whole: [1],
		};
		const d = sinceRuns(hunk, 0, [k], pieces, [whole], "A");
		expect([...d.pieces.values()]).toEqual([pieces[0], pieces[1]]);
		expect([...d.runs.values()].every((r) => r.kind === "here")).toBe(true);
	});

	it("a line no part holds is Unplaced's, never absent", () => {
		const d = sinceRuns(hunk, 0, [k], pieces, [partA], "A");
		expect(d.runs.get(hunk.lines[5] as DiffLine)).toMatchObject({
			kind: "elsewhere",
			chapter: UNPLACED,
		});
		expect(d.runs.get(hunk.lines[8] as DiffLine)).toMatchObject({
			kind: "elsewhere",
			chapter: UNPLACED,
		});
	});

	it("a hunk with nothing of the part folds into one row (partBody)", () => {
		const other = { lines: [ctx(30), del(40, null), ctx(31)] };
		const only: SincePiece[] = [
			{ hunk: 1, line: 1, owns: null, old: [[40, 41]], new: [] },
		];
		const placed: SincePart = { ...partB, whole: [0], pieces: [] };
		const runs = [
			sinceRuns(hunk, 0, [k], only, [partA, placed], "A").runs,
			sinceRuns(other, 1, [k], only, [partA, placed], "A").runs,
		];
		const body = partBody([hunk, other], (i) => runs[i] ?? new Map());
		expect(body.at(-1)).toMatchObject({
			kind: "stretch",
			where: [{ chapter: "B", lines: 1 }],
		});
	});

	it("a fold row names the chapter an owning piece placed whole is in, not Unplaced", () => {
		// Its cluster isn't in the view: the model placed it whole in X.
		const lone = { lines: [add(2, "z"), add(3, "z")] };
		const owning: SincePiece[] = [
			{ hunk: 0, line: 0, key: "z", owns: [[0, 2]], old: [], new: [[2, 4]] },
		];
		const x: SincePart = {
			...partA,
			chapter: "X",
			pieces: [],
			whole: [0],
			rests: [],
		};
		const y: SincePart = {
			...partB,
			chapter: "Y",
			pieces: [],
			whole: [],
			rests: [],
		};
		const d = sinceRuns(lone, 0, [], owning, [x, y], "Y");
		expect(d.runs.get(lone.lines[0] as DiffLine)).toMatchObject({
			kind: "elsewhere",
			chapter: "X",
			lines: 2,
		});
	});

	it("an owned removed line with no baseNo is drawn with the piece's first owned line, named there elsewhere", () => {
		// The engine had no map for the file: line 13 has no row to place it by.
		const unmapped: DiffLine = {
			kind: "del",
			oldNo: 13,
			text: "d13",
			clusterKey: "k",
		};
		const h = {
			lines: [del(12, 2, "k"), unmapped, add(2, "k"), add(3, "k"), add(4, "k")],
		};
		const noRest: SincePiece[] = [
			{
				hunk: 0,
				line: 0,
				key: "k",
				owns: [[0, 5]],
				old: [[12, 14]],
				new: [[2, 5]],
			},
		];
		const a: SincePart = { ...partA, rests: [], whole: [] };
		const b: SincePart = { ...partB, whole: [] };
		// A holds the first owned line: the line is in A's run, on its card.
		const onA = sinceRuns(h, 0, [k], noRest, [a, b], "A");
		expect(onA.runs.get(h.lines[0] as DiffLine)).toMatchObject({
			kind: "here",
		});
		expect(onA.runs.has(unmapped)).toBe(false);
		// B's card folds it in the row that names A.
		const onB = sinceRuns(h, 0, [k], noRest, [a, b], "B");
		expect(onB.runs.get(h.lines[0] as DiffLine)).toMatchObject({
			kind: "elsewhere",
			chapter: "A",
			// 12, 13 and A's first added line, in one row.
			lines: 3,
		});
		expect(onB.runs.has(unmapped)).toBe(false);
	});

	it("without an interdiff (no pieces), lines go by their part, as partRuns", () => {
		const d = sinceRuns(hunk, 0, [k], [], parts, "B");
		expect(d.pieces.size).toBe(0);
		expect(d.runs.get(hunk.lines[5] as DiffLine)).toMatchObject({
			kind: "here",
			owns: [[3, 5]],
		});
		expect(d.runs.get(hunk.lines[1] as DiffLine)).toMatchObject({
			kind: "elsewhere",
			chapter: "A",
		});
	});
});

describe("sincePartMarks", () => {
	it("a part's mark all leaves the other chapter's lines of the same piece unmarked", () => {
		const changes = sincePartMarks(fileOf(), partA, "reviewed");
		expect(changes).toEqual([
			expect.objectContaining({ key: "k", reviewedLines: [[0, 3]] }),
			expect.objectContaining({
				key: "since:1:f",
				state: "reviewed",
				sinceMark: {
					since: 1,
					path: "f",
					// The rest A carries; never piece 1's line (B's).
					reviewed: { old: [[14, 15]], new: [] },
					crossed: { old: [], new: [] },
				},
			}),
		]);
	});

	it("a whole piece entirely; a rests piece's owned lines elsewhere stay unmarked", () => {
		const changes = sincePartMarks(fileOf(), partB, "crossed-off");
		expect(changes).toEqual([
			expect.objectContaining({ key: "k", crossedLines: [[3, 5]] }),
			expect.objectContaining({
				key: "since:1:f",
				sinceMark: expect.objectContaining({
					crossed: { old: [[20, 21]], new: [] },
				}),
			}),
		]);
		expect(JSON.stringify(changes)).not.toContain("[14,15]");
	});

	it("marks nothing the since view doesn't show (lines no piece draws)", () => {
		const shown: SincePiece[] = [
			{ ...(pieces[0] as SincePiece), owns: [[0, 1]] },
		];
		const changes = sincePartMarks(
			{ ...fileOf(), pieces: shown },
			{ ...partA, rests: [] },
			"reviewed",
		);
		expect(changes).toEqual([
			expect.objectContaining({ key: "k", reviewedLines: [[0, 1]] }),
		]);
	});
});

describe("sincePartFinishes", () => {
	// k1 adds rows 1-10 of src/a.ts; A holds 1-5, B 6-10.
	const A = ID("cha");
	const B = ID("chb");
	const PATH = "src/a.ts";
	const chapters = [
		chapter(A, [{ path: PATH, new: [[1, 6]] }]),
		chapter(B, [{ path: PATH, new: [[6, 11]] }]),
	];
	/** Owns all of k1 (cut: A 0-4, B 5-9); A carries its rest (two lines only PS1 had). */
	const cut: SincePiece = {
		hunk: 0,
		line: 0,
		key: "k1",
		owns: [[0, 10]],
		old: [[3, 5]],
		new: [[1, 11]],
		rest: { old: [[3, 5]], new: [] },
	};
	/** Owns k1's 0-4, all in A, with a rest. */
	const inA: SincePiece = { ...cut, owns: [[0, 5]], new: [[1, 6]] };
	/** Since-only, keyed to k1: whole with k1's first part (A). */
	const removed: SincePiece = {
		hunk: 0,
		line: 1,
		key: "k1",
		owns: null,
		old: [[20, 22]],
		new: [],
		kind: "removed",
	};
	const markOf = (
		reviewed: [number, number][],
		crossed: [number, number][] = [],
	): SinceMark => ({
		since: 1,
		path: PATH,
		reviewed: { old: reviewed, new: [] },
		crossed: { old: crossed, new: [] },
	});

	/** The since model of one file, and its card file as FileDiff builds it. */
	function setup(
		pieces: SincePiece[],
		k1: Partial<ClusterView> = {},
		marks?: SinceMark[],
	) {
		return built(pieces, [lines("k1", 0, 0, 1, 10, k1)], marks);
	}
	function built(
		pieces: SincePiece[],
		clusters: ClusterView[],
		marks: SinceMark[] | undefined,
	) {
		const files = [file(0, PATH, clusters)];
		const answer = {
			from: 1,
			toHead: "h2",
			toRevision: "r2",
			shape: {},
			interdiff: "available",
			files: [
				{
					index: 0,
					path: PATH,
					conflict: false,
					clusters: [{ key: "k1", kind: "reworked" }],
					pieces,
				},
			],
		} as unknown as RereviewAnswer;
		const view = {
			revision: "r2",
			patchset: 2,
			files,
			progress: reviewProgress(files),
			...(marks ? { sinceMarks: marks } : {}),
		} as ReviewView;
		const m = sinceModel(
			splitModel(split(chapters), files),
			answer,
			view,
			null,
		);
		const card: SincePartFile = {
			clusters,
			pieces,
			marks,
			since: 1,
			path: PATH,
			interdiff: true,
			parts: m.partsOf(0),
			after: (c, mk) => m.partsAfter(0, c, mk),
		};
		const part = (ch: string) =>
			m.partsOf(0).find((p) => p.chapter === ch) as SincePart;
		/** What the bar and the strip read once `changes` are saved. */
		const saved = (changes: StateChange[]) => {
			const mark = changes.find((c) => c.sinceMark)?.sinceMark;
			return built(
				pieces,
				clustersAfter(clusters, changes),
				mark ? [mark] : marks,
			);
		};
		/** The chapter's page has nothing open (its progress). */
		const done = (ch: string) => {
			const l = m.progress(ch, "lines", false).lines;
			return l.total === l.reviewed + l.crossedOff;
		};
		return { card, part, saved, done };
	}

	it("counts pieces, whole and rests, as the bar does", () => {
		const s = setup([cut, removed]);
		const marks = sincePartMarks(s.card, s.part(A), "reviewed");
		expect(sincePartFinishes(s.card, s.part(A), [])).toBe(false);
		expect(sincePartFinishes(s.card, s.part(A), marks)).toBe(true);
		expect(s.saved(marks).done(A)).toBe(true);
		// A's marks don't finish B: its lines are left.
		expect(sincePartFinishes(s.card, s.part(B), marks)).toBe(false);
		expect(s.saved(marks).done(B)).toBe(false);
		// The owned lines alone don't finish A: its rest and whole piece are left.
		const owned = marks.filter((c) => c.key === "k1");
		expect(sincePartFinishes(s.card, s.part(A), owned)).toBe(false);
		expect(s.saved(owned).done(A)).toBe(false);
	});

	it("a piece left mixed (owned lines crossed off, rest reviewed) never reads finished; mark all settles it", () => {
		const s = setup([inA], { crossedLines: [[0, 5]] });
		expect(s.done(A)).toBe(false);
		expect(sincePartFinishes(s.card, s.part(A), [])).toBe(false);
		// Only the rest reviewed (no settling): the bar reads it open, and
		// so does the card.
		const raw: StateChange[] = [
			{
				key: `since:1:${PATH}`,
				state: "reviewed",
				sinceMark: markOf([[3, 5]]),
			},
		];
		expect(s.saved(raw).done(A)).toBe(false);
		expect(sincePartFinishes(s.card, s.part(A), raw)).toBe(false);
		// The card's mark all leaves the piece in one state: its owned
		// lines' (crossed off, R21), the rest with them.
		const marks = sincePartMarks(s.card, s.part(A), "reviewed");
		expect(marks).toEqual([
			expect.objectContaining({
				key: `since:1:${PATH}`,
				sinceMark: markOf([], [[3, 5]]),
			}),
		]);
		expect(sincePartFinishes(s.card, s.part(A), marks)).toBe(true);
		expect(s.saved(marks).done(A)).toBe(true);
	});

	it("a piece cut over two chapters: mark all marks this card's share; it finishes only as the strip reads it", () => {
		// Nothing marked: B's mark all reviews B's lines alone.
		const s = setup([cut]);
		const b = sincePartMarks(s.card, s.part(B), "reviewed");
		expect(b).toEqual([
			expect.objectContaining({ key: "k1", reviewedLines: [[5, 10]] }),
		]);
		expect(sincePartFinishes(s.card, s.part(B), b)).toBe(true);
		expect(s.saved(b).done(B)).toBe(true);
		expect(s.saved(b).done(A)).toBe(false);
		// A's share crossed off (its lines and the rest it carries): B's
		// mark all reviews B's lines, which leaves the piece mixed. The
		// strip reads both open (the since view's piece is unreviewed), so
		// B's card doesn't finish either; A's lines stay as they were.
		const x = setup([cut], { crossedLines: [[0, 5]] }, [markOf([], [[3, 5]])]);
		expect(x.done(A)).toBe(true);
		const bx = sincePartMarks(x.card, x.part(B), "reviewed");
		expect(bx).toEqual([
			expect.objectContaining({
				key: "k1",
				reviewedLines: [[5, 10]],
				crossedLines: [[0, 5]],
			}),
		]);
		expect(x.saved(bx).done(B)).toBe(false);
		expect(sincePartFinishes(x.card, x.part(B), bx)).toBe(false);
	});

	it("a mark made on All shows on the page, and the reverse", () => {
		// All's header: the whole cluster and every since-only side.
		const all = setup([cut, removed], { state: "reviewed" }, [
			markOf([
				[3, 5],
				[20, 22],
			]),
		]);
		expect(sincePartFinishes(all.card, all.part(A), [])).toBe(true);
		expect(sincePartFinishes(all.card, all.part(B), [])).toBe(true);
		expect(sincePartMarks(all.card, all.part(A), "reviewed")).toEqual([]);
		// The page's marks, read back as All reads them.
		const s = setup([cut, removed]);
		const read = s.saved(sincePartMarks(s.card, s.part(A), "reviewed"));
		expect(read.card.clusters[0]).toMatchObject({ reviewedLines: [[0, 5]] });
		expect(sincePartFinishes(read.card, read.part(A), [])).toBe(true);
		expect(sincePartFinishes(read.card, read.part(B), [])).toBe(false);
	});

	describe("a piece cut over two chapters, left mixed: each card gets out (CAR-538)", () => {
		// A's share (its lines and the rest it carries) crossed off, B's reviewed.
		const aCrossedBReviewed = () =>
			setup([cut], { crossedLines: [[0, 5]], reviewedLines: [[5, 10]] }, [
				markOf([], [[3, 5]]),
			]);
		// The reverse: A's share reviewed, B's crossed off.
		const aReviewedBCrossed = () =>
			setup([cut], { reviewedLines: [[0, 5]], crossedLines: [[5, 10]] }, [
				markOf([[3, 5]]),
			]);

		it("both cards read open", () => {
			for (const s of [aCrossedBReviewed(), aReviewedBCrossed()]) {
				expect(s.done(A)).toBe(false);
				expect(s.done(B)).toBe(false);
				expect(sincePartFinishes(s.card, s.part(A), [])).toBe(false);
				expect(sincePartFinishes(s.card, s.part(B), [])).toBe(false);
			}
		});

		it("A's mark all brings A's share (its lines, its rest) to reviewed, leaving B's; both finish", () => {
			const s = aCrossedBReviewed();
			const marks = sincePartMarks(s.card, s.part(A), "reviewed");
			expect(marks).toEqual([
				expect.objectContaining({ key: "k1", state: "reviewed" }),
				expect.objectContaining({
					key: `since:1:${PATH}`,
					sinceMark: markOf([[3, 5]]),
				}),
			]);
			const k1 = clustersAfter(s.card.clusters, marks)[0];
			expect(k1?.state).toBe("reviewed");
			expect(k1?.crossedLines ?? []).toEqual([]);
			expect(sincePartFinishes(s.card, s.part(A), marks)).toBe(true);
			expect(s.saved(marks).done(A)).toBe(true);
			expect(s.saved(marks).done(B)).toBe(true);
			// A's cross-off changes nothing: its share is crossed off already.
			expect(sincePartMarks(s.card, s.part(A), "crossed-off")).toEqual([]);
		});

		it("B's mark all brings B's lines alone to crossed off; both finish", () => {
			const s = aCrossedBReviewed();
			const marks = sincePartMarks(s.card, s.part(B), "crossed-off");
			expect(marks).toEqual([
				expect.objectContaining({ key: "k1", state: "crossed-off" }),
			]);
			expect(s.saved(marks).done(A)).toBe(true);
			expect(s.saved(marks).done(B)).toBe(true);
			expect(sincePartFinishes(s.card, s.part(B), marks)).toBe(true);
			expect(sincePartMarks(s.card, s.part(B), "reviewed")).toEqual([]);
		});

		it("each card's reset unmarks its own share alone, though the card reads open", () => {
			const s = aCrossedBReviewed();
			expect(sincePartReset(s.card, s.part(A), "crossed-off")).toEqual([
				expect.objectContaining({
					key: "k1",
					reviewedLines: [[5, 10]],
				}),
				expect.objectContaining({
					key: `since:1:${PATH}`,
					sinceMark: markOf([]),
				}),
			]);
			expect(
				JSON.stringify(sincePartReset(s.card, s.part(A), "crossed-off")),
			).not.toContain('crossedLines":[[');
			expect(sincePartReset(s.card, s.part(A), "reviewed")).toEqual([]);
			const b = sincePartReset(s.card, s.part(B), "reviewed");
			expect(b).toEqual([
				expect.objectContaining({ key: "k1", crossedLines: [[0, 5]] }),
			]);
			expect(JSON.stringify(b)).not.toContain('reviewedLines":[[');
			// Then B's own mark all agrees with A: both finish.
			const r = s.saved(b);
			const x = sincePartMarks(r.card, r.part(B), "crossed-off");
			expect(r.saved(x).done(A)).toBe(true);
			expect(r.saved(x).done(B)).toBe(true);
		});

		it("the reverse: A reviewed, B crossed off", () => {
			const s = aReviewedBCrossed();
			const a = sincePartMarks(s.card, s.part(A), "crossed-off");
			expect(s.saved(a).done(A)).toBe(true);
			expect(s.saved(a).done(B)).toBe(true);
			const b = sincePartMarks(s.card, s.part(B), "reviewed");
			expect(b).toEqual([
				expect.objectContaining({ key: "k1", state: "reviewed" }),
			]);
			expect(s.saved(b).done(A)).toBe(true);
			expect(s.saved(b).done(B)).toBe(true);
			expect(sincePartReset(s.card, s.part(A), "reviewed")).not.toEqual([]);
			expect(sincePartReset(s.card, s.part(B), "crossed-off")).toEqual([
				expect.objectContaining({ key: "k1", reviewedLines: [[0, 5]] }),
			]);
		});

		it("a share partly open keeps what is marked (R21): mark all marks the open lines only", () => {
			// A: lines 0-1 crossed off, 2-4 open; B open.
			const s = setup([cut], { crossedLines: [[0, 2]] });
			expect(sincePartMarks(s.card, s.part(A), "reviewed")).toEqual([
				expect.objectContaining({
					key: "k1",
					reviewedLines: [[2, 5]],
					crossedLines: [[0, 2]],
				}),
				expect.objectContaining({ key: `since:1:${PATH}` }),
			]);
		});
	});

	it("finds the part by its chapter, not its position", () => {
		const s = setup([cut]);
		const marks = sincePartMarks(s.card, s.part(B), "reviewed");
		// The placement lists B first: by position, B's card would read A's part.
		const swapped = {
			...s.card,
			after: (
				c: Parameters<typeof s.card.after>[0],
				mk: Parameters<typeof s.card.after>[1],
			) => [...s.card.after(c, mk)].reverse(),
		};
		expect(sincePartFinishes(swapped, s.part(B), marks)).toBe(true);
		expect(sincePartFinishes(swapped, s.part(A), marks)).toBe(false);
	});

	it("with Ignore whitespace on, whitespace-only units left don't keep the card open, as the strip reads it", () => {
		const s = setup([cut]);
		const part = s.part(A);
		const ws: SincePart = {
			...part,
			units: part.units.map((u) => ({ ...u, whitespaceOnly: true as const })),
		};
		expect(sincePartFinishes(s.card, ws, [])).toBe(false);
		expect(sincePartFinishes({ ...s.card, ignoreWs: true }, ws, [])).toBe(true);
		// Not all whitespace-only: what is left still counts.
		expect(sincePartFinishes({ ...s.card, ignoreWs: true }, part, [])).toBe(
			false,
		);
	});

	it("resets only the part, and only once it is finished", () => {
		const s = setup([cut, removed]);
		expect(sincePartReset(s.card, s.part(A), "reviewed")).toEqual([]);
		const read = s.saved(sincePartMarks(s.card, s.part(A), "reviewed"));
		expect(sincePartReset(read.card, read.part(A), "reviewed")).toEqual([
			expect.objectContaining({ key: "k1", state: "unreviewed" }),
			expect.objectContaining({
				key: `since:1:${PATH}`,
				state: "unreviewed",
			}),
		]);
	});
});
