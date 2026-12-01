import { readFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import {
	expectNoPageOverflow,
	fileSection,
	marksReady,
	openFiles,
	progress,
	sideBySide,
} from "./files-ui";
import { expect, type Pr, test } from "./fixtures";

/*
 * Selecting text in the Rendered view of a Markdown file (CAR-356,
 * docs/superpowers/specs/2026-11-30-rendered-selection-design.md): the
 * same selection bar as the Text view, its span the source lines of the
 * blocks the selection touches, on its side. A phone can't script a
 * native long-press: a programmatic selection and the pointer events the
 * bar listens to, as the Text view's bar tests do.
 */

const DOC = "docs/guide.md";
/**
 * Lines: 1 heading, 3 Alpha, 5 Beta, 7 Gamma, 9 Delta, 11 Omega, 13–14
 * Kappa (a paragraph of two lines); without Delta, 9 Omega, 11–12 Kappa.
 */
const doc = (
	alpha: string,
	beta: string,
	more: { kappa?: string; delta?: boolean } = {},
) =>
	[
		"# Guide",
		"",
		`Alpha ${alpha} words here.`,
		"",
		`Beta ${beta} words here.`,
		"",
		"Gamma stays the same.",
		"",
		...(more.delta === false ? [] : ["Delta stays the same.", ""]),
		"Omega stays the same.",
		"",
		`Kappa ${more.kappa ?? "one"}`,
		"Kappa two.",
		"",
	].join("\n");
const fixture = {
	base: { [DOC]: doc("old", "old") },
	files: [{ message: "docs", files: { [DOC]: doc("new", "new") } }],
};

const GIT_WAIT = { timeout: 30_000 };

const bar = (page: Page) => page.getByTestId("selection-bar");
const action = (page: Page, name: string) =>
	bar(page).getByRole("button", { name, exact: true });
const block = (section: Locator, text: string) =>
	section.getByTestId("md-block").filter({ hasText: text });
const glossary = (page: Page) =>
	page
		.getByRole("complementary", { name: "Glossary" })
		.or(page.getByRole("dialog", { name: "Glossary" }));

async function openRendered(page: Page, url: string) {
	await openFiles(page, url);
	return expandRendered(page);
}

async function expandRendered(page: Page, path = DOC) {
	const section = fileSection(page, path);
	const expand = section.getByRole("button", { name: "Expand file" });
	const md = section.getByTestId("md-doc");
	await expect(expand.or(md).first()).toBeVisible(GIT_WAIT);
	if (await expand.isVisible()) await expand.click();
	await expect(md).toBeVisible(GIT_WAIT);
	// Unchanged blocks folded: open, so their text can be selected.
	const folds = section.getByTestId("md-fold");
	while ((await folds.count()) > 0) await folds.first().click();
	return section;
}

/**
 * Selects the rendered text from `from` (its first character) to the end
 * of the first `to` after it, in the document's `column` (side by side;
 * the document itself unified), the way a drag or a long press would.
 */
async function selectRendered(
	page: Page,
	from: string,
	to: string,
	column?: "old" | "new",
	path = DOC,
) {
	await page.evaluate(
		({ path, from, to, column }) => {
			const section = document.querySelector(`[data-path="${path}"]`);
			const md = section?.querySelector('[data-testid="md-doc"]');
			if (!md) throw new Error("no document");
			// The first `needle` from `after`'s offset `at` on: the end is
			// never before the start.
			const find = (needle: string, after?: Node, at = 0): [Node, number] => {
				const walker = document.createTreeWalker(md, NodeFilter.SHOW_TEXT);
				let on = after === undefined;
				for (let t = walker.nextNode(); t; t = walker.nextNode()) {
					if (t === after) on = true;
					if (!on) continue;
					const el = t.parentElement;
					if (!el?.closest(".md-content")) continue;
					if (
						column &&
						el.closest("[data-col]")?.getAttribute("data-col") !== column
					) {
						continue;
					}
					const i = (t as Text).data.indexOf(needle, t === after ? at : 0);
					if (i >= 0) return [t, i];
				}
				throw new Error(`no text ${needle}`);
			};
			const [startNode, startAt] = find(from);
			const [endNode, endAt] = find(to, startNode, startAt);
			// On screen, as a reader's selection is: the bar goes by it.
			startNode.parentElement?.scrollIntoView({ block: "center" });
			(document.activeElement as HTMLElement | null)?.blur();
			const pointerType = navigator.maxTouchPoints > 0 ? "touch" : "mouse";
			document.dispatchEvent(
				new PointerEvent("pointerdown", { bubbles: true, pointerType }),
			);
			const range = document.createRange();
			range.setStart(startNode, startAt);
			range.setEnd(endNode, endAt + to.length);
			const selection = document.getSelection();
			selection?.removeAllRanges();
			selection?.addRange(range);
			document.dispatchEvent(
				new PointerEvent("pointerup", { bubbles: true, pointerType }),
			);
		},
		{ path, from, to, column },
	);
}

/** The GitHub threads the fake holds: where each was posted. */
const postedThreads = (p: Pr) =>
	(
		(
			JSON.parse(readFileSync(p.scenarioPath, "utf8")) as {
				prs: Record<
					number,
					{
						graphql?: {
							reviewThreads?: {
								originalLine: number | null;
								originalStartLine: number | null;
								startDiffSide: string | null;
								diffSide: string;
								first: { nodes: { originalCommit: { oid: string } }[] };
								comments: { nodes: { body: string }[] };
							}[];
						};
					}
				>;
			}
		).prs[p.number]?.graphql?.reviewThreads ?? []
	).map((t) => ({
		startLine: t.originalStartLine,
		startSide: t.startDiffSide,
		line: t.originalLine,
		side: t.diffSide,
		commit: t.first.nodes[0]?.originalCommit.oid,
		body: t.comments.nodes[0]?.body ?? "",
	}));

/** Comments `body` on what is selected: the composer under `under`, on `where`. */
async function commentOnSelection(
	page: Page,
	section: Locator,
	under: string,
	where: string,
	body: string,
) {
	await expect(action(page, "Comment")).not.toHaveAttribute("aria-disabled");
	await action(page, "Comment").click();
	const composer = block(section, under).getByTestId("new-thread");
	await expect(composer).toContainText(where);
	await composer.getByRole("textbox", { name: "Comment" }).fill(body);
	await composer.getByRole("button", { name: "Comment" }).click();
	await expect(block(section, under).getByTestId("new-thread")).toHaveCount(0);
	await expect(
		block(section, under).getByTestId("files-thread").filter({ hasText: body }),
	).toBeVisible(GIT_WAIT);
}

test("select a word in a rendered paragraph, Glossary, Add: its underline shows in Rendered", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(fixture);
	const s = await startCrb();
	const section = await openRendered(page, s.url);
	await selectRendered(page, "Gamma", "Gamma");
	await expect(bar(page)).toBeVisible();
	// The Text view's three actions.
	for (const name of ["Comment", "Ask agent", "Glossary"]) {
		await expect(action(page, name)).toBeVisible();
	}
	const book = action(page, "Glossary");
	await expect(book).not.toHaveAttribute("aria-disabled");
	if (isMobile) await book.tap();
	else await page.keyboard.press("g");
	const add = glossary(page).getByTestId("glossary-add");
	await expect(add.getByRole("textbox", { name: "Term" })).toHaveValue("Gamma");
	await add
		.getByRole("textbox", { name: "Definition" })
		.fill("The third letter.");
	await add.getByRole("button", { name: "Add" }).click();
	await expect(glossary(page).getByTestId("glossary-title")).toHaveText(
		"Gamma",
	);
	await glossary(page).getByRole("button", { name: "Close" }).click();
	await expect(glossary(page)).toHaveCount(0);
	await expect(
		block(section, "Gamma").locator(".md-content [data-glossary]"),
	).toHaveText(["Gamma"]);
	// A selection over the underlined term still selects, and still offers it.
	await selectRendered(page, "Gamma", "same");
	await expect(bar(page)).toBeVisible();
	await expect(action(page, "Comment")).toBeVisible();
	// Many words of one line are still a name: more than one block isn't.
	await selectRendered(page, "Gamma", "Delta");
	await expect(action(page, "Glossary")).toHaveAttribute(
		"aria-disabled",
		"true",
	);
	await expectNoPageOverflow(page);
});

