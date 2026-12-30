import { describe, expect, it } from "vitest";
import type { PageChapter, SplitPage } from "../../shared/chapters";
import type { SincePiece } from "../../shared/pieces";
import { reviewProgress } from "../../shared/progress";
import { sinceProgress, unitsOf } from "../../shared/rereview/sinceProgress";
import type {
	FileView,
	GoneWas,
	RereviewAnswer,
	ReviewView,
	SinceMark,
} from "../../shared/types";
import { splitModel, UNPLACED } from "./model";
import { chapter, file, fileLevel, ID, lines, split } from "./modelFixture";
import { type SinceModel, sinceModel } from "./sinceModel";

/**
 * The since placement (CAR-538, plan Task 2): each rule of where a since
 * piece goes, each fallback to Unplaced, and forged splits and answers.
 * Invented files and chapters.
 */

const A = ID("cha");
const B = ID("chb");
const C = ID("chc");
const P = ID("par");
const S = ID("sb1");

type AnswerFile = RereviewAnswer["files"][number];
type AnswerCluster = AnswerFile["clusters"][number];

function answerOf(
	files: AnswerFile[],
	interdiff: "available" | "unavailable" = "available",
): RereviewAnswer {
	return {
		from: 1,
		toHead: "h2",
		toRevision: "r2",
		shape: {} as RereviewAnswer["shape"],
		interdiff,
		files,
	} as RereviewAnswer;
}

function aFile(
	index: number,
	path: string,
	clusters: AnswerCluster[],
	pieces?: SincePiece[],
	extra: Partial<AnswerFile> = {},
): AnswerFile {
	return {
		index,
		path,
		conflict: false,
		clusters,
		...(pieces ? { pieces } : {}),
		...extra,
	} as AnswerFile;
}

const viewOf = (files: FileView[], sinceMarks?: SinceMark[]): ReviewView =>
	({
		revision: "r2",
		patchset: 2,
		files,
		progress: reviewProgress(files),
		...(sinceMarks ? { sinceMarks } : {}),
	}) as ReviewView;

/** A piece that owns `owns` of its cluster. */
const owning = (
	key: string,
	owns: [number, number][],
	old: [number, number][],
	nu: [number, number][],
	extra: Partial<SincePiece> = {},
): SincePiece => ({ hunk: 0, line: 0, key, owns, old, new: nu, ...extra });

/** A since-only piece (owns none of its cluster's lines). */
const only = (
	key: string | undefined,
	old: [number, number][],
	nu: [number, number][] = [],
	extra: Partial<SincePiece> = {},
): SincePiece => ({
	hunk: 0,
	line: 0,
	...(key === undefined ? {} : { key }),
	owns: null,
	old,
	new: nu,
	kind: "removed",
	...extra,
});

const gone = (key: string, was?: GoneWas): AnswerCluster =>
	({ key, kind: "gone", ...(was ? { was } : {}) }) as AnswerCluster;

/** The model for a view, split, answer and compared split. */
function build(
	files: FileView[],
	chapters: PageChapter[],
	answer: RereviewAnswer,
	compared: SplitPage | null = null,
	marks?: SinceMark[],
): { m: SinceModel; view: ReviewView } {
	const view = viewOf(files, marks);
	return {
		m: sinceModel(splitModel(split(chapters), files), answer, view, compared),
		view,
	};
}

const linesOf = (m: SinceModel, chapter: string) =>
	m.progress(chapter, "lines", false).lines.total;

