import { describe, expect, it } from "vitest";
import type { DiffRows, FileRows } from "../../shared/chapterRows";
import { type LineRanges, MAX_RANGES } from "../../shared/lineRanges";
import {
	type FileEntry,
	fileLines,
	packHold,
	resolveEntries,
	type Twice,
	type Unmatched,
} from "./entries";

const A = "01jf0000000000000000000001";
const B = "01jf0000000000000000000002";

function file(old: LineRanges, fresh: LineRanges): FileRows {
	const order: FileRows["order"][number][] = [];
	for (const [s, e] of old)
		for (let l = s; l < e; l++) order.push({ side: "old", line: l });
	for (const [s, e] of fresh)
		for (let l = s; l < e; l++) order.push({ side: "new", line: l });
	return { order, old, new: fresh };
}
const rows: DiffRows = new Map([
	[
		"a.ts",
		file(
			[[12, 14]],
			[
				[10, 20],
				[30, 35],
			],
		),
	],
	["b.bin", file([[0, 1]], [])],
	["c.ts", file([], [[1, 4]])],
]);
const one = (files: FileEntry[], chapter: string | null = A) =>
	resolveEntries([{ chapter, files }], rows);

describe("resolveEntries", () => {
	it("whole takes every row, the file-level one too", () => {
		expect(
			one([
				{ path: "a.ts", whole: true },
				{ path: "b.bin", whole: true },
			]),
		).toEqual({
			holds: [
				{
					chapter: A,
					files: [
						{
							path: "a.ts",
							old: [[12, 14]],
							new: [
								[10, 20],
								[30, 35],
							],
						},
						{ path: "b.bin", old: [[0, 1]] },
					],
				},
			],
			twice: [],
			unmatched: [],
		});
	});

	it("a range takes the changed lines inside it", () => {
		expect(one([{ path: "a.ts", new: [[1, 100]] }]).holds).toEqual([
			{
				chapter: A,
				files: [
					{
						path: "a.ts",
						new: [
							[10, 20],
							[30, 35],
						],
					},
				],
			},
		]);
	});

	it("both ends are included", () => {
		expect(one([{ path: "a.ts", new: [[10, 10]] }]).holds).toEqual([
			{ chapter: A, files: [{ path: "a.ts", new: [[10, 11]] }] },
		]);
		expect(
			one([{ path: "a.ts", old: [[13, 20]], new: [[19, 30]] }]).holds,
		).toEqual([
			{
				chapter: A,
				files: [
					{
						path: "a.ts",
						old: [[13, 14]],
						new: [
							[19, 20],
							[30, 31],
						],
					},
				],
			},
		]);
	});

	it("a range with no changed line is unmatched", () => {
		const entry = { path: "a.ts", new: [[21, 29]] as [number, number][] };
		expect(one([entry])).toEqual({
			holds: [],
			twice: [],
			unmatched: [
				{ chapter: A, entry, why: "no-changed-line" } satisfies Unmatched,
			],
		});
	});

	it("a path the diff lacks is unmatched", () => {
		const entry = { path: "gone.ts", whole: true };
		expect(one([entry]).unmatched).toEqual([
			{ chapter: A, entry, why: "not-in-diff" },
		]);
		// Matched as text: no normalization, no case folding.
		expect(one([{ path: "./a.ts", whole: true }]).unmatched[0]?.why).toBe(
			"not-in-diff",
		);
		expect(one([{ path: "A.ts", whole: true }]).unmatched[0]?.why).toBe(
			"not-in-diff",
		);
	});

	it("an entry with whole and a range, with neither, or with a range of [5, 3] or [0, 2] is a bad entry", () => {
		const bad: FileEntry[] = [
			{ path: "a.ts", whole: true, new: [[10, 12]] },
			{ path: "a.ts", whole: true, rest: true },
			{ path: "a.ts" },
			{ path: "a.ts", new: [[5, 3]] },
			{ path: "a.ts", old: [[0, 2]] },
			{ path: "a.ts", new: [] },
			{ path: "a.ts", new: [[1.5, 3]] },
			{ path: "a.ts", new: [[1, Number.MAX_SAFE_INTEGER]] },
			{ path: "a.ts", new: [[1]] as unknown as [number, number][] },
			{ path: "a.ts", whole: "yes" } as unknown as FileEntry,
			{ path: "", whole: true },
			{ whole: true } as unknown as FileEntry,
			null as unknown as FileEntry,
		];
		const r = one(bad);
		expect(r.holds).toEqual([]);
		expect(r.unmatched.map((u) => u.why)).toEqual(bad.map(() => "bad-entry"));
	});

	it("rest takes what no other entry takes", () => {
		const r = resolveEntries(
			[
				{ chapter: A, files: [{ path: "a.ts", rest: true }] },
				{ chapter: B, files: [{ path: "a.ts", new: [[10, 18]] }] },
			],
			rows,
		);
		expect(r.holds).toEqual([
			{
				chapter: A,
				files: [
					{
						path: "a.ts",
						old: [[12, 14]],
						new: [
							[19, 20],
							[30, 35],
						],
					},
				],
			},
			{ chapter: B, files: [{ path: "a.ts", new: [[10, 19]] }] },
		]);
		expect(r.twice).toEqual([]);
	});

	it("with held rows, rest leaves them", () => {
		const held = new Map([
			[
				"a.ts",
				{
					old: [] as LineRanges,
					new: [
						[10, 20],
						[30, 34],
					] as LineRanges,
				},
			],
		]);
		const r = resolveEntries(
			[{ chapter: A, files: [{ path: "a.ts", rest: true }] }],
			rows,
			held,
		);
		expect(r.holds).toEqual([
			{
				chapter: A,
				files: [{ path: "a.ts", old: [[12, 14]], new: [[34, 35]] }],
			},
		]);
		const none = resolveEntries(
			[{ chapter: A, files: [{ path: "c.ts", rest: true }] }],
			rows,
			new Map([["c.ts", { old: [], new: [[1, 4]] as LineRanges }]]),
		);
		expect(none.unmatched[0]?.why).toBe("no-changed-line");
	});

	it("a range never takes the file-level row; whole and rest do", () => {
		expect(one([{ path: "b.bin", old: [[1, 100]] }]).unmatched[0]?.why).toBe(
			"no-changed-line",
		);
		expect(one([{ path: "b.bin", rest: true }]).holds).toEqual([
			{ chapter: A, files: [{ path: "b.bin", old: [[0, 1]] }] },
		]);
	});

	it("rows in two chapters are reported with both and held by neither", () => {
		const r = resolveEntries(
			[
				{ chapter: A, files: [{ path: "a.ts", new: [[10, 15]] }] },
				{
					chapter: B,
					files: [
						{ path: "a.ts", new: [[14, 16]] },
						{ path: "b.bin", whole: true },
					],
				},
				{ chapter: null, files: [{ path: "b.bin", whole: true }] },
			],
			rows,
		);
		const twice: Twice[] = [
			{ path: "a.ts", new: [[14, 15]], chapters: [A, B] },
			{ path: "b.bin", fileChange: true, chapters: [B, null] },
		];
		expect(r.twice).toEqual(twice);
		expect(r.holds).toEqual([
			{ chapter: A, files: [{ path: "a.ts", new: [[10, 14]] }] },
			{ chapter: B, files: [{ path: "a.ts", new: [[16, 17]] }] },
		]);
	});

	it("the same rows twice in one chapter are one", () => {
		const r = resolveEntries(
			[
				{ chapter: A, files: [{ path: "a.ts", new: [[10, 15]] }] },
				{ chapter: A, files: [{ path: "a.ts", new: [[12, 16]] }] },
			],
			rows,
		);
		expect(r.twice).toEqual([]);
		expect(r.holds).toEqual([
			{ chapter: A, files: [{ path: "a.ts", new: [[10, 17]] }] },
		]);
	});

	it("two rests of one file collide", () => {
		const r = resolveEntries(
			[
				{ chapter: A, files: [{ path: "c.ts", rest: true }] },
				{ chapter: B, files: [{ path: "c.ts", rest: true }] },
			],
			rows,
		);
		expect(r.twice).toEqual([
			{ path: "c.ts", new: [[1, 3]], chapters: [A, B] },
		]);
		expect(r.holds).toEqual([]);
	});

	it("test is kept on the hold", () => {
		expect(one([{ path: "c.ts", whole: true, test: true }]).holds).toEqual([
			{ chapter: A, files: [{ path: "c.ts", new: [[1, 4]], test: true }] },
		]);
	});

	it("two entries of one file: test if either says so", () => {
		expect(
			one([
				{ path: "c.ts", new: [[1, 1]], test: true },
				{ path: "c.ts", new: [[2, 2]] },
			]).holds,
		).toEqual([
			{ chapter: A, files: [{ path: "c.ts", new: [[1, 3]], test: true }] },
		]);
	});

	it("a test that is not a boolean is a bad entry", () => {
		const r = one([
			{ path: "c.ts", whole: true, test: "yes" } as unknown as FileEntry,
		]);
		expect(r.holds).toEqual([]);
		expect(r.unmatched.map((u) => u.why)).toEqual(["bad-entry"]);
	});

	it("rest on the old side leaves the call's other entries and the held rows", () => {
		const r = resolveEntries(
			[
				{ chapter: A, files: [{ path: "a.ts", rest: true }] },
				{ chapter: B, files: [{ path: "a.ts", old: [[12, 12]] }] },
			],
			rows,
			new Map([
				[
					"a.ts",
					{
						old: [] as LineRanges,
						new: [
							[10, 20],
							[30, 35],
						] as LineRanges,
					},
				],
			]),
		);
		expect(r.holds).toEqual([
			{ chapter: A, files: [{ path: "a.ts", old: [[13, 14]] }] },
			{ chapter: B, files: [{ path: "a.ts", old: [[12, 13]] }] },
		]);
		const held = resolveEntries(
			[{ chapter: A, files: [{ path: "a.ts", rest: true }] }],
			rows,
			new Map([
				["a.ts", { old: [[12, 13]] as LineRanges, new: [] as LineRanges }],
			]),
		);
		expect(held.holds).toEqual([
			{
				chapter: A,
				files: [
					{
						path: "a.ts",
						old: [[13, 14]],
						new: [
							[10, 20],
							[30, 35],
						],
					},
				],
			},
		]);
	});

	it("1,000 runs are one hold, 2,000 two, 2,001 three", () => {
		const runs = (n: number): LineRanges =>
			Array.from({ length: n }, (_, i) => [2 * i + 1, 2 * i + 2]);
		for (const [n, holds] of [
			[1000, 1],
			[2000, 2],
			[2001, 3],
		] as const) {
			expect(packHold("p", { old: [], new: runs(n) }, false)).toHaveLength(
				holds,
			);
			expect(packHold("p", { old: runs(n), new: [] }, false)).toHaveLength(
				holds,
			);
		}
	});

	it("a side of 1,001 runs is packed into two holds of the path", () => {
		const runs: LineRanges = Array.from({ length: 1001 }, (_, i) => [
			2 * i + 1,
			2 * i + 2,
		]);
		const packed = packHold("big.ts", { old: [[0, 1]], new: runs }, true);
		expect(packed).toEqual([
			{
				path: "big.ts",
				old: [[0, 1]],
				new: runs.slice(0, MAX_RANGES),
				test: true,
			},
			{ path: "big.ts", new: runs.slice(MAX_RANGES), test: true },
		]);
		expect(packHold("none.ts", { old: [], new: [] }, false)).toEqual([]);
		const big: DiffRows = new Map([["big.ts", file([], runs)]]);
		const r = resolveEntries(
			[{ chapter: A, files: [{ path: "big.ts", whole: true }] }],
			big,
		);
		const files = r.holds[0]?.files ?? [];
		expect(files.map((f) => f.new?.length)).toEqual([1000, 1]);
		expect(files.flatMap((f) => f.new ?? [])).toEqual(runs);
	});
});

