import { describe, expect, it } from "vitest";
import type { FileEntry } from "../../shared/chapters";
import { splitModel, UNPLACED } from "./model";
import { chapter, file, fileLevel, ID, lines, split } from "./modelFixture";
import { controlMove, moveOf, partsOnPage } from "./moveRows";

const A = ID("a");
const A1 = ID("a1");
const A2 = ID("a2");
const B = ID("b");

// a.ts: row 3 changed (one removed, one added) and row 15 (one added).
const a = () =>
	file(0, "src/a.ts", [lines("c1", 3, 1, 3, 1), lines("c2", 15, 0, 15, 1)]);
// b.ts: a rename (the file-level row, old 0) and row 5 changed.
const b = () => file(1, "src/b.ts", [fileLevel("f1"), lines("c3", 5, 1, 5, 1)]);

/** Every row an entry names, as `side:line` (whole: all of `of`'s). */
function rowsOf(e: FileEntry): string[] {
	const out: string[] = [];
	for (const side of ["old", "new"] as const) {
		for (const [s, t] of e[side] ?? []) {
			for (let l = s; l <= t; l++) out.push(`${side}:${l}`);
		}
	}
	return out;
}

describe("moveOf", () => {
	it("a whole file in one chapter: whole, and Undo puts it back whole", () => {
		const m = splitModel(
			split([
				chapter(A, [
					{
						path: "src/a.ts",
						old: [[3, 4]],
						new: [
							[3, 4],
							[15, 16],
						],
					},
				]),
			]),
			[a()],
		);
		expect(moveOf(m, a(), A)).toEqual({
			files: [{ path: "src/a.ts", whole: true }],
			undo: [{ chapter: A, files: [{ path: "src/a.ts", whole: true }] }],
			from: [A],
		});
	});

	it("a file cut across two chapters: each page moves its own rows (a one-line range both ends included); All moves the file, Undo has two moves", () => {
		const m = splitModel(
			split([
				chapter(A, [{ path: "src/a.ts", old: [[3, 4]], new: [[3, 4]] }]),
				chapter(B, [{ path: "src/a.ts", new: [[15, 16]] }]),
			]),
			[a()],
		);
		const one = { path: "src/a.ts", old: [[3, 3]], new: [[3, 3]] };
		const two = { path: "src/a.ts", new: [[15, 15]] };
		expect(moveOf(m, a(), A)).toEqual({
			files: [one],
			undo: [{ chapter: A, files: [one] }],
			from: [A],
		});
		expect(moveOf(m, a(), B)).toEqual({
			files: [two],
			undo: [{ chapter: B, files: [two] }],
			from: [B],
		});
		expect(moveOf(m, a(), null)).toEqual({
			files: [{ path: "src/a.ts", whole: true }],
			undo: [
				{ chapter: A, files: [one] },
				{ chapter: B, files: [two] },
			],
			from: [A, B],
		});
	});

	it("unplaced rows, from Unplaced: rest (its unplaced rows), Undo back to no chapter", () => {
		const m = splitModel(
			split([chapter(A, [{ path: "src/a.ts", old: [[3, 4]], new: [[3, 4]] }])]),
			[a()],
		);
		expect(moveOf(m, a(), UNPLACED)).toEqual({
			files: [{ path: "src/a.ts", rest: true }],
			undo: [{ chapter: null, files: [{ path: "src/a.ts", new: [[15, 15]] }] }],
			from: [UNPLACED],
		});
	});

	it("a file-level change (old row 0) is carried: by whole, and by rest from Unplaced", () => {
		const whole = splitModel(
			split([
				chapter(A, [
					{
						path: "src/b.ts",
						old: [
							[0, 1],
							[5, 6],
						],
						new: [[5, 6]],
					},
				]),
			]),
			[b()],
		);
		expect(moveOf(whole, b(), A)?.files).toEqual([
			{ path: "src/b.ts", whole: true },
		]);
		// Row 5 in A, the rename unplaced: Unplaced's rest takes the rename.
		const cut = splitModel(
			split([chapter(A, [{ path: "src/b.ts", old: [[5, 6]], new: [[5, 6]] }])]),
			[b()],
		);
		expect(cut.chapterOf(1, "old", 0)).toBe(UNPLACED);
		expect(moveOf(cut, b(), UNPLACED)?.files).toEqual([
			{ path: "src/b.ts", rest: true },
		]);
		// A's page names its rows; the rename isn't among them.
		expect(moveOf(cut, b(), A)?.files).toEqual([
			{ path: "src/b.ts", old: [[5, 5]], new: [[5, 5]] },
		]);
	});

	it("a page that holds only a cut file's file-level row moves that row alone, by fileChange; Undo puts it back", () => {
		const m = splitModel(
			split([chapter(A, [{ path: "src/b.ts", old: [[0, 1]] }])]),
			[b()],
		);
		const row = { path: "src/b.ts", fileChange: true };
		expect(moveOf(m, b(), A)).toEqual({
			files: [row],
			undo: [{ chapter: A, files: [row] }],
			from: [A],
		});
	});

	it("a cut file's rename beside its lines: the page names both; All's Undo puts row 0 back with fileChange, from a chapter and from Unplaced", () => {
		// The rename and row 5's removal in A, row 5's addition in B.
		const m = splitModel(
			split([
				chapter(A, [
					{
						path: "src/b.ts",
						old: [
							[0, 1],
							[5, 6],
						],
					},
				]),
				chapter(B, [{ path: "src/b.ts", new: [[5, 6]] }]),
			]),
			[b()],
		);
		const inA = { path: "src/b.ts", old: [[5, 5]], fileChange: true };
		expect(moveOf(m, b(), A)?.files).toEqual([inA]);
		expect(moveOf(m, b(), null)).toEqual({
			files: [{ path: "src/b.ts", whole: true }],
			undo: [
				{ chapter: A, files: [inA] },
				{ chapter: B, files: [{ path: "src/b.ts", new: [[5, 5]] }] },
			],
			from: [A, B],
		});
		// The rename unplaced: Undo of a whole move from All puts it back in no chapter.
		const cut = splitModel(
			split([chapter(A, [{ path: "src/b.ts", old: [[5, 6]], new: [[5, 6]] }])]),
			[b()],
		);
		expect(moveOf(cut, b(), null)?.undo).toEqual([
			{
				chapter: A,
				files: [{ path: "src/b.ts", old: [[5, 5]], new: [[5, 5]] }],
			},
			{ chapter: null, files: [{ path: "src/b.ts", fileChange: true }] },
		]);
		// From Unplaced: rest forward, fileChange back.
		expect(moveOf(cut, b(), UNPLACED)).toEqual({
			files: [{ path: "src/b.ts", rest: true }],
			undo: [
				{ chapter: null, files: [{ path: "src/b.ts", fileChange: true }] },
			],
			from: [UNPLACED],
		});
	});

	it("a chapter's page takes its subchapters' rows; Undo names each subchapter", () => {
		const m = splitModel(
			split([
				chapter(A, [], {
					chapters: [
						chapter(A1, [{ path: "src/a.ts", old: [[3, 4]], new: [[3, 4]] }]),
						chapter(A2, [{ path: "src/a.ts", new: [[15, 16]] }]),
					],
				}),
			]),
			[a()],
		);
		expect(moveOf(m, a(), A)).toEqual({
			files: [{ path: "src/a.ts", whole: true }],
			undo: [
				{
					chapter: A1,
					files: [{ path: "src/a.ts", old: [[3, 3]], new: [[3, 3]] }],
				},
				{ chapter: A2, files: [{ path: "src/a.ts", new: [[15, 15]] }] },
			],
			from: [A1, A2],
		});
	});

	it("keeps the test mark of the rows it moves", () => {
		const m = splitModel(
			split([chapter(A, [{ path: "src/a.ts", new: [[15, 16]], test: true }])]),
			[a()],
		);
		expect(moveOf(m, a(), A)?.files).toEqual([
			{ path: "src/a.ts", new: [[15, 15]], test: true },
		]);
	});

	it("the entry never names a row outside the page; a page without the file has no move", () => {
		const big = file(0, "src/a.ts", [
			lines("c1", 1, 4, 1, 6),
			lines("c2", 20, 3, 22, 0),
			lines("c3", 40, 2, 39, 5),
		]);
		const m = splitModel(
			split([
				chapter(A, [
					{
						path: "src/a.ts",
						old: [
							[2, 4],
							[41, 42],
						],
						new: [
							[3, 5],
							[39, 41],
						],
					},
				]),
				chapter(B, [{ path: "src/a.ts", old: [[20, 23]], new: [[1, 2]] }]),
			]),
			[big],
		);
		for (const page of [A, B, UNPLACED]) {
			const move = moveOf(m, big, page);
			if (!move) throw new Error("no move");
			const [entry] = move.files as [FileEntry];
			if (entry.rest) continue;
			for (const row of rowsOf(entry)) {
				const [side, line] = row.split(":") as ["old" | "new", string];
				const ch = m.chapterOf(0, side, Number(line));
				expect(ch === UNPLACED ? UNPLACED : m.pageOf(ch ?? "")).toBe(page);
			}
		}
		const other = splitModel(split([chapter(B, [])]), [big]);
		expect(moveOf(other, big, B)).toBeNull();
		expect(partsOnPage(other, 0, B)).toEqual([]);
		expect(partsOnPage(m, 0, null)).toEqual([A, B, UNPLACED]);
	});
});