describe("sinceModel: owning pieces", () => {
	// k1 adds rows 1-10 of src/a.ts; A holds 1-5, B 6-10.
	const files = [file(0, "src/a.ts", [lines("k1", 0, 0, 1, 10)])];
	const chapters = [
		chapter(A, [{ path: "src/a.ts", new: [[1, 6]] }]),
		chapter(B, [{ path: "src/a.ts", new: [[6, 11]] }]),
	];

	it("cuts a piece whose owned lines sit in two chapters; its rest shows once, with its first owned line (call 3, Review Focus 1)", () => {
		const piece = owning("k1", [[0, 10]], [[3, 5]], [[1, 11]], {
			rest: { old: [[3, 5]], new: [] },
		});
		const answer = answerOf([
			aFile(0, "src/a.ts", [{ key: "k1", kind: "reworked" }], [piece]),
		]);
		const { m, view } = build(files, chapters, answer);
		const [pa, pb] = m.partsOf(0);
		expect(pa?.chapter).toBe(A);
		expect(pa?.pieces).toEqual([{ key: "k1", owns: [[0, 5]] }]);
		// The rest only: never `whole`, whose mark all would mark B's lines too.
		expect(pa?.whole).toEqual([]);
		expect(pa?.rests).toEqual([0]);
		expect(pb?.chapter).toBe(B);
		expect(pb?.pieces).toEqual([{ key: "k1", owns: [[5, 10]] }]);
		expect(pb?.whole).toEqual([]);
		expect(pb?.rests).toEqual([]);
		// 5 owned + 2 rest in A, 5 in B: the piece's 12.
		expect(linesOf(m, A)).toBe(7);
		expect(linesOf(m, B)).toBe(5);
		expect(sinceProgress(unitsOf(answer, view)).lines.total).toBe(12);
		expect(m.chapterOfPiece(0, 0)).toEqual([A, B]);
	});

	it("keeps a piece whole in the one chapter that holds all of it", () => {
		const answer = answerOf([
			aFile(
				0,
				"src/a.ts",
				[{ key: "k1", kind: "reworked" }],
				[owning("k1", [[0, 3]], [], [[1, 4]])],
			),
		]);
		const { m } = build(files, chapters, answer);
		expect(m.partsOf(0).map((p) => p.chapter)).toEqual([A]);
		expect(m.parts(A)[0]?.units).toHaveLength(1);
		expect(m.chapterOfPiece(0, 0)).toEqual([A]);
	});

	it("puts owned lines no part holds on Unplaced (forged: owns past the cluster)", () => {
		const answer = answerOf([
			aFile(
				0,
				"src/a.ts",
				[{ key: "k1", kind: "reworked" }],
				[owning("k1", [[0, 12]], [], [[1, 13]])],
			),
		]);
		const { m } = build(files, chapters, answer);
		expect(m.partsOf(0).map((p) => p.chapter)).toEqual([A, B, UNPLACED]);
		expect(linesOf(m, A) + linesOf(m, B) + linesOf(m, UNPLACED)).toBe(12);
		expect(m.parts(UNPLACED)[0]?.pieces).toEqual([
			{ key: "k1", owns: [[10, 12]] },
		]);
	});

	it("reads each part's state from its own lines; the since view's unreviewed piece never reads done everywhere", () => {
		const marked = (
			reviewedLines: [number, number][],
			crossed: [number, number][] = [],
		) => [
			file(0, "src/a.ts", [
				lines("k1", 0, 0, 1, 10, { reviewedLines, crossedLines: crossed }),
			]),
		];
		const answer = answerOf([
			aFile(
				0,
				"src/a.ts",
				[{ key: "k1", kind: "reworked" }],
				[owning("k1", [[0, 10]], [], [[1, 11]])],
			),
		]);
		const half = build(marked([[0, 5]]), chapters, answer).m;
		expect(half.progress(A, "lines", false).lines.reviewed).toBe(5);
		expect(half.progress(B, "lines", false).lines.reviewed).toBe(0);
		// Reviewed in A, crossed off in B: the since view reads it unreviewed.
		const mixed = build(marked([[0, 5]], [[5, 10]]), chapters, answer).m;
		expect(mixed.parts(A)[0]?.units[0]?.state).toBe("unreviewed");
		expect(mixed.parts(B)[0]?.units[0]?.state).toBe("unreviewed");
	});

	it("places a conflicted file's pieces (all new) as any other", () => {
		const answer = answerOf([
			aFile(
				0,
				"src/a.ts",
				[{ key: "k1", kind: "new" }],
				[owning("k1", [[0, 10]], [], [[1, 11]])],
				{ conflict: true },
			),
		]);
		const { m } = build(files, chapters, answer);
		expect(m.parts(A)[0]?.units[0]?.kind).toBe("new");
		expect(linesOf(m, A) + linesOf(m, B)).toBe(10);
	});

	it("leaves a whitespace-only unit out of the counts with Ignore whitespace on", () => {
		const answer = answerOf([
			aFile(
				0,
				"src/a.ts",
				[{ key: "k1", kind: "reworked" }],
				[
					owning("k1", [[0, 5]], [], [[1, 6]], { whitespaceOnly: true }),
					owning("k1", [[5, 10]], [], [[6, 11]]),
				],
			),
		]);
		const { m } = build(files, chapters, answer);
		expect(m.progress(A, "lines", false).lines.total).toBe(5);
		expect(m.progress(A, "lines", true).lines.total).toBe(0);
		expect(m.progress(B, "lines", true).lines.total).toBe(5);
	});
});

