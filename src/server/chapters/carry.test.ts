import { describe, expect, it } from "vitest";
import { bestCpuRatio, repeat } from "../../../test/cpu";
import type { DiffRows, FileRows, Side } from "../../shared/chapterRows";
import { CHAPTER_LIMITS, type FileHold } from "../../shared/chapters";
import type { LayoutMap } from "../../shared/layout";
import { normalize } from "../../shared/lineRanges";
import { carryHolds, closedChapters, fitCarry } from "./carry";

const C = "01jf0000000000000000000001";
const D = "01jf0000000000000000000002";

/** A file's rows in this diff order. */
function file(...rows: [Side, number][]): FileRows {
	const side = (s: Side) =>
		normalize(rows.filter(([x]) => x === s).map(([, l]) => [l, l + 1]));
	return {
		order: rows.map(([s, line]) => ({ side: s, line })),
		old: side("old"),
		new: side("new"),
	};
}
const fresh = (...lines: number[]) =>
	file(...lines.map((l): [Side, number] => ["new", l]));
const rows = (entries: Record<string, FileRows>): DiffRows =>
	new Map(Object.entries(entries));
const same = (path: string): LayoutMap => ({
	fromPath: path,
	head: null,
	base: null,
});
const holds = (
	entries: [string, FileHold[]][],
): ReadonlyMap<string, readonly FileHold[]> => new Map(entries);

const carry = (
	h: ReadonlyMap<string, readonly FileHold[]>,
	from: DiffRows,
	to: DiffRows,
	maps: Record<string, LayoutMap> | null = Object.fromEntries(
		[...to.keys()].map((p) => [p, same(p)]),
	),
	closed: ReadonlySet<string> = new Set(),
) => carryHolds({ holds: h, closed, maps, from, to });

