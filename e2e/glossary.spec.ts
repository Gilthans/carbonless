import type { Locator, Page } from "@playwright/test";
import { AGENT_POLL_MS } from "../src/shared/agent";
import type { GlossaryEntry } from "../src/shared/glossary";
import { expect, test } from "./agent-ui";
import {
	expectNoPageOverflow,
	fileSection,
	marksReady,
	openFiles,
	progress,
	sideBySide,
	tapHeight,
	tapWidth,
} from "./files-ui";
import { installClock, type PrOptions } from "./fixtures";

/*
 * The reviewer's personal glossary (CAR-335,
 * docs/superpowers/specs/2026-11-29-glossary-design.md): terms underlined
 * in the code with a card on hover or tap, the glossary panel opened from
 * the selection's book icon, the agent's entries arriving without a reload.
 */

const WORKER = "src/enrich/worker.ts";
const ADDED = [
	"// An enricher never writes a Role it didn't read.",
	"export class EnrichmentWorker {",
	"  constructor(private roleMap: RoleMap, private queue: IngestQueue) {}",
	"  async enrich(e: Entity) {",
	"    const roles = this.roleMapCache.get(e.tenant);",
	"    return { ...e, roles, bitmap: 0 };",
	"  }",
	"}",
];
const BASE = ["export const version = 1;", ""];
const fixture: PrOptions = {
	base: { [WORKER]: `${BASE.join("\n")}\n` },
	files: [
		{
			message: "Enrichment worker",
			files: { [WORKER]: `${[...BASE, ...ADDED].join("\n")}\n` },
		},
	],
};
/** New line numbers of ADDED's lines. */
const LINE = (i: number) => BASE.length + 1 + i;

type Seed = Omit<GlossaryEntry, "id" | "by" | "books"> & { id?: string };
const SEED: Seed[] = [
	{
		term: "EnrichmentWorker",
		synonyms: ["enricher"],
		definition:
			"Pulls raw **Entities** off the ingest queue and attaches Roles from the RoleMap. Started by `startWorkers()`.",
	},
	{ term: "Entity", synonyms: [], definition: "One customer record." },
	{ term: "Role", synonyms: [], definition: "A permission bundle." },
	{ term: "RoleMap", synonyms: [], definition: "Tenant → Role lookup." },
	{ term: "map", synonyms: [], definition: "Never inside bitmap." },
];

/** `/api/r/<id>/<path>` of the review at `url`, with its key. */
function api(url: string, path: string): string {
	const u = new URL(url);
	const id = /^\/r\/([^/]+)/.exec(u.pathname)?.[1];
	if (!id) throw new Error(`Not a review link: ${url}`);
	const key = u.searchParams.get("key");
	return `${u.origin}/api/r/${id}/${path}${key ? `?${new URLSearchParams({ key })}` : ""}`;
}

/** Defines `seed` through the glossary route, as the panel's Add does. */
async function define(url: string, seed: Seed): Promise<GlossaryEntry> {
	const res = await fetch(api(url, "glossary"), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			...seed,
			clientId: `e2e-${Math.random().toString(36).slice(2)}`,
		}),
	});
	if (!res.ok)
		throw new Error(`define answered ${res.status}: ${await res.text()}`);
	return (await res.json()) as GlossaryEntry;
}

async function seed(url: string): Promise<Record<string, string>> {
	const ids: Record<string, string> = {};
	for (const s of SEED) ids[s.term] = (await define(url, s)).id;
	return ids;
}

const row = (section: Locator, n: number) =>
	section.locator(`tr[data-testid="diff-line"][data-new-no="${n}"]`);

/** A line's underlined runs: [entry id, text], touching runs of one entry joined. */
async function underlines(line: Locator): Promise<[string, string][]> {
	const code = line.locator('[data-code-cell][data-side="RIGHT"] [data-code]');
	await expect(code.locator("[data-glossary]").first()).toBeVisible();
	return code.evaluate((el) => {
		const out: [string, string][] = [];
		let last: Element | null = null;
		for (const g of el.querySelectorAll<HTMLElement>("[data-glossary]")) {
			const prev = out.at(-1);
			let between = "x";
			if (last) {
				const r = document.createRange();
				r.setStartAfter(last);
				r.setEndBefore(g);
				between = r.toString();
			}
			// One match cut into runs by syntax tokens: nothing between them.
			if (prev && prev[0] === g.dataset.glossary && between === "")
				prev[1] += g.textContent ?? "";
			else out.push([g.dataset.glossary ?? "", g.textContent ?? ""]);
			last = g;
		}
		return out;
	});
}

async function openWorker(page: Page, url: string) {
	await openFiles(page, url);
	return expanded(fileSection(page, WORKER));
}

/** The file's section with its lines shown: opened when it came collapsed. */
async function expanded(section: Locator, wait = {}) {
	const expand = section.getByRole("button", { name: "Expand file" });
	const line = section.getByTestId("diff-line").first();
	// Collapsed or open: known only once the section has drawn one of them.
	await expect(expand.or(line).first()).toBeVisible(wait);
	if (await expand.isVisible()) await expand.click();
	await expect(line).toBeVisible(wait);
	return section;
}

/**
 * The new head's read and the since view's engine run git: on a loaded
 * machine they pass the expects' 10 s (rereview.spec.ts's GIT_WAIT).
 */
const GIT_WAIT = { timeout: 30_000 };

/** A truncating row's text: one line box, its text cut (an ellipsis), never wrapped. */
async function expectOneRow(el: Locator) {
	await expect(el).toBeVisible();
	const box = await el.evaluate((node) => {
		const style = getComputedStyle(node);
		return {
			cut: node.scrollWidth > node.clientWidth,
			height: node.getBoundingClientRect().height,
			line: Number.parseFloat(style.lineHeight),
		};
	});
	expect(box.cut).toBe(true);
	expect(box.height).toBeLessThan(box.line * 1.5);
}

const card = (page: Page) => page.getByTestId("glossary-card");