describe("sinceModel: since-only pieces", () => {
	const files = [
		file(0, "src/a.ts", [lines("k1", 0, 0, 1, 4), lines("k2", 20, 2, 20, 2)]),
	];
	// k2's new rows in A, its old rows in B: A comes first in reading order.
	const chapters = [
		chapter(A, [
			{ path: "src/a.ts", new: [[1, 5]] },
			{ path: "src/a.ts", new: [[20, 22]] },
		]),
		chapter(B, [{ path: "src/a.ts", old: [[20, 22]] }]),
	];
	const was: GoneWas = { path: "src/a.ts", old: [40, 43], new: [40, 40] };

	it("puts a piece keyed to a viewed cluster whole with its first part (call 2)", () => {
		const answer = answerOf([
			aFile(
				0,
				"src/a.ts",
				[{ key: "k2", kind: "reworked" }],
				[only("k2", [[30, 33]])],
			),
		]);
		const { m } = build(files, chapters, answer);
		expect(m.chapterOfPiece(0, 0)).toEqual([A]);
		expect(m.parts(A)[0]?.whole).toEqual([0]);
		expect(linesOf(m, A)).toBe(3);
		expect(linesOf(m, B)).toBe(0);
		// The same split with B first in reading order: B.
		const flipped = build(files, [...chapters].reverse(), answer).m;
		expect(flipped.chapterOfPiece(0, 0)).toEqual([B]);
	});

	it("puts a piece of a gone cluster with the first viewed chapter that held its rows (call 1)", () => {
		const compared = split([
			// The compared split holds it in C (absent from the viewed one)
			// and in B, then A: A is first in the viewed order.
			chapter(C, [{ path: "src/a.ts", old: [[40, 43]] }]),
			chapter(B, [{ path: "src/a.ts", old: [[41, 42]] }]),
			chapter(A, [{ path: "src/a.ts", old: [[42, 50]] }]),
		]);
		const answer = answerOf([
			aFile(0, "src/a.ts", [gone("g1", was)], [only("g1", [[40, 43]])]),
		]);
		const { m } = build(files, chapters, answer, compared);
		expect(m.chapterOfPiece(0, 0)).toEqual([A]);
		expect(m.parts(A).flatMap((p) => p.whole)).toEqual([0]);
	});

	it("matches a gone cluster by its new rows too", () => {
		const compared = split([chapter(B, [{ path: "src/a.ts", new: [[7, 9]] }])]);
		const answer = answerOf([
			aFile(
				0,
				"src/a.ts",
				[gone("g1", { path: "src/a.ts", old: [3, 3], new: [7, 9] })],
				[only("g1", [], [])],
			),
		]);
		expect(
			build(files, chapters, answer, compared).m.chapterOfPiece(0, 0),
		).toEqual([B]);
	});

	it("never cuts a since-only piece, though its rows sat in two chapters", () => {
		const compared = split([
			chapter(B, [{ path: "src/a.ts", old: [[40, 41]] }]),
			chapter(A, [{ path: "src/a.ts", old: [[41, 43]] }]),
		]);
		const answer = answerOf([
			aFile(0, "src/a.ts", [gone("g1", was)], [only("g1", [[40, 43]])]),
		]);
		const { m } = build(files, chapters, answer, compared);
		expect(m.chapterOfPiece(0, 0)).toEqual([A]);
		expect(linesOf(m, A)).toBe(3);
		expect(linesOf(m, B)).toBe(0);
	});

	it("skips a compared chapter the viewed split holds as a parent (call 4)", () => {
		const viewed = [
			chapter(P, [], {
				chapters: [chapter(S, [{ path: "src/a.ts", new: [[1, 5]] }])],
			}),
			chapter(A, [{ path: "src/a.ts", new: [[20, 22]] }]),
		];
		const compared = split([
			chapter(P, [{ path: "src/a.ts", old: [[40, 43]] }]),
			chapter(A, [{ path: "src/a.ts", old: [[40, 43]] }]),
		]);
		const answer = answerOf([
			aFile(0, "src/a.ts", [gone("g1", was)], [only("g1", [[40, 43]])]),
		]);
		expect(
			build(files, viewed, answer, compared).m.chapterOfPiece(0, 0),
		).toEqual([A]);
		const onlyParent = split([
			chapter(P, [{ path: "src/a.ts", old: [[40, 43]] }]),
		]);
		expect(
			build(files, viewed, answer, onlyParent).m.chapterOfPiece(0, 0),
		).toEqual([UNPLACED]);
	});

	it("places a file-level piece of a gone file-level cluster by its old [0, 1]", () => {
		const compared = split([chapter(B, [{ path: "src/a.ts", old: [[0, 1]] }])]);
		const answer = answerOf([
			aFile(
				0,
				"src/a.ts",
				[gone("f1", { path: "src/a.ts", old: [0, 1], new: [0, 0] })],
				[only("f1", [], [], { hunk: -1, file: "Mode changed" })],
			),
		]);
		const { m } = build(files, chapters, answer, compared);
		expect(m.chapterOfPiece(0, 0)).toEqual([B]);
		expect(m.state(B)).toBe("new");
		expect(m.progress(B, "lines", false).clusters.total).toBe(1);
	});

	it("puts a gone file's pieces on the chapter that held them (Review Focus 2)", () => {
		const compared = split([
			chapter(B, [{ path: "src/old.ts", old: [[1, 4]] }]),
		]);
		const answer = answerOf([
			aFile(
				0,
				"src/a.ts",
				[{ key: "k1", kind: "reworked" }],
				[owning("k1", [[0, 4]], [], [[1, 5]])],
			),
			aFile(
				7,
				"src/old.ts",
				[gone("g9", { path: "src/old.ts", old: [1, 4], new: [0, 0] })],
				[only("g9", [[1, 4]])],
			),
		]);
		const { m } = build(files, chapters, answer, compared);
		expect(m.chapterOfPiece(7, 0)).toEqual([B]);
		// Gone files last on the page.
		const both = build(
			files,
			[
				chapter(B, [
					{ path: "src/a.ts", new: [[1, 5]] },
					{ path: "src/a.ts", old: [[20, 22]], new: [[20, 22]] },
				]),
			],
			answer,
			compared,
		).m;
		expect(both.parts(B).map((p) => p.index)).toEqual([0, 7]);
	});
});

