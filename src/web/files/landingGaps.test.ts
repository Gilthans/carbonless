import { describe, expect, it } from "vitest";
import { fileGaps } from "./gaps";
import type { Landing } from "./landing";
import { landingGaps } from "./landingGaps";

/** Old 20–22 became new 20–25 (3 lines more), old 50 was removed. */
const hunks = [
	{ oldStart: 17, oldCount: 9, newStart: 17, newCount: 12 },
	{ oldStart: 50, oldCount: 1, newStart: 52, newCount: 0 },
];
const gaps = fileGaps(hunks as never, 100);
const at = (over: Partial<Landing>): Landing => ({
	path: "a.ts",
	index: 0,
	seq: 1,
	...over,
});
const needs = (over: Partial<Landing>) =>
	landingGaps(at(over), gaps, hunks, undefined);

describe("the hidden lines a landing loads", () => {
	it("are its line or range with a little context, within the gap", () => {
		expect(needs({ line: 3 })).toEqual([[1, 6]]);
		expect(needs({ line: 35, end: 38 })).toEqual([[32, 41]]);
	});

	it("are only what the hunks don't show, when a range crosses an edge", () => {
		expect(needs({ line: 14, end: 20 })).toEqual([[11, 16]]);
		// Over the whole hunk: both sides of it.
		expect(needs({ line: 15, end: 31 })).toEqual([
			[12, 16],
			[29, 34],
		]);
		expect(needs({ line: 18, end: 24 })).toEqual([]);
	});

	it("are found from old numbers through what the hunks above added and removed", () => {
		expect(needs({ side: "LEFT", line: 3 })).toEqual([[1, 6]]);
		// Old 40 is new 43, old 60 (past the removed line) new 62.
		expect(needs({ side: "LEFT", line: 40 })).toEqual([[40, 46]]);
		expect(needs({ side: "LEFT", line: 60 })).toEqual([[59, 65]]);
	});

	it("come through the base in the since view: the head line each became", () => {
		const left = (n: number) =>
			n === 5 ? null : { side: "RIGHT" as const, line: n + 30 };
		expect(
			landingGaps(at({ side: "LEFT", line: 4, end: 6 }), gaps, hunks, left),
		).toEqual([[31, 39]]);
	});

	it("are none for a moved line, a line past the file, or a thread's link (its bubble opens on the hidden row)", () => {
		expect(needs({ line: 3, moved: true })).toEqual([]);
		expect(needs({ line: 400 })).toEqual([]);
		expect(needs({ line: 3, thread: "PRRT_x" })).toEqual([]);
		expect(needs({ line: 3, conversation: "01" })).toEqual([]);
		expect(needs({})).toEqual([]);
	});

	it("are bounded, whatever range an address names", () => {
		const big = fileGaps(hunks as never, 1_000_000);
		const [range] = landingGaps(
			at({ line: 200, end: 900_000 }),
			big,
			hunks,
			undefined,
		);
		expect((range?.[1] ?? 0) - (range?.[0] ?? 0)).toBeLessThan(10_100);
	});
});
