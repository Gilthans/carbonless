import type { Locator, Page } from "@playwright/test";
import { reviewThread, threadComment } from "../test/fake-gh/scenario";
import { expect, test } from "./agent-ui";
import {
	card,
	cardToggle,
	chapterCard,
	chapterItem,
	elsewhereRow,
	joinAgent,
	markRead,
	outline,
	outlineRow,
	type SplitChapter,
	splitWith,
	strip,
	withOutline,
} from "./chapters-ui";
import {
	clicksReady,
	expectNoPageOverflow,
	fileAction,
	fileActionButton,
	fileSection,
	marksReady,
	marksStored,
	progress,
	tapFilesButton,
	withTree,
} from "./files-ui";
import { expectLoadingThen, installClock, reviewPage } from "./fixtures";

/**
 * Review chapters, step 3 (CAR-538): the strip in the since view counts
 * what is new in each chapter; a chapter with nothing new, one the push
 * emptied, the held reads and the phone. Every split is
 * made through the agent's MCP tools, on invented files.
 */
const GIT_WAIT = { timeout: 30_000 };
const lines = (n: number, name: string) =>
	Array.from({ length: n }, (_, i) => `${name} ${i + 1}`);
const text = (ls: string[]) => `${ls.join("\n")}\n`;
const edit = (ls: string[], at: number[]) =>
	text(ls.map((l, i) => (at.includes(i + 1) ? `${l} v1` : l)));

const A = lines(20, "alpha");
const B = lines(20, "beta");
const D = lines(20, "delta");
// a.ts: lines 3 and 15 change; b.ts: 5 and 15; c.ts: new, 3 lines; d.ts: 2.
const fixture = {
	base: {
		"src/a.ts": text(A),
		"src/b.ts": text(B),
		"src/d.ts": text(D),
	},
	files: [
		{
			message: "edits and a new file",
			files: {
				"src/a.ts": edit(A, [3, 15]),
				"src/b.ts": edit(B, [5, 15]),
				"src/c.ts": text(lines(3, "gamma")),
				"src/d.ts": edit(D, [2]),
			},
		},
	],
};

const whole = (path: string) => ({ path, whole: true });

/** Core: b.ts; Gamma: c.ts; Rest: a.ts and d.ts. */
const THREE: SplitChapter[] = [
	{ title: "Core", files: [whole("src/b.ts")] },
	{ title: "Gamma", files: [whole("src/c.ts")] },
	{ title: "Rest", files: [whole("src/a.ts"), whole("src/d.ts")] },
];

/** b.ts gains line 10, between two of Core's rows: Core's (2 lines new). */
const PUSH = {
	message: "a push",
	files: { "src/b.ts": edit(B, [5, 10, 15]) },
};

/**
 * The push takes c.ts back (read at PS 1, so its clusters are gone ones):
 * Gamma is emptied, its 3 lines removed since.
 */
const TAKE_BACK = { message: "take c back", files: {}, delete: ["src/c.ts"] };

const REREVIEW = "**/api/r/*/rereview?*";
const COMPARED = "**/api/r/*/chapters?patchset=1*";

type Fixtures = Parameters<Parameters<typeof test>[2]>[0];

/**
 * A PR on its own crb, an agent joined, THREE stored on PS 1, then `push` and the since view of the new head
 * opened, after `before` (routes to hold).
 */
async function sinceOf(
	{ page, pr, agentCrb }: Pick<Fixtures, "page" | "pr" | "agentCrb">,
	push: { message: string; files: Record<string, string>; delete?: string[] },
	opts: {
		before?: (at: {
			p: Awaited<ReturnType<Fixtures["pr"]>>;
			head: string;
		}) => Promise<unknown>;
		/** Another PR and split than `fixture` and THREE; `read`: files marked read at PS 1. */
		fixture?: Parameters<Fixtures["pr"]>[0];
		split?: SplitChapter[];
		read?: string[];
		/** Open the since view on this chapter's page (its title). */
		chapter?: string;
		/** What it opens at the end: the since view from PS 1 (default), or the full diff. */
		from?: "1" | "branch";
		/**
		 * The split is made on the pushed head (its rows are that head's),
		 * not on PS 1: this file's mark there starts PS 2 first.
		 */
		splitAfter?: string;
	} = {},
) {
	await installClock(page);
	const p = await pr(opts.fixture ?? fixture);
	const s = await agentCrb({ spawn: false });
	await page.goto(reviewPage(s.url, "files"));
	await expect(progress(page)).toBeVisible();
	const agent = await joinAgent(page, s.url);
	let ids = opts.splitAfter
		? new Map<string, string>()
		: await splitWith(agent, opts.split ?? THREE);
	// The marks go straight to the server (CAR-647): made on the page they
	// took a page load and the wait for the carry, and the longest test here
	// ran out of time on a slow CI runner.
	const read = opts.read ?? (push === TAKE_BACK ? ["src/c.ts"] : []);
	if (read.length > 0) await markRead(s.url, read);
	const head = p.moveHead(push);
	await opts.before?.({ p, head });
	if (opts.splitAfter) {
		await markRead(s.url, [opts.splitAfter], `head=${head}`);
		ids = await splitWith(agent, opts.split ?? THREE);
	}
	const chapter = opts.chapter ? `&chapter=${ids.get(opts.chapter)}` : "";
	await page.goto(
		reviewPage(
			s.url,
			"files",
			`?head=${head}&from=${opts.from ?? "1"}${chapter}`,
		),
	);
	return { head, url: s.url, ids, p };
}

/** A route held until released; counts what it held. */
async function hold(page: Page, url: string) {
	let release = () => {};
	const held = new Promise<void>((r) => {
		release = r;
	});
	let asked = 0;
	await page.route(url, async (route) => {
		asked++;
		await held;
		await route.continue();
	});
	return { release, asked: () => asked };
}

const unplaced = (page: Page): Locator =>
	strip(page).getByTestId("chapter-strip-unplaced");

/**
 * A since page's arrival opens its first card with something new left, a
 * frame after the page shows. A test waits for that open, never toggles
 * the card: a tap racing the arrival closes the card it just opened.
 */
const arrivedOpen = (c: Locator) =>
	expect(cardToggle(c)).toHaveAttribute("aria-expanded", "true");

test.use({ crbServer: "own" });

test("after a push the strip counts what is new in each chapter; reading it brings the tick back", async ({
	page,
	pr,
	agentCrb,
}) => {
	await sinceOf({ page, pr, agentCrb }, PUSH);
	await expect(chapterItem(page, 1)).toHaveAccessibleName(
		"1 Core, 2 lines to read",
		GIT_WAIT,
	);
	await expect(chapterItem(page, 1)).not.toHaveAttribute("data-done");
	await expect(chapterItem(page, 1)).toContainText("2");
	// Nothing new in Gamma or Rest: dimmed, no count, no tick.
	for (const [n, name] of [
		[2, "2 Gamma"],
		[3, "3 Rest"],
	] as const) {
		await expect(chapterItem(page, n)).toHaveAccessibleName(
			`${name}, nothing new since PS1`,
		);
		await expect(chapterItem(page, n)).toHaveAttribute("data-dim", "true");
		await expect(chapterItem(page, n)).not.toHaveAttribute("data-done");
	}
	await expect(unplaced(page)).toHaveCount(0);
	// Read b.ts's new line: Core's tick is back.
	const b = fileSection(page, "src/b.ts");
	await cardToggle(b).click();
	await marksReady(page, b);
	await b
		.getByRole("checkbox", { name: "Mark cluster reviewed" })
		.first()
		.click();
	await marksStored(page);
	await expect(chapterItem(page, 1)).toHaveAttribute("data-done", "true");
	await expect(chapterItem(page, 1)).toHaveAccessibleName("1 Core, reviewed");
});