/** A term's first underlined run on new line `n`. */
const term = (section: Locator, n: number, text: string) =>
	row(section, n)
		.locator('[data-code-cell][data-side="RIGHT"] [data-glossary]')
		.filter({ hasText: text })
		.first();

test("terms underline in unified and side by side, the longest match first and never inside a word", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(fixture);
	const s = await startCrb();
	const ids = await seed(s.url);
	const section = await openWorker(page, s.url);
	const check = async () => {
		expect(await underlines(row(section, LINE(0)))).toEqual([
			[ids.EnrichmentWorker, "enricher"],
			[ids.Role, "Role"],
		]);
		expect(await underlines(row(section, LINE(1)))).toEqual([
			[ids.EnrichmentWorker, "EnrichmentWorker"],
		]);
		// roleMap and RoleMap are RoleMap's (longer than Role, than map).
		expect(await underlines(row(section, LINE(2)))).toEqual([
			[ids.RoleMap, "roleMap"],
			[ids.RoleMap, "RoleMap"],
		]);
		// roleMapCache: only roleMap; roles: Role's plural; bitmap: nothing.
		expect(await underlines(row(section, LINE(4)))).toEqual([
			[ids.Role, "roles"],
			[ids.RoleMap, "roleMap"],
		]);
		expect(await underlines(row(section, LINE(5)))).toEqual([
			[ids.Role, "roles"],
		]);
	};
	await check();
	await sideBySide(page, true);
	await expect(
		section.locator('table[data-view="side-by-side"]'),
	).toBeVisible();
	await check();
	await expectNoPageOverflow(page);
});

test("the card: hover opens it after a rest, a link moves it to that entry and back returns; Escape closes it", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	test.skip(isMobile, "hover is a mouse's; the phone's tap has its own test");
	await installClock(page);
	await pr(fixture);
	const s = await startCrb();
	await seed(s.url);
	const section = await openWorker(page, s.url);
	const worker = term(section, LINE(1), "EnrichmentWorker");
	await expect(worker).toBeVisible();
	// The clock held: a hover slow to land (a loaded machine) can't let the
	// rest pass before "no card yet" is seen.
	await page.clock.pauseAt(Date.now() + 1000);
	await worker.hover();
	await expect(card(page)).toHaveCount(0);
	await page.clock.fastForward(300);
	await expect(card(page)).toBeVisible();
	await expect(card(page).getByTestId("glossary-card-term")).toHaveText(
		"EnrichmentWorker",
	);
	await expect(card(page).getByTestId("glossary-card-synonyms")).toHaveText(
		"also enricher",
	);
	// Inline code, never a link; the other entries' terms, links.
	await expect(card(page).locator("code")).toHaveText("startWorkers()");
	await expect(card(page).locator("[data-glossary-link]")).toHaveText([
		"Entities",
		"Roles",
		"RoleMap",
	]);
	// Moving into the card keeps it.
	await card(page).hover();
	await page.clock.fastForward(1000);
	await expect(card(page)).toBeVisible();
	// A term inside Markdown's bold is a link too (CAR-357).
	const entities = card(page).locator("strong [data-glossary-link]");
	await expect(entities).toHaveText("Entities");
	await entities.click();
	await expect(card(page).getByTestId("glossary-card-term")).toHaveText(
		"Entity",
	);
	await card(page).getByRole("button", { name: "Back" }).click();
	await expect(card(page).getByTestId("glossary-card-term")).toHaveText(
		"EnrichmentWorker",
	);
	await card(page).getByRole("button", { name: "RoleMap" }).click();
	await expect(card(page).getByTestId("glossary-card-term")).toHaveText(
		"RoleMap",
	);
	await card(page).getByRole("button", { name: "Back" }).click();
	await expect(card(page).getByTestId("glossary-card-term")).toHaveText(
		"EnrichmentWorker",
	);
	await page.keyboard.press("Escape");
	await expect(card(page)).toHaveCount(0);
	// Leaving the term before the rest: no card.
	await worker.hover();
	await page.clock.fastForward(100);
	await page.mouse.move(0, 0);
	await page.clock.fastForward(1000);
	await expect(card(page)).toHaveCount(0);
});

test("a tap opens the card (a bottom sheet on a phone); a selection made across a term never opens it", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(fixture);
	const s = await startCrb();
	await seed(s.url);
	const section = await openWorker(page, s.url);
	const role = term(section, LINE(0), "Role");
	if (isMobile) await role.tap();
	else await role.click();
	await expect(card(page)).toBeVisible();
	await expect(card(page)).toHaveAttribute(
		"data-mode",
		isMobile ? "sheet" : "popover",
	);
	await expect(card(page).getByTestId("glossary-card-term")).toHaveText("Role");
	for (const name of ["Edit", "Open in glossary"]) {
		expect(
			await tapHeight(card(page).getByRole("button", { name })),
		).toBeGreaterThanOrEqual(40);
	}
	await expectNoPageOverflow(page);
	if (isMobile) await card(page).getByRole("button", { name: "Close" }).tap();
	else await page.keyboard.press("Escape");
	await expect(card(page)).toHaveCount(0);
	// The same term again (a later tap is no double tap): the card again.
	if (isMobile) await role.tap();
	else await role.click();
	await expect(card(page)).toBeVisible();
	if (isMobile) await card(page).getByRole("button", { name: "Close" }).tap();
	else await page.keyboard.press("Escape");
	await expect(card(page)).toHaveCount(0);
	if (isMobile) return;
	// A drag over the term selects it: no card.
	const box = await term(section, LINE(1), "EnrichmentWorker").boundingBox();
	if (!box) throw new Error("no term");
	await page.mouse.move(box.x + 2, box.y + box.height / 2);
	await page.mouse.down();
	await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, {
		steps: 4,
	});
	await page.mouse.up();
	await expect(page.getByTestId("selection-bar")).toBeVisible();
	await expect(card(page)).toHaveCount(0);
});

