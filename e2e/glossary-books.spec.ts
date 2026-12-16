import { execFileSync } from "node:child_process";
import type { Locator, Page } from "@playwright/test";
import { AGENT_POLL_MS } from "../src/shared/agent";
import {
	BOOK_LIMITS,
	type GlossaryEntry,
	type MyBook,
	type UsedBook,
} from "../src/shared/glossary";
import { homePr } from "../test/fake-gh/scenario";
import { installAlpha, unbacked } from "./canvas-backing";
import {
	clicksReady,
	expectNoPageOverflow,
	fileSection,
	marksReady,
	openFiles,
	progress,
	tapHeight,
} from "./files-ui";
import {
	expect,
	expectFiligree,
	expectLoadingThen,
	installClock,
	type PrOptions,
	test,
} from "./fixtures";
import type { Pr } from "./pr-setup";

/*
 * Glossary books (CAR-377,
 * docs/superpowers/specs/2026-12-01-glossary-books-design.md): the
 * reviewer's books, the same book in every review that uses it; the
 * panel's strip, book view and menu, an entry's books, clashes, and the
 * pickers (a popover on desktop, a sheet on a phone).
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

/** The new head's read and the since view's engine run git (glossary.spec.ts's GIT_WAIT). */
const GIT_WAIT = { timeout: 30_000 };

/** A book name of this test's own: books belong to the server's user, shared by a worker's tests. */
const bookName = (what: string) =>
	`${what} ${Math.random().toString(36).slice(2, 8)}`;

const keyOf = (url: string) => new URL(url).searchParams.get("key");
const reviewOf = (url: string) => {
	const id = /^\/r\/([^/]+)/.exec(new URL(url).pathname)?.[1];
	if (!id) throw new Error(`Not a review link: ${url}`);
	return id;
};
/** `<origin><path>` with the link's key. */
function at(url: string, path: string): string {
	const key = keyOf(url);
	const u = new URL(path, new URL(url).origin);
	if (key) u.searchParams.set("key", key);
	return u.toString();
}
const api = (url: string, path: string) =>
	at(url, `/api/r/${reviewOf(url)}/${path}`);

async function call<T>(url: string, init?: RequestInit): Promise<T> {
	const res = await fetch(url, {
		...init,
		headers: init?.body ? { "content-type": "application/json" } : {},
	});
	if (!res.ok)
		throw new Error(`${url} answered ${res.status}: ${await res.text()}`);
	return (res.status === 204 ? null : await res.json()) as T;
}

/** Defines an entry on the review at `url`, into `books` (none: This review). */
const define = (
	url: string,
	e: { term: string; definition: string; books?: string[] },
) =>
	call<GlossaryEntry>(api(url, "glossary"), {
		method: "POST",
		body: JSON.stringify({
			synonyms: [],
			...e,
			clientId: `e2e-${Math.random().toString(36).slice(2)}`,
		}),
	});

/** A new book, used by the review at `url` when `use`. */
const createBook = (url: string, name: string, use = true) =>
	call<MyBook>(at(url, "/api/books"), {
		method: "POST",
		body: JSON.stringify(use ? { name, review: reviewOf(url) } : { name }),
	});

const usedBooks = async (url: string) =>
	(await call<{ books: UsedBook[] }>(api(url, "glossary"))).books;

/**
 * A second PR (`title`) in a second repo, `<repo>-b`, at the first one's
 * head, both in Home's rows: one book used by reviews of two repos. The
 * fake gh routes every repo its scenario's `repos` names to this test,
 * and clones each from the test's one git fixture, where the PR's head
 * ref is added.
 */
function secondPr(p: Pr, title: string): { repo: string; number: number } {
	const repo = `${p.ownerRepo}-b`;
	const n = p.number + 500;
	execFileSync("git", ["update-ref", `refs/pull/${n}/head`, p.head()], {
		cwd: p.repo.path,
	});
	p.editScenario((s) => {
		const first = JSON.parse(JSON.stringify(s.prs[p.number])) as {
			view: Record<string, unknown>;
		};
		first.view = {
			...first.view,
			number: n,
			title,
			url: `https://github.com/${repo}/pull/${n}`,
		};
		(s.prs as Record<number, unknown>)[n] = first;
		s.repos = {
			[p.ownerRepo]: {
				prs: [
					homePr({
						repo: p.ownerRepo,
						number: p.number,
						title: "First PR",
						author: "alice",
					}),
				],
			},
			[repo]: {
				prs: [homePr({ repo, number: n, title, author: "alice" })],
			},
		};
	});
	return { repo, number: n };
}

const glossary = (page: Page) =>
	page
		.getByRole("complementary", { name: "Glossary" })
		.or(page.getByRole("dialog", { name: "Glossary" }));
const card = (page: Page) => page.getByTestId("glossary-card");
const strip = (page: Page) => glossary(page).getByTestId("glossary-strip");
const stripBook = (page: Page, name: string) =>
	strip(page).getByRole("button", { name, exact: true });
const picks = (page: Page) => page.getByTestId("book-pick");
const row = (section: Locator, n: number) =>
	section.locator(`tr[data-testid="diff-line"][data-new-no="${n}"]`);
const term = (section: Locator, n: number, text: string) =>
	row(section, n)
		.locator('[data-code-cell][data-side="RIGHT"] [data-glossary]')
		.filter({ hasText: text })
		.first();

