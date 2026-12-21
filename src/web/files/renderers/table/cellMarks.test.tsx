// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render as plain } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { spanOfRange } from "../../codeSpan";
import { buildTable, type CsvTable, type LineCells } from "./csv";
import {
	type LineAt,
	LineCellsView,
	PairCellsView,
	TextValue,
} from "./TableCells";

/*
 * Thread spans, glossary terms and selections inside the Table view's
 * cells (CAR-510): a line's characters mapped to its cells' and back.
 */

// The glossary knows one term: "apple", in any text.
vi.mock("../../../glossary/useGlossaryIndex", () => ({
	useLineGlossary: (text: string) => {
		const at = text.indexOf("apple");
		return at < 0 ? [] : [{ from: at, to: at + 5, entry: "e-apple" }];
	},
}));

afterEach(cleanup);

const HEAD = "head-sha";
const PATH = "data/items.csv";

/**
 * Rendered as the page renders it, in a diff row: the file's section, its
 * row's numbers (what a selection's line is read from).
 */
const render = (ui: ReactNode, row: { old?: number; new?: number } = {}) =>
	plain(
		<QueryClientProvider client={new QueryClient()}>
			<section data-path={PATH} data-renderer="table">
				<table>
					<tbody>
						<tr
							data-testid="diff-line"
							data-old-no={row.old}
							data-new-no={row.new}
						>
							<td data-testid="code">{ui}</td>
						</tr>
					</tbody>
				</table>
			</section>
		</QueryClientProvider>,
	);

const tableOf = (old: string[], fresh: string[]) => {
	const t = buildTable({ old, new: fresh }, ",");
	if (!t) throw new Error("didn't parse");
	return t;
};
const line = (t: CsvTable, side: "old" | "new", n: number): LineCells => {
	const l = t[side].get(n);
	if (!l) throw new Error("no line");
	return l;
};
const at = (side: "LEFT" | "RIGHT", text: string, order?: number): LineAt => ({
	side,
	hunk: "h0",
	len: text.length,
	...(order === undefined ? {} : { order }),
});

/** Each column's spanned text, joined; a changed cell's `-` and `+` apart. */
const spanned = (el: Element) =>
	[...el.querySelectorAll("[data-csv-col]")].map((c) => {
		const of = (part: Element | null) =>
			[...(part?.querySelectorAll("[data-span-mark]") ?? [])]
				.map((m) => m.textContent)
				.join("");
		const old = c.querySelector('[data-sub="old"]');
		return old
			? { old: of(old), new: of(c.querySelector('[data-sub="new"]')) }
			: of(c);
	});

