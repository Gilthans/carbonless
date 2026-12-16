import { describe, expect, it } from "vitest";
import type { ClusterView, DiffLine } from "../../shared/types";
import { type FilePart, UNPLACED } from "./model";
import { lines } from "./modelFixture";
import {
	type PartRun,
	partBody,
	partMayShow,
	partRuns,
	partShown,
} from "./partRuns";

const ctx = (n: number): DiffLine => ({
	kind: "context",
	oldNo: n,
	newNo: n,
	text: `c${n}`,
});
const del = (n: number, key: string): DiffLine => ({
	kind: "del",
	oldNo: n,
	text: `d${n}`,
	clusterKey: key,
});
const add = (n: number, key: string): DiffLine => ({
	kind: "add",
	newNo: n,
	text: `a${n}`,
	clusterKey: key,
});

/** A part of chapter "A" holding these pieces. */
const part = (pieces: FilePart["pieces"]): FilePart =>
	({
		chapter: "A",
		index: 0,
		pieces,
		whole: [],
		entire: false,
		others: [],
	}) as unknown as FilePart;

const runsOf = (m: Map<DiffLine, PartRun>) => [...m.values()];

// k: old 2-3 removed, new 2-4 added (5 lines: 0,1 removed; 2,3,4 added).
const k = lines("k", 2, 2, 2, 3);
const hunkK = {
	lines: [
		ctx(1),
		del(2, "k"),
		del(3, "k"),
		add(2, "k"),
		add(3, "k"),
		add(4, "k"),
		ctx(5),
	],
};

describe("partRuns", () => {
	it("a cluster whole in the part is one here run", () => {
		const runs = partRuns(
			hunkK,
			[k],
			part([{ key: "k", owns: [[0, 5]] }]),
			() => "A",
		);
		expect(runsOf(runs)).toEqual([{ kind: "here", key: "k", owns: [[0, 5]] }]);
		expect(runs.get(hunkK.lines[1] as DiffLine)).toBeDefined();
	});

	it("two pieces of one key own the union of their lines", () => {
		const runs = partRuns(
			hunkK,
			[k],
			part([
				{ key: "k", owns: [[0, 2]] },
				{ key: "k", owns: [[2, 5]] },
			]),
			() => "A",
		);
		expect(runsOf(runs)).toEqual([{ kind: "here", key: "k", owns: [[0, 5]] }]);
	});

	it("a cluster cut in the middle gives here, elsewhere, here", () => {
		const runs = partRuns(
			hunkK,
			[k],
			part([
				{
					key: "k",
					owns: [
						[0, 2],
						[4, 5],
					],
				},
			]),
			(side, n) =>
				(side === "new" && n === 2) || (side === "new" && n === 3) ? "B" : "A",
		);
		expect(runsOf(runs)).toEqual([
			{ kind: "here", key: "k", owns: [[0, 2]] },
			{
				kind: "elsewhere",
				chapter: "B",
				lines: 2,
				first: { side: "RIGHT", line: 2 },
			},
			{ kind: "here", key: "k", owns: [[4, 5]] },
		]);
	});

	it("removed lines here and added lines elsewhere give two runs", () => {
		const runs = partRuns(
			hunkK,
			[k],
			part([{ key: "k", owns: [[0, 2]] }]),
			(side) => (side === "new" ? "B" : "A"),
		);
		expect(runsOf(runs)).toEqual([
			{ kind: "here", key: "k", owns: [[0, 2]] },
			{
				kind: "elsewhere",
				chapter: "B",
				lines: 3,
				first: { side: "RIGHT", line: 2 },
			},
		]);
	});

	it("two neighbouring clusters of two other chapters give two elsewhere runs", () => {
		const a = lines("a", 0, 0, 2, 2);
		const b = lines("b", 0, 0, 4, 1);
		const hunk = { lines: [ctx(1), add(2, "a"), add(3, "a"), add(4, "b")] };
		const runs = partRuns(hunk, [a, b], part([]), (_, n) =>
			n < 4 ? "B" : "C",
		);
		expect(runsOf(runs)).toEqual([
			{
				kind: "elsewhere",
				chapter: "B",
				lines: 2,
				first: { side: "RIGHT", line: 2 },
			},
			{
				kind: "elsewhere",
				chapter: "C",
				lines: 1,
				first: { side: "RIGHT", line: 4 },
			},
		]);
	});

	it("an unplaced run names UNPLACED, and so does a line chapterOf doesn't know", () => {
		const runs = partRuns(hunkK, [k], part([]), (side) =>
			side === "old" ? UNPLACED : undefined,
		);
		expect(runsOf(runs)).toEqual([
			{
				kind: "elsewhere",
				chapter: UNPLACED,
				lines: 5,
				first: { side: "LEFT", line: 2 },
			},
		]);
	});

	it("a hunk with nothing here has no here run", () => {
		const runs = partRuns(
			hunkK,
			[k],
			part([{ key: "other", owns: [[0, 5]] }]),
			() => "B",
		);
		expect(runsOf(runs).some((r) => r.kind === "here")).toBe(false);
		expect(runsOf(runs)).toHaveLength(1);
	});

	it("a piece naming lines past its cluster owns none of the hunk's other lines", () => {
		// Owns index 9 only: the cluster has 5 lines; every line is elsewhere.
		const runs = partRuns(
			hunkK,
			[k],
			part([{ key: "k", owns: [[9, 10]] }]),
			() => "A",
		);
		expect(runsOf(runs)).toEqual([
			{
				kind: "elsewhere",
				chapter: "A",
				lines: 5,
				first: { side: "LEFT", line: 2 },
			},
		]);
	});
});