describe("sinceModel: Unplaced fallbacks (rule 4)", () => {
	const files = [file(0, "src/a.ts", [lines("k1", 0, 0, 1, 4)])];
	const chapters = [chapter(A, [{ path: "src/a.ts", new: [[1, 5]] }])];
	const was: GoneWas = { path: "src/a.ts", old: [40, 43], new: [40, 40] };
	const compared = split([chapter(A, [{ path: "src/a.ts", old: [[40, 43]] }])]);
	const one = (
		clusters: AnswerCluster[],
		piece: SincePiece,
		cmp: SplitPage | null = compared,
		index = 0,
		path = "src/a.ts",
	) =>
		build(
			files,
			chapters,
			answerOf([aFile(index, path, clusters, [piece])]),
			cmp,
		).m;

	it("a piece with no key (a file put back to the base's content)", () => {
		const m = one([], only(undefined, [[2, 3]], [], { kind: "reverted" }));
		expect(m.chapterOfPiece(0, 0)).toEqual([UNPLACED]);
		expect(m.parts(UNPLACED)[0]?.whole).toEqual([0]);
	});

	it("a gone cluster without `was`", () => {
		expect(
			one([gone("g1")], only("g1", [[40, 43]])).chapterOfPiece(0, 0),
		).toEqual([UNPLACED]);
	});

	it("no compared split", () => {
		expect(
			one([gone("g1", was)], only("g1", [[40, 43]]), null).chapterOfPiece(0, 0),
		).toEqual([UNPLACED]);
	});

	it("no compared chapter holds its rows", () => {
		const elsewhere = split([
			chapter(A, [{ path: "src/a.ts", old: [[50, 60]] }]),
		]);
		expect(
			one([gone("g1", was)], only("g1", [[40, 43]]), elsewhere).chapterOfPiece(
				0,
				0,
			),
		).toEqual([UNPLACED]);
	});

	it("a compared chapter the viewed split lacks (call 4)", () => {
		const lacks = split([chapter(C, [{ path: "src/a.ts", old: [[40, 43]] }])]);
		expect(
			one([gone("g1", was)], only("g1", [[40, 43]]), lacks).chapterOfPiece(
				0,
				0,
			),
		).toEqual([UNPLACED]);
	});

	it("a file the viewed split doesn't know", () => {
		const m = build(
			[...files, file(1, "src/b.ts", [lines("b1", 0, 0, 1, 2)])],
			chapters,
			answerOf([
				aFile(
					1,
					"src/b.ts",
					[{ key: "b1", kind: "new" }],
					[owning("b1", [[0, 2]], [], [[1, 3]])],
				),
			]),
		).m;
		expect(m.chapterOfPiece(1, 0)).toEqual([UNPLACED]);
		expect(linesOf(m, UNPLACED)).toBe(2);
	});

	it("a gone file whose pieces rule 3 can't place", () => {
		const m = one(
			[gone("g9", { path: "src/old.ts", old: [1, 4], new: [0, 0] })],
			only("g9", [[1, 4]]),
			compared,
			9,
			"src/old.ts",
		);
		expect(m.chapterOfPiece(9, 0)).toEqual([UNPLACED]);
		expect(m.partsOf(9).map((p) => p.chapter)).toEqual([UNPLACED]);
	});

	it("a piece keyed to a cluster neither patch set has", () => {
		expect(one([], only("zz", [[2, 3]])).chapterOfPiece(0, 0)).toEqual([
			UNPLACED,
		]);
	});
});