/** A tap on a phone, a click elsewhere. */
const press = (l: Locator, isMobile: boolean) =>
	isMobile ? l.tap() : l.click();

/**
 * A book menu item that asks first was just pressed: it's armed (its
 * question its name), `meanwhile` checks nothing happened yet, then the
 * second press (once it takes it: clicksReady) does it.
 */
async function confirmArmed(
	page: Page,
	question: string,
	isMobile: boolean,
	meanwhile: () => Promise<void>,
) {
	const armed = page.getByRole("button", { name: question });
	await expect(armed).toHaveAttribute("data-armed", "true");
	await meanwhile();
	await clicksReady(page, armed);
	await press(armed, isMobile);
}

/** The file's section with its lines shown (opened when it came collapsed). */
async function expanded(section: Locator, wait = {}) {
	const expand = section.getByRole("button", { name: "Expand file" });
	const line = section.getByTestId("diff-line").first();
	await expect(expand.or(line).first()).toBeVisible(wait);
	if (await expand.isVisible()) await expand.click();
	await expect(line).toBeVisible(wait);
	return section;
}

async function openWorker(page: Page, url: string) {
	await openFiles(page, url);
	return expanded(fileSection(page, WORKER));
}

/** Selects characters `from`..`to` of new line `n` (glossary.spec.ts's). */
async function select(page: Page, n: number, from: number, to: number) {
	// The highlighting replaces the line's text nodes when it arrives (late
	// on a loaded machine), which would drop a selection made before it:
	// the line shows a colored token first (every line of ADDED has one).
	await page
		.locator(
			`[data-path="${WORKER}"] tr[data-new-no="${n}"] > [data-code-cell][data-side="RIGHT"] [data-code] span[style]`,
		)
		.first()
		.waitFor();
	await page.evaluate(
		({ path, n, from, to }) => {
			const code = document.querySelector(
				`[data-path="${path}"] tr[data-new-no="${n}"] > [data-code-cell][data-side="RIGHT"] [data-code]`,
			);
			if (!code) throw new Error("no line");
			const at = (col: number): [Node, number] => {
				const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
				let left = col;
				for (let t = walker.nextNode(); t; t = walker.nextNode()) {
					const len = (t as Text).data.length;
					if (left <= len) return [t, left];
					left -= len;
				}
				throw new Error("past the line");
			};
			const pointerType = navigator.maxTouchPoints > 0 ? "touch" : "mouse";
			document.dispatchEvent(
				new PointerEvent("pointerdown", { bubbles: true, pointerType }),
			);
			const range = document.createRange();
			range.setStart(...at(from));
			range.setEnd(...at(to));
			const selection = document.getSelection();
			selection?.removeAllRanges();
			selection?.addRange(range);
			document.dispatchEvent(
				new PointerEvent("pointerup", { bubbles: true, pointerType }),
			);
		},
		{ path: WORKER, n, from, to },
	);
}

/**
 * Opens the panel's list without a term to start from: the selection's
 * Glossary action (`g`, the selection bar's book on a phone), then Back
 * from its Add pane. "roleMap" on line 2 is 22–29.
 */
async function openList(page: Page, isMobile: boolean) {
	await select(page, LINE(2), 22, 29);
	const action = page
		.getByTestId("selection-bar")
		.getByRole("button", { name: "Glossary" });
	await expect(action).not.toHaveAttribute("aria-disabled");
	if (isMobile) await action.tap();
	else await page.keyboard.press("g");
	await expect(glossary(page)).toBeVisible();
	await press(glossary(page).getByRole("button", { name: "Back" }), isMobile);
	await expect(strip(page)).toBeVisible();
}

/** Opens `text`'s card (on line `n`), then its entry in the panel. */
async function openEntry(
	page: Page,
	section: Locator,
	n: number,
	text: string,
	isMobile: boolean,
) {
	await press(term(section, n, text), isMobile);
	await expect(card(page)).toBeVisible();
	await press(
		card(page).getByRole("button", { name: "Open in glossary" }),
		isMobile,
	);
	await expect(glossary(page).getByTestId("glossary-entry")).toBeVisible();
}

async function closePanel(page: Page, isMobile: boolean) {
	await press(glossary(page).getByRole("button", { name: "Close" }), isMobile);
	await expect(glossary(page)).toHaveCount(0);
}

/** The page's next agent status poll, reached by moving its clock (glossary.spec.ts's). */
async function nextStatusPoll(page: Page): Promise<void> {
	const polled = page.waitForResponse((r) =>
		/\/api\/r\/[^/]+\/agent$/.test(new URL(r.url()).pathname),
	);
	await page.clock.fastForward(AGENT_POLL_MS);
	await polled;
}