describe("fileLines", () => {
	it("fileLines: inclusive ranges, fileChange for line 0, whole when nothing is left out, lines without the file-level row", () => {
		const all = file(
			[
				[0, 1],
				[12, 14],
			],
			[[10, 20]],
		);
		expect(
			fileLines("a.ts", { old: [[0, 1]], new: [[10, 12]] }, all, true),
		).toEqual({
			path: "a.ts",
			new: [[10, 11]],
			fileChange: true,
			test: true,
			lines: 2,
		});
		expect(fileLines("a.ts", { old: [[12, 13]], new: [] }, all)).toEqual({
			path: "a.ts",
			old: [[12, 12]],
			lines: 1,
		});
		expect(
			fileLines(
				"a.ts",
				{
					old: [
						[0, 1],
						[12, 14],
					],
					new: [[10, 20]],
				},
				all,
			),
		).toEqual({ path: "a.ts", whole: true, lines: 12 });
		const bin = file([[0, 1]], []);
		expect(fileLines("b.bin", { old: [[0, 1]], new: [] }, bin)).toEqual({
			path: "b.bin",
			whole: true,
			lines: 0,
		});
		// The new side whole but not the old: not whole.
		expect(
			fileLines("a.ts", { old: [[12, 14]], new: [[10, 20]] }, all),
		).toEqual({ path: "a.ts", old: [[12, 13]], new: [[10, 19]], lines: 12 });
	});
});
