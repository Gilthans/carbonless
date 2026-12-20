import { describe, expect, it } from "vitest";
import type { DiffLine } from "../../shared/types";
import type { FilePart } from "../chapters/model";
import { lines } from "../chapters/modelFixture";
import { partRuns } from "../chapters/partRuns";
import { hunkLayout } from "./hunkLayout";

const ctx = (n: number): DiffLine => ({
	kind: "context",
	oldNo: n,
	newNo: n,
	text: `c${n}`,
});
const add = (n: number, key: string): DiffLine => ({
	kind: "add",
	newNo: n,
	text: `a${n}`,
	clusterKey: key,
});

// b: new 2-5; 2 and 5 here, 3-4 in chapter 2.
const hunk = [
	ctx(1),
	add(2, "b"),
	add(3, "b"),
	add(4, "b"),
	add(5, "b"),
	ctx(6),
];
const part = {
	chapter: "A",
	pieces: [
		{
			key: "b",
			owns: [
				[0, 1],
				[3, 4],
			],
		},
	],
	whole: [],
} as unknown as FilePart;
const runs = partRuns(
	{ lines: hunk },
	[lines("b", 1, 0, 2, 4)],
	part,
	(_, n) => (n === 3 || n === 4 ? "ch2" : "A"),
);

describe("hunkLayout with a part", () => {
	for (const view of ["unified", "side-by-side"] as const) {
		it(`${view}: a run per here run, one away row where the lines elsewhere were`, () => {
			const laid = hunkLayout(
				hunk,
				false,
				view,
				null,
				undefined,
				undefined,
				runs,
			);
			const shape = laid.runs.map((r) =>
				r.away
					? `away:${r.away.chapter}:${r.away.lines}`
					: r.here
						? `here:${r.lines.map((l) => l.newNo).join(",")}`
						: `ctx:${r.lines.map((l) => l.newNo).join(",")}`,
			);
			expect(shape).toEqual([
				"ctx:1",
				"here:2",
				"away:ch2:2",
				"here:5",
				"ctx:6",
			]);
			const drawn = laid.runs.flatMap((r) => r.lines);
			expect(drawn.some((l) => l.newNo === 3 || l.newNo === 4)).toBe(false);
			for (const r of laid.runs.filter((x) => x.away)) {
				expect(r.lines).toEqual([]);
				expect(r.side).toEqual(view === "side-by-side" ? [] : null);
			}
		});
	}

	// Clusters b (new 2), c (new 4): b here, c in chapter 2; and d (new
	// 1-2), e (new 5-6) for the hunk's first and last lines.
	const shapeOf = (laid: ReturnType<typeof hunkLayout>) =>
		laid.runs.map((r) =>
			r.away
				? `away:${r.away.chapter}:${r.away.lines}`
				: r.here
					? `here:${r.lines.map((l) => l.newNo).join(",")}`
					: `ctx:${r.lines.map((l) => l.newNo).join(",")}`,
		);
	const owning = (...keys: string[]) =>
		({
			chapter: "A",
			pieces: keys.map((key) => ({ key, owns: [[0, 2]] })),
			whole: [],
		}) as unknown as FilePart;
	const layOut = (
		h: DiffLine[],
		p: FilePart,
		view: "unified" | "side-by-side",
	) =>
		shapeOf(
			hunkLayout(
				h,
				false,
				view,
				null,
				undefined,
				undefined,
				partRuns(
					{ lines: h },
					[
						lines("b", 1, 0, 2, 1),
						lines("c", 1, 0, 4, 1),
						lines("d", 1, 0, 1, 2),
						lines("e", 1, 0, 5, 2),
					],
					p,
					() => "ch2",
				),
			),
		);
	for (const view of ["unified", "side-by-side"] as const) {
		it(`${view}: an away row between two context lines sits between them`, () => {
			const h = [ctx(1), add(2, "b"), ctx(3), add(4, "c"), ctx(5), ctx(6)];
			expect(layOut(h, owning("b"), view)).toEqual([
				"ctx:1",
				"here:2",
				"ctx:3",
				"away:ch2:1",
				"ctx:5,6",
			]);
		});
		it(`${view}: an away row of the hunk's first lines is drawn first`, () => {
			const h = [add(1, "d"), add(2, "d"), ctx(3), add(4, "c"), ctx(5)];
			expect(layOut(h, owning("c"), view)).toEqual([
				"away:ch2:2",
				"ctx:3",
				"here:4",
				"ctx:5",
			]);
		});
		it(`${view}: an away row of the hunk's last lines is drawn last`, () => {
			const h = [ctx(1), add(2, "b"), ctx(3), ctx(4), add(5, "e"), add(6, "e")];
			expect(layOut(h, owning("b"), view)).toEqual([
				"ctx:1",
				"here:2",
				"ctx:3,4",
				"away:ch2:2",
			]);
		});
	}

	it("without a part, the layout is the one it always was", () => {
		expect(
			hunkLayout(hunk, false, "unified", null, undefined, undefined, undefined),
		).toEqual(hunkLayout(hunk, false, "unified"));
		const laid = hunkLayout(hunk, false, "unified");
		expect(laid.runs.some((r) => r.away || r.here)).toBe(false);
		expect(laid.runs.flatMap((r) => r.lines)).toHaveLength(hunk.length);
	});
});