test("a book is the same in two reviews: filed on A, added on B, edited on B, A shows the edit after its poll", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await installClock(page);
	const p = await pr(fixture);
	const second = secondPr(p, "Second PR");
	const a = await startCrb();
	const b = await startCrb(`${second.repo}#${second.number}`);
	const roleMap = (
		await define(a.url, {
			term: "RoleMap",
			definition: "Tenant → Role lookup.",
		})
	).id;
	const name = bookName("Kafka");
	const section = await openWorker(page, a.url);
	// File RoleMap into a new book on A, from its entry's + Book.
	await openEntry(page, section, LINE(2), "RoleMap", isMobile);
	const g = glossary(page);
	await expect(g.getByTestId("glossary-book-chip")).toHaveText("This review");
	await press(g.getByRole("button", { name: "Book", exact: true }), isMobile);
	const picker = page.getByTestId("book-picker");
	await expect(picker).toHaveAttribute(
		"data-mode",
		isMobile ? "sheet" : "popover",
	);
	await press(page.getByTestId("book-new"), isMobile);
	await page.getByRole("textbox", { name: "Book name" }).fill(name);
	await press(page.getByRole("button", { name: "Create" }), isMobile);
	await expect(page.getByTestId("book-picker")).toHaveCount(0);
	// Moved: out of This review, into the book.
	await expect(g.getByTestId("glossary-book-chip")).toHaveText(name);
	if (isMobile) {
		expect(
			await tapHeight(g.getByRole("button", { name: `Take out of ${name}` })),
		).toBeGreaterThanOrEqual(40);
		await expectNoPageOverflow(page);
	}
	await closePanel(page, isMobile);
	// The card says where the entry lives.
	await press(term(section, LINE(2), "RoleMap"), isMobile);
	await expect(card(page).getByTestId("glossary-card-books")).toHaveText(name);
	if (isMobile) await card(page).getByRole("button", { name: "Close" }).tap();
	else await page.keyboard.press("Escape");

	// B doesn't use the book: RoleMap doesn't underline there until it's
	// added. (B's own Entity opens its panel; a second tab's selection,
	// under the context's installed clock, never raised the bar.)
	await define(b.url, { term: "Entity", definition: "One record." });
	const pageB = await page.context().newPage();
	const sectionB = await openWorker(pageB, b.url);
	await expect(term(sectionB, LINE(3), "Entity")).toBeVisible();
	await expect(row(sectionB, LINE(2)).locator("[data-glossary]")).toHaveCount(
		0,
	);
	await openEntry(pageB, sectionB, LINE(3), "Entity", isMobile);
	await press(glossary(pageB).getByRole("button", { name: "Back" }), isMobile);
	await press(strip(pageB).getByRole("button", { name: "Add book" }), isMobile);
	await press(picks(pageB).filter({ hasText: name }), isMobile);
	await expect(stripBook(pageB, name)).toBeVisible();
	await closePanel(pageB, isMobile);
	await expect(term(sectionB, LINE(2), "RoleMap")).toHaveAttribute(
		"data-glossary",
		roleMap,
	);

	// Edited on B: the same entry, in the same book.
	await press(term(sectionB, LINE(2), "RoleMap"), isMobile);
	await press(card(pageB).getByRole("button", { name: "Edit" }), isMobile);
	const edit = glossary(pageB).getByTestId("glossary-edit");
	await edit.getByRole("textbox", { name: "Definition" }).fill("Edited on B.");
	await press(edit.getByRole("button", { name: "Save" }), isMobile);
	await expect(glossary(pageB).getByTestId("glossary-definition")).toHaveText(
		"Edited on B.",
	);
	await pageB.close();

	// A shows it after its next poll, without a reload.
	await nextStatusPoll(page);
	await press(term(section, LINE(2), "RoleMap"), isMobile);
	await expect(card(page).getByTestId("glossary-card-definition")).toHaveText(
		"Edited on B.",
	);

	// Deleted elsewhere (B's tab, the agent): A's open book view goes back
	// to All on its next poll, the book and its term gone, no crash.
	await press(
		card(page).getByRole("button", { name: "Open in glossary" }),
		isMobile,
	);
	await press(glossary(page).getByRole("button", { name: "Back" }), isMobile);
	await press(stripBook(page, name), isMobile);
	await expect(glossary(page).getByTestId("glossary-book-name")).toHaveText(
		name,
	);
	const { books } = await call<{ books: MyBook[] }>(at(a.url, "/api/books"));
	const id = books.find((x) => x.name === name)?.id;
	expect(id).toBeTruthy();
	await call(at(a.url, `/api/books/${id}`), { method: "DELETE" });
	await nextStatusPoll(page);
	await expect(stripBook(page, name)).toHaveCount(0);
	await expect(glossary(page).getByTestId("glossary-book-header")).toHaveCount(
		0,
	);
	await expect(
		glossary(page).locator(
			`[data-testid="glossary-row"][data-entry="${roleMap}"]`,
		),
	).toHaveCount(0);
	await expect(row(section, LINE(2)).locator("[data-glossary]")).toHaveCount(0);
});

