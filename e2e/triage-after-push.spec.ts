import { writeFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import {
	type Analysis,
	type Ask,
	DEFAULT_ANALYSIS_PROMPT,
} from "../src/shared/triage";
import { releaseAcp } from "../test/fake-acp/scenario";
import { ask, dimension, itemId } from "../test/triage";
import { chip, reviewDrawer, spawnAgent, test } from "./agent-ui";
import { expectNoPageOverflow, tapHeight } from "./files-ui";
import { expect, reviewPage } from "./fixtures";
import { crbEnv } from "./pr-setup";
import {
	analysisLine,
	details,
	overviewPage,
	pathButton,
	push,
	score,
	sinceSentBack,
	storeAnalysis,
	summary,
	tile,
	tiles,
	triageOf,
} from "./triage-ui";

/**
 * What became of a Send Back's asks after a push, and how each score moved
 * (CAR-604, step 5, mockup 7). Layout: both projects.
 */

// Its own crb serve: the agent's config and its fake ACP env.
test.use({ crbServer: "own" });

const shots = process.env.DESIGN_SHOTS;
async function shot(page: Page, name: string, of?: Locator) {
	if (!shots) return;
	await page.evaluate(() => {
		// The new commits' toast lies over the page's bottom.
		for (const x of document.querySelectorAll<HTMLElement>(
			'[data-testid="head-toast"]',
		)) {
			x.style.visibility = "hidden";
		}
		window.scrollTo(0, 0);
		return document.fonts.ready.then(() => {});
	});
	const width = page.viewportSize()?.width ?? 0;
	const path = `${shots}/task-12-${name}-${width}.png`;
	await (of
		? of.screenshot({ path })
		: page.screenshot({ path, fullPage: true }));
}

const DELIVERY = "src/webhooks/delivery.ts";
const ALERTS = "alerts/staging.yaml";
const PR = {
	files: [
		{
			message: "Retry deliveries",
			files: { [DELIVERY]: "export const tries = 6;\n" },
		},
	],
	overview: {
		title: "Retry failed webhook deliveries with backoff",
		author: { login: "maya-k" },
		body: "Failure rate went from 4% to 0.3% on staging.",
	},
};
const RATE = "Attach the failure-rate dashboard as a review artifact.";
const ALERT = "Add an alert when a delivery gives up.";
const CUTOFF = "Test a receiver that keeps answering 503.";
const dimensions = (
	monitoring: 2 | 3,
	fixability: 2 | 4,
): Analysis["dimensions"] => [
	dimension("blast-radius", 4, {
		name: "Blast radius",
		headline: "Every outbound webhook, for every customer",
	}),
	dimension("monitoring", monitoring, {
		name: "Monitoring",
		headline: "Alert on give-up",
	}),
	dimension("fixability", fixability, {
		name: "Fixability",
		headline: "A flag turns it off",
	}),
];
const FIRST: Partial<Analysis> = {
	summary: "Deliveries that fail are retried up to six times.",
	dimensions: dimensions(3, 2),
	asks: [
		ask(1, { text: RATE }),
		ask(2, { text: ALERT, dimension: "monitoring" }),
		ask(3, { text: CUTOFF }),
	] satisfies Ask[],
	recommendation: { path: "send-back", reason: "Nothing shows it works" },
};
/** What the agent stores of the push. */
const second = (head: string, base: string) => ({
	head,
	base,
	summary: "Deliveries that fail are retried, with an alert on staging.",
	dimensions: dimensions(2, 4),
	value: [],
	safety: [],
	asks: [{ id: itemId(3), text: CUTOFF }],
	previousAsks: [
		{
			ask: itemId(1),
			status: "answered",
			why: "In the description",
			sources: [{ description: "from 4% to 0.3%" }],
		},
		{
			ask: itemId(2),
			status: "partly",
			why: "Added for `staging` only, not production",
			sources: [{ file: ALERTS, range: [1, 2] }],
		},
		{ ask: itemId(3), status: "open", why: "No new test", sources: [] },
	],
	recommendation: { path: "send-back", reason: "The cutoff has no test" },
});

/** Sets a dimension's score as the reviewer, on the analysis shown. */
async function setScore(url: string, id: string, value: number) {
	const { head, analysis } = await triageOf(url);
	const u = new URL(url);
	const res = await fetch(
		`${u.origin}/api${u.pathname}/triage/edit${u.search}`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				head,
				analysis: analysis?.id ?? null,
				target: { kind: "dimension", id },
				field: "score",
				value,
			}),
		},
	);
	expect(res.status, await res.text()).toBe(200);
}

/**
 * What stands wrong in a tile: a mark that isn't what is at its own centre,
 * or two of its parts (its marks, name, score and ? icon) over each other.
 */