test("a chapter the push emptied is dimmed and struck with its removed lines to read; on the full diff it is dimmed with No lines", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { head, url } = await sinceOf({ page, pr, agentCrb }, TAKE_BACK);
	const gamma = chapterItem(page, 2);
	await expect(gamma).toHaveAccessibleName(
		"2 Gamma, PS2 removed its lines, 3 lines to read",
		GIT_WAIT,
	);
	await expect(gamma).toHaveAttribute("data-dim", "true");
	await expect(gamma).not.toHaveAttribute("data-done");
	// Struck where its title shows (a phone shows the number alone).
	if (test.info().project.name !== "phone")
		await expect(gamma.getByTestId("chapter-strip-title")).toHaveClass(
			/line-through/,
		);
	await expect(gamma.getByTestId("chapter-strip-count")).toHaveText("3");
	await expect(unplaced(page)).toHaveCount(0);
	// The same head's full diff: dimmed, No lines, never a tick.
	await page.goto(reviewPage(url, "files", `?head=${head}&from=branch`));
	await expect(gamma).toHaveAccessibleName("2 Gamma, No lines", GIT_WAIT);
	await expect(gamma).toHaveAttribute("data-dim", "true");
	await expect(gamma).not.toHaveAttribute("data-done");
});

test("while the answer and the compared split are held the strip is skeletons, never a count or nothing new; the result moves nothing", async ({
	page,
	pr,
	agentCrb,
}) => {
	let answer = { release: () => {}, asked: () => 0 };
	let compared = { release: () => {}, asked: () => 0 };
	await sinceOf({ page, pr, agentCrb }, TAKE_BACK, {
		before: async () => {
			answer = await hold(page, REREVIEW);
			compared = await hold(page, COMPARED);
		},
	});
	const row = strip(page);
	await expect(row).toHaveAttribute("data-state", "loading", GIT_WAIT);
	await expect(row).toHaveAttribute("aria-busy", "true");
	await expect(row.getByTestId("chapter-strip-skeleton").first()).toBeVisible();
	await expect(row.getByTestId("chapter-strip-item")).toHaveCount(0);
	await expect(row.getByTestId("chapter-strip-count")).toHaveCount(0);
	const before = await row.boundingBox();
	const barBefore = await progress(page).boundingBox();
	await expect.poll(answer.asked).toBeGreaterThan(0);
	answer.release();
	// The answer names a gone file: the compared split is asked, and waited for.
	await expect.poll(compared.asked).toBeGreaterThan(0);
	await expect(row).toHaveAttribute("data-state", "loading");
	await expect(row.getByText(/nothing new/)).toHaveCount(0);
	compared.release();
	await expect(row).toHaveAttribute("data-state", "ready", GIT_WAIT);
	await expect(chapterItem(page, 2)).toHaveAccessibleName(
		/^2 Gamma, PS2 removed its lines/,
	);
	const after = await row.boundingBox();
	expect(after?.height).toBe(before?.height);
	expect((await progress(page).boundingBox())?.y).toBe(barBefore?.y);
});

test("a compared split that can't be read: the taken-back lines are Unplaced, an icon says why, and Retry places them", async ({
	page,
	pr,
	agentCrb,
	expectConsoleError,
}) => {
	expectConsoleError(/status of 500/);
	let fail = true;
	await sinceOf({ page, pr, agentCrb }, TAKE_BACK, {
		before: () =>
			page.route(COMPARED, (route) =>
				fail
					? route.fulfill({ status: 500, body: '{"error":"boom"}' })
					: route.continue(),
			),
	});
	await expect(unplaced(page)).toHaveAccessibleName(
		"Unplaced, 3 lines to read",
		GIT_WAIT,
	);
	await expect(
		strip(page).getByRole("img", { name: "PS1's chapters couldn't be read" }),
	).toBeVisible();
	await expect(chapterItem(page, 2)).toHaveAccessibleName(
		/^2 Gamma, PS2 removed its lines$/,
	);
	fail = false;
	await strip(page)
		.getByRole("button", { name: "Retry PS1's chapters" })
		.click();
	await expect(chapterItem(page, 2)).toHaveAccessibleName(
		"2 Gamma, PS2 removed its lines, 3 lines to read",
		GIT_WAIT,
	);
	await expect(unplaced(page)).toHaveCount(0);
});