test("the since view underlines and takes the Glossary action; so does an earlier patch set's read-only view", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await pr(fixture);
	const s = await startCrb();
	const ids = await seed(s.url);
	const section = await openWorker(page, s.url);
	await marksReady(page, section);
	const boxes = section.getByRole("checkbox", {
		name: "Mark cluster reviewed",
	});
	const n = await boxes.count();
	for (let i = 0; i < n; i++) await boxes.nth(i).click();
	await expect(progress(page)).toHaveAttribute("aria-valuenow", "100");
	await expect(page.getByTestId("sync-notices")).toHaveCount(0);
	p.moveHead({
		message: "rework",
		files: {
			[WORKER]: `${[...BASE, ...ADDED.slice(0, 7), "  stop(e: Entity) {}", "}"].join("\n")}\n`,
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
	await expect(page).toHaveURL(/head=[0-9a-f]{40}/);
	const since = await expanded(fileSection(page, WORKER), GIT_WAIT);
	const added = since
		.getByTestId("diff-line")
		.filter({ hasText: "stop(e: Entity)" })
		.first();
	await expect(added).toBeVisible(GIT_WAIT);
	await expect(
		added.locator("[data-glossary]").filter({ hasText: "Entity" }),
	).toHaveAttribute("data-glossary", ids.Entity as string);
	// The action there: "  stop(e: Entity) {}", stop is 2–6.
	const stopLine = Number(await added.getAttribute("data-new-no"));
	await select(page, stopLine, 2, 6);
	await glossaryAction(page, isMobile);
	await expect(glossary(page).getByTestId("glossary-selection")).toHaveText(
		"stop",
	);
	await expect(
		glossary(page).getByTestId("glossary-add").getByRole("textbox", {
			name: "Term",
		}),
	).toHaveValue("stop");
	await glossary(page).getByRole("button", { name: "Close" }).click();
	await expect(glossary(page)).toHaveCount(0);
	// A mark on the head starts PS2: PS1 is an earlier patch set, read-only.
	const box = since
		.getByRole("checkbox", { name: "Mark cluster reviewed" })
		.first();
	await box.click();
	// The file's only cluster: marked, the file folds; PS2 starts.
	await expect(page).toHaveURL(/ps=2/, GIT_WAIT);
	await page.keyboard.press("Control+[");
	await expect(page).toHaveURL(/ps=1/);
	await expect(page.getByTestId("read-only-note")).toContainText(
		"PS1 · as reviewed · read-only",
	);
	await expanded(fileSection(page, WORKER));
	// "export class EnrichmentWorker {": the name is 13–29.
	await select(page, LINE(1), 13, 29);
	await expect(
		bar(page).getByRole("button", { name: "Comment" }),
	).toHaveAttribute("aria-disabled", "true");
	await glossaryAction(page, isMobile);
	await expect(glossary(page).getByTestId("glossary-already")).toBeVisible();
	await expect(glossary(page).getByTestId("glossary-title")).toHaveText(
		"EnrichmentWorker",
	);
});

const glossary = (page: Page) =>
	page
		.getByRole("complementary", { name: "Glossary" })
		.or(page.getByRole("dialog", { name: "Glossary" }));
const bar = (page: Page) => page.getByTestId("selection-bar");
const book = (page: Page) =>
	bar(page).getByRole("button", { name: "Glossary" });

/** Opens the glossary on what is selected: `g` on a desktop, the book on a phone. */
async function glossaryAction(page: Page, isMobile: boolean) {
	await expect(book(page)).not.toHaveAttribute("aria-disabled");
	if (isMobile) await book(page).tap();
	else await page.keyboard.press("g");
	await expect(glossary(page)).toBeVisible();
}

/** Selects from new line `a`'s column `from` to new line `b`'s column `to`. */
async function selectAcross(
	page: Page,
	a: number,
	from: number,
	b: number,
	to: number,
) {
	// The highlighting replaces a line's text nodes when it arrives (late on
	// a loaded machine), which would drop a selection made before it: both
	// ends' lines show a colored token first (every line of ADDED has one).
	for (const n of new Set([a, b])) {
		await page
			.locator(
				`[data-path="${WORKER}"] tr[data-new-no="${n}"] > [data-code-cell][data-side="RIGHT"] [data-code] span[style]`,
			)
			.first()
			.waitFor();
	}
	await page.evaluate(
		({ path, a, from, b, to }) => {
			const code = (n: number) =>
				document.querySelector(
					`[data-path="${path}"] tr[data-new-no="${n}"] > [data-code-cell][data-side="RIGHT"] [data-code]`,
				);
			const at = (el: Element, col: number): [Node, number] => {
				const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
				let left = col;
				for (let t = walker.nextNode(); t; t = walker.nextNode()) {
					const len = (t as Text).data.length;
					if (left <= len) return [t, left];
					left -= len;
				}
				throw new Error("past the line");
			};
			const start = code(a);
			const end = code(b);
			if (!start || !end) throw new Error("no line");
			const pointerType = navigator.maxTouchPoints > 0 ? "touch" : "mouse";
			document.dispatchEvent(
				new PointerEvent("pointerdown", { bubbles: true, pointerType }),
			);
			const range = document.createRange();
			range.setStart(...at(start, from));
			range.setEnd(...at(end, to));
			const selection = document.getSelection();
			selection?.removeAllRanges();
			selection?.addRange(range);
			document.dispatchEvent(
				new PointerEvent("pointerup", { bubbles: true, pointerType }),
			);
		},
		{ path: WORKER, a, from, b, to },
	);
}

/** Selects characters `from`..`to` of new line `n`. */
const select = (page: Page, n: number, from: number, to: number) =>
	selectAcross(page, n, from, n, to);

test("select a word, Glossary, Add: it and its other spellings underline; the panel loads with skeletons, never empty", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(fixture);
	const s = await startCrb();
	await define(s.url, SEED[1] as Seed);
	// The glossary's first read held: skeletons in the panel, never "No terms".
	let release = () => {};
	const held = new Promise<void>((r) => {
		release = r;
	});
	let asked = 0;
	let passed = 0;
	const READ = /\/api\/r\/[^/]+\/glossary(\?.*)?$/;
	await page.route(READ, async (route) => {
		if (route.request().method() !== "GET") return route.continue();
		asked++;
		await held;
		await route.continue();
		passed++;
	});
	const section = await openWorker(page, s.url);
	// "  constructor(private roleMap: RoleMap, …": roleMap is 22–29.
	await select(page, LINE(2), 22, 29);
	await glossaryAction(page, isMobile);
	await expect(glossary(page).getByTestId("glossary-selection")).toHaveText(
		"roleMap",
	);
	await expect(glossary(page).getByTestId("glossary-loading")).toBeVisible();
	await expect(glossary(page).getByTestId("glossary-add")).toHaveCount(0);
	await expect.poll(() => asked).toBeGreaterThan(0);
	release();
	// Unrouted mid-flight, continue() would throw: the held reads go first.
	await expect.poll(() => passed).toBe(asked);
	await page.unroute(READ);
	const add = glossary(page).getByTestId("glossary-add");
	await expect(add.getByRole("textbox", { name: "Term" })).toHaveValue(
		"roleMap",
	);
	await add
		.getByRole("textbox", { name: "Definition" })
		.fill("Tenant → Role lookup.");
	await add.getByRole("button", { name: "Add" }).click();
	await expect(glossary(page).getByTestId("glossary-title")).toHaveText(
		"roleMap",
	);
	const id = await glossary(page)
		.getByTestId("glossary-entry")
		.getAttribute("data-entry");
	expect(id).toBeTruthy();
	if (isMobile) {
		// Full screen, its controls 40px, the page never wider than the screen.
		await expect(glossary(page)).toHaveAttribute("data-mode", "phone");
		for (const name of ["Back", "Edit", "Delete", "Close"]) {
			expect(
				await tapHeight(glossary(page).getByRole("button", { name })),
			).toBeGreaterThanOrEqual(40);
		}
		await expectNoPageOverflow(page);
		await glossary(page).getByRole("button", { name: "Close" }).tap();
	} else {
		await expect(glossary(page)).toHaveAttribute("data-mode", "push");
		await page.keyboard.press("Escape");
	}
	await expect(glossary(page)).toHaveCount(0);
	// roleMap, RoleMap and roleMapCache's roleMap are one name.
	await expect(term(section, LINE(2), "roleMap")).toHaveAttribute(
		"data-glossary",
		id as string,
	);
	await expect(term(section, LINE(2), "RoleMap")).toHaveAttribute(
		"data-glossary",
		id as string,
	);
	await expect(term(section, LINE(4), "roleMap")).toHaveAttribute(
		"data-glossary",
		id as string,
	);
});

test("add the selection as a synonym of a similar entry; edit it; delete and Undo", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(fixture);
	const s = await startCrb();
	// Long first lines: the rows that show them stay one line, cut by an ellipsis.
	const long = (words: string) => `${words} `.repeat(12).trim();
	const worker = await define(s.url, {
		term: "EnrichmentWorker",
		synonyms: [],
		definition: `${long("Pulls raw Entities off the ingest `queue`.")}\nSecond line.`,
	});
	await define(s.url, {
		term: "Entity",
		synonyms: [],
		definition: long("One customer record as ingested."),
	});
	const section = await openWorker(page, s.url);
	// "// An enricher never …": enricher is 6–14.
	await select(page, LINE(0), 6, 14);
	await glossaryAction(page, isMobile);
	const similar = glossary(page).getByTestId("glossary-similar");
	await expect(similar.getByRole("listitem").first()).toHaveAttribute(
		"data-entry",
		worker.id,
	);
	await expectOneRow(
		similar.getByRole("listitem").first().getByTestId("glossary-first-line"),
	);
	await similar
		.getByRole("button", { name: "Add as a synonym of EnrichmentWorker" })
		.click();
	await expect(glossary(page).getByTestId("glossary-synonyms")).toHaveText(
		"enricher",
	);
	await expect(term(section, LINE(0), "enricher")).toHaveAttribute(
		"data-glossary",
		worker.id,
	);
	// Edit: the definition changes, the synonym chip goes.
	await glossary(page).getByRole("button", { name: "Edit" }).click();
	const edit = glossary(page).getByTestId("glossary-edit");
	const removeChip = edit.getByRole("button", { name: "Remove enricher" });
	if (isMobile) {
		// A chip's ✕ is a 40px target both ways (principle 5).
		expect(await tapWidth(removeChip)).toBeGreaterThanOrEqual(40);
		expect(await tapHeight(removeChip)).toBeGreaterThanOrEqual(40);
		await expectNoPageOverflow(page);
	}
	await removeChip.click();
	await expect(edit.getByTestId("glossary-synonym-chips")).toHaveCount(0);
	await edit
		.getByRole("textbox", { name: "Definition" })
		.fill("Enriches Entities.");
	await edit.getByRole("button", { name: "Save" }).click();
	await expect(glossary(page).getByTestId("glossary-definition")).toHaveText(
		"Enriches Entities.",
	);
	await expect(
		row(section, LINE(0)).locator(`[data-glossary="${worker.id}"]`),
	).toHaveCount(0);
	// Delete, with Undo in a toast.
	await glossary(page).getByRole("button", { name: "Delete" }).click();
	const toast = page.getByTestId("glossary-undo-toast");
	await expect(toast).toContainText("Deleted EnrichmentWorker");
	await expect(row(section, LINE(1)).locator("[data-glossary]")).toHaveCount(0);
	await toast.getByRole("button", { name: "Undo" }).click();
	await expect(toast).toHaveCount(0);
	await expectOneRow(
		glossary(page)
			.getByTestId("glossary-row")
			.filter({ hasText: "Entity" })
			.getByTestId("glossary-first-line"),
	);
	await expect(term(section, LINE(1), "EnrichmentWorker")).toHaveAttribute(
		"data-glossary",
		worker.id,
	);
});