describe("controlMove (whether a page shows the control)", () => {
	const HEAD = "a".repeat(40);
	// A holds b.ts's rename alone; B its line 5.
	const renamed = () =>
		splitModel(
			split([
				chapter(A, [{ path: "src/b.ts", old: [[0, 1]] }]),
				chapter(B, [{ path: "src/b.ts", old: [[5, 6]], new: [[5, 6]] }]),
			]),
			[b()],
		);

	it("a control on a page that holds only a cut file's file-level row: it moves that row", () => {
		const m = renamed();
		expect(partsOnPage(m, 1, A)).toEqual([A]);
		expect(controlMove(m, b(), A, HEAD)?.files).toEqual([
			{ path: "src/b.ts", fileChange: true },
		]);
	});

	it("a control where the page holds rows a move can name: B's line, All's whole file", () => {
		const m = renamed();
		expect(controlMove(m, b(), B, HEAD)?.files).toEqual([
			{ path: "src/b.ts", old: [[5, 5]], new: [[5, 5]] },
		]);
		expect(controlMove(m, b(), null, HEAD)?.files).toEqual([
			{ path: "src/b.ts", whole: true },
		]);
	});

	it("no control while the head is unknown, nor where the page holds none of the file", () => {
		const m = renamed();
		expect(controlMove(m, b(), B, undefined)).toBeNull();
		expect(controlMove(m, b(), UNPLACED, HEAD)).toBeNull();
	});
});