test("on a phone the since strip, wider than the screen, scrolls inside itself, its items 40 px tall, the page never sideways; its tips show on a tap", async ({
	page,
	pr,
	agentCrb,
	expectConsoleError,
}) => {
	test.skip(test.info().project.name !== "phone", "the phone's layout");
	expectConsoleError(/status of 500/);
	await page.setViewportSize({ width: 360, height: 740 });
	// The compared split fails: Unplaced, the icon and Retry widen the row.
	await sinceOf({ page, pr, agentCrb }, TAKE_BACK, {
		before: () =>
			page.route(COMPARED, (route) =>
				route.fulfill({ status: 500, body: '{"error":"boom"}' }),
			),
	});
	const failed = strip(page).getByTestId("chapter-strip-compared-failed");
	await expect(failed).toBeVisible(GIT_WAIT);
	await expectNoPageOverflow(page);
	for (const item of await strip(page).getByRole("button").all()) {
		const box = await item.boundingBox();
		expect(box?.height).toBeGreaterThanOrEqual(40);
		expect(box?.width).toBeGreaterThanOrEqual(40);
	}
	const row = strip(page);
	expect(await row.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(
		true,
	);
	await row.evaluate((el) => {
		el.scrollLeft = el.scrollWidth;
	});
	expect(await row.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
	expect(await page.evaluate(() => window.scrollX)).toBe(0);
	const tip = page.locator('[role="tooltip"]:not([hidden])');
	// The failed compared split's icon says why on a tap.
	await failed.tap();
	await expect(tip).toContainText("PS1's chapters couldn't be read");
	// The tip of a dimmed chapter is reachable on touch.
	await chapterItem(page, 2).tap();
	await expect(tip).toContainText("PS2 removed its lines");
	await expectNoPageOverflow(page);
});

test("the since view's list counts each chapter by what is new in it and opens its since page; on the full diff the list is closed until asked", async ({
	page,
	pr,
	agentCrb,
}) => {
	await sinceOf({ page, pr, agentCrb }, PUSH);
	await expect(chapterItem(page, 1)).toHaveAccessibleName(
		"1 Core, 2 lines to read",
		GIT_WAIT,
	);
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await strip(page).getByRole("button", { name: "All chapters" }).click();
	const list = page.getByRole("dialog", { name: "Chapters" });
	await expect(
		list.getByRole("button", { name: /^1 Core, / }),
	).toHaveAccessibleName("1 Core, 2 lines to read");
	await expect(
		list.getByRole("button", { name: /^2 Gamma, / }),
	).toHaveAccessibleName("2 Gamma, nothing new since PS1");
	await expect(
		list.getByRole("button", { name: /^2 Gamma, / }),
	).toHaveAttribute("data-dim", "true");
	await expect(list.getByRole("button", { name: /^Unplaced/ })).toHaveCount(0);
	await list.getByRole("button", { name: /^1 Core, / }).click();
	await expect(sincePage(page)).toHaveAttribute("data-state", "new");
	await expect(chapterCard(page, 1)).toHaveAccessibleName(/Core/);
	await expectNoPageOverflow(page);
	// The full diff, in the page: the strip's list stays closed.
	await page.getByTestId("ps-dot-branch").click();
	await page
		.getByRole("dialog", { name: /details/ })
		.getByRole("button", { name: "Comparison Base" })
		.click();
	const button = strip(page).getByRole("button", { name: "All chapters" });
	await expect(button).toBeVisible(GIT_WAIT);
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await button.click();
	await expect(page.getByRole("dialog")).toHaveCount(1);
});

/** The since page of a chapter (Task 4), and a file's card on it. */
const sincePage = (page: Page) => page.getByTestId("chapter-since-page");
const sinceCard = (page: Page, path: string) =>
	sincePage(page).getByRole("region", { name: path, exact: true });

test("a chapter's since page shows what is new in it; its mark all reads it and the strip ticks it", async ({
	page,
	pr,
	agentCrb,
}) => {
	await sinceOf({ page, pr, agentCrb }, PUSH);
	await expect(chapterItem(page, 1)).toHaveAccessibleName(
		"1 Core, 2 lines to read",
		GIT_WAIT,
	);
	await chapterItem(page, 1).click();
	await expect(sincePage(page)).toHaveAttribute("data-state", "new");
	await expect(chapterCard(page, 1)).toHaveAccessibleName(/Core/);
	await expect(sinceCard(page, "src/b.ts")).toBeVisible();
	// Only Core's: nothing of All's other files.
	await expect(sincePage(page).getByRole("region")).toHaveCount(2);
	await expect(page.getByText(/^nothing new since/)).toHaveCount(0);
	await expect(progress(page)).toHaveAttribute(
		"aria-valuetext",
		/\b0 \/ 2 lines/,
	);
	await expectNoPageOverflow(page);
	const b = sinceCard(page, "src/b.ts");
	await arrivedOpen(b);
	await marksReady(page, b);
	await fileAction(b, "Mark remaining reviewed");
	await marksStored(page);
	await expect(chapterItem(page, 1)).toHaveAttribute("data-done", "true");
	await expect(progress(page)).toHaveAttribute(
		"aria-valuetext",
		/\b2 \/ 2 lines/,
	);
});

test("a since page with no interdiff: the chapter's card draws no lines, its bulk marks are off and say why, the strip still counts it, nothing reads as reviewed", async ({
	page,
	pr,
	agentCrb,
}) => {
	await sinceOf({ page, pr, agentCrb }, PUSH, {
		chapter: "Core",
		// The engine couldn't build the interdiff: its answer says so, and
		// the since hunks are empty (the server's own shape then).
		before: async () => {
			await page.route(REREVIEW, async (route) => {
				const res = await route.fetch();
				const body = await res.json();
				await route.fulfill({
					response: res,
					json: { ...body, interdiff: "unavailable" },
				});
			});
			await page.route(/\/files\/\d+\/hunks\?.*from=1/, async (route) => {
				const res = await route.fetch();
				const body = await res.json();
				await route.fulfill({
					response: res,
					json: { ...body, hunks: [], pieces: [] },
				});
			});
		},
	});
	await expect(sincePage(page)).toBeVisible(GIT_WAIT);
	const b = sinceCard(page, "src/b.ts");
	await expect(b).toBeVisible(GIT_WAIT);
	// The page's arrival opens it (never toggled here: a tap racing the
	// arrival would close it).
	await arrivedOpen(b);
	// No lines drawn: neither the push's nor PS 1's.
	await expect(b.getByText(/beta \d+ v1/)).toHaveCount(0);
	for (const action of ["Mark remaining reviewed", "Cross off file"]) {
		const button = fileActionButton(b, action);
		await expect(button).toBeDisabled();
		await expect(button).toHaveAccessibleDescription(/interdiff/i);
	}
	// The strip counts it; nothing reads as reviewed.
	await expect(chapterItem(page, 1)).toHaveAccessibleName(
		/^1 Core, \d+ lines? to read$/,
	);
	await expect(chapterItem(page, 1)).not.toHaveAttribute("data-done", "true");
	await expect(b.getByRole("checkbox", { checked: true })).toHaveCount(0);
	await expect(progress(page)).toHaveAttribute(
		"aria-valuetext",
		/^0%, 0 \/ \d+ lines? reviewed/,
	);
});

test("a chapter with nothing new says so and reads the whole chapter on the full diff; the since view comes back on the chapter", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { head, url, ids } = await sinceOf({ page, pr, agentCrb }, PUSH, {
		chapter: "Gamma",
	});
	await expect(sincePage(page)).toHaveAttribute("data-state", "none", GIT_WAIT);
	await expect(chapterCard(page, 1)).toHaveAccessibleName(/Gamma/);
	await expect(page.getByTestId("chapter-since-empty")).toHaveText(
		/nothing new since PS1/,
	);
	await expect(sincePage(page).getByRole("region")).toHaveCount(1);
	await page.getByRole("button", { name: "Read the whole chapter" }).click();
	// The full diff, on Gamma's page: its card and c.ts's.
	const gamma = ids.get("Gamma") as string;
	await expect(page).toHaveURL(new RegExp(`chapter=${gamma}`));
	await expect(page).not.toHaveURL(/from=1/);
	await expect(card(page, gamma, "src/c.ts")).toBeVisible(GIT_WAIT);
	await expect(sincePage(page)).toHaveCount(0);
	// The since view again, on the chapter: its since page.
	await page.goto(
		reviewPage(url, "files", `?head=${head}&from=1&chapter=${gamma}`),
	);
	await expect(sincePage(page)).toHaveAttribute("data-state", "none", GIT_WAIT);
});

test("a chapter the push emptied says PS2 removed its lines, and its removed file is its card", async ({
	page,
	pr,
	agentCrb,
}) => {
	await sinceOf({ page, pr, agentCrb }, TAKE_BACK, { chapter: "Gamma" });
	await expect(sincePage(page)).toHaveAttribute(
		"data-state",
		"emptied",
		GIT_WAIT,
	);
	await expect(page.getByTestId("chapter-since-empty")).toHaveText(
		"PS2 removed its lines",
	);
	await expect(sinceCard(page, "src/c.ts")).toBeVisible();
	await expect(sinceCard(page, "src/b.ts")).toHaveCount(0);
	await expectNoPageOverflow(page);
});

test("while the answer is held a chapter's since page is a skeleton, never nothing new; then the page", async ({
	page,
	pr,
	agentCrb,
}) => {
	let gate: Awaited<ReturnType<typeof hold>> | undefined;
	await sinceOf({ page, pr, agentCrb }, PUSH, {
		chapter: "Gamma",
		before: async () => {
			gate = await hold(page, REREVIEW);
		},
	});
	await expectLoadingThen({
		loading: page.getByTestId("chapter-page-loading"),
		empty: [page.getByTestId("chapter-since-empty"), sincePage(page)],
		release: () => gate?.release(),
		result: page.getByTestId("chapter-since-empty"),
		timeout: GIT_WAIT.timeout,
	});
	await expect(page.getByTestId("chapter-page-loading")).toHaveCount(0);
});

// e.ts: lines 3 to 6 change (one cluster); Core holds its rows 3 and 4,
// Rest the rest. The push rewrites all four: one since piece, cut.
const E = lines(20, "epsilon");
const F = lines(5, "phi");
const CUT_FIXTURE = {
	base: { "src/e.ts": text(E), "src/f.ts": text(F) },
	files: [
		{
			message: "an edit",
			files: { "src/e.ts": edit(E, [3, 4, 5, 6]), "src/f.ts": edit(F, [2]) },
		},
	],
};
const CUT: SplitChapter[] = [
	{
		title: "Core",
		files: [{ path: "src/e.ts", old: [[3, 4]], new: [[3, 4]] }],
	},
	{
		title: "Rest",
		files: [{ path: "src/e.ts", rest: true }, whole("src/f.ts")],
	},
];
const CUT_PUSH = {
	message: "again",
	files: {
		"src/e.ts": text(E.map((l, i) => (i >= 2 && i <= 5 ? `${l} v2` : l))),
	},
};

test("a since piece in two chapters: each page shows its lines and a row for the rest; mark all on one leaves the other's unread", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { ids } = await sinceOf({ page, pr, agentCrb }, CUT_PUSH, {
		fixture: CUT_FIXTURE,
		split: CUT,
		read: ["src/e.ts"],
		chapter: "Core",
		splitAfter: "src/f.ts",
	});
	const core = ids.get("Core") as string;
	const e = card(page, core, "src/e.ts");
	await expect(e).toBeVisible(GIT_WAIT);
	await arrivedOpen(e);
	await marksReady(page, e);
	await expect(elsewhereRow(e)).toHaveAccessibleName(
		"2 lines in chapter 2, Rest",
	);
	await fileAction(e, "Mark remaining reviewed");
	await marksStored(page);
	await expect(chapterItem(page, 1)).toHaveAttribute("data-done", "true");
	await expect(chapterItem(page, 2)).toHaveAccessibleName(
		"2 Rest, 2 lines to read",
	);
	// Rest's page: its two lines, and Core's in one row.
	await chapterItem(page, 2).click();
	const rest = card(page, ids.get("Rest") as string, "src/e.ts");
	await arrivedOpen(rest);
	await marksReady(page, rest);
	await expect(elsewhereRow(rest)).toHaveAccessibleName(
		/^\d+ lines in chapter 1, Core$/,
	);
	await expect(
		rest.getByRole("checkbox", { name: /Mark .*reviewed/ }).first(),
	).not.toBeChecked();
});

