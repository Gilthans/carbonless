import type { Page, Route } from "@playwright/test";
import {
	type Analysis,
	DEFAULT_ANALYSIS_PROMPT,
	type Dimension,
} from "../src/shared/triage";
import { releaseAcp } from "../test/fake-acp/scenario";
import { dimension } from "../test/triage";
import { chip, reviewDrawer, spawnAgent, test } from "./agent-ui";
import { expectNoPageOverflow, tapHeight, tapWidth } from "./files-ui";
import { expect, expectLoadingThen, type Pr, reviewPage } from "./fixtures";
import { holdApi } from "./layout-shift";
import { crbEnv } from "./pr-setup";
import {
	analysisLine,
	details,
	notTriaged,
	overviewPage,
	quickReview,
	score,
	storeAnalysis,
	summary,
	tile,
	tiles,
	triageOf,
} from "./triage-ui";

/**
 * The Overview showing an analysis (CAR-604, step 2): its line, the
 * summary, the dimensions, the reviewer's edits, the agent's suggestions
 * and the states around a run. Layout: both projects.
 */

const shots = process.env.DESIGN_SHOTS;
/** The whole page; `as: "is"` the window alone, unscrolled (a scroll closes a popup). */
async function shot(page: Page, name: string, as: "whole" | "is" = "whole") {
	if (!shots) return;
	await page.evaluate((top) => {
		if (top) window.scrollTo(0, 0);
		return document.fonts.ready.then(() => {});
	}, as === "whole");
	const width = page.viewportSize()?.width ?? 0;
	await page.screenshot({
		path: `${shots}/task-5-${name}-${width}.png`,
		fullPage: as === "whole",
	});
}
const sized = async (page: Page, isMobile: boolean) => {
	await page.setViewportSize(
		isMobile ? { width: 360, height: 780 } : { width: 1280, height: 900 },
	);
};

const PR = {
	files: [
		{
			message: "Retry deliveries",
			files: {
				"src/metrics.ts": "export const total = 0;\nexport const lost = 0;\n",
				"src/webhooks/delivery.ts": "export const tries = 6;\n",
			},
		},
	],
	overview: {
		title: "Retry failed webhook deliveries with backoff",
		headRefName: "webhook-retries",
	},
};

/** The mockups' five, in their order. */
const FIVE: Dimension[] = [
	dimension("blast-radius", 4, {
		name: "Blast radius",
		question: "If this breaks, who gets hurt, and how badly?",
		headline: "Every outbound webhook, for every customer",
		examples: {
			low: "Tests, CI or docs only",
			mid: "One feature, for everyone who uses it",
			high: "A core path for everyone, or data can be lost",
		},
	}),
	dimension("verifiability", 2, {
		name: "Verifiability",
		headline: "The backoff schedule is a pure function with table tests",
	}),
	dimension("monitoring", 3, {
		name: "Monitoring",
		question: "If it breaks, will we know before the customer tells us?",
		headline:
			"A retry counter is added; nothing alerts when a delivery gives up",
		details:
			"A `webhook_retry_total` counter is added (src/metrics.ts:2), and the dashboard shows it. Nothing alerts when a delivery gives up after the sixth try, so a receiver that is down for hours shows only on the dashboard.\n\nA storm of retries against a struggling receiver would also look like normal traffic.",
	}),
	dimension("fixability", 3, {
		name: "Fixability",
		headline: "Behind a flag: turning it off stops new retries at once",
	}),
	dimension("comprehension-debt", 3, {
		name: "Comprehension debt",
		headline: "A new queue state machine in the core delivery path",
	}),
];
const ANALYSIS: Partial<Analysis> = {
	summary:
		"Webhook deliveries that fail with a 5xx or a timeout are retried up to six times with exponential backoff, instead of being dropped. Retries run from a new delivery queue, behind the `webhook-retries` flag.",
	dimensions: FIVE,
};
/** The agent now says otherwise of what the reviewer set, with why. */
const WHY =
	"A migration moves queued deliveries to a new table; turning the flag off no longer undoes it.";
const suggesting: Partial<Analysis> = {
	...ANALYSIS,
	dimensions: FIVE.map((d) =>
		d.id === "fixability" ? { ...d, score: 4 as const } : d,
	),
	suggestions: [
		{
			target: { kind: "dimension", id: "fixability" },
			field: "score",
			why: WHY,
		},
	],
};