test("the Glossary action says why it can't run (several lines, viewing as someone else) and isn't offered on picked lines", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	test.skip(isMobile, "the reasons are the same on a phone");
	await pr(fixture);
	const s = await startCrb();
	await openWorker(page, s.url);
	await selectAcross(page, LINE(0), 3, LINE(1), 6);
	await expect(book(page)).toHaveAttribute("aria-disabled", "true");
	await expect(book(page)).toHaveAccessibleDescription("Select one line");
	await page.keyboard.press("g");
	await expect(glossary(page)).toHaveCount(0);
	await page.evaluate(() => document.getSelection()?.removeAllRanges());
	await select(page, LINE(1), 13, 29);
	await expect(book(page)).not.toHaveAttribute("aria-disabled");
	await expect(book(page)).toHaveAccessibleName("Glossary");
	// Picked lines carry no word: the bar doesn't offer it.
	await page.evaluate(() => document.getSelection()?.removeAllRanges());
	const section = fileSection(page, WORKER);
	await row(section, LINE(1)).getByTestId("new").click();
	await expect(row(section, LINE(1))).toHaveAttribute("data-picked", "true");
	await expect(
		bar(page).getByRole("button", { name: "Comment" }),
	).toBeVisible();
	await expect(book(page)).toHaveCount(0);
	await page.keyboard.press("Escape");
	// Another --viewer replaces the review's session: a request the open
	// page still makes on its read (a placements refetch) would get 410 Gone.
	await page.goto("about:blank");
	const viewer = await startCrb(undefined, ["--viewer", "someone-else"]);
	await openWorker(page, viewer.url);
	await select(page, LINE(1), 13, 29);
	await expect(book(page)).toHaveAttribute("aria-disabled", "true");
	await expect(book(page)).toHaveAccessibleDescription(
		"Glossary is off when viewing as someone else",
	);
	await expect(
		page.locator(`[data-path="${WORKER}"] [data-glossary]`),
	).toHaveCount(0);
});