test("a clash: This review's entry wins; Also in expands the book's, and Open edits it there", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(fixture);
	const a = await startCrb();
	const name = bookName("Kafka");
	const mine = await define(a.url, {
		term: "Role",
		definition: "A permission bundle.",
	});
	const book = await createBook(a.url, name);
	const theirs = await define(a.url, {
		term: "Role",
		definition: "A Kafka role.",
		books: [book.id],
	});
	const section = await openWorker(page, a.url);
	await expect(term(section, LINE(0), "Role")).toHaveAttribute(
		"data-glossary",
		mine.id,
	);
	// The card: the winner, and one line per hidden definition.
	await press(term(section, LINE(0), "Role"), isMobile);
	await expect(card(page).getByTestId("glossary-card-definition")).toHaveText(
		"A permission bundle.",
	);
	const line = card(page).getByTestId("glossary-also-in-line");
	await expect(line).toHaveText(`Also in ${name}`);
	await press(line, isMobile);
	await expect(
		card(page).getByTestId("glossary-also-in-definition"),
	).toHaveText("A Kafka role.");
	// The panel's entry: Open the hidden one, edit it in its book.
	await press(
		card(page).getByRole("button", { name: "Open in glossary" }),
		isMobile,
	);
	const g = glossary(page);
	await press(g.getByTestId("glossary-also-in-line"), isMobile);
	await press(g.getByRole("button", { name: "Open", exact: true }), isMobile);
	await expect(g.getByTestId("glossary-entry")).toHaveAttribute(
		"data-entry",
		theirs.id,
	);
	await expect(g.getByTestId("glossary-book-chip")).toHaveText(name);
	await press(g.getByRole("button", { name: "Edit" }), isMobile);
	await g
		.getByRole("textbox", { name: "Definition" })
		.fill("A Kafka role, edited.");
	await press(g.getByRole("button", { name: "Save" }), isMobile);
	await expect(g.getByTestId("glossary-definition")).toHaveText(
		"A Kafka role, edited.",
	);
	// Back past its pane (Save left the entry in the editor's place) to
	// the winner: still This review's, the edit under Also in.
	await press(g.getByRole("button", { name: "Back" }), isMobile);
	await expect(g.getByTestId("glossary-entry")).toHaveAttribute(
		"data-entry",
		theirs.id,
	);
	await press(g.getByRole("button", { name: "Back" }), isMobile);
	await expect(g.getByTestId("glossary-entry")).toHaveAttribute(
		"data-entry",
		mine.id,
	);
	await press(g.getByTestId("glossary-also-in-line"), isMobile);
	await expect(g.getByTestId("glossary-also-in-definition")).toContainText(
		"A Kafka role, edited.",
	);
	// In the list, Role shows its two definitions.
	await press(g.getByRole("button", { name: "Back" }), isMobile);
	await expect(
		g
			.locator(`[data-testid="glossary-row"][data-entry="${mine.id}"]`)
			.getByTestId("glossary-clash"),
	).toHaveText("2");
});

test("a book's view: filter, rename, use in another review, remove, add back, delete with Undo", async ({
	page,
	pr,
	startCrb,
	isMobile,
	expectConsoleError,
}) => {
	// Home's rows (secondPr's) carry the fake avatars, whose host doesn't
	// resolve (browser-trace.spec.ts's).
	expectConsoleError(/ERR_NAME_NOT_RESOLVED/);
	const p = await pr(fixture);
	const second = secondPr(p, "Second PR");
	const a = await startCrb();
	const b = await startCrb(`${second.repo}#${second.number}`);
	const name = bookName("Kafka");
	const renamed = bookName("Kafka streams");
	const book = await createBook(a.url, name);
	for (const t of ["Offset", "Rebalance"])
		await define(a.url, {
			term: t,
			definition: `${t} defined.`,
			books: [book.id],
		});
	await define(a.url, { term: "Entity", definition: "One record." });
	// B started (a mark): Home lists it among your reviews.
	const sectionB = await openWorker(page, b.url);
	await marksReady(page, sectionB);
	await sectionB
		.getByRole("checkbox", { name: "Mark cluster reviewed" })
		.first()
		.click();
	await expect(page.getByTestId("sync-notices")).toHaveCount(0);
	await openWorker(page, a.url);
	await openList(page, isMobile);
	const g = glossary(page);
	await expect(g.getByTestId("glossary-row")).toHaveCount(3);
	// Filter: the book's terms, its name and count.
	await press(stripBook(page, name), isMobile);
	await expect(stripBook(page, name)).toHaveAttribute("aria-pressed", "true");
	await expect(g.getByTestId("glossary-book-name")).toHaveText(name);
	await expect(g.getByTestId("glossary-book-count")).toHaveText("2 terms");
	await expect(g.getByTestId("glossary-row")).toHaveCount(2);
	if (isMobile) {
		expect(await tapHeight(stripBook(page, name))).toBeGreaterThanOrEqual(40);
		await expectNoPageOverflow(page);
	}
	const menu = async (item: string) => {
		await press(g.getByRole("button", { name: "Book actions" }), isMobile);
		await press(page.getByRole("button", { name: item }), isMobile);
	};
	// Rename.
	await menu("Rename");
	await page.getByRole("textbox", { name: "Book name" }).fill(renamed);
	await press(g.getByRole("button", { name: "Save" }), isMobile);
	await expect(g.getByTestId("glossary-book-name")).toHaveText(renamed);
	await expect(stripBook(page, renamed)).toBeVisible();
	// Use in another review: B, from Home's started reviews.
	await menu("Use in another review…");
	const reviews = page.getByTestId("review-picker");
	await press(
		reviews.getByTestId("review-pick").filter({ hasText: "Second PR" }),
		isMobile,
	);
	await expect(reviews).toHaveCount(0);
	expect((await usedBooks(b.url)).map((u) => u.id)).toEqual([book.id]);
	// Remove from this review: the first click only asks; the second
	// removes its terms, nothing is deleted.
	await menu("Remove from this review");
	await confirmArmed(page, "Remove? Click again", isMobile, async () => {
		await expect(stripBook(page, renamed)).toBeVisible();
		await expect(g.getByTestId("glossary-row")).toHaveCount(2);
	});
	await expect(stripBook(page, renamed)).toHaveCount(0);
	await expect(g.getByTestId("glossary-book-header")).toHaveCount(0);
	await expect(g.getByTestId("glossary-row")).toHaveCount(1);
	expect((await usedBooks(b.url)).map((u) => u.id)).toEqual([book.id]);
	// Add it back.
	await press(strip(page).getByRole("button", { name: "Add book" }), isMobile);
	await press(picks(page).filter({ hasText: renamed }), isMobile);
	await expect(stripBook(page, renamed)).toBeVisible();
	await expect(g.getByTestId("glossary-row")).toHaveCount(3);
	// Delete, then Undo.
	await press(stripBook(page, renamed), isMobile);
	await menu("Delete book");
	await confirmArmed(page, "Delete? Click again", isMobile, async () => {
		await expect(stripBook(page, renamed)).toBeVisible();
		await expect(page.getByTestId("glossary-undo-toast")).toHaveCount(0);
	});
	const toast = page.getByTestId("glossary-undo-toast");
	await expect(toast).toContainText(`Deleted ${renamed}`);
	await expect(stripBook(page, renamed)).toHaveCount(0);
	await expect(g.getByTestId("glossary-row")).toHaveCount(1);
	await press(toast.getByRole("button", { name: "Undo" }), isMobile);
	await expect(stripBook(page, renamed)).toBeVisible();
	await expect(g.getByTestId("glossary-row")).toHaveCount(3);
});

