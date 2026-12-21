import type { Page } from "@playwright/test";
import { expect, test } from "./agent-ui";
import {
	card,
	cardToggle,
	chaptersOnAtLoad,
	joinAgent,
	type SplitChapter,
	splitWith,
} from "./chapters-ui";
import {
	expectNoPageOverflow,
	fileAction,
	marksReady,
	marksStored,
	progress,
} from "./files-ui";
import { expectLoadingThen, installClock, reviewPage } from "./fixtures";

/**
 * Review chapters, step 2 (CAR-537): Overview's "How to read it", the
 * split of the review's head, read only. Every split is made through the
 * agent's MCP tools, on invented files.
 */
const lines = (n: number, name: string) =>
	Array.from({ length: n }, (_, i) => `${name} ${i + 1}`);
const text = (ls: string[]) => `${ls.join("\n")}\n`;
const edit = (ls: string[], at: number[]) =>
	text(ls.map((l, i) => (at.includes(i + 1) ? `${l} v1` : l)));

const A = lines(20, "alpha");
const B = lines(20, "beta");
const D = lines(20, "delta");
// a.ts: lines 3 and 15 change; b.ts: 5 and 15; c.ts: new, 3 lines; d.ts: line 2.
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

/** One: b.ts; Two: Web (a.ts) and Data (c.ts); d.ts in no chapter. */
const SPLIT: SplitChapter[] = [
	{ title: "One", files: [whole("src/b.ts")] },
	{
		title: "Two",
		chapters: [
			{ title: "Web", files: [whole("src/a.ts")] },
			{ title: "Data", files: [whole("src/c.ts")] },
		],
	},
];
const FLOW = [
	{ step: "a request comes in", chapter: "1" },
	{ step: "the web answers", chapter: "2.1" },
];

type Fixtures = Parameters<Parameters<typeof test>[2]>[0];

/** A PR on its own crb, an agent joined and (unless `none`) a split stored; Overview opened with the switch on (unless `off`). */
async function withSplit(
	{ page, pr, agentCrb }: Pick<Fixtures, "page" | "pr" | "agentCrb">,
	chapters: SplitChapter[] | null,
	opts: { off?: boolean; flow?: typeof FLOW; hold?: boolean } = {},
) {
	await installClock(page);
	await pr(fixture);
	const s = await agentCrb({ spawn: false });
	await page.goto(reviewPage(s.url, "files"));
	await expect(progress(page)).toBeVisible();
	let ids = new Map<string, string>();
	if (chapters) {
		const agent = await joinAgent(page, s.url);
		ids = await splitWith(agent, chapters, {
			overview: "Read **One** first.",
			flow: opts.flow ?? FLOW,
		});
	}
	if (!opts.off) await chaptersOnAtLoad(page);
	const overview = () => page.goto(s.url);
	return { s, ids, overview };
}

const id = (ids: Map<string, string>, title: string) => {
	const v = ids.get(title);
	if (!v) throw new Error(`No chapter "${title}" in ${[...ids.keys()]}`);
	return v;
};

const howTo = (page: Page) =>
	page.getByRole("region", { name: "How to read it" });
const rows = (page: Page) => howTo(page).getByTestId("how-to-read-row");
const next = (page: Page) => howTo(page).getByTestId("how-to-read-next");
/** The review's progress has arrived on Overview (Review files' count). */
const reviewIn = (page: Page) =>
	expect(
		page.getByRole("link", { name: /Review files .*lines/ }),
	).toBeVisible();
/** A chapter's subchapters shown: on a phone, through its row's fold control. */
async function unfold(page: Page, name: string) {
	if (test.info().project.name !== "phone") return;
	await howTo(page)
		.getByRole("button", { name: `Show ${name}'s subchapters` })
		.click();
}
const isChaptersRead = (url: URL) => /\/chapters$/.test(url.pathname);

