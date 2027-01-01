import { writeFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import {
	type Analysis,
	DEFAULT_ANALYSIS_PROMPT,
	type Evidence,
} from "../src/shared/triage";
import type { ReviewView } from "../src/shared/types";
import { ask, dimension, itemId } from "../test/triage";
import { chip, reviewDrawer, spawnAgent, test } from "./agent-ui";
import { expectNoPageOverflow } from "./files-ui";
import { expect, installClock, type Pr, reviewPage } from "./fixtures";
import { png } from "./images";
import { crbEnv } from "./pr-setup";
import {
	analysisLine,
	attach,
	evidenceItem,
	overviewPage,
	pathButton,
	push,
	sessionOf,
	sinceSentBack,
	storeAnalysis,
	summary,
	triageOf,
} from "./triage-ui";

/**
 * The triage after a push (CAR-604): sent back, pushed, analyzed again and
 * sent back again, with the page left open and the review on the patch set
 * the first Send Back started. Layout: both projects.
 */

// Its own crb serve: the agent's config and its fake ACP env.
test.use({ crbServer: "own" });

const shots = process.env.DESIGN_SHOTS;
async function shot(page: Page, name: string) {
	if (!shots) return;
	await page.evaluate(() => {
		window.scrollTo(0, 0);
		return document.fonts.ready.then(() => {});
	});
	const width = page.viewportSize()?.width ?? 0;
	await page.screenshot({
		path: `${shots}/task-10b-${name}-${width}.png`,
		fullPage: true,
	});
}

const DELIVERY = "src/webhooks/delivery.ts";
const TESTED = "src/webhooks/delivery.test.ts";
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
	},
};
const CUTOFF = "Add a test for the last attempt.";
const FIRST: Partial<Analysis> = {
	summary: "Deliveries that fail are retried up to six times.",
	dimensions: [
		dimension("verifiability", 4, {
			name: "Verifiability",
			headline: "Nothing tests the cutoff",
		}),
	],
	safety: [
		{
			id: itemId(11),
			title: "One constant",
			details: "",
			sources: [{ file: DELIVERY, range: [1, 1] }],
		} satisfies Evidence,
	],
	asks: [ask(1, { text: CUTOFF, dimension: "verifiability" })],
	recommendation: { path: "send-back", reason: "No test of the cutoff" },
};
/** What the agent stores of the push. */
const second = (head: string, base: string) => ({
	head,
	base,
	summary: "Deliveries that fail are retried, and the cutoff is tested.",
	dimensions: [
		dimension("verifiability", 2, {
			name: "Verifiability",
			headline: "The cutoff has a test",
		}),
	],
	value: [],
	safety: [
		{
			title: "The last attempt is tested",
			details: "",
			sources: [{ file: TESTED, range: [2, 3] }],
		},
	],
	asks: [{ text: "Name the constant after what it counts." }],
	previousAsks: [
		{
			ask: itemId(1),
			status: "answered",
			why: "",
			sources: [{ file: TESTED, range: [2, 3] }],
		},
	],
	recommendation: { path: "quick", reason: "A constant and its test" },
});

/** The commits the reviews posted are on, as the fake GitHub has them. */
const postedOn = (p: Pr): string[] => {
	let on: string[] = [];
	p.editScenario((s) => {
		const { reviews = [] } = s.prs[p.number]?.graphql ?? {};
		on = (reviews as { commit?: { oid?: string } }[]).map(
			(r) => r.commit?.oid ?? "",
		);
	});
	return on;
};
const sendBack = async (page: Page) => {
	await pathButton(page, "Send Back 1 ask").click();
	await expect(page).toHaveURL((url) => url.pathname === "/");
};