/** A JSON-RPC result from a JSON or an SSE (`data: …`) answer. */
async function rpcResult(response: Response): Promise<unknown> {
	const text = await response.text();
	if (!response.ok) throw new Error(`/mcp ${response.status}: ${text}`);
	const json = (response.headers.get("content-type") ?? "").includes(
		"text/event-stream",
	)
		? text
				.split("\n")
				.filter((l) => l.startsWith("data:"))
				.map((l) => l.slice(5).trim())
				.at(-1)
		: text;
	const message = JSON.parse(json ?? "null") as {
		result?: unknown;
		error?: { message: string };
	};
	if (message.error) throw new Error(message.error.message);
	return message.result;
}

/** Calls MCP tool `name` on the review's server (agent-join.spec.ts's). */
async function callTool(
	reviewUrl: string,
	name: string,
	args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const u = new URL(reviewUrl);
	const key = u.searchParams.get("key");
	const url = `${u.origin}/mcp${key ? `?${new URLSearchParams({ key })}` : ""}`;
	const post = (body: unknown) =>
		fetch(url, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			body: JSON.stringify(body),
		});
	await rpcResult(
		await post({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "2025-03-26",
				capabilities: {},
				clientInfo: { name: "e2e", version: "0" },
			},
		}),
	);
	const result = (await rpcResult(
		await post({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name, arguments: args },
		}),
	)) as {
		structuredContent?: Record<string, unknown>;
		content?: Array<{ type: string; text?: string }>;
		isError?: boolean;
	};
	if (result.isError) {
		throw new Error(result.content?.find((c) => c.type === "text")?.text);
	}
	if (result.structuredContent) return result.structuredContent;
	const text = result.content?.find((c) => c.type === "text")?.text ?? "{}";
	return JSON.parse(text) as Record<string, unknown>;
}

/** The page's next agent status poll, reached by moving its clock (agent-join.spec.ts's). */
async function nextStatusPoll(page: Page): Promise<void> {
	const polled = page.waitForResponse((r) =>
		/\/api\/r\/[^/]+\/agent$/.test(new URL(r.url()).pathname),
	);
	await page.clock.fastForward(AGENT_POLL_MS);
	await polled;
}

