import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./agent-ui";
import {
	card,
	chapterItem,
	joinAgent,
	type SplitChapter,
	splitWith,
	strip,
} from "./chapters-ui";
import {
	clicksReady,
	expectNoPageOverflow,
	fileAction,
	fileActionButton,
	fileSection,
	marksStored,
	progress,
	setSwitch,
	tapHeight,
} from "./files-ui";
import { installClock, reviewPage } from "./fixtures";

/**
 * Review chapters, step 4 (CAR-539): a file's chapter chip on its header
 * opens "Move to another chapter" (CAR-642, behind Advanced Features),
 * which moves the file's rows the page holds to another chapter or
 * Unplaced, with an Undo toast. A move never marks (principle 2): every
 * test checks All's progress before and after. Splits are made through
 * the agent's MCP tools, on invented files.
 */
const lines = (n: number, name: string) =>
	Array.from({ length: n }, (_, i) => `${name} ${i + 1}`);
const text = (ls: string[]) => `${ls.join("\n")}\n`;
const edit = (ls: string[], at: number[]) =>
	text(ls.map((l, i) => (at.includes(i + 1) ? `${l} v1` : l)));

const A = lines(20, "alpha");
const B = lines(20, "beta");
const D = lines(20, "delta");
// a.ts: lines 3 and 15 (4 rows); b.ts: 5 and 15 (4 rows); d.ts: 2 (2 rows). 10 rows.
const fixture = {
	base: { "src/a.ts": text(A), "src/b.ts": text(B), "src/d.ts": text(D) },
	files: [
		{
			message: "edits",
			files: {
				"src/a.ts": edit(A, [3, 15]),
				"src/b.ts": edit(B, [5, 15]),
				"src/d.ts": edit(D, [2]),
			},
		},
	],
};
const whole = (path: string) => ({ path, whole: true });
/** One: a.ts; Two: b.ts; d.ts Unplaced. */
const SPLIT: SplitChapter[] = [
	{ title: "One", files: [whole("src/a.ts")] },
	{ title: "Two", files: [whole("src/b.ts")] },
];
/** a.ts cut: line 3 in One, the rest in Two; Three: b.ts; d.ts Unplaced. */
const CUT: SplitChapter[] = [
	{ title: "One", files: [{ path: "src/a.ts", old: [[3, 3]], new: [[3, 3]] }] },
	{ title: "Two", files: [{ path: "src/a.ts", rest: true }] },
	{ title: "Three", files: [whole("src/b.ts")] },
];

/** As `fixture`, but b.ts renamed to c.ts with its edits: c.ts has a file-level row (old 0). */
const RENAMED = {
	base: fixture.base,
	files: [
		{
			message: "edits and a rename",
			rename: { "src/b.ts": "src/c.ts" },
			files: {
				"src/a.ts": edit(A, [3, 15]),
				"src/c.ts": edit(B, [5, 15]),
				"src/d.ts": edit(D, [2]),
			},
		},
	],
};
/** One: a.ts and c.ts's rename alone (`rest` takes what Two leaves); Two: c.ts's lines. */
const RENAME_CUT: SplitChapter[] = [
	{
		title: "One",
		files: [whole("src/a.ts"), { path: "src/c.ts", rest: true }],
	},
	{
		title: "Two",
		files: [
			{
				path: "src/c.ts",
				old: [
					[5, 5],
					[15, 15],
				],
				new: [
					[5, 5],
					[15, 15],
				],
			},
		],
	},
];

type Fixtures = Parameters<Parameters<typeof test>[2]>[0];

test.use({ crbServer: "own" });

