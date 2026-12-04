import type { Locator, Route } from "@playwright/test";
import {
	expectNoPageOverflow,
	fileSection,
	marksReady,
	openFiles,
	progress,
	tapHeight,
	tapWidth,
} from "./files-ui";
import { expect, expectLoadingThen, test } from "./fixtures";

/*
 * The Table view (CAR-437): a .csv or .tsv opens as a table of cells over
 * Text's own rows: its clusters, boxes and threads are Text's, so a tick
 * in one is the tick in the other. Changed cells are yellow and say the
 * other side's value; cells are text, never markup; a file that can't be
 * parsed, or is too large, stays in Text with Table saying why.
 */

const CSV = "data/items.csv";
const XSS = '"<img src=x onerror=""window.__xss=1"">"';

const rows = (n: number) =>
	Array.from({ length: n }, (_, i) => `${i + 1},item${i + 1},1.00,plain`);

const BASE_ROWS = rows(24);
const BASE = `id,name,price,note\n${BASE_ROWS.join("\n")}\n`;

/** Row 1's price changed, row 9 gone, row 17's note now two lines, a row added at the end. */
const ps1Rows = () => {
	const r = [...BASE_ROWS];
	r[0] = "1,item1,1.25,plain";
	r[16] = '17,item17,1.00,"two\nlines"';
	// Only its quoting changed: the same cells.
	r[20] = '21,"item21",1.00,plain';
	r.splice(8, 1);
	r.push(`25,new,9.99,${XSS}`);
	return r;
};
const PS1 = `id,name,price,note\n${ps1Rows().join("\n")}\n`;

const fixture = {
	base: { [CSV]: BASE },
	files: [{ message: "items", files: { [CSV]: PS1 } }],
};

const GIT_WAIT = { timeout: 30_000 };

const viewButton = (section: Locator, name: string) =>
	section
		.getByRole("group", { name: "View" })
		.getByRole("button", { name, exact: true });
const shownAs = (section: Locator, renderer: string) =>
	expect(section).toHaveAttribute("data-renderer", renderer);
const line = (section: Locator, text: string) =>
	section.getByTestId("diff-line").filter({ hasText: text });
/** The box of the cluster holding a row with `text` (Table and Text alike). */
const box = (section: Locator, text: string) =>
	section
		.locator("tbody")
		.filter({
			// Relative to the tbody: a page-rooted locator.
			has: section.page().getByTestId("diff-line").filter({ hasText: text }),
		})
		.getByRole("checkbox", { name: "Mark cluster reviewed" });