test("Use in another review: a search finds a PR by title, starts its review and adds the book", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await pr(fixture);
	const second = secondPr(p, "Second PR");
	const a = await startCrb();
	const name = bookName("Kafka");
	const book = await createBook(a.url, name);
	await define(a.url, {
		term: "Offset",
		definition: "A position.",
		books: [book.id],
	});
	await openWorker(page, a.url);
	await openList(page, isMobile);
	const g = glossary(page);
	await press(stripBook(page, name), isMobile);
	await press(g.getByRole("button", { name: "Book actions" }), isMobile);
	await press(
		page.getByRole("button", { name: "Use in another review…" }),
		isMobile,
	);
	const picker = page.getByTestId("review-picker");
	// The search's answer held: a skeleton, never No matching PRs.
	const SEARCH = /\/api\/home\/search\?/;
	let release = () => {};
	const held = new Promise<void>((r) => {
		release = r;
	});
	const state = { asked: 0, passed: 0 };
	await page.route(SEARCH, async (route) => {
		state.asked++;
		await held;
		await route.continue();
		state.passed++;
	});
	const box = picker.getByRole("combobox", { name: "Find a PR" });
	await box.fill(`${second.repo} second`);
	const found = picker
		.getByRole("option")
		.filter({ hasText: `#${second.number}` });
	await expectLoadingThen({
		loading: picker.getByRole("status", { name: "Searching" }),
		empty: [
			picker.getByText(/no matching prs/i),
			picker.getByTestId("review-picker-empty"),
		],
		release: async () => {
			release();
			await expect.poll(() => state.passed).toBe(state.asked);
			await page.unroute(SEARCH);
		},
		result: found,
	});
	await expect(found).toContainText("Second PR");
	// PRs only: no Repos group.
	await expect(picker.getByRole("group", { name: "Repos" })).toHaveCount(0);
	if (isMobile) {
		expect(await tapHeight(found)).toBeGreaterThanOrEqual(40);
		expect(await tapHeight(box)).toBeGreaterThanOrEqual(40);
		await expectNoPageOverflow(page);
	}
	await press(found, isMobile);
	await expect(picker).toHaveCount(0, GIT_WAIT);
	// The PR's review, opened as Home opens it: the book is in it.
	const opened = await call<{ id: string; url: string }>(
		at(a.url, "/api/reviews"),
		{
			method: "POST",
			body: JSON.stringify({ pr: `${second.repo}#${second.number}` }),
		},
	);
	expect((await usedBooks(opened.url)).map((u) => u.id)).toEqual([book.id]);
});

test("loading: the strip and the book picker show skeletons, never only This review or no books", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(fixture);
	const a = await startCrb();
	const name = bookName("Kafka");
	const other = bookName("Postgres");
	const book = await createBook(a.url, name);
	await createBook(a.url, other, false);
	await define(a.url, {
		term: "Offset",
		definition: "A position.",
		books: [book.id],
	});
	// The review's glossary read held: its books aren't known yet.
	const hold = (pattern: RegExp) => {
		let release = () => {};
		const held = new Promise<void>((r) => {
			release = r;
		});
		const state = { asked: 0, passed: 0 };
		return {
			state,
			release,
			route: page.route(pattern, async (route) => {
				if (route.request().method() !== "GET") return route.continue();
				state.asked++;
				await held;
				await route.continue();
				state.passed++;
			}),
		};
	};
	const READ = /\/api\/r\/[^/]+\/glossary(\?.*)?$/;
	const glossaryRead = hold(READ);
	await glossaryRead.route;
	await openFiles(page, a.url);
	await expanded(fileSection(page, WORKER));
	await openList(page, isMobile);
	await expectLoadingThen({
		loading: strip(page).getByRole("status", { name: "Loading the books" }),
		empty: [glossary(page).getByTestId("glossary-empty")],
		release: async () => {
			glossaryRead.release();
			await expect
				.poll(() => glossaryRead.state.passed)
				.toBe(glossaryRead.state.asked);
			await page.unroute(READ);
		},
		result: stripBook(page, name),
	});
	await expect(strip(page)).not.toHaveAttribute("aria-busy");
	// The book picker: skeletons until your books are read.
	const BOOKS = /\/api\/books(\?.*)?$/;
	const booksRead = hold(BOOKS);
	await booksRead.route;
	await press(strip(page).getByRole("button", { name: "Add book" }), isMobile);
	await expectLoadingThen({
		loading: page.getByRole("status", { name: "Loading your books" }),
		empty: [page.getByText(/no books/i)],
		release: async () => {
			booksRead.release();
			await expect
				.poll(() => booksRead.state.passed)
				.toBe(booksRead.state.asked);
			await page.unroute(BOOKS);
		},
		result: picks(page).filter({ hasText: other }),
	});
	// The book in use isn't offered again.
	await expect(picks(page).filter({ hasText: name })).toHaveCount(0);
});