/** Quick Review's top: what is above it moved if this did. */
const quickTop = async (page: Page) =>
	(await quickReview(page).boundingBox())?.y;

/** Holds the page's saves of an edit until `release`. */
async function holdEdits(page: Page) {
	const held: Route[] = [];
	await page.route(
		(url) => url.pathname.endsWith("/triage/edit"),
		(route) => {
			held.push(route);
		},
	);
	return {
		held: () => held.length,
		release: async () => {
			for (const r of held.splice(0)) await r.continue();
		},
	};
}

test.describe("with an analysis stored", () => {
	/** The page on the PR, with `extra` stored before it opens. */
	const analyzed = async (
		{
			page,
			pr,
			startCrb,
			sharedCrb,
			isMobile,
		}: Pick<
			Parameters<Parameters<typeof test>[2]>[0],
			"page" | "pr" | "startCrb" | "sharedCrb" | "isMobile"
		>,
		extra: Partial<Analysis> = ANALYSIS,
	): Promise<{ p: Pr; url: string; env: NodeJS.ProcessEnv }> => {
		await sized(page, isMobile);
		const p = await pr(PR);
		const s = await startCrb();
		const { env } = await sharedCrb.start();
		await storeAnalysis(p, s.url, env, extra);
		return { p, url: s.url, env };
	};

	test("while the triage is read a skeleton, then the line, the summary and the tiles, five a row on a desktop and three on a phone", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
	}) => {
		const { p, url } = await analyzed({
			page,
			pr,
			startCrb,
			sharedCrb,
			isMobile,
		});
		const read = await holdApi(page, /^\/triage$/);
		await page.goto(reviewPage(url, "overview"));
		await expect(quickReview(page).getByRole("img")).toBeVisible();
		await expectLoadingThen({
			loading: overviewPage(page).getByText("Loading the triage"),
			empty: [notTriaged(page), tiles(page)],
			release: read.release,
			result: summary(page),
		});
		const line = analysisLine(page);
		await expect(line).toContainText("Claude Code");
		await expect(line).toContainText((p.repo.shas.at(-1) ?? "").slice(0, 7));
		await expect(tiles(page)).toHaveCount(5);
		const boxes = await tiles(page).evaluateAll((els) =>
			els.map((el) => {
				const { x, y, width, height } = el.getBoundingClientRect();
				return { x, y, width, height };
			}),
		);
		const row = isMobile ? 3 : 5;
		expect(boxes.filter((b) => b.y === boxes[0]?.y)).toHaveLength(row);
		// No name is broken inside a word.
		if (isMobile) {
			for (const name of [
				"Verifiability",
				"Monitoring",
				"Comprehension debt",
			]) {
				const lines = await tiles(page)
					.getByText(name, { exact: true })
					.evaluate((el) => {
						const text = document.createRange();
						text.selectNodeContents(el);
						return new Set([...text.getClientRects()].map((r) => r.y)).size;
					});
				expect(lines).toBeLessThanOrEqual(name.split(" ").length);
			}
		}
		// Square, and all alike.
		for (const b of boxes) {
			expect(Math.abs(b.width - b.height)).toBeLessThan(1);
		}
		await expectNoPageOverflow(page);
		await shot(page, "frame1-closed");
		// Details open under the tile's row, over the next one's.
		await tile(page, "Monitoring").click();
		const open = details(page, "Monitoring");
		await expect(open).toBeVisible();
		await expect(open.getByTestId("agent-code-link")).toHaveText(
			"src/metrics.ts:2",
		);
		const at = await open.boundingBox();
		// Measured again: the click may have scrolled the page.
		const above = await tiles(page).nth(2).boundingBox();
		const under = (above?.y ?? 0) + (above?.height ?? 0);
		expect(at?.y).toBeGreaterThan(under);
		expect((at?.y ?? 0) - under).toBeLessThan(20);
		if (isMobile) {
			const next = await tiles(page).nth(3).boundingBox();
			expect(next?.y).toBeGreaterThan((at?.y ?? 0) + (at?.height ?? 0));
		}
		await expectNoPageOverflow(page);
		await shot(page, isMobile ? "frame4" : "frame1");
		// Every target is a finger's.
		for (const target of [
			tile(page, "Verifiability"),
			overviewPage(page).getByRole("button", { name: "About Verifiability" }),
			line.getByRole("button", { name: "Ask" }),
			line.getByRole("button", { name: "Analyze again" }),
			summary(page).getByRole("button", { name: "Edit the summary" }),
			open.getByRole("button", { name: "Edit the details of Monitoring" }),
			open.getByText("4", { exact: true }),
		]) {
			await target.evaluate((el) => el.scrollIntoView({ block: "center" }));
			expect(await tapHeight(target)).toBeGreaterThanOrEqual(39.5);
			expect(await tapWidth(target)).toBeGreaterThanOrEqual(39.5);
		}
	});

	test("the ? explains a dimension on hover, on a tap and by the keyboard, inside the window", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
	}) => {
		const { url } = await analyzed({ page, pr, startCrb, sharedCrb, isMobile });
		await page.goto(reviewPage(url, "overview"));
		const about = overviewPage(page).getByRole("button", {
			name: "About Blast radius",
		});
		const tip = page
			.getByRole("tooltip")
			.filter({ hasText: "If this breaks, who gets hurt, and how badly?" });
		if (isMobile) await about.tap();
		else await about.hover();
		await expect(tip).toBeVisible();
		await expect(tip).toContainText("One feature, for everyone who uses it");
		const box = await tip.boundingBox();
		expect(box?.x).toBeGreaterThanOrEqual(0);
		expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(
			page.viewportSize()?.width ?? 0,
		);
		await shot(page, "frame1-about", "is");
		// The ? opens no details.
		await expect(details(page, "Blast radius")).toHaveCount(0);
		await page.keyboard.press("Escape");
		await expect(tip).toBeHidden();
		await tile(page, "Blast radius").focus();
		await page.keyboard.press("Tab");
		await expect(about).toBeFocused();
		await expect(tip).toBeVisible();
	});

	test("the ? popup wraps a word longer than itself", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
	}) => {
		const long = "x".repeat(100);
		const { url } = await analyzed(
			{ page, pr, startCrb, sharedCrb, isMobile },
			{
				dimensions: [
					dimension("blast-radius", 4, {
						name: "Blast radius",
						question: long,
						examples: { low: long, mid: long, high: long },
					}),
				],
			},
		);
		await page.goto(reviewPage(url, "overview"));
		const about = overviewPage(page).getByRole("button", {
			name: "About Blast radius",
		});
		if (isMobile) await about.tap();
		else await about.hover();
		const tip = page.getByRole("tooltip").filter({ hasText: "let it loose" });
		await expect(tip).toBeVisible();
		expect(
			await tip.evaluate((el) => el.scrollWidth - el.clientWidth),
		).toBeLessThanOrEqual(0);
	});

	test("text in a box: the page asks before a reload, and it is there again after Home and Back", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
	}) => {
		const { url } = await analyzed({ page, pr, startCrb, sharedCrb, isMobile });
		// Home first, so Back from the review leads there within the page.
		const home = new URL(url);
		home.pathname = "/";
		await page.goto(home.href);
		await page.evaluate(
			(to) => {
				history.pushState(null, "", to);
				dispatchEvent(new PopStateEvent("popstate"));
			},
			reviewPage(url, "overview"),
		);
		await tile(page, "Monitoring").click();
		await details(page, "Monitoring")
			.getByRole("button", { name: "Edit the headline of Monitoring" })
			.click();
		const box = page.getByRole("textbox", {
			name: "Edit the headline of Monitoring",
		});
		await box.fill("Mine, not saved yet");
		// Dismissed, the page stays: the reload never comes.
		const prompt = page.waitForEvent("dialog");
		await page.evaluate(() => {
			setTimeout(() => location.reload(), 0);
		});
		const dialog = await prompt;
		expect(dialog.type()).toBe("beforeunload");
		await dialog.dismiss();
		await expect(box).toHaveValue("Mine, not saved yet");
		await page.goBack();
		await expect(page).toHaveURL((u) => u.pathname === "/");
		await expect(box).toHaveCount(0);
		await page.goForward();
		await expect(box).toHaveValue("Mine, not saved yet");
		await box.press("Enter");
		await expect(tiles(page).nth(2)).toContainText("Mine, not saved yet");
	});

	test("a headline too long, then a press on another tile: its tile comes back with the text and why", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
	}) => {
		const { url } = await analyzed({ page, pr, startCrb, sharedCrb, isMobile });
		await page.goto(reviewPage(url, "overview"));
		await tile(page, "Monitoring").click();
		const open = details(page, "Monitoring");
		await open
			.getByRole("button", { name: "Edit the headline of Monitoring" })
			.click();
		const box = open.getByRole("textbox");
		await box.fill("x".repeat(141));
		await tile(page, "Verifiability").click();
		await expect(open.getByRole("alert")).toContainText("at most 140");
		await expect(box).toHaveValue("x".repeat(141));
		await expect(details(page, "Verifiability")).toBeHidden();
	});

	test("code in a headline", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
	}) => {
		const headline =
			"`Backfiller` fired with `void` in `enrich/dispatch.ts`; no log or metric anywhere";
		const { url } = await analyzed(
			{ page, pr, startCrb, sharedCrb, isMobile },
			{
				...ANALYSIS,
				dimensions: FIVE.map((d) =>
					d.id === "monitoring" ? { ...d, headline } : d,
				),
			},
		);
		await page.goto(reviewPage(url, "overview"));
		await tile(page, "Monitoring").click();
		await expect(
			details(page, "Monitoring").locator("code", { hasText: /^void$/ }),
		).toBeVisible();
		await expectNoPageOverflow(page);
		await shot(page, "code-headline");
	});

	test("six dimensions start a second row on a desktop", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
	}) => {
		const { url } = await analyzed(
			{ page, pr, startCrb, sharedCrb, isMobile },
			{ dimensions: [...FIVE, dimension("cost", 1, { name: "Cost" })] },
		);
		await page.goto(reviewPage(url, "overview"));
		await expect(tiles(page)).toHaveCount(6);
		const tops = await tiles(page).evaluateAll((els) =>
			els.map((el) => el.getBoundingClientRect().y),
		);
		expect(tops.map((y) => tops.filter((o) => o === y).length)).toEqual(
			isMobile ? [3, 3, 3, 3, 3, 3] : [5, 5, 5, 5, 5, 1],
		);
	});

	test("a score set by hand is kept over a reload, its save moves nothing, and Undo gives it back", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
	}) => {
		const { url } = await analyzed({ page, pr, startCrb, sharedCrb, isMobile });
		await page.goto(reviewPage(url, "overview"));
		await tile(page, "Fixability").click();
		await expect(score(page, "Fixability", 3)).toBeChecked();
		const edits = await holdEdits(page);
		const before = await quickTop(page);
		await details(page, "Fixability").getByText("2", { exact: true }).click();
		await expect(
			details(page, "Fixability").getByRole("status", {
				name: "Saving the score",
			}),
		).toBeVisible();
		expect(await quickTop(page)).toBe(before);
		await expect.poll(edits.held).toBe(1);
		await edits.release();
		const byHand = tiles(page)
			.nth(3)
			.getByRole("img", { name: "Set by you. Claude Code said 3" });
		await expect(byHand).toBeVisible();
		await expect(tiles(page).nth(3).getByTestId("score")).toHaveText("2");
		expect(await quickTop(page)).toBe(before);
		await page.unrouteAll({ behavior: "wait" });
		await page.reload();
		await expect(byHand).toBeVisible();
		await expect(tiles(page).nth(3).getByTestId("score")).toHaveText("2");
		await tile(page, "Fixability").click();
		await details(page, "Fixability").getByText("5", { exact: true }).click();
		await expect(tiles(page).nth(3).getByTestId("score")).toHaveText("5");
		await page.getByTestId("triage-undo").click();
		await expect(tiles(page).nth(3).getByTestId("score")).toHaveText("2");
		await expect(page.getByTestId("triage-undo-toast")).toHaveCount(0);
	});

	test("the arrows move the score and Enter saves it, once", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
	}) => {
		const { url } = await analyzed({ page, pr, startCrb, sharedCrb, isMobile });
		await page.goto(reviewPage(url, "overview"));
		const sent: unknown[] = [];
		page.on("request", (r) => {
			if (r.url().includes("/triage/edit")) sent.push(r.postDataJSON());
		});
		await tile(page, "Monitoring").focus();
		await page.keyboard.press("Enter");
		await score(page, "Monitoring", 3).focus();
		await page.keyboard.press("ArrowLeft");
		await page.keyboard.press("ArrowLeft");
		await expect(score(page, "Monitoring", 1)).toBeChecked();
		expect(sent).toEqual([]);
		await page.keyboard.press("Enter");
		await expect(tiles(page).nth(2).getByTestId("score")).toHaveText("1");
		expect(sent).toMatchObject([{ field: "score", value: 1 }]);
	});

	test("an edited summary is saved by a press elsewhere, which does its own work too, and the answer moves nothing", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
	}) => {
		const { url } = await analyzed({ page, pr, startCrb, sharedCrb, isMobile });
		await page.goto(reviewPage(url, "overview"));
		await summary(page)
			.getByRole("button", { name: "Edit the summary" })
			.click();
		const box = summary(page).getByRole("textbox", {
			name: "Edit the summary",
		});
		await expect(box).toBeFocused();
		await shot(page, "editing");
		await box.fill("Retries failed deliveries, *six* times.");
		await summary(page).getByRole("button", { name: "Preview" }).click();
		await expect(
			summary(page).getByTestId("comment-preview").locator("em"),
		).toHaveText("six");
		await summary(page).getByRole("button", { name: "Write" }).click();
		await expect(box).toBeFocused();
		const edits = await holdEdits(page);
		// The box closes above it as it is pressed: the press still counts.
		await tile(page, "Verifiability").click();
		await expect(details(page, "Verifiability")).toBeVisible();
		await expect(box).toHaveCount(0);
		await expect(summary(page).locator("em")).toHaveText("six");
		const before = await quickTop(page);
		await expect.poll(edits.held).toBe(1);
		await edits.release();
		await expect(page.getByTestId("triage-undo-toast")).toBeVisible();
		expect(await quickTop(page)).toBe(before);
		await expect(
			summary(page).getByRole("img", { name: "Edited by you" }),
		).toBeVisible();
		await page.unrouteAll({ behavior: "wait" });
		await page.reload();
		await expect(summary(page).locator("em")).toHaveText("six");
	});

	test("an edit the server refuses keeps the text in its box, with why", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
		expectConsoleError,
	}) => {
		expectConsoleError(/status of 409/);
		const { url } = await analyzed({ page, pr, startCrb, sharedCrb, isMobile });
		await page.route(
			(u) => u.pathname.endsWith("/triage/edit"),
			(route) =>
				route.fulfill({ status: 409, json: { error: "The PR moved on" } }),
		);
		await page.goto(reviewPage(url, "overview"));
		await summary(page)
			.getByRole("button", { name: "Edit the summary" })
			.click();
		const box = summary(page).getByRole("textbox", {
			name: "Edit the summary",
		});
		await box.fill("Mine");
		await box.press("Control+Enter");
		await expect(summary(page).getByRole("alert")).toHaveText(
			"The PR moved on",
		);
		await expect(box).toHaveValue("Mine");
		await expectNoPageOverflow(page);
	});

	test("a new analysis that disagrees with the reviewer's score suggests its own with why; dismissed, it stays away", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
	}) => {
		const { p, url, env } = await analyzed({
			page,
			pr,
			startCrb,
			sharedCrb,
			isMobile,
		});
		await page.goto(reviewPage(url, "overview"));
		await tile(page, "Fixability").click();
		await details(page, "Fixability").getByText("2", { exact: true }).click();
		await expect(tiles(page).nth(3).getByTestId("score")).toHaveText("2");
		await tile(page, "Fixability").click();
		await storeAnalysis(p, url, env, suggesting);
		// Heard of from the agent's status, with no reload.
		const jump = analysisLine(page).getByRole("button", {
			name: "1 suggestion",
		});
		await expect(jump).toBeVisible();
		await expect(tiles(page).nth(3).getByTestId("score")).toHaveText("2");
		await jump.click();
		const row = details(page, "Fixability").getByRole("group", {
			name: "Your agent suggests, for Fixability",
		});
		await expect(row).toBeInViewport();
		await expect(row).toContainText(WHY);
		await expect(row.getByRole("img", { name: "4 of 5" })).toBeVisible();
		await expectNoPageOverflow(page);
		await shot(page, "frame7");
		await row.getByRole("button", { name: /^Dismiss/ }).click();
		await expect(row).toHaveCount(0);
		await expect(jump).toHaveCount(0);
		await page.reload();
		await expect(tiles(page).nth(3).getByTestId("score")).toHaveText("2");
		await expect(jump).toHaveCount(0);
	});

	test("a push while analyzed: the analysis stays, marked as an older push's", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
	}) => {
		const { p, url } = await analyzed({
			page,
			pr,
			startCrb,
			sharedCrb,
			isMobile,
		});
		await page.goto(reviewPage(url, "overview"));
		const line = analysisLine(page);
		await expect(line).toBeVisible();
		await expect(line.getByText("Older push")).toHaveCount(0);
		const was = (p.repo.shas.at(-1) ?? "").slice(0, 7);
		p.moveHead({ message: "more", files: { "src/more.ts": "export {};\n" } });
		await page.getByRole("button", { name: "Refresh", exact: true }).click();
		await expect(line.getByText("Older push")).toBeVisible();
		await expect(line).toContainText(was);
		await expect(summary(page)).toBeVisible();
		await expectNoPageOverflow(page);
	});
});