describe("thread spans in cells", () => {
	it("a plain cell: the span's characters, quotes and delimiters no cell's", () => {
		const text = '1,"red apple",3';
		const t = tableOf([], ["id,name,qty", text]);
		// From the opening quote over "red" (the quote is no cell's).
		const { container } = render(
			<LineCellsView
				table={t}
				side="new"
				cells={line(t, "new", 2)}
				spans={[[2, 6]]}
			/>,
		);
		expect(spanned(container)).toEqual(["", "red", ""]);
	});

	it("a span over a delimiter marks its part in each cell", () => {
		const text = "1,pear,3";
		const t = tableOf([], ["id,name,qty", text]);
		const { container } = render(
			<LineCellsView
				table={t}
				side="new"
				cells={line(t, "new", 2)}
				spans={[[0, 4]]}
			/>,
		);
		expect(spanned(container)).toEqual(["1", "pe", ""]);
	});

	it("a changed cell: each line's span on its own `-` or `+` line, beside the word marks", () => {
		const t = tableOf(["id,price", "1,10.50 EUR"], ["id,price", "1,12.50 EUR"]);
		const { container } = render(
			<PairCellsView
				table={t}
				del={line(t, "old", 2)}
				add={line(t, "new", 2)}
				// "EUR" on the old line; ".50" on the new one.
				oldSpans={[[8, 11]]}
				newSpans={[[4, 7]]}
			/>,
		);
		expect(spanned(container)).toEqual(["", { old: "EUR", new: ".50" }]);
		// The changed token is still marked on both lines.
		expect(
			container.querySelector('[data-sub="old"] [data-word]')?.textContent,
		).toBe("10");
		expect(
			container.querySelector('[data-sub="new"] [data-word]'),
		).not.toBeNull();
	});

	it("an unchanged cell of a pair shows either line's span", () => {
		const t = tableOf(["id,price", "1,10"], ["id,price", "1,12"]);
		const { container } = render(
			<PairCellsView
				table={t}
				del={line(t, "old", 2)}
				add={line(t, "new", 2)}
				oldSpans={[[0, 1]]}
			/>,
		);
		expect(spanned(container)[0]).toBe("1");
	});

	it("the header row: a span on a column's name", () => {
		const t = tableOf(["id,price"], ["id,price,qty"]);
		const { container } = render(
			<PairCellsView
				table={t}
				header
				del={line(t, "old", 1)}
				add={line(t, "new", 1)}
				newSpans={[[3, 12]]}
			/>,
		);
		expect(spanned(container)).toEqual(["", "price", "qty"]);
	});

	it("a multi-line cell: each line's span on its own piece", () => {
		const t = tableOf([], ["id,note", '1,"two', 'lines",x']);
		const first = render(
			<LineCellsView
				table={t}
				side="new"
				cells={line(t, "new", 2)}
				spans={[[3, 6]]}
			/>,
		);
		expect(spanned(first.container)).toEqual(["", "two", ""]);
		cleanup();
		const second = render(
			<LineCellsView
				table={t}
				side="new"
				cells={line(t, "new", 3)}
				spans={[[0, 8]]}
			/>,
		);
		// Its quote and delimiter no cell's: "lines" and "x".
		expect(spanned(second.container)).toEqual(["", "lines", "x"]);
	});

	it("a quoting-only change: the cell shown as written, its quotes in the span", () => {
		const t = tableOf(["id,name", "1,pear"], ["id,name", '1,"pear"']);
		const { container } = render(
			<PairCellsView
				table={t}
				del={line(t, "old", 2)}
				add={line(t, "new", 2)}
				newSpans={[[2, 8]]}
			/>,
		);
		expect(spanned(container)).toEqual(["", { old: "", new: '"pear"' }]);
	});

	it("a line shown as text: its span as Text's", () => {
		const text = '1,"pear"';
		const { container } = render(
			<TextValue text={text} newline marks={[[2, 4]]} />,
		);
		expect(
			[...container.querySelectorAll("[data-span-mark]")]
				.map((m) => m.textContent)
				.join(""),
		).toBe('"p');
	});
});

describe("glossary terms in cells", () => {
	it("underlines a term in a cell as it reads, its entry for the card", () => {
		const t = tableOf([], ["id,name", '1,"red apple"']);
		const { container } = render(
			<LineCellsView table={t} side="new" cells={line(t, "new", 2)} />,
		);
		const terms = [
			...container.querySelectorAll<HTMLElement>("[data-glossary]"),
		];
		expect(terms.map((g) => [g.dataset.glossary, g.textContent])).toEqual([
			["e-apple", "apple"],
		]);
		expect(terms[0]).toHaveClass("glossary-term");
		expect(terms[0]?.closest('[data-csv-col="1"]')).not.toBeNull();
	});

	it("underlines terms on a changed cell's `-` and `+` lines", () => {
		const t = tableOf(["id,name", "1,apple pie"], ["id,name", "1,apple tart"]);
		const { container } = render(
			<PairCellsView
				table={t}
				del={line(t, "old", 2)}
				add={line(t, "new", 2)}
			/>,
		);
		for (const sub of ["old", "new"])
			expect(
				container.querySelector(`[data-sub="${sub}"] [data-glossary]`)
					?.textContent,
			).toBe("apple");
	});

	it("never reads a cell's text as markup", () => {
		const t = tableOf([], ["id,name", '1,"<b>apple</b>"']);
		const { container } = render(
			<LineCellsView table={t} side="new" cells={line(t, "new", 2)} />,
		);
		expect(container.querySelector("b")).toBeNull();
		expect(container.querySelector("[data-glossary]")?.textContent).toBe(
			"apple",
		);
	});
});

