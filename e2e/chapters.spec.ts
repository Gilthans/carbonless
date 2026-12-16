import type { Page } from "@playwright/test";
import { expect, test } from "./agent-ui";
import {
	card,
	cardToggle,
	chapterCard,
	chapterItem,
	chaptersOn,
	chaptersOnAtLoad,
	chip,
	elsewhereRow,
	joinAgent,
	type SplitChapter,
	splitWith,
	strip,
} from "./chapters-ui";
import {
	clicksReady,
	fileAction,
	fileSection,
	marksReady,
	marksStored,
	progress,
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

type Fixtures = Parameters<Parameters<typeof test>[2]>[0];

/**
 * A PR on its own crb, an agent joined, a split stored: the Files page
 * opened afresh (`search` added), with the switch on unless `off`.
 */
async function withSplit(
	{ page, pr, agentCrb }: Pick<Fixtures, "page" | "pr" | "agentCrb">,
	chapters: SplitChapter[],
	opts: { off?: boolean; search?: string } = {},
) {
	await installClock(page);
	const p = await pr(fixture);
	const s = await agentCrb({ spawn: false });
	await page.goto(reviewPage(s.url, "files"));
	await expect(progress(page)).toBeVisible();
	const agent = await joinAgent(page, s.url);
	const ids = await splitWith(agent, chapters);
	if (!opts.off) await chaptersOnAtLoad(page);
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

	test("with the switch off, a stored split shows nothing and is never read; Settings turns it on", async ({
		page,
		pr,
		agentCrb,
	}) => {
		let reads = 0;
		await page.route(isChaptersRead, (route) => {
			reads += 1;
			return route.continue();
		});
		const { open } = await withSplit({ page, pr, agentCrb }, TWO, {
			off: true,
		});
		await lines13(page);
		await expect(fileSection(page, "src/a.ts")).toBeVisible();
		await expect(strip(page)).toHaveCount(0);
		await expect(chip(page)).toHaveCount(0);
		await expect(page.getByTestId("file-chapter-chips")).toHaveCount(0);
		await open();
		await lines13(page);
		expect(reads).toBe(0);
		// The switch, in Settings after Advanced.
		await chaptersOn(page);
		await expect(chapterItem(page, 1)).toBeVisible();
		expect(reads).toBeGreaterThan(0);
		await expect(chip(page)).toBeVisible();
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
		// The page has opened its first unread card (b.ts) first.
		await expect(cardToggle(card(page, core, "src/b.ts"))).toHaveAttribute(
			"aria-expanded",
			"true",
		);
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
		const long = "A chapter title of about sixty characters, to fill the chip";
		const { ids } = await withSplit(
			{ page, pr, agentCrb },
			[{ ...(TWO[0] as SplitChapter), title: long }, TWO[1] as SplitChapter],
			{ off: true },
		);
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
		for (const w of widths) without.push(await sized(w));
		await chaptersOn(page);
		await chapterItem(page, 1).click();
		await expect(page).toHaveURL(new RegExp(`chapter=${id(ids, long)}`));
		await expect(chip(page)).toBeVisible();
		const withChip: number[] = [];
		for (const w of widths) withChip.push(await sized(w));
		console.log(
			`bar heights (${test.info().project.name}) at ${widths.join(", ")} px: without ${without.join(", ")}, with ${withChip.join(", ")}`,
		);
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
});