describe("sinceModel: forged input", () => {
	const files = [file(0, "src/a.ts", [lines("k1", 0, 0, 1, 4)])];
	const chapters = [
		chapter(A, [{ path: "src/a.ts", new: [[1, 3]] }]),
		chapter(B, [{ path: "src/a.ts", new: [[3, 5]] }]),
	];
	const at = (w: unknown, compared: SplitPage) =>
		build(
			files,
			chapters,
			answerOf([
				aFile(
					0,
					"src/a.ts",
					[gone("g1", w as GoneWas)],
					[only("g1", [[40, 43]])],
				),
			]),
			compared,
		).m;
	const cmp = split([chapter(A, [{ path: "src/a.ts", old: [[0, 1000]] }])]);

	it("a `was` reversed, negative, huge or malformed is Unplaced, no throw", () => {
		for (const w of [
			{ path: "src/a.ts", old: [43, 40], new: [43, 40] },
			{ path: "src/a.ts", old: [-5, 3], new: [-5, -1] },
			{ path: "src/a.ts", old: [1e12, 1e12 + 3], new: [1e12, 1e12] },
			{ path: "src/a.ts", old: [1e300, Infinity], new: [Number.NaN, 2] },
			{ path: "src/a.ts", old: "1-3", new: null },
			{ path: 7, old: [1, 3], new: [1, 3] },
			null,
		]) {
			expect(at(w, cmp).chapterOfPiece(0, 0)).toEqual([UNPLACED]);
		}
	});

	it("a `was` path the compared split lacks is Unplaced", () => {
		expect(
			at({ path: "src/z.ts", old: [1, 3], new: [1, 1] }, cmp).chapterOfPiece(
				0,
				0,
			),
		).toEqual([UNPLACED]);
	});

	it("compares paths as plain strings: `..` and control characters match only themselves", () => {
		const odd = "src/../a\u0000\u001b.ts";
		const compared = split([
			chapter(A, [{ path: "src/a.ts", old: [[1, 3]] }]),
			chapter(B, [{ path: odd, old: [[1, 3]] }]),
		]);
		expect(
			at({ path: odd, old: [1, 3], new: [1, 1] }, compared).chapterOfPiece(
				0,
				0,
			),
		).toEqual([B]);
		expect(
			at(
				{ path: "src/../a.ts", old: [1, 3], new: [1, 1] },
				compared,
			).chapterOfPiece(0, 0),
		).toEqual([UNPLACED]);
	});

	it("a compared split with rows no cluster has, a row in two chapters and bad holds still places every piece once", () => {
		const compared = split([
			chapter(B, [
				{
					path: "src/a.ts",
					old: [
						[40, 41],
						[9000, 9001],
					],
				},
				{ path: "src/a.ts", old: [[5, 2]] as [number, number][] },
			]),
			chapter(A, [{ path: "src/a.ts", old: [[40, 41]] }]),
			chapter("NOT-AN-ID", [{ path: "src/a.ts", old: [[40, 43]] }]),
		]);
		const m = at({ path: "src/a.ts", old: [40, 43], new: [40, 40] }, compared);
		expect(m.chapterOfPiece(0, 0)).toEqual([A]);
		const all = [A, B, UNPLACED].flatMap((c) => m.parts(c));
		expect(all.flatMap((p) => p.whole)).toEqual([0]);
	});
});

