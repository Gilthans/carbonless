import type { Locator, Page } from "@playwright/test";
import { AGENT_POLL_MS } from "../src/shared/agent";
import { expect, selectText, test } from "./agent-ui";
import {
	card,
	cardToggle,
	chapterCard,
	chapterItem,
	chip,
	elsewhereRow,
	joinAgent,
	outline,
	outlineFold,
	outlineRow,
	outlineSection,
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
	setSwitch,
	tapFilesButton,
	unitPicker,
} from "./files-ui";
import { expectLoadingThen, installClock, reviewPage } from "./fixtures";

/**
 * Review chapters, step 2 (CAR-537): with the Chapters switch on, Files
 * changed shows the strip, the chip and a page per chapter. Every split is
 * made through the agent's MCP tools, on invented files.
 */
const lines = (n: number, name: string) =>
	Array.from({ length: n }, (_, i) => `${name} ${i + 1}`);
const text = (ls: string[]) => `${ls.join("\n")}\n`;
const edit = (ls: string[], at: number[]) =>
	text(ls.map((l, i) => (at.includes(i + 1) ? `${l} v1` : l)));

const A = lines(20, "alpha");
const B = lines(20, "beta");
const D = lines(20, "delta");
// a.ts: lines 3 and 15 change (two clusters, 4 lines); b.ts: 5 and 15
// (4 lines); c.ts: new, 3 lines; d.ts: line 2 (2 lines). 13 lines in all.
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

type Hold = NonNullable<SplitChapter["files"]>[number];
const A3: Hold = { path: "src/a.ts", old: [[3, 3]], new: [[3, 3]] };
const A15: Hold = { path: "src/a.ts", old: [[15, 15]], new: [[15, 15]] };
const whole = (path: string) => ({ path, whole: true });