test("the since view: a book's terms underline and its strip works", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	const p = await pr(fixture);
	const a = await startCrb();
	const name = bookName("Domain");
	const book = await createBook(a.url, name);
	const entity = await define(a.url, {
		term: "Entity",
		definition: "One customer record.",
		books: [book.id],
	});
	const section = await openWorker(page, a.url);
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
	const entityTerm = added
		.locator("[data-glossary]")
		.filter({ hasText: "Entity" });
	await expect(entityTerm).toHaveAttribute("data-glossary", entity.id);
	// Its card names the book; the panel's strip filters to it.
	await press(entityTerm, isMobile);
	await expect(card(page).getByTestId("glossary-card-books")).toHaveText(name);
	await press(
		card(page).getByRole("button", { name: "Open in glossary" }),
		isMobile,
	);
	const g = glossary(page);
	await expect(g.getByTestId("glossary-book-chip")).toHaveText(name);
	await press(g.getByRole("button", { name: "Back" }), isMobile);
	await press(stripBook(page, name), isMobile);
	await expect(g.getByTestId("glossary-book-count")).toHaveText("1 term");
	await expect(g.getByTestId("glossary-row")).toHaveAttribute(
		"data-entry",
		entity.id,
	);
});

test("on a phone the strip wraps to two lines at most, then scrolls", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	test.skip(!isMobile, "the two-line cap is the phone's");
	await pr(fixture);
	const a = await startCrb();
	for (let i = 0; i < 6; i++) await createBook(a.url, bookName(`Book ${i}`));
	await openWorker(page, a.url);
	await openList(page, isMobile);
	const box = await strip(page).evaluate((el) => ({
		client: el.clientHeight,
		scroll: el.scrollHeight,
		chip: (el.querySelector("button") as HTMLElement).offsetHeight,
		max: Number.parseFloat(getComputedStyle(el).maxHeight),
		gap: Number.parseFloat(getComputedStyle(el).rowGap),
		pad: Number.parseFloat(getComputedStyle(el).paddingBottom),
	}));
	// Exactly two lines fit without scrolling (no 2px scroll).
	expect(box.max).toBeGreaterThanOrEqual(2 * box.chip + box.gap + box.pad);
	// Two 40px lines and the gap (and its 2px bottom padding): no more.
	expect(box.chip).toBeGreaterThanOrEqual(40);
	expect(box.client).toBeLessThanOrEqual(88);
	expect(box.client).toBeGreaterThanOrEqual(2 * box.chip);
	expect(box.scroll).toBeGreaterThan(box.client);
	await expectNoPageOverflow(page);
});