test("a .csv opens as a table: changed cells yellow with the old value, removed and added rows, markup as text; a tick there is Text's tick", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(fixture);
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = fileSection(page, CSV);
	const expand = section.getByRole("button", { name: "Expand file" });
	if (await expand.isVisible()) await expand.click();
	await shownAs(section, "table");
	await expect(viewButton(section, "Table")).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	// The header row, pinned over the rows.
	const header = section.getByTestId("table-header");
	await expect(header).toBeVisible();
	await expect(header.locator("[data-csv-col]")).toHaveText([
		"id",
		"name",
		"price",
		"note",
	]);
	// Row 1: its price cell changed, saying the old value on focus.
	const added = section.locator(
		'[data-testid="diff-line"][data-kind="add"][data-new-no="2"]',
	);
	const changed = added.locator("[data-changed]");
	await expect(changed).toHaveText("1.25");
	await expect(added.locator('[data-csv-col="1"]')).toHaveText("item1");
	await expect(added.locator('[data-csv-col="1"]')).not.toHaveAttribute(
		"data-changed",
	);
	await changed.focus();
	await expect(page.locator("[role=tooltip]:visible")).toHaveText("Was: 1.00");
	if (isMobile) {
		// A finger's target, 40px, on both rows of the pair: each its own
		// (the removed row's right above the added one's never takes it).
		const removed = section
			.locator('[data-testid="diff-line"][data-kind="del"][data-old-no="2"]')
			.locator("[data-changed]");
		await expect(removed).toHaveText("1.00");
		for (const cell of [removed, changed]) {
			expect(await tapHeight(cell)).toBeGreaterThanOrEqual(40);
			expect(await tapWidth(cell)).toBeGreaterThanOrEqual(40);
		}
	}
	// Row 9, removed: its cells on a red row.
	const gone = section.locator(
		'[data-testid="diff-line"][data-kind="del"][data-old-no="10"]',
	);
	await expect(gone.locator("[data-csv-col]")).toHaveText([
		"9",
		"item9",
		"1.00",
		"plain",
	]);
	// Row 17's note, two lines: the second line is the note's rest, in its column.
	const rest = line(section, "lines").locator('[data-csv-col="3"]');
	await expect(rest).toHaveText("lines");
	await expect(rest).toHaveAttribute("data-cont", "");
	// Row 21's change is only its quotes: same cells, so both rows show
	// their text, its word marks and all, never two identical rows.
	for (const [kind, attr] of [
		["add", "data-new-no"],
		["del", "data-old-no"],
	] as const) {
		const row = section.locator(
			`[data-testid="diff-line"][data-kind="${kind}"][${attr}="22"]`,
		);
		await expect(row.locator("[data-csv-raw]")).toHaveCount(1);
		await expect(row.locator("[data-csv-cells]")).toHaveCount(0);
	}
	await expect(
		section.locator(
			'[data-testid="diff-line"][data-kind="add"][data-new-no="22"]',
		),
	).toContainText('21,"item21",1.00,plain');
	// The added row's markup is its text.
	const xss = line(section, "new").locator('[data-csv-col="3"]');
	await expect(xss).toHaveText('<img src=x onerror="window.__xss=1">');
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

test("a wide table scrolls in its own box, the header following it, never the page", async ({
	page,
	pr,
	startCrb,
}) => {
	const cols = Array.from({ length: 14 }, (_, i) => `column_${i}`);
	const wide = (v: string) => cols.map((c) => `${c}_${v}`).join(",");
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
	const section = fileSection(page, CSV);
	const expand = section.getByRole("button", { name: "Expand file" });
	if (await expand.isVisible()) await expand.click();
	await shownAs(section, "table");
	const header = section.getByTestId("table-header");
	const cell = line(section, "column_13_b").locator('[data-csv-col="13"]');
	await expect(cell).toBeAttached();
	await expectNoPageOverflow(page);
	// Scrolled sideways to the last column: the header's column over it.
	await cell.scrollIntoViewIfNeeded();
	const headCell = header.locator('[data-csv-col="13"]');
	await expect
		.poll(async () => {
			const a = await cell.boundingBox();
			const b = await headCell.boundingBox();
			return a && b ? Math.round(Math.abs(a.x - b.x)) : -1;
		})
		.toBeLessThanOrEqual(1);
	await expect(headCell).toBeInViewport();
	// The row numbers stay in view.
	await expect(
		line(section, "column_13_b").locator('td[data-testid="new"]'),
	).toBeInViewport();
	await expectNoPageOverflow(page);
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
	const section = fileSection(page, CSV);
	const expand = section.getByRole("button", { name: "Expand file" });
	if (await expand.isVisible()) await expand.click();
	await shownAs(section, "table");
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
	const since = fileSection(page, CSV);
	const sinceExpand = since.getByRole("button", { name: "Expand file" });
	if (await sinceExpand.isVisible()) await sinceExpand.click();
	await shownAs(since, "table");
	const changed = since.locator(
		'[data-testid="diff-line"][data-kind="add"] [data-changed]',
	);
	await expect(changed).toHaveText(["1.50", "2.00"], GIT_WAIT);
	await changed.first().focus();
	await expect(page.locator("[role=tooltip]:visible")).toHaveText("Was: 1.25");
	await expect(since.getByTestId("table-header")).toBeVisible();
	await marksReady(page, since);
	await box(since, "1.50").click();
	await expect(box(since, "1.50")).toBeChecked();
	await expect(page.getByTestId("sync-notices")).toHaveCount(0, GIT_WAIT);
	await viewButton(since, "Text").click();
	await shownAs(since, "text");
	await expect(box(since, "1,item1,1.50")).toBeChecked();
	await expectNoPageOverflow(page);
});
