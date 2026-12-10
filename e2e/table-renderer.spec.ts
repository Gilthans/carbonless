import { readFileSync } from "node:fs";
import type { Locator, Page, Route } from "@playwright/test";
import {
	reviewThread,
	type Scenario,
	threadComment,
} from "../test/fake-gh/scenario";
import {
	expectNoPageOverflow,
	fileSection,
	marksReady,
	openFiles,
	progress,
	setSwitch,
	sideBySide,
} from "./files-ui";
import { expect, expectLoadingThen, reviewPage, test } from "./fixtures";

/*
 * The Table view (CAR-437): a .csv or .tsv opens as a table of cells over
 * Text's own rows: its clusters, boxes and threads are Text's, so a tick
 * in one is the tick in the other. Unified, a removed and an added line
 * share a row: a changed cell holds a red `-` line with the old value and
 * a green `+` line with the new one, the changed tokens marked; an added
 * or removed row is all green or red; a column added, removed or renamed
 * says so in the header. Side by side, both sides are grids with the same
 * columns. A find's hits are drawn in the cells. Cells are text, never
 * markup; a file that can't be parsed, or is too large, stays in Text
 * with Table saying why.
 */

const CSV = "data/items.csv";
const XSS = '"<img src=x onerror=""window.__xss=1"">"';

const rows = (n: number) =>
	Array.from({ length: n }, (_, i) => `${i + 1},item${i + 1},1.00,plain`);

const BASE_ROWS = rows(24);
const BASE = `id,name,price,note\n${BASE_ROWS.join("\n")}\n`;

/**
 * Row 1's price changed, row 5's note one token changed, row 9 gone, row
 * 17's note now two lines, row 21 only re-quoted, a row added at the end.
 */
const ps1Rows = () => {
	const r = [...BASE_ROWS];
	r[0] = "1,item1,1.25,plain";
	r[4] = "5,item5,1.00,plain and simple";
	r[16] = '17,item17,1.00,"two\nlines"';
	// Only its quoting changed: the same cells.
	r[20] = '21,"item21",1.00,plain';
	r.splice(8, 1);
	r.push(`25,new,9.99,${XSS}`);
	return r;
};
const PS1 = `id,name,price,note\n${ps1Rows().join("\n")}\n`;

const fixture = {
	base: {
		[CSV]: BASE.replace("5,item5,1.00,plain", "5,item5,1.00,plain but simple"),
	},
	files: [{ message: "items", files: { [CSV]: PS1 } }],
};

const GIT_WAIT = { timeout: 30_000 };

const viewButton = (section: Locator, name: string) =>
	section
		.getByRole("group", { name: "View" })
		.getByRole("button", { name, exact: true });
const shownAs = (section: Locator, renderer: string) =>
	expect(section).toHaveAttribute("data-renderer", renderer);
/** A row by its new line number (an added row, or a pair's). */
const atNew = (section: Locator, n: number) =>
	section.locator(`[data-testid="diff-line"][data-new-no="${n}"]`);
const atOld = (section: Locator, n: number) =>
	section.locator(`[data-testid="diff-line"][data-old-no="${n}"]`);
/** The box of the cluster holding a row with `text` (Table and Text alike). */
const box = (section: Locator, text: string) =>
	section
		.locator("tbody")
		.filter({
			// Relative to the tbody: a page-rooted locator.
			has: section.page().getByTestId("diff-line").filter({ hasText: text }),
		})
		.getByRole("checkbox", { name: "Mark cluster reviewed" });
/**
 * The file's header line drawn in the body as the grid's header (when the
 * diff shows that line): its cells.
 */
const bodyHeader = (section: Locator) =>
	section.locator("tr[data-csv-header] [data-csv-col]");
/** The pinned header's cells (each side's, side by side). */
const headerCells = (section: Locator, side = "pair") =>
	section
		.getByTestId("table-header")
		.locator(`[data-header-side="${side}"] [data-csv-col]`);

async function openTable(page: Page, path = CSV) {
	const section = fileSection(page, path);
	const expand = section.getByRole("button", { name: "Expand file" });
	if (await expand.isVisible()) await expand.click();
	await shownAs(section, "table");
	await expect(section.locator("[data-csv-cells]").first()).toBeVisible(
		GIT_WAIT,
	);
	return section;
}