test("a since piece in two chapters marked two ways reads open on both pages; either card's own marks get out of it", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { ids } = await sinceOf({ page, pr, agentCrb }, CUT_PUSH, {
		fixture: CUT_FIXTURE,
		split: CUT,
		read: ["src/e.ts"],
		chapter: "Core",
		splitAfter: "src/f.ts",
	});
	// Core's share crossed off.
	const core = card(page, ids.get("Core") as string, "src/e.ts");
	await expect(core).toBeVisible(GIT_WAIT);
	await arrivedOpen(core);
	await marksReady(page, core);
	await fileAction(core, "Cross off file");
	await marksStored(page);
	await expect(chapterItem(page, 1)).toHaveAttribute("data-done", "true");
	// Rest's share reviewed: the piece is mixed, both chapters read open.
	await chapterItem(page, 2).click();
	const rest = card(page, ids.get("Rest") as string, "src/e.ts");
	await arrivedOpen(rest);
	await marksReady(page, rest);
	await fileAction(rest, "Mark remaining reviewed");
	await marksStored(page);
	await expect(chapterItem(page, 1)).not.toHaveAttribute("data-done", "true");
	// The way out on Rest's page: its own share can be undone, or crossed
	// off to agree with Core's.
	await expect(fileActionButton(rest, "Unmark reviewed")).toBeEnabled();
	await expect(fileActionButton(rest, "Cross off file")).toBeEnabled();
	await fileAction(rest, "Cross off file");
	await marksStored(page);
	await expect(chapterItem(page, 1)).toHaveAttribute("data-done", "true");
	await expect(fileActionButton(rest, "Undo cross-off")).toBeVisible();
});

test("a chapter's since page with something new and PS1's chapters unread: Retry moves nothing", async ({
	page,
	pr,
	agentCrb,
	expectConsoleError,
}) => {
	expectConsoleError(/status of 500/);
	let fail = true;
	// Core has something new; the taken-back c.ts needs PS1's chapters.
	await sinceOf(
		{ page, pr, agentCrb },
		{ ...PUSH, delete: ["src/c.ts"] },
		{
			chapter: "Core",
			read: ["src/c.ts"],
			before: () =>
				page.route(COMPARED, (route) =>
					fail
						? route.fulfill({ status: 500, body: '{"error":"boom"}' })
						: route.continue(),
				),
		},
	);
	const failed = page.getByTestId("chapter-since-compared-failed");
	await expect(failed).toBeVisible(GIT_WAIT);
	const b = sinceCard(page, "src/b.ts");
	await expect(b).toBeVisible();
	const before = await b.boundingBox();
	fail = false;
	await failed.getByRole("button", { name: "Retry PS1's chapters" }).click();
	await expect(failed).toHaveCount(0, GIT_WAIT);
	await expect(page.getByTestId("chapter-since-failed-slot")).toHaveCount(1);
	expect((await b.boundingBox())?.y).toBe(before?.y);
});

test("a chapter's since page with PS1's chapters unread says so, never nothing new; Retry reads them", async ({
	page,
	pr,
	agentCrb,
	expectConsoleError,
}) => {
	expectConsoleError(/status of 500/);
	let fail = true;
	// Core (b.ts) has nothing new; the taken-back c.ts needs PS1's chapters.
	await sinceOf({ page, pr, agentCrb }, TAKE_BACK, {
		chapter: "Core",
		before: () =>
			page.route(COMPARED, (route) =>
				fail
					? route.fulfill({ status: 500, body: '{"error":"boom"}' })
					: route.continue(),
			),
	});
	const failed = page.getByTestId("chapter-since-compared-failed");
	await expect(failed).toBeVisible(GIT_WAIT);
	await expect(
		failed.getByRole("img", { name: "PS1's chapters couldn't be read" }),
	).toBeVisible();
	await expect(page.getByTestId("chapter-since-empty")).toHaveCount(0);
	await expect(sincePage(page).getByText(/nothing new since/)).toHaveCount(0);
	fail = false;
	await failed.getByRole("button", { name: "Retry PS1's chapters" }).click();
	await expect(page.getByTestId("chapter-since-empty")).toHaveText(
		/nothing new since PS1/,
		GIT_WAIT,
	);
	await expect(failed).toHaveCount(0);
});

// MOVE_FIXTURE: CUT_FIXTURE and g.ts, Rest's too; the push changes g.ts as well.
const G = lines(5, "gimel");
const MOVE_FIXTURE = {
	base: { ...CUT_FIXTURE.base, "src/g.ts": text(G) },
	files: [
		{
			message: "an edit",
			files: {
				...(CUT_FIXTURE.files[0]?.files ?? {}),
				"src/g.ts": edit(G, [2]),
			},
		},
	],
};
const MOVE: SplitChapter[] = [
	CUT[0] as SplitChapter,
	{
		title: "Rest",
		files: [
			{ path: "src/e.ts", rest: true },
			whole("src/f.ts"),
			whole("src/g.ts"),
		],
	},
];
const MOVE_PUSH = {
	message: "again",
	files: { ...CUT_PUSH.files, "src/g.ts": edit(G, [2, 4]) },
};

test("finishing a since card moves on by the page's parts: once the page has nothing left the card closes, though the file has lines left in another chapter", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { ids } = await sinceOf({ page, pr, agentCrb }, MOVE_PUSH, {
		fixture: MOVE_FIXTURE,
		split: MOVE,
		read: ["src/e.ts"],
		chapter: "Rest",
		splitAfter: "src/f.ts",
	});
	const rest = ids.get("Rest") as string;
	const e = card(page, rest, "src/e.ts");
	const g = card(page, rest, "src/g.ts");
	await expect(e).toBeVisible(GIT_WAIT);
	await arrivedOpen(e);
	await marksReady(page, e);
	await fileAction(e, "Mark remaining reviewed");
	await marksStored(page);
	// Rest's part of e.ts is read: on to g.ts.
	await expect(cardToggle(g)).toHaveAttribute("aria-expanded", "true");
	await expect(cardToggle(e)).toHaveAttribute("aria-expanded", "false");
	await marksReady(page, g);
	await fileAction(g, "Mark remaining reviewed");
	await marksStored(page);
	// Nothing left on Rest's page: g.ts closes and e.ts (Core's lines left) stays closed.
	await expect(chapterItem(page, 2)).toHaveAttribute("data-done", "true");
	await expect(cardToggle(g)).toHaveAttribute("aria-expanded", "false");
	await expect(cardToggle(e)).toHaveAttribute("aria-expanded", "false");
	await expect(chapterItem(page, 1)).not.toHaveAttribute("data-done", "true");
});