describe("sinceModel: no interdiff (Review Focus 4)", () => {
	it("cuts whole clusters by the full diff's parts and counts as the since view does", () => {
		const files = [
			file(0, "src/a.ts", [
				lines("k1", 0, 0, 1, 10),
				lines("k2", 0, 0, 30, 2, {
					state: "reviewed",
					carried: { from: 1, rule: "exact" },
				}),
			]),
		];
		const chapters = [
			chapter(A, [
				{
					path: "src/a.ts",
					new: [
						[1, 6],
						[30, 32],
					],
				},
			]),
			chapter(B, [{ path: "src/a.ts", new: [[6, 11]] }]),
		];
		const answer = answerOf(
			[
				aFile(0, "src/a.ts", [
					{ key: "k1", kind: "reworked" },
					{ key: "k2", kind: "carried", state: "reviewed" } as AnswerCluster,
				]),
			],
			"unavailable",
		);
		const { m, view } = build(files, chapters, answer);
		expect(m.parts(A)[0]?.pieces).toEqual([{ key: "k1", owns: [[0, 5]] }]);
		expect(m.parts(B)[0]?.pieces).toEqual([{ key: "k1", owns: [[5, 10]] }]);
		expect(linesOf(m, A)).toBe(5);
		expect(linesOf(m, B)).toBe(5);
		expect(sinceProgress(unitsOf(answer, view)).lines.total).toBe(10);
	});
});

describe("sinceModel: a file-level change new since", () => {
	it("goes with the part that holds the file's file-level row", () => {
		const files = [
			file(0, "src/a.ts", [fileLevel("f1"), lines("k1", 0, 0, 1, 2)]),
		];
		const chapters = [
			chapter(A, [{ path: "src/a.ts", new: [[1, 3]] }]),
			chapter(B, [{ path: "src/a.ts", old: [[0, 1]] }]),
		];
		const answer = answerOf([
			aFile(0, "src/a.ts", [{ key: "f1", kind: "reworked" }], [], {
				fileLevelSince: true,
			}),
		]);
		const { m } = build(files, chapters, answer);
		expect(m.partsOf(0).map((p) => p.chapter)).toEqual([B]);
		expect(m.progress(B, "files", false).clusters.total).toBe(1);
	});
});