test("sent back, pushed with the page open, analyzed again and sent back again: each on the PR's head, with no Refresh", async ({
	page,
	pr,
	agentCrb,
	acpScenario,
	workdir,
	isMobile,
}) => {
	// A whole round: two posts, a push, an agent started and its analysis.
	test.setTimeout(120_000);
	await page.setViewportSize(
		isMobile ? { width: 360, height: 780 } : { width: 1280, height: 900 },
	);
	await installClock(page);
	const p = await pr(PR);
	const first = p.head();
	const { url } = await agentCrb({ spawn: false });
	await storeAnalysis(p, url, crbEnv(workdir), FIRST);
	// The first head check answers from crb's open: spent before the push.
	const checked = () =>
		page.waitForResponse(
			(r) => new URL(r.url()).pathname.endsWith("/head") && r.ok(),
		);
	const open = checked();
	await page.goto(reviewPage(url, "overview"));
	await open;
	await sendBack(page);
	expect(postedOn(p)).toEqual([first]);
	const onFirst = { patchset: 1, snapshotHead: first };
	expect(await sessionOf(url)).toMatchObject(onFirst);

	await page.goto(reviewPage(url, "overview"));
	await expect(overviewPage(page).getByTestId("sent-back")).toBeVisible();
	const line = analysisLine(page);
	const older = line.getByText("Older push");
	await expect(line).toBeVisible();
	await expect(older).toHaveCount(0);
	const head = push(p, {
		[TESTED]: 'import "./delivery";\nconst last = 6;\nexport { last };\n',
	});
	// The page left open: its own check, every five minutes, hears of it.
	const heard = checked();
	await page.clock.fastForward("05:01");
	await heard;
	await expect(older).toBeVisible();
	await expect(overviewPage(page).getByTestId("sent-back")).toHaveCount(0);
	// The first analysis's evidence is where it was read: its patch set.
	const link = (title: string) =>
		evidenceItem(page, "Safe", title).getByRole("link");
	await expect(link("One constant")).toHaveAttribute("href", /[?&]ps=1(&|$)/);
	expect(await sessionOf(url)).toMatchObject(onFirst);
	await expectNoPageOverflow(page);
	await shot(page, "older-push");

	writeFileSync(
		acpScenario,
		JSON.stringify({
			agent: { name: "claude-agent-acp", version: "9.9.9" },
			answers: [
				{
					text: "Quick Review: a constant and its test.",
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
	await line.getByRole("button", { name: "Analyze again" }).click();
	await expect(page.locator('textarea[aria-label="Ask agent"]')).toHaveValue(
		DEFAULT_ANALYSIS_PROMPT,
	);
	await reviewDrawer(page)
		.getByRole("button", { name: "Send to agent" })
		.click();
	await reviewDrawer(page).getByRole("button", { name: "Close" }).click();
	await expect(summary(page)).toContainText("the cutoff is tested", {
		timeout: 30_000,
	});
	await expect(older).toHaveCount(0);
	await expect(line).toContainText(head.slice(0, 7));
	// Nothing was started for it, nor moved.
	expect(await sessionOf(url)).toMatchObject(onFirst);
	expect((await sessionOf(url)).patchsets).toHaveLength(1);
	await expectNoPageOverflow(page);
	await shot(page, "analyzed-again");

	// Its evidence opens at the push, which no patch set has.
	await link("The last attempt is tested").click();
	await expect(page).toHaveURL(
		(at) => at.searchParams.get("head") === head && !at.searchParams.has("ps"),
	);
	await expect(
		page.locator(`[data-path="${TESTED}"] tr[data-new-no="2"]`),
	).toContainText("const last = 6;");
	await page.goBack();

	await sendBack(page);
	expect(postedOn(p)).toEqual([first, head]);
	expect(await sessionOf(url)).toMatchObject({
		patchset: 2,
		snapshotHead: head,
		headMoved: false,
	});
});

test("after a push that left them alone, the evidence's file and artifact open in the full diff, not in what changed since it was sent back", async ({
	page,
	pr,
	agentCrb,
	workdir,
	isMobile,
}) => {
	await page.setViewportSize(
		isMobile ? { width: 360, height: 780 } : { width: 1280, height: 900 },
	);
	const p = await pr({
		...PR,
		files: [
			{
				message: "Retry deliveries",
				files: {
					[DELIVERY]: "export const tries = 6;\nexport const wait = 2;\n",
				},
			},
		],
	});
	const { url } = await agentCrb({ configured: false });
	const env = crbEnv(workdir);
	const CHART = "perf/rate.png";
	await attach(url, CHART, png(40, 20, [200, 60, 80, 255]));
	await storeAnalysis(p, url, env, FIRST);
	const overview = reviewPage(url, "overview");
	await page.goto(overview);
	await sendBack(page);
	const head = push(p, { [TESTED]: "export const last = 6;\n" });
	const file = { file: DELIVERY, range: [1, 2] as [number, number] };
	await storeAnalysis(p, url, env, {
		...FIRST,
		head,
		safety: [
			{ id: itemId(11), title: "Two constants", details: "", sources: [file] },
			{
				id: itemId(12),
				title: "Measured",
				details: "",
				sources: [{ artifact: CHART, side: "head" }],
			},
		],
		previousAsks: [
			{ ask: itemId(1), status: "open", why: "No test", sources: [file] },
		],
	});
	const inFull = () =>
		expect(new URL(page.url()).searchParams.get("from")).toBe("branch");
	const chips = [
		evidenceItem(page, "Safe", "Two constants").getByRole("link"),
		sinceSentBack(page).getByRole("listitem").getByRole("link"),
	];
	for (const link of chips) {
		await page.goto(overview);
		await page.getByRole("button", { name: "Refresh", exact: true }).click();
		await link.click();
		for (const n of [1, 2]) {
			const line = page.locator(
				`[data-path="${DELIVERY}"] tr[data-new-no="${n}"]`,
			);
			await expect(line).toBeInViewport();
			// Since the first patch set it is no change at all.
			await expect(line).toHaveAttribute("data-kind", "add");
		}
		inFull();
	}
	await page.goto(overview);
	await evidenceItem(page, "Safe", "Measured").getByRole("link").click();
	await expect(
		page.locator(`[data-path="Review Artifacts/${CHART}"]`).first(),
	).toBeInViewport();
	inFull();
});

test("Prepare after a push with no asks: Files changed opens on the push's patch set, and the agent is asked for it", async ({
	page,
	pr,
	agentCrb,
	isMobile,
}) => {
	await page.setViewportSize(
		isMobile ? { width: 360, height: 780 } : { width: 1280, height: 900 },
	);
	const p = await pr(PR);
	const first = p.head();
	const { url } = await agentCrb();
	const u = new URL(url);
	const api = (path: string) =>
		`${u.origin}/api${u.pathname}${path}${u.search}`;
	const view = (await (await fetch(api("/review"))).json()) as ReviewView;
	const key = view.files[0]?.clusters[0]?.key;
	const marked = await fetch(api("/review/states"), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			revision: view.revision,
			changes: [{ key, state: "reviewed" }],
		}),
	});
	expect(marked.status).toBe(200);
	const head = push(p, { [TESTED]: "export const last = 6;\n" });
	expect((await fetch(api("/head"))).status).toBe(200);
	await page.goto(reviewPage(url, "overview"));
	// crb's open may have answered the first check: this one hears of the push.
	await page.getByRole("button", { name: "Refresh", exact: true }).click();
	// On the page, not only the server: a press names the head the page has.
	await expect(
		overviewPage(page).getByRole("img", { name: /^2 files / }),
	).toHaveCount(1);
	expect((await triageOf(url)).head).toBe(head);
	expect(await sessionOf(url)).toMatchObject({
		patchset: 1,
		snapshotHead: first,
	});
	const prepare = pathButton(page, "Prepare For Review");
	await expect(prepare).not.toHaveAttribute("aria-disabled");
	await prepare.click();
	await expect(page).toHaveURL((at) => at.pathname.endsWith("/files"));
	expect(await sessionOf(url)).toMatchObject({
		patchset: 2,
		snapshotHead: head,
	});
	// The page follows by itself: the file only the push has.
	await expect(page.locator(`[data-path="${TESTED}"]`).first()).toBeVisible();
	await expect(page.getByTestId("ps-node-ps2")).toBeVisible();
	expect(postedOn(p)).toEqual([]);
});
