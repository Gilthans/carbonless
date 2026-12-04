// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { buildTable, cellsOf } from "./csv";
import { LineCellsView } from "./TableCells";

afterEach(cleanup);

const tableOf = (old: string[], fresh: string[]) => {
	const t = buildTable({ old, new: fresh }, ",");
	if (!t) throw new Error("didn't parse");
	return t;
};

describe("LineCellsView", () => {
	it("shows a cell's markup as text, never as HTML", () => {
		const text = 'a,"<img src=x onerror=""window.hacked=1"">"';
		const t = tableOf([], [text]);
		const cells = cellsOf(t, { kind: "add", newNo: 1, text });
		if (!cells) throw new Error("no cells");
		const { container } = render(
			<LineCellsView table={t} cells={cells} kind="add" />,
		);
		expect(container.querySelector("img")).toBeNull();
		expect(
			screen.getByText('<img src=x onerror="window.hacked=1">'),
		).toBeInTheDocument();
	});

	it("marks a changed cell, its old value on focus; the rest plain", async () => {
		const t = tableOf(["id,name", "1,old"], ["id,name", "1,new"]);
		const add = cellsOf(t, { kind: "add", newNo: 2, text: "1,new" });
		const del = cellsOf(t, { kind: "del", oldNo: 2, text: "1,old" });
		if (!add || !del) throw new Error("no cells");
		const { container } = render(
			<LineCellsView table={t} cells={add} kind="add" partner={del} />,
		);
		const changed = container.querySelectorAll("[data-changed]");
		expect([...changed].map((c) => c.textContent)).toEqual(["new"]);
		await userEvent.tab();
		expect(changed[0]).toHaveFocus();
		expect(
			await screen.findByText("Was: old", { selector: "[role=tooltip]" }),
		).toBeVisible();
	});

	it("a removed line's changed cell says its new value", async () => {
		const t = tableOf(["a,"], ["a,b"]);
		const add = cellsOf(t, { kind: "add", newNo: 1, text: "a,b" });
		const del = cellsOf(t, { kind: "del", oldNo: 1, text: "a," });
		if (!add || !del) throw new Error("no cells");
		render(<LineCellsView table={t} cells={del} kind="del" partner={add} />);
		await userEvent.tab();
		expect(
			await screen.findByText("Now: b", { selector: "[role=tooltip]" }),
		).toBeVisible();
	});

	it("starts a continuation line at its column, empty cells before it", () => {
		const lines = ["id,note", '1,"two', 'lines"'];
		const t = tableOf([], lines);
		const cont = cellsOf(t, { kind: "add", newNo: 3, text: 'lines"' });
		if (!cont) throw new Error("no cells");
		const { container } = render(
			<LineCellsView table={t} cells={cont} kind="add" />,
		);
		const cols = [...container.querySelectorAll("[data-csv-col]")];
		expect(
			cols.map((c) => [c.getAttribute("data-csv-col"), c.textContent]),
		).toEqual([
			["0", ""],
			["1", "lines"],
		]);
		expect(cols[1]).toHaveAttribute("data-cont");
	});
});