// a.ts at PS 1: lines 3 and 15 change (two clusters); Core holds line 3,
// Rest the rest. The push puts a.ts back: a gone file, a piece in each.
const GONE_SPLIT: SplitChapter[] = [
	{
		title: "Core",
		files: [
			{ path: "src/a.ts", old: [[3, 3]], new: [[3, 3]] },
			whole("src/b.ts"),
		],
	},
	{
		title: "Rest",
		files: [
			{ path: "src/a.ts", rest: true },
			whole("src/c.ts"),
			whole("src/d.ts"),
		],
	},
];
const PUT_BACK = { message: "put a back", files: { "src/a.ts": text(A) } };

test("a gone file in two chapters: each page's card draws its own piece and a row for the other's; mark all on one leaves the other chapter unread", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { ids } = await sinceOf({ page, pr, agentCrb }, PUT_BACK, {
		split: GONE_SPLIT,
		read: ["src/a.ts"],
		chapter: "Core",
	});
	const a = card(page, ids.get("Core") as string, "src/a.ts");
	await expect(a).toBeVisible(GIT_WAIT);
	await arrivedOpen(a);
	await marksReady(page, a);
	// Rest's piece behind its row (the lines put back are Unplaced's).
	await expect(
		elsewhereRow(a).filter({ hasText: /in 2/ }),
	).toHaveAccessibleName(/^\d+ lines? in chapter 2, Rest$/);
	await fileAction(a, "Mark remaining reviewed");
	await marksStored(page);
	await expect(chapterItem(page, 1)).toHaveAttribute("data-done", "true");
	await expect(chapterItem(page, 2)).toHaveAccessibleName(
		/^2 Rest, \d+ lines? to read$/,
	);
	// Rest's page: its piece unread, Core's behind a row.
	await chapterItem(page, 2).click();
	const rest = card(page, ids.get("Rest") as string, "src/a.ts");
	await arrivedOpen(rest);
	await marksReady(page, rest);
	await expect(
		elsewhereRow(rest).filter({ hasText: /in 1/ }),
	).toHaveAccessibleName(/^\d+ lines? in chapter 1, Core$/);
	await expect(
		rest.getByRole("checkbox", { name: /Mark .*reviewed/ }).first(),
	).not.toBeChecked();
	await expect(fileActionButton(rest, "Mark remaining reviewed")).toBeEnabled();
});

test("a file deleted since reads deleted on its chapter's since page, in the outline and on its card, and in All's tree (CAR-565)", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { ids } = await sinceOf({ page, pr, agentCrb }, TAKE_BACK, {
		chapter: "Gamma",
	});
	const c = card(page, ids.get("Gamma") as string, "src/c.ts");
	await expect(c).toHaveAttribute("data-gone-file", "src/c.ts", GIT_WAIT);
	const says = async (at: Locator) => {
		await expect(at.getByTestId("change-kind")).toHaveAttribute(
			"data-kind",
			"deleted",
		);
		await expect(at.getByTestId("change-count")).toHaveText("+0 −3");
	};
	await says(c.locator("header"));
	await withOutline(page, async () => {
		await says(outlineRow(page, "src/c.ts"));
	});
	await expectNoPageOverflow(page);
	await strip(page).getByTestId("chapter-strip-all").click();
	await withTree(page, async (tree) => {
		await says(
			tree.getByTestId("tree-gone").getByRole("button", { name: /c\.ts/ }),
		);
	});
});

test("All in the since view: a file's header and each since piece carry their chapter's chip, a title with markup as text; a chip opens that chapter's since page", async ({
	page,
	pr,
	agentCrb,
}) => {
	const title = "<i>Core</i>";
	const split = THREE.map((c) => (c.title === "Core" ? { ...c, title } : c));
	await sinceOf({ page, pr, agentCrb }, PUSH, { split });
	const b = fileSection(page, "src/b.ts");
	const head = b.getByTestId("file-chapter-chip");
	await expect(head).toHaveCount(1, GIT_WAIT);
	await expect(head).toHaveAccessibleName(new RegExp(`^1 ${title}, `));
	// No chip on a file with nothing new.
	await expect(
		fileSection(page, "src/a.ts").getByTestId("file-chapter-chip"),
	).toHaveCount(0);
	await cardToggle(b).click();
	await marksReady(page, b);
	const piece = b.getByTestId("chapter-run-chip");
	await expect(piece.first()).toHaveAccessibleName(`Chapter 1, ${title}`);
	await expect(b.locator("i")).toHaveCount(0);
	await expect(strip(page).locator("i")).toHaveCount(0);
	await expectNoPageOverflow(page);
	await piece.first().click();
	await expect(sincePage(page)).toHaveAttribute("data-state", "new", GIT_WAIT);
	await expect(chapterCard(page, 1)).toHaveAccessibleName(/Core/);
	// Back on All, the header's chip opens it too.
	await strip(page).getByTestId("chapter-strip-all").click();
	await fileSection(page, "src/b.ts").getByTestId("file-chapter-chip").click();
	await expect(sincePage(page)).toHaveAttribute("data-state", "new", GIT_WAIT);
});

test("All in the since view: a removed file's header and each of its pieces carry their chapter's chip, a title with markup as text; a chip opens that chapter's since page", async ({
	page,
	pr,
	agentCrb,
}) => {
	const title = "<i>Core</i>";
	const split = GONE_SPLIT.map((c) =>
		c.title === "Core" ? { ...c, title } : c,
	);
	await sinceOf({ page, pr, agentCrb }, PUT_BACK, {
		split,
		read: ["src/a.ts"],
	});
	const a = fileSection(page, "src/a.ts");
	await expect(a).toHaveAttribute("data-gone-file", "src/a.ts", GIT_WAIT);
	const head = a.getByTestId("file-chapter-chip");
	// Core's, Rest's, and Unplaced's (the lines put back are in no chapter).
	await expect(head).toHaveCount(3, GIT_WAIT);
	await expect(head.first()).toHaveAccessibleName(new RegExp(`^1 ${title}, `));
	await expect(head.nth(1)).toHaveAccessibleName(/^2 Rest, /);
	await expect(head.nth(2)).toHaveAccessibleName(/^Unplaced, /);
	await cardToggle(a).click();
	await marksReady(page, a);
	const pieces = a.getByTestId("chapter-run-chip");
	await expect(pieces.first()).toBeVisible();
	const names = await pieces.evaluateAll((els) =>
		els.map((el) => el.getAttribute("aria-label")),
	);
	expect(names).toContain(`Chapter 1, ${title}`);
	expect(names).toContain("Chapter 2, Rest");
	await expect(a.locator("i")).toHaveCount(0);
	await expectNoPageOverflow(page);
	await pieces
		.and(page.getByRole("button", { name: "Chapter 2, Rest" }))
		.first()
		.click();
	await expect(sincePage(page)).toHaveAttribute("data-state", "new", GIT_WAIT);
	await expect(chapterCard(page, 1)).toHaveAccessibleName(/Rest/);
	// Back on All, the header's chip opens Core's.
	await strip(page).getByTestId("chapter-strip-all").click();
	await fileSection(page, "src/a.ts")
		.getByTestId("file-chapter-chip")
		.first()
		.click();
	await expect(sincePage(page)).toHaveAttribute("data-state", "new", GIT_WAIT);
	await expect(chapterCard(page, 1)).toHaveAccessibleName(/Core/);
});