describe("sinceModel: state", () => {
	const files = [file(0, "src/a.ts", [lines("k1", 0, 0, 1, 4)])];
	const answer = answerOf([
		aFile(
			0,
			"src/a.ts",
			[{ key: "k1", kind: "reworked" }],
			[owning("k1", [[0, 4]], [], [[1, 5]])],
		),
	]);

	it("is new with a unit, emptied per the read, else none", () => {
		const { m } = build(
			files,
			[
				chapter(A, [{ path: "src/a.ts", new: [[1, 5]] }], { emptied: true }),
				chapter(B, [], { emptied: true }),
				chapter(C, []),
			],
			answer,
		);
		expect(m.state(A)).toBe("new");
		expect(m.state(B)).toBe("emptied");
		expect(m.state(C)).toBe("none");
		expect(m.state(UNPLACED)).toBe("none");
		expect(m.parts(C)).toEqual([]);
	});

	it("a parent's page holds its subchapters' parts", () => {
		const { m } = build(
			files,
			[
				chapter(P, [], {
					chapters: [chapter(S, [{ path: "src/a.ts", new: [[1, 5]] }])],
				}),
			],
			answer,
		);
		expect(m.parts(P).map((p) => p.chapter)).toEqual([S]);
		expect(m.parts(S).map((p) => p.chapter)).toEqual([S]);
		expect(m.state(P)).toBe("new");
	});

	it("counts a file split over two chapters in each, as the full diff's chapters do", () => {
		const { m } = build(
			files,
			[
				chapter(A, [{ path: "src/a.ts", new: [[1, 3]] }]),
				chapter(B, [{ path: "src/a.ts", new: [[3, 5]] }]),
			],
			answer,
		);
		expect(m.progress(A, "files", false).files.total).toBe(1);
		expect(m.progress(B, "files", false).files.total).toBe(1);
	});
});

describe("sinceModel: emptied", () => {
	const files = [file(0, "src/a.ts", [lines("k1", 0, 0, 1, 4)])];
	const answer = answerOf([
		aFile(
			0,
			"src/a.ts",
			[{ key: "k1", kind: "reworked" }],
			[owning("k1", [[0, 4]], [], [[1, 5]])],
		),
	]);
	const S2 = ID("sb2");

	it("is a leaf's own mark", () => {
		const { m } = build(
			files,
			[chapter(A, []), chapter(B, [], { emptied: true })],
			answer,
		);
		expect(m.emptied(B)).toBe(true);
		expect(m.state(B)).toBe("emptied");
		expect(m.emptied(A)).toBe(false);
		expect(m.emptied(UNPLACED)).toBe(false);
	});

	it("rolls up a parent whose subchapters are all emptied", () => {
		const { m } = build(
			files,
			[
				chapter(P, [], {
					chapters: [
						chapter(S, [], { emptied: true }),
						chapter(S2, [], { emptied: true }),
					],
				}),
			],
			answer,
		);
		expect(m.emptied(P)).toBe(true);
		expect(m.state(P)).toBe("emptied");
	});

	it("leaves a parent with one live subchapter not emptied", () => {
		const { m } = build(
			files,
			[
				chapter(P, [], {
					chapters: [chapter(S, [], { emptied: true }), chapter(S2, [])],
				}),
			],
			answer,
		);
		expect(m.emptied(S)).toBe(true);
		expect(m.emptied(P)).toBe(false);
		expect(m.state(P)).toBe("none");
	});

	it("stays emptied with units, whose state is new", () => {
		const { m } = build(
			files,
			[chapter(A, [{ path: "src/a.ts", new: [[1, 5]] }], { emptied: true })],
			answer,
		);
		expect(m.state(A)).toBe("new");
		expect(m.emptied(A)).toBe(true);
	});
});