describe("partBody", () => {
	const x = lines("x", 0, 0, 1, 1);
	const y = lines("y", 0, 0, 10, 2);
	const z = lines("z", 0, 0, 20, 1);
	const hunks = [
		{ lines: [add(1, "x")] },
		{ lines: [add(10, "y"), add(11, "y")] },
		{ lines: [add(20, "z")] },
	];
	const clusters: ClusterView[] = [x, y, z];

	it("three hunks with the middle one elsewhere", () => {
		const p = part([
			{ key: "x", owns: [[0, 1]] },
			{ key: "z", owns: [[0, 1]] },
		]);
		const body = partBody(hunks, (i) =>
			partRuns(hunks[i] as (typeof hunks)[number], clusters, p, () => "B"),
		);
		expect(body).toEqual([
			{ kind: "hunk", index: 0 },
			{
				kind: "stretch",
				from: 1,
				to: 1,
				where: [{ chapter: "B", lines: 2, first: { side: "RIGHT", line: 10 } }],
			},
			{ kind: "hunk", index: 2 },
		]);
	});

	it("two neighbouring elsewhere hunks are one stretch that adds up their lines by chapter", () => {
		const p = part([{ key: "x", owns: [[0, 1]] }]);
		const body = partBody(hunks, (i) =>
			partRuns(hunks[i] as (typeof hunks)[number], clusters, p, (_, n) =>
				n === 11 ? UNPLACED : "B",
			),
		);
		expect(body).toEqual([
			{ kind: "hunk", index: 0 },
			{
				kind: "stretch",
				from: 1,
				to: 2,
				where: [
					{ chapter: "B", lines: 2, first: { side: "RIGHT", line: 10 } },
					{ chapter: UNPLACED, lines: 1, first: { side: "RIGHT", line: 11 } },
				],
			},
		]);
	});
});

describe("partShown and partMayShow: which rows a card has, for its threads", () => {
	// Hunk 0: x (new 2-3) with context 1 and 4; hunk 1: y (new 10-11);
	// hunk 2: z (new 20); hunk 3: w (new 30). Gaps above hunks 1, 2, 3.
	const x = lines("x", 0, 0, 2, 2);
	const y = lines("y", 0, 0, 10, 2);
	const z = lines("z", 0, 0, 20, 1);
	const w = lines("w", 0, 0, 30, 1);
	const hunks = [
		{ lines: [ctx(1), add(2, "x"), add(3, "x"), ctx(4)] },
		{ lines: [ctx(9), add(10, "y"), add(11, "y")] },
		{ lines: [add(20, "z"), ctx(21)] },
		{ lines: [add(30, "w")] },
	];
	const clusters: ClusterView[] = [x, y, z, w];
	// This card: line 2 of x, and w. Line 3, y and z are another chapter's.
	const p = part([
		{ key: "x", owns: [[0, 1]] },
		{ key: "w", owns: [[0, 1]] },
	]);
	const shownOf = (fp: FilePart) => {
		const runs = hunks.map((h) => partRuns(h, clusters, fp, () => "B"));
		return partShown(
			hunks,
			(i) => runs[i] ?? new Map(),
			partBody(hunks, (i) => runs[i] ?? new Map()),
		);
	};

	it("a drawn hunk: its own lines and context have rows, a line elsewhere has none", () => {
		const s = shownOf(p);
		expect(s.line("RIGHT", 2)).toBe(true);
		expect(s.line("RIGHT", 1)).toBe(true);
		expect(s.line("LEFT", 4)).toBe(true);
		expect(s.line("RIGHT", 3)).toBe(false);
		expect(s.line("RIGHT", 30)).toBe(true);
	});

	it("a stretch: none of its lines, context included, and no gap between its hunks", () => {
		const s = shownOf(p);
		for (const n of [9, 10, 11, 20, 21]) expect(s.line("RIGHT", n)).toBe(false);
		expect(s.gap(1)).toBe(true);
		expect(s.gap(2)).toBe(false);
		expect(s.gap(3)).toBe(true);
	});

	it("each line and gap is on at least one of the file's cards", () => {
		const other = part([
			{ key: "x", owns: [[1, 2]] },
			{ key: "y", owns: [[0, 2]] },
			{ key: "z", owns: [[0, 1]] },
		]);
		const cards = [shownOf(p), shownOf(other)];
		for (const h of hunks)
			for (const l of h.lines) {
				const n = l.newNo as number;
				expect(cards.some((c) => c.line("RIGHT", n))).toBe(true);
			}
		for (const g of [0, 1, 2, 3, 4])
			expect(cards.some((c) => c.gap(g))).toBe(true);
	});

	it("before the hunks: a changed line another part owns may not show; one owned, or no changed line, may", () => {
		expect(partMayShow(clusters, p, "RIGHT", 2)).toBe(true);
		expect(partMayShow(clusters, p, "RIGHT", 3)).toBe(false);
		expect(partMayShow(clusters, p, "RIGHT", 10)).toBe(false);
		expect(partMayShow(clusters, p, "RIGHT", 30)).toBe(true);
		expect(partMayShow(clusters, p, "RIGHT", 5)).toBe(true);
		expect(partMayShow(clusters, p, "LEFT", 2)).toBe(true);
	});
});