test.describe("on crb's own serve", () => {
	// The agent joins crb's own server.
	test.use({ crbServer: "own" });

	test("with a split: after What it does, the overview, the flow, the rows and Start; a step and a row open their chapter; Continue with 2 once chapter 1 is read", async ({
		page,
		pr,
		agentCrb,
	}) => {
		const { s, ids, overview } = await withSplit({ page, pr, agentCrb }, SPLIT);
		await overview();
		await expect(
			page.locator(
				'section[aria-label="What it does"] + section[aria-label="How to read it"]',
			),
		).toBeVisible();
		await expect(howTo(page).getByTestId("how-to-read-by")).toContainText(
			"your agent · PS1 · ",
		);
		await expect(
			howTo(page).getByTestId("how-to-read-overview").locator("strong"),
		).toHaveText("One");
		await expect(howTo(page).getByTestId("how-to-read-step")).toHaveText([
			"a request comes in1",
			"the web answers2.1",
		]);
		// On a phone the subchapters fold away behind their chapter's row.
		await unfold(page, "2 Two");
		await expect(rows(page)).toHaveCount(5);
		await expect(rows(page).last()).toContainText("Unplaced");
		await expect(next(page)).toHaveText("Start with chapter 1");

		// A flow step opens its chapter's page.
		const web = id(ids, "Web");
		await howTo(page)
			.getByRole("link", { name: /the web answers/ })
			.click();
		await expect(page).toHaveURL(new RegExp(`chapter=${web}`));
		await expect(
			page.locator(`[data-testid="chapter-card"][data-section="${web}"]`),
		).toBeVisible();

		// A subchapter's row opens its chapter's page at its section.
		await overview();
		await unfold(page, "2 Two");
		const data = id(ids, "Data");
		await rows(page).nth(3).click();
		await expect(page).toHaveURL(new RegExp(`chapter=${data}`));
		await expect(
			page.locator(`[data-testid="chapter-card"][data-section="${data}"]`),
		).toBeInViewport();

		// Chapter 1 read: Continue with 2, which opens it.
		const one = id(ids, "One");
		await page.goto(reviewPage(s.url, "files", `chapter=${one}`));
		const b = card(page, one, "src/b.ts");
		await expect(cardToggle(b)).toHaveAttribute("aria-expanded", "true");
		await marksReady(page, b);
		await fileAction(b, "Mark remaining reviewed");
		await marksStored(page);
		await overview();
		await expect(next(page)).toHaveText("Continue with 2");
		await next(page).click();
		await expect(page).toHaveURL(new RegExp(`chapter=${id(ids, "Two")}`));
	});

	test("while the split is on its way the section holds skeletons, never a 0 or a button", async ({
		page,
		pr,
		agentCrb,
	}) => {
		const { overview } = await withSplit({ page, pr, agentCrb }, SPLIT);
		let release = () => {};
		const held = new Promise<void>((r) => {
			release = r;
		});
		await page.route(isChaptersRead, async (route) => {
			await held;
			await route.continue();
		});
		await overview();
		await expectLoadingThen({
			loading: howTo(page).getByTestId("how-to-read-loading"),
			empty: [howTo(page).getByText(/\b0\b|no chapters/i), next(page)],
			release,
			result: rows(page),
		});
		await expect(next(page)).toHaveText("Start with chapter 1");
	});

	test("with the switch off there is no section and no chapters request", async ({
		page,
		pr,
		agentCrb,
	}) => {
		let reads = 0;
		await page.route(isChaptersRead, (route) => {
			reads++;
			return route.continue();
		});
		const { overview } = await withSplit({ page, pr, agentCrb }, SPLIT, {
			off: true,
		});
		await overview();
		await reviewIn(page);
		await expect(
			page.getByRole("region", { name: "What it does" }),
		).toBeVisible();
		await expect(howTo(page)).toHaveCount(0);
		expect(reads).toBe(0);
	});

	test("the switch on with no split shows the section with Split into chapters alone, and reads no chapters", async ({
		page,
		pr,
		agentCrb,
	}) => {
		const { overview } = await withSplit({ page, pr, agentCrb }, null);
		let reads = 0;
		await page.route(isChaptersRead, (route) => {
			reads++;
			return route.continue();
		});
		await overview();
		// The review's answer (Review files' count) is what says "no split":
		// the section has decided once it is in, with no chapters read.
		await reviewIn(page);
		await expect(
			page.getByRole("region", { name: "What it does" }),
		).toBeVisible();
		await expect(
			howTo(page).getByRole("button", { name: "Split into chapters" }),
		).toBeVisible();
		await expect(rows(page)).toHaveCount(0);
		expect(reads).toBe(0);
	});

	test("phone: a long title and step don't scroll the page sideways, the subchapters fold, the tap targets are 40px", async ({
		page,
		pr,
		agentCrb,
	}) => {
		test.skip(test.info().project.name !== "phone", "the phone's layout");
		const long = "A chapter title of sixty characters, to fill a phone's strip";
		// 120 characters: the longest step set_chapters takes.
		const step =
			`${"a step that goes on and on ".repeat(4)}until it fills the limit of a flow step, exactly`.slice(
				0,
				120,
			);
		await withSplit(
			{ page, pr, agentCrb },
			[{ ...SPLIT[1], title: long } as SplitChapter, SPLIT[0] as SplitChapter],
			{ flow: [{ step, chapter: "1.1" }] },
		).then((r) => r.overview());
		await expect(rows(page)).toHaveCount(3);
		await expectNoPageOverflow(page);
		const fold = howTo(page).getByRole("button", {
			name: `Show 1 ${long}'s subchapters`,
		});
		await fold.click();
		await expect(rows(page)).toHaveCount(5);
		await expectNoPageOverflow(page);
		// The control, renamed "Hide …" once open.
		await expect(fold).toHaveCount(0);
		const targets = [
			howTo(page).locator("button[aria-expanded=true]"),
			...(await rows(page).all()),
			...(await howTo(page).getByTestId("how-to-read-step").all()),
			next(page),
		];
		for (const t of targets) {
			const box = await t.boundingBox();
			expect(box?.height ?? 0).toBeGreaterThanOrEqual(40);
		}
	});
});