test("select across two changed blocks, Comment: the composer opens on their lines and posts there", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(fixture);
	const s = await startCrb();
	const section = await openRendered(page, s.url);
	await selectRendered(page, "Alpha", "Beta");
	await expect(bar(page)).toBeVisible();
	await commentOnSelection(
		page,
		section,
		"Beta",
		"lines 3–5, new",
		"Both of these?",
	);
	expect(postedThreads(p)).toEqual([
		expect.objectContaining({
			startLine: 3,
			line: 5,
			side: "RIGHT",
			commit: p.head(),
			body: expect.stringContaining("Both of these?"),
		}),
	]);
});

test("an unchanged block: Comment is off with its reason, Ask agent opens a conversation under it", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(fixture);
	const s = await startCrb();
	const section = await openRendered(page, s.url);
	await selectRendered(page, "Omega", "same");
	await expect(bar(page)).toBeVisible();
	const comment = action(page, "Comment");
	await expect(comment).toHaveAttribute("aria-disabled", "true");
	await expect(comment).toHaveAccessibleDescription(
		"GitHub only takes comments on lines in the diff",
	);
	const ask = action(page, "Ask agent");
	await expect(ask).not.toHaveAttribute("aria-disabled");
	if (isMobile) await ask.tap();
	else await ask.click();
	const composer = block(section, "Omega").getByTestId("agent-composer");
	await expect(composer).toBeVisible();
	await expect(
		composer.getByRole("textbox", { name: "Ask your agent" }),
	).toBeVisible();
	await expectNoPageOverflow(page);
});