/** THREE without d.ts: d.ts is Unplaced. */
const NO_D: SplitChapter[] = THREE.map((c) =>
	c.title === "Rest" ? { ...c, files: [whole("src/a.ts")] } : c,
);
/** d.ts's line 2 taken back, line 10 new: both in no chapter. */
const D_PUSH = { message: "d again", files: { "src/d.ts": edit(D, [10]) } };

test("Unplaced's since page holds a taken-back change and new lines no chapter holds, with working marks", async ({
	page,
	pr,
	agentCrb,
}) => {
	await sinceOf({ page, pr, agentCrb }, D_PUSH, {
		split: NO_D,
		read: ["src/d.ts"],
	});
	await expect(unplaced(page)).toHaveAccessibleName(
		/^Unplaced, \d+ lines? to read$/,
		GIT_WAIT,
	);
	await unplaced(page).click();
	await expect(sincePage(page)).toHaveAttribute("data-state", "new");
	const d = sinceCard(page, "src/d.ts");
	await expect(d).toBeVisible();
	await expect(sinceCard(page, "src/b.ts")).toHaveCount(0);
	await arrivedOpen(d);
	await marksReady(page, d);
	// The taken-back line and the new one: a box each.
	await expect
		.poll(() => d.getByRole("checkbox", { name: /Mark .*reviewed/ }).count())
		.toBeGreaterThanOrEqual(2);
	await fileAction(d, "Mark remaining reviewed");
	await marksStored(page);
	await expect(unplaced(page)).toHaveAttribute("data-done", "true");
	await expectNoPageOverflow(page);
});

// Step 2's page on the since page (CAR-538, Task 5). b.ts gains line 10
// (Core's), a.ts gains line 10 between Rest's rows 3 and 15 (Rest's);
// Gamma has nothing new.
const TWO_PUSH = {
	message: "two chapters",
	files: { "src/b.ts": edit(B, [5, 10, 15]), "src/a.ts": edit(A, [3, 10, 15]) },
};
const foot = (page: Page) => page.getByTestId("chapter-foot");
const footNext = (page: Page) => page.getByTestId("chapter-foot-next");

test("a since page arrives on its first unread card; once read the foot's Next passes over a chapter with nothing new, then Final Verdict", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { ids } = await sinceOf({ page, pr, agentCrb }, TWO_PUSH, {
		chapter: "Core",
	});
	const core = ids.get("Core") as string;
	const rest = ids.get("Rest") as string;
	const b = card(page, core, "src/b.ts");
	await expect(cardToggle(b)).toHaveAttribute(
		"aria-expanded",
		"true",
		GIT_WAIT,
	);
	await expect(footNext(page)).toHaveAccessibleName(/^Next: 3 Rest, /);
	await marksReady(page, b);
	await fileAction(b, "Mark remaining reviewed");
	await marksStored(page);
	await expect(cardToggle(b)).toHaveAttribute("aria-expanded", "false");
	await expect(foot(page)).toBeInViewport();
	// Gamma (nothing new) is passed over.
	await clicksReady(page, foot(page));
	await footNext(page).click();
	await expect(page).toHaveURL(new RegExp(`chapter=${rest}`));
	await expect(sincePage(page)).toHaveAttribute("data-state", "new");
	const d = card(page, rest, "src/a.ts");
	await expect(cardToggle(d)).toHaveAttribute("aria-expanded", "true");
	await marksReady(page, d);
	await fileAction(d, "Mark remaining reviewed");
	await marksStored(page);
	await expect(footNext(page)).toHaveAccessibleName("Final Verdict");
	await expectNoPageOverflow(page);
});

const findBox = (page: Page) => page.getByTestId("find-box");
const findCount = (page: Page) => page.getByTestId("find-count");
const findElsewhere = (page: Page) => page.getByTestId("find-elsewhere");
const counted = (at: number, of: number) =>
	new RegExp(`^(${at} of ${of}|${at}/${of})$`);

async function find(page: Page, term: string, isMobile: boolean) {
	if (isMobile)
		await page.getByRole("button", { name: "Find in PR", exact: true }).click();
	else await page.keyboard.press("ControlOrMeta+f");
	await findBox(page).fill(term);
	await expect(
		page.getByRole("status", { name: "Searching files…" }),
	).toHaveCount(0);
}

test("Find on a since page counts its cards' hits, a removed line's too, and the rest as elsewhere; the press opens All on the hit and Back returns", async ({
	page,
	pr,
	agentCrb,
	isMobile,
}) => {
	const { ids } = await sinceOf({ page, pr, agentCrb }, TWO_PUSH, {
		chapter: "Core",
	});
	const core = ids.get("Core") as string;
	await expect(card(page, core, "src/b.ts")).toBeVisible(GIT_WAIT);
	// "beta 10": b.ts's removed line and its new one, both Core's.
	await find(page, "beta 10", isMobile);
	await expect(findCount(page)).toHaveText(counted(1, 2), {
		useInnerText: true,
	});
	await expect(findElsewhere(page)).toHaveCount(0);
	// "10 v1": b.ts's here, a.ts's (Rest's) elsewhere.
	await findBox(page).fill("10 v1");
	await expect(findElsewhere(page)).toHaveAccessibleName(
		"1 more in the rest of the PR · search All",
	);
	await expect(findCount(page)).toHaveText(counted(1, 1), {
		useInnerText: true,
	});
	await findBox(page).press("Enter");
	await expect(
		card(page, core, "src/b.ts").locator("tr[data-find-current]"),
	).toBeVisible();
	await findElsewhere(page).click();
	await expect(page).not.toHaveURL(/chapter=/);
	await expect(page).toHaveURL(/from=1/);
	await expect(findCount(page)).toHaveText(/^\d of 2$|^\d\/2$/, {
		useInnerText: true,
	});
	await page.goBack();
	await expect(page).toHaveURL(new RegExp(`chapter=${core}`));
	await expect(findElsewhere(page)).toHaveAccessibleName(
		"1 more in the rest of the PR · search All",
	);
});

test("a link to a line lands on the since page's card that shows it; a line the page doesn't show opens All; a path with markup stays text", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { head, url, ids } = await sinceOf({ page, pr, agentCrb }, TWO_PUSH, {
		chapter: "Rest",
	});
	const rest = ids.get("Rest") as string;
	const at = (q: string) =>
		page.goto(reviewPage(url, "files", `?head=${head}&from=1&${q}`));
	await at(`chapter=${rest}&path=src/a.ts&line=10&side=RIGHT`);
	const d = card(page, rest, "src/a.ts");
	await expect(cardToggle(d)).toHaveAttribute(
		"aria-expanded",
		"true",
		GIT_WAIT,
	);
	await expect(page).toHaveURL(new RegExp(`chapter=${rest}`));
	// b.ts's line 10 is Core's: All lands on it.
	await at(`chapter=${rest}&path=src/b.ts&line=10&side=RIGHT`);
	await expect(page).not.toHaveURL(/chapter=/, GIT_WAIT);
	await expect(cardToggle(fileSection(page, "src/b.ts"))).toHaveAttribute(
		"aria-expanded",
		"true",
	);
	// A path with markup: nothing of it is drawn as HTML.
	await at(
		`chapter=${rest}&path=${encodeURIComponent("<img src=x onerror=alert(1)>")}&line=1`,
	);
	await expect(sincePage(page)).toBeVisible();
	await expect(page.locator("img[src=x]")).toHaveCount(0);
});