/** A PR on its own crb, an agent joined, `split` stored. */
async function setup(
	{ page, pr, agentCrb }: Pick<Fixtures, "page" | "pr" | "agentCrb">,
	split: SplitChapter[] = SPLIT,
	opts: { mark?: string; fixture?: typeof RENAMED; advanced?: false } = {},
) {
	await installClock(page);
	const p = await pr(opts.fixture ?? fixture);
	const s = await agentCrb({ spawn: false });
	const open = async (search = "") => {
		await page.goto(reviewPage(s.url, "files", search));
		await expect(progress(page)).toBeVisible();
	};
	await open();
	const agent = await joinAgent(page, s.url);
	const ids = await splitWith(agent, split);
	// Remembered in the browser: every page opened after has it.
	if (opts.advanced !== false)
		await setSwitch(page, "Enable Advanced Features", true);
	if (opts.mark) {
		// Marks before any move: a whole file reviewed.
		const f = fileSection(page, opts.mark);
		await clicksReady(page, fileActionButton(f, "Mark remaining reviewed"));
		await fileAction(f, "Mark remaining reviewed");
		await marksStored(page);
	}
	const id = (title: string) => {
		const v = ids.get(title);
		if (!v) throw new Error(`no chapter ${title}`);
		return v;
	};
	return { p, s, open, id };
}

/** All's progress, read on All (the page left as it is after). */
async function allProgress(
	open: (search?: string) => Promise<void>,
	page: Page,
) {
	await open();
	await expect(progress(page)).toHaveAttribute("aria-valuetext", /lines/);
	return (await progress(page).getAttribute("aria-valuetext")) ?? "";
}

/** A file's first chapter chip that opens the move list (the list's title is its last words). */
const moveButton = (el: Locator) =>
	el.getByRole("button", { name: /· Move to another chapter$/ }).first();
const list = (page: Page) => page.getByTestId("move-to-chapter-list");
const toast = (page: Page) => page.getByTestId("chapter-move-toast");
const unplacedItem = (page: Page) =>
	strip(page).getByTestId("chapter-strip-unplaced");

/** Opens the file's list and picks `target` (a row's accessible name). */
async function moveTo(page: Page, el: Locator, target: string) {
	await moveButton(el).click();
	await expect(list(page)).toBeVisible();
	await list(page).getByRole("button", { name: target, exact: true }).click();
}

test("on a chapter's page a file moves to another chapter: it leaves the page, the strip's counts follow, marks and All's progress stay; Undo puts it back; past the window the move stays; the emptied page's Next still works", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { open, id } = await setup({ page, pr, agentCrb }, SPLIT, {
		mark: "src/a.ts",
	});
	const before = await allProgress(open, page);
	expect(before).toMatch(/\b4 \/ 10 lines/);
	await open(`chapter=${id("One")}`);
	const a = card(page, id("One"), "src/a.ts");
	await expect(a).toBeVisible();
	await expect(chapterItem(page, 1)).toHaveAccessibleName("1 One, reviewed");
	await expect(chapterItem(page, 2)).toHaveAccessibleName("2 Two, 0% reviewed");
	await moveButton(a).click();
	// The chapter the lines are in shows and can't be picked.
	await expect(
		list(page).getByRole("button", { name: "1 One, here", exact: true }),
	).toBeDisabled();
	await list(page).getByRole("button", { name: "2 Two", exact: true }).click();
	await expect(a).toHaveCount(0);
	await expect(toast(page)).toContainText("Moved a.ts");
	await expect(chapterItem(page, 1)).toHaveAccessibleName(
		"1 One, nothing to read",
	);
	await expect(chapterItem(page, 2)).toHaveAccessibleName(
		"2 Two, 50% reviewed",
	);
	// The page stays (no gone hint) with nothing on it.
	await expect(page).toHaveURL(new RegExp(`chapter=${id("One")}`));
	await expect(page.getByTestId("chapter-gone-hint")).toHaveCount(0);

	// Undo within the window: back on One.
	await toast(page).getByRole("button", { name: "Undo" }).click();
	await expect(toast(page)).toHaveCount(0);
	await expect(card(page, id("One"), "src/a.ts")).toBeVisible();
	await expect(chapterItem(page, 1)).toHaveAccessibleName("1 One, reviewed");
	await expect(chapterItem(page, 2)).toHaveAccessibleName("2 Two, 0% reviewed");

	// Again, and past the window: the toast goes, the move stays.
	await moveTo(page, card(page, id("One"), "src/a.ts"), "2 Two");
	await expect(toast(page)).toBeVisible();
	await page.clock.fastForward(10_000);
	await expect(toast(page)).toHaveCount(0);
	await expect(chapterItem(page, 2)).toHaveAccessibleName(
		"2 Two, 50% reviewed",
	);
	// The emptied page's foot: Next opens Two.
	const next = page.getByTestId("chapter-foot-next");
	await expect(next).toHaveAccessibleName("Next: 2 Two, 50% reviewed");
	await next.click();
	await expect(page).toHaveURL(new RegExp(`chapter=${id("Two")}`));
	// a.ts's marks came along: Two counts them.
	await expect(card(page, id("Two"), "src/a.ts")).toBeVisible();
	await expect(progress(page)).toHaveAttribute(
		"aria-valuetext",
		/\b4 \/ 8 lines/,
	);
	expect(await allProgress(open, page)).toBe(before);
});