describe("carryHolds", () => {
	it("a kept row keeps its chapter", () => {
		const from = rows({ "a.ts": fresh(10, 11) });
		expect(
			carry(holds([[C, [{ path: "a.ts", new: [[10, 12]] }]]]), from, from),
		).toEqual([{ chapter: C, files: [{ path: "a.ts", new: [[10, 12]] }] }]);
	});

	it("a kept row keeps it when lines above shift it", () => {
		const from = rows({ "a.ts": fresh(10, 11) });
		const to = rows({ "a.ts": fresh(13, 14) });
		const maps = {
			"a.ts": {
				fromPath: "a.ts",
				head: [{ oldStart: 1, oldCount: 0, newStart: 2, newCount: 3 }],
				base: null,
			},
		};
		expect(
			carry(holds([[C, [{ path: "a.ts", new: [[10, 12]] }]]]), from, to, maps),
		).toEqual([{ chapter: C, files: [{ path: "a.ts", new: [[13, 15]] }] }]);
	});

	it("a removed line is kept through the base map, and never when the base map is none", () => {
		const from = rows({ "a.ts": file(["old", 5]) });
		const to = rows({ "a.ts": file(["old", 7]) });
		const h = holds([[C, [{ path: "a.ts", old: [[5, 6]] }]]]);
		const base = [{ oldStart: 1, oldCount: 0, newStart: 2, newCount: 2 }];
		expect(
			carry(h, from, to, { "a.ts": { fromPath: "a.ts", head: null, base } }),
		).toEqual([{ chapter: C, files: [{ path: "a.ts", old: [[7, 8]] }] }]);
		expect(
			carry(h, from, rows({ "a.ts": file(["old", 5]) }), {
				"a.ts": { fromPath: "a.ts", head: null, base: "none" },
			}),
		).toEqual([]);
	});

	it("new rows between two kept rows of a chapter join it", () => {
		const from = rows({ "a.ts": fresh(10, 20) });
		const to = rows({ "a.ts": fresh(10, 15, 16, 20) });
		const h = holds([
			[
				C,
				[
					{
						path: "a.ts",
						new: [
							[10, 11],
							[20, 21],
						],
					},
				],
			],
		]);
		expect(carry(h, from, to)).toEqual([
			{
				chapter: C,
				files: [
					{
						path: "a.ts",
						new: [
							[10, 11],
							[15, 17],
							[20, 21],
						],
					},
				],
			},
		]);
	});

	it("between, 175 lines apart", () => {
		const from = rows({ "a.ts": fresh(1, 176) });
		const all = Array.from({ length: 176 }, (_, i) => i + 1);
		const to = rows({ "a.ts": fresh(...all) });
		const h = holds([
			[
				C,
				[
					{
						path: "a.ts",
						new: [
							[1, 2],
							[176, 177],
						],
					},
				],
			],
		]);
		expect(carry(h, from, to)).toEqual([
			{ chapter: C, files: [{ path: "a.ts", new: [[1, 177]] }] },
		]);
	});

	it("between kept rows of two chapters: none", () => {
		const from = rows({ "a.ts": fresh(10, 20) });
		const to = rows({ "a.ts": fresh(10, 15, 20) });
		const h = holds([
			[C, [{ path: "a.ts", new: [[10, 11]] }]],
			[D, [{ path: "a.ts", new: [[20, 21]] }]],
		]);
		expect(carry(h, from, to)).toEqual([
			{ chapter: C, files: [{ path: "a.ts", new: [[10, 11]] }] },
			{ chapter: D, files: [{ path: "a.ts", new: [[20, 21]] }] },
		]);
	});

	it("below a file's last kept row, all its kept rows in one chapter: none (and above its first)", () => {
		const from = rows({ "a.ts": fresh(10, 20) });
		const to = rows({ "a.ts": fresh(5, 10, 15, 20, 25) });
		const h = holds([
			[
				C,
				[
					{
						path: "a.ts",
						new: [
							[10, 11],
							[20, 21],
						],
					},
				],
			],
		]);
		expect(carry(h, from, to)).toEqual([
			{
				chapter: C,
				files: [
					{
						path: "a.ts",
						new: [
							[10, 11],
							[15, 16],
							[20, 21],
						],
					},
				],
			},
		]);
	});

	it("beside a kept row no chapter holds: none", () => {
		const from = rows({ "a.ts": fresh(10, 20, 30) });
		const to = rows({ "a.ts": fresh(10, 15, 20, 25, 30) });
		const h = holds([
			[
				C,
				[
					{
						path: "a.ts",
						new: [
							[10, 11],
							[30, 31],
						],
					},
				],
			],
		]);
		expect(carry(h, from, to)).toEqual([
			{
				chapter: C,
				files: [
					{
						path: "a.ts",
						new: [
							[10, 11],
							[30, 31],
						],
					},
				],
			},
		]);
	});

	it("between two kept rows of a closed-view chapter: none (and of a subchapter whose parent is closed)", () => {
		const from = rows({ "a.ts": fresh(10, 20) });
		const to = rows({ "a.ts": fresh(10, 15, 20) });
		const h = holds([
			[
				C,
				[
					{
						path: "a.ts",
						new: [
							[10, 11],
							[20, 21],
						],
					},
				],
			],
		]);
		const closed = closedChapters([
			{ id: D, parent: null, closed: true },
			{ id: C, parent: D, closed: false },
		]);
		expect([...closed].sort()).toEqual([C, D]);
		expect(carry(h, from, to, undefined, closed)).toEqual([
			{
				chapter: C,
				files: [
					{
						path: "a.ts",
						new: [
							[10, 11],
							[20, 21],
						],
					},
				],
			},
		]);
		expect(
			closedChapters([
				{ id: D, parent: null, closed: false },
				{ id: C, parent: D, closed: false },
			]).size,
		).toBe(0);
	});

	it("kept rows of a closed-view chapter keep it", () => {
		const from = rows({ "a.ts": fresh(10, 11) });
		expect(
			carry(
				holds([[C, [{ path: "a.ts", new: [[10, 12]] }]]]),
				from,
				from,
				undefined,
				new Set([C]),
			),
		).toEqual([{ chapter: C, files: [{ path: "a.ts", new: [[10, 12]] }] }]);
	});

	it("a new file: none", () => {
		const from = rows({ "a.ts": fresh(1) });
		const to = rows({ "a.ts": fresh(1), "b.ts": fresh(1, 2) });
		const h = holds([[C, [{ path: "a.ts", new: [[1, 2]] }]]]);
		expect(carry(h, from, to, { "a.ts": same("a.ts") })).toEqual([
			{ chapter: C, files: [{ path: "a.ts", new: [[1, 2]] }] },
		]);
	});

	it("a renamed file keeps its chapter under the new path", () => {
		const from = rows({ "old.ts": fresh(3, 4) });
		const to = rows({ "new.ts": fresh(3, 4) });
		const h = holds([[C, [{ path: "old.ts", new: [[3, 5]], test: true }]]]);
		expect(carry(h, from, to, { "new.ts": same("old.ts") })).toEqual([
			{ chapter: C, files: [{ path: "new.ts", new: [[3, 5]], test: true }] },
		]);
	});

	it("the file-level row is kept when both sides have it", () => {
		const h = holds([[C, [{ path: "bin", old: [[0, 1]] }]]]);
		const from = rows({ bin: file(["old", 0]) });
		expect(carry(h, from, from)).toEqual([
			{ chapter: C, files: [{ path: "bin", old: [[0, 1]] }] },
		]);
		expect(carry(h, from, rows({ bin: fresh(1) }))).toEqual([]);
	});

	it("above a file's first kept line, in a file with a file-level row: none", () => {
		// A renamed or mode-changed file: its file-level row and line 10 in C.
		const from = rows({ "a.ts": file(["old", 0], ["new", 10]) });
		const to = rows({
			"a.ts": file(["old", 0], ["new", 5], ["new", 10], ["new", 20]),
		});
		const h = holds([[C, [{ path: "a.ts", old: [[0, 1]], new: [[10, 11]] }]]]);
		expect(carry(h, from, to)).toEqual([
			{ chapter: C, files: [{ path: "a.ts", old: [[0, 1]], new: [[10, 11]] }] },
		]);
	});

	it("a file whose only kept row is the file-level row: a new line stays unplaced", () => {
		const from = rows({ "a.ts": file(["old", 0]) });
		const to = rows({ "a.ts": file(["old", 0], ["new", 1]) });
		const h = holds([[C, [{ path: "a.ts", old: [[0, 1]] }]]]);
		expect(carry(h, from, to)).toEqual([
			{ chapter: C, files: [{ path: "a.ts", old: [[0, 1]] }] },
		]);
	});

	it("between is read in the diff's order: a cluster's removed rows before its added rows", () => {
		// One cluster: old 5-6 then new 5-6. Kept: old 5 and new 6, both C.
		const from = rows({ "a.ts": file(["old", 5], ["new", 6]) });
		const to = rows({
			"a.ts": file(["old", 5], ["old", 6], ["new", 5], ["new", 6]),
		});
		const h = holds([[C, [{ path: "a.ts", old: [[5, 6]], new: [[6, 7]] }]]]);
		expect(carry(h, from, to)).toEqual([
			{ chapter: C, files: [{ path: "a.ts", old: [[5, 7]], new: [[5, 7]] }] },
		]);
		// Read by number alone, old 6 sits after new 5 and 6: here it is
		// after old 5 only, with D's new 6 next: none.
		const h2 = holds([
			[C, [{ path: "a.ts", old: [[5, 6]] }]],
			[D, [{ path: "a.ts", new: [[6, 7]] }]],
		]);
		expect(carry(h2, from, to)).toEqual([
			{ chapter: C, files: [{ path: "a.ts", old: [[5, 6]] }] },
			{ chapter: D, files: [{ path: "a.ts", new: [[6, 7]] }] },
		]);
	});

	it("no interdiff: nothing is placed", () => {
		const from = rows({ "a.ts": fresh(1) });
		expect(
			carry(holds([[C, [{ path: "a.ts", new: [[1, 2]] }]]]), from, from, null),
		).toEqual([]);
	});

	it("the test mark stays", () => {
		const from = rows({ "a.ts": fresh(1), "b.ts": fresh(1) });
		expect(
			carry(
				holds([
					[
						C,
						[
							{ path: "b.ts", new: [[1, 2]], test: true },
							{ path: "a.ts", new: [[1, 2]] },
						],
					],
				]),
				from,
				from,
			),
		).toEqual([
			{
				chapter: C,
				files: [
					{ path: "b.ts", new: [[1, 2]], test: true },
					{ path: "a.ts", new: [[1, 2]] },
				],
			},
		]);
	});
});