describe("sinceModel: reading order", () => {
	const files = [file(0, "src/a.ts", [lines("k1", 0, 0, 1, 10)])];

	it("lists a cut piece's chapters in reading order, not by its first line", () => {
		// A comes first but holds the later lines; B carries the rest.
		const chapters = [
			chapter(A, [{ path: "src/a.ts", new: [[6, 11]] }]),
			chapter(B, [{ path: "src/a.ts", new: [[1, 6]] }]),
		];
		const piece = owning("k1", [[0, 10]], [[3, 5]], [[1, 11]], {
			rest: { old: [[3, 5]], new: [] },
		});
		const answer = answerOf([
			aFile(0, "src/a.ts", [{ key: "k1", kind: "reworked" }], [piece]),
		]);
		const { m } = build(files, chapters, answer);
		expect(m.chapterOfPiece(0, 0)).toEqual([A, B]);
		expect(m.parts(B)[0]?.rests).toEqual([0]);
		expect(m.parts(A)[0]?.rests).toEqual([]);
	});

	it("sends a part whose chapter the reading order doesn't know to Unplaced", () => {
		const chapters = [chapter(A, [{ path: "src/a.ts", new: [[1, 11]] }])];
		const view = viewOf(files);
		const full = splitModel(split(chapters), files);
		const ghost = ID("ghost");
		// A model whose parts name a chapter the split lacks.
		const model = {
			...full,
			partsOf: (i: number) =>
				full.partsOf(i).map((p) => ({ ...p, chapter: ghost })),
		};
		const answer = answerOf([
			aFile(
				0,
				"src/a.ts",
				[{ key: "k1", kind: "reworked" }],
				[only("k1", [[3, 5]])],
			),
		]);
		const m = sinceModel(model, answer, view, null);
		expect(m.chapterOfPiece(0, 0)).toEqual([UNPLACED]);
		expect(m.parts(UNPLACED).flatMap((p) => p.whole)).toEqual([0]);
		expect(linesOf(m, UNPLACED)).toBe(
			sinceProgress(unitsOf(answer, view)).lines.total,
		);
	});
});

describe("sinceModel: a file index the answer lists twice", () => {
	it("places both entries' pieces, nothing lost", () => {
		const files = [file(0, "src/a.ts", [lines("k1", 0, 0, 1, 10)])];
		const chapters = [
			chapter(A, [{ path: "src/a.ts", new: [[1, 6]] }]),
			chapter(B, [{ path: "src/a.ts", new: [[6, 11]] }]),
		];
		const answer = answerOf([
			aFile(0, "src/a.ts", [], [only(undefined, [[40, 43]])]),
			aFile(
				0,
				"src/a.ts",
				[{ key: "k1", kind: "reworked" }],
				[owning("k1", [[0, 10]], [], [[1, 11]])],
			),
		]);
		const { m, view } = build(files, chapters, answer);
		expect(m.chapterOfPiece(0, 0)).toEqual([A, B, UNPLACED]);
		const total = [A, B, UNPLACED].reduce((n, c) => n + linesOf(m, c), 0);
		expect(total).toBe(13);
		expect(total).toBe(sinceProgress(unitsOf(answer, view)).lines.total);
		expect(m.partsOf(0).map((p) => p.chapter)).toEqual([A, B, UNPLACED]);
	});
});

describe("sinceModel: no interdiff, a part already read", () => {
	it("still shows its piece of the cluster, with no unit", () => {
		// A's lines of k1 carry a mark from patch set 1; B's are new to read.
		const files = [
			file(0, "src/a.ts", [
				lines("k1", 0, 0, 1, 10, { reviewedLines: [[0, 5]] }),
			]),
		];
		const chapters = [
			chapter(A, [{ path: "src/a.ts", new: [[1, 6]] }]),
			chapter(B, [{ path: "src/a.ts", new: [[6, 11]] }]),
		];
		const answer = answerOf(
			[
				aFile(0, "src/a.ts", [
					{
						key: "k1",
						kind: "reworked",
						lines: { reviewed: [[0, 5]] },
					} as AnswerCluster,
				]),
			],
			"unavailable",
		);
		const { m, view } = build(files, chapters, answer);
		const [a] = m.parts(A);
		expect(a?.pieces).toEqual([{ key: "k1", owns: [[0, 5]] }]);
		expect(a?.units).toEqual([]);
		expect(m.state(A)).toBe("none");
		expect(linesOf(m, A)).toBe(0);
		expect(m.parts(B)[0]?.pieces).toEqual([{ key: "k1", owns: [[5, 10]] }]);
		expect(linesOf(m, B)).toBe(5);
		expect(sinceProgress(unitsOf(answer, view)).lines.total).toBe(5);
	});
});