test("a file moves to Unplaced, and from Unplaced into a chapter; All's progress unchanged", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { open, id } = await setup({ page, pr, agentCrb });
	const before = await allProgress(open, page);
	await expect(unplacedItem(page)).toHaveAccessibleName(/^Unplaced, 2 lines, /);
	await open(`chapter=${id("Two")}`);
	await moveTo(page, card(page, id("Two"), "src/b.ts"), "Unplaced");
	await expect(card(page, id("Two"), "src/b.ts")).toHaveCount(0);
	await expect(unplacedItem(page)).toHaveAccessibleName(/^Unplaced, 6 lines, /);

	await open("chapter=unplaced");
	const d = card(page, "unplaced", "src/d.ts");
	await expect(d).toBeVisible();
	await moveTo(page, d, "1 One");
	await expect(d).toHaveCount(0);
	await expect(unplacedItem(page)).toHaveAccessibleName(/^Unplaced, 4 lines, /);
	await open(`chapter=${id("One")}`);
	await expect(card(page, id("One"), "src/d.ts")).toBeVisible();
	expect(await allProgress(open, page)).toBe(before);
});

test("a cut file: only this page's part moves, and the scissors follow it", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { open, id } = await setup({ page, pr, agentCrb }, CUT);
	const before = await allProgress(open, page);
	await open(`chapter=${id("One")}`);
	const a = card(page, id("One"), "src/a.ts");
	await expect(a.getByTestId("file-chapter-scissors")).toBeVisible();
	await moveTo(page, a, "3 Three");
	await expect(a).toHaveCount(0);
	// Three holds a.ts's line 3 beside b.ts: cut, the rest in Two.
	await open(`chapter=${id("Three")}`);
	const moved = card(page, id("Three"), "src/a.ts");
	await expect(moved.getByTestId("file-chapter-scissors")).toHaveAccessibleName(
		"Cut: The rest of this file is in 2",
	);
	await open(`chapter=${id("Two")}`);
	await expect(
		card(page, id("Two"), "src/a.ts").getByTestId("file-chapter-scissors"),
	).toHaveAccessibleName("Cut: The rest of this file is in 3");
	expect(await allProgress(open, page)).toBe(before);
});

test("on All a move takes the whole file, from each chapter it was cut across", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { open, id } = await setup({ page, pr, agentCrb }, CUT);
	const before = await allProgress(open, page);
	const a = fileSection(page, "src/a.ts");
	await expect(a.getByTestId("file-chapter-chip")).toHaveCount(2);
	await moveButton(a).click();
	// Cut across two: neither is "here", both can be picked.
	await expect(
		list(page).getByRole("button", { name: "1 One", exact: true }),
	).toBeEnabled();
	await list(page).getByRole("button", { name: "2 Two", exact: true }).click();
	await expect(a.getByTestId("file-chapter-chip")).toHaveCount(1);
	await expect(a.getByTestId("file-chapter-chip")).toHaveAttribute(
		"data-chapter",
		id("Two"),
	);
	await expect(chapterItem(page, 1)).toHaveAccessibleName(
		"1 One, nothing to read",
	);
	expect(await progress(page).getAttribute("aria-valuetext")).toBe(before);
});