test("flair: the book header, the Books row and the pickers' titles are filigreed; the pickers paint over the canvas", async ({
	page,
	pr,
	startCrb,
	isMobile,
	expectConsoleError,
}) => {
	// The review picker reads Home's rows, whose fake avatars don't resolve.
	expectConsoleError(/ERR_NAME_NOT_RESOLVED/);
	await installAlpha(page);
	await pr(fixture);
	const a = await startCrb();
	const name = bookName("Kafka");
	const book = await createBook(a.url, name);
	await define(a.url, {
		term: "Offset",
		definition: "A position.",
		books: [book.id],
	});
	await openWorker(page, a.url);
	await openList(page, isMobile);
	const g = glossary(page);
	await press(stripBook(page, name), isMobile);
	// The book's header: its name and count between two hidden
	// flourishes; the heading's name is the book's alone.
	const header = g.getByTestId("glossary-book-header");
	const heading = header.getByRole("heading", { level: 3 });
	await expect(heading).toHaveAccessibleName(name);
	await expect(header.getByTestId("glossary-book-count")).toHaveText("1 term");
	const flourishes = header.getByTestId("flourish");
	await expect(flourishes).toHaveCount(2);
	for (const f of await flourishes.all()) {
		await expect(f).toBeVisible();
		await expect(f).toHaveAttribute("aria-hidden", "true");
	}
	const [l, n, c, r] = await Promise.all(
		[
			flourishes.first(),
			heading,
			header.getByTestId("glossary-book-count"),
			flourishes.last(),
		].map((x) => x.boundingBox()),
	);
	if (!l || !n || !c || !r) throw new Error("the header isn't laid out");
	expect(l.x + l.width).toBeLessThanOrEqual(n.x + 0.5);
	expect(c.x + c.width).toBeLessThanOrEqual(r.x + 0.5);
	// One line: the name and its flourishes share a row.
	expect(Math.abs(l.y + l.height / 2 - (n.y + n.height / 2))).toBeLessThan(4);
	if (isMobile) await expectNoPageOverflow(page);

	// The book picker: a popover on desktop, a sheet on a phone; its title
	// filigreed, everything in it on its own backing.
	const closeOf = (dialog: Locator) =>
		dialog.getByRole("button", { name: "Close", exact: true });
	const close = async (dialog: Locator) => {
		if (isMobile) await closeOf(dialog).tap();
		else await page.keyboard.press("Escape");
		await expect(dialog).toHaveCount(0);
	};
	await press(strip(page).getByRole("button", { name: "Add book" }), isMobile);
	const adding = page.getByRole("dialog", { name: "Add a book" });
	await expect(adding.getByTestId("book-new")).toBeVisible();
	await expect(
		page.getByRole("status", { name: "Loading your books" }),
	).toHaveCount(0);
	await expectFiligree(
		adding.getByRole("heading", { name: "Add a book" }),
		"Add a book",
		isMobile ? closeOf(adding) : undefined,
	);
	expect(await unbacked(page, adding)).toEqual([]);
	await close(adding);

	// The book's menu: titled with its name.
	await press(g.getByRole("button", { name: "Book actions" }), isMobile);
	const menu = page.getByRole("dialog", { name, exact: true });
	await expectFiligree(
		menu.getByRole("heading", { name, exact: true }),
		name,
		isMobile ? closeOf(menu) : undefined,
	);
	expect(await unbacked(page, menu)).toEqual([]);
	// The review picker, from the menu.
	await press(
		page.getByRole("button", { name: "Use in another review…" }),
		isMobile,
	);
	const title = `Use ${name} in…`;
	const reviews = page.getByRole("dialog", { name: title });
	await expect(reviews).toBeVisible();
	await expect(
		page.getByRole("status", { name: "Loading your reviews" }),
	).toHaveCount(0);
	await expectFiligree(
		reviews.getByRole("heading", { name: title }),
		title,
		isMobile ? closeOf(reviews) : undefined,
	);
	expect(await unbacked(page, reviews)).toEqual([]);
	if (isMobile) await expectNoPageOverflow(page);
	await close(reviews);

	// An entry's Books row: its label between flourishes too.
	await press(stripBook(page, "All"), isMobile);
	await press(
		g.getByTestId("glossary-row").filter({ hasText: "Offset" }),
		isMobile,
	);
	const books = g.getByRole("region", { name: "Books" });
	await expectFiligree(books.getByRole("heading", { name: "Books" }), "Books");
	// Books and Used in are siblings: one heading (centred, same type), one frame.
	const usedIn = g.getByTestId("glossary-used-in");
	await expectFiligree(
		usedIn.getByRole("heading", { name: "Used in" }),
		"Used in",
	);
	const look = async (section: Locator, label: string) => {
		const style = await section.evaluate((el) => {
			const h = el.querySelector("h3");
			if (!h) throw new Error("no heading");
			const css = getComputedStyle(h);
			const box = getComputedStyle(el);
			return {
				font: `${css.fontSize} ${css.fontWeight} ${css.letterSpacing} ${css.textTransform} ${css.color}`,
				frame: `${box.borderTopWidth} ${box.borderTopStyle} ${box.borderTopColor} ${box.paddingTop} ${box.rowGap}`,
			};
		});
		const [s, t] = await Promise.all([
			section.boundingBox(),
			section
				.getByRole("heading")
				.getByText(label, { exact: true })
				.boundingBox(),
		]);
		if (!s || !t) throw new Error("not laid out");
		// The label centred in its section.
		return { ...style, off: t.x + t.width / 2 - (s.x + s.width / 2) };
	};
	const [b, u] = await Promise.all([
		look(books, "Books"),
		look(usedIn, "Used in"),
	]);
	expect(b.font).toBe(u.font);
	expect(b.frame).toBe(u.frame);
	expect(Math.abs(b.off)).toBeLessThanOrEqual(1);
	expect(Math.abs(u.off)).toBeLessThanOrEqual(1);
});

test("an entry's book chip opens that book's view; Back returns to the entry, then to the list as it was left", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	await pr(fixture);
	const a = await startCrb();
	const name = bookName("Kafka");
	const book = await createBook(a.url, name);
	const otherName = bookName("Streams");
	const other = await createBook(a.url, otherName);
	await define(a.url, {
		term: "Offset",
		definition: "Offset defined.",
		books: [book.id, other.id],
	});
	await define(a.url, {
		term: "Rebalance",
		definition: "Rebalance defined.",
		books: [book.id],
	});
	await define(a.url, { term: "Entity", definition: "One record." });
	await openWorker(page, a.url);
	await openList(page, isMobile);
	const g = glossary(page);
	await expect(g.getByTestId("glossary-row")).toHaveCount(3);
	// Left on the other book's view.
	await press(stripBook(page, otherName), isMobile);
	await expect(g.getByTestId("glossary-row")).toHaveCount(1);
	await press(
		g.getByTestId("glossary-row").filter({ hasText: "Offset" }),
		isMobile,
	);
	const open = g.getByRole("button", { name: `Open book ${name}` });
	await expect(open).toBeVisible();
	if (isMobile) {
		expect(await tapHeight(open)).toBeGreaterThanOrEqual(40);
		expect(
			await tapHeight(g.getByRole("button", { name: `Take out of ${name}` })),
		).toBeGreaterThanOrEqual(40);
		await expectNoPageOverflow(page);
	}
	await press(open, isMobile);
	// The book's view: its header, its terms only, its strip chip pressed.
	await expect(g.getByTestId("glossary-book-name")).toHaveText(name);
	await expect(g.getByTestId("glossary-row")).toHaveCount(2);
	await expect(stripBook(page, name)).toHaveAttribute("aria-pressed", "true");
	await press(g.getByRole("button", { name: "Back" }), isMobile);
	await expect(g.getByTestId("glossary-entry")).toContainText("Offset");
	await expect(g.getByRole("region", { name: "Books" })).toBeVisible();
	// Back again: the list as it was left, the other book's view; the root
	// has no Back.
	await press(g.getByRole("button", { name: "Back" }), isMobile);
	await expect(stripBook(page, otherName)).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(g.getByTestId("glossary-book-name")).toHaveText(otherName);
	await expect(g.getByRole("button", { name: "Back" })).toHaveCount(0);
});

