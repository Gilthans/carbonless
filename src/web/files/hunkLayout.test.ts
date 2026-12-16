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

	it("without a part, the layout is the one it always was", () => {
		expect(
			hunkLayout(hunk, false, "unified", null, undefined, undefined, undefined),
		).toEqual(hunkLayout(hunk, false, "unified"));
		const laid = hunkLayout(hunk, false, "unified");
		expect(laid.runs.some((r) => r.away || r.here)).toBe(false);
		expect(laid.runs.flatMap((r) => r.lines)).toHaveLength(hunk.length);
	});
});