test("the since view of a second push: a since page's move takes the file's rows of that page in the viewed patch set", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { p, open, id } = await setup({ page, pr, agentCrb });
	// A push to b.ts, and a mark on its head (d.ts): PS 2.
	const head = p.moveHead({
		message: "a push",
		files: { "src/b.ts": edit(B, [5, 10, 15]) },
	});
	await open(`?head=${head}&from=branch`);
	const d = fileSection(page, "src/d.ts");
	await clicksReady(page, fileActionButton(d, "Mark remaining reviewed"));
	await fileAction(d, "Mark remaining reviewed");
	await marksStored(page);
	const before = await allProgress(open, page);
	await open(`?head=${head}&from=1&chapter=${id("Two")}`);
	await expect(strip(page)).toHaveAttribute("data-state", "ready");
	const b = card(page, id("Two"), "src/b.ts");
	await expect(b).toBeVisible();
	await moveTo(page, b, "1 One");
	await expect(b).toHaveCount(0);
	// On the full diff, all of b.ts (its old rows too) is One's.
	await open(`chapter=${id("One")}`);
	const moved = card(page, id("One"), "src/b.ts");
	await expect(moved).toBeVisible();
	await expect(moved.getByTestId("file-chapter-scissors")).toHaveCount(0);
	expect(await allProgress(open, page)).toBe(before);
});

test("All in the since view of a second push: a file's header chip opens the list and the move takes the whole file (principle 9)", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { p, open, id } = await setup({ page, pr, agentCrb });
	// A push to b.ts, and a mark on its head (d.ts): PS 2.
	const head = p.moveHead({
		message: "a push",
		files: { "src/b.ts": edit(B, [5, 10, 15]) },
	});
	await open(`?head=${head}&from=branch`);
	const d = fileSection(page, "src/d.ts");
	await clicksReady(page, fileActionButton(d, "Mark remaining reviewed"));
	await fileAction(d, "Mark remaining reviewed");
	await marksStored(page);
	const before = await allProgress(open, page);
	await open(`?head=${head}&from=1`);
	await expect(strip(page)).toHaveAttribute("data-state", "ready");
	const b = fileSection(page, "src/b.ts");
	const chip = b.getByTestId("file-chapter-chip");
	await expect(chip).toHaveAttribute("data-chapter", id("Two"));
	await chip.click();
	await expect(list(page)).toBeVisible();
	await expect(
		list(page).getByRole("button", { name: "2 Two, here", exact: true }),
	).toBeDisabled();
	await list(page).getByRole("button", { name: "1 One", exact: true }).click();
	await expect(toast(page)).toContainText("Moved b.ts");
	await expect(chip).toHaveAttribute("data-chapter", id("One"));
	// On the full diff, all of b.ts is One's.
	await open(`chapter=${id("One")}`);
	await expect(card(page, id("One"), "src/b.ts")).toBeVisible();
	expect(await allProgress(open, page)).toBe(before);
});