test("a term's card names its books; each opens that book's view, closing the card; Close puts the list back", async ({
	page,
	pr,
	startCrb,
	isMobile,
}, testInfo) => {
	await pr(fixture);
	const a = await startCrb();
	const name = bookName("Kafka");
	const book = await createBook(a.url, name);
	const otherName = bookName("Streams");
	const other = await createBook(a.url, otherName);
	await define(a.url, {
		term: "RoleMap",
		definition: "Tenant → Role lookup.",
		books: [other.id, book.id],
	});
	await define(a.url, {
		term: "Entity",
		definition: "One record.",
		books: [book.id],
	});
	await define(a.url, { term: "IngestQueue", definition: "The inbox." });
	const section = await openWorker(page, a.url);
	await press(term(section, LINE(2), "RoleMap"), isMobile);
	const books = card(page).getByTestId("glossary-card-books");
	// Both names, "·" between them (sorted by name, so either order).
	await expect(books).toHaveText(
		new RegExp(`^(${otherName} · ${name}|${name} · ${otherName})$`),
	);
	const open = card(page).getByRole("button", { name: `Open book ${name}` });
	await expect(open).toHaveText(name);
	if (isMobile) {
		expect(await tapHeight(open)).toBeGreaterThanOrEqual(40);
		await expectNoPageOverflow(page);
		await page.screenshot({ path: testInfo.outputPath("card-books.png") });
	}
	await press(open, isMobile);
	await expect(card(page)).toHaveCount(0);
	// The book's view: its header, its terms only, its strip chip pressed.
	const g = glossary(page);
	await expect(g.getByTestId("glossary-book-name")).toHaveText(name);
	await expect(g.getByTestId("glossary-row")).toHaveCount(2);
	await expect(stripBook(page, name)).toHaveAttribute("aria-pressed", "true");
	// Closed and opened again: the list as it was, every term.
	await closePanel(page, isMobile);
	await openList(page, isMobile);
	await expect(g.getByTestId("glossary-row")).toHaveCount(3);
	await expect(stripBook(page, name)).toHaveAttribute("aria-pressed", "false");
});

test("a book name at the limit truncates in the review picker's title, clear of Close, the page not overflowing", async ({
	page,
	pr,
	startCrb,
	isMobile,
	expectConsoleError,
}) => {
	// The review picker reads Home's rows, whose fake avatars don't resolve.
	expectConsoleError(/ERR_NAME_NOT_RESOLVED/);
	await pr(fixture);
	const a = await startCrb();
	// BOOK_LIMITS.name characters, this test's own (books are the server user's).
	const name = `${bookName("Kafka")} consumer groups, offsets and rebalances`
		.padEnd(BOOK_LIMITS.name, "s")
		.slice(0, BOOK_LIMITS.name);
	expect(name).toHaveLength(BOOK_LIMITS.name);
	await createBook(a.url, name);
	await openWorker(page, a.url);
	await openList(page, isMobile);
	const g = glossary(page);
	await press(stripBook(page, name), isMobile);
	await press(g.getByRole("button", { name: "Book actions" }), isMobile);
	await press(
		page.getByRole("button", { name: "Use in another review…" }),
		isMobile,
	);
	const title = `Use ${name} in…`;
	const dialog = page.getByRole("dialog", { name: title });
	const heading = dialog.getByRole("heading", { name: title });
	await expect(heading).toHaveAccessibleName(title);
	const label = heading.getByText(title, { exact: true });
	// The flourishes may shrink to nothing here: bounds, not visibility.
	const [h, l, d] = await Promise.all(
		[heading, label, dialog].map((x) => x.boundingBox()),
	);
	if (!h || !l || !d) throw new Error("the title isn't laid out");
	// One line, cut short: the label holds more than it shows.
	expect(await label.evaluate((el) => el.getClientRects().length)).toBe(1);
	expect(await label.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(
		true,
	);
	// The heading and its label end inside the picker, short of Close.
	expect(l.x + l.width).toBeLessThanOrEqual(h.x + h.width + 0.5);
	expect(h.x + h.width).toBeLessThanOrEqual(d.x + d.width + 0.5);
	if (isMobile) {
		const close = dialog.getByRole("button", { name: "Close", exact: true });
		const c = await close.boundingBox();
		if (!c) throw new Error("no Close");
		expect(h.x + h.width).toBeLessThanOrEqual(c.x + 0.5);
		expect(l.x + l.width).toBeLessThanOrEqual(c.x + 0.5);
	}
	await expectNoPageOverflow(page);
});