test.describe("the agent's entries", () => {
	// Its own crb serve: a session joins it over /mcp.
	test.use({ crbServer: "own" });

	test("arrive underlined without a reload, with ✨; Undo of a delete keeps the ✨, the reviewer's edit takes it away; forget and define bring them and their underlines back", async ({
		page,
		pr,
		agentCrb,
		isMobile,
	}) => {
		// The status polls (every AGENT_POLL_MS) are reached by moving the
		// page's clock, not waited out (agent-join.spec.ts's reason).
		await installClock(page);
		await pr(fixture);
		const s = await agentCrb({ configured: false, spawn: false });
		const section = await openWorker(page, s.url);
		const u = new URL(s.url);
		const review = `${u.origin}${u.pathname}`;
		const session = { name: "carbonless · e2e", machine: "devbox" };
		const asked = await callTool(s.url, "attach", {
			review,
			...session,
			harness: "e2e 1.0",
		});
		expect(asked.state).toBe("pending");
		await nextStatusPoll(page);
		const join = page.getByRole("region", { name: "Join request" });
		const approve = join.getByRole("button", { name: "Approve" });
		if (isMobile) await approve.tap();
		else await approve.click();
		const approved = await callTool(s.url, "attach", {
			review,
			...session,
			request: asked.request,
		});
		expect(approved.state).toBe("approved");
		const token = approved.token as string;
		const defined = (await callTool(s.url, "define", {
			token,
			term: "IngestQueue",
			synonyms: ["ingest queue"],
			definition:
				"Where raw **Entities** wait:\n\n- one per tenant\n- never empty",
		})) as unknown as GlossaryEntry;
		expect(defined.by).toBe("ai");
		// The next status poll carries the new glossaryRev: read again.
		await nextStatusPoll(page);
		const queue = term(section, LINE(2), "IngestQueue");
		await expect(queue).toHaveAttribute("data-glossary", defined.id);
		if (isMobile) await queue.tap();
		else await queue.click();
		const sparkle = { name: "Written by your agent" };
		await expect(card(page).getByRole("img", sparkle)).toBeVisible();
		// Its Markdown renders (CAR-357): bold and a list.
		const definition = card(page).getByTestId("glossary-card-definition");
		await expect(definition.locator("strong")).toHaveText("Entities");
		await expect(definition.getByRole("listitem")).toHaveText([
			"one per tenant",
			"never empty",
		]);
		// Delete, then Undo: back as it was, still the agent's.
		await card(page).getByRole("button", { name: "Open in glossary" }).click();
		await glossary(page).getByRole("button", { name: "Delete" }).click();
		const toast = page.getByTestId("glossary-undo-toast");
		await toast.getByRole("button", { name: "Undo" }).click();
		await expect(toast).toHaveCount(0);
		const listed = glossary(page)
			.getByTestId("glossary-row")
			.filter({ hasText: "IngestQueue" });
		await expect(listed.getByRole("img", sparkle)).toBeVisible();
		await glossary(page).getByRole("button", { name: "Close" }).click();
		if (isMobile) await queue.tap();
		else await queue.click();
		await expect(card(page).getByRole("img", sparkle)).toBeVisible();
		// The reviewer's edit makes it theirs.
		await card(page).getByRole("button", { name: "Edit" }).click();
		const edit = glossary(page).getByTestId("glossary-edit");
		await edit
			.getByRole("textbox", { name: "Definition" })
			.fill("Raw Entities wait here.");
		await edit.getByRole("button", { name: "Save" }).click();
		await expect(glossary(page).getByTestId("glossary-definition")).toHaveText(
			"Raw Entities wait here.",
		);
		await expect(
			glossary(page).getByRole("img", { name: "Written by your agent" }),
		).toHaveCount(0);
		await glossary(page).getByRole("button", { name: "Close" }).click();
		// The agent forgets it: its underline goes; define on its id brings it back.
		await callTool(s.url, "forget", { token, id: defined.id });
		await nextStatusPoll(page);
		await expect(
			row(section, LINE(2)).locator(`[data-glossary="${defined.id}"]`),
		).toHaveCount(0);
		await callTool(s.url, "define", {
			token,
			id: defined.id,
			term: "IngestQueue",
			definition: "Back again.",
		});
		await nextStatusPoll(page);
		await expect(queue).toHaveAttribute("data-glossary", defined.id);
	});
});

test("after using the panel, a tap (or click) on the same term opens its card again", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(fixture);
	const s = await startCrb();
	await define(s.url, { term: "IngestQueue", synonyms: [], definition: "Q." });
	const section = await openWorker(page, s.url);
	const queue = term(section, LINE(2), "IngestQueue");
	const open = () => (isMobile ? queue.tap() : queue.click());
	await open();
	await expect(card(page)).toBeVisible();
	// The panel in between (its buttons clicked, not tapped): a phone's next
	// tap on the term arrives as a click with detail 2 (seen in Chromium).
	await card(page).getByRole("button", { name: "Open in glossary" }).click();
	await glossary(page).getByRole("button", { name: "Delete" }).click();
	const toast = page.getByTestId("glossary-undo-toast");
	await toast.getByRole("button", { name: "Undo" }).click();
	await expect(toast).toHaveCount(0);
	await expect(glossary(page).getByTestId("glossary-row")).toHaveCount(1);
	await glossary(page).getByRole("button", { name: "Close" }).click();
	await expect(glossary(page)).toHaveCount(0);
	await open();
	await expect(card(page)).toBeVisible();
	await expect(card(page).getByTestId("glossary-card-term")).toHaveText(
		"IngestQueue",
	);
});

const DOC = "docs/workers.md";
const DOC_BASE = "# Workers\n\nThe old intro.\n";
const DOC_NEW = [
	"# Workers",
	"",
	"The Role intro.",
	"",
	"The EnrichmentWorker reads a [Role](https://example.com/Role) and `RoleMap`.",
	"",
].join("\n");
const docFixture: PrOptions = {
	base: { [DOC]: DOC_BASE },
	files: [{ message: "Workers doc", files: { [DOC]: DOC_NEW } }],
};

/** The Markdown file's Rendered document, opened. */
async function openDoc(page: Page, url: string, wait = {}) {
	await openFiles(page, url);
	return renderedDoc(page, wait);
}

async function renderedDoc(page: Page, wait = {}) {
	const section = fileSection(page, DOC);
	const expand = section.getByRole("button", { name: "Expand file" });
	const doc = section.getByTestId("md-doc");
	await expect(expand.or(doc).first()).toBeVisible(wait);
	if (await expand.isVisible()) await expand.click();
	await expect(doc).toBeVisible(wait);
	return section;
}

/** A rendered block's underlined runs, by text the block shows. */
const mdTerm = (section: Locator, text: string) =>
	section.locator(".md-content [data-glossary]").filter({ hasText: text });