test("while the move is out the control spins and the list can't be picked again; a refused one says so in the page's words and nothing moves", async ({
	page,
	pr,
	agentCrb,
	expectConsoleError,
}) => {
	expectConsoleError(/Failed to load resource/);
	const { open, id } = await setup({ page, pr, agentCrb });
	const before = await allProgress(open, page);
	await open(`chapter=${id("One")}`);
	const a = card(page, id("One"), "src/a.ts");
	let release = () => {};
	const held = new Promise<void>((r) => {
		release = r;
	});
	let posts = 0;
	await page.route(
		(u) => /\/api\/r\/[^/]+\/chapters\/place$/.test(u.pathname),
		async (route) => {
			posts++;
			if (posts === 1) {
				await held;
				return route.continue();
			}
			// The second: refused, as a push the page hasn't read is.
			return route.fulfill({
				status: 409,
				contentType: "application/json",
				body: JSON.stringify({
					error: "Refused: the head moved on to deadbeef; read chapters again",
					code: "head",
				}),
			});
		},
	);
	await moveTo(page, a, "2 Two");
	const button = moveButton(a);
	await expect(button).toHaveAttribute("aria-busy", "true");
	await expect(button.getByRole("status", { name: "Moving" })).toBeVisible();
	await expect(
		list(page).getByRole("button", { name: "Unplaced", exact: true }),
	).toBeDisabled();
	await list(page)
		.getByRole("button", { name: "Unplaced", exact: true })
		.click({ force: true });
	expect(posts).toBe(1);
	release();
	await expect(a).toHaveCount(0);

	// Back on Two: a.ts to Unplaced, refused.
	await open(`chapter=${id("Two")}`);
	const moved = card(page, id("Two"), "src/a.ts");
	await moveTo(page, moved, "Unplaced");
	const error = page.getByTestId("move-to-chapter-error");
	await expect(error).toHaveText("The PR has a new head · reload");
	await expect(error.getByRole("button", { name: "Retry" })).toHaveCount(0);
	await expect(list(page)).toContainText("Unplaced");
	await expect(list(page)).not.toContainText("deadbeef");
	await expect(moved).toBeVisible();
	await expect(toast(page)).toHaveCount(0);
	expect(await allProgress(open, page)).toBe(before);
});

/**
 * Closes an open popover or sheet as the reviewer might while a write is
 * out. A scroll: one that takes the button out of view (the fixture's
 * page is lengthened so it can); the phone's sheet is modal, a scroll
 * doesn't close it.
 */
async function closeBy(page: Page, how: "Escape" | "a scroll") {
	if (how === "Escape") await page.keyboard.press("Escape");
	else await scrollAway(page);
}

/** Scrolls the page a few screens down, past every card (the page lengthened first). */
async function scrollAway(page: Page) {
	await page.evaluate(() => {
		document.body.style.paddingBottom = `${innerHeight * 4}px`;
		window.scrollTo(0, document.documentElement.scrollHeight);
	});
}

test("the list stays open, under its button, through a scroll that keeps the button in view (the page's own anchoring as lines load), and closes once the button leaves the view", async ({
	page,
	pr,
	agentCrb,
}) => {
	test.skip(
		test.info().project.name === "phone",
		"the phone's sheet is modal: a scroll doesn't close it",
	);
	const { open, id } = await setup({ page, pr, agentCrb });
	await open(`chapter=${id("One")}`);
	const a = card(page, id("One"), "src/a.ts");
	const button = moveButton(a);
	await button.click();
	await expect(list(page)).toBeVisible();
	// A scroll of a few pixels, as anchoring makes when lines load above.
	await page.evaluate(() => {
		document.body.style.paddingBottom = `${innerHeight * 4}px`;
		window.scrollBy(0, 30);
	});
	await expect
		.poll(async () => {
			const b = await button.boundingBox();
			const l = await list(page).boundingBox();
			return b && l ? Math.round(l.y - (b.y + b.height)) : null;
		})
		.toBe(4);
	await expect(list(page)).toBeVisible();
	await scrollAway(page);
	await expect(list(page)).toHaveCount(0);
});

for (const how of ["Escape", "a scroll"] as const) {
	test(`the list closed by ${how} while the move is out: the control keeps its spinner and doesn't open again, one move goes out, then it lands with its Undo`, async ({
		page,
		pr,
		agentCrb,
	}) => {
		if (how === "a scroll")
			test.skip(
				test.info().project.name === "phone",
				"the phone's sheet is modal: a scroll doesn't close it",
			);
		const { open, id } = await setup({ page, pr, agentCrb });
		const before = await allProgress(open, page);
		await open(`chapter=${id("One")}`);
		const a = card(page, id("One"), "src/a.ts");
		let release = () => {};
		const held = new Promise<void>((r) => {
			release = r;
		});
		let posts = 0;
		await page.route(
			(u) => /\/api\/r\/[^/]+\/chapters\/place$/.test(u.pathname),
			async (route) => {
				posts++;
				await held;
				await route.continue();
			},
		);
		await moveTo(page, a, "2 Two");
		const button = moveButton(a);
		await expect(button).toHaveAttribute("aria-busy", "true");
		await closeBy(page, how);
		await expect(list(page)).toHaveCount(0);
		// The write outlives the list: the spinner stays on the control.
		await expect(button).toHaveAttribute("aria-busy", "true");
		await expect(button.getByRole("status", { name: "Moving" })).toBeVisible();
		// A press doesn't open it again, so no second move can be picked.
		await button.click();
		await expect(button).toHaveAttribute("aria-expanded", "false");
		await expect(list(page)).toHaveCount(0);
		expect(posts).toBe(1);
		release();
		await expect(a).toHaveCount(0);
		await expect(toast(page)).toBeVisible();
		expect(posts).toBe(1);
		expect(await allProgress(open, page)).toBe(before);
	});
}