test("a .csv opens as a table: a changed cell holds its - old and + new value with the changed tokens marked, added and removed rows all green and red, markup as text; a tick there is Text's tick", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(fixture);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openTable(page);
	await expect(viewButton(section, "Table")).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	// The header line is the grid's header, once: its body row (the diff
	// shows it), the pinned strip not shown while that row is in view.
	await expect(bodyHeader(section)).toHaveText(["id", "name", "price", "note"]);
	await expect(section.getByTestId("table-header")).toBeHidden();
	// Rows, not lines: the header is #, row 17's note spans two lines and
	// is one row, one number (its second line ↳); the rows after count on.
	const rowNo = (n: number) =>
		atNew(section, n).locator('td[data-testid="new"]');
	await expect(rowNo(1)).toHaveText("#");
	await expect(rowNo(2)).toHaveText("1");
	await expect(rowNo(17)).toHaveText("16");
	await expect(rowNo(18)).toHaveText("↳");
	await expect(rowNo(18).getByRole("button")).toHaveAccessibleName(
		"Row 16, continued",
	);
	await expect(rowNo(19)).toHaveText("17");
	await expect(rowNo(17).getByRole("button")).toHaveAccessibleName("Row 16");
	// Row 1: one row for its removed and added line; its price cell holds both.
	const row1 = atNew(section, 2);
	await expect(row1).toHaveAttribute("data-kind", "pair");
	await expect(row1).toHaveAttribute("data-old-no", "2");
	const price = row1.locator('[data-csv-col="2"]');
	await expect(price).toHaveAttribute("data-changed", "");
	await expect(price.locator('[data-sub="old"]')).toContainText("1.00");
	await expect(price.locator('[data-sub="new"]')).toContainText("1.25");
	await expect(price.locator('[data-sub="old"]')).toHaveClass(/bg-del/);
	await expect(price.locator('[data-sub="new"]')).toHaveClass(/bg-add/);
	// Its other cells once, unchanged.
	await expect(row1.locator('[data-csv-col="1"]')).toHaveText("item1");
	await expect(row1.locator('[data-csv-col="1"]')).not.toHaveAttribute(
		"data-changed",
	);
	// Row 5: one token of a longer value changed: only it is marked.
	const note5 = atNew(section, 6).locator('[data-csv-col="3"]');
	await expect(note5.locator('[data-sub="old"] [data-word]')).toHaveText("but");
	await expect(note5.locator('[data-sub="new"] [data-word]')).toHaveText("and");
	// Row 9, removed: a red row with its `-`, its cells.
	const gone = atOld(section, 10);
	await expect(gone).toHaveAttribute("data-kind", "del");
	await expect(gone.locator('[data-testid="code"]')).toHaveClass(/bg-del/);
	await expect(gone.locator("[data-csv-col]")).toHaveText([
		"9",
		"item9",
		"1.00",
		"plain",
	]);
	// Row 17's note, two lines: the second line is the note's rest, in its column.
	const rest = atNew(section, 18).locator('[data-csv-col="3"]');
	await expect(rest).toHaveText("lines");
	await expect(rest).toHaveAttribute("data-cont", "");
	// Row 21's change is only its quotes: still a row of cells, the name
	// cell as written on each line, - and +, the quotes marked.
	const quoted = atNew(section, 22);
	await expect(quoted.locator("[data-csv-raw]")).toHaveCount(0);
	await expect(quoted.locator("[data-csv-cells]")).toHaveCount(1);
	const name = quoted.locator('[data-csv-col="1"]');
	await expect(name).toHaveAttribute("data-written", "");
	await expect(name.locator('[data-sub="old"]')).toContainText("item21");
	await expect(name.locator('[data-sub="new"]')).toContainText('"item21"');
	await expect(name.locator('[data-sub="new"] [data-word]')).toHaveText([
		'"',
		'"',
	]);
	await expect(quoted.locator('[data-csv-col="0"]')).toHaveText("21");
	// The added row: green, its markup as text.
	const added = atNew(section, 26);
	await expect(added).toHaveAttribute("data-kind", "add");
	await expect(added.locator('[data-testid="code"]')).toHaveClass(/bg-add/);
	await expect(added.locator('[data-csv-col="3"]')).toHaveText(
		'<img src=x onerror="window.__xss=1">',
	);
	await expect(section.locator("img[src=x]")).toHaveCount(0);
	expect(await page.evaluate(() => "__xss" in window)).toBe(false);
	// A tick in the table is the cluster's tick in Text.
	await marksReady(page, section);
	await box(section, "1.25").click();
	await expect(box(section, "1.25")).toBeChecked();
	await expect(page.getByTestId("sync-notices")).toHaveCount(0, GIT_WAIT);
	await viewButton(section, "Text").click();
	await shownAs(section, "text");
	await expect(section.locator("[data-csv-cells]")).toHaveCount(0);
	await expect(box(section, "1,item1,1.25")).toBeChecked();
	await expect(box(section, "25,new")).not.toBeChecked();
	await viewButton(section, "Table").click();
	await shownAs(section, "table");
	await expect(box(section, "1.25")).toBeChecked();
	await expectNoPageOverflow(page);
});

