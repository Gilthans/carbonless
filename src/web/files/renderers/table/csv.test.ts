import { describe, expect, it } from "vitest";
import {
	buildTable,
	cellsOf,
	changedCells,
	type LineCells,
	overCap,
	parseSide,
	showsChange,
	tableDelimiter,
} from "./csv";

const cellsAt = (lines: string[], delimiter: "," | "\t" = ",") => {
	const side = parseSide(lines, delimiter);
	if (!side) throw new Error("didn't parse");
	return [...side.values()].map(({ col, cells, cont }) => ({
		col,
		cells,
		cont,
	}));
};

describe("tableDelimiter", () => {
	it.each([
		["a.csv", ","],
		["dir/B.CSV", ","],
		["x.tsv", "\t"],
		["a.csv.md", null],
		["csv", null],
		["a.txt", null],
	])("%s", (path, want) => {
		expect(tableDelimiter(path)).toBe(want);
	});
});

describe("parseSide", () => {
	it("splits plain lines at commas, one record per line", () => {
		expect(cellsAt(["a,b,c", "1,,3"])).toEqual([
			{ col: 0, cells: ["a", "b", "c"], cont: false },
			{ col: 0, cells: ["1", "", "3"], cont: false },
		]);
	});

	it("keeps commas inside quotes and unescapes doubled quotes", () => {
		expect(cellsAt(['"x, y","say ""hi""",z'])).toEqual([
			{ col: 0, cells: ["x, y", 'say "hi"', "z"], cont: false },
		]);
	});

	it("takes a CRLF line's \\r as its end, not its text", () => {
		expect(cellsAt(["a,b\r", "c,d\r"])).toEqual([
			{ col: 0, cells: ["a", "b"], cont: false },
			{ col: 0, cells: ["c", "d"], cont: false },
		]);
	});

	it("keeps ragged rows as they are", () => {
		expect(cellsAt(["a,b,c", "1", "1,2,3,4"]).map((l) => l.cells)).toEqual([
			["a", "b", "c"],
			["1"],
			["1", "2", "3", "4"],
		]);
	});

	it("continues a quoted field's line break on the next line, from its column", () => {
		expect(cellsAt(["id,note,n", '1,"first', 'second",2', "3,x,4"])).toEqual([
			{ col: 0, cells: ["id", "note", "n"], cont: false },
			{ col: 0, cells: ["1", "first"], cont: false },
			{ col: 1, cells: ["second", "2"], cont: true },
			{ col: 0, cells: ["3", "x", "4"], cont: false },
		]);
	});

	it("reads a field spanning three lines", () => {
		expect(cellsAt(['a,"one', "two", 'three",b'])).toEqual([
			{ col: 0, cells: ["a", "one"], cont: false },
			{ col: 1, cells: ["two"], cont: true },
			{ col: 1, cells: ["three", "b"], cont: true },
		]);
	});

	it("takes a quote inside an unquoted field as text", () => {
		expect(cellsAt(['5" screen,a"b'])[0]?.cells).toEqual(['5" screen', 'a"b']);
	});

	it("refuses a quoted field that never closes", () => {
		expect(parseSide(['a,"open', "b,c"], ",")).toBeNull();
	});

	it("splits a .tsv at tabs, a quote mid-field as text", () => {
		expect(cellsAt(['a\tb"c\td', "1\t2"], "\t")).toEqual([
			{ col: 0, cells: ["a", 'b"c', "d"], cont: false },
			{ col: 0, cells: ["1", "2"], cont: false },
		]);
	});

	it("reads a .tsv's quoted fields as Excel and Sheets export them: a tab, a quote, a line break inside", () => {
		expect(
			cellsAt(['a\t"b\tc"\t"say ""hi"""', '1\t"two', 'lines"\t3'], "\t"),
		).toEqual([
			{ col: 0, cells: ["a", "b\tc", 'say "hi"'], cont: false },
			{ col: 0, cells: ["1", "two"], cont: false },
			{ col: 1, cells: ["lines", "3"], cont: true },
		]);
	});

	it("takes a UTF-8 BOM before the first line as no text (Excel's CSV UTF-8)", () => {
		expect(cellsAt(["\uFEFFid,name", "1,a"])[0]?.cells).toEqual(["id", "name"]);
		expect(cellsAt(['\uFEFF"id, key","name"'])[0]?.cells).toEqual([
			"id, key",
			"name",
		]);
		// The row's own text keeps it: the line is still the diff's line.
		const side = parseSide(["\uFEFFa,b"], ",");
		expect(side?.get(1)?.text).toBe("\uFEFFa,b");
	});

	it("reads an empty line as one empty cell", () => {
		expect(cellsAt([""])[0]?.cells).toEqual([""]);
	});
});