test("a page that holds only a renamed file's file-level row moves that row alone, and Undo puts it back", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { open, id } = await setup({ page, pr, agentCrb }, RENAME_CUT, {
		fixture: RENAMED,
	});
	const before = await allProgress(open, page);
	await open(`chapter=${id("Two")}`);
	const lines = card(page, id("Two"), "src/c.ts");
	await expect(lines.getByTestId("file-chapter-scissors")).toBeVisible();
	await open(`chapter=${id("One")}`);
	const renamed = card(page, id("One"), "src/c.ts");
	await expect(renamed).toBeVisible();
	await moveTo(page, renamed, "2 Two");
	await expect(renamed).toHaveCount(0);
	await expect(card(page, id("One"), "src/a.ts")).toBeVisible();
	await toast(page).getByRole("button", { name: "Undo" }).click();
	await expect(toast(page)).toHaveCount(0);
	await expect(card(page, id("One"), "src/c.ts")).toBeVisible();
	// Again, on the page read afresh (the Undo's cards settle without a
	// scroll that would close the list), and kept: Two holds all of c.ts.
	await open(`chapter=${id("One")}`);
	await expect(moveButton(card(page, id("One"), "src/c.ts"))).toBeVisible();
	await moveTo(page, card(page, id("One"), "src/c.ts"), "2 Two");
	await expect(card(page, id("One"), "src/c.ts")).toHaveCount(0);
	await page.clock.fastForward(10_000);
	await expect(toast(page)).toHaveCount(0);
	await open(`chapter=${id("Two")}`);
	await expect(card(page, id("Two"), "src/c.ts")).toBeVisible();
	await expect(
		card(page, id("Two"), "src/c.ts").getByTestId("file-chapter-scissors"),
	).toHaveCount(0);
	expect(await allProgress(open, page)).toBe(before);
});

test("a chapter whose lines are all read, a renamed file's rename still unread, says the file left in the strip, never a finished-looking N / N", async ({
	page,
	pr,
	agentCrb,
}) => {
	// One: a.ts (marked) and c.ts's rename; Two: c.ts's lines.
	const { open, id } = await setup({ page, pr, agentCrb }, RENAME_CUT, {
		fixture: RENAMED,
		mark: "src/a.ts",
	});
	await open(`chapter=${id("Two")}`);
	const one = chapterItem(page, 1);
	await expect(one.getByTestId("chapter-strip-hidden-left")).toHaveText(
		"1 file left",
	);
	await expect(one.getByTestId("chapter-strip-tally")).toHaveCount(0);
	await expect(one).toHaveAccessibleName(/^1 One, .*, 1 file left$/);
	await expect(one).not.toHaveAttribute("data-done");
	await expectNoPageOverflow(page);
});