const tileProblems = (of: Locator) =>
	of.evaluate((el) => {
		el.scrollIntoView({ block: "center" });
		const about = el.querySelector('button[aria-label^="About"] svg');
		const named = (x: Element) => x.getAttribute("aria-label") ?? "";
		const marks = [...el.querySelectorAll('[role="img"]')].map((x) => ({
			name: named(x),
			el: x,
		}));
		const name = [...el.querySelectorAll("span")].find((x) =>
			named(el.querySelector("[data-triage-tile]") as Element).startsWith(
				`${x.textContent}: `,
			),
		);
		const parts = [
			...marks,
			{ name: "the name", el: name },
			{ name: "the score", el: el.querySelector('[data-testid="score"]') },
			{ name: "the ?", el: about },
		].map((p) => {
			if (!p.el) throw new Error(`no ${p.name}`);
			return { name: p.name, el: p.el, box: p.el.getBoundingClientRect() };
		});
		const wrong: string[] = [];
		for (const m of parts.slice(0, marks.length)) {
			const { left, top, width, height } = m.box;
			const at = document.elementFromPoint(left + width / 2, top + height / 2);
			if (!at || !m.el.contains(at)) wrong.push(`${m.name} is under another`);
		}
		for (const [i, a] of parts.entries()) {
			for (const b of parts.slice(i + 1)) {
				const x =
					Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left);
				const y =
					Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top);
				if (x > 0.5 && y > 0.5) wrong.push(`${a.name} over ${b.name}`);
			}
		}
		return wrong;
	});

const marks = (page: Page, name: string) =>
	sinceSentBack(page).getByRole("img", { name, exact: true });
const refresh = (page: Page) =>
	page.getByRole("button", { name: "Refresh", exact: true }).click();
const boxOf = async (of: Locator) => {
	const box = await of.boundingBox();
	if (!box) throw new Error("not on the page");
	return box;
};