test("columns: an added one green with +, a removed one red with -, a rename's header holds its - old and + new name; a row changed only by them reads unchanged elsewhere", async ({
	page,
	pr,
	startCrb,
}) => {
	const path = "cols.csv";
	await pr({
		base: { [path]: "id,price,gone,name\n1,2,x,a\n2,3,y,b\n" },
		files: [
			{
				message: "columns",
				files: { [path]: "id,cost,name,mail\n1,2,a,m1\n2,4,b,m2\n" },
			},
		],
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openTable(page, path);
	// The header line changed: its row in the body is the grid's header,
	// reviewable (its box) and shown once (no pinned strip over it).
	const head = bodyHeader(section);
	await expect(head).toHaveCount(5);
	await expect(section.getByTestId("table-header")).toBeHidden();
	await expect(
		section
			.locator("tbody")
			.filter({ has: page.locator("tr[data-csv-header]") })
			.getByRole("checkbox", { name: "Mark cluster reviewed" }),
	).toBeVisible();
	expect(
		await head.evaluateAll((cs) =>
			cs.map((c) => c.getAttribute("data-col-kind")),
		),
	).toEqual(["same", "renamed", "removed", "same", "added"]);
	await expect(head.nth(1).locator('[data-sub="old"]')).toContainText("price");
	await expect(head.nth(1).locator('[data-sub="new"]')).toContainText("cost");
	await expect(head.nth(2)).toHaveText("−Removed: gone");
	await expect(head.nth(2)).toHaveClass(/bg-del/);
	await expect(head.nth(4)).toHaveText("+Added: mail");
	await expect(head.nth(4)).toHaveClass(/bg-add/);
	// Row 1: only the columns changed: its kept cells unchanged, the removed
	// column's old value red, the added one's new value green.
	const row1 = atNew(section, 2);
	await expect(row1.locator("[data-changed]")).toHaveCount(0);
	await expect(row1.locator('[data-csv-col="2"]')).toHaveText("x");
	await expect(row1.locator('[data-csv-col="2"]')).toHaveClass(/bg-del/);
	await expect(row1.locator('[data-csv-col="4"]')).toHaveText("m1");
	await expect(row1.locator('[data-csv-col="4"]')).toHaveClass(/bg-add/);
	// Row 2: its renamed column's value changed too: that cell only.
	const row2 = atNew(section, 3);
	await expect(row2.locator("[data-changed]")).toHaveCount(1);
	await expect(
		row2.locator('[data-csv-col="1"] [data-sub="new"]'),
	).toContainText("4");
	await expectNoPageOverflow(page);
});

test("a column moved beside an added one shows as added here and removed there; a re-quoted row beside an added column shows its text", async ({
	page,
	pr,
	startCrb,
}) => {
	const moved = "moved.csv";
	const quoted = "quoted.csv";
	await pr({
		base: {
			[moved]: "id,a,b\n1,x,y\n",
			[quoted]: 'id,v\n1,"x"\n2,w\n',
		},
		files: [
			{
				message: "columns",
				files: {
					[moved]: "id,b,a,c\n1,y,x,z\n",
					[quoted]: "id,v,c\n1,x,z\n2,w2,z\n",
				},
			},
		],
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	const m = await openTable(page, moved);
	const head = bodyHeader(m);
	expect(
		await head.evaluateAll((cs) =>
			cs.map((c) => `${c.getAttribute("data-col-kind")}:${c.textContent}`),
		),
	).toEqual([
		"same:id",
		"added:+Added: b⇄",
		"same:a",
		"removed:−Removed: b⇄",
		"added:+Added: c",
	]);
	// The move mark: named, and its tooltip on focus.
	const mark = head.nth(1).getByRole("img", { name: "Moved here" });
	await expect(
		head.nth(3).getByRole("img", { name: "Moved from here" }),
	).toBeAttached();
	await mark.focus();
	await expect(page.locator("[role=tooltip]:visible")).toHaveText("Moved here");
	// The row: b's value green at its new place, red at its old one.
	const row = atNew(m, 2);
	await expect(row.locator('[data-csv-col="1"]')).toHaveText("y");
	await expect(row.locator('[data-csv-col="1"]')).toHaveClass(/bg-add/);
	await expect(row.locator('[data-csv-col="3"]')).toHaveText("y");
	await expect(row.locator('[data-csv-col="3"]')).toHaveClass(/bg-del/);
	await m.getByRole("button", { name: "Collapse file" }).click();
	const q = await openTable(page, quoted);
	// Row 1 changed only its quoting (and gained the added column's cell):
	// cells, the re-quoted one as written on each line.
	const row1 = atNew(q, 2);
	await expect(row1.locator("[data-csv-raw]")).toHaveCount(0);
	const v = row1.locator('[data-csv-col="1"]');
	await expect(v).toHaveAttribute("data-written", "");
	await expect(v.locator('[data-sub="old"]')).toContainText('"x"');
	await expect(v.locator('[data-sub="new"]')).toContainText("x");
	await expect(row1.locator('[data-csv-col="2"]')).toHaveText("z");
	// Row 2's change is all cells: shown as cells.
	await expect(atNew(q, 3).locator("[data-csv-cells]")).toHaveCount(1);
	await expectNoPageOverflow(page);
});

test("side by side: both sides are grids with the same columns, row for row, each with its header", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const cols = Array.from({ length: 8 }, (_, i) => `column_${i}`);
	// The same record (its id kept), its other cells changed.
	const wide = (v: string, id = "r1") =>
		cols.map((c, i) => (i === 0 ? id : `${c}_${v}`)).join(",");
	// Six unchanged rows first: the header line stays out of the diff, so
	// the pinned header strip is the grid's header here.
	const above = Array.from({ length: 6 }, (_, k) => wide("u", `u${k}`)).join(
		"\n",
	);
	await pr({
		base: {
			[CSV]: `${cols.join(",")}\n${above}\n${wide("a")}\n${wide("k", "r2")}\n`,
		},
		files: [
			{
				message: "wide",
				files: {
					[CSV]: `${cols.join(",")}\n${above}\n${wide("b")}\n${wide("k", "r2")}\n`,
				},
			},
		],
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	await sideBySide(page, true);
	const section = await openTable(page);
	const row = atNew(section, 8);
	const left = row.locator('[data-csv-side="old"] [data-csv-col]');
	const right = row.locator('[data-csv-side="new"] [data-csv-col]');
	await expect(left).toHaveCount(8);
	await expect(right).toHaveCount(8);
	await expect(left.nth(1)).toHaveText("column_1_a");
	await expect(right.nth(1)).toHaveText("column_1_b");
	await expect(right.nth(1)).toHaveAttribute("data-changed", "");
	// The same widths on both sides, and the same height: one grid row.
	const widths = (cells: Locator) =>
		cells.evaluateAll((cs) =>
			cs.map((c) => Math.round(c.getBoundingClientRect().width)),
		);
	expect(await widths(left)).toEqual(await widths(right));
	const tops = await row
		.locator("[data-csv-cells]")
		.evaluateAll((cs) =>
			cs.map((c) => Math.round(c.getBoundingClientRect().top)),
		);
	expect(new Set(tops).size).toBe(1);
	// Each side's header names its own columns, over its own cells.
	await expect(headerCells(section, "old")).toHaveCount(8);
	await expect(headerCells(section, "new").first()).toHaveText("column_0");
	const x = async (l: Locator) => Math.round((await l.boundingBox())?.x ?? -1);
	await expect
		.poll(async () =>
			Math.abs(
				(await x(headerCells(section, "old").first())) -
					(await x(left.first())),
			),
		)
		.toBeLessThanOrEqual(1);
	if (!isMobile)
		await expect
			.poll(async () =>
				Math.abs(
					(await x(headerCells(section, "new").first())) -
						(await x(right.first())),
				),
			)
			.toBeLessThanOrEqual(1);
	await expectNoPageOverflow(page);
	await sideBySide(page, false);
});

test("a wide table scrolls in its own box, the header following it, never the page", async ({
	page,
	pr,
	startCrb,
}) => {
	const cols = Array.from({ length: 14 }, (_, i) => `column_${i}`);
	const wide = (v: string) => cols.map((c) => `${c}_${v}`).join(",");
	// Six unchanged rows first: the header line stays out of the diff, so
	// the pinned header strip is the grid's header here.
	const above = Array.from({ length: 6 }, (_, k) =>
		cols.map((c) => `${c}_u${k}`).join(","),
	).join("\n");
	await pr({
		base: { [CSV]: `${cols.join(",")}\n${above}\n${wide("a")}\n` },
		files: [
			{
				message: "wide",
				files: { [CSV]: `${cols.join(",")}\n${above}\n${wide("b")}\n` },
			},
		],
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openTable(page);
	const cell = atNew(section, 8).locator('[data-csv-col="13"]');
	await expect(cell).toBeAttached();
	await expectNoPageOverflow(page);
	// Scrolled sideways to the last column: the header's column over it.
	await cell.scrollIntoViewIfNeeded();
	const headCell = headerCells(section).nth(13);
	await expect
		.poll(async () => {
			const a = await cell.boundingBox();
			const b = await headCell.boundingBox();
			return a && b ? Math.round(Math.abs(a.x - b.x)) : -1;
		})
		.toBeLessThanOrEqual(1);
	await expect(headCell).toBeInViewport();
	await expectNoPageOverflow(page);
});

test("scrolled sideways, the row numbers scroll away with the cells, on every screen", async ({
	page,
	pr,
	startCrb,
}) => {
	const cols = Array.from({ length: 14 }, (_, i) => `column_${i}`);
	const wide = (v: string) =>
		cols.map((c, i) => (i === 0 ? "r1" : `${c}_${v}`)).join(",");
	await pr({
		base: { [CSV]: `${cols.join(",")}\n${wide("a")}\n` },
		files: [
			{
				message: "wide",
				files: { [CSV]: `${cols.join(",")}\n${wide("b")}\n` },
			},
		],
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openTable(page);
	const row = atNew(section, 2);
	const number = row.locator('td[data-testid="new"]');
	const before = (await number.boundingBox())?.x ?? -1;
	// The diff's own scroller, scrolled sideways.
	await row.evaluate((tr) => {
		const scroller = tr.closest("table")?.parentElement;
		if (scroller) scroller.scrollLeft = 400;
	});
	await expect
		.poll(async () =>
			row.evaluate((tr) => tr.closest("table")?.parentElement?.scrollLeft ?? 0),
		)
		.toBeGreaterThan(100);
	const after = async () =>
		Math.round((await number.boundingBox())?.x ?? -9999);
	// Never pinned (the owner, 2026-12-07): they go with the cells.
	await expect.poll(after).toBeLessThan(Math.round(before) - 100);
	await expectNoPageOverflow(page);
});

test("the header line shows once: as the body's header row while it's in view, then pinned over the rows once it's gone under the bar", async ({
	page,
	pr,
	startCrb,
}) => {
	// Every row changed: the unchanged header line is the diff's first
	// context line, and the rows under it are tall enough to scroll.
	const rowsOf = (v: string) =>
		Array.from({ length: 40 }, (_, k) => `${k},${v}${k}`).join("\n");
	await pr({
		base: { [CSV]: `id,value\n${rowsOf("old")}\n` },
		files: [
			{ message: "one", files: { [CSV]: `id,value\n${rowsOf("new")}\n` } },
		],
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openTable(page);
	const headerRow = section.locator("tr[data-csv-header]");
	const strip = section.getByTestId("table-header");
	await expect(headerRow).toBeVisible();
	await expect(headerRow.locator("[data-csv-col]")).toHaveText(["id", "value"]);
	await expect(strip).toBeHidden();
	// Where a row sits on the page (not on screen): the strip showing must
	// not move it by a pixel (the bar gives back exactly what it adds).
	const lower = atNew(section, 20);
	const pageTop = () =>
		lower.evaluate((tr) => tr.getBoundingClientRect().top + window.scrollY);
	const before = await pageTop();
	// Scrolled down until the header row has gone under the pinned bar:
	// the strip shows the header, once.
	await lower.scrollIntoViewIfNeeded();
	await page.evaluate(() => window.scrollBy(0, 200));
	await expect(strip).toBeVisible();
	expect(Math.abs((await pageTop()) - before)).toBeLessThanOrEqual(0.5);
	await expect(
		strip.locator('[data-header-side="pair"] [data-csv-col]'),
	).toHaveText(["id", "value"]);
	const below = await page.evaluate(() => {
		const bar = document
			.querySelector("[data-view-bar]")
			?.getBoundingClientRect();
		const row = document
			.querySelector("tr[data-csv-header]")
			?.getBoundingClientRect();
		return bar && row ? row.bottom <= bar.bottom + 1 : false;
	});
	expect(below).toBe(true);
	await expectNoPageOverflow(page);
	// Side by side: the same, the header row once at the top.
	await page.evaluate(() => window.scrollTo(0, 0));
	await sideBySide(page, true);
	await expect(
		headerRow.locator('[data-csv-side="new"] [data-csv-col]'),
	).toHaveText(["id", "value"]);
	await section.scrollIntoViewIfNeeded();
	await expect(headerRow).toBeInViewport();
	await expect(strip).toBeHidden();
	await sideBySide(page, false);
});

test("rows count on across what the diff doesn't show, and a thread's chip names its row", async ({
	page,
	pr,
	startCrb,
}) => {
	// Rows 2 and 35 changed: the second hunk starts after unseen rows.
	const rowsOf = (a: string, b: string) =>
		Array.from({ length: 40 }, (_, k) =>
			k === 1 ? `${k},${a}` : k === 34 ? `${k},${b}` : `${k},same`,
		).join("\n");
	const p = await pr({
		base: { [CSV]: `id,value\n${rowsOf("x", "y")}\n` },
		files: [
			{ message: "two", files: { [CSV]: `id,value\n${rowsOf("x2", "y2")}\n` } },
		],
	});
	// A comment on new line 36 (row 35).
	const head = p.head();
	p.editScenario((sc) => {
		const graph = sc.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = [
			reviewThread({ path: CSV, line: 36, diffSide: "RIGHT" }, [
				threadComment({ login: "rev1", text: "Why y2?", commit: head }),
			]),
		];
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openTable(page);
	const rowNo = (n: number) =>
		atNew(section, n).locator('td[data-testid="new"]');
	// The second hunk's first row (line 33): row 32, every record above
	// counted though the diff shows only a few.
	await expect(rowNo(33)).toHaveText("32");
	await expect(rowNo(36)).toHaveText("35");
	// The thread's chip says the row, not the line.
	await expect(
		atNew(section, 36).getByRole("button", { name: /comment on row 35$/ }),
	).toBeVisible(GIT_WAIT);
});

test("find: hits are drawn in the cells and a step stays in the Table view", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(fixture);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openTable(page);
	if (isMobile)
		await page.getByRole("button", { name: "Find in PR", exact: true }).click();
	else await page.keyboard.press("ControlOrMeta+f");
	const findBox = page.getByTestId("find-box");
	await expect(findBox).toBeFocused();
	await findBox.fill("item5,");
	await expect(page.getByTestId("find-count")).not.toBeEmpty();
	await findBox.press("Enter");
	await shownAs(section, "table");
	// The current hit, inside a cell of the table.
	const current = section.locator("[data-csv-cells] [data-find-current]");
	await expect(current.first()).toBeVisible();
	await expect(current.first()).toHaveText("item5");
	await expect(
		section
			.locator(
				"[data-csv-cells] [data-find-mark], [data-csv-cells] [data-find-current]",
			)
			.first(),
	).toBeVisible();
});

test("loading the table shows a skeleton on each row, never empty cells", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(fixture);
	const s = await startCrb();
	// Held from the start: the file may open (and read) as the page loads.
	const held: Route[] = [];
	let holding = true;
	await page.route("**/files/*/context?*", (route) => {
		if (holding) held.push(route);
		else void route.continue();
	});
	await openFiles(page, s.url);
	const section = fileSection(page, CSV);
	const expand = section.getByRole("button", { name: "Expand file" });
	if (await expand.isVisible()) await expand.click();
	await expectLoadingThen({
		loading: section.getByTestId("table-pending").first(),
		empty: [section.locator("[data-csv-cells]")],
		release: async () => {
			await expect(
				section.getByRole("status", { name: "Loading table" }).first(),
			).toHaveAttribute("aria-busy", "true");
			await expect.poll(() => held.length).toBeGreaterThanOrEqual(1);
			holding = false;
			for (const route of held.splice(0)) await route.continue();
		},
		result: section.locator("[data-csv-cells]"),
	});
});

test("a .csv that doesn't parse, or one over the size cap, stays in Text with Table saying why", async ({
	page,
	pr,
	startCrb,
}) => {
	const BAD = "bad.csv";
	const HUGE = "huge.csv";
	const huge = `a,b\n${"x,".repeat(300_000)}\n`;
	await pr({
		base: { [BAD]: "a,b\n1,2\n", [HUGE]: huge },
		files: [
			{
				message: "both",
				files: {
					[BAD]: 'a,b\n1,"never closed\n3,4\n',
					[HUGE]: `${huge}y,z\n`,
				},
			},
		],
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	for (const [path, why] of [
		[BAD, "Couldn't parse this file"],
		[HUGE, "Too large to render"],
	] as const) {
		const section = fileSection(page, path);
		const expand = section.getByRole("button", { name: "Expand file" });
		if (await expand.isVisible()) await expand.click();
		const table = section
			.getByRole("group", { name: "View" })
			.getByRole("button", { name: `Table: ${why}` });
		await expect(table).toHaveAttribute("aria-disabled", "true", GIT_WAIT);
		await shownAs(section, "text");
		await expect(viewButton(section, "Text")).toHaveAttribute(
			"aria-pressed",
			"true",
		);
		// Every changed line shows as text.
		await expect(
			section.locator('[data-testid="diff-line"][data-kind="add"]').first(),
		).toBeVisible();
		await expect(section.locator("[data-csv-cells]")).toHaveCount(0);
		await table.click({ force: true });
		await shownAs(section, "text");
		await section.getByRole("button", { name: "Collapse file" }).click();
	}
});

test("the since view: the same table over the changes since the earlier patch set; a tick there is Text's", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(fixture);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openTable(page);
	await marksReady(page, section);
	await section
		.getByRole("button", { name: "Mark remaining reviewed" })
		.click();
	await expect(progress(page)).toHaveAttribute("aria-valuenow", "100");
	await expect(page.getByTestId("sync-notices")).toHaveCount(0, GIT_WAIT);
	p.moveHead({
		message: "reprice",
		// Two pieces, so ticking one leaves the file open.
		files: {
			[CSV]: PS1.replace("1,item1,1.25,plain", "1,item1,1.50,plain").replace(
				"24,item24,1.00,plain",
				"24,item24,2.00,plain",
			),
		},
	});
	await page.reload();
	await expect(page.getByTestId("ps-tail")).toHaveAttribute(
		"data-state",
		"head",
		GIT_WAIT,
	);
	await page
		.getByTestId("head-toast")
		.getByRole("button", { name: "View" })
		.click();
	await expect(
		page
			.getByTestId("ps-node-ps1")
			.getByRole("button", { name: "comparison base" }),
	).toBeVisible();
	// The since view opens its files closed (the markdown spec's way).
	await fileSection(page, CSV)
		.getByRole("button", { name: "Expand file" })
		.click();
	const since = await openTable(page);
	const changed = since.locator("[data-changed]");
	await expect(changed).toHaveCount(2, GIT_WAIT);
	await expect(changed.first().locator('[data-sub="old"]')).toContainText(
		"1.25",
	);
	await expect(changed.first().locator('[data-sub="new"]')).toContainText(
		"1.50",
	);
	await expect(headerCells(since)).toHaveText(["id", "name", "price", "note"]);
	await marksReady(page, since);
	await box(since, "1.50").click();
	await expect(box(since, "1.50")).toBeChecked();
	await expect(page.getByTestId("sync-notices")).toHaveCount(0, GIT_WAIT);
	await viewButton(since, "Text").click();
	await shownAs(since, "text");
	await expect(box(since, "1,item1,1.50")).toBeChecked();
	await expectNoPageOverflow(page);
});

/*
 * Thread spans, glossary terms and selections inside cells (CAR-510): a
 * line's characters mapped onto its cells and back, as Text has them.
 */

/** `/api/r/<id>/<path>` of the review at `url`, with its key. */
function api(url: string, path: string): string {
	const u = new URL(url);
	const id = /^\/r\/([^/]+)/.exec(u.pathname)?.[1];
	if (!id) throw new Error(`Not a review link: ${url}`);
	const key = u.searchParams.get("key");
	return `${u.origin}/api/r/${id}/${path}${key ? `?${new URLSearchParams({ key })}` : ""}`;
}

/** Defines a glossary term through its route, as the panel's Add does. */
async function defineTerm(url: string, term: string) {
	const res = await fetch(api(url, "glossary"), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			term,
			synonyms: [],
			definition: `What ${term} means.`,
			clientId: `e2e-${Math.random().toString(36).slice(2)}`,
		}),
	});
	if (!res.ok) throw new Error(`define answered ${res.status}`);
}

/** The text a locator's thread spans paint, joined. */
const spanText = (where: Locator) =>
	where
		.locator("[data-span-mark]")
		.evaluateAll((els) => els.map((e) => e.textContent).join(""));

/**
 * Selects from character `from` of the value `start` to character `to` of
 * the value `end` (a cell's `[data-csv-value]`), the way a drag would.
 */
async function selectCells(
	page: Page,
	start: Locator,
	from: number,
	end: Locator,
	to: number,
) {
	const a = await start.elementHandle();
	const b = await end.elementHandle();
	await page.evaluate(
		({ a, b, from, to }) => {
			const at = (value: Element, col: number): [Node, number] => {
				const code = value.querySelector("[data-code]");
				if (!code) throw new Error("no value");
				const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
				let left = col;
				for (let t = walker.nextNode(); t; t = walker.nextNode()) {
					const len = (t as Text).data.length;
					if (left <= len) return [t, left];
					left -= len;
				}
				throw new Error("past the value");
			};
			(document.activeElement as HTMLElement | null)?.blur();
			const pointerType = navigator.maxTouchPoints > 0 ? "touch" : "mouse";
			document.dispatchEvent(
				new PointerEvent("pointerdown", { bubbles: true, pointerType }),
			);
			const range = document.createRange();
			range.setStart(...at(a as Element, from));
			range.setEnd(...at(b as Element, to));
			const selection = document.getSelection();
			selection?.removeAllRanges();
			selection?.addRange(range);
			document.dispatchEvent(
				new PointerEvent("pointerup", { bubbles: true, pointerType }),
			);
		},
		{ a, b, from, to },
	);
}

/** The threads the fake gh holds for the PR: path, line and opener's body. */
function postedThreads(p: { scenarioPath: string; number: number }) {
	const sc = JSON.parse(readFileSync(p.scenarioPath, "utf8")) as Scenario;
	return (
		(sc.prs[p.number]?.graphql?.reviewThreads ?? []) as {
			path: string;
			line: number;
			comments: { nodes: { body: string }[] };
		}[]
	).map((t) => ({
		path: t.path,
		line: t.line,
		body: t.comments.nodes[0]?.body ?? "",
	}));
}

const selectionBar = (page: Page) => page.getByTestId("selection-bar");

test("a thread's span and a glossary term show inside cells: unified and side by side", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(fixture);
	// New line 2 is "1,item1,1.25,plain": the span "item1,1.25" runs over
	// a delimiter, into the price cell's `+` line.
	const head = p.head();
	p.editScenario((sc) => {
		const graph = sc.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = [
			reviewThread({ path: CSV, line: 2, diffSide: "RIGHT" }, [
				threadComment({
					login: "rev1",
					text: "Why this price?",
					body: "Why this price?\n\n<!-- crb:v1 id=seed.span1 span=2:2-2:12 -->",
					commit: head,
				}),
			]),
		];
	});
	const s = await startCrb();
	await defineTerm(s.url, "plain");
	await openFiles(page, s.url);
	const section = await openTable(page);
	const row1 = atNew(section, 2);
	await expect
		.poll(() => spanText(row1.locator('[data-csv-col="1"]')))
		.toBe("item1");
	const price = row1.locator('[data-csv-col="2"]');
	await expect
		.poll(() => spanText(price.locator('[data-sub="new"]')))
		.toBe("1.25");
	// The removed line has no thread: its `-` value unmarked.
	expect(await spanText(price.locator('[data-sub="old"]'))).toBe("");
	// The term, underlined in an unchanged row's note cell.
	const term = atNew(section, 3).locator('[data-csv-col="3"] [data-glossary]');
	await expect(term).toHaveText("plain");
	await expect(term).toHaveClass(/glossary-term/);
	// Side by side: the new side's cells carry them.
	await sideBySide(page, true);
	const right = atNew(section, 2).locator('[data-csv-side="new"]');
	await expect
		.poll(() => spanText(right.locator('[data-csv-col="1"]')))
		.toBe("item1");
	await expect
		.poll(() => spanText(right.locator('[data-csv-col="2"]')))
		.toBe("1.25");
	await expect(
		atNew(section, 3)
			.locator('[data-csv-side="new"] [data-csv-col="3"] [data-glossary]')
			.first(),
	).toHaveText("plain");
	// Selecting in a cell there comments on its own line's characters:
	// "1.2" of the new side's price, new line 2.
	const newPrice = right.locator('[data-csv-col="2"] [data-csv-value]');
	await selectCells(page, newPrice, 0, newPrice, 3);
	await page
		.getByTestId("selection-bar")
		.getByRole("button", { name: "Comment" })
		.click();
	await expect(
		section.getByTestId("new-thread").getByTestId("new-thread-quote"),
	).toHaveText("1.2");
	await expectNoPageOverflow(page);
});

test("select inside a cell and comment: the line and its characters post, the span is painted in the cell", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(fixture);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openTable(page);
	// Row 5's note, a changed cell: "and" on its `+` line (new line 6,
	// "5,item5,1.00,plain and simple").
	const note = atNew(section, 6).locator(
		'[data-csv-col="3"] [data-sub="new"] [data-csv-value]',
	);
	await selectCells(page, note, 6, note, 9);
	await expect(selectionBar(page)).toBeVisible();
	await expect(
		selectionBar(page).getByRole("button", { name: "Glossary" }),
	).toBeVisible();
	await selectionBar(page).getByRole("button", { name: "Comment" }).click();
	const composer = section.getByTestId("new-thread");
	await expect(composer.getByTestId("new-thread-quote")).toHaveText("and");
	const box = composer.getByRole("textbox", { name: "Comment" });
	await box.fill("Why and?");
	await box.press("Control+Enter");
	await expect(
		section.getByTestId("files-thread").filter({ hasText: "Why and?" }),
	).toBeVisible();
	const line = "5,item5,1.00,plain and simple";
	const col = line.indexOf("and");
	await expect
		.poll(() => postedThreads(p).map((t) => [t.path, t.line, t.body]))
		.toEqual([
			[
				CSV,
				6,
				expect.stringMatching(new RegExp(`span=6:${col}-6:${col + 3} -->$`)),
			],
		]);
	await expect
		.poll(() =>
			spanText(
				atNew(section, 6).locator('[data-csv-col="3"] [data-sub="new"]'),
			),
		)
		.toBe("and");
	// Across cells (name to price on row 2, new line 3 "2,item2,1.00,plain"):
	// the raw line's range, the delimiter between them in it.
	const row2 = atNew(section, 3);
	await selectCells(
		page,
		row2.locator('[data-csv-col="1"] [data-csv-value]'),
		4,
		row2.locator('[data-csv-col="2"] [data-csv-value]'),
		2,
	);
	await selectionBar(page).getByRole("button", { name: "Comment" }).click();
	await expect(
		section.getByTestId("new-thread").getByTestId("new-thread-quote"),
	).toHaveText("2,1.");
});

test("the since view: a selection in a cell comments on its line, spans and terms show in its cells", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(fixture);
	const s = await startCrb();
	await defineTerm(s.url, "item24");
	await openFiles(page, s.url);
	// PS1 reviewed: the head's view offers the since view.
	const first = await openTable(page);
	await marksReady(page, first);
	await first.getByRole("button", { name: "Mark remaining reviewed" }).click();
	await expect(progress(page)).toHaveAttribute("aria-valuenow", "100");
	await expect(page.getByTestId("sync-notices")).toHaveCount(0, GIT_WAIT);
	p.moveHead({
		message: "reprice",
		files: {
			[CSV]: PS1.replace("1,item1,1.25,plain", "1,item1,1.50,plain").replace(
				"24,item24,1.00,plain",
				"24,item24,2.00,plain",
			),
		},
	});
	await page.reload();
	await expect(page.getByTestId("ps-tail")).toHaveAttribute(
		"data-state",
		"head",
		GIT_WAIT,
	);
	await page
		.getByTestId("head-toast")
		.getByRole("button", { name: "View" })
		.click();
	await expect(
		page
			.getByTestId("ps-node-ps1")
			.getByRole("button", { name: "comparison base" }),
	).toBeVisible();
	await fileSection(page, CSV)
		.getByRole("button", { name: "Expand file" })
		.click();
	const since = await openTable(page);
	// Row 24 (new line 25 on the head, "24,item24,2.00,plain").
	const row = since.locator('[data-testid="diff-line"][data-new-no="25"]');
	await expect(row.locator('[data-csv-col="1"] [data-glossary]')).toHaveText(
		"item24",
		GIT_WAIT,
	);
	const price = row.locator(
		'[data-csv-col="2"] [data-sub="new"] [data-csv-value]',
	);
	await selectCells(page, price, 0, price, 4);
	await selectionBar(page).getByRole("button", { name: "Comment" }).click();
	const composer = since.getByTestId("new-thread");
	await expect(composer.getByTestId("new-thread-quote")).toHaveText("2.00");
	const box = composer.getByRole("textbox", { name: "Comment" });
	await box.fill("Doubled?");
	await box.press("Control+Enter");
	await expect(
		since.getByTestId("files-thread").filter({ hasText: "Doubled?" }),
	).toBeVisible();
	await expect
		.poll(() => postedThreads(p).map((t) => [t.line, t.body]))
		.toEqual([[25, expect.stringMatching(/span=25:10-25:14 -->$/)]]);
	await expect
		.poll(() => spanText(row.locator('[data-csv-col="2"] [data-sub="new"]')))
		.toBe("2.00");
	await expectNoPageOverflow(page);
});

/*
 * A row's number picks the whole row (CAR-516): Comment and Ask agent on
 * it, as Text's line numbers; a multi-line record is all of its lines.
 */

/** The review threads the fake gh holds, as GitHub anchors them. */
function postedSpans(p: { scenarioPath: string; number: number }) {
	const sc = JSON.parse(readFileSync(p.scenarioPath, "utf8")) as Scenario;
	return (
		(sc.prs[p.number]?.graphql?.reviewThreads ?? []) as {
			originalLine: number | null;
			originalStartLine: number | null;
			diffSide: string;
			comments: { nodes: { body: string }[] };
		}[]
	).map((t) => ({
		startLine: t.originalStartLine,
		line: t.originalLine,
		side: t.diffSide,
		body: (t.comments.nodes[0]?.body ?? "").replace(/\s*<!--[\s\S]*$/, ""),
	}));
}

/** A row's number cell on `side` (`new`/`old`), by its line there. */
const numberAt = (section: Locator, side: "new" | "old", n: number) =>
	(side === "new" ? atNew(section, n) : atOld(section, n)).locator(
		`td[data-testid="${side}"]`,
	);

/** Picks a number: a tap on a phone, else a click (Shift extends). */
async function pickNumber(cell: Locator, isMobile: boolean, extend = false) {
	if (isMobile) await cell.tap();
	else await cell.click(extend ? { modifiers: ["Shift"] } : undefined);
}

/** Comments `body` on the picked rows from the bar; it shows as a thread. */
async function commentOnPick(page: Page, section: Locator, body: string) {
	await selectionBar(page).getByRole("button", { name: "Comment" }).click();
	const composer = section.getByTestId("new-thread");
	const box = composer.getByRole("textbox", { name: "Comment" });
	await box.fill(body);
	await box.press("Control+Enter");
	await expect(
		section.getByTestId("files-thread").filter({ hasText: body }),
	).toBeVisible();
}

test("a row's number picks the whole row: a two-line record from its number or its ↳, the header, a range by rows; Comment posts on all its lines", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await pr(fixture);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await openTable(page);
	const picked = section.locator("tr[data-picked]");
	// Row 16 is new lines 17 and 18 (its note "two\nlines").
	await pickNumber(numberAt(section, "new", 17), isMobile);
	await expect(picked).toHaveCount(2);
	await expect(atNew(section, 17)).toHaveAttribute("data-picked");
	await expect(atNew(section, 18)).toHaveAttribute("data-picked");
	await expect(selectionBar(page)).toBeVisible();
	// Its number again: the pick is gone.
	await pickNumber(numberAt(section, "new", 17), isMobile);
	await expect(picked).toHaveCount(0);
	// Its ↳ (keyboard: the button, named for the row) picks the same row.
	await numberAt(section, "new", 18).getByRole("button").focus();
	await page.keyboard.press("Enter");
	await expect(picked).toHaveCount(2);
	await expect(atNew(section, 17)).toHaveAttribute("data-picked");
	await page.keyboard.press("Escape");
	await expect(picked).toHaveCount(0);
	// A range from row 15 to the ↳ takes row 16 whole.
	await pickNumber(numberAt(section, "new", 16), isMobile);
	await pickNumber(numberAt(section, "new", 18), isMobile, true);
	await expect(picked).toHaveCount(3);
	await page.keyboard.press("Escape");
	await expect(picked).toHaveCount(0);
	// Upwards from the ↳ to row 17 below: still row 16 whole, and 17.
	await pickNumber(numberAt(section, "new", 19), isMobile);
	await pickNumber(numberAt(section, "new", 18), isMobile, true);
	await expect(picked).toHaveCount(3);
	await expect(atNew(section, 17)).toHaveAttribute("data-picked");
	await page.keyboard.press("Escape");
	// The ↳ alone, then Comment: the record's two lines post.
	await pickNumber(numberAt(section, "new", 18), isMobile);
	await commentOnPick(page, section, "Two lines?");
	// The header row, `#`.
	await pickNumber(numberAt(section, "new", 1), isMobile);
	await expect(picked).toHaveCount(1);
	await commentOnPick(page, section, "Header?");
	await expect
		.poll(() => postedSpans(p))
		.toEqual([
			{ startLine: 17, line: 18, side: "RIGHT", body: "Two lines?" },
			{ startLine: null, line: 1, side: "RIGHT", body: "Header?" },
		]);
	// The threads sit under the rows, the table's columns kept.
	await expectNoPageOverflow(page);
});

test("side by side: each side's number picks its own side's row; a Comment from the old one posts LEFT", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await pr(fixture);
	const s = await startCrb();
	await openFiles(page, s.url);
	await sideBySide(page, true);
	const section = await openTable(page);
	// The picked numbers (a picked code cell is marked too).
	const picked = section.locator(
		'td[data-testid="old"][data-picked], td[data-testid="new"][data-picked]',
	);
	// Row 16: old line 18 on the left, new lines 17-18 on the right.
	await pickNumber(numberAt(section, "new", 17), isMobile);
	await expect(picked).toHaveCount(2);
	await expect(numberAt(section, "new", 18)).toHaveAttribute("data-picked");
	await page.keyboard.press("Escape");
	await expect(picked).toHaveCount(0);
	await pickNumber(numberAt(section, "old", 18), isMobile);
	await expect(picked).toHaveCount(1);
	await expect(numberAt(section, "old", 18)).toHaveAttribute("data-picked");
	await commentOnPick(page, section, "Old row?");
	await pickNumber(numberAt(section, "new", 18), isMobile);
	await expect(picked).toHaveCount(2);
	await commentOnPick(page, section, "New row?");
	await expect
		.poll(() => postedSpans(p))
		.toEqual([
			{ startLine: null, line: 18, side: "LEFT", body: "Old row?" },
			{ startLine: 17, line: 18, side: "RIGHT", body: "New row?" },
		]);
	await expectNoPageOverflow(page);
});

test("the since view: a row's number picks its whole row there too, and Comment posts on its lines", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await pr(fixture);
	const s = await startCrb();
	await openFiles(page, s.url);
	const first = await openTable(page);
	await marksReady(page, first);
	await first.getByRole("button", { name: "Mark remaining reviewed" }).click();
	await expect(progress(page)).toHaveAttribute("aria-valuenow", "100");
	await expect(page.getByTestId("sync-notices")).toHaveCount(0, GIT_WAIT);
	// Row 16's two-line note changes.
	p.moveHead({
		message: "renote",
		files: { [CSV]: PS1.replace('"two\nlines"', '"three\nlines"') },
	});
	await page.reload();
	await expect(page.getByTestId("ps-tail")).toHaveAttribute(
		"data-state",
		"head",
		GIT_WAIT,
	);
	await page
		.getByTestId("head-toast")
		.getByRole("button", { name: "View" })
		.click();
	await expect(
		page
			.getByTestId("ps-node-ps1")
			.getByRole("button", { name: "comparison base" }),
	).toBeVisible();
	await fileSection(page, CSV)
		.getByRole("button", { name: "Expand file" })
		.click();
	const since = await openTable(page);
	await pickNumber(numberAt(since, "new", 18), isMobile);
	await expect(since.locator("tr[data-picked]")).toHaveCount(2);
	await expect(atNew(since, 17)).toHaveAttribute("data-picked");
	await commentOnPick(page, since, "Three?");
	await expect
		.poll(() => postedSpans(p))
		.toEqual([{ startLine: 17, line: 18, side: "RIGHT", body: "Three?" }]);
	await expectNoPageOverflow(page);
});

test("unified: a changed row picks its removed and added line, both numbers pressed; Split keeps the pair whole; an old record longer than its new one is one row from any of its numbers", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	// Rows 1-3 changed (one cluster of three pairs); row 4 changed and its
	// quoted note lost a line: old lines 5-7, new 5-6 (two pairs, then the
	// removed ↳).
	const p = await pr({
		base: {
			[CSV]: 'id,v\n1,a\n2,b\n3,c\n4,"x\ny\nz"\n5,e\n',
		},
		files: [
			{
				message: "edit",
				files: { [CSV]: 'id,v\n1,A\n2,B\n3,C\n4,"X\nyy"\n5,e\n' },
			},
		],
	});
	const s = await startCrb();
	await openFiles(page, s.url, "Lines");
	await setSwitch(page, "Enable Advanced Features", true);
	const section = await openTable(page);
	const picked = section.locator("tr[data-picked]");
	const boxes = section.getByRole("checkbox", {
		name: "Mark cluster reviewed",
	});
	// Row 2 (old and new line 3): both numbers pressed while it's picked.
	await pickNumber(numberAt(section, "new", 3), isMobile);
	await expect(picked).toHaveCount(1);
	for (const side of ["old", "new"] as const) {
		await expect(
			numberAt(section, side, 3).getByRole("button"),
		).toHaveAttribute("aria-pressed", "true");
	}
	// Split takes both its lines: three clusters, each a whole pair row,
	// every changed line in one of them.
	const before = await boxes.count();
	await selectionBar(page)
		.getByRole("button", { name: "Split cluster" })
		.click();
	await expect(boxes).toHaveCount(before + 2);
	const clusterOf = (n: number) =>
		section.locator(
			`tbody:has(> tr[data-testid="diff-line"][data-new-no="${n}"])`,
		);
	await expect(atNew(section, 3)).toHaveAttribute("data-kind", "pair");
	await expect(atOld(section, 3)).toHaveAttribute("data-new-no", "3");
	await expect(
		clusterOf(3).getByRole("checkbox", { name: "Mark cluster reviewed" }),
	).toHaveCount(1);
	await expect(clusterOf(3).locator('tr[data-testid="diff-line"]')).toHaveCount(
		1,
	);
	// Row 4: its number, its old number, its ↳ and its removed ↳ each pick
	// its three table rows: old 5-7, new 5-6.
	await expect(atNew(section, 6)).toHaveAttribute("data-kind", "pair");
	for (const [side, n] of [
		["new", 5],
		["old", 5],
		["new", 6],
		["old", 7],
	] as const) {
		await pickNumber(numberAt(section, side, n), isMobile);
		await expect(picked).toHaveCount(3);
		await expect(atOld(section, 7)).toHaveAttribute("data-picked");
		await expect(atNew(section, 5)).toHaveAttribute("data-picked");
		await page.keyboard.press("Escape");
		await expect(picked).toHaveCount(0);
	}
	// Comment from the removed ↳: the removed line 7 through the added 5-6.
	await pickNumber(numberAt(section, "old", 7), isMobile);
	await commentOnPick(page, section, "Lost a line?");
	await expect
		.poll(() => {
			const sc = JSON.parse(readFileSync(p.scenarioPath, "utf8")) as Scenario;
			return (
				(sc.prs[p.number]?.graphql?.reviewThreads ?? []) as {
					originalLine: number | null;
					originalStartLine: number | null;
					diffSide: string;
					startDiffSide: string | null;
				}[]
			).map((t) => [
				t.startDiffSide,
				t.originalStartLine,
				t.diffSide,
				t.originalLine,
			]);
		})
		.toEqual([["LEFT", 7, "RIGHT", 6]]);
	await expectNoPageOverflow(page);
});

test("unified: a link to a changed row's old line picks its row, both lines; one click on its old number brings the bar", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr({
		base: { [CSV]: "id,v\n1,a\n2,b\n" },
		files: [{ message: "edit", files: { [CSV]: "id,v\n1,A\n2,b\n" } }],
	});
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "files", `path=${CSV}&line=2&side=LEFT`));
	const section = fileSection(page, CSV);
	await expect(section).toHaveAttribute("data-renderer", "table");
	await expect(atNew(section, 2)).toHaveAttribute("data-kind", "pair");
	// Landed: the row's two lines picked, quietly (no bar yet).
	for (const side of ["old", "new"] as const) {
		await expect(
			numberAt(section, side, 2).getByRole("button"),
		).toHaveAttribute("aria-pressed", "true");
	}
	await expect(selectionBar(page)).toHaveCount(0);
	await pickNumber(numberAt(section, "old", 2), isMobile);
	await expect(selectionBar(page)).toBeVisible();
	await expect(numberAt(section, "new", 2).getByRole("button")).toHaveAttribute(
		"aria-pressed",
		"true",
	);
});

