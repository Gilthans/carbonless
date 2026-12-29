import { describe, expect, it } from "vitest";
import {
	buildTable,
	cellChanged,
	cellFinds,
	cellMarks,
	cellsOf,
	isHeaderLine,
	lineEdges,
	lineRangeOf,
	matchColumns,
	overCap,
	pairShowsChange,
	parseSide,
	placeCells,
	rawAt,
	rawChanged,
	rowLines,
	rowName,
	spanOfRuns,
	spanRuns,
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

describe("parseSide's spans: where each cell's characters are in the line", () => {
	const spansOf = (line: string) => {
		const side = parseSide([line], ",");
		const l = side?.get(1);
		if (!l) throw new Error("no line");
		return l.cells.map((cell, i) =>
			[...cell].map((_, v) => line[rawAt(l.spans[i] ?? { at: 0 }, v)]).join(""),
		);
	};

	it.each([
		"a,bb,ccc",
		'"x, y",z',
		'"say ""hi""",2',
		'"x"y,1',
		"\uFEFFid,name",
		'\uFEFF"id, key",name',
	])("%s: every value character maps to that character", (line) => {
		const side = parseSide([line], ",");
		expect(spansOf(line)).toEqual(side?.get(1)?.cells);
	});

	it("turns a line's find hit into the cell's own characters", () => {
		const line = 'a,"say ""hi"" now",b';
		const l = parseSide([line], ",")?.get(1);
		if (!l) throw new Error("no line");
		const from = line.indexOf("hi");
		const hits = cellFinds(l.spans[1] ?? { at: 0 }, (l.cells[1] ?? "").length, [
			{ from, to: from + 2, current: true },
		]);
		expect(hits).toEqual([{ from: 5, to: 7, current: true }]);
		expect(l.cells[1]?.slice(5, 7)).toBe("hi");
		// A hit in another cell isn't this one's.
		expect(
			cellFinds(l.spans[0] ?? { at: 0 }, 1, [
				{ from, to: from + 2, current: false },
			]),
		).toEqual([]);
	});
});

describe("matchColumns", () => {
	const kinds = (old: string[], fresh: string[]) =>
		matchColumns(old, fresh).map((c) =>
			c.kind === "renamed"
				? `${c.oldName}>${c.newName}`
				: c.kind === "added"
					? `+${c.newName}`
					: c.kind === "removed"
						? `-${c.oldName}`
						: c.newName,
		);

	it("matches by name, an added column where it is", () => {
		expect(kinds(["id", "name"], ["id", "email", "name"])).toEqual([
			"id",
			"+email",
			"name",
		]);
	});

	it("keeps a removed column where it was", () => {
		expect(kinds(["id", "email", "name"], ["id", "name"])).toEqual([
			"id",
			"-email",
			"name",
		]);
	});

	it("takes a changed header in the same place as a rename", () => {
		expect(kinds(["id", "price", "note"], ["id", "cost", "note"])).toEqual([
			"id",
			"price>cost",
			"note",
		]);
	});

	it("shows a column moved among the others as removed where it was and added where it is, never a rename", () => {
		expect(kinds(["a", "b", "c"], ["c", "a", "b"])).toEqual([
			"+c",
			"a",
			"b",
			"-c",
		]);
		const cols = matchColumns(["a", "b", "c"], ["c", "a", "b"]);
		expect(cols.filter((c) => c.moved).map((c) => c.kind)).toEqual([
			"added",
			"removed",
		]);
	});

	it("id,a,b → id,b,a,c: the swap shows (one column moved) besides the added column", () => {
		// One of the two moved (the other kept its order): b, here.
		expect(kinds(["id", "a", "b"], ["id", "b", "a", "c"])).toEqual([
			"id",
			"+b",
			"a",
			"-b",
			"+c",
		]);
		const t = buildTable(
			{ old: ["id,a,b", "1,x,y"], new: ["id,b,a,c", "1,y,x,z"] },
			",",
		);
		const del = t?.old.get(2);
		const add = t?.new.get(2);
		if (!t || !del || !add) throw new Error("no table");
		// The row shows the moved column twice: its old place red, its new one green.
		expect(placeCells(t, "old", del).map((c) => c?.text)).toEqual([
			"1",
			undefined,
			"x",
			"y",
			undefined,
		]);
		expect(placeCells(t, "new", add).map((c) => c?.text)).toEqual([
			"1",
			"y",
			"x",
			undefined,
			"z",
		]);
		expect(pairShowsChange(t, del, add)).toBe(true);
	});

	it("an added and a removed column at different places stay added and removed", () => {
		expect(kinds(["id", "old", "name"], ["id", "name", "new"])).toEqual([
			"id",
			"-old",
			"name",
			"+new",
		]);
	});

	it("a column swapped for another at the same place (values unlike) is removed and added, not renamed", () => {
		const t = buildTable(
			{
				old: ["id,legacy", "1,L1", "2,L2"],
				new: ["id,owner", "1,core", "2,qa"],
			},
			",",
		);
		expect(t?.columns.map((c) => c.kind)).toEqual(["same", "removed", "added"]);
		const r = buildTable(
			{ old: ["id,dept", "1,a", "2,b"], new: ["id,department", "1,a", "2,b"] },
			",",
		);
		expect(r?.columns.map((c) => c.kind)).toEqual(["same", "renamed"]);
	});

	it("compares a rename's values record by record by the id column, not by place (a removed row between)", () => {
		const t = buildTable(
			{
				old: ["token,usage", "canvas,Page", "band,Bands", "line,Lines"],
				new: ["token,purpose", "canvas,Page", "line,Lines", "new,Fresh"],
			},
			",",
		);
		expect(t?.columns.map((c) => c.kind)).toEqual(["same", "renamed"]);
	});

	it("matches columns past the header by position", () => {
		const cols = matchColumns(["a", undefined], ["a", undefined]);
		expect(cols.map((c) => c.kind)).toEqual(["same", "same"]);
	});
});

describe("buildTable", () => {
	it("matches the sides' columns from their headers (multi-line joined)", () => {
		const t = buildTable(
			{ old: ['a,"b', 'c"', "1,2"], new: ['a,"b', 'c",d', "1,2,3"] },
			",",
		);
		expect(t?.columns.map((c) => [c.kind, c.newName])).toEqual([
			["same", "a"],
			["same", "b\nc"],
			["added", "d"],
		]);
	});

	it("an added or deleted file has its one side's columns", () => {
		expect(
			buildTable({ old: ["x,y", "1,2"], new: [] }, ",")?.columns.map(
				(c) => c.kind,
			),
		).toEqual(["same", "same"]);
		expect(
			buildTable({ old: [], new: ["x,y"] }, ",")?.columns.map((c) => c.newName),
		).toEqual(["x", "y"]);
	});

	it("is null when either side doesn't parse", () => {
		expect(buildTable({ old: ['"open'], new: ["a"] }, ",")).toBeNull();
		expect(buildTable({ old: ["a"], new: ['"open'] }, ",")).toBeNull();
	});

	it("sizes each column to its widest cell on either side, with room for a sign, bounded", () => {
		const t = buildTable(
			{ old: ["a,bbbbbb"], new: [`a,b,${"c".repeat(100)}`] },
			",",
		);
		expect(t?.widths).toEqual([4, 8, 40]);
	});
});

describe("cellsOf and placeCells", () => {
	const t = buildTable({ old: ["id,old", "1,x"], new: ["id,new", "1,y"] }, ",");
	if (!t) throw new Error("no table");

	it("reads an added line on the new side, a removed one on the old", () => {
		expect(cellsOf(t, { kind: "add", newNo: 2, text: "1,y" })?.side).toBe(
			"new",
		);
		expect(cellsOf(t, { kind: "del", oldNo: 2, text: "1,x" })?.side).toBe(
			"old",
		);
	});

	it("never gives a row another line's cells: undefined when the text differs", () => {
		expect(
			cellsOf(t, { kind: "add", newNo: 2, text: "other" }),
		).toBeUndefined();
		expect(cellsOf(t, { kind: "del", oldNo: 9, text: "1,x" })).toBeUndefined();
		// Nor an added line from the old side, whatever is preferred.
		expect(
			cellsOf(t, { kind: "add", oldNo: 2, text: "1,x" }, "old"),
		).toBeUndefined();
	});

	it("places a line's cells at the table's columns", () => {
		const r = buildTable(
			{ old: ["id,gone,name", "1,g,a"], new: ["id,name", "1,a"] },
			",",
		);
		if (!r) throw new Error("no table");
		const del = r.old.get(2);
		const add = r.new.get(2);
		if (!del || !add) throw new Error("no lines");
		expect(placeCells(r, "old", del).map((c) => c?.text)).toEqual([
			"1",
			"g",
			"a",
		]);
		expect(placeCells(r, "new", add).map((c) => c?.text)).toEqual([
			"1",
			undefined,
			"a",
		]);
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

describe("pairShowsChange", () => {
	const pair = (oldLines: string[], newLines: string[]) => {
		const t = buildTable({ old: oldLines, new: newLines }, ",");
		const del = t?.old.get(oldLines.length);
		const add = t?.new.get(newLines.length);
		if (!t || !del || !add) throw new Error("no cells");
		return pairShowsChange(t, del, add);
	};

	it("a row whose cells changed shows them", () => {
		expect(pair(["h,v", "1,a"], ["h,v", "1,b"])).toBe(true);
	});

	it.each([
		['5,"widget",1', "5,widget,1", 1],
		['a"b,c', '"a""b",c', 0],
		['"x"y,1', "xy,1", 0],
	])(
		"a change only in quoting (%s → %s) shows as cells: that cell as written, on both lines",
		(before, after, col) => {
			const t = buildTable(
				{ old: ["a,b,c", before], new: ["a,b,c", after] },
				",",
			);
			const del = t?.old.get(2);
			const add = t?.new.get(2);
			if (!t || !del || !add) throw new Error("no table");
			expect(pairShowsChange(t, del, add)).toBe(true);
			const o = placeCells(t, "old", del);
			const n = placeCells(t, "new", add);
			expect(rawChanged(o[col], n[col])).toBe(true);
			expect(o[col]?.raw).not.toBe(n[col]?.raw);
		},
	);

	it("a row whose only change is an added or removed column's cell shows as cells", () => {
		expect(pair(["id,name", "1,a"], ["id,name,mail", "1,a,m"])).toBe(true);
		expect(pair(["id,gone,name", "1,g,a"], ["id,name", "1,a"])).toBe(true);
	});

	it.each([
		['id,v\n1,"x"', "id,v,c\n1,x,z"],
		["\uFEFFid,v\n1,x", "id,v,c\n1,x,z"],
		["id,v\r\n1,x\r", "id,v,c\r\n1,x,z"],
	])(
		"a quoting, BOM or line-end change beside an added column shows as cells (%j)",
		(before, after) => {
			const o = before.split("\n");
			const n = after.split("\n");
			const t = buildTable({ old: o, new: n }, ",");
			const del = t?.old.get(o.length);
			const add = t?.new.get(n.length);
			const h0 = t?.old.get(1);
			const h1 = t?.new.get(1);
			if (!t || !del || !add || !h0 || !h1) throw new Error("no table");
			expect(t.columns.map((c) => c.kind)).toEqual(["same", "same", "added"]);
			expect(pairShowsChange(t, h0, h1)).toBe(true);
			expect(pairShowsChange(t, del, add)).toBe(true);
			const edges = lineEdges(
				before.startsWith("\uFEFF") ? h0 : del,
				before.startsWith("\uFEFF") ? h1 : add,
			);
			if (before.startsWith("\uFEFF"))
				expect(edges.bom).toEqual({ old: true, new: false });
			if (before.includes("\r"))
				expect(edges.cr).toEqual({ old: true, new: false });
		},
	);

	it.each([
		["h,v\n1,Needs a darker ring", 'h,v\n1,"Needs a lighter, thicker ring"'],
		['h,v\n1,"a, b"', "h,v\n1,a"],
		["h,v\n1,x", 'h,v\n1,"x\ny"'],
		["h,v\n1,say", 'h,v\n1,"say ""hi"""'],
	])(
		"quotes a value's edit needs (a delimiter, a quote, a line break came or went) keep the in-cell diff (%j → %j)",
		(before, after) => {
			const o = before.split("\n");
			const n = after.split("\n");
			const t = buildTable({ old: o, new: n }, ",");
			const del = t?.old.get(2);
			const add = t?.new.get(2);
			if (!t || !del || !add) throw new Error("no table");
			expect(pairShowsChange(t, del, add)).toBe(true);
		},
	);

	it("a re-quote whose value didn't change shows as written, beside another cell's change", () => {
		const t = buildTable(
			{ old: ["h,v,w", '1,say "hi",a'], new: ["h,v,w", '1,"say ""hi""",b'] },
			",",
		);
		const del = t?.old.get(2);
		const add = t?.new.get(2);
		if (!t || !del || !add) throw new Error("no table");
		expect(pairShowsChange(t, del, add)).toBe(true);
		const o = placeCells(t, "old", del);
		const n = placeCells(t, "new", add);
		// The re-quoted cell: same value, written another way.
		expect(cellChanged(o[1], n[1])).toBe(false);
		expect(rawChanged(o[1], n[1])).toBe(true);
		expect([o[1]?.raw, n[1]?.raw]).toEqual(['say "hi"', '"say ""hi"""']);
		// The other cell: its value.
		expect(cellChanged(o[2], n[2])).toBe(true);
	});

	it("a .tsv's needed quotes are about tabs, not commas", () => {
		const t = buildTable(
			{ old: ["h\tv", "1\tx"], new: ["h\tv", '1\t"x, y"'] },
			"\t",
		);
		const del = t?.old.get(2);
		const add = t?.new.get(2);
		if (!t || !del || !add) throw new Error("no table");
		// The value changed: its cell shows it.
		expect(pairShowsChange(t, del, add)).toBe(true);
	});

	it("a row that lost a trailing cell shows as cells (its old cell, red)", () => {
		expect(pair(["a,b,c", "1,2,3"], ["a,b,c", "1,2"])).toBe(true);
	});
});

describe("rows, not lines (the Table gutter)", () => {
	it("numbers each record once: the header #, a record's later line ↳", () => {
		const t = buildTable(
			{ old: [], new: ["id,note", "1,a", '2,"two', 'lines"', "3,c"] },
			",",
		);
		if (!t) throw new Error("no table");
		expect([1, 2, 3, 4, 5].map((n) => rowName(t, "new", n))).toEqual([
			{ display: "#", label: "header row" },
			{ display: "1", label: "row 1" },
			{ display: "2", label: "row 2" },
			{ display: "↳", label: "row 2, continued" },
			{ display: "3", label: "row 3" },
		]);
		expect(t.headerLines.new).toBe(1);
		expect(isHeaderLine(t, { kind: "context", newNo: 1, oldNo: 1 })).toBe(true);
		expect(isHeaderLine(t, { kind: "add", newNo: 2 })).toBe(false);
	});

	it("a header over two lines (a quoted line break) is two header lines; its rows count from there", () => {
		const t = buildTable(
			{
				old: ['id,"long', 'name"', "1,a"],
				new: ['id,"long', 'name"', "1,a", "2,b"],
			},
			",",
		);
		if (!t) throw new Error("no table");
		expect(t.headerLines).toEqual({ old: 2, new: 2 });
		expect(rowName(t, "new", 2)?.label).toBe("header row");
		expect(rowName(t, "new", 4)).toEqual({ display: "2", label: "row 2" });
		expect(rowName(t, "old", 3)).toEqual({ display: "1", label: "old row 1" });
	});
});

describe("a line's spans in its cells, and a cell's characters in its line (CAR-510)", () => {
	const lineOf = (lines: string[], n = 1) => {
		const side = parseSide(lines, ",");
		const l = side?.get(n);
		if (!l) throw new Error("no line");
		return l;
	};
	/** Each cell's text under a span of the line `[from, to)`. */
	const marked = (lines: string[], span: [number, number], n = 1) => {
		const l = lineOf(lines, n);
		return l.cells.map((text, i) =>
			cellMarks(l.spans[i] ?? { at: 0 }, text.length, [span])
				.map(([f, t]) => text.slice(f, t))
				.join("|"),
		);
	};

	it("a plain cell: the characters it covers", () => {
		// "bb" of "a,bbb,c".
		expect(marked(["a,bbb,c"], [2, 4])).toEqual(["", "bb", ""]);
	});

	it("over a delimiter: its part in each cell, the delimiter itself in none", () => {
		expect(marked(["ab,cd,ef"], [1, 4])).toEqual(["b", "c", ""]);
		expect(marked(["ab,cd,ef"], [2, 3])).toEqual(["", "", ""]);
	});

	it("a quoted cell: its quotes aren't the cell's, an escaped quote is one character", () => {
		// 'x,"say ""hi""",y': the cell is 'say "hi"'.
		const text = 'x,"say ""hi""",y';
		expect(marked([text], [3, text.indexOf("hi") + 2])).toEqual([
			"",
			'say "hi',
			"",
		]);
		// Over the opening quote alone: nothing.
		expect(marked([text], [2, 3])).toEqual(["", "", ""]);
		// The escaped quote's two characters are the cell's one.
		const q = text.indexOf('""');
		expect(marked([text], [q, q + 2])).toEqual(["", '"', ""]);
	});

	it("a BOM before the line and a CR at its end are no cell's", () => {
		const text = "\uFEFFid,name\r";
		expect(marked([text], [0, 3])).toEqual(["id", ""]);
		expect(marked([text], [4, text.length])).toEqual(["", "name"]);
	});

	it("a multi-line cell: each line's piece from its own characters", () => {
		const lines = ['1,"two', 'lines",3'];
		expect(marked(lines, [3, 6], 1)).toEqual(["", "two"]);
		// The continuation line: "lines" is the first cell, its quote no one's.
		expect(marked(lines, [0, 8], 2)).toEqual(["lines", "3"]);
	});

	it("a cell's characters back to its line: quotes and escapes between them kept", () => {
		const text = 'x,"say ""hi""",y';
		const l = lineOf([text]);
		const span = l.spans[1] ?? { at: 0 };
		const cell = l.cells[1] ?? "";
		expect(cell).toBe('say "hi"');
		// "say" alone.
		expect(lineRangeOf(span, 0, 3)).toEqual([3, 6]);
		// The whole cell: from after the opening quote to before the closing one.
		const whole = lineRangeOf(span, 0, cell.length);
		expect(whole && text.slice(...whole)).toBe('say ""hi""');
		// Ending on an escaped quote takes both of its characters.
		const upTo = lineRangeOf(span, 0, 5);
		expect(upTo && text.slice(...upTo)).toBe('say ""');
		// Nothing selected: none.
		expect(lineRangeOf(span, 2, 2)).toBeNull();
	});

	it("a cell after a BOM, or on a continuation line, maps to its own line indexes", () => {
		const bom = lineOf(["\uFEFFid,name"]);
		expect(lineRangeOf(bom.spans[0] ?? { at: 0 }, 0, 2)).toEqual([1, 3]);
		const cont = lineOf(['1,"two', 'lines",3'], 2);
		expect(lineRangeOf(cont.spans[0] ?? { at: 0 }, 1, 3)).toEqual([1, 3]);
		expect(lineRangeOf(cont.spans[1] ?? { at: 0 }, 0, 1)).toEqual([7, 8]);
	});

	it("a literal quote after a closing one is one character, never an escape (M-1)", () => {
		// '"ab"x",z': the cell is 'abx"', its last quote the line's 5th.
		const text = '"ab"x",z';
		const l = lineOf([text]);
		const span = l.spans[0] ?? { at: 0 };
		expect(l.cells[0]).toBe('abx"');
		const whole = lineRangeOf(span, 0, 4);
		expect(whole && text.slice(...whole)).toBe('ab"x"');
	});

	it("a value's runs in the DOM: as long as its breaks, the same characters back", () => {
		const text = `x,"${"a".repeat(200)}""b",y`;
		const l = lineOf([text]);
		const span = l.spans[1] ?? { at: 0 };
		const cell = l.cells[1] ?? "";
		const runs = spanRuns(span, cell.length);
		expect(runs).toBe("3+201,205+1");
		const back = spanOfRuns(
			span.at,
			runs ?? null,
			span.escapes?.join(",") ?? null,
		);
		for (let v = 0; v < cell.length; v++)
			expect(rawAt(back, v)).toBe(rawAt(span, v));
		expect(back.escapes).toEqual([204]);
		// Running on from `at`: none.
		expect(spanRuns({ at: 2 }, 5)).toBeUndefined();
	});
});

describe("rowLines: a line's whole row (CAR-516)", () => {
	const t = buildTable(
		{
			old: ['id,"long', 'name"', "1,a", '2,"x', "y", 'z"'],
			new: ["id,note", "1,a", '2,"two', 'lines"', "3,c"],
		},
		",",
	);
	if (!t) throw new Error("no table");
	it("a one-line row is that line", () => {
		expect(rowLines(t, "new", 2)).toEqual({ first: 2, last: 2 });
		expect(rowLines(t, "new", 5)).toEqual({ first: 5, last: 5 });
	});
	it("a multi-line row is every line of it, from its first or a later one", () => {
		expect(rowLines(t, "new", 3)).toEqual({ first: 3, last: 4 });
		expect(rowLines(t, "new", 4)).toEqual({ first: 3, last: 4 });
		expect(rowLines(t, "old", 5)).toEqual({ first: 4, last: 6 });
	});
	it("the header row, one line or several", () => {
		expect(rowLines(t, "new", 1)).toEqual({ first: 1, last: 1 });
		expect(rowLines(t, "old", 2)).toEqual({ first: 1, last: 2 });
	});
	it("a line the parse hasn't: none", () => {
		expect(rowLines(t, "new", 9)).toBeNull();
	});
});