describe("buildTable", () => {
	it("takes the header from the new side's first record, multi-line joined", () => {
		const t = buildTable({ old: ["a,b"], new: ['a,"b', 'c",d', "1,2,3"] }, ",");
		expect(t?.header).toEqual(["a", "b\nc", "d"]);
	});

	it("takes the old side's header when the new side is empty (a deleted file)", () => {
		expect(buildTable({ old: ["x,y", "1,2"], new: [] }, ",")?.header).toEqual([
			"x",
			"y",
		]);
	});

	it("is null when either side doesn't parse", () => {
		expect(buildTable({ old: ['"open'], new: ["a"] }, ",")).toBeNull();
		expect(buildTable({ old: ["a"], new: ['"open'] }, ",")).toBeNull();
	});

	it("sizes each column to its widest cell on either side, bounded", () => {
		const t = buildTable(
			{ old: ["a,bbbbbb"], new: [`a,b,${"c".repeat(100)}`] },
			",",
		);
		expect(t?.widths).toEqual([4, 6, 40]);
	});
});

describe("cellsOf", () => {
	const t = buildTable({ old: ["h", "old"], new: ["h", "new"] }, ",");
	if (!t) throw new Error("no table");

	it("reads an added line on the new side, a removed one on the old", () => {
		expect(cellsOf(t, { kind: "add", newNo: 2, text: "new" })?.cells).toEqual([
			"new",
		]);
		expect(cellsOf(t, { kind: "del", oldNo: 2, text: "old" })?.cells).toEqual([
			"old",
		]);
	});

	it("never gives a row another line's cells: undefined when the text differs", () => {
		expect(
			cellsOf(t, { kind: "add", newNo: 2, text: "other" }),
		).toBeUndefined();
		expect(cellsOf(t, { kind: "del", oldNo: 9, text: "old" })).toBeUndefined();
	});
});

describe("overCap", () => {
	it("counts UTF-8 bytes with line ends, not characters", () => {
		// 3 characters, 9 bytes (+1 line end): 10 bytes.
		expect(overCap(["€€€"], 10)).toBe(false);
		expect(overCap(["€€€"], 9)).toBe(true);
		// Characters alone (4) would pass a cap of 5.
		expect(overCap(["ééé"], 5)).toBe(true);
	});

	it("caps a side at TABLE_MAX_BYTES by default", () => {
		const line = "x".repeat(1023);
		expect(overCap(Array.from({ length: 512 }, () => line))).toBe(false);
		expect(overCap(Array.from({ length: 513 }, () => line))).toBe(true);
		// Half the characters, each two bytes: over.
		const wide = "é".repeat(600);
		expect(overCap(Array.from({ length: 512 }, () => wide))).toBe(true);
	});
});

describe("showsChange", () => {
	const pair = (oldText: string, newText: string) => {
		const t = buildTable({ old: [oldText], new: [newText] }, ",");
		const del = t && cellsOf(t, { kind: "del", oldNo: 1, text: oldText });
		const add = t && cellsOf(t, { kind: "add", newNo: 1, text: newText });
		if (!del || !add) throw new Error("no cells");
		return { del, add };
	};

	it("a row whose cells changed shows them", () => {
		const { del, add } = pair("1,a", "1,b");
		expect(showsChange(add, del)).toBe(true);
		expect(showsChange(del, add)).toBe(true);
	});

	it.each([
		['5,"widget",1', "5,widget,1"],
		['a"b,c', '"a""b",c'],
		['"x"y,1', "xy,1"],
	])(
		"a change only in quoting (%s → %s) doesn't show in cells: the row shows its text",
		(before, after) => {
			const { del, add } = pair(before, after);
			expect(showsChange(add, del)).toBe(false);
			expect(showsChange(del, add)).toBe(false);
		},
	);

	it("a row that lost a trailing cell shows its text (no cell of it differs)", () => {
		const { del, add } = pair("1,2,3", "1,2");
		expect(showsChange(add, del)).toBe(false);
		expect(showsChange(del, add)).toBe(true);
	});
});

describe("changedCells", () => {
	const line = (col: number, cells: string[]): LineCells => ({
		text: "",
		col,
		cells,
		cont: false,
	});

	it("lists the columns that differ, with the partner's text", () => {
		expect([
			...changedCells(line(0, ["1", "b", "3"]), line(0, ["1", "a", "3"])),
		]).toEqual([[1, "a"]]);
	});

	it("counts a cell the partner lacks as changed from empty", () => {
		expect([...changedCells(line(0, ["1", "2"]), line(0, ["1"]))]).toEqual([
			[1, ""],
		]);
	});

	it("lines up a continuation line's columns", () => {
		expect([
			...changedCells(line(1, ["x", "2"]), line(0, ["1", "x", "3"])),
		]).toEqual([[2, "3"]]);
	});
});
