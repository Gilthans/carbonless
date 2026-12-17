import type { Page } from "@playwright/test";
import { expect, test } from "./agent-ui";
import {
	card,
	chaptersOnAtLoad,
	joinAgent,
	type SplitChapter,
	splitWith,
} from "./chapters-ui";
import { expectNoPageOverflow, fileSection, progress } from "./files-ui";
import { installClock, reviewPage } from "./fixtures";

/**
 * Review chapters (CAR-537, spec "Addresses and links", Find): on a
 * chapter's page Find counts the hits the page shows, and "+N elsewhere"
 * the rest of the PR's; here plus elsewhere is All's count. Its press
 * opens All with the search kept. Invented files; the split made through
 * the agent's MCP tools.
 */

// Its own crb serve: the joined agent, its token and the split.
test.use({ crbServer: "own" });

const lines = (n: number, name: string) =>
	Array.from({ length: n }, (_, i) => `${name} ${i + 1}`);
const text = (ls: string[]) => `${ls.join("\n")}\n`;
const edit = (ls: string[], at: Record<number, string>) =>
	text(ls.map((l, i) => at[i + 1] ?? l));

/** Text a term can hold: as a term it must stay text. */
const TAG = "<img src=x onerror=window.__findPwned=1>";
const A = lines(40, "alpha");
const B = lines(20, "beta");
// "needle": a.ts's lines 3 (Core's) and 30 (Rest's), b.ts's 5 (Core's),
// c.ts's 2 (Rest's). "lonely" and the tag: Rest's alone.
const fixture = {
	base: { "src/a.ts": text(A), "src/b.ts": text(B) },
	files: [
		{
			message: "needles",
			files: {
				"src/a.ts": edit(A, {
					3: "alpha 3 needle",
					30: "alpha 30 needle lonely",
				}),
				"src/b.ts": edit(B, { 5: "beta 5 needle" }),
				"src/c.ts": text(["gamma 1", "gamma 2 needle", `gamma ${TAG} lonely`]),
			},
		},
	],
};

/** Core: a.ts's line 3 and b.ts. Rest: c.ts and a.ts's rest (line 30). */
const SPLIT: SplitChapter[] = [
	{
		title: "Core",
		files: [
			{ path: "src/a.ts", old: [[3, 3]], new: [[3, 3]] },
			{ path: "src/b.ts", whole: true },
		],
	},
	{
		title: "Rest",
		files: [
			{ path: "src/c.ts", whole: true },
			{ path: "src/a.ts", rest: true },
		],
	},
];

type Fixtures = Parameters<Parameters<typeof test>[2]>[0];

/** A PR on its own crb with the split stored, the switch on. */
async function withSplit({
	page,
	pr,
	agentCrb,
}: Pick<Fixtures, "page" | "pr" | "agentCrb">) {
	await installClock(page);
	await pr(fixture);
	const s = await agentCrb({ spawn: false });
	await page.goto(reviewPage(s.url, "files"));
	await expect(progress(page)).toBeVisible();
	const agent = await joinAgent(page, s.url);
	const ids = await splitWith(agent, SPLIT);
	await chaptersOnAtLoad(page);
	const id = (title: string) => {
		const v = ids.get(title);
		if (!v) throw new Error(`No chapter "${title}"`);
		return v;
	};
	const open = async (search: string) => {
		await page.goto(reviewPage(s.url, "files", search));
		await expect(progress(page)).toBeVisible();
	};
	return { id, open };
}

const params = (page: Page) =>
	Object.fromEntries(new URL(page.url()).searchParams);

const bar = (page: Page) => page.getByRole("search", { name: "Find in PR" });
const box = (page: Page) => page.getByTestId("find-box");
const count = (page: Page) => page.getByTestId("find-count");
const spinner = (page: Page) =>
	page.getByRole("status", { name: "Searching files…" });
const elsewhere = (page: Page) => page.getByTestId("find-elsewhere");
const currentRow = (page: Page) => page.locator("tr[data-find-current]");
/** The count as shown: one of its two forms is hidden by width. */
const VISIBLE = { useInnerText: true } as const;
const counted = (at: number, of: number) =>
	new RegExp(`^(${at} of ${of}|${at}/${of})$`);

/** Opens the bar the way each device does: Cmd/Ctrl+F, or the header's button. */
async function openBar(page: Page, isMobile: boolean) {
	if (isMobile)
		await page.getByRole("button", { name: "Find in PR", exact: true }).click();
	else await page.keyboard.press("ControlOrMeta+f");
	await expect(bar(page)).toBeVisible();
	await expect(box(page)).toBeFocused();
}

/** Types `term` and waits for every file's hunks: the counts are final. */
async function search(page: Page, term: string) {
	await box(page).fill(term);
	await expect(spinner(page)).toHaveCount(0);
}

/** Here's count and the button's number, as shown. */
async function expectCounts(
	page: Page,
	at: number,
	here: number,
	more: number,
) {
	await expect(count(page)).toHaveText(counted(at, here), VISIBLE);
	await expect(elsewhere(page)).toHaveAccessibleName(
		`${more} more in the rest of the PR · search All`,
	);
}

