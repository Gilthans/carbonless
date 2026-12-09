// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render as plain, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTable, type CsvTable, type LineCells } from "./csv";
import { LineCellsView, PairCellsView, TableHeader } from "./TableCells";

afterEach(cleanup);

/** Rendered as the page renders it: cells draw their text as Text's lines (CodeLine). */
const render = (ui: ReactNode) =>
	plain(
		<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>,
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
const cols = (el: Element) =>
	[...el.querySelectorAll("[data-csv-col]")].map((c) => ({
		kind: c.getAttribute("data-col-kind"),
		changed: c.hasAttribute("data-changed"),
		old: c.querySelector('[data-sub="old"]')?.textContent ?? null,
		new: c.querySelector('[data-sub="new"]')?.textContent ?? null,
		text: c.textContent,
	}));

describe("LineCellsView", () => {
	it("shows a cell's markup as text, never as HTML", () => {
		const text = 'a,"<img src=x onerror=""window.hacked=1"">"';
		const t = tableOf([], ["h,i", text]);
		const { container } = render(
			<LineCellsView table={t} side="new" cells={line(t, "new", 2)} />,
		);
		expect(container.querySelector("img")).toBeNull();
		expect(
			screen.getByText('<img src=x onerror="window.hacked=1">'),
		).toBeInTheDocument();
	});

	it("starts a continuation line at its column, empty cells before it", () => {
		const t = tableOf([], ["id,note", '1,"two', 'lines"']);
		const { container } = render(
			<LineCellsView table={t} side="new" cells={line(t, "new", 3)} />,
		);
		const cells = [...container.querySelectorAll("[data-csv-col]")];
		expect(cells.map((c) => c.textContent)).toEqual(["", "lines"]);
		expect(cells[1]).toHaveAttribute("data-cont");
	});

	it("side by side: a cell that differs from the other side's is marked, its changed token too", () => {
		const t = tableOf(["id,price", "1,10.50 EUR"], ["id,price", "1,12.50 EUR"]);
		const { container } = render(
			<LineCellsView
				table={t}
				side="new"
				cells={line(t, "new", 2)}
				partner={line(t, "old", 2)}
			/>,
		);
		const changed = container.querySelectorAll("[data-changed]");
		expect([...changed].map((c) => c.textContent)).toEqual(["12.50 EUR"]);
		expect(changed[0]?.querySelector("[data-word]")?.textContent).toBe("12");
	});

	it("an added column's cell is green, a removed one's (from the old line) red", () => {
		const t = tableOf(["id,gone", "1,x"], ["id,mail", "1,m"]);
		const r = tableOf(["id,gone,name", "1,x,a"], ["id,name,mail", "1,a,m"]);
		const { container } = render(
			<LineCellsView table={r} side="new" cells={line(r, "new", 2)} />,
		);
		expect(cols(container).map((c) => [c.kind, c.text])).toEqual([
			["same", "1"],
			["removed", ""],
			["same", "a"],
			["added", "m"],
		]);
		// The same place, values unlike: removed and added, not a rename.
		expect(t.columns.map((c) => c.kind)).toEqual(["same", "removed", "added"]);
	});
});

describe("PairCellsView", () => {
	it("a changed cell holds a - line with the old value and a + line with the new, the changed token marked", () => {
		const t = tableOf(
			["id,name,note", "1,apple,fresh and red"],
			["id,name,note", "1,apple,fresh and green"],
		);
		const { container } = render(
			<PairCellsView
				table={t}
				del={line(t, "old", 2)}
				add={line(t, "new", 2)}
			/>,
		);
		const got = cols(container);
		expect(got.map((c) => c.changed)).toEqual([false, false, true]);
		expect(got[2]?.old).toContain("fresh and red");
		expect(got[2]?.new).toContain("fresh and green");
		const marks = [...container.querySelectorAll("[data-changed] [data-word]")];
		expect(marks.map((m) => m.textContent)).toEqual(["red", "green"]);
		// An unchanged cell once, no lines.
		expect(got[1]).toMatchObject({ old: null, new: null, text: "apple" });
	});

	it("a line break added at a value's end is a marked ↵ on the + line; removed, on the - line", () => {
		const t = tableOf(["id,note", "1,x"], ["id,note", '1,"x', 'y"']);
		const { container } = render(
			<PairCellsView
				table={t}
				del={line(t, "old", 2)}
				add={line(t, "new", 2)}
			/>,
		);
		const cell = container.querySelector('[data-csv-col="1"]');
		expect(cell).toHaveAttribute("data-changed");
		expect(
			cell?.querySelector('[data-sub="new"] [data-line-break="new"]'),
		).not.toBeNull();
		expect(
			cell?.querySelector('[data-sub="old"] [data-line-break]'),
		).toBeNull();
		expect(screen.getByText("line break added")).toBeInTheDocument();
		cleanup();
		const r = tableOf(["id,note", '1,"x', 'y"'], ["id,note", "1,x"]);
		const { container: c2 } = render(
			<PairCellsView
				table={r}
				del={line(r, "old", 2)}
				add={line(r, "new", 2)}
			/>,
		);
		expect(
			c2.querySelector('[data-sub="old"] [data-line-break="old"]'),
		).not.toBeNull();
	});

	it("a change only in quoting draws the cell as written, - and +, the quotes marked; the row stays cells", () => {
		const t = tableOf(["id,label", '2,"quoted"'], ["id,label", "2,quoted"]);
		const { container } = render(
			<PairCellsView
				table={t}
				del={line(t, "old", 2)}
				add={line(t, "new", 2)}
			/>,
		);
		const cell = container.querySelector('[data-csv-col="1"]');
		expect(cell).toHaveAttribute("data-written");
		expect(cell?.querySelector('[data-sub="old"]')?.textContent).toContain(
			'"quoted"',
		);
		expect(cell?.querySelector('[data-sub="new"]')?.textContent).toContain(
			"quoted",
		);
		const marked = [
			...(cell?.querySelectorAll('[data-sub="old"] [data-word]') ?? []),
		];
		expect(marked.map((m) => m.textContent).join("")).toBe('""');
		// The id: unchanged, once.
		expect(container.querySelector('[data-csv-col="0"]')?.textContent).toBe(
			"2",
		);
	});

	it("a BOM or CR line end that came or went is a marked token on the row's first or last cell", () => {
		const t = tableOf(["\uFEFFid,v\r"], ["id,v"]);
		const { container } = render(
			<PairCellsView
				table={t}
				del={line(t, "old", 1)}
				add={line(t, "new", 1)}
			/>,
		);
		const first = container.querySelector('[data-csv-col="0"]');
		const last = container.querySelector('[data-csv-col="1"]');
		expect(
			first?.querySelector('[data-sub="old"] [data-edge="BOM"]'),
		).not.toBeNull();
		expect(first?.querySelector('[data-sub="new"] [data-edge]')).toBeNull();
		expect(
			last?.querySelector('[data-sub="old"] [data-edge="CR"]'),
		).not.toBeNull();
		expect(screen.getByText("byte order mark removed")).toBeInTheDocument();
		expect(screen.getByText("carriage return removed")).toBeInTheDocument();
	});

	it("a row whose only change is an added column: its other cells unchanged", () => {
		const t = tableOf(["id,name", "1,a"], ["id,name,mail", "1,a,m"]);
		const { container } = render(
			<PairCellsView
				table={t}
				del={line(t, "old", 2)}
				add={line(t, "new", 2)}
			/>,
		);
		expect(cols(container).map((c) => [c.kind, c.changed, c.text])).toEqual([
			["same", false, "1"],
			["same", false, "a"],
			["added", false, "m"],
		]);
	});

	it("a removed column's cell is the old value, red", () => {
		const t = tableOf(["id,gone,name", "1,g,a"], ["id,name", "1,a"]);
		const { container } = render(
			<PairCellsView
				table={t}
				del={line(t, "old", 2)}
				add={line(t, "new", 2)}
			/>,
		);
		expect(cols(container).map((c) => [c.kind, c.text])).toEqual([
			["same", "1"],
			["removed", "g"],
			["same", "a"],
		]);
		expect(container.querySelector('[data-col-kind="removed"]')).toHaveClass(
			"bg-del",
		);
	});
});

describe("TableHeader", () => {
	// jsdom has no layout observers; the header only places itself with them.
	beforeEach(() => {
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				disconnect() {}
			},
		);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("names each column, with + an added one, - a removed one, and a rename's two lines", () => {
		const t = tableOf(
			["id,price,gone,name", "1,2,3,4"],
			["id,cost,name,mail", "1,2,4,5"],
		);
		const { container } = render(
			<section>
				<TableHeader table={t} sideBySide={false} />
			</section>,
		);
		const track = container.querySelector('[data-header-side="pair"]');
		if (!track) throw new Error("no track");
		const cells = [...track.querySelectorAll("[data-csv-col]")];
		expect(cells.map((c) => c.getAttribute("data-col-kind"))).toEqual([
			"same",
			"renamed",
			"removed",
			"same",
			"added",
		]);
		expect(cells[1]?.querySelector('[data-sub="old"]')?.textContent).toContain(
			"price",
		);
		expect(cells[1]?.querySelector('[data-sub="new"]')?.textContent).toContain(
			"cost",
		);
		expect(cells[2]?.textContent).toBe("−Removed: gone");
		expect(cells[2]).toHaveClass("bg-del");
		expect(cells[4]?.textContent).toBe("+Added: mail");
		expect(cells[4]).toHaveClass("bg-add");
	});

	it("draws header names as text, never markup (a plain and a renamed one)", () => {
		const evil = "<img src=x onerror=alert(1)>";
		const t = tableOf(["id,<b>old</b>", "1,2"], [`id,${evil}`, "1,2"]);
		const { container } = render(
			<section>
				<TableHeader table={t} sideBySide={false} />
			</section>,
		);
		expect(container.querySelector("img, b")).toBeNull();
		expect(container.textContent).toContain(evil);
		expect(container.textContent).toContain("<b>old</b>");
	});

	it("side by side: one header per side, each with its own names", () => {
		const t = tableOf(["id,price", "1,2"], ["id,cost", "1,2"]);
		const { container } = render(
			<section>
				<TableHeader table={t} sideBySide />
			</section>,
		);
		const text = (side: string) =>
			[
				...container.querySelectorAll(
					`[data-header-side="${side}"] [data-csv-col]`,
				),
			].map((c) => c.textContent);
		expect(text("old")).toEqual(["id", "price"]);
		expect(text("new")).toEqual(["id", "cost"]);
	});
});
