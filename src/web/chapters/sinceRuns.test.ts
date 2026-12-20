import { describe, expect, it } from "vitest";
import type { SincePiece } from "../../shared/pieces";
import type { ClusterView, DiffLine, SinceMark } from "../../shared/types";
import { UNPLACED } from "./model";
import { lines } from "./modelFixture";
import { partBody } from "./partRuns";
import type { SincePart } from "./sinceModel";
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
	const applied = (
		changes: ReturnType<typeof sincePartMarks>,
	): { clusters: ClusterView[]; marks: SinceMark[] } => {
		const c = changes.find((x) => x.key === "k");
		const m = changes.find((x) => x.sinceMark)?.sinceMark;
		return {
			clusters: [
				c
					? {
							...k,
							state: c.state,
							...(c.reviewedLines ? { reviewedLines: c.reviewedLines } : {}),
							...(c.crossedLines ? { crossedLines: c.crossedLines } : {}),
						}
					: k,
			],
			marks: m ? [m] : [],
		};
	};

	it("counts pieces, whole and rests", () => {
		const file = fileOf();
		const marks = sincePartMarks(file, partA, "reviewed");
		expect(sincePartFinishes(file, partA, [])).toBe(false);
		expect(sincePartFinishes(file, partA, marks)).toBe(true);
		// A's marks don't finish B: its lines and its whole piece are left.
		expect(sincePartFinishes(file, partB, marks)).toBe(false);
		// The owned lines alone don't finish A: the rest it carries is left.
		expect(
			sincePartFinishes(
				file,
				partA,
				marks.filter((c) => c.key === "k"),
			),
		).toBe(false);
		// Nor B's lines without its whole piece.
		const b = sincePartMarks(file, partB, "reviewed");
		expect(
			sincePartFinishes(
				file,
				partB,
				b.filter((c) => c.key === "k"),
			),
		).toBe(false);
		expect(sincePartFinishes(file, partB, b)).toBe(true);
	});

	it("a mark made on All shows on the page, and the reverse", () => {
		// All's header: the whole cluster and every since-only side.
		const all: SinceMark = {
			since: 1,
			path: "f",
			reviewed: {
				old: [
					[14, 15],
					[20, 21],
				],
				new: [],
			},
			crossed: { old: [], new: [] },
		};
		const read = fileOf([{ ...k, state: "reviewed" }], [all]);
		expect(sincePartFinishes(read, partA, [])).toBe(true);
		expect(sincePartFinishes(read, partB, [])).toBe(true);
		expect(sincePartMarks(read, partA, "reviewed")).toEqual([]);
		// The page's marks, read back as All reads them.
		const a = applied(sincePartMarks(fileOf(), partA, "reviewed"));
		expect(a.clusters[0]).toMatchObject({ reviewedLines: [[0, 3]] });
		expect(sincePartFinishes(fileOf(a.clusters, a.marks), partA, [])).toBe(
			true,
		);
		expect(sincePartFinishes(fileOf(a.clusters, a.marks), partB, [])).toBe(
			false,
		);
	});

	it("resets only the part, and only once it is finished", () => {
		const file = fileOf();
		expect(sincePartReset(file, partA, "reviewed")).toEqual([]);
		const a = applied(sincePartMarks(file, partA, "reviewed"));
		const done = fileOf(a.clusters, a.marks);
		const reset = sincePartReset(done, partA, "reviewed");
		expect(reset).toEqual([
			expect.objectContaining({ key: "k", state: "unreviewed" }),
			expect.objectContaining({ key: "since:1:f", state: "unreviewed" }),
		]);
	});
});