test("a since page's outline lists its cards counted by what is new; a pick opens the card", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { ids } = await sinceOf({ page, pr, agentCrb }, TWO_PUSH, {
		chapter: "Rest",
	});
	const rest = ids.get("Rest") as string;
	const d = card(page, rest, "src/a.ts");
	// The arrival opened it; closed, the outline's pick opens it again.
	await expect(cardToggle(d)).toHaveAttribute(
		"aria-expanded",
		"true",
		GIT_WAIT,
	);
	await cardToggle(d).click();
	await expect(cardToggle(d)).toHaveAttribute("aria-expanded", "false");
	await withOutline(page, async () => {
		await expect(outlineRow(page, "src/d.ts")).toHaveCount(0);
		const row = outlineRow(page, "src/a.ts");
		await expect(row).toHaveAccessibleName(
			/^src\/a\.ts, 2 lines here, 0% reviewed$/,
		);
		await row.click();
	});
	await expect(cardToggle(d)).toHaveAttribute("aria-expanded", "true");
	await expectNoPageOverflow(page);
});

test("while the answer is held a since page's outline is a skeleton and it has no foot; then both", async ({
	page,
	pr,
	agentCrb,
	isMobile,
}) => {
	test.skip(
		isMobile,
		"The left panel's outline; the phone's sheet is the outline test's.",
	);
	let gate: Awaited<ReturnType<typeof hold>> | undefined;
	await sinceOf({ page, pr, agentCrb }, TWO_PUSH, {
		chapter: "Rest",
		before: async () => {
			gate = await hold(page, REREVIEW);
		},
	});
	await expectLoadingThen({
		loading: page.getByTestId("chapter-outline-loading"),
		empty: [foot(page), outline(page)],
		release: () => gate?.release(),
		result: outlineRow(page, "src/a.ts"),
		timeout: GIT_WAIT.timeout,
	});
	await expect(footNext(page)).toHaveAccessibleName(/^Next: 1 Core, /);
});

test("an earlier patch set's since page: its split as it ended, compared with the one before; nothing on it writes", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { url, ids, p } = await sinceOf({ page, pr, agentCrb }, TWO_PUSH, {
		chapter: "Core",
	});
	const core = ids.get("Core") as string;
	// A mark here starts PS 2.
	const b = card(page, core, "src/b.ts");
	await expect(cardToggle(b)).toHaveAttribute(
		"aria-expanded",
		"true",
		GIT_WAIT,
	);
	await marksReady(page, b);
	await fileAction(b, "Mark remaining reviewed");
	await marksStored(page);
	// Another push, and a mark on it: PS 3.
	const head3 = p.moveHead({
		message: "a third",
		files: { "src/b.ts": edit(B, [5, 10, 12, 15]) },
	});
	await page.goto(reviewPage(url, "files", `?head=${head3}&from=branch`));
	const b3 = fileSection(page, "src/b.ts");
	await clicksReady(page, fileActionButton(b3, "Mark remaining reviewed"));
	await fileAction(b3, "Mark remaining reviewed");
	await marksStored(page);
	let writes = 0;
	const splitsRead = new Set<string>();
	const compared: string[] = [];
	await page.route("**/api/r/*/rereview?*", (route) => {
		const q = new URL(route.request().url()).searchParams;
		compared.push(`${q.get("from")}>${q.get("to") ?? q.get("head")}`);
		return route.continue();
	});
	await page.route(/\/review\/states|\/chapters/, (route) => {
		const req = route.request();
		if (req.method() !== "GET") writes += 1;
		const ps = new URL(req.url()).searchParams.get("patchset");
		if (/\/chapters/.test(req.url()) && ps !== null) splitsRead.add(ps);
		return route.continue();
	});
	await page.goto(reviewPage(url, "files", `?ps=2&from=1&chapter=${core}`));
	await expect(sincePage(page)).toHaveAttribute("data-state", "new", GIT_WAIT);
	await expect(page.getByTestId("read-only-note")).toContainText("PS2");
	// PS 2's split as it ended (never PS 3's nor the head's), compared with
	// PS 1. PS 1's split is read only when the answer places something by
	// it (taken-back lines), which this push has none of.
	await expect.poll(() => [...splitsRead]).toContain("2");
	expect([...splitsRead].filter((ps) => ps !== "1")).toEqual(["2"]);
	expect(compared).toContain("1>2");
	const b2 = card(page, core, "src/b.ts");
	await expect(b2).toBeVisible();
	if ((await cardToggle(b2).getAttribute("aria-expanded")) !== "true")
		await cardToggle(b2).click();
	const box = b2
		.getByRole("checkbox", { name: /Mark cluster reviewed/ })
		.first();
	await expect(box).toBeDisabled();
	await box.click({ force: true });
	// Everything read, yet the foot goes on in the split's order.
	await expect(footNext(page)).toHaveAccessibleName(/^Next: 3 Rest, /);
	await footNext(page).click();
	await expect(page).toHaveURL(new RegExp(`chapter=${ids.get("Rest")}`));
	await expect(page).toHaveURL(/ps=2/);
	expect(writes).toBe(0);
});

const W = lines(10, "omega");
const X = lines(40, "xi");
const Y = lines(20, "upsilon");
const V = lines(10, "vau");
const U = lines(10, "upsilon-u");
/** w.ts: line 2; x.ts: 3 and 30; y.ts: 2 and 8; v.ts and u.ts: 4. */
const NEST_FIXTURE = {
	base: {
		"src/w.ts": text(W),
		"src/x.ts": text(X),
		"src/y.ts": text(Y),
		"src/v.ts": text(V),
		"src/u.ts": text(U),
	},
	files: [
		{
			message: "four files",
			files: {
				"src/w.ts": edit(W, [2]),
				"src/x.ts": edit(X, [3, 30]),
				"src/y.ts": edit(Y, [2, 8]),
				"src/v.ts": edit(V, [4]),
				"src/u.ts": edit(U, [4]),
			},
		},
	],
};
const LONG_INTRO = Array.from(
	{ length: 40 },
	(_, i) => `Paragraph ${i + 1} of a long intro.`,
).join("\n\n");
/**
 * Core, two subchapters: One (w.ts, x.ts's line 3) and Two (x.ts's rest,
 * y.ts), so x.ts has two cards on Core's page; Quiet (v.ts, u.ts), with
 * nothing new after the push and an intro taller than the screen. Made on
 * the pushed head (its rows are the head's: a carry leaves reworked rows
 * Unplaced), after v.ts is read at PS 1 and u.ts on the head.
 */
const NEST: SplitChapter[] = [
	{
		title: "Core",
		chapters: [
			{
				title: "One",
				files: [
					whole("src/w.ts"),
					{ path: "src/x.ts", old: [[3, 3]], new: [[3, 3]] },
				],
			},
			{
				title: "Two",
				files: [{ path: "src/x.ts", rest: true }, whole("src/y.ts")],
			},
		],
	},
	{
		title: "Quiet",
		intro: LONG_INTRO,
		files: [whole("src/v.ts"), whole("src/u.ts")],
	},
];
const v2 = (ls: string[], at: number[]) =>
	ls.map((l, i) => (at.includes(i + 1) ? `${l} v2` : l));
/**
 * w.ts's line 2, x.ts's 3 and 30, y.ts's 2 again; y.ts's line 15
 * (unchanged before, a base row) removed; y.ts's 8 and v.ts unchanged.
 */