test("rendered Markdown: terms underline in text, a link and a code span and beside the word marks; the card opens on them", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (!isMobile) await installClock(page);
	await pr(docFixture);
	const s = await startCrb();
	const ids = await seed(s.url);
	const section = await openDoc(page, s.url);
	await expect(section).toHaveAttribute("data-renderer", "markdown");
	const para = section
		.getByTestId("md-block")
		.filter({ hasText: "reads a" })
		.locator(".md-content");
	await expect(para.locator("[data-glossary]")).toHaveText([
		"EnrichmentWorker",
		"Role",
		"RoleMap",
	]);
	await expect(para.locator("[data-glossary]").nth(0)).toHaveAttribute(
		"data-glossary",
		ids.EnrichmentWorker as string,
	);
	// In the link (still a link to its URL) and in the code span.
	const link = para.getByRole("link", { name: "Role" });
	await expect(link).toHaveAttribute("href", "https://example.com/Role");
	await expect(link.locator("[data-glossary]")).toHaveAttribute(
		"data-glossary",
		ids.Role as string,
	);
	await expect(para.locator("code [data-glossary]")).toHaveAttribute(
		"data-glossary",
		ids.RoleMap as string,
	);
	// The changed intro: "old" struck, "Role" added and underlined.
	const intro = section.getByTestId("md-block").filter({ hasText: "intro" });
	await expect(intro.locator("del.md-del")).toHaveText("old");
	await expect(intro.locator("ins.md-ins [data-glossary]")).toHaveAttribute(
		"data-glossary",
		ids.Role as string,
	);
	// The card: a tap (a click) on a term.
	const worker = mdTerm(section, "EnrichmentWorker");
	if (isMobile) await worker.tap();
	else await worker.click();
	await expect(card(page)).toBeVisible();
	await expect(card(page)).toHaveAttribute(
		"data-mode",
		isMobile ? "sheet" : "popover",
	);
	await expect(card(page).getByTestId("glossary-card-term")).toHaveText(
		"EnrichmentWorker",
	);
	await expectNoPageOverflow(page);
	// Deleting the entry takes its underline away, Undo brings it back: no
	// reload, the Rendered document follows the glossary.
	await card(page).getByRole("button", { name: "Open in glossary" }).click();
	await glossary(page).getByRole("button", { name: "Delete" }).click();
	await expect(mdTerm(section, "EnrichmentWorker")).toHaveCount(0);
	await expect(para).toContainText("The EnrichmentWorker reads a Role");
	await page
		.getByTestId("glossary-undo-toast")
		.getByRole("button", { name: "Undo" })
		.click();
	await expect(mdTerm(section, "EnrichmentWorker")).toHaveCount(1);
	await glossary(page).getByRole("button", { name: "Close" }).click();
	await expect(glossary(page)).toHaveCount(0);
	if (isMobile) return;
	// Desktop: the link's term opens its card on hover; its click is the link's.
	await link.locator("[data-glossary]").hover();
	await page.clock.fastForward(300);
	await expect(card(page)).toBeVisible();
	await expect(card(page).getByTestId("glossary-card-term")).toHaveText("Role");
	await page.keyboard.press("Escape");
	await expect(card(page)).toHaveCount(0);
});

test("rendered Markdown in the since view underlines too", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(docFixture);
	const s = await startCrb();
	const ids = await seed(s.url);
	let section = await openDoc(page, s.url);
	await marksReady(page, section);
	await section
		.getByRole("button", { name: "Mark remaining reviewed" })
		.click();
	await expect(progress(page)).toHaveAttribute("aria-valuenow", "100");
	await expect(page.getByTestId("sync-notices")).toHaveCount(0, GIT_WAIT);
	p.moveHead({
		message: "rework",
		files: { [DOC]: `${DOC_NEW}\nEach Entity gets its roles.\n` },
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
	await expect(page).toHaveURL(/head=[0-9a-f]{40}/);
	section = await renderedDoc(page, GIT_WAIT);
	const added = section.getByTestId("md-block").filter({ hasText: "Each" });
	await expect(added).toHaveAttribute("data-tone", "added", GIT_WAIT);
	await expect(added.locator(".md-content [data-glossary]")).toHaveText([
		"Entity",
		"roles",
	]);
	await expect(
		added.locator(".md-content [data-glossary]").first(),
	).toHaveAttribute("data-glossary", ids.Entity as string);
});

/*
 * Markdown definitions with links to the PR's files (CAR-357,
 * docs/superpowers/specs/2026-11-30-glossary-markdown-design.md).
 */

const ROLES = "src/enrich/roles.ts";
const linkFixture: PrOptions = {
	base: { ...fixture.base, [ROLES]: "export const none = 0;\n" },
	files: [
		{
			message: "Enrichment worker and roles",
			files: {
				[WORKER]: `${[...BASE, ...ADDED].join("\n")}\n`,
				[ROLES]: `${[
					"export const none = 0;",
					...Array.from({ length: 60 }, (_, i) => `export const r${i} = ${i};`),
				].join("\n")}\n`,
			},
		},
	],
};

test("a file link in a definition opens that file at its line; the card (a phone's sheet) closes", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(linkFixture);
	const s = await startCrb();
	await define(s.url, {
		term: "EnrichmentWorker",
		synonyms: [],
		definition: `Defined in \`${ROLES}:50\`, beside ${WORKER}.`,
	});
	await define(s.url, { term: "Role", synonyms: [], definition: "R." });
	const section = await openWorker(page, s.url);
	const worker = term(section, LINE(1), "EnrichmentWorker");
	if (isMobile) await worker.tap();
	else await worker.click();
	const definition = card(page).getByTestId("glossary-card-definition");
	const link = definition.getByRole("link", { name: `${ROLES}:50` });
	await expect(link).toHaveAttribute("data-testid", "glossary-file-link");
	await expect(link.locator("code")).toHaveText(`${ROLES}:50`);
	// A bare path of the PR links too; Role in a path never links its entry.
	await expect(definition.getByRole("link", { name: WORKER })).toBeVisible();
	await expect(definition.locator("[data-glossary-link]")).toHaveCount(0);
	await expectNoPageOverflow(page);
	if (isMobile) await link.tap();
	else await link.click();
	await expect(card(page)).toHaveCount(0);
	// Landed on the line (the page drops the landing's params once read).
	const target = row(fileSection(page, ROLES), 50);
	await expect(target).toHaveAttribute("data-landed");
	await expect(target).toBeInViewport();
});