test("side by side: a selection in the old column posts on the old lines, the bar by its text; one across both columns offers nothing", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await pr(fixture);
	const s = await startCrb();
	await openFiles(page, s.url);
	await sideBySide(page, true);
	const section = await expandRendered(page);
	if (!isMobile) {
		// From Alpha's old text to its row's end: the row's new column is in
		// the range too, but the bar stays by the old text.
		await page.evaluate((path) => {
			const md = document.querySelector(
				`[data-path="${path}"] [data-testid="md-doc"]`,
			) as Element;
			const row = [...md.children].find((r) =>
				r.textContent?.includes("Alpha"),
			) as Element;
			const old = row.querySelector('[data-col="old"] .md-content p');
			const walker = document.createTreeWalker(
				old as Node,
				NodeFilter.SHOW_TEXT,
			);
			const text = walker.nextNode() as Text;
			document.dispatchEvent(
				new PointerEvent("pointerdown", {
					bubbles: true,
					pointerType: "mouse",
				}),
			);
			const range = document.createRange();
			range.setStart(text, 0);
			range.setEnd(md, [...md.childNodes].indexOf(row) + 1);
			getSelection()?.removeAllRanges();
			getSelection()?.addRange(range);
			document.dispatchEvent(
				new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse" }),
			);
		}, DOC);
		await expect(bar(page)).toBeVisible();
		const newCol = await block(section, "Alpha")
			.locator('.md-body[data-col="new"]')
			.boundingBox();
		await expect
			.poll(async () => {
				const b = await bar(page).boundingBox();
				return b ? b.x + b.width / 2 : Number.POSITIVE_INFINITY;
			})
			.toBeLessThan(newCol?.x ?? 0);
		await page.evaluate(() => document.getSelection()?.removeAllRanges());
		await expect(bar(page)).toHaveCount(0);
	}
	await selectRendered(page, "Alpha", "old", "old");
	await expect(bar(page)).toBeVisible();
	await commentOnSelection(page, section, "Alpha", "line 3, old", "Why old?");
	expect(postedThreads(p)).toEqual([
		expect.objectContaining({
			line: 3,
			side: "LEFT",
			commit: p.head(),
			body: expect.stringContaining("Why old?"),
		}),
	]);
	// From the old column into the new one: no bar.
	await page.evaluate(() => document.getSelection()?.removeAllRanges());
	await expect(bar(page)).toHaveCount(0);
	await page.evaluate((path) => {
		const md = document.querySelector(
			`[data-path="${path}"] [data-testid="md-doc"]`,
		);
		const text = (col: string, needle: string): [Node, number] => {
			const walker = document.createTreeWalker(
				md as Node,
				NodeFilter.SHOW_TEXT,
			);
			for (let t = walker.nextNode(); t; t = walker.nextNode()) {
				const el = t.parentElement;
				if (el?.closest("[data-col]")?.getAttribute("data-col") !== col) {
					continue;
				}
				const i = (t as Text).data.indexOf(needle);
				if (i >= 0 && el.closest(".md-content")) return [t, i];
			}
			throw new Error("no text");
		};
		const pointerType = navigator.maxTouchPoints > 0 ? "touch" : "mouse";
		document.dispatchEvent(
			new PointerEvent("pointerdown", { bubbles: true, pointerType }),
		);
		const range = document.createRange();
		range.setStart(...text("old", "Beta"));
		range.setEnd(...text("new", "Gamma"));
		getSelection()?.removeAllRanges();
		getSelection()?.addRange(range);
		document.dispatchEvent(
			new PointerEvent("pointerup", { bubbles: true, pointerType }),
		);
	}, DOC);
	await expect(page.evaluate(() => getSelection()?.isCollapsed)).resolves.toBe(
		false,
	);
	await expect(bar(page)).toHaveCount(0);
});

