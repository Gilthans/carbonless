import type { Locator, Page } from "@playwright/test";
import {
	expectNoPageOverflow,
	fileSection,
	ignoreWhitespace,
	openFiles,
	sideBySide,
} from "./files-ui";
import { expect, type Pr, type PrOptions, test } from "./fixtures";

/*
 * The since view keeps a removed line and the added line it pairs with in
 * one piece (CAR-429, CAR-442): with PS1 marked, the since view used to
 * cut each hunk along its line order (every removed line, then every added
 * one), so each pair sat in two pieces, far apart, and with "Ignore
 * whitespace" on a re-indent read as two one-sided `~` rows. The tickets'
 * two synthetic examples, unified and side by side, the switch on and off.
 */

// The engine traces both patch sets with git on a loaded machine: as
// rereview.spec.ts waits for it.
const GIT_WAIT = { timeout: 30_000 };
const text = (lines: string[]) => `${lines.join("\n")}\n`;
const FILE = "src/a.ts";

/** PS1 opened and every box ticked, PS2 pushed, the since view (PS1 → PS2) open on the file. */
async function since(
	page: Page,
	pr: (o: PrOptions) => Promise<Pr>,
	startCrb: () => Promise<{ url: string }>,
	files: { base: string[]; ps1: string[]; ps2: string[] },
	toRead: RegExp,
): Promise<Locator> {
	const p = await pr({
		base: { [FILE]: text(files.base) },
		files: [{ message: "PS1", files: { [FILE]: text(files.ps1) } }],
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	const first = fileSection(page, FILE);
	await first.getByRole("button", { name: "Expand file" }).click();
	const box = boxes(first);
	await expect(box).toHaveCount(1);
	await box.click();
	await expect(
		first.getByRole("button", { name: "Expand file" }),
	).toBeVisible();
	await expect(page.getByTestId("sync-notices")).toHaveCount(0, GIT_WAIT);
	p.moveHead({ message: "PS2", files: { [FILE]: text(files.ps2) } });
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
	await expect(page.getByTestId("to-read")).toHaveText(toRead, GIT_WAIT);
	const section = fileSection(page, FILE);
	await section.getByRole("button", { name: "Expand file" }).click();
	await expect(section.getByTestId("diff-line").first()).toBeVisible();
	return section;
}

/** The file's diff rows in order, as `old:new:ws` (unified: one side each, a `~` row maybe both). */
const rowsOf = (section: Locator) =>
	section
		.getByTestId("diff-line")
		.evaluateAll((rows) =>
			rows.map(
				(r) =>
					`${r.getAttribute("data-old-no") ?? ""}:${r.getAttribute("data-new-no") ?? ""}:${r.getAttribute("data-ws") ?? ""}`,
			),
		);

/**
 * Unified: the changed rows in order (context rows left out): a removed
 * line `3:`, an added one `:3`, a `~` row of both `3:5~`. Each piece lists
 * its removed lines, then its added ones, so a pair's lines sit in one
 * piece, never one block of removals then one of additions.
 */
async function expectChanged(section: Locator, rows: string[]) {
	await expect
		.poll(async () =>
			(await rowsOf(section)).flatMap((r) => {
				const [old, neu, ws] = r.split(":");
				if (ws === "pair") return [`${old}:${neu}~`];
				if (old && neu) return [];
				return [`${old}:${neu}`];
			}),
		)
		.toEqual(rows);
}

/** Side by side: one row holds the removed line `old` and the added line `neu`. */
const sideRow = (section: Locator, old: number, neu: number) =>
	section.locator(
		`[data-testid="diff-line"][data-old-no="${old}"][data-new-no="${neu}"]`,
	);

/** Unified: a two-sided `~` row of `old` and `neu`. */
const wsRow = (section: Locator, old: number, neu: number) =>
	section.locator(
		`[data-testid="diff-line"][data-ws="pair"][data-old-no="${old}"][data-new-no="${neu}"]`,
	);

const boxes = (section: Locator) =>
	section.getByRole("checkbox", { name: "Mark cluster reviewed" });

/**
 * "Ignore whitespace" on collapses a whitespace-only piece (the re-indent
 * read at PS1) into one row: open it, to see its `~` rows. Called right
 * after the switch goes on, when the row is new and collapsed.
 */
async function openWhitespace(section: Locator) {
	const collapsed = section.getByTestId("ws-cluster");
	await expect(collapsed).toHaveCount(1);
	await expect(collapsed).not.toHaveAttribute("data-expanded");
	await collapsed.getByRole("button", { name: /^Whitespace only/ }).click();
	await expect(collapsed).toHaveAttribute("data-expanded", "true");
}

const oneSided = (section: Locator) =>
	section.locator(
		'[data-testid="diff-line"][data-ws="old"], [data-testid="diff-line"][data-ws="new"]',
	);

test("a condition split in two since PS1, PS1 marked: the re-indented body is two-sided `~` rows, the edit reads with its replacement, unified and side by side (CAR-429)", async ({
	page,
	pr,
	startCrb,
}) => {
	const section = await since(
		page,
		pr,
		startCrb,
		{
			base: ["function g(a, b) {", "\tstart();", "\tend();", "}"],
			ps1: [
				"function g(a, b) {",
				"\tstart();",
				"\tif (a && b) {",
				"\t\tf();",
				"\t\th();",
				"\t}",
				"\tend();",
				"}",
			],
			ps2: [
				"function g(a, b) {",
				"\tstart();",
				"\tif (a) {",
				"\t\tif (b) {",
				"\t\t\tf();",
				"\t\t\th();",
				"\t\t}",
				"\t}",
				"\tend();",
				"}",
			],
		},
		// Three pieces: the edit, the re-indent, the new `}`.
		/3 to read/,
	);
	await ignoreWhitespace(page, true);
	// The re-indent read at PS1 is left out; the edit and the `}` count.
	await expect(page.getByTestId("to-read")).toHaveText(/2 to read/);
	await openWhitespace(section);
	// f() and h(): each one row with both sides, never one-sided.
	await expect(wsRow(section, 4, 5)).toBeVisible();
	await expect(wsRow(section, 5, 6)).toBeVisible();
	await expect(oneSided(section)).toHaveCount(0);
	await expectChanged(section, ["3:", ":3", ":4", "4:5~", "5:6~", ":7"]);
	await expectNoPageOverflow(page);

	await ignoreWhitespace(page, false);
	await expect(wsRow(section, 4, 5)).toHaveCount(0);
	// Three pieces, each its removed lines then its added ones.
	await expect(boxes(section)).toHaveCount(3);
	await expectChanged(section, [
		"3:",
		":3",
		":4",
		"4:",
		"5:",
		":5",
		":6",
		":7",
	]);

	await sideBySide(page, true);
	for (const [old, neu] of [
		[3, 3],
		[4, 5],
		[5, 6],
	] as const) {
		await expect(sideRow(section, old, neu)).toBeVisible();
	}
	await ignoreWhitespace(page, true);
	await openWhitespace(section);
	for (const [old, neu] of [
		[3, 3],
		[4, 5],
		[5, 6],
	] as const) {
		await expect(sideRow(section, old, neu)).toBeVisible();
	}
	await expectNoPageOverflow(page);
});

test("four lines edited around a blank line only re-indented, PS1 marked: every edit reads with its replacement, the blank one `~` row, unified and side by side (CAR-442)", async ({
	page,
	pr,
	startCrb,
}) => {
	const section = await since(
		page,
		pr,
		startCrb,
		{
			base: ["import x from 'x';", "", "export {};"],
			ps1: [
				"import x from 'x';",
				"const MAX = 10;",
				"",
				"// old note",
				"const A = new Map([",
				"]);",
				"",
				"export {};",
			],
			ps2: [
				"import x from 'x';",
				"const MAX = 50;",
				"\t",
				"// new note",
				"const B = new Set([",
				"]);",
				"",
				"export {};",
			],
		},
		// Three pieces: MAX, the blank, the note and the map.
		/3 to read/,
	);
	await ignoreWhitespace(page, true);
	await expect(page.getByTestId("to-read")).toHaveText(/2 to read/);
	await openWhitespace(section);
	await expect(wsRow(section, 3, 3)).toBeVisible();
	await expect(oneSided(section)).toHaveCount(0);
	await expectChanged(section, ["2:", ":2", "3:3~", "4:", "5:", ":4", ":5"]);
	await expectNoPageOverflow(page);

	await ignoreWhitespace(page, false);
	await expect(wsRow(section, 3, 3)).toHaveCount(0);
	await expect(boxes(section)).toHaveCount(3);
	await expectChanged(section, [
		"2:",
		":2",
		"3:",
		":3",
		"4:",
		"5:",
		":4",
		":5",
	]);

	for (const on of [true, false]) {
		await sideBySide(page, true);
		await ignoreWhitespace(page, on);
		if (on) await openWhitespace(section);
		for (const n of [2, 3, 4, 5]) {
			await expect(sideRow(section, n, n)).toBeVisible();
		}
	}
	await expectNoPageOverflow(page);
});