test("in the since view a definition's file link keeps the since comparison", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await pr(fixture);
	const s = await startCrb();
	const section = await openWorker(page, s.url);
	await marksReady(page, section);
	const boxes = section.getByRole("checkbox", {
		name: "Mark cluster reviewed",
	});
	const n = await boxes.count();
	for (let i = 0; i < n; i++) await boxes.nth(i).click();
	await expect(progress(page)).toHaveAttribute("aria-valuenow", "100");
	await expect(page.getByTestId("sync-notices")).toHaveCount(0);
	p.moveHead({
		message: "rework",
		files: {
			[WORKER]: `${[...BASE, ...ADDED.slice(0, 7), "  stop(e: Entity) {}", "}"].join("\n")}\n`,
		},
	});
	// The added line, 0-based 7 in ADDED's place.
	const stopLine = LINE(7);
	await define(s.url, {
		term: "Entity",
		synonyms: [],
		definition: `Stopped at \`${WORKER}:${stopLine}\`.`,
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
	await expect(page).toHaveURL(/head=[0-9a-f]{40}/);
	const head = new URL(page.url()).searchParams.get("head");
	const since = await expanded(fileSection(page, WORKER), GIT_WAIT);
	const entity = row(since, stopLine)
		.locator('[data-code-cell][data-side="RIGHT"] [data-glossary]')
		.filter({ hasText: "Entity" });
	await expect(entity).toBeVisible(GIT_WAIT);
	if (isMobile) await entity.tap();
	else await entity.click();
	const link = card(page).getByRole("link", {
		name: `${WORKER}:${stopLine}`,
	});
	if (isMobile) await link.tap();
	else await link.click();
	await expect(card(page)).toHaveCount(0);
	// Landed on the line, in the since view: the head still viewed.
	const target = row(fileSection(page, WORKER), stopLine);
	await expect(target).toHaveAttribute("data-landed");
	await expect(target).toBeInViewport();
	await expect(page).toHaveURL(new RegExp(`head=${head}`));
	// The address keeps the file landed on (CAR-449).
	await expect(page).toHaveURL(/[?&]path=/);
});

test("a file link in the panel's entry: on a wide desktop the panel stays beside the file; over the page (a phone, a narrow desktop) it gives way", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(linkFixture);
	const s = await startCrb();
	await define(s.url, {
		term: "EnrichmentWorker",
		synonyms: [],
		definition: `Defined in \`${ROLES}:50\`.`,
	});
	const follow = async () => {
		// Opened afresh: a landing shows its file alone, the worker folded.
		const section = await openWorker(page, s.url);
		const worker = term(section, LINE(1), "EnrichmentWorker");
		if (isMobile) await worker.tap();
		else await worker.click();
		await card(page).getByRole("button", { name: "Open in glossary" }).click();
		const link = glossary(page)
			.getByTestId("glossary-definition")
			.getByRole("link", { name: `${ROLES}:50` });
		if (isMobile) await link.tap();
		else await link.click();
	};
	await follow();
	const target = row(fileSection(page, ROLES), 50);
	await expect(target).toHaveAttribute("data-landed");
	await expect(target).toBeInViewport();
	if (isMobile) {
		await expect(glossary(page)).toHaveCount(0);
		return;
	}
	// 1024px and wider: the panel pushes the page, the file beside it.
	await expect(glossary(page)).toBeVisible();
	await glossary(page).getByRole("button", { name: "Close" }).click();
	await expect(glossary(page)).toHaveCount(0);
	// Narrower, the panel lies over the page: it goes.
	await page.setViewportSize({ width: 900, height: 720 });
	await follow();
	await expect(glossary(page)).toHaveCount(0);
	await expect(target).toBeInViewport();
});

test("on an earlier patch set a definition's file link keeps that patch set", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await pr(fixture);
	const s = await startCrb();
	const section = await openWorker(page, s.url);
	await marksReady(page, section);
	const boxes = section.getByRole("checkbox", {
		name: "Mark cluster reviewed",
	});
	const n = await boxes.count();
	for (let i = 0; i < n; i++) await boxes.nth(i).click();
	await expect(progress(page)).toHaveAttribute("aria-valuenow", "100");
	await expect(page.getByTestId("sync-notices")).toHaveCount(0);
	p.moveHead({
		message: "rework",
		files: {
			[WORKER]: `${[...BASE, ...ADDED.slice(0, 7), "  stop(e: Entity) {}", "}"].join("\n")}\n`,
		},
	});
	await define(s.url, {
		term: "EnrichmentWorker",
		synonyms: [],
		definition: `Enriches at \`${WORKER}:${LINE(4)}\`.`,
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
	await expect(page).toHaveURL(/head=[0-9a-f]{40}/);
	const since = await expanded(fileSection(page, WORKER), GIT_WAIT);
	// A mark on the head starts PS2: PS1 is an earlier patch set.
	await since
		.getByRole("checkbox", { name: "Mark cluster reviewed" })
		.first()
		.click();
	await expect(page).toHaveURL(/ps=2/, GIT_WAIT);
	await page.keyboard.press("Control+[");
	await expect(page).toHaveURL(/ps=1/);
	const earlier = await expanded(fileSection(page, WORKER));
	const worker = term(earlier, LINE(1), "EnrichmentWorker");
	if (isMobile) await worker.tap();
	else await worker.click();
	const link = card(page).getByRole("link", { name: `${WORKER}:${LINE(4)}` });
	if (isMobile) await link.tap();
	else await link.click();
	await expect(card(page)).toHaveCount(0);
	const target = row(fileSection(page, WORKER), LINE(4));
	await expect(target).toHaveAttribute("data-landed");
	await expect(target).toBeInViewport();
	await expect(page).toHaveURL(/ps=1/);
	await expect(page.getByTestId("read-only-note")).toContainText("PS1");
});

test("a long definition: the desktop card keeps to the screen and scrolls", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	test.skip(isMobile, "the phone's sheet has its own limit");
	await pr(fixture);
	const s = await startCrb();
	await define(s.url, {
		term: "EnrichmentWorker",
		synonyms: [],
		definition: Array.from({ length: 40 }, (_, i) => `- step ${i}`).join("\n"),
	});
	const section = await openWorker(page, s.url);
	await term(section, LINE(1), "EnrichmentWorker").click();
	await expect(card(page).getByRole("listitem")).toHaveCount(40);
	const box = await card(page).evaluate((el) => ({
		height: el.getBoundingClientRect().height,
		scrolls: el.scrollHeight > el.clientHeight,
		viewport: window.innerHeight,
	}));
	expect(box.height).toBeLessThanOrEqual(box.viewport * 0.7 + 1);
	expect(box.scrolls).toBe(true);
	const last = card(page).getByRole("listitem").last();
	await last.scrollIntoViewIfNeeded();
	await expect(last).toBeInViewport();
});
