import { describe, expect, it } from "vitest";
import { bestCpuRatio, repeat } from "../../../test/cpu";
import type { DiffRows, FileRows } from "../../shared/chapterRows";
import { type LineRanges, MAX_RANGES } from "../../shared/lineRanges";
import {
	type FileEntry,
	fileLines,
	packHold,
	resolveEntries,
	TWICE_LISTED,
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
			contested: { lines: 0, files: 0 },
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
			contested: { lines: 0, files: 0 },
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

	it("a file named by rest keeps its place among the chapter's files", () => {
		const paths = (r: ReturnType<typeof one>) =>
			r.holds.map((h) => [h.chapter, h.files.map((f) => f.path)]);
		// Rest in the middle.
		expect(
			paths(
				one([
					{ path: "a.ts", whole: true },
					{ path: "b.bin", rest: true },
					{ path: "c.ts", whole: true },
				]),
			),
		).toEqual([[A, ["a.ts", "b.bin", "c.ts"]]]);
		// Rest first, its test after.
		expect(
			paths(
				one([
					{ path: "c.ts", rest: true },
					{ path: "a.ts", whole: true, test: true },
				]),
			),
		).toEqual([[A, ["c.ts", "a.ts"]]]);
		// Rest first, then ranges of the same path: the rest's place.
		const r = one([
			{ path: "a.ts", rest: true },
			{ path: "c.ts", whole: true },
			{ path: "a.ts", new: [[10, 12]] },
		]);
		expect(paths(r)).toEqual([[A, ["a.ts", "c.ts"]]]);
		expect(r.holds[0]?.files[0]).toEqual({
			path: "a.ts",
			old: [[12, 14]],
			new: [
				[10, 20],
				[30, 35],
			],
		});
	});

	it("a rest that takes nothing leaves no place", () => {
		const r = resolveEntries(
			[
				{
					chapter: A,
					files: [
						{ path: "c.ts", rest: true },
						{ path: "a.ts", whole: true },
					],
				},
				{ chapter: B, files: [{ path: "c.ts", rest: true }] },
			],
			rows,
			new Map([["c.ts", { old: [], new: [[1, 4]] as LineRanges }]]),
		);
		expect(r.holds.map((h) => [h.chapter, h.files.map((f) => f.path)])).toEqual(
			[[A, ["a.ts"]]],
		);
		expect(r.unmatched.map((u) => [u.chapter, u.why])).toEqual([
			[A, "no-changed-line"],
			[B, "no-changed-line"],
		]);
		expect(r.twice).toEqual([]);
		expect(r.contested).toEqual({ lines: 0, files: 0 });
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

	describe("fileChange on a ranged entry", () => {
		const renamed: DiffRows = new Map([
			[
				"r.ts",
				file(
					[
						[0, 1],
						[5, 7],
					],
					[[5, 8]],
				),
			],
			...rows,
		]);
		const call = (files: FileEntry[]) =>
			resolveEntries([{ chapter: A, files }], renamed);

		it("alone, it takes the file-level row only", () => {
			expect(call([{ path: "r.ts", fileChange: true }])).toEqual({
				holds: [{ chapter: A, files: [{ path: "r.ts", old: [[0, 1]] }] }],
				twice: [],
				contested: { lines: 0, files: 0 },
				unmatched: [],
			});
			expect(call([{ path: "b.bin", fileChange: true }]).holds).toEqual([
				{ chapter: A, files: [{ path: "b.bin", old: [[0, 1]] }] },
			]);
		});

		it("beside ranges, it adds the file-level row to them", () => {
			expect(
				call([{ path: "r.ts", old: [[6, 6]], new: [[5, 5]], fileChange: true }])
					.holds,
			).toEqual([
				{
					chapter: A,
					files: [
						{
							path: "r.ts",
							old: [
								[0, 1],
								[6, 7],
							],
							new: [[5, 6]],
						},
					],
				},
			]);
		});

		it("on a file with no file-level row, alone it is unmatched; beside a range that matches, it adds nothing", () => {
			const entry = { path: "a.ts", fileChange: true };
			expect(call([entry]).unmatched).toEqual([
				{ chapter: A, entry, why: "no-changed-line" },
			]);
			expect(
				call([{ path: "a.ts", new: [[10, 10]], fileChange: true }]).holds,
			).toEqual([{ chapter: A, files: [{ path: "a.ts", new: [[10, 11]] }] }]);
		});

		it("with whole or rest, false alone, or not a boolean, it is a bad entry", () => {
			const bad = [
				{ path: "r.ts", whole: true, fileChange: true },
				{ path: "r.ts", rest: true, fileChange: true },
				{ path: "r.ts", fileChange: false },
				{ path: "r.ts", fileChange: "yes" } as unknown as FileEntry,
			];
			const r = call(bad);
			expect(r.holds).toEqual([]);
			expect(r.unmatched.map((u) => u.why)).toEqual(bad.map(() => "bad-entry"));
		});

		it("two chapters naming it: listed as fileChange twice, held by neither", () => {
			const r = resolveEntries(
				[
					{ chapter: A, files: [{ path: "r.ts", fileChange: true }] },
					{ chapter: B, files: [{ path: "r.ts", whole: true }] },
				],
				renamed,
			);
			expect(r.twice).toEqual([
				{ path: "r.ts", fileChange: true, chapters: [A, B] },
			]);
			expect(r.holds).toEqual([
				{
					chapter: B,
					files: [{ path: "r.ts", old: [[5, 7]], new: [[5, 8]] }],
				},
			]);
		});

		it("a rest in another chapter leaves the file-level row it took", () => {
			expect(
				resolveEntries(
					[
						{ chapter: A, files: [{ path: "r.ts", fileChange: true }] },
						{ chapter: B, files: [{ path: "r.ts", rest: true }] },
					],
					renamed,
				).holds,
			).toEqual([
				{ chapter: A, files: [{ path: "r.ts", old: [[0, 1]] }] },
				{
					chapter: B,
					files: [{ path: "r.ts", old: [[5, 7]], new: [[5, 8]] }],
				},
			]);
		});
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

describe("rows two chapters take", () => {
	const C = "01jf0000000000000000000003";
	const D = "01jf0000000000000000000004";

	it("are counted exactly: three chapters on the same rows, a partial overlap, the file-level row, two rests", () => {
		const r = resolveEntries(
			[
				{
					chapter: A,
					files: [
						{ path: "a.ts", new: [[10, 14]] },
						{ path: "b.bin", whole: true },
						{ path: "c.ts", rest: true },
					],
				},
				{
					chapter: B,
					files: [
						{ path: "a.ts", new: [[10, 14]] },
						{ path: "c.ts", rest: true },
					],
				},
				{
					chapter: C,
					files: [
						{ path: "a.ts", new: [[12, 19]] },
						{ path: "b.bin", whole: true },
					],
				},
			],
			rows,
		);
		// a.ts new 10-14 (5 lines, three chapters on 12-14); b.bin's
		// file-level row (no line, its file counts); c.ts 1-3 (two rests).
		expect(r.contested).toEqual({ lines: 5 + 3, files: 3 });
		expect(r.twice).toEqual([
			{ path: "a.ts", new: [[10, 14]], chapters: [A, B] },
			{ path: "a.ts", new: [[12, 14]], chapters: [A, C] },
			{ path: "a.ts", new: [[12, 14]], chapters: [B, C] },
			{ path: "b.bin", fileChange: true, chapters: [A, C] },
			{ path: "c.ts", new: [[1, 3]], chapters: [A, B] },
		]);
		// C keeps 15-19 only; nobody holds a contested row.
		expect(r.holds).toEqual([
			{ chapter: C, files: [{ path: "a.ts", new: [[15, 20]] }] },
		]);
	});

	it("list the first TWICE_LISTED pairs and count them all", () => {
		const files = 101;
		const many: DiffRows = new Map(
			Array.from({ length: files }, (_, i) => [
				`f${String(i).padStart(3, "0")}.ts`,
				file([], [[1, 3]]),
			]),
		);
		const all = [...many.keys()].map((path) => ({ path, whole: true }));
		const r = resolveEntries(
			[
				{ chapter: A, files: all },
				{ chapter: B, files: all },
			],
			many,
		);
		expect(r.twice).toHaveLength(TWICE_LISTED);
		expect(TWICE_LISTED).toBe(100);
		expect(r.twice.at(-1)?.path).toBe("f099.ts");
		expect(r.contested).toEqual({ lines: 2 * files, files });
		expect(r.holds).toEqual([]);
		// Three chapters: three pairs a file, so the list ends inside a file.
		const three = resolveEntries(
			[
				{ chapter: A, files: all },
				{ chapter: B, files: all },
				{ chapter: C, files: all },
			],
			many,
		);
		expect(three.twice).toHaveLength(TWICE_LISTED);
		expect(three.twice.at(-1)).toMatchObject({
			path: "f033.ts",
			chapters: [A, B],
		});
		expect(three.contested).toEqual({ lines: 2 * files, files });
	});

	it("with room for one more, a file whose two sides each have a pair lists one", () => {
		const f = new Map(
			Array.from({ length: TWICE_LISTED - 1 }, (_, i) => [
				`f${String(i).padStart(3, "0")}.ts`,
				file([], [[1, 3]]),
			]),
		);
		f.set("g.ts", file([[1, 2]], [[1, 2]]));
		const all = [...f.keys()]
			.filter((p) => p !== "g.ts")
			.map((path) => ({ path, whole: true }));
		const r = resolveEntries(
			[
				{
					chapter: A,
					files: [...all, { path: "g.ts", old: [[1, 1]], new: [[1, 1]] }],
				},
				{ chapter: B, files: [...all, { path: "g.ts", old: [[1, 1]] }] },
				{ chapter: C, files: [{ path: "g.ts", new: [[1, 1]] }] },
			],
			f,
		);
		expect(r.twice).toHaveLength(TWICE_LISTED);
		expect(r.twice.at(-1)).toEqual({
			path: "g.ts",
			old: [[1, 1]],
			chapters: [A, B],
		});
		expect(r.contested).toEqual({ lines: 2 * 99 + 2, files: 100 });
	});

	it("a pair shares no row with a third chapter on the same file: not listed", () => {
		const r = resolveEntries(
			[
				{ chapter: A, files: [{ path: "a.ts", new: [[10, 10]] }] },
				{ chapter: B, files: [{ path: "a.ts", new: [[11, 11]] }] },
				{ chapter: C, files: [{ path: "a.ts", new: [[11, 11]] }] },
				{ chapter: D, files: [{ path: "a.ts", new: [[10, 10]] }] },
			],
			rows,
		);
		expect(r.twice).toEqual([
			{ path: "a.ts", new: [[10, 10]], chapters: [A, D] },
			{ path: "a.ts", new: [[11, 11]], chapters: [B, C] },
		]);
		expect(r.contested).toEqual({ lines: 2, files: 1 });
	});

	describe("cost", () => {
		const ids = (k: number) =>
			Array.from({ length: k }, (_, i) => `01jf${String(i).padStart(22, "0")}`);
		const diff = (lines: number): DiffRows =>
			new Map(
				Array.from({ length: 200 }, (_, i) => [
					`f${i}.ts`,
					file([], [[1, lines + 1]]),
				]),
			);

		it("grows with the entries, not with pairs of chapters: every chapter takes the same files whole", () => {
			const rowsOf = diff(3);
			const paths = [...rowsOf.keys()];
			const run = (k: number) => {
				const asks = ids(k).map((chapter) => ({
					chapter,
					files: paths.map((path) => ({ path, whole: true })),
				}));
				return () => {
					resolveEntries(asks, rowsOf);
				};
			};
			const { ratio } = bestCpuRatio(run(100), repeat(4, run(25)));
			expect(ratio).toBeLessThan(2);
		});

		it("lists without scanning every pair of a contested file: each chapter its own line, two sharing one", () => {
			const run = (k: number) => {
				const rowsOf = diff(k);
				const paths = [...rowsOf.keys()];
				// Chapter i takes line i + 1 of each file; the last takes line 1 too.
				const asks = ids(k).map((chapter, i) => ({
					chapter,
					files: paths.map((path) => ({
						path,
						new: [[i + 1, i + 1]] as [number, number][],
					})),
				}));
				const last = asks[k - 1];
				if (last) {
					last.files = paths.map((path) => ({
						path,
						new: [
							[1, 1],
							[k, k],
						] as [number, number][],
					}));
				}
				return () => {
					const r = resolveEntries(asks, rowsOf);
					if (r.contested.files !== 200) throw new Error("not contested");
				};
			};
			const { ratio } = bestCpuRatio(run(100), repeat(4, run(25)));
			expect(ratio).toBeLessThan(2);
		});

		// Entries and the runs of the file they name, growing together: the
		// cost grows with each, never with their product.
		/** A file of `n` one-line runs on the new side: lines 1, 3, 5, … */
		const runsFile = (n: number): DiffRows =>
			new Map([
				[
					"r.ts",
					file(
						[],
						Array.from({ length: n }, (_, i): [number, number] => [
							1 + 2 * i,
							2 + 2 * i,
						]),
					),
				],
			]);
		/** An entry per run of r.ts. */
		const perRun = (n: number): FileEntry[] =>
			Array.from({ length: n }, (_, i) => ({
				path: "r.ts",
				new: [[1 + 2 * i, 1 + 2 * i]] as [number, number][],
			}));
		const scales = (body: (n: number) => () => void, n: number) => {
			const { ratio } = bestCpuRatio(body(4 * n), repeat(4, body(n)));
			expect(ratio).toBeLessThan(2);
		};

		it("one chapter names a file whole once per run of it", () => {
			scales((n) => {
				const rowsOf = runsFile(n);
				const files = Array.from({ length: n }, () => ({
					path: "r.ts",
					whole: true,
				}));
				return () => {
					resolveEntries([{ chapter: A, files }], rowsOf);
				};
			}, 250);
		});

		it("one chapter names each run of a file in an entry of its own", () => {
			scales((n) => {
				const rowsOf = runsFile(n);
				const files = perRun(n);
				return () => {
					resolveEntries([{ chapter: A, files }], rowsOf);
				};
			}, 1_000);
		});

		it("four chapters each name each run of one file in an entry of its own", () => {
			scales((n) => {
				const rowsOf = runsFile(n);
				const asks = ids(4).map((chapter) => ({ chapter, files: perRun(n) }));
				return () => {
					resolveEntries(asks, rowsOf);
				};
			}, 500);
		});
	});
});
