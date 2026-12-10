import { describe, expect, it } from "vitest";
import type { CellLine } from "./codeSpan";
import {
	type PickedLine,
	pickKey,
	pickRecords,
	type RecordOf,
	samePicks,
} from "./linePicks";

const cell = (
	side: "LEFT" | "RIGHT",
	line: number,
	order: number,
	hunk = "h0",
): CellLine => ({
	cell: null as unknown as Element,
	side,
	line,
	len: 1,
	hunk,
	order,
	path: "a.csv",
});
const at = (c: CellLine): PickedLine => {
	const { cell: _, ...rest } = c;
	return rest;
};
const keys = (p: { lines: PickedLine[] } | null) => p?.lines.map(pickKey);

// New side: row 1 on line 2, row 2 on lines 3-4, row 3 on line 5; old
// side: a removed row on lines 3-4.
const rows: Record<string, [number, number][]> = {
	RIGHT: [
		[1, 1],
		[2, 2],
		[3, 4],
		[5, 5],
	],
	LEFT: [
		[1, 1],
		[2, 2],
		[3, 4],
	],
};
const recordOf: RecordOf = (l) => {
	const r = rows[l.side]?.find(([a, b]) => l.line >= a && l.line <= b);
	return r ? { first: r[0], last: r[1] } : null;
};
// A hunk in GitHub's order: removed lines 3-4, then added 3-5.
const cells = [
	cell("RIGHT", 1, 0),
	cell("RIGHT", 2, 1),
	cell("LEFT", 3, 2),
	cell("LEFT", 4, 3),
	cell("RIGHT", 3, 4),
	cell("RIGHT", 4, 5),
	cell("RIGHT", 5, 6),
];
const c = (side: "LEFT" | "RIGHT", line: number) =>
	at(cells.find((x) => x.side === side && x.line === line) as CellLine);

describe("pickRecords (the Table view picks whole rows, CAR-516)", () => {
	it("a one-line row: that line", () => {
		const p = pickRecords(cells, c("RIGHT", 2), c("RIGHT", 2), recordOf);
		expect(keys(p)).toEqual(["RIGHT:2"]);
	});
	it("a multi-line row, from its first line or its continuation: all its lines", () => {
		for (const n of [3, 4]) {
			const p = pickRecords(cells, c("RIGHT", n), c("RIGHT", n), recordOf);
			expect(keys(p)).toEqual(["RIGHT:3", "RIGHT:4"]);
		}
	});
	it("a removed multi-line row: its LEFT lines", () => {
		const p = pickRecords(cells, c("LEFT", 4), c("LEFT", 4), recordOf);
		expect(keys(p)).toEqual(["LEFT:3", "LEFT:4"]);
	});
	it("the header row", () => {
		const p = pickRecords(cells, c("RIGHT", 1), c("RIGHT", 1), recordOf);
		expect(keys(p)).toEqual(["RIGHT:1"]);
	});
	it("a range widens to whole rows, downwards and upwards", () => {
		const down = pickRecords(cells, c("RIGHT", 2), c("RIGHT", 3), recordOf);
		// GitHub's order, as Text's range: the removed lines between.
		expect(keys(down)).toEqual([
			"RIGHT:2",
			"LEFT:3",
			"LEFT:4",
			"RIGHT:3",
			"RIGHT:4",
		]);
		const up = pickRecords(cells, c("RIGHT", 5), c("RIGHT", 4), recordOf);
		expect(keys(up)).toEqual(["RIGHT:3", "RIGHT:4", "RIGHT:5"]);
		expect(up?.anchor).toEqual(c("RIGHT", 5));
		expect(up?.focus).toEqual(c("RIGHT", 3));
	});
	it("a row's lines not shown (folded away): the shown ones", () => {
		const shown = cells.filter((x) => !(x.side === "RIGHT" && x.line === 4));
		const p = pickRecords(shown, c("RIGHT", 3), c("RIGHT", 3), recordOf);
		expect(keys(p)).toEqual(["RIGHT:3"]);
	});
	it("a line with no row (no parse): itself", () => {
		const p = pickRecords(cells, c("RIGHT", 2), c("RIGHT", 2), () => null);
		expect(keys(p)).toEqual(["RIGHT:2"]);
	});
	it("samePicks: a second click on any line of a picked row is the same pick", () => {
		const a = pickRecords(cells, c("RIGHT", 3), c("RIGHT", 3), recordOf);
		const b = pickRecords(cells, c("RIGHT", 4), c("RIGHT", 4), recordOf);
		if (!a) throw new Error("no pick");
		expect(samePicks(a, b)).toBe(true);
		expect(
			samePicks(a, pickRecords(cells, c("RIGHT", 2), c("RIGHT", 2), recordOf)),
		).toBe(false);
		expect(samePicks(a, null)).toBe(false);
	});
});