/** The boundary point `v` characters into a value's shown text. */
function point(value: Element, v: number): [Node, number] {
	const code = value.querySelector("[data-code]");
	if (!code) throw new Error("no code");
	const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
	let left = v;
	for (let n = walker.nextNode(); n; n = walker.nextNode()) {
		const len = (n as Text).data.length;
		if (left <= len) return [n, left];
		left -= len;
	}
	throw new Error("past the value");
}

const rangeOf = (start: [Node, number], end: [Node, number]) => {
	const r = document.createRange();
	r.setStart(...start);
	r.setEnd(...end);
	return r;
};

/** The value in column `u` (a changed cell's `-` or `+` one by `sub`). */
const valueAt = (el: Element, u: number, sub?: "old" | "new") => {
	const v = el.querySelector(
		`[data-csv-col="${u}"] ${sub ? `[data-sub="${sub}"] ` : ""}[data-csv-value]`,
	);
	if (!v) throw new Error(`no value at ${u}`);
	return v;
};

describe("a selection in cells maps to its line's characters", () => {
	it("inside a quoted cell: the line's range, escaped quotes whole", () => {
		const text = 'x,"say ""hi""",y';
		const t = tableOf([], ["a,b,c", text]);
		const { container } = render(
			<LineCellsView
				table={t}
				side="new"
				cells={line(t, "new", 2)}
				at={at("RIGHT", text)}
			/>,
			{ new: 2 },
		);
		const v = valueAt(container, 1);
		// 'say "' (the cell's first five characters).
		const found = spanOfRange(rangeOf(point(v, 0), point(v, 5)), HEAD);
		expect(found?.span).toMatchObject({
			path: PATH,
			side: "RIGHT",
			line: 2,
			startLine: 2,
			startCol: 3,
			endCol: 9,
		});
		expect(text.slice(3, 9)).toBe('say ""');
	});

	it("across cells: the raw line's range, the delimiters between", () => {
		const text = "1,pear,3";
		const t = tableOf([], ["id,name,qty", text]);
		const { container } = render(
			<LineCellsView
				table={t}
				side="new"
				cells={line(t, "new", 2)}
				at={at("RIGHT", text)}
			/>,
			{ new: 2 },
		);
		const found = spanOfRange(
			rangeOf(point(valueAt(container, 0), 0), point(valueAt(container, 1), 2)),
			HEAD,
		);
		expect(found?.span).toMatchObject({ line: 2, startCol: 0, endCol: 4 });
		// The whole line: whole, no columns.
		const whole = spanOfRange(
			rangeOf(point(valueAt(container, 0), 0), point(valueAt(container, 2), 1)),
			HEAD,
		);
		expect(whole?.span).toMatchObject({
			line: 2,
			startCol: null,
			endCol: null,
		});
	});

	it("a BOM line: its cells' columns past the BOM", () => {
		const text = "\uFEFFid,name";
		const t = tableOf([], [text, "1,x"]);
		const { container } = render(
			<LineCellsView
				table={t}
				side="new"
				cells={line(t, "new", 1)}
				at={at("RIGHT", text)}
			/>,
			{ new: 1 },
		);
		const v = valueAt(container, 1);
		const found = spanOfRange(rangeOf(point(v, 0), point(v, 4)), HEAD);
		expect(found?.span).toMatchObject({ startCol: 4, endCol: 8 });
	});

	it("a pair's `-` value is the removed line's, its `+` value the added one's", () => {
		const del = "1,10.50 EUR";
		const add = "1,12.50 EUR";
		const t = tableOf(["id,price", del], ["id,price", add]);
		const { container } = render(
			<PairCellsView
				table={t}
				del={line(t, "old", 2)}
				add={line(t, "new", 2)}
				oldAt={at("LEFT", del, 0)}
				newAt={at("RIGHT", add, 1)}
			/>,
			{ old: 2, new: 2 },
		);
		const old = valueAt(container, 1, "old");
		expect(
			spanOfRange(rangeOf(point(old, 0), point(old, 2)), HEAD)?.span,
		).toMatchObject({ side: "LEFT", line: 2, startCol: 2, endCol: 4 });
		const fresh = valueAt(container, 1, "new");
		const span = spanOfRange(rangeOf(point(fresh, 6), point(fresh, 9)), HEAD);
		expect(span?.span).toMatchObject({
			side: "RIGHT",
			line: 2,
			startCol: 8,
			endCol: 11,
		});
		expect(span?.lines).toEqual([{ side: "RIGHT", line: 2 }]);
		// An unchanged cell of the pair: the added line's.
		const same = valueAt(container, 0);
		expect(
			spanOfRange(rangeOf(point(same, 0), point(same, 1)), HEAD)?.span,
		).toMatchObject({ side: "RIGHT", line: 2, startCol: 0, endCol: 1 });
		// From the `-` value into the `+` one: both lines, whole.
		const both = spanOfRange(rangeOf(point(old, 1), point(fresh, 2)), HEAD);
		expect(both?.span).toMatchObject({
			startSide: "LEFT",
			startLine: 2,
			startCol: null,
			side: "RIGHT",
			line: 2,
			endCol: null,
		});
	});

	it("from a `+` value into the next cell's `-` value: both lines whole, never columns of the wrong line (I-1)", () => {
		const del = "1,10,x,a";
		const add = "1,12,y,a";
		const t = tableOf(["id,n,c,k", del], ["id,n,c,k", add]);
		const { container } = render(
			<PairCellsView
				table={t}
				del={line(t, "old", 2)}
				add={line(t, "new", 2)}
				oldAt={at("LEFT", del, 0)}
				newAt={at("RIGHT", add, 1)}
			/>,
			{ old: 2, new: 2 },
		);
		const found = spanOfRange(
			rangeOf(
				point(valueAt(container, 1, "new"), 1),
				point(valueAt(container, 2, "old"), 1),
			),
			HEAD,
		);
		expect(found?.span).toMatchObject({
			startSide: "LEFT",
			startLine: 2,
			startCol: null,
			side: "RIGHT",
			line: 2,
			endCol: null,
		});
	});

	it("over every cell, the whole line: its quotes, BOM and CR included (M-2)", () => {
		for (const [text, header] of [
			['"1","x"', "a,b"],
			["1,x\r", "a,b\r"],
		] as const) {
			cleanup();
			const t = tableOf([], [header, text]);
			const { container } = render(
				<LineCellsView
					table={t}
					side="new"
					cells={line(t, "new", 2)}
					at={at("RIGHT", text)}
				/>,
				{ new: 2 },
			);
			const last = valueAt(container, 1);
			const found = spanOfRange(
				rangeOf(
					point(valueAt(container, 0), 0),
					point(
						last,
						last.querySelector("[data-code]")?.textContent?.length ?? 0,
					),
				),
				HEAD,
			);
			expect(found?.span).toMatchObject({ startCol: null, endCol: null });
		}
		// The header line after a BOM: whole too.
		cleanup();
		const bom = "\uFEFFid,name";
		const t = tableOf([], [bom, "1,x"]);
		const { container } = render(
			<LineCellsView
				table={t}
				side="new"
				cells={line(t, "new", 1)}
				at={at("RIGHT", bom)}
			/>,
			{ new: 1 },
		);
		expect(
			spanOfRange(
				rangeOf(
					point(valueAt(container, 0), 0),
					point(valueAt(container, 1), 4),
				),
				HEAD,
			)?.span,
		).toMatchObject({ startCol: null, endCol: null });
		// The first cell alone, from its start: from the line's start (its BOM).
		expect(
			spanOfRange(
				rangeOf(
					point(valueAt(container, 0), 0),
					point(valueAt(container, 0), 2),
				),
				HEAD,
			)?.span,
		).toMatchObject({ startCol: 0, endCol: 3 });
	});

	it("a selection holding no cell's characters is none", () => {
		const text = "1,pear,3";
		const t = tableOf([], ["id,name,qty", text]);
		const { container } = render(
			<LineCellsView
				table={t}
				side="new"
				cells={line(t, "new", 2)}
				at={at("RIGHT", text)}
			/>,
			{ new: 2 },
		);
		// From the end of one value to the start of the next: only the
		// delimiter between them, which no cell shows.
		const a = valueAt(container, 0);
		const b = valueAt(container, 1);
		const range = rangeOf(point(a, 1), point(b, 0));
		expect(range.collapsed).toBe(false);
		expect(spanOfRange(range, HEAD)).toBeNull();
	});

	it("a quoted cell selected whole is its field, both quotes; part of it, its characters alone (N-2)", () => {
		const text = '"12","x"';
		const t = tableOf([], ["a,b", text]);
		const { container } = render(
			<LineCellsView
				table={t}
				side="new"
				cells={line(t, "new", 2)}
				at={at("RIGHT", text)}
			/>,
			{ new: 2 },
		);
		const quoted = (v: Element, a: number, b: number) =>
			spanOfRange(rangeOf(point(v, a), point(v, b)), HEAD)?.span;
		const first = valueAt(container, 0);
		const last = valueAt(container, 1);
		// The first cell whole: '"12"', both its quotes.
		expect(quoted(first, 0, 2)).toMatchObject({ startCol: 0, endCol: 4 });
		// Its "1" alone, from its start: no quote.
		expect(quoted(first, 0, 1)).toMatchObject({ startCol: 1, endCol: 2 });
		// Its "2" alone, to its end: no quote.
		expect(quoted(first, 1, 2)).toMatchObject({ startCol: 2, endCol: 3 });
		// The last cell whole: '"x"'.
		expect(quoted(last, 0, 1)).toMatchObject({ startCol: 5, endCol: 8 });
	});

	it("a changed pair row between a selection's ends keeps the ends' columns (N-1)", () => {
		const t = tableOf(
			["id,v", "1,a", "2,b", "3,c"],
			["id,v", "1,a", "2,B", "3,c"],
		);
		const rowsView = (
			<QueryClientProvider client={new QueryClient()}>
				<section data-path={PATH} data-renderer="table">
					<table>
						<tbody>
							<tr data-testid="diff-line" data-old-no={2} data-new-no={2}>
								<td data-testid="code">
									<LineCellsView
										table={t}
										side="new"
										cells={line(t, "new", 2)}
										at={at("RIGHT", "1,a", 0)}
									/>
								</td>
							</tr>
							<tr data-testid="diff-line" data-old-no={3} data-new-no={3}>
								<td data-testid="code">
									<PairCellsView
										table={t}
										del={line(t, "old", 3)}
										add={line(t, "new", 3)}
										oldAt={at("LEFT", "2,b", 1)}
										newAt={at("RIGHT", "2,B", 2)}
									/>
								</td>
							</tr>
							<tr data-testid="diff-line" data-old-no={4} data-new-no={4}>
								<td data-testid="code">
									<LineCellsView
										table={t}
										side="new"
										cells={line(t, "new", 4)}
										at={at("RIGHT", "3,c", 3)}
									/>
								</td>
							</tr>
						</tbody>
					</table>
				</section>
			</QueryClientProvider>
		);
		const { container } = plain(rowsView);
		const rows = container.querySelectorAll("tr");
		const valueIn = (r: number, u: number) => {
			const v = rows[r]?.querySelector(
				`[data-csv-col="${u}"] [data-csv-value]`,
			);
			if (!v) throw new Error("no value");
			return v;
		};
		// From line 2's "a" to line 4's "3": through the pair row's `-` and `+`.
		const found = spanOfRange(
			rangeOf(point(valueIn(0, 1), 0), point(valueIn(2, 0), 1)),
			HEAD,
		);
		expect(found?.span).toMatchObject({
			startSide: "RIGHT",
			startLine: 2,
			startCol: 2,
			side: "RIGHT",
			line: 4,
			endCol: 1,
		});
	});

	it("side by side: a selection on the new side skips the old side's values it runs through; a context line's old value is its RIGHT line (M-4)", () => {
		const del = "1,a";
		const add = "1,b";
		const same = "2,c";
		const t = tableOf(["id,v", del, same], ["id,v", add, same]);
		const sideAt = (side: "LEFT" | "RIGHT", text: string, context = false) => ({
			...at(side, text),
			context,
		});
		const view = (
			<QueryClientProvider client={new QueryClient()}>
				<section data-path={PATH} data-renderer="table">
					<table data-selecting="new">
						<tbody>
							<tr data-testid="diff-line" data-old-no={2} data-new-no={2}>
								<td data-testid="code" data-side="LEFT">
									<LineCellsView
										table={t}
										side="old"
										cells={line(t, "old", 2)}
										partner={line(t, "new", 2)}
										at={sideAt("LEFT", del)}
									/>
								</td>
								<td data-testid="code" data-side="RIGHT">
									<LineCellsView
										table={t}
										side="new"
										cells={line(t, "new", 2)}
										partner={line(t, "old", 2)}
										at={sideAt("RIGHT", add)}
									/>
								</td>
							</tr>
							<tr data-testid="diff-line" data-old-no={3} data-new-no={3}>
								<td data-testid="code" data-side="LEFT" data-kind="context">
									<LineCellsView
										table={t}
										side="old"
										cells={line(t, "old", 3)}
										at={sideAt("LEFT", same, true)}
									/>
								</td>
								<td data-testid="code" data-side="RIGHT" data-kind="context">
									<LineCellsView
										table={t}
										side="new"
										cells={line(t, "new", 3)}
										at={sideAt("RIGHT", same, true)}
									/>
								</td>
							</tr>
						</tbody>
					</table>
				</section>
			</QueryClientProvider>
		);
		const { container } = plain(view);
		const rows = container.querySelectorAll("tr");
		const valueIn = (r: number, side: "old" | "new", u: number) => {
			const v = rows[r]?.querySelector(
				`[data-csv-side="${side}"] [data-csv-col="${u}"] [data-csv-value]`,
			);
			if (!v) throw new Error("no value");
			return v;
		};
		// New row 1's "b" to new row 2's "2": the range runs through row 2's
		// old values in the DOM, which hold none of it.
		const found = spanOfRange(
			rangeOf(point(valueIn(0, "new", 1), 0), point(valueIn(1, "new", 0), 1)),
			HEAD,
		);
		expect(found?.span).toMatchObject({
			startSide: "RIGHT",
			startLine: 2,
			startCol: 2,
			side: "RIGHT",
			line: 3,
			endCol: 1,
		});
		expect(found?.lines).toEqual([
			{ side: "RIGHT", line: 2 },
			{ side: "RIGHT", line: 3 },
		]);
		// The context line's old value alone (no side being selected): its RIGHT line.
		container.querySelector("table")?.removeAttribute("data-selecting");
		const old = valueIn(1, "old", 1);
		expect(
			spanOfRange(rangeOf(point(old, 0), point(old, 1)), HEAD)?.span,
		).toMatchObject({ side: "RIGHT", line: 3, startCol: 2, endCol: 3 });
	});

	it("in Text, never read as the Table's (the code cells' path)", () => {
		const text = "1,pear,3";
		const t = tableOf([], ["id,name,qty", text]);
		const { container } = render(
			<LineCellsView
				table={t}
				side="new"
				cells={line(t, "new", 2)}
				at={at("RIGHT", text)}
			/>,
			{ new: 2 },
		);
		container.querySelector("section")?.setAttribute("data-renderer", "text");
		const v = valueAt(container, 1);
		// No code cell in it: the code cells' path finds none.
		expect(spanOfRange(rangeOf(point(v, 0), point(v, 2)), HEAD)).toBeNull();
	});
});