test("Undo after a whole move from All of a renamed file cut across chapters puts every row back, the file-level row too", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { open, id } = await setup({ page, pr, agentCrb }, RENAME_CUT, {
		fixture: RENAMED,
	});
	const before = await allProgress(open, page);
	await expect(unplacedItem(page)).toHaveAccessibleName(/^Unplaced, 2 lines, /);
	const unplacedBefore = await unplacedItem(page).getAttribute("aria-label");
	const c = fileSection(page, "src/c.ts");
	await expect(c.getByTestId("file-chapter-chip")).toHaveCount(2);
	await moveTo(page, c, "Unplaced");
	await expect(unplacedItem(page)).not.toHaveAccessibleName(
		unplacedBefore ?? "",
	);
	await toast(page).getByRole("button", { name: "Undo" }).click();
	await expect(toast(page)).toHaveCount(0);
	await expect(c.getByTestId("file-chapter-chip")).toHaveCount(2);
	await expect(unplacedItem(page)).toHaveAccessibleName(unplacedBefore ?? "");
	// The rename is One's again, on its own.
	await open(`chapter=${id("One")}`);
	await expect(card(page, id("One"), "src/c.ts")).toBeVisible();
	expect(await allProgress(open, page)).toBe(before);
});

test("Undo after a move from Unplaced of a renamed file's unplaced rename puts it back in Unplaced", async ({
	page,
	pr,
	agentCrb,
}) => {
	// One: a.ts; Two: c.ts's lines; c.ts's rename and d.ts unplaced.
	const { open, id } = await setup(
		{ page, pr, agentCrb },
		[
			{ title: "One", files: [whole("src/a.ts")] },
			RENAME_CUT[1] as SplitChapter,
		],
		{ fixture: RENAMED },
	);
	const before = await allProgress(open, page);
	await open("chapter=unplaced");
	await expect(unplacedItem(page)).toHaveAccessibleName(
		/^Unplaced, \d+ lines?, /,
	);
	const unplacedBefore = await unplacedItem(page).getAttribute("aria-label");
	const c = card(page, "unplaced", "src/c.ts");
	await expect(c).toBeVisible();
	await moveTo(page, c, "1 One");
	await expect(c).toHaveCount(0);
	await toast(page).getByRole("button", { name: "Undo" }).click();
	await expect(toast(page)).toHaveCount(0);
	await expect(card(page, "unplaced", "src/c.ts")).toBeVisible();
	await expect(unplacedItem(page)).toHaveAccessibleName(unplacedBefore ?? "");
	await open(`chapter=${id("One")}`);
	await expect(card(page, id("One"), "src/a.ts")).toBeVisible();
	await expect(card(page, id("One"), "src/c.ts")).toHaveCount(0);
	expect(await allProgress(open, page)).toBe(before);
});

test("a chapter title holding markup and bidi characters shows as text in the list", async ({
	page,
	pr,
	agentCrb,
}) => {
	const evil = '<img src=x onerror="window.__moved=1">\u202Eevil';
	const { open, id } = await setup({ page, pr, agentCrb }, [
		{ title: evil, files: [whole("src/a.ts")] },
		{ title: "Two", files: [whole("src/b.ts")] },
	]);
	await open(`chapter=${id("Two")}`);
	await moveButton(card(page, id("Two"), "src/b.ts")).click();
	const row = list(page).getByRole("button", { name: /^1 / });
	await expect(row).toContainText('<img src=x onerror="window.__moved=1">');
	await expect(row).not.toContainText("\u202E");
	await expect(list(page).locator("img")).toHaveCount(0);
	expect(await page.evaluate(() => "__moved" in window)).toBe(false);
});

test("no control on an earlier patch set", async ({ page, pr, agentCrb }) => {
	const { p, open } = await setup({ page, pr, agentCrb }, SPLIT);
	// A push and a mark: PS 2; PS 1 is an earlier patch set.
	const head = p.moveHead({
		message: "a push",
		files: { "src/b.ts": edit(B, [5, 10, 15]) },
	});
	await open(`?head=${head}&from=branch`);
	const d = fileSection(page, "src/d.ts");
	await clicksReady(page, fileActionButton(d, "Mark remaining reviewed"));
	await fileAction(d, "Mark remaining reviewed");
	await marksStored(page);
	await expect(moveButton(page.locator("body"))).toBeVisible();
	await open("?ps=1");
	await expect(strip(page)).toHaveAttribute("data-state", "ready");
	await expect(fileSection(page, "src/a.ts")).toBeVisible();
	await expect(
		fileSection(page, "src/a.ts").getByTestId("file-chapter-chip"),
	).toHaveRole("img");
	await expect(
		page.getByRole("button", { name: /Move to another/ }),
	).toHaveCount(0);
});

