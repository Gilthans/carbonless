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
/** Lines: 1 heading, 3 Alpha, 5 Beta, 7 Gamma, 9 Delta, 11 Omega. */
const doc = (alpha: string, beta: string) => `# Guide

Alpha ${alpha} words here.

Beta ${beta} words here.

Gamma stays the same.

Delta stays the same.

Omega stays the same.
`;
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

async function expandRendered(page: Page) {
	const section = fileSection(page, DOC);
	const expand = section.getByRole("button", { name: "Expand file" });
	const md = section.getByTestId("md-doc");
	await expect(expand.or(md).first()).toBeVisible(GIT_WAIT);
	if (await expand.isVisible()) await expand.click();
	await expect(md).toBeVisible(GIT_WAIT);
	return section;
}

/**
 * Selects the rendered text from `from` (its first character, plus
 * `skip`) to the end of `to`, in the document's `column` (side by side;
 * the document itself unified), the way a drag or a long press would.
 */
async function selectRendered(
	page: Page,
	from: string,
	to: string,
	column?: "old" | "new",
) {
	await page.evaluate(
		({ path, from, to, column }) => {
			const section = document.querySelector(`[data-path="${path}"]`);
			const md = section?.querySelector('[data-testid="md-doc"]');
			if (!md) throw new Error("no document");
			// The first `needle` from `after` on (the end: at or after the start).
			const find = (needle: string, after?: Node): [Node, number] => {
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
					const i = (t as Text).data.indexOf(needle);
					if (i >= 0) return [t, i];
				}
				throw new Error(`no text ${needle}`);
			};
			const [startNode, startAt] = find(from);
			const [endNode, endAt] = find(to, startNode);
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
		{ path: DOC, from, to, column },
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

test("side by side: a selection in the old column is on the old lines; one across both columns offers nothing", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(fixture);
	const s = await startCrb();
	await openFiles(page, s.url);
	await sideBySide(page, true);
	const section = await expandRendered(page);
	await selectRendered(page, "Alpha", "old", "old");
	await expect(bar(page)).toBeVisible();
	await action(page, "Comment").click();
	await expect(block(section, "Alpha").getByTestId("new-thread")).toContainText(
		"line 3, old",
	);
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