test("a link to a row waits for the table: its skeleton while it loads, never 'isn't in this diff'; then the row is landed on and picked", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr({
		base: { [CSV]: "id,v\n1,a\n2,b\n" },
		files: [{ message: "edit", files: { [CSV]: "id,v\n1,A\n2,b\n" } }],
	});
	const s = await startCrb();
	// The table's document held from the start: the hunks come, the rows
	// can't be drawn yet.
	const held: Route[] = [];
	let holding = true;
	await page.route("**/files/*/context?*", (route) => {
		if (holding) held.push(route);
		else void route.continue();
	});
	await page.goto(reviewPage(s.url, "files", `path=${CSV}&line=2&side=LEFT`));
	const section = fileSection(page, CSV);
	const notHere = page.getByText(/isn't in this/);
	await expectLoadingThen({
		loading: section.getByTestId("table-pending").first(),
		empty: [notHere, section.locator("[data-csv-cells]")],
		release: async () => {
			await expect(
				section.getByRole("status", { name: "Loading table" }).first(),
			).toHaveAttribute("aria-busy", "true");
			await expect.poll(() => held.length).toBeGreaterThanOrEqual(1);
			holding = false;
			for (const route of held.splice(0)) await route.continue();
		},
		result: section.locator("[data-csv-cells]").first(),
	});
	await expect(atNew(section, 2)).toBeInViewport();
	for (const side of ["old", "new"] as const) {
		await expect(
			numberAt(section, side, 2).getByRole("button"),
		).toHaveAttribute("aria-pressed", "true");
	}
	await expect(notHere).toHaveCount(0);
});