test("Advanced Features off: a chip is a label, a whole file on its chapter's page shows none, and nothing opens the list", async ({
	page,
	pr,
	agentCrb,
}) => {
	const { open, id } = await setup({ page, pr, agentCrb }, CUT, {
		advanced: false,
	});
	// All: a.ts's two chips, labels.
	const all = fileSection(page, "src/a.ts");
	await expect(all.getByTestId("file-chapter-chip")).toHaveCount(2);
	await expect(all.getByTestId("file-chapter-chip").first()).toHaveRole("img");
	await all.getByTestId("file-chapter-chip").first().click();
	await expect(list(page)).toHaveCount(0);
	await expect(
		page.getByRole("button", { name: /Move to another/ }),
	).toHaveCount(0);
	// Three's page: b.ts, whole there, shows no chip.
	await open(`chapter=${id("Three")}`);
	const b = card(page, id("Three"), "src/b.ts");
	await expect(b).toBeVisible();
	await expect(b.getByTestId("file-chapter-chip")).toHaveCount(0);
	await expect(
		page.getByRole("button", { name: /Move to another/ }),
	).toHaveCount(0);
	// Turned on: b.ts's own chip opens the list, titled.
	await setSwitch(page, "Enable Advanced Features", true);
	const own = b.getByTestId("file-chapter-chip");
	await expect(own).toHaveAttribute("data-chapter", id("Three"));
	await own.click();
	await expect(list(page)).toHaveAccessibleName("Move to another chapter");
	await expect(page.getByTestId("move-to-chapter-title")).toHaveText(
		"Move to another chapter",
	);
});

test("phone: the chip and the sheet's rows are 40px tap targets, the chip sits on the path's row (no row more), and nothing scrolls sideways", async ({
	page,
	pr,
	agentCrb,
}) => {
	test.skip(test.info().project.name !== "phone", "the phone's layout");
	const { open, id } = await setup({ page, pr, agentCrb });
	await open(`chapter=${id("One")}`);
	const a = card(page, id("One"), "src/a.ts");
	const header = a.locator(":scope > header");
	await expect(moveButton(a)).toBeVisible();
	// The header's rows (its wrapping row's children by their top), with
	// the control and without it: the control is on the path's row, and
	// the header wraps no worse.
	const rows = () =>
		header.evaluate((h) => {
			const wrap = h.querySelector(":scope > div.flex-wrap") as HTMLElement;
			const tops = [...wrap.children]
				.map((c) => c.getBoundingClientRect())
				.filter((r) => r.height > 0)
				.map((r) => Math.round(r.top));
			return new Set(tops).size;
		});
	const withControl = await rows();
	const path = (await a.getByTestId("file-extra").boundingBox()) ?? {
		y: 0,
		height: 0,
	};
	const control = (await moveButton(a).boundingBox()) ?? { y: -1, height: 0 };
	expect(control.y).toBeGreaterThanOrEqual(path.y);
	expect(control.y + control.height).toBeLessThanOrEqual(path.y + path.height);
	expect(await tapHeight(moveButton(a))).toBeGreaterThanOrEqual(40);
	await moveButton(a).click();
	await expect(list(page)).toHaveAttribute("data-layout", "sheet");
	for (const name of ["2 Two", "Unplaced"]) {
		const b = await list(page)
			.getByRole("button", { name, exact: true })
			.boundingBox();
		expect(b?.height ?? 0).toBeGreaterThanOrEqual(40);
	}
	await expectNoPageOverflow(page);
	await page.keyboard.press("Escape");
	await expect(list(page)).toHaveCount(0);
	// Without the control (taken out of the layout): as many rows.
	await moveButton(a).evaluate((el) => {
		(
			el.closest("[data-testid=file-chapter-chips]") as HTMLElement
		).style.display = "none";
	});
	const without = await rows();
	expect(withControl).toBe(without);
});