test("the since view: a selection across two changed blocks comments on the head's lines", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(fixture);
	const s = await startCrb();
	await openFiles(page, s.url);
	let section = await expandRendered(page);
	await marksReady(page, section);
	await section
		.getByRole("button", { name: "Mark remaining reviewed" })
		.click();
	await expect(progress(page)).toHaveAttribute("aria-valuenow", "100");
	await expect(page.getByTestId("sync-notices")).toHaveCount(0, GIT_WAIT);
	p.moveHead({ message: "rework", files: { [DOC]: doc("newer", "newer") } });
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
	section = await expandRendered(page);
	await expect(block(section, "newer").first()).toBeVisible();
	await selectRendered(page, "Alpha", "Beta");
	await expect(bar(page)).toBeVisible();
	await expect(action(page, "Ask agent")).not.toHaveAttribute("aria-disabled");
	await commentOnSelection(
		page,
		section,
		"Beta",
		"lines 3–5, new",
		"And since?",
	);
	expect(postedThreads(p)).toEqual([
		expect.objectContaining({
			startLine: 3,
			line: 5,
			side: "RIGHT",
			commit: p.head(),
			body: expect.stringContaining("And since?"),
		}),
	]);
});

test("the since view's old side: a removed block posts on its base line, a block's unchanged line on the head's", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(fixture);
	const s = await startCrb();
	await openFiles(page, s.url);
	let section = await expandRendered(page);
	await marksReady(page, section);
	await section
		.getByRole("button", { name: "Mark remaining reviewed" })
		.click();
	await expect(progress(page)).toHaveAttribute("aria-valuenow", "100");
	await expect(page.getByTestId("sync-notices")).toHaveCount(0, GIT_WAIT);
	// Since PS1: Delta removed, Kappa's first line reworded.
	p.moveHead({
		message: "rework",
		files: { [DOC]: doc("new", "new", { kappa: "uno", delta: false }) },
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
	await sideBySide(page, true);
	section = await expandRendered(page);
	await expect(block(section, "uno")).toBeVisible();
	// Delta: PS1's line 9, the base's 9 too (CAR-217).
	await selectRendered(page, "Delta", "same", "old");
	await expect(bar(page)).toBeVisible();
	await commentOnSelection(page, section, "Delta", "old", "Why gone?");
	// Kappa's old lines: 13 removed (the base's 13), 14 unchanged (the
	// head's 12).
	await selectRendered(page, "Kappa", "two.", "old");
	await expect(bar(page)).toBeVisible();
	await commentOnSelection(page, section, "Kappa", "old 13", "Why uno?");
	expect(postedThreads(p)).toEqual([
		expect.objectContaining({
			line: 9,
			side: "LEFT",
			commit: p.head(),
			body: expect.stringContaining("Why gone?"),
		}),
		expect.objectContaining({
			startLine: 13,
			startSide: "LEFT",
			line: 12,
			side: "RIGHT",
			commit: p.head(),
			body: expect.stringContaining("Why uno?"),
		}),
	]);
});

/** A paragraph hard-wrapped over 10 lines (3–12), its 6th (line 8) changed. */
const WRAP = "docs/wrap.md";
const wrapped = (word: string) =>
	[
		"# Wrap",
		"",
		...Array.from({ length: 10 }, (_, i) =>
			i === 5 ? `Line ${i} says ${word}.` : `Line ${i} of the paragraph.`,
		),
		"",
	].join("\n");

test("a long paragraph changed in its middle: a selection in it comments on its lines in GitHub's diff", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr({
		base: { [WRAP]: wrapped("old") },
		files: [{ message: "wrap", files: { [WRAP]: wrapped("new") } }],
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	const section = await expandRendered(page, WRAP);
	await selectRendered(page, "Line 0", "paragraph", undefined, WRAP);
	await expect(bar(page)).toBeVisible();
	// The hunk: line 8 and 3 lines around it.
	await commentOnSelection(
		page,
		section,
		"Line 0",
		"lines 5–11, new",
		"Rewrap?",
	);
	expect(postedThreads(p)).toEqual([
		expect.objectContaining({
			startLine: 5,
			line: 11,
			side: "RIGHT",
			commit: p.head(),
			body: expect.stringContaining("Rewrap?"),
		}),
	]);
});