test("sent back, pushed, analyzed and sent back again: what became of each ask, and how each score moved (CAR-604)", async ({
	page,
	pr,
	agentCrb,
	acpScenario,
	workdir,
	isMobile,
}) => {
	// A whole round: two posts, two pushes, an agent started and its analysis.
	test.setTimeout(120_000);
	await page.setViewportSize(
		isMobile ? { width: 360, height: 780 } : { width: 1280, height: 900 },
	);
	const p = await pr(PR);
	const { url } = await agentCrb({ spawn: false });
	await storeAnalysis(p, url, crbEnv(workdir), FIRST);
	const overview = reviewPage(url, "overview");
	await page.goto(overview);
	await expect(tiles(page)).toHaveCount(3);
	await expect(overviewPage(page).locator("[data-moved]")).toHaveCount(0);
	await pathButton(page, "Send Back 3 asks").click();
	await expect(page).toHaveURL((at) => at.pathname === "/");

	// Not past it yet: the line alone.
	await page.goto(overview);
	await expect(overviewPage(page).getByTestId("sent-back")).toBeVisible();
	await expect(sinceSentBack(page)).toHaveCount(0);

	// Pushed: the asks, with nothing said of them yet.
	const head = push(p, { [ALERTS]: "alert: gave up\nenv: staging\n" });
	await refresh(page);
	await expect(marks(page, "Not checked yet")).toHaveCount(3);
	const since = sinceSentBack(page);
	await expect(since.getByRole("listitem")).toHaveText([RATE, ALERT, CUTOFF]);
	await expect(overviewPage(page).getByTestId("sent-back")).toHaveCount(0);
	const onGithub = since.getByRole("link", { name: "View on GitHub" });
	await expect(onGithub).toHaveAttribute("href", /#pullrequestreview-/);
	expect(await tapHeight(onGithub)).toBeGreaterThanOrEqual(40);
	const before = await boxOf(since);
	expect(before.y).toBeLessThan((await boxOf(summary(page))).y);
	await expectNoPageOverflow(page);
	await shot(page, "before");

	// While the agent analyzes it stays where it is, still saying nothing.
	writeFileSync(
		acpScenario,
		JSON.stringify({
			agent: { name: "claude-agent-acp", version: "9.9.9" },
			hold: ["prompt"],
			answers: [
				{
					text: "Send Back: the cutoff has no test.",
					tools: [{ name: "set_triage", args: second(head, p.mergeBase) }],
				},
			],
		}),
	);
	await spawnAgent(url);
	// An agent's start on a loaded machine.
	await expect(chip(page)).toHaveAttribute("data-state", "ready", {
		timeout: 30_000,
	});
	await analysisLine(page)
		.getByRole("button", { name: "Analyze again" })
		.click();
	await expect(page.locator('textarea[aria-label="Ask agent"]')).toHaveValue(
		DEFAULT_ANALYSIS_PROMPT,
	);
	await reviewDrawer(page)
		.getByRole("button", { name: "Send to agent" })
		.click();
	await reviewDrawer(page).getByRole("button", { name: "Close" }).click();
	await expect(
		analysisLine(page).getByRole("button", { name: "Stop" }),
	).toBeVisible();
	await expect(marks(page, "Not checked yet")).toHaveCount(3);
	expect(await boxOf(since)).toEqual(before);

	releaseAcp(acpScenario, "prompt");
	await expect(marks(page, "Answered")).toHaveCount(1, { timeout: 30_000 });
	await expect(marks(page, "Partly answered")).toHaveCount(1);
	await expect(marks(page, "Still open")).toHaveCount(1);
	await expect(marks(page, "Not checked yet")).toHaveCount(0);
	const row = (text: string) =>
		since.getByRole("listitem").filter({ hasText: text });
	await expect(row(CUTOFF)).toContainText("No new test");
	await expect(row(ALERT)).toContainText("not production");
	await expect(row(ALERT).getByRole("link")).toHaveAttribute(
		"href",
		new RegExp(`[?&]head=${head}(&|$)`),
	);
	const moved = (name: string) =>
		tiles(page)
			.filter({
				has: page.getByRole("button", { name: new RegExp(`^${name}: `) }),
			})
			.locator("[data-moved]");
	await expect(moved("Monitoring")).toHaveAttribute("data-moved", "down");
	await expect(
		moved("Monitoring").getByRole("img", { name: "was 3" }),
	).toBeVisible();
	await expect(moved("Fixability")).toHaveAttribute("data-moved", "up");
	await expect(
		moved("Fixability").getByRole("img", { name: "was 2" }),
	).toBeVisible();
	await expect(moved("Blast radius")).toHaveCount(0);
	await expectNoPageOverflow(page);
	await shot(page, "after");

	// By the reviewer's own score: set back to what it was, it didn't move.
	await tile(page, "Monitoring").click();
	await details(page, "Monitoring").getByText("3", { exact: true }).click();
	await expect(score(page, "Monitoring", 3)).toBeChecked();
	await expect(moved("Monitoring")).toHaveCount(0);

	// Sent back again, and pushed: the second one's ask, unchecked, though the
	// analysis before it said what became of the same one.
	await pathButton(page, "Send Back 1 ask").click();
	await expect(page).toHaveURL((at) => at.pathname === "/");
	push(p, { [DELIVERY]: "export const tries = 5;\n" }, "Try less");
	await page.goto(overview);
	await refresh(page);
	await expect(analysisLine(page).getByText("Older push")).toBeVisible();
	await expect(since.getByRole("listitem")).toHaveText([CUTOFF]);
	await expect(marks(page, "Not checked yet")).toHaveCount(1);
	// The older analysis's own arrows stay.
	await expect(moved("Fixability")).toHaveAttribute("data-moved", "up");
});

test("a tile's arrow, person and older marks each stand clear and can be pressed, down to 320px (CAR-604)", async ({
	page,
	pr,
	agentCrb,
	workdir,
	isMobile,
}) => {
	const p = await pr(PR);
	const { url } = await agentCrb({ configured: false });
	// The longest name a triage has by default, a hand-set score that moved.
	const debt = (score: 2 | 4) =>
		dimension("comprehension-debt", score, {
			name: "Comprehension debt",
			headline: "A new queue state machine in the core delivery path",
		});
	const rollout = dimension("rollout", 5, {
		name: "Rollout",
		headline: "All customers at once",
	});
	const env = crbEnv(workdir);
	await storeAnalysis(p, url, env, {
		head: "1".repeat(40),
		dimensions: [...dimensions(3, 2), debt(4), rollout],
	});
	await setScore(url, "rollout", 4);
	await storeAnalysis(p, url, env, {
		dimensions: [...dimensions(2, 4), debt(2)],
	});
	// Over what the new analysis says, and on the one it left out.
	await setScore(url, "comprehension-debt", 3);
	await setScore(url, "monitoring", 1);
	await setScore(url, "rollout", 3);
	for (const width of isMobile ? [320, 340, 360, 390] : [1280, 900]) {
		await page.setViewportSize({ width, height: 800 });
		await page.goto(reviewPage(url, "overview"));
		await expect(tiles(page)).toHaveCount(5);
		const imgs = (i: number) => tiles(page).nth(i).getByRole("img");
		await expect(imgs(1)).toHaveCount(2);
		await expect(imgs(3)).toHaveCount(2);
		await expect(imgs(4)).toHaveCount(3);
		await expect(imgs(4).nth(0)).toHaveAccessibleName("was 4");
		for (let i = 0; i < 5; i++) {
			expect(await tileProblems(tiles(page).nth(i)), `${width}, ${i}`).toEqual(
				[],
			);
		}
		const section = overviewPage(page).getByRole("region", {
			name: "Dimensions",
		});
		expect(
			await section.evaluate((el) => el.scrollWidth - el.clientWidth),
		).toBeLessThanOrEqual(0);
		// Under 360px, narrower than crb is made for, its header is too wide.
		if (width >= 360) await expectNoPageOverflow(page);
		if (width === 360 || width === 1280) {
			await shot(page, "tiles", section);
		}
	}
});