/** Core: b.ts, then a.ts's line 3 (the split's order, not the tree's); Rest: the rest. */
const TWO: SplitChapter[] = [
	{
		title: "Core",
		files: [whole("src/b.ts"), A3],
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

/** The fixture and a new file of 80 lines, long enough to scroll in. */
const withLong = {
	...fixture,
	files: [
		{
			message: "edits, a new file and a long one",
			files: {
				...(fixture.files[0]?.files ?? {}),
				"src/long.ts": text(lines(80, "long")),
			},
		},
	],
};

/** Core, two subchapters: Web (b.ts, a.ts's line 3) and Data (c.ts, long.ts); Rest the rest. */
const NESTED: SplitChapter[] = [
	{
		title: "Core",
		chapters: [
			{ title: "Web", files: [whole("src/b.ts"), A3] },
			{ title: "Data", files: [whole("src/c.ts"), whole("src/long.ts")] },
		],
	},
	{
		title: "Rest",
		files: [{ path: "src/a.ts", rest: true }, whole("src/d.ts")],
	},
];

/** Sixty characters. */
const LONG60 = "A chapter title of sixty characters, to fill a phone's strip";

/** A long-titled chapter with a subchapter, Rest, and Unplaced (a.ts's line 15, d.ts). */
const PHONE: SplitChapter[] = [
	{
		title: LONG60,
		chapters: [
			{ title: "Base", files: [whole("src/b.ts")] },
			{ title: "Sub", files: [A3] },
		],
	},
	{ title: "Rest", files: [whole("src/c.ts")] },
];

type Fixtures = Parameters<Parameters<typeof test>[2]>[0];

/**
 * A PR on its own crb, an agent joined, a split stored: the Files page
 * opened afresh (`search` added).
 */
async function withSplit(
	{ page, pr, agentCrb }: Pick<Fixtures, "page" | "pr" | "agentCrb">,
	chapters: SplitChapter[],
	opts: {
		search?: string;
		repo?: Parameters<Fixtures["pr"]>[0];
		/** Run on the page before the split is stored. */
		before?: () => Promise<void>;
	} = {},
) {
	await installClock(page);
	const p = await pr(opts.repo ?? fixture);
	const s = await agentCrb({ spawn: false });
	await page.goto(reviewPage(s.url, "files"));
	await expect(progress(page)).toBeVisible();
	await opts.before?.();
	const agent = await joinAgent(page, s.url);
	const ids = await splitWith(agent, chapters);
	const open = async (search = opts.search ?? "", ready = true) => {
		await page.goto(reviewPage(s.url, "files", search));
		if (ready) await expect(progress(page)).toBeVisible();
	};
	await open();
	return { p, s, ids, agent, open };
}

const id = (ids: Map<string, string>, title: string) => {
	const v = ids.get(title);
	if (!v) throw new Error(`No chapter "${title}" in ${[...ids.keys()]}`);
	return v;
};

/** The chapters read's requests the page makes. */
const isChaptersRead = (url: URL) => /\/chapters$/.test(url.pathname);

const lines13 = (page: Page) =>
	expect(progress(page)).toHaveAttribute("aria-valuetext", /\/ 13 lines/);

/** The cards a page draws, in order: their section and path. */
const pageCards = (page: Page) =>
	page
		.locator("section[data-card]")
		.evaluateAll((els) =>
			els.map(
				(el) =>
					`${(el.getAttribute("data-card") ?? "").split(":")[0]}:${el.getAttribute("aria-label")}`,
			),
		);

test.describe("on crb's own serve", () => {
	// The agent joins crb's own server.
	test.use({ crbServer: "own" });

	test("a review with no split shows no strip, no chip and no chips, and reads no chapters", async ({
		page,
		pr,
		agentCrb,
	}) => {
		// Any request about chapters: the split's read, the compared one's.
		let reads = 0;
		await page.route(
			(url) => /\/chapters(\/|$)/.test(url.pathname),
			(route) => {
				reads += 1;
				return route.continue();
			},
		);
		await installClock(page);
		await pr(fixture);
		const s = await agentCrb({ spawn: false });
		await page.goto(reviewPage(s.url, "files"));
		await lines13(page);
		await joinAgent(page, s.url);
		await page.goto(reviewPage(s.url, "files"));
		await lines13(page);
		await expect(fileSection(page, "src/a.ts")).toBeVisible();
		await expect(strip(page)).toHaveCount(0);
		await expect(chip(page)).toHaveCount(0);
		await expect(page.getByTestId("file-chapter-chips")).toHaveCount(0);
		// Past the agent's poll: still nothing read.
		await page.clock.fastForward(AGENT_POLL_MS);
		await expect(strip(page)).toHaveCount(0);
		expect(reads).toBe(0);
	});

	test("every chapter in the strip, and All, shows reviewed of total in the bar's unit, not only the current one; a read chapter keeps its tick and its count; the page never scrolls sideways at 360 px", async ({
		page,
		pr,
		agentCrb,
		isMobile,
	}) => {
		if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
		const { ids, open } = await withSplit({ page, pr, agentCrb }, TWO);
		await open(`chapter=${id(ids, "Rest")}`);
		const tally = (el: Locator) => el.getByTestId("chapter-strip-tally");
		await expect(tally(chapterItem(page, 1))).toHaveText(/^0 \/ \d+$/);
		await expect(tally(chapterItem(page, 2))).toHaveText(/^0 \/ \d+$/);
		await expect(
			tally(strip(page).getByTestId("chapter-strip-all")),
		).toHaveText(/^0 \/ 13$/);
		await expectNoPageOverflow(page);
		// Core read on its page: its tick, and still its count.
		await chapterItem(page, 1).click();
		for (const path of ["src/b.ts", "src/a.ts"]) {
			const c = card(page, id(ids, "Core"), path);
			await clicksReady(page, fileActionButton(c, "Mark remaining reviewed"));
			await fileAction(c, "Mark remaining reviewed");
			await marksStored(page);
		}
		await chapterItem(page, 2).click();
		await expect(chapterItem(page, 1)).toHaveAttribute("data-done", "true");
		const n = (await tally(chapterItem(page, 1)).innerText()).split(" / ")[1];
		await expect(tally(chapterItem(page, 1))).toHaveText(`${n} / ${n}`);
		await expectNoPageOverflow(page);
	});

	test("the strip counts each chapter; a chapter's page shows its card, its files in the split's order and its counts, through a reload and the tabs", async ({
		page,
		pr,
		agentCrb,
	}) => {
		const { ids, open } = await withSplit({ page, pr, agentCrb }, TWO);
		const core = id(ids, "Core");
		const rest = id(ids, "Rest");
		await expect(chapterItem(page, 1)).toHaveAccessibleName(
			"1 Core, 0% reviewed",
		);
		await expect(chapterItem(page, 2)).toHaveAccessibleName(
			"2 Rest, 0% reviewed",
		);
		await expect(strip(page).getByTestId("chapter-strip-unplaced")).toHaveCount(
			0,
		);
		await lines13(page);
		// All: each file's header names its chapter.
		await expect(
			fileSection(page, "src/b.ts").getByTestId("file-chapter-chips"),
		).toBeVisible();

		await chapterItem(page, 1).click();
		await expect(page).toHaveURL(new RegExp(`chapter=${core}`));
		await expect(chapterCard(page, 1)).toHaveAccessibleName(/Core/);
		await expect(chapterCard(page, 2)).toHaveCount(0);
		expect(await pageCards(page)).toEqual([
			`${core}:src/b.ts`,
			`${core}:src/a.ts`,
		]);
		await expect(progress(page)).toHaveAttribute(
			"aria-valuetext",
			/\b0 \/ 6 lines/,
		);
		await expect(chip(page)).toHaveAccessibleName(/^1 Core, /);
		// The first unread card opens.
		await expect(cardToggle(card(page, core, "src/b.ts"))).toHaveAttribute(
			"aria-expanded",
			"true",
		);
		await expect(cardToggle(card(page, core, "src/a.ts"))).toHaveAttribute(
			"aria-expanded",
			"false",
		);

		await open(`chapter=${core}`);
		await expect(chapterCard(page, 1)).toHaveAccessibleName(/Core/);
		await expect(progress(page)).toHaveAttribute(
			"aria-valuetext",
			/\b0 \/ 6 lines/,
		);
		await page.getByRole("link", { name: "Overview" }).first().click();
		await expect(page).not.toHaveURL(/\/files/);
		await page.getByRole("link", { name: "Files changed" }).first().click();
		await expect(page).toHaveURL(new RegExp(`chapter=${core}`));
		await expect(chapterCard(page, 1)).toHaveAccessibleName(/Core/);

		// The list, from the chip: Rest.
		await chip(page).click();
		await page
			.getByTestId("chapter-list")
			.getByRole("button", { name: /^2 Rest/ })
			.click();
		await expect(page).toHaveURL(new RegExp(`chapter=${rest}`));
		expect(await pageCards(page)).toEqual([
			`${rest}:src/a.ts`,
			`${rest}:src/c.ts`,
			`${rest}:src/d.ts`,
		]);
		await expect(progress(page)).toHaveAttribute(
			"aria-valuetext",
			/\b0 \/ 7 lines/,
		);
	});

	test("ticking a box on a chapter's page moves the chapter's count, the strip's and All's, and nothing in another chapter", async ({
		page,
		pr,
		agentCrb,
	}) => {
		const { ids } = await withSplit({ page, pr, agentCrb }, TWO);
		const core = id(ids, "Core");
		await chapterItem(page, 1).click();
		const b = card(page, core, "src/b.ts");
		await expect(cardToggle(b)).toHaveAttribute("aria-expanded", "true");
		const box = b
			.getByRole("checkbox", { name: "Mark cluster reviewed" })
			.first();
		await box.click();
		await expect(progress(page)).toHaveAttribute(
			"aria-valuetext",
			/\b2 \/ 6 lines/,
		);
		await expect(chapterItem(page, 1)).toHaveAccessibleName(
			"1 Core, 33% reviewed",
		);
		await expect(chapterItem(page, 2)).toHaveAccessibleName(
			"2 Rest, 0% reviewed",
		);
		await expect(
			strip(page).getByTestId("chapter-strip-all"),
		).toHaveAccessibleName("All, 15% reviewed");
		await expect(chip(page)).toHaveAccessibleName(/Core, 33% reviewed/);
		// The card stays open, the box keeps the focus.
		await expect(cardToggle(b)).toHaveAttribute("aria-expanded", "true");
		await expect(box).toBeFocused();
	});

	test("a cut file: the scissors chip, the row that names the other chapter, and Mark remaining leaves the other chapter's lines unreviewed", async ({
		page,
		pr,
		agentCrb,
	}) => {
		const { ids, s } = await withSplit({ page, pr, agentCrb }, TWO);
		const core = id(ids, "Core");
		const rest = id(ids, "Rest");
		await chapterItem(page, 1).click();
		const a = card(page, core, "src/a.ts");
		await expect(a.getByTestId("file-chapter-scissors")).toBeVisible();
		await cardToggle(a).click();
		await expect(cardToggle(a)).toHaveAttribute("aria-expanded", "true");
		await expect(elsewhereRow(a)).toHaveAccessibleName(
			"2 lines in chapter 2, Rest",
		);
		await fileAction(a, "Mark remaining reviewed");
		await expect(progress(page)).toHaveAttribute(
			"aria-valuetext",
			/\b2 \/ 6 lines/,
		);
		await marksStored(page);
		// The server's review: a.ts's line 15 is still unreviewed.
		const u = new URL(s.url);
		const review = (await (
			await fetch(
				`${u.origin}/api/r/${u.pathname.split("/").at(-1)}/review${u.search}`,
			)
		).json()) as {
			progress: { lines: { total: number; reviewed: number } };
			files: { path: string; clusters: { state: string }[] }[];
		};
		expect(review.progress.lines).toMatchObject({ total: 13, reviewed: 2 });
		expect(
			review.files
				.find((f) => f.path === "src/a.ts")
				?.clusters.map((c) => c.state),
		).toEqual(["reviewed", "unreviewed"]);
		// The row goes to the other chapter.
		await cardToggle(a).click();
		await elsewhereRow(a).click();
		await expect(page).toHaveURL(new RegExp(`chapter=${rest}`));
		// All: one of a.ts's clusters ticked, the other not.
		await strip(page).getByTestId("chapter-strip-all").click();
		await expect(page).not.toHaveURL(/chapter=/);
		const all = fileSection(page, "src/a.ts");
		await cardToggle(all).click();
		const boxes = all.getByRole("checkbox", { name: /cluster/ });
		await expect(boxes).toHaveCount(2);
		await expect(boxes.nth(0)).toBeChecked();
		await expect(boxes.nth(1)).not.toBeChecked();
	});

	test("Advanced on: a selection on a chapter's page offers no Split cluster (the page draws no layout); the same one on All does", async ({
		page,
		pr,
		agentCrb,
	}) => {
		test.skip(
			test.info().project.name === "phone",
			"the bar's offer, not its layout",
		);
		const { ids } = await withSplit({ page, pr, agentCrb }, TWO);
		await setSwitch(page, "Enable Advanced Features", true);
		const bar = page.getByTestId("selection-bar");
		const scissors = bar.getByRole("button", { name: "Split cluster" });
		const number5 = (section: Locator) =>
			section
				.locator('tr[data-testid="diff-line"][data-new-no="5"]')
				.getByTestId("new")
				.first();
		const pick5 = async (section: Locator) => {
			await number5(section).click();
			await expect(section.locator("tr[data-picked]")).toHaveCount(1);
			await expect(bar.getByRole("button", { name: "Comment" })).toBeVisible();
		};
		await chapterItem(page, 1).click();
		const b = card(page, id(ids, "Core"), "src/b.ts");
		// The arrival opens the page's first card: a click on its toggle
		// races that open, and closes it when it comes second.
		await expect(cardToggle(b)).toHaveAttribute("aria-expanded", "true");
		await pick5(b);
		await expect(scissors).toHaveCount(0);
		// A click on the line alone lets it go: All's pick starts afresh.
		await number5(b).click();
		await expect(b.locator("tr[data-picked]")).toHaveCount(0);
		await strip(page).getByTestId("chapter-strip-all").click();
		await expect(page).not.toHaveURL(/chapter=/);
		const all = fileSection(page, "src/b.ts");
		await cardToggle(all).click();
		await expect(cardToggle(all)).toHaveAttribute("aria-expanded", "true");
		await pick5(all);
		await expect(scissors).toBeVisible();
	});

	test("one file in two subchapters of a page: two cards, opening one leaves the other closed", async ({
		page,
		pr,
		agentCrb,
	}) => {
		const { ids, open } = await withSplit({ page, pr, agentCrb }, [
			{
				title: "Core",
				chapters: [
					{ title: "First", files: [A3] },
					{ title: "Second", files: [A15] },
				],
			},
			{
				title: "Rest",
				files: [whole("src/b.ts"), whole("src/c.ts"), whole("src/d.ts")],
			},
		]);
		const core = id(ids, "Core");
		const first = id(ids, "First");
		const second = id(ids, "Second");
		await open(`chapter=${core}`);
		await expect(page.getByTestId("chapter-card")).toHaveCount(3);
		// The top card counts the whole chapter, its subchapters' lines too.
		await expect(chapterCard(page, 1)).toContainText("+2");
		await expect(chapterCard(page, 1)).toContainText("−2");
		await expect(
			chapterCard(page, 1).getByTestId("chapter-card-count"),
		).toHaveText("0 / 4 lines");
		await expect(chapterCard(page, 2)).toContainText("+1");
		expect(await pageCards(page)).toEqual([
			`${first}:src/a.ts`,
			`${second}:src/a.ts`,
		]);
		const one = card(page, first, "src/a.ts");
		const two = card(page, second, "src/a.ts");
		await expect(cardToggle(one)).toHaveAttribute("aria-expanded", "true");
		await expect(cardToggle(two)).toHaveAttribute("aria-expanded", "false");
		await cardToggle(two).click();
		await expect(cardToggle(two)).toHaveAttribute("aria-expanded", "true");
		await expect(cardToggle(one)).toHaveAttribute("aria-expanded", "false");
		// The address names the file; a reload opens the file's first card.
		await expect(page).toHaveURL(/[?&]path=src%2Fa\.ts/);
		await page.reload();
		await expect(cardToggle(one)).toHaveAttribute("aria-expanded", "true");
		await expect(cardToggle(two)).toHaveAttribute("aria-expanded", "false");
	});

	test("a subchapter's address and its row in the list open its chapter's page at its section, under the bar, with the section's first unread card open", async ({
		page,
		pr,
		agentCrb,
	}) => {
		// Web opens long.ts at the page's top: Data is far below it.
		const { ids, open } = await withSplit(
			{ page, pr, agentCrb },
			[
				{
					title: "Core",
					chapters: [
						{ title: "Web", files: [whole("src/long.ts"), whole("src/b.ts")] },
						{ title: "Data", files: [whole("src/c.ts"), A3] },
					],
				},
				{
					title: "Rest",
					files: [{ path: "src/a.ts", rest: true }, whole("src/d.ts")],
				},
			],
			{ repo: withLong },
		);
		const core = id(ids, "Core");
		const web = id(ids, "Web");
		const data = id(ids, "Data");
		const section = page.locator(
			`[data-testid="chapter-card"][data-section="${data}"]`,
		);
		const opened = page.locator(
			'section[data-card] > header button[data-file-toggle][aria-expanded="true"]',
		);
		const atData = async () => {
			await expect(section).toBeInViewport();
			const bar = await progress(page).boundingBox();
			const box = await section.boundingBox();
			expect(box?.y ?? 0).toBeGreaterThanOrEqual(
				(bar?.y ?? 0) + (bar?.height ?? 0) - 1,
			);
			await expect(cardToggle(card(page, data, "src/c.ts"))).toHaveAttribute(
				"aria-expanded",
				"true",
			);
			await expect(opened).toHaveCount(1);
		};
		await open(`chapter=${data}`);
		await atData();
		// The page's top: its first unread card, Data out of view.
		await open(`chapter=${core}`);
		await expect(cardToggle(card(page, web, "src/long.ts"))).toHaveAttribute(
			"aria-expanded",
			"true",
		);
		await expect(section).not.toBeInViewport();
		await chip(page).click();
		await page
			.getByTestId("chapter-list-sections")
			.getByRole("button", { name: /^1\.2 Data/ })
			.click();
		await expect(page).toHaveURL(new RegExp(`chapter=${data}`));
		await atData();
	});

	test("on a chapter's page the open card names its file in the address and the tree, a reload reopens it, and one card is open at a time", async ({
		page,
		pr,
		agentCrb,
	}) => {
		const { ids, open } = await withSplit({ page, pr, agentCrb }, TWO);
		const core = id(ids, "Core");
		await open(`chapter=${core}`);
		const b = card(page, core, "src/b.ts");
		const a = card(page, core, "src/a.ts");
		const opened = page.locator(
			'section[data-card] > header button[data-file-toggle][aria-expanded="true"]',
		);
		await expect(cardToggle(b)).toHaveAttribute("aria-expanded", "true");
		await expect(page).toHaveURL(/[?&]path=src%2Fb\.ts/);
		await cardToggle(a).click();
		await expect(cardToggle(a)).toHaveAttribute("aria-expanded", "true");
		await expect(cardToggle(b)).toHaveAttribute("aria-expanded", "false");
		await expect(opened).toHaveCount(1);
		await expect(page).toHaveURL(/[?&]path=src%2Fa\.ts/);
		await expect(page).toHaveURL(new RegExp(`chapter=${core}`));
		// The outline (the folders' place on a chapter's page) marks it.
		await withOutline(page, async () => {
			await expect(outlineRow(page, "src/a.ts")).toHaveAttribute(
				"aria-current",
				"true",
			);
		});
		await page.reload();
		await expect(cardToggle(a)).toHaveAttribute("aria-expanded", "true");
		await expect(cardToggle(b)).toHaveAttribute("aria-expanded", "false");
		await expect(opened).toHaveCount(1);
	});

	test("finishing a chapter's last file shows the foot; Next opens the next unread chapter on its first unread file; with nothing left it opens Final Verdict", async ({
		page,
		pr,
		agentCrb,
	}) => {
		const { ids, open } = await withSplit({ page, pr, agentCrb }, [
			{ title: "Core", files: [whole("src/b.ts")] },
			{
				title: "Rest",
				files: [whole("src/a.ts"), whole("src/c.ts"), whole("src/d.ts")],
			},
		]);
		const core = id(ids, "Core");
		const rest = id(ids, "Rest");
		await open(`chapter=${core}`);
		const b = card(page, core, "src/b.ts");
		await expect(cardToggle(b)).toHaveAttribute("aria-expanded", "true");
		await fileAction(b, "Mark remaining reviewed");
		const next = page.getByTestId("chapter-foot-next");
		await expect(page.getByTestId("chapter-foot")).toBeInViewport();
		await expect(next).toHaveAccessibleName("Next: 2 Rest, 0% reviewed");
		await clicksReady(page, page.getByTestId("chapter-foot"));
		await next.click();
		await expect(page).toHaveURL(new RegExp(`chapter=${rest}`));
		for (const path of ["src/a.ts", "src/c.ts", "src/d.ts"]) {
			const c = card(page, rest, path);
			await expect(cardToggle(c)).toHaveAttribute("aria-expanded", "true");
			await marksReady(page, c);
			await fileAction(c, "Mark remaining reviewed");
		}
		await expect(page.getByTestId("chapter-foot")).toBeInViewport();
		await expect(next).toHaveAccessibleName("Final Verdict");
		await clicksReady(page, page.getByTestId("chapter-foot"));
		await next.click();
		await expect(page).toHaveURL(/\/verdict/);
	});

	test("Unplaced: a split that leaves lines out has the item and its page; one that leaves none has no item, and its address shows the card alone", async ({
		page,
		pr,
		agentCrb,
	}) => {
		const { agent, open } = await withSplit({ page, pr, agentCrb }, [
			TWO[0] as SplitChapter,
			{
				title: "Rest",
				files: [{ path: "src/a.ts", rest: true }, whole("src/c.ts")],
			},
		]);
		const item = strip(page).getByTestId("chapter-strip-unplaced");
		await expect(item).toHaveAccessibleName(/^Unplaced, 2 lines, /);
		await expect(item).toHaveAttribute("data-warn", "true");
		await item.click();
		await expect(page).toHaveURL(/chapter=unplaced/);
		await expect(chapterCard(page, 1)).toHaveAccessibleName(/Unplaced/);
		expect(await pageCards(page)).toEqual(["unplaced:src/d.ts"]);
		await expect(progress(page)).toHaveAttribute(
			"aria-valuetext",
			/\b0 \/ 2 lines/,
		);

		await splitWith(agent, TWO, { replace: true });
		await open();
		await expect(chapterItem(page, 2)).toBeVisible();
		await expect(item).toHaveCount(0);
		await open("chapter=unplaced");
		await expect(chapterCard(page, 1)).toHaveAccessibleName(/Unplaced/);
		await expect(page.getByTestId("chapter-card-unplaced")).toBeVisible();
		expect(await pageCards(page)).toEqual([]);
	});

	test("while the split is on its way the strip and a named chapter's cards hold skeletons, never All's files or a 0; a failed read has Retry and All works", async ({
		expectConsoleError,
		page,
		pr,
		agentCrb,
	}) => {
		const { ids, open } = await withSplit({ page, pr, agentCrb }, TWO);
		const core = id(ids, "Core");
		let release = () => {};
		const held = new Promise<void>((r) => {
			release = r;
		});
		await page.route(isChaptersRead, async (route) => {
			await held;
			await route.continue();
		});
		await open(`chapter=${core}`, false);
		await expect(
			strip(page).getByTestId("chapter-strip-skeleton").first(),
		).toBeVisible();
		await expect(page.getByTestId("chapter-chip-loading")).toBeVisible();
		await expectLoadingThen({
			loading: page.getByTestId("chapter-page-loading"),
			empty: [
				fileSection(page, "src/a.ts"),
				// The bar and the strip (the tree's per-file counts are the PR's own).
				page.locator("[data-page-bar]").getByText(/\b0 \/ \d+ lines|\b0%/),
				strip(page).getByText(/\b0%/),
			],
			release,
			result: chapterCard(page, 1),
		});
		await expect(progress(page)).toHaveAttribute(
			"aria-valuetext",
			/\b0 \/ 6 lines/,
		);
		await page.unroute(isChaptersRead);

		// A failed read: Retry on the strip's row, and All works.
		expectConsoleError(/500|Failed to load resource/);
		let reads = 0;
		await page.route(isChaptersRead, (route) => {
			reads += 1;
			return reads === 1
				? route.fulfill({ status: 500, body: "{}" })
				: route.continue();
		});
		await open();
		await expect(strip(page)).toHaveAttribute("data-state", "failed");
		await expect(fileSection(page, "src/a.ts")).toBeVisible();
		await lines13(page);
		await strip(page).getByRole("button", { name: "Retry" }).click();
		await expect(chapterItem(page, 1)).toBeVisible();
		expect(reads).toBe(2);
	});

	test("a chapter the split doesn't have opens All with the hint, and the address drops it", async ({
		page,
		pr,
		agentCrb,
	}) => {
		const { open } = await withSplit({ page, pr, agentCrb }, TWO);
		await open(`chapter=${"0".repeat(26)}`);
		await expect(page.getByTestId("chapter-gone-hint")).toHaveText(
			"That chapter is gone",
		);
		await expect(page).not.toHaveURL(/chapter=/);
		await expect(fileSection(page, "src/a.ts")).toBeVisible();
		await lines13(page);
	});

	test("the bar is as tall with the chip as without it", async ({
		page,
		pr,
		agentCrb,
	}) => {
		const phone = test.info().project.name === "phone";
		const widths = phone
			? [page.viewportSize()?.width ?? 0]
			: [1280, 640, 720, 800];
		const bar = page.locator("[data-page-bar]");
		const height = () =>
			bar.evaluate((el) => el.getBoundingClientRect().height);
		const sized = async (width: number) => {
			if (!phone) await page.setViewportSize({ width, height: 900 });
			return height();
		};
		const without: number[] = [];
		const long = "A chapter title of about sixty characters, to fill the chip";
		const { ids } = await withSplit(
			{ page, pr, agentCrb },
			[{ ...(TWO[0] as SplitChapter), title: long }, TWO[1] as SplitChapter],
			{
				// Measured before the split exists: no chip.
				before: async () => {
					await expect(chip(page)).toHaveCount(0);
					for (const w of widths) without.push(await sized(w));
					if (!phone) await page.setViewportSize({ width: 1280, height: 900 });
				},
			},
		);
		// All with the chip (and "to read" when a patch set was read
		// before: it needs a push, G2's tests).
		await expect(chip(page)).toHaveAccessibleName(/^All, /);
		const allWithChip: number[] = [];
		for (const w of widths) allWithChip.push(await sized(w));
		await chapterItem(page, 1).click();
		await expect(page).toHaveURL(new RegExp(`chapter=${id(ids, long)}`));
		await expect(chip(page)).toBeVisible();
		const withChip: number[] = [];
		for (const w of widths) withChip.push(await sized(w));
		console.log(
			`bar heights (${test.info().project.name}) at ${widths.join(", ")} px: without ${without.join(", ")}, All with the chip ${allWithChip.join(", ")}, with ${withChip.join(", ")}`,
		);
		expect(allWithChip).toEqual(without);
		expect(withChip).toEqual(without);
	});

	test("a chapter's title is text: on the strip, the chip, the list and the card", async ({
		page,
		pr,
		agentCrb,
	}) => {
		const title = '<img src=x onerror="window.__xss=1"></script>';
		await page.addInitScript(() => {
			(window as unknown as { __xss?: number }).__xss = undefined;
		});
		await withSplit({ page, pr, agentCrb }, [
			{ ...(TWO[0] as SplitChapter), title },
			TWO[1] as SplitChapter,
		]);
		await expect(chapterItem(page, 1)).toHaveAccessibleName(
			`1 ${title}, 0% reviewed`,
		);
		await chapterItem(page, 1).click();
		await expect(
			strip(page).getByTestId("chapter-strip-title").first(),
		).toHaveText(title);
		await expect(chip(page)).toHaveAccessibleName(
			`1 ${title}, 0% reviewed · all chapters`,
		);
		await expect(page.getByTestId("chapter-card-title")).toHaveText(title);
		await chip(page).click();
		await expect(page.getByTestId("chapter-list")).toContainText(title);
		await expect(page.locator('img[src="x"]')).toHaveCount(0);
		expect(
			await page.evaluate(
				() => (window as unknown as { __xss?: number }).__xss,
			),
		).toBeUndefined();
	});

	test("nothing on the bar moves when the split lands or the page changes: the unit picker keeps its place", async ({
		page,
		pr,
		agentCrb,
	}) => {
		const long = "A chapter title of about sixty characters, to fill the chip";
		const { open } = await withSplit({ page, pr, agentCrb }, [
			{ ...(TWO[0] as SplitChapter), title: long },
			TWO[1] as SplitChapter,
		]);
		let release = () => {};
		const held = new Promise<void>((r) => {
			release = r;
		});
		await page.route(isChaptersRead, async (route) => {
			await held;
			await route.continue();
		});
		const left = async () => (await unitPicker(page).boundingBox())?.x;
		await open("", false);
		await expect(page.getByTestId("chapter-chip-loading")).toBeVisible();
		const lefts = [await left()];
		release();
		await expect(chip(page)).toHaveAccessibleName(/^All, /);
		lefts.push(await left());
		await chapterItem(page, 2).click();
		await expect(chip(page)).toHaveAccessibleName(/^2 Rest, /);
		lefts.push(await left());
		await chapterItem(page, 1).click();
		await expect(chip(page)).toHaveAccessibleName(/^1 A chapter title/);
		lefts.push(await left());
		console.log(
			`picker left (${test.info().project.name}): skeleton, All, short, long: ${lefts.join(", ")}`,
		);
		expect(lefts[0]).toBeDefined();
		expect(lefts).toEqual(lefts.map(() => lefts[0]));
	});

	test("the chapter list opens under what opened it, inside the viewport, without scrolling the page; Escape gives focus back", async ({
		page,
		pr,
		agentCrb,
	}) => {
		test.skip(
			test.info().project.name === "phone",
			"a phone's list is the bottom sheet",
		);
		const { ids, open } = await withSplit({ page, pr, agentCrb }, TWO);
		await open(`chapter=${id(ids, "Core")}`);
		await expect(chip(page)).toHaveAccessibleName(/^1 Core, /);
		const list = page.getByTestId("chapter-list");
		const opener = strip(page).getByRole("button", {
			name: "All chapters",
			exact: true,
		});
		for (const from of [chip(page), opener]) {
			const scrollY = await page.evaluate(() => window.scrollY);
			await from.click();
			await expect(list).toBeVisible();
			const at = await from.boundingBox();
			const box = await list.boundingBox();
			const view = page.viewportSize();
			if (!at || !box || !view) throw new Error("no box");
			console.log(
				`list (${await from.getAttribute("aria-label")}): opener ${JSON.stringify(at)}, list ${JSON.stringify(box)}`,
			);
			expect(Math.abs(box.y - (at.y + at.height))).toBeLessThanOrEqual(8);
			expect(Math.abs(box.x - at.x)).toBeLessThanOrEqual(8);
			expect(box.x).toBeGreaterThanOrEqual(0);
			expect(box.y).toBeGreaterThanOrEqual(0);
			expect(box.x + box.width).toBeLessThanOrEqual(view.width);
			expect(box.y + box.height).toBeLessThanOrEqual(view.height);
			expect(await page.evaluate(() => window.scrollY)).toBe(scrollY);
			await page.keyboard.press("Escape");
			await expect(list).toHaveCount(0);
			await expect(from).toBeFocused();
		}
	});

	for (const which of ["the chip", "the strip's list button"] as const) {
		test(`${which} toggles the chapter list: a second press closes it and it stays closed`, async ({
			page,
			pr,
			agentCrb,
		}) => {
			const phone = test.info().project.name === "phone";
			await withSplit({ page, pr, agentCrb }, TWO);
			const list = page.getByTestId("chapter-list");
			const from =
				which === "the chip"
					? chip(page)
					: strip(page).getByRole("button", {
							name: "All chapters",
							exact: true,
						});
			await from.scrollIntoViewIfNeeded();
			const at = await from.boundingBox();
			if (!at) throw new Error("no box");
			await from.click();
			await expect(list).toBeVisible();
			// Pressed again where it is (a phone's sheet lays its backdrop over it).
			if (phone)
				await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2);
			else await from.click();
			await expect(list).toHaveCount(0);
			// Not opened again by the same press, a frame later.
			await page.evaluate(
				() => new Promise((r) => requestAnimationFrame(() => r(null))),
			);
			await expect(list).toHaveCount(0);
		});
	}

	test("on a phone a chapter card's title has its own row: a short one is one line, a long one at most three and wider than half the card", async ({
		page,
		pr,
		agentCrb,
	}) => {
		test.skip(
			test.info().project.name !== "phone",
			"the phone's layout of the card",
		);
		const long = "Fifty-two characters of a title, wrapped by its word"; // 52
		const { ids, open } = await withSplit({ page, pr, agentCrb }, [
			{
				title: long,
				chapters: [
					{ title: "Web app", files: [A3] },
					{ title: "Second", files: [A15] },
				],
			},
			{
				title: "Rest",
				files: [whole("src/b.ts"), whole("src/c.ts"), whole("src/d.ts")],
			},
		]);
		expect(long).toHaveLength(52);
		await page.setViewportSize({ width: 360, height: 740 });
		await open(`chapter=${id(ids, long)}`);
		await expect(page.getByTestId("chapter-card")).toHaveCount(3);
		const titleBox = (n: number) =>
			chapterCard(page, n)
				.getByTestId("chapter-card-title")
				.evaluate((el) => {
					const r = el.getBoundingClientRect();
					const card = el.closest("section")?.getBoundingClientRect();
					const line = Number.parseFloat(getComputedStyle(el).lineHeight);
					return {
						lines: Math.round(r.height / line),
						width: r.width,
						card: card?.width ?? 0,
					};
				});
		const top = await titleBox(1);
		const web = await titleBox(2);
		console.log(
			`card titles at ${page.viewportSize()?.width} px: ${JSON.stringify({ top, web })}`,
		);
		expect(web.lines).toBe(1);
		expect(top.lines).toBeLessThanOrEqual(3);
		expect(top.width).toBeGreaterThan(top.card / 2);
		await expectNoPageOverflow(page);
	});
	test("on a chapter's page the left panel's Files tab is the chapter's outline: its sections and files in order, a pick opens the card, one fold state with the page; All has the folders", async ({
		page,
		pr,
		agentCrb,
	}) => {
		test.skip(
			test.info().project.name === "phone",
			"the desktop's left panel (the phone's Files sheet has its own test)",
		);
		const { ids } = await withSplit({ page, pr, agentCrb }, NESTED, {
			repo: withLong,
		});
		const web = id(ids, "Web");
		const data = id(ids, "Data");
		await expect(page.getByTestId("file-tree")).toBeVisible();
		await expect(outline(page)).toHaveCount(0);

		await chapterItem(page, 1).click();
		await expect(outline(page)).toBeVisible();
		await expect(page.getByTestId("file-tree")).toHaveCount(0);
		const sections = outline(page).getByTestId("chapter-outline-section");
		await expect(sections).toHaveCount(2);
		expect(
			await sections.evaluateAll((els) =>
				els.map((el) => el.getAttribute("title")),
			),
		).toEqual(["1.1 Web", "1.2 Data"]);
		expect(
			await outline(page)
				.getByTestId("chapter-outline-file")
				.evaluateAll((els) => els.map((el) => el.getAttribute("aria-label"))),
		).toEqual([
			expect.stringMatching(/^src\/b\.ts, 4 lines here, 0% reviewed$/),
			expect.stringMatching(/^src\/a\.ts, 2 lines here, cut, 0% reviewed$/),
			expect.stringMatching(/^src\/c\.ts, 3 lines here, 0% reviewed$/),
			expect.stringMatching(/^src\/long\.ts, 80 lines here, 0% reviewed$/),
		]);
		// The open card's row is marked (the page opened its first unread).
		await expect(cardToggle(card(page, web, "src/b.ts"))).toHaveAttribute(
			"aria-expanded",
			"true",
		);
		await expect(outlineRow(page, "src/b.ts")).toHaveAttribute(
			"aria-current",
			"true",
		);

		// A pick opens its card, alone, and marks its row.
		await outlineRow(page, "src/long.ts").click();
		const long = card(page, data, "src/long.ts");
		await expect(cardToggle(long)).toHaveAttribute("aria-expanded", "true");
		await expect(cardToggle(card(page, web, "src/b.ts"))).toHaveAttribute(
			"aria-expanded",
			"false",
		);
		await expect(outlineRow(page, "src/long.ts")).toHaveAttribute(
			"aria-current",
			"true",
		);
		await expect(outlineRow(page, "src/b.ts")).not.toHaveAttribute(
			"aria-current",
			"true",
		);
		await expect(long.locator(":scope > header")).toBeInViewport();

		// A section's row brings its card into view and unfolds nothing.
		const webCard = page.locator(
			`[data-testid="chapter-card"][data-section="${web}"]`,
		);
		await expect(webCard).not.toBeInViewport();
		await outlineSection(page, "1.1 Web").click();
		await expect(webCard).toBeInViewport();
		await expect(cardToggle(long)).toHaveAttribute("aria-expanded", "true");

		// Folding in the outline folds the page's section, and the other way round.
		await outlineFold(page, "1.1 Web").click();
		await expect(webCard).toHaveAttribute("data-folded", "true");
		await expect(card(page, web, "src/a.ts")).toHaveCount(0);
		await expect(outlineRow(page, "src/a.ts")).toHaveCount(0);
		await expect(outlineRow(page, "src/b.ts")).toHaveCount(0);
		const dataCard = page.locator(
			`[data-testid="chapter-card"][data-section="${data}"]`,
		);
		await dataCard
			.locator(":scope > header button[aria-expanded]")
			.first()
			.click();
		await expect(outlineFold(page, "1.2 Data")).toHaveAttribute(
			"aria-expanded",
			"false",
		);
		await expect(outlineRow(page, "src/c.ts")).toHaveCount(0);
		await outlineFold(page, "1.1 Web").click();
		await expect(webCard).not.toHaveAttribute("data-folded", "true");
		await expect(outlineRow(page, "src/a.ts")).toHaveCount(1);
		// Folding marked nothing.
		await expect(progress(page)).toHaveAttribute(
			"aria-valuetext",
			/\b0 \/ 89 lines/,
		);

		// The Threads tab is the Threads tab.
		await page.getByRole("tab", { name: /^Threads/ }).click();
		await expect(outline(page)).toHaveCount(0);
		await expect(page.getByTestId("file-tree")).toHaveCount(0);
		await page.getByRole("tab", { name: /^Files/ }).click();
		await expect(outline(page)).toBeVisible();

		// All: the folders again.
		await strip(page).getByTestId("chapter-strip-all").click();
		await expect(page.getByTestId("file-tree")).toBeVisible();
		await expect(outline(page)).toHaveCount(0);
	});

	test("while the split is on its way with a chapter named, the left panel holds the outline's skeleton, never the folders' tree or an empty outline", async ({
		page,
		pr,
		agentCrb,
	}) => {
		test.skip(test.info().project.name === "phone", "the desktop's left panel");
		const { ids, open } = await withSplit({ page, pr, agentCrb }, TWO);
		const core = id(ids, "Core");
		let release = () => {};
		const held = new Promise<void>((r) => {
			release = r;
		});
		await page.route(isChaptersRead, async (route) => {
			await held;
			await route.continue();
		});
		await open(`chapter=${core}`, false);
		await expectLoadingThen({
			loading: page.getByTestId("chapter-outline-loading"),
			empty: [page.getByTestId("file-tree"), outline(page)],
			release,
			result: outline(page).getByTestId("chapter-outline-file"),
		});
		await expect(outline(page).getByTestId("chapter-outline-file")).toHaveCount(
			2,
		);
	});

	test("the closed view: the page opens nothing, its sections start folded; a file opens as usual, its own tick marks its part alone and opens nothing; the foot's Next works", async ({
		page,
		pr,
		agentCrb,
	}) => {
		const { ids, open } = await withSplit({ page, pr, agentCrb }, [
			{ title: "Core", files: [whole("src/a.ts"), whole("src/c.ts")] },
			{
				title: "Renames",
				closed: true,
				files: [whole("src/b.ts"), whole("src/d.ts")],
			},
		]);
		const core = id(ids, "Core");
		const renames = id(ids, "Renames");
		await open(`chapter=${renames}`);
		const top = chapterCard(page, 1);
		await expect(top).toHaveAccessibleName(/Renames/);
		await expect(top).toHaveAttribute("data-folded", "true");
		await expect(top.getByTestId("chapter-card-closed")).toBeVisible();
		await expect(page.locator("section[data-card]")).toHaveCount(0);
		await expect(progress(page)).toHaveAttribute(
			"aria-valuetext",
			/\b0 \/ 6 lines/,
		);

		// Unfolded: its files, none open.
		await top.locator(":scope > header button[aria-expanded]").first().click();
		const b = card(page, renames, "src/b.ts");
		const d = card(page, renames, "src/d.ts");
		await expect(b).toBeVisible();
		await expect(d).toBeVisible();
		const opened = page.locator(
			'section[data-card] > header button[data-file-toggle][aria-expanded="true"]',
		);
		await expect(opened).toHaveCount(0);

		// A file opens as usual; its tick marks its part, and nothing opens or moves.
		await cardToggle(b).click();
		await expect(cardToggle(b)).toHaveAttribute("aria-expanded", "true");
		await marksReady(page, b);
		const dTop = async () => (await d.boundingBox())?.y ?? Number.NaN;
		await fileAction(b, "Mark remaining reviewed");
		await expect(progress(page)).toHaveAttribute(
			"aria-valuetext",
			/\b4 \/ 6 lines/,
		);
		await expect(top.getByTestId("chapter-card-count")).toContainText("4 / 6");
		await expect(cardToggle(d)).toHaveAttribute("aria-expanded", "false");
		const after = await dTop();
		await expect(cardToggle(b)).toHaveAttribute("aria-expanded", "false");
		expect(Math.abs((await dTop()) - after)).toBeLessThanOrEqual(2);
		// d.ts's own tick, unopened: its part alone; nothing opens.
		await fileAction(d, "Mark remaining reviewed");
		await expect(progress(page)).toHaveAttribute(
			"aria-valuetext",
			/\b6 \/ 6 lines/,
		);
		await expect(opened).toHaveCount(0);
		await marksStored(page);
		// Nothing in Core was marked.
		await expect(chapterItem(page, 1)).toHaveAccessibleName(
			"1 Core, 0% reviewed",
		);

		// The foot is there, and its Next goes on.
		const foot = page.getByTestId("chapter-foot");
		await foot.scrollIntoViewIfNeeded();
		await expect(foot).toBeInViewport();
		await clicksReady(page, foot);
		await page.getByTestId("chapter-foot-next").click();
		await expect(page).toHaveURL(new RegExp(`chapter=${core}`));
	});

	test("a split that lands while a file is open on All keeps the line being read where it is", async ({
		page,
		pr,
		agentCrb,
	}) => {
		await installClock(page);
		await pr(withLong);
		const s = await agentCrb({ spawn: false });
		await page.goto(reviewPage(s.url, "files"));
		await expect(progress(page)).toBeVisible();
		const agent = await joinAgent(page, s.url);
		await expect(strip(page)).toHaveCount(0);
		const long = fileSection(page, "src/long.ts");
		await cardToggle(long).click();
		await expect(cardToggle(long)).toHaveAttribute("aria-expanded", "true");
		const line = long.getByText("long 40", { exact: true }).first();
		await expect(line).toBeVisible();
		await line.evaluate((el) =>
			window.scrollBy(0, el.getBoundingClientRect().top - innerHeight / 2),
		);
		// As a browser without scroll anchoring of its own (Safari): the page's.
		await page.evaluate(() => {
			document.documentElement.style.overflowAnchor = "none";
		});
		const topOf = async () => (await line.boundingBox())?.y ?? Number.NaN;
		const before = await topOf();
		expect(before).toBeGreaterThan(100);
		await splitWith(agent, [{ title: "Long", files: [whole("src/long.ts")] }]);
		// The agent-status poll hears of it; the strip's row appears above.
		await expect(async () => {
			await page.clock.fastForward(AGENT_POLL_MS);
			await expect(chapterItem(page, 1)).toBeAttached({ timeout: 2_000 });
		}).toPass();
		await expect(cardToggle(long)).toHaveAttribute("aria-expanded", "true");
		const after = await topOf();
		console.log(`line top before ${before}, after ${after}`);
		expect(Math.abs(after - before)).toBeLessThanOrEqual(2);
	});

	test("a split that lands or is replaced while a comment is being typed in a file on All keeps the file's rows: the focused box and the composer stay, and the typing goes on", async ({
		page,
		pr,
		agentCrb,
	}) => {
		test.skip(test.info().project.name === "phone", "a keyboard's focus");
		await installClock(page);
		await pr(fixture);
		const s = await agentCrb({ spawn: false });
		await page.goto(reviewPage(s.url, "files"));
		await expect(progress(page)).toBeVisible();
		const agent = await joinAgent(page, s.url);
		await expect(strip(page)).toHaveCount(0);
		const a = fileSection(page, "src/a.ts");
		await cardToggle(a).click();
		await expect(cardToggle(a)).toHaveAttribute("aria-expanded", "true");
		// The focus on line 3's cluster box, tagged.
		const box = a
			.getByRole("checkbox", { name: "Mark cluster reviewed" })
			.first();
		await box.focus();
		await box.evaluate((el: HTMLElement) => {
			el.dataset.probe = "1";
		});
		// A new comment on line 15, half typed, tagged.
		await selectText(page, "src/a.ts", 15, 0, 5);
		await page
			.getByTestId("selection-bar")
			.getByRole("button", { name: "Comment" })
			.click();
		const text = a
			.getByTestId("new-thread")
			.getByRole("textbox", { name: "Comment" });
		await expect(text).toBeFocused();
		await page.keyboard.type("Why does");
		await text.evaluate((el: HTMLElement) => {
			el.dataset.probe = "2";
		});
		const runChips = a.getByTestId("chapter-run-chip");
		const kept = (typed: string) =>
			page
				.evaluate(() => {
					const active = document.activeElement as HTMLTextAreaElement | null;
					return {
						box:
							document.querySelector('[data-probe="1"]')?.isConnected ?? false,
						composer:
							document.querySelector('[data-probe="2"]')?.isConnected ?? false,
						focus: active?.dataset.probe ?? active?.tagName ?? "none",
						value: active?.value,
					};
				})
				.then((got) =>
					expect(got).toEqual({
						box: true,
						composer: true,
						focus: "2",
						value: typed,
					}),
				);
		const landed = async (title: RegExp) => {
			await expect(async () => {
				await page.clock.fastForward(AGENT_POLL_MS);
				await expect(chapterItem(page, 1)).toHaveAccessibleName(title, {
					timeout: 2_000,
				});
			}).toPass();
			await expect(runChips).toHaveCount(2);
		};

		// The split lands: a.ts's line 3 in Core, line 15 in Rest.
		await splitWith(agent, TWO);
		await landed(/^1 Core,/);
		await expect(runChips.first()).toHaveAccessibleName("Chapter 1, Core");
		await kept("Why does");
		await page.keyboard.type(" alpha");
		await kept("Why does alpha");

		// Replaced by one that cuts a.ts the other way round.
		await splitWith(
			agent,
			[
				{ title: "Late", files: [A15, whole("src/b.ts")] },
				{
					title: "Early",
					files: [
						{ path: "src/a.ts", rest: true },
						whole("src/c.ts"),
						whole("src/d.ts"),
					],
				},
			],
			{ replace: true },
		);
		await landed(/^1 Late,/);
		await expect(runChips.first()).toHaveAccessibleName("Chapter 2, Early");
		await kept("Why does alpha");
		await page.keyboard.type(" change?");
		await kept("Why does alpha change?");
	});

	test("Back and Forward move between the pages visited, each with its cards and counts; a split replaced under a chapter's page opens All with the hint", async ({
		page,
		pr,
		agentCrb,
	}) => {
		const { ids, agent } = await withSplit({ page, pr, agentCrb }, TWO);
		const core = id(ids, "Core");
		const rest = id(ids, "Rest");
		await lines13(page);
		await chapterItem(page, 1).click();
		await expect(page).toHaveURL(new RegExp(`chapter=${core}`));
		await expect(progress(page)).toHaveAttribute(
			"aria-valuetext",
			/\b0 \/ 6 lines/,
		);
		await chapterItem(page, 2).click();
		await expect(page).toHaveURL(new RegExp(`chapter=${rest}`));
		await expect(progress(page)).toHaveAttribute(
			"aria-valuetext",
			/\b0 \/ 7 lines/,
		);

		await page.goBack();
		await expect(page).toHaveURL(new RegExp(`chapter=${core}`));
		await expect(chip(page)).toHaveAccessibleName(/^1 Core, /);
		await expect(progress(page)).toHaveAttribute(
			"aria-valuetext",
			/\b0 \/ 6 lines/,
		);
		await expect
			.poll(() => pageCards(page))
			.toEqual([`${core}:src/b.ts`, `${core}:src/a.ts`]);
		// Two pages visited, two Backs: where it started.
		await page.goBack();
		await expect(page).not.toHaveURL(/chapter=/);
		await lines13(page);
		await expect(chip(page)).toHaveAccessibleName(/^All, /);
		await expect(fileSection(page, "src/d.ts")).toBeVisible();
		await page.goForward();
		await expect(page).toHaveURL(new RegExp(`chapter=${core}`));
		await expect(chip(page)).toHaveAccessibleName(/^1 Core, /);
		await expect(progress(page)).toHaveAttribute(
			"aria-valuetext",
			/\b0 \/ 6 lines/,
		);

		// The split replaced while Core's page shows: All, with the hint.
		await splitWith(
			agent,
			[
				{
					title: "Other",
					files: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"].map(whole),
				},
			],
			{ replace: true },
		);
		await expect(async () => {
			await page.clock.fastForward(AGENT_POLL_MS);
			await expect(page.getByTestId("chapter-gone-hint")).toBeVisible({
				timeout: 2_000,
			});
		}).toPass();
		await expect(page).not.toHaveURL(/chapter=/);
		await lines13(page);
		await expect(chapterItem(page, 1)).toHaveAccessibleName(
			"1 Other, 0% reviewed",
		);
	});
	test("on a phone the strip scrolls inside itself and the page never sideways: All, a long-titled chapter with a subchapter, Unplaced, the list and the Files sheet", async ({
		page,
		pr,
		agentCrb,
	}) => {
		test.skip(test.info().project.name !== "phone", "the phone's layout");
		await page.setViewportSize({ width: 360, height: 740 });
		const { ids, open } = await withSplit({ page, pr, agentCrb }, PHONE);
		const first = id(ids, LONG60);
		await expect(chapterItem(page, 2)).toBeVisible();
		const scrolls = () =>
			strip(page).evaluate((el) => el.scrollWidth > el.clientWidth);
		await expectNoPageOverflow(page);
		await open(`chapter=${first}`);
		await expect(chapterCard(page, 2)).toBeVisible();
		expect(await scrolls()).toBe(true);
		await expectNoPageOverflow(page);
		// The strip scrolls; the page doesn't.
		await strip(page).evaluate((el) => {
			el.scrollLeft = el.scrollWidth;
		});
		await expect
			.poll(() => strip(page).evaluate((el) => el.scrollLeft))
			.toBeGreaterThan(0);
		expect(await page.evaluate(() => window.scrollX)).toBe(0);
		await chip(page).click();
		await expect(page.getByTestId("chapter-list")).toBeVisible();
		await expectNoPageOverflow(page);
		await page.keyboard.press("Escape");
		await expect(page.getByTestId("chapter-list")).toHaveCount(0);
		await withOutline(page, async () => {
			await expectNoPageOverflow(page);
		});
		await open("chapter=unplaced");
		await expect(chapterCard(page, 1)).toHaveAccessibleName(/Unplaced/);
		await expectNoPageOverflow(page);
	});

	test("on a phone the chip never cuts its text: a chapter is its number, All its word, Unplaced its icon; it opens the list as a bottom sheet, which a pick, Escape and the backdrop close, giving focus back", async ({
		page,
		pr,
		agentCrb,
	}) => {
		test.skip(test.info().project.name !== "phone", "the phone's chip");
		await page.setViewportSize({ width: 360, height: 740 });
		const { ids, open } = await withSplit({ page, pr, agentCrb }, PHONE);
		const rest = id(ids, "Rest");
		const cut = () =>
			chip(page).evaluate((el) =>
				[...el.querySelectorAll("span")].some(
					(s) => s.scrollWidth > s.clientWidth + 1,
				),
			);
		await expect(chip(page)).toHaveAccessibleName(/^All, .* · all chapters$/);
		await expect(chip(page)).toHaveText("All");
		expect(await cut()).toBe(false);

		await chip(page).click();
		const list = page.getByTestId("chapter-list");
		await expect(list).toHaveAttribute("data-layout", "sheet");
		await expectNoPageOverflow(page);
		await page.keyboard.press("Escape");
		await expect(list).toHaveCount(0);
		await expect(chip(page)).toBeFocused();
		await chip(page).click();
		await expect(list).toBeVisible();
		// The backdrop: above the sheet.
		await page.mouse.click(180, 10);
		await expect(list).toHaveCount(0);
		await expect(chip(page)).toBeFocused();
		await chip(page).click();
		await list.getByRole("button", { name: /^2 Rest/ }).click();
		await expect(page).toHaveURL(new RegExp(`chapter=${rest}`));
		await expect(list).toHaveCount(0);
		await expect(chip(page)).toHaveText("2");
		await expect(chip(page)).toHaveAccessibleName(
			/^2 Rest, .* · all chapters$/,
		);
		expect(await cut()).toBe(false);

		await open("chapter=unplaced");
		await expect(chip(page)).toHaveAccessibleName(
			/^Unplaced, .* · all chapters$/,
		);
		await expect(chip(page)).toHaveText("");
		expect(await cut()).toBe(false);
	});

	test("on a phone a run's chip with a long title stays on screen, at least 40 px, when the code scrolls sideways", async ({
		page,
		pr,
		agentCrb,
	}) => {
		test.skip(test.info().project.name !== "phone", "the phone's width");
		await page.setViewportSize({ width: 360, height: 740 });
		const W = lines(20, "wide");
		const wide = W.map((l, i) => (i === 2 ? `${l} ${"x".repeat(300)}` : l));
		const { open } = await withSplit(
			{ page, pr, agentCrb },
			[
				{
					title: LONG60,
					files: [{ path: "src/w.ts", old: [[3, 3]], new: [[3, 3]] }],
				},
				{ title: "Rest", files: [{ path: "src/w.ts", rest: true }] },
			],
			{
				repo: {
					base: { "src/w.ts": text(W) },
					files: [
						{
							message: "a long line and a short one",
							files: { "src/w.ts": edit(wide, [15]) },
						},
					],
				},
			},
		);
		await open();
		const w = fileSection(page, "src/w.ts");
		await cardToggle(w).click();
		await expect(cardToggle(w)).toHaveAttribute("aria-expanded", "true");
		const first = w.getByTestId("chapter-run-chip").first();
		await expect(first).toHaveAccessibleName(`Chapter 1, ${LONG60}`);
		const inside = async (what: string) => {
			const box = await first.boundingBox();
			console.log(`run chip ${what}: ${JSON.stringify(box)}`);
			expect(box).not.toBeNull();
			if (!box) return;
			expect(box.x).toBeGreaterThanOrEqual(0);
			expect(box.x + box.width).toBeLessThanOrEqual(360);
			expect(box.width).toBeGreaterThanOrEqual(40);
			expect(box.height).toBeGreaterThanOrEqual(40);
		};
		await inside("at rest");
		await expectNoPageOverflow(page);
		// The code scrolled sideways: the chip stays on screen.
		const scrolled = await first.evaluate((el) => {
			for (let p = el.parentElement; p; p = p.parentElement) {
				const x = getComputedStyle(p).overflowX;
				if ((x === "auto" || x === "scroll") && p.scrollWidth > p.clientWidth) {
					p.scrollLeft = 200;
					return p.scrollLeft;
				}
			}
			return 0;
		});
		expect(scrolled).toBeGreaterThan(100);
		await inside("scrolled");
		await expect(first).toBeInViewport();
		await expectNoPageOverflow(page);
	});

	test("on a phone the Files sheet holds the chapter's outline, a pick opens that card and closes the sheet; every tap target is at least 40 px", async ({
		page,
		pr,
		agentCrb,
	}) => {
		test.skip(test.info().project.name !== "phone", "the phone's sheets");
		await page.setViewportSize({ width: 360, height: 740 });
		const { ids, open } = await withSplit({ page, pr, agentCrb }, PHONE);
		const first = id(ids, LONG60);
		const sub = id(ids, "Sub");
		await open(`chapter=${first}`);
		await expect(chapterCard(page, 2)).toBeVisible();
		const small: string[] = [];
		const measure = async (what: string, el: Locator) => {
			const n = await el.count();
			expect(n, what).toBeGreaterThan(0);
			for (let i = 0; i < n; i++) {
				const box = await el.nth(i).boundingBox();
				if (!box || box.width < 40 || box.height < 40) {
					small.push(`${what} #${i}: ${box?.width}×${box?.height}`);
				}
			}
		};
		await measure(
			"strip item",
			strip(page).getByTestId(/^chapter-strip-(item|all|unplaced)$/),
		);
		await measure(
			"strip's list button",
			strip(page).getByRole("button", { name: "All chapters" }),
		);
		await measure("chip", chip(page));
		await measure(
			"card's fold",
			page
				.getByTestId("chapter-card")
				.locator(":scope > header button[aria-expanded]"),
		);
		await chip(page).click();
		await measure(
			"list row",
			// Its Close is for the keyboard, 40 px tall once focused.
			page
				.getByTestId("chapter-list")
				.getByRole("button")
				.filter({ hasNotText: /^Close$/ }),
		);
		await page.keyboard.press("Escape");
		await expect(page.getByTestId("chapter-list")).toHaveCount(0);

		// The Files sheet: the outline; a pick opens that card and closes it.
		await tapFilesButton(page);
		const sheet = page.getByRole("dialog", { name: "Files" });
		await expect(sheet.getByTestId("chapter-outline")).toBeVisible();
		await expect(sheet.getByTestId("file-tree")).toHaveCount(0);
		await measure(
			"outline row",
			outline(page).getByTestId(/^chapter-outline-(file|section|fold)$/),
		);
		await outlineRow(page, "src/a.ts").click();
		await expect(sheet).toBeHidden();
		const a = card(page, sub, "src/a.ts");
		await expect(cardToggle(a)).toHaveAttribute("aria-expanded", "true");
		await expect(a.locator(":scope > header")).toBeInViewport();

		const foot = page.getByTestId("chapter-foot");
		await foot.scrollIntoViewIfNeeded();
		await measure("foot button", foot.getByRole("button"));
		// All: a cut file's run chips.
		await open();
		const allA = fileSection(page, "src/a.ts");
		await cardToggle(allA).click();
		await expect(cardToggle(allA)).toHaveAttribute("aria-expanded", "true");
		await expect(allA.getByTestId("chapter-run-chip").first()).toBeVisible();
		await measure("run chip", allA.getByTestId("chapter-run-chip"));
		console.log(`tap targets under 40 px: ${JSON.stringify(small)}`);
		expect(small).toEqual([]);
	});
});