test.describe("with an agent", () => {
	// Its own crb serve: the agent's config and its fake ACP env.
	test.use({ crbServer: "own" });

	/** Sends what a press of `button` puts in the conversation's box. */
	async function send(page: Page, button: "Triage" | "Analyze again") {
		await overviewPage(page)
			.getByRole("button", { name: button, exact: true })
			.click();
		await expect(page.locator('textarea[aria-label="Ask agent"]')).toHaveValue(
			DEFAULT_ANALYSIS_PROMPT,
		);
		await reviewDrawer(page)
			.getByRole("button", { name: "Send to agent" })
			.click();
		await reviewDrawer(page).getByRole("button", { name: "Close" }).click();
	}
	const set = (head: string, a: Partial<Analysis>) => ({
		name: "set_triage",
		args: {
			head,
			summary: "Computes the total.",
			value: [],
			safety: [],
			asks: [],
			recommendation: { path: "quick", reason: "One line" },
			...a,
		},
	});
	const AGENT = { name: "claude-agent-acp", version: "9.9.9" };

	test("Triage, sent: skeletons while the agent analyzes, then the page fills with no reload", async ({
		page,
		pr,
		agentCrb,
		acpScenario,
		isMobile,
	}) => {
		await sized(page, isMobile);
		const p = await pr(PR);
		const s = await agentCrb({
			scenario: {
				agent: AGENT,
				hold: ["prompt"],
				answers: [
					{
						text: "Quick Review.",
						tools: [
							{ name: "triage_guide" },
							set(p.repo.shas.at(-1) ?? "", ANALYSIS),
						],
					},
				],
			},
		});
		await page.goto(reviewPage(s.url, "overview"));
		await expect(chip(page)).toHaveAttribute("data-state", "ready");
		await send(page, "Triage");
		const line = analysisLine(page);
		await expect(line.getByText("Claude Code is analyzing")).toBeVisible();
		await expect(line.getByRole("button", { name: "Stop" })).toBeVisible();
		await expectNoPageOverflow(page);
		await shot(page, "frame2");
		await expectLoadingThen({
			loading: overviewPage(page).getByTestId("analysis-skeleton"),
			empty: [notTriaged(page), tiles(page)],
			release: () => releaseAcp(acpScenario, "prompt"),
			result: summary(page),
		});
		await expect(tiles(page)).toHaveCount(5);
		await expect(line.getByRole("button", { name: "Stop" })).toHaveCount(0);
		await expect(
			line.getByRole("button", { name: "Analyze again" }),
		).toBeVisible();
		expect(p.ghLog()).not.toMatch(/mutation|-X (POST|PATCH|PUT|DELETE)/);
	});

	test("Triage, sent with no agent: the panel waits for one, and one that joins fills the page", async ({
		page,
		pr,
		agentCrb,
		isMobile,
	}) => {
		await sized(page, isMobile);
		const p = await pr(PR);
		const s = await agentCrb({
			spawn: false,
			scenario: {
				agent: AGENT,
				answers: [
					{ text: "Done.", tools: [set(p.repo.shas.at(-1) ?? "", ANALYSIS)] },
				],
			},
		});
		await page.goto(reviewPage(s.url, "overview"));
		await overviewPage(page)
			.getByRole("button", { name: "Triage", exact: true })
			.click();
		const setup = page.getByRole("dialog", { name: "Setup Review Agent" });
		await expect(setup).toBeVisible();
		await page.keyboard.press("Escape");
		await reviewDrawer(page)
			.getByRole("button", { name: "Send to agent" })
			.click();
		await reviewDrawer(page).getByRole("button", { name: "Close" }).click();
		const waits = overviewPage(page).getByText("Waiting for your agent");
		await expect(waits).toBeVisible();
		await expect(
			overviewPage(page).getByRole("button", { name: "Ask", exact: true }),
		).toBeVisible();
		await shot(page, "waiting");
		await expectLoadingThen({
			loading: waits,
			empty: [
				notTriaged(page),
				tiles(page),
				overviewPage(page).getByTestId("analysis-skeleton"),
			],
			release: () => spawnAgent(s.url),
			result: summary(page),
			timeout: 30_000,
		});
	});

	test("Analyze again with another score: the analysis stays readable meanwhile, and Accept takes the suggestion", async ({
		page,
		pr,
		agentCrb,
		acpScenario,
		workdir,
		isMobile,
	}) => {
		await sized(page, isMobile);
		const p = await pr(PR);
		const s = await agentCrb({
			scenario: {
				agent: AGENT,
				hold: ["prompt"],
				answers: [
					{
						text: "Done.",
						tools: [set(p.repo.shas.at(-1) ?? "", suggesting)],
					},
				],
			},
		});
		await storeAnalysis(p, s.url, crbEnv(workdir), ANALYSIS);
		await page.goto(reviewPage(s.url, "overview"));
		await expect(chip(page)).toHaveAttribute("data-state", "ready");
		await tile(page, "Fixability").click();
		await details(page, "Fixability").getByText("2", { exact: true }).click();
		const fixability = tiles(page).nth(3);
		await expect(fixability.getByTestId("score")).toHaveText("2");
		await send(page, "Analyze again");
		const line = analysisLine(page);
		await expect(
			line.getByRole("status", { name: "Claude Code is analyzing" }),
		).toBeVisible();
		await expect(line.getByRole("button", { name: "Stop" })).toBeVisible();
		await expect(summary(page)).toBeVisible();
		await expect(tiles(page)).toHaveCount(5);
		await shot(page, "again");
		releaseAcp(acpScenario, "prompt");
		const row = details(page, "Fixability").getByRole("group", {
			name: "Your agent suggests, for Fixability",
		});
		await expect(row).toContainText(WHY);
		await expect(fixability.getByTestId("score")).toHaveText("2");
		await row.getByRole("button", { name: /^Accept/ }).click();
		await expect(fixability.getByTestId("score")).toHaveText("4");
		await expect(row).toHaveCount(0);
		await expect(fixability.getByRole("img")).toHaveCount(0);
		const now = (await triageOf(s.url)).analysis?.dimensions[3]?.score;
		expect(now).toEqual({ value: 4, by: "ai" });
	});

	test("a turn that ends with nothing stored says so, with the way to the conversation", async ({
		page,
		pr,
		agentCrb,
		isMobile,
	}) => {
		await sized(page, isMobile);
		await pr(PR);
		const s = await agentCrb({
			scenario: { agent: AGENT, answers: [{ text: "Looks fine to me." }] },
		});
		await page.goto(reviewPage(s.url, "overview"));
		await expect(chip(page)).toHaveAttribute("data-state", "ready");
		await send(page, "Triage");
		await expect(
			overviewPage(page).getByText("Claude Code finished without an analysis"),
		).toBeVisible();
		await expect(notTriaged(page)).toHaveCount(0);
		await shot(page, "unfinished");
		await overviewPage(page)
			.getByRole("button", { name: "Ask", exact: true })
			.click();
		await expect(
			reviewDrawer(page).getByText("Looks fine to me."),
		).toBeVisible();
	});

	test("a turn that failed shows why, and Analyze again fills the box", async ({
		page,
		pr,
		agentCrb,
		isMobile,
	}) => {
		await sized(page, isMobile);
		await pr(PR);
		const s = await agentCrb({
			scenario: { agent: AGENT, mcp: { next: false } },
		});
		await page.goto(reviewPage(s.url, "overview"));
		await expect(chip(page)).toHaveAttribute("data-state", "ready");
		await send(page, "Triage");
		await expect(overviewPage(page).getByRole("alert")).toHaveText(
			"The agent didn't take the waiting question",
		);
		await shot(page, "failed");
		await overviewPage(page)
			.getByRole("button", { name: "Analyze again" })
			.click();
		await expect(page.locator('textarea[aria-label="Ask agent"]')).toHaveValue(
			DEFAULT_ANALYSIS_PROMPT,
		);
	});
});