test("on a chapter's page Find counts the page's hits and the rest's; steps stay on the page; the press opens All on the same hit, and Back returns", async ({
	page,
	pr,
	agentCrb,
	isMobile,
}) => {
	const { id, open } = await withSplit({ page, pr, agentCrb });
	const core = id("Core");
	await open(`chapter=${core}`);
	await openBar(page, isMobile);
	await search(page, "needle");
	// Core: a.ts's line 3 and b.ts's 5. Elsewhere: a.ts's 30, c.ts's 2.
	await expectCounts(page, 1, 2, 2);
	if (!isMobile)
		await expect(elsewhere(page)).toHaveText("+2 elsewhere", VISIBLE);
	// Steps go through the page's hits, wrapping, and never leave it.
	await box(page).press("Enter");
	await expect(count(page)).toHaveText(counted(1, 2), VISIBLE);
	await expect(
		card(page, core, "src/a.ts").locator("tr[data-find-current]"),
	).toBeVisible();
	await box(page).press("Enter");
	await expect(count(page)).toHaveText(counted(2, 2), VISIBLE);
	await box(page).press("Enter");
	await expect(count(page)).toHaveText(counted(1, 2), VISIBLE);
	await box(page).press("Enter");
	await expect(count(page)).toHaveText(counted(2, 2), VISIBLE);
	await expect(
		card(page, core, "src/b.ts").locator("tr[data-find-current]"),
	).toBeVisible();
	expect(params(page).chapter).toBe(core);
	// The press: All, on b.ts's hit, renumbered among All's four.
	await elsewhere(page).click();
	await expect.poll(() => params(page).chapter).toBeUndefined();
	await expect(count(page)).toHaveText(counted(3, 4), VISIBLE);
	await expect(elsewhere(page)).toHaveCount(0);
	await expect(box(page)).toHaveValue("needle");
	await expect(
		fileSection(page, "src/b.ts").locator("tr[data-find-current]"),
	).toBeVisible();
	await expect(currentRow(page)).toContainText("beta 5 needle");
	// Back: Core's page, the search as it was.
	await page.goBack();
	await expect.poll(() => params(page).chapter).toBe(core);
	await expect(box(page)).toHaveValue("needle");
	await expect(count(page)).toHaveText(/^\d of 2$|^\d\/2$/, VISIBLE);
	await expect(elsewhere(page)).toHaveAccessibleName(
		"2 more in the rest of the PR · search All",
	);
});

test("a cut file: a hit in a line the other chapter holds is elsewhere on this page and here on the other", async ({
	page,
	pr,
	agentCrb,
	isMobile,
}) => {
	test.skip(isMobile, "the counts are the same on a phone");
	const { id, open } = await withSplit({ page, pr, agentCrb });
	await open(`chapter=${id("Core")}`);
	await openBar(page, isMobile);
	// a.ts's line 30 is Rest's (its new side holds the term): nothing here.
	await search(page, "30 needle");
	await expect(count(page)).toHaveText(counted(0, 0), VISIBLE);
	await expect(elsewhere(page)).toHaveAccessibleName(
		"1 more in the rest of the PR · search All",
	);
	await open(`chapter=${id("Rest")}`);
	await openBar(page, isMobile);
	await search(page, "30 needle");
	await expect(count(page)).toHaveText(counted(1, 1), VISIBLE);
	await expect(elsewhere(page)).toHaveCount(0);
	// Every needle: Rest's two here, Core's two elsewhere.
	await search(page, "needle");
	await expectCounts(page, 1, 2, 2);
});

test("a term with no hit on the page: +N elsewhere, and Enter opens All's first hit; the term is text wherever it shows", async ({
	page,
	pr,
	agentCrb,
	isMobile,
}) => {
	test.skip(isMobile, "the phone's test is its own");
	const { id, open } = await withSplit({ page, pr, agentCrb });
	await open(`chapter=${id("Core")}`);
	await openBar(page, false);
	const images = await page.locator("img").count();
	await search(page, TAG);
	await expect(count(page)).toHaveText(counted(0, 0), VISIBLE);
	await expect(elsewhere(page)).toHaveAccessibleName(
		"1 more in the rest of the PR · search All",
	);
	await expect(box(page)).toHaveValue(TAG);
	await search(page, "lonely");
	await expect(count(page)).toHaveText(counted(0, 0), VISIBLE);
	await expect(elsewhere(page)).toHaveText("+2 elsewhere", VISIBLE);
	// Enter continues on All, at its first hit (a.ts's line 30).
	await box(page).press("Enter");
	await expect.poll(() => params(page).chapter).toBeUndefined();
	await expect(count(page)).toHaveText(counted(1, 2), VISIBLE);
	await expect(
		fileSection(page, "src/a.ts").locator("tr[data-find-current]"),
	).toContainText("alpha 30 needle lonely");
	// The tag as the term on All: one hit, marked as text, no element made.
	await search(page, TAG);
	await expect(count(page)).toHaveText(counted(1, 1), VISIBLE);
	await box(page).press("Enter");
	await expect(
		fileSection(page, "src/c.ts").locator("tr[data-find-current]"),
	).toContainText(TAG);
	expect(await page.locator("img").count()).toBe(images);
	expect(
		await page.evaluate(() => (window as { __findPwned?: number }).__findPwned),
	).toBeUndefined();
});

test("phone: the button reads +N, is at least 40 px, and nothing scrolls sideways", async ({
	page,
	pr,
	agentCrb,
	isMobile,
}) => {
	test.skip(!isMobile, "a phone's bar");
	const { id, open } = await withSplit({ page, pr, agentCrb });
	await open(`chapter=${id("Core")}`);
	await openBar(page, true);
	await search(page, "needle");
	await expectCounts(page, 1, 2, 2);
	await expect(elsewhere(page)).toHaveText("+2", VISIBLE);
	const size = await elsewhere(page).boundingBox();
	expect(size?.height).toBeGreaterThanOrEqual(40);
	expect(size?.width).toBeGreaterThanOrEqual(40);
	await expectNoPageOverflow(page);
	await elsewhere(page).click();
	await expect.poll(() => params(page).chapter).toBeUndefined();
	await expect(count(page)).toHaveText(counted(1, 4), VISIBLE);
});