describe("fitCarry", () => {
	/** `n` separate one-line runs on the new side, from line 1. */
	const runs = (n: number, from = 1) =>
		Array.from({ length: n }, (_, i): [number, number] => [
			from + 2 * i,
			from + 2 * i + 1,
		]);

	it("a carried side of more than 1,000 runs is packed into several holds", () => {
		const out = fitCarry([
			{ chapter: C, files: [{ path: "a.ts", new: runs(2_500), test: true }] },
		]);
		expect(out).toHaveLength(1);
		const files = out[0]?.files ?? [];
		expect(files.map((f) => f.new?.length)).toEqual([1000, 1000, 500]);
		expect(files.every((f) => f.path === "a.ts" && f.test === true)).toBe(true);
	});

	it("a carry over the event's limit stores what fits and leaves the rest unplaced", () => {
		const big = [
			{
				chapter: C,
				files: [
					{ path: "a.ts", new: runs(12_000) },
					{ path: "b.ts", new: runs(9_000) },
				],
			},
			{ chapter: D, files: [{ path: "c.ts", new: runs(10) }] },
		];
		const out = fitCarry(big);
		// a.ts fits; b.ts would pass 20,000 ranges: it stays out, c.ts still fits.
		expect(
			out.map((c) => [c.chapter, [...new Set(c.files.map((f) => f.path))]]),
		).toEqual([
			[C, ["a.ts"]],
			[D, ["c.ts"]],
		]);
		const ranges = out
			.flatMap((c) => c.files)
			.reduce((m, f) => m + (f.new?.length ?? 0), 0);
		expect(ranges).toBeLessThanOrEqual(CHAPTER_LIMITS.ranges);
		// By bytes too.
		const small = fitCarry(big, { ranges: 1e9, bytes: 1_000 });
		expect(small.map((c) => c.chapter)).toEqual([D]);
		expect(
			fitCarry(big, { ranges: 12_000, bytes: 1e9 }).map((c) => c.chapter),
		).toEqual([C]);
	});

	it("a file that doesn't fit is skipped, and the files after it that fit are taken", () => {
		const out = fitCarry([
			{
				chapter: C,
				files: [
					{ path: "huge.ts", new: runs(20_001) },
					{ path: "small.ts", new: runs(3) },
				],
			},
			{ chapter: D, files: [{ path: "c.ts", new: runs(2) }] },
		]);
		expect(out).toEqual([
			{ chapter: C, files: [{ path: "small.ts", new: runs(3) }] },
			{ chapter: D, files: [{ path: "c.ts", new: runs(2) }] },
		]);
	});
});