const NEST_PUSH = {
	message: "again",
	files: {
		"src/w.ts": text(v2(W, [2])),
		"src/x.ts": text(v2(X, [3, 30])),
		"src/y.ts": text(
			v2(Y, [2])
				.map((l, i) => (i === 7 ? `${l} v1` : l))
				.filter((_, i) => i !== 14),
		),
	},
};
const NESTED = {
	fixture: NEST_FIXTURE,
	split: NEST,
	read: ["src/v.ts"],
	splitAfter: "src/u.ts",
};
const opened = (page: Page) =>
	page.locator(
		'section[data-card] > header button[data-file-toggle][aria-expanded="true"]',
	);

test("a Threads-tab pick on a since page reads the file's since hunks first: a line of a file's second card opens that card; a line unchanged since PS1 opens All at its thread", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { ids } = await sinceOf({ page, pr, agentCrb }, NEST_PUSH, {
		...NESTED,
		chapter: "Core",
		// On PS 1 (the page's poll is held by the clock): x.ts's line 31, a
		// context line of the hunk only x.ts's second card draws; y.ts's
		// line 8, unchanged since PS 1.
		fixture: {
			...NEST_FIXTURE,
			threads: [
				reviewThread({ path: "src/x.ts", line: 31 }, [
					threadComment({ login: "rev1", text: "On x31" }),
				]),
				reviewThread({ path: "src/y.ts", line: 8 }, [
					threadComment({ login: "rev1", text: "On y8" }),
				]),
			],
		},
	});
	const core = ids.get("Core") as string;
	const one = ids.get("One") as string;
	const two = ids.get("Two") as string;
	// The arrival opens w.ts: x.ts's and y.ts's since hunks are unread.
	await expect(cardToggle(card(page, one, "src/w.ts"))).toHaveAttribute(
		"aria-expanded",
		"true",
		GIT_WAIT,
	);
	const narrow = (page.viewportSize()?.width ?? 1280) < 768;
	const threadRow = async (name: RegExp) => {
		let scope = page.locator("body");
		if (narrow) {
			await tapFilesButton(page);
			scope = page.getByRole("dialog", { name: "Files" });
		}
		await scope
			.getByRole("tablist", { name: "Sidebar" })
			.getByRole("tab", { name: /^Threads/ })
			.click();
		await scope.getByRole("button", { name }).click();
	};
	await threadRow(/^src\/x\.ts:31/);
	const x2 = card(page, two, "src/x.ts");
	await expect(cardToggle(x2)).toHaveAttribute(
		"aria-expanded",
		"true",
		GIT_WAIT,
	);
	await expect(opened(page)).toHaveCount(1);
	await expect(
		x2.getByTestId("files-thread").filter({ hasText: "On x31" }),
	).toBeVisible();
	expect(new URL(page.url()).searchParams.get("chapter")).toBe(core);
	await threadRow(/^src\/y\.ts:8/);
	await expect(page).not.toHaveURL(/chapter=/, GIT_WAIT);
	const y = fileSection(page, "src/y.ts");
	await expect(cardToggle(y)).toHaveAttribute("aria-expanded", "true");
	await expect(
		y.getByTestId("files-thread").filter({ hasText: "On y8" }),
	).toBeVisible();
});

test("arriving at a since page: a subchapter's address at its section; a folded top card opens nothing; nothing left shows the foot", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { head, url, ids } = await sinceOf({ page, pr, agentCrb }, NEST_PUSH, {
		...NESTED,
		chapter: "Two",
	});
	const core = ids.get("Core") as string;
	const one = ids.get("One") as string;
	const two = ids.get("Two") as string;
	const quiet = ids.get("Quiet") as string;
	// Two's address: its first card with something new, not One's.
	const x2 = card(page, two, "src/x.ts");
	await expect(cardToggle(x2)).toHaveAttribute(
		"aria-expanded",
		"true",
		GIT_WAIT,
	);
	await expect(opened(page)).toHaveCount(1);
	// Nothing new on Quiet's page: the foot, under an intro taller than the screen.
	await page.goto(
		reviewPage(url, "files", `?head=${head}&from=1&chapter=${quiet}`),
	);
	await expect(sincePage(page)).toHaveAttribute("data-state", "none", GIT_WAIT);
	await expect(foot(page)).toBeInViewport();
	// Core's top card folded: coming back opens nothing, also once unfolded.
	await chapterItem(page, 1).click();
	await expect(page).toHaveURL(new RegExp(`chapter=${core}`));
	const fold = chapterCard(page, 1).getByRole("button", { name: /^Fold / });
	await fold.click();
	await chapterItem(page, 2).click();
	await expect(page).toHaveURL(new RegExp(`chapter=${quiet}`));
	await chapterItem(page, 1).click();
	await expect(page).toHaveURL(new RegExp(`chapter=${core}`));
	await expect(sincePage(page)).toHaveAttribute("data-state", "new");
	await chapterCard(page, 1)
		.getByRole("button", { name: /^Unfold / })
		.click();
	await expect(card(page, one, "src/w.ts")).toBeVisible();
	await expect(opened(page)).toHaveCount(0);
});

// Apart from the test above, which with it ran past its limit on a slow CI
// runner (CAR-647).
test("arriving at a since page: turning the since view on from a chapter's full diff opens its first card with something new", async ({
	page,
	pr,
	agentCrb,
}) => {
	// Core's page on the full diff, its card closed by hand; the since view
	// turned on there arrives at its first card with something new.
	const { ids } = await sinceOf({ page, pr, agentCrb }, NEST_PUSH, {
		...NESTED,
		chapter: "Core",
		from: "branch",
	});
	const one = ids.get("One") as string;
	const w = card(page, one, "src/w.ts");
	await expect(cardToggle(w)).toHaveAttribute(
		"aria-expanded",
		"true",
		GIT_WAIT,
	);
	await cardToggle(w).click();
	await expect(opened(page)).toHaveCount(0);
	await page.getByTestId("ps-dot-ps1").click();
	await page
		.getByRole("dialog", { name: /details/ })
		.getByRole("button", { name: "Comparison Base" })
		.click();
	await expect(sincePage(page)).toHaveAttribute("data-state", "new", GIT_WAIT);
	await expect(cardToggle(w)).toHaveAttribute("aria-expanded", "true");
	await expect(opened(page)).toHaveCount(1);
});

test("a link to a removed line lands on the since page's card that draws it, its file's hunks read with the comparison", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { head, url, ids } = await sinceOf({ page, pr, agentCrb }, NEST_PUSH, {
		...NESTED,
		chapter: "Core",
	});
	const core = ids.get("Core") as string;
	const two = ids.get("Two") as string;
	const hunkReads: string[] = [];
	page.on("request", (req) => {
		if (/\/files\/\d+\/hunks\?/.test(req.url())) hunkReads.push(req.url());
	});
	// y.ts's line 15, removed since PS1, by its base row.
	await page.goto(
		reviewPage(
			url,
			"files",
			`?head=${head}&from=1&chapter=${core}&path=src/y.ts&line=15&side=LEFT`,
		),
	);
	const y = card(page, two, "src/y.ts");
	await expect(cardToggle(y)).toHaveAttribute(
		"aria-expanded",
		"true",
		GIT_WAIT,
	);
	await expect(opened(page)).toHaveCount(1);
	await expect(y.locator('button[data-pick="LEFT:15"]')).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(page).toHaveURL(new RegExp(`chapter=${core}`));
	expect(hunkReads.length).toBeGreaterThan(0);
	for (const read of hunkReads)
		expect(new URL(read).searchParams.get("from")).toBe("1");
});
