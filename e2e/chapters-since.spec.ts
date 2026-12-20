import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./agent-ui";
import {
	cardToggle,
	chapterItem,
	chaptersOnAtLoad,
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
	marksReady,
	marksStored,
	progress,
} from "./files-ui";
import { installClock, reviewPage } from "./fixtures";

/**
 * Review chapters, step 3 (CAR-538): the strip in the since view counts
 * what is new in each chapter; a chapter with nothing new, one the push
 * emptied, the held reads, the switch off and the phone. Every split is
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
const CHAPTERS = /\/api\/r\/[^/]+\/chapters/;

type Fixtures = Parameters<Parameters<typeof test>[2]>[0];

/**
 * A PR on its own crb, an agent joined, THREE stored on PS 1, the switch
 * on (unless `off`), then `push` and the since view of the new head
 * opened, after `before` (routes to hold).
 */
async function sinceOf(
	{ page, pr, agentCrb }: Pick<Fixtures, "page" | "pr" | "agentCrb">,
	push: typeof PUSH | typeof TAKE_BACK,
	opts: { before?: () => Promise<unknown>; off?: boolean } = {},
) {
	await installClock(page);
	const p = await pr(fixture);
	const s = await agentCrb({ spawn: false });
	await page.goto(reviewPage(s.url, "files"));
	await expect(progress(page)).toBeVisible();
	const agent = await joinAgent(page, s.url);
	await splitWith(agent, THREE);
	if (push === TAKE_BACK) {
		const c = fileSection(page, "src/c.ts");
		await clicksReady(page, fileActionButton(c, "Mark remaining reviewed"));
		await fileAction(c, "Mark remaining reviewed");
		await expect(fileActionButton(c, "Unmark reviewed")).toBeVisible();
		await marksStored(page);
	}
	if (!opts.off) await chaptersOnAtLoad(page);
	const head = p.moveHead(push);
	await opts.before?.();
	await page.goto(reviewPage(s.url, "files", `?head=${head}&from=1`));
	return { head, url: s.url };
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

test("with the switch off the since view reads no chapters and has no strip", async ({
	page,
	pr,
	agentCrb,
}) => {
	let reads = 0;
	await sinceOf({ page, pr, agentCrb }, TAKE_BACK, {
		off: true,
		before: () =>
			page.route(CHAPTERS, (route) => {
				reads++;
				return route.continue();
			}),
	});
	await expect(fileSection(page, "src/b.ts")).toBeVisible(GIT_WAIT);
	await expect(progress(page)).toHaveAttribute(
		"aria-valuenow",
		/^\d+$/,
		GIT_WAIT,
	);
	await expect(strip(page)).toHaveCount(0);
	expect(reads).toBe(0);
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

test("the since view's strip has no chapter list button; on the full diff the list is closed until asked", async ({
	page,
	pr,
	agentCrb,
}) => {
	await sinceOf({ page, pr, agentCrb }, PUSH);
	await expect(chapterItem(page, 1)).toHaveAccessibleName(
		"1 Core, 2 lines to read",
		GIT_WAIT,
	);
	await expect(
		strip(page).getByRole("button", { name: "All chapters" }),
	).toHaveCount(0);
	// The full diff, in the page: the strip's list stays closed.
	await page.getByTestId("ps-dot-branch").click();
	await page
		.getByRole("dialog", { name: /details/ })
		.getByRole("button", { name: "Comparison Base" })
		.click();
	const list = strip(page).getByRole("button", { name: "All chapters" });
	await expect(list).toBeVisible(GIT_WAIT);
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await list.click();
	await expect(page.getByRole("dialog")).toHaveCount(1);
});