describe("carryHolds' cost", () => {
	/** A file of `n` one-line runs, every one held by C, carried unchanged. */
	const work = (n: number) => {
		const lines = Array.from({ length: n }, (_, i) => 1 + 2 * i);
		const from = rows({ "a.ts": fresh(...lines) });
		const h = holds([
			[C, [{ path: "a.ts", new: from.get("a.ts")?.new ?? [] }]],
		]);
		return () => {
			carry(h, from, from);
		};
	};

	it("grows linearly with a chapter's files: 20,000 against four of 5,000", () => {
		// Each held file was looked up in the chapter's list of paths so far:
		// quadratic (0.70 s for 20,000 files in one chapter).
		const files = (n: number) => {
			const paths = Array.from({ length: n }, (_, i) => `f${i}.ts`);
			const from = rows(Object.fromEntries(paths.map((p) => [p, fresh(1)])));
			const h = holds([[C, paths.map((path) => ({ path, new: [[1, 2]] }))]]);
			return () => {
				carry(h, from, from);
			};
		};
		const { ratio } = bestCpuRatio(files(20_000), repeat(4, files(5_000)));
		expect(ratio).toBeLessThan(2);
	});

	it("grows linearly with a file's runs: 20,000 against four of 5,000", () => {
		// Each kept row is looked up in the target's runs: a scan per row was
		// quadratic (0.39 s for one file of 20,000 runs).
		const { ratio } = bestCpuRatio(work(20_000), repeat(4, work(5_000)));
		expect(ratio).toBeLessThan(2);
	});
});
