import { mkdirSync, writeFileSync } from "node:fs";
import { join as joinPath } from "node:path";
import type { Locator, Page, Route } from "@playwright/test";
import { AGENT_POLL_MS } from "../src/shared/agent";
import { asksBody } from "../src/shared/asksBody";
import { type Analysis, DEFAULT_PREP_PROMPT } from "../src/shared/triage";
import { homePr } from "../test/fake-gh/scenario";
import { ask, dimension } from "../test/triage";
import { type AgentOptions, test } from "./agent-ui";
import { expectNoPageOverflow, tapHeight, tapWidth } from "./files-ui";
import {
	expect,
	installClock,
	OWNER_REPO,
	PR_NUMBER,
	type Pr,
	reviewPage,
} from "./fixtures";
import { callTool, join } from "./mcp-tools";
import { crbEnv } from "./pr-setup";
import {
	askBox,
	overviewPage,
	pathButton,
	quickReview,
	storeAnalysis,
	triageOf,
} from "./triage-ui";

/**
 * Ask the author, and the four buttons (CAR-604, step 3): what is posted,
 * once, as whom, and where the reviewer is next. Layout: both projects.
 */

// Its own crb serve: Home's view is in its config, and agents join it.
test.use({ crbServer: "own" });

const shots = process.env.DESIGN_SHOTS;
async function shot(page: Page, name: string, whole = true) {
	if (!shots) return;
	await page.evaluate((top) => {
		if (top) window.scrollTo(0, 0);
		return document.fonts.ready.then(() => {});
	}, whole);
	const width = page.viewportSize()?.width ?? 0;
	await page.screenshot({
		path: `${shots}/task-9-${name}-${width}.png`,
		fullPage: whole,
	});
}
const sized = (page: Page, isMobile: boolean) =>
	page.setViewportSize(
		isMobile ? { width: 360, height: 780 } : { width: 1280, height: 900 },
	);

const TITLE = "Retry failed webhook deliveries with backoff";
const PR = {
	files: [
		{
			message: "Retry deliveries",
			files: { "src/webhooks/delivery.ts": "export const tries = 6;\n" },
		},
	],
	overview: { title: TITLE, author: { login: "maya-k" } },
};
const DASHBOARD =
	"Could you attach the failure-rate dashboard from the staging run as a review artifact, before and after?";
const ALERT =
	"Please add an alert when a delivery gives up after the sixth try.";
const CUTOFF =
	"Add a test for a receiver that keeps answering 503 until the last attempt.";
const ANALYSIS: Partial<Analysis> = {
	summary: "Deliveries that fail are retried up to six times.",
	dimensions: [dimension("monitoring", 3, { name: "Monitoring" })],
	asks: [
		ask(1, { text: DASHBOARD, why: "Shows the 0.3% claim" }),
		ask(2, { text: ALERT, dimension: "monitoring" }),
		ask(3, { text: CUTOFF, why: "The cutoff is untested" }),
	],
	recommendation: {
		path: "prepare",
		reason: "New delivery logic that is worth a close read",
	},
};

/** The review open with an analysis stored, its PR on the reviewer's Home, whose turn it is. */
async function setup(
	{
		pr,
		agentCrb,
		workdir,
	}: {
		pr: (opts?: object) => Promise<Pr>;
		agentCrb: (opts?: AgentOptions) => Promise<{ url: string }>;
		workdir: string;
	},
	{
		analysis = ANALYSIS,
		reviews = [],
	}: { analysis?: Partial<Analysis> | null; reviews?: unknown[] } = {},
): Promise<{ p: Pr; url: string }> {
	const p = await pr({ ...PR, reviews });
	p.editScenario((s) => {
		s.repos = {
			[OWNER_REPO]: {
				prs: [
					homePr({
						repo: OWNER_REPO,
						number: PR_NUMBER,
						title: TITLE,
						author: "maya-k",
						requested: [s.user.login],
					}),
				],
			},
		};
	});
	const config = joinPath(workdir, "config", "carbonless");
	mkdirSync(config, { recursive: true });
	writeFileSync(
		joinPath(config, "config.json"),
		JSON.stringify({ views: [{ name: "My PRs", repos: [OWNER_REPO] }] }),
	);
	const { url } = await agentCrb({ configured: false });
	if (analysis) await storeAnalysis(p, url, crbEnv(workdir), analysis);
	return { p, url };
}

const bubbles = (page: Page) => askBox(page).getByRole("listitem");
const composer = (page: Page) =>
	askBox(page).getByRole("textbox", {
		name: "Ask maya-k for something else",
	});
const undo = (page: Page) => page.getByTestId("triage-undo-toast");
/** The reviews posted to GitHub, as the fake has them. */
const postedReviews = (p: Pr) => {
	let reviews: { state: string; body: string }[] = [];
	p.editScenario((s) => {
		reviews = (s.prs[p.number]?.graphql?.reviews ?? []) as typeof reviews;
	});
	return reviews.map(({ state, body }) => ({
		state,
		// Without crb's hidden marker.
		body: body.replace(/\s*<!--[\s\S]*?-->\s*$/, ""),
	}));
};
const homeSection = (page: Page, name: string) =>
	page.getByRole("region", { name: new RegExp(`^${name}`) });
const onHome = (page: Page) =>
	expect(page).toHaveURL((url) => url.pathname === "/");

const boxOf = async (el: Locator) => {
	const box = await el.boundingBox();
	if (!box) throw new Error("not on the page");
	return box;
};
/** No toast over any of the four buttons. */
async function expectButtonsClear(page: Page, toast: Locator) {
	const t = await boxOf(toast);
	for (const name of ["Send Back", "Prepare For Review", "Snooze"]) {
		const b = await boxOf(pathButton(page, name));
		const apart =
			b.y >= t.y + t.height ||
			b.y + b.height <= t.y ||
			b.x >= t.x + t.width ||
			b.x + b.width <= t.x;
		expect(apart, `the toast covers ${name}`).toBe(true);
	}
}

test("the asks are added, edited in place and removed with Undo, and a reload keeps them", async ({
	page,
	pr,
	agentCrb,
	workdir,
	isMobile,
}) => {
	await sized(page, isMobile);
	const { p, url } = await setup({ pr, agentCrb, workdir });
	await page.goto(reviewPage(url, "overview"));
	await expect(bubbles(page)).toHaveCount(3);
	await expect(bubbles(page).nth(1)).toContainText("Monitoring");
	/** Every bubble's place in the box, whatever the page's scroll. */
	const places = async () => {
		const { y } = await boxOf(askBox(page));
		const at = [];
		for (const li of await bubbles(page).all()) {
			const box = await boxOf(li);
			at.push([Math.round(box.y - y), Math.round(box.height)]);
		}
		return at;
	};
	const before = await places();
	await askBox(page).getByText(CUTOFF).click();
	const edit = askBox(page).getByRole("textbox", { name: /^Edit the ask/ });
	await expect(edit).toBeFocused();
	// In the text's very place: nothing under or over it moved.
	expect(await places()).toEqual(before);
	await expectNoPageOverflow(page);
	await shot(page, "frame1");
	await edit.fill("Test the last attempt");
	await edit.press("Enter");
	await expect(askBox(page).getByText("Test the last attempt")).toBeVisible();
	await composer(page).fill("And a changelog line");
	await composer(page).press("Enter");
	await expect(bubbles(page)).toHaveCount(4);
	await expect(composer(page)).toHaveValue("");
	await expect(composer(page)).toBeFocused();
	await expect(pathButton(page, "Send Back")).toContainText("4 asks");
	await expect
		.poll(async () => (await triageOf(url)).asks.map((k) => k.text.value))
		.toEqual([
			DASHBOARD,
			ALERT,
			"Test the last attempt",
			"And a changelog line",
		]);

	await askBox(page)
		.getByRole("button", { name: /^Remove the ask “Please add an alert/ })
		.click();
	await expect(bubbles(page)).toHaveCount(3);
	await expect(undo(page)).toBeVisible();
	await undo(page).getByRole("button", { name: /^Undo/ }).click();
	await expect(bubbles(page)).toHaveCount(4);
	await page.reload();
	await expect(bubbles(page)).toHaveCount(4);
	await expect(bubbles(page).nth(2)).toContainText("Test the last attempt");
	await expect(bubbles(page).nth(3)).toContainText("And a changelog line");
	expect(p.ghLog()).not.toMatch(/mutation|-X (POST|PATCH|PUT|DELETE)/);
});

test("the Undo toast never covers the four buttons, wherever the page is scrolled", async ({
	page,
	pr,
	agentCrb,
	workdir,
	isMobile,
}) => {
	await installClock(page);
	await sized(page, isMobile);
	const { url } = await setup({ pr, agentCrb, workdir });
	await page.goto(reviewPage(url, "overview"));
	await expect(bubbles(page)).toHaveCount(3);
	const widths = isMobile ? [360, 412] : [1280, 1000, 700, 560];
	for (const width of widths) {
		await page.setViewportSize({ width, height: 780 });
		await bubbles(page)
			.first()
			.getByRole("button", { name: /^Remove/ })
			.click();
		await expect(undo(page)).toBeVisible();
		const end = await page.evaluate(
			() => document.documentElement.scrollHeight - window.innerHeight,
		);
		for (const back of [0, 60, 120, 200, 300]) {
			await page.evaluate((y) => window.scrollTo(0, y), end - back);
			await expect(async () => {
				await expectButtonsClear(page, undo(page));
			}).toPass();
		}
		await undo(page).getByRole("button", { name: /^Undo/ }).click();
		await expect(undo(page)).toHaveCount(0);
		await expect(bubbles(page)).toHaveCount(3);
	}
});

test("Send Back posts what Preview shows, once, then Home, where the PR waits on its author; reopened, it says Sent back", async ({
	page,
	pr,
	agentCrb,
	workdir,
	isMobile,
}) => {
	await sized(page, isMobile);
	const { p, url } = await setup({ pr, agentCrb, workdir });
	await page.goto(new URL("/", url).href);
	await expect(homeSection(page, "Your turn")).toContainText(TITLE);
	await page.goto(reviewPage(url, "overview"));
	await expect(bubbles(page)).toHaveCount(3);
	// Typed, not added: it goes too.
	await composer(page).fill("Keep `List<String>` as is");
	await askBox(page).getByRole("button", { name: "Preview" }).click();
	const preview = askBox(page).getByTestId("asks-preview");
	const lines = [DASHBOARD, ALERT, CUTOFF, "Keep List<String> as is"];
	await expect(preview.getByRole("listitem")).toHaveText(lines);
	await expect(preview).toBeInViewport();
	await shot(page, "frame3-preview");
	await pathButton(page, "Send Back").dblclick();
	await onHome(page);
	const toast = page.getByTestId("sent-back-toast");
	await expect(toast).toContainText(`Sent back #${PR_NUMBER} to maya-k`);
	const link = toast.getByRole("link", { name: "View on GitHub" });
	await expect(link).toHaveAttribute(
		"href",
		new RegExp(`/pull/${PR_NUMBER}#pullrequestreview-`),
	);
	await expect(homeSection(page, "Reviewing")).toContainText(TITLE);
	await expect(homeSection(page, "Your turn")).not.toContainText(TITLE);
	await expectNoPageOverflow(page);
	await shot(page, "frame3-home", false);
	const texts = [DASHBOARD, ALERT, CUTOFF, "Keep `List<String>` as is"];
	expect(postedReviews(p)).toEqual([
		{
			state: "CHANGES_REQUESTED",
			body: asksBody(
				texts.map((text) => ({ text })),
				null,
			),
		},
	]);

	await page.goto(url);
	const line = overviewPage(page).getByTestId("sent-back");
	await expect(line).toContainText("Sent back");
	await expect(line.getByRole("link")).toHaveAttribute(
		"href",
		/pullrequestreview-/,
	);
	await expect(bubbles(page)).toHaveCount(4);
	await expectNoPageOverflow(page);
	await shot(page, "sent-back");
});

test("the four buttons are as tall as each other in a row, a long second line in one or not", async ({
	page,
	pr,
	agentCrb,
	workdir,
	isMobile,
}) => {
	await sized(page, isMobile);
	// Prepare's second line is then its longest: "replaces your Request changes".
	const { url } = await setup(
		{ pr, agentCrb, workdir },
		{
			reviews: [
				{
					author: { login: "Octo_Cat", __typename: "User" },
					state: "CHANGES_REQUESTED",
					submittedAt: "2026-01-03T00:00:00Z",
				},
			],
		},
	);
	await page.goto(reviewPage(url, "overview"));
	const prepare = pathButton(page, "Prepare For Review");
	await expect(prepare).toContainText("replaces your Request changes");
	await expect(quickReview(page).getByRole("img")).toBeVisible();
	const all = [
		pathButton(page, "Send Back"),
		prepare,
		quickReview(page),
		pathButton(page, "Snooze"),
	];
	let wrapped = 0;
	for (const width of isMobile ? [360, 412] : [1280, 1100, 1000, 700]) {
		await page.setViewportSize({ width, height: 900 });
		const rows = new Map<number, Set<number>>();
		for (const el of all) {
			const { y, height } = await boxOf(el);
			const row = rows.get(Math.round(y)) ?? new Set();
			rows.set(Math.round(y), row.add(Math.round(height)));
			if (height > 70) wrapped++;
		}
		for (const heights of rows.values()) expect(heights.size).toBe(1);
	}
	// The case is there to be seen: some width wraps it.
	if (!isMobile) expect(wrapped).toBeGreaterThan(0);
});

test("a Send Back GitHub refuses keeps the page and the box, and says why", async ({
	page,
	pr,
	agentCrb,
	workdir,
	isMobile,
	expectConsoleError,
}) => {
	expectConsoleError(/status of 4\d\d/);
	await sized(page, isMobile);
	const { p, url } = await setup({ pr, agentCrb, workdir });
	p.editScenario((s) => {
		s.failNext = { op: "verdict", status: 403, message: "Not a collaborator" };
	});
	await page.goto(reviewPage(url, "overview"));
	await expect(bubbles(page)).toHaveCount(3);
	const before = await boxOf(pathButton(page, "Send Back"));
	await pathButton(page, "Send Back").click();
	const alert = overviewPage(page).getByRole("alert");
	await expect(alert).toContainText("Not a collaborator");
	await expect(alert).toBeInViewport();
	const after = await boxOf(pathButton(page, "Send Back"));
	expect(after.height).toBe(before.height);
	await expect(bubbles(page)).toHaveCount(3);
	await expectNoPageOverflow(page);
	await shot(page, "refused");
	expect(postedReviews(p)).toEqual([]);
	// Kept: the review says so when it is opened again too.
	await page.reload();
	await expect(alert).toContainText("Not a collaborator");
	// Pressed again, it posts.
	await pathButton(page, "Send Back").click();
	await onHome(page);
	expect(postedReviews(p)).toHaveLength(1);
});

test("a Send Back refused once the reviewer is on Home: a toast names the PR and leads back to why", async ({
	page,
	pr,
	agentCrb,
	workdir,
	isMobile,
	expectConsoleError,
}) => {
	expectConsoleError(/status of 4\d\d/);
	await sized(page, isMobile);
	const { p, url } = await setup({ pr, agentCrb, workdir });
	p.editScenario((s) => {
		s.failNext = { op: "verdict", status: 403, message: "Not a collaborator" };
	});
	const held: Route[] = [];
	await page.route(
		(u) => u.pathname.endsWith("/triage/path"),
		(route) => {
			held.push(route);
		},
	);
	await page.goto(reviewPage(url, "overview"));
	await expect(bubbles(page)).toHaveCount(3);
	await pathButton(page, "Send Back").click();
	await expect.poll(() => held.length).toBe(1);
	await page.getByRole("link", { name: "Home", exact: true }).first().click();
	await onHome(page);
	await held[0]?.continue();
	const toast = page.getByTestId("path-problem");
	await expect(toast).toContainText(`#${PR_NUMBER}`);
	await expect(toast).toContainText("Not a collaborator");
	await expectNoPageOverflow(page);
	const back = toast.getByRole("link", { name: "Open the Overview" });
	expect(await tapHeight(back)).toBeGreaterThanOrEqual(40);
	await shot(page, "refused-home", false);
	await back.click();
	await expect(overviewPage(page).getByRole("alert")).toContainText(
		"Not a collaborator",
	);
	await expect(toast).toHaveCount(0);
	await expect(bubbles(page)).toHaveCount(3);
	expect(postedReviews(p)).toEqual([]);
});

test("Prepare posts the asks as a Comment and opens Files changed, the chapters strip busy once the agent splits; with none it posts nothing", async ({
	page,
	pr,
	agentCrb,
	workdir,
	isMobile,
}) => {
	await installClock(page);
	await sized(page, isMobile);
	const { p, url } = await setup({ pr, agentCrb, workdir });
	await page.goto(reviewPage(url, "overview"));
	const agent = await join(page, url);
	await expect(bubbles(page)).toHaveCount(3);
	const prepare = pathButton(page, "Prepare For Review");
	await expect(prepare).not.toHaveAttribute("aria-disabled");
	await shot(page, "frame1-agent");
	await prepare.click();
	await expect(page).toHaveURL((u) => u.pathname.endsWith("/files"));
	expect(postedReviews(p)).toEqual([
		{
			state: "COMMENTED",
			body: asksBody(
				[DASHBOARD, ALERT, CUTOFF].map((text) => ({ text })),
				null,
			),
		},
	]);
	const next = await callTool(agent.mcp, "next", { token: agent.token });
	expect(JSON.stringify(next)).toContain(DEFAULT_PREP_PROMPT);
	await callTool(agent.mcp, "chapters_guide", { token: agent.token });
	const strip = page.getByTestId("chapter-strip");
	await expect(async () => {
		await page.clock.fastForward(AGENT_POLL_MS);
		await expect(strip).toHaveAttribute("data-state", "splitting", {
			timeout: 2_000,
		});
	}).toPass();
	// A preparation is no triage: the Overview shows no run of one.
	await page
		.getByRole("navigation", { name: "PR pages" })
		.getByRole("link", { name: "Overview", exact: true })
		.click();
	await expect(bubbles(page)).toHaveCount(3);
	await expect(overviewPage(page).getByText(/is analyzing/)).toHaveCount(0);

	for (let left = 2; left >= 0; left--) {
		await bubbles(page)
			.first()
			.getByRole("button", { name: /^Remove/ })
			.click();
		await expect(bubbles(page)).toHaveCount(left);
	}
	await expect(prepare).toContainText("Chapters, glossary");
	await prepare.click();
	await expect(page).toHaveURL((u) => u.pathname.endsWith("/files"));
	expect(postedReviews(p)).toHaveLength(1);
});

test("Snooze offers Home's times; each snoozes the PR and goes Home", async ({
	page,
	pr,
	agentCrb,
	workdir,
	isMobile,
}) => {
	await sized(page, isMobile);
	const { url } = await setup({ pr, agentCrb, workdir }, { analysis: null });
	const sent: { op: string; until: string; wakeOnActivity: boolean }[] = [];
	page.on("request", (r) => {
		if (r.method() === "POST" && r.url().endsWith("/annotations")) {
			sent.push(r.postDataJSON());
		}
	});
	for (const [i, pick] of [
		"Tomorrow",
		"In 3 days",
		"Next Monday",
		"Pick a date…",
	].entries()) {
		await page.goto(reviewPage(url, "overview"));
		const snooze = pathButton(page, "Snooze");
		await snooze.click();
		const menu = page.getByRole("dialog", { name: "Snooze" });
		await expect(menu.getByRole("switch")).toBeChecked();
		if (i === 0) {
			await expectNoPageOverflow(page);
			await shot(page, "frame3-snooze", false);
		}
		await menu.getByRole("button", { name: new RegExp(`^${pick}`) }).click();
		if (pick.startsWith("Pick")) {
			const year = new Date().getFullYear() + 1;
			await menu.getByLabel("Snooze until").fill(`${year}-11-02`);
			await menu.getByRole("button", { name: "Snooze to this date" }).click();
		}
		await onHome(page);
		await expect.poll(() => sent.length).toBe(i + 1);
		expect(sent[i]).toMatchObject({ op: "snooze", wakeOnActivity: true });
	}
	expect(new Set(sent.map((s) => s.until)).size).toBeGreaterThan(2);
	// Asleep: out of Your turn's rows, behind its footer.
	await expect(
		homeSection(page, "Your turn").getByRole("button", { name: /1 snoozed/ }),
	).toBeVisible();
});

test("as of a cutoff there is only Quick Review", async ({
	page,
	pr,
	agentCrb,
}) => {
	const p = await pr({
		...PR,
		baseDate: "2026-01-01T00:00:00Z",
		files: PR.files.map((c) => ({ ...c, date: "2026-01-02T00:00:00Z" })),
	});
	p.editScenario((s) => {
		const graphql = s.prs[p.number]?.graphql;
		if (!graphql) throw new Error("no graphql");
		graphql.commits = [
			{ commit: { oid: p.head(), committedDate: "2026-01-02T00:00:00Z" } },
		];
	});
	const { url } = await agentCrb({
		configured: false,
		args: ["--as-of", "2026-12-01T00:00:00Z"],
	});
	await page.goto(reviewPage(url, "overview"));
	await expect(
		overviewPage(page).getByText("No analysis for an earlier moment"),
	).toBeVisible();
	await expect(quickReview(page)).toBeVisible();
	for (const name of ["Send Back", "Prepare For Review", "Snooze"]) {
		await expect(pathButton(page, name)).toHaveCount(0);
	}
	await expect(askBox(page)).toHaveCount(0);
});

test("before an analysis: the empty box and the four buttons, each at least 48px tall, with no sideways scroll", async ({
	page,
	pr,
	agentCrb,
	workdir,
	isMobile,
}) => {
	await sized(page, isMobile);
	const { url } = await setup({ pr, agentCrb, workdir }, { analysis: null });
	await page.goto(reviewPage(url, "overview"));
	await expect(composer(page)).toBeVisible();
	const four = [
		pathButton(page, "Send Back"),
		pathButton(page, "Prepare For Review"),
		quickReview(page),
		pathButton(page, "Snooze"),
	];
	await expect(four[0] as Locator).toHaveAttribute("aria-disabled", "true");
	await expect(four[0] as Locator).toContainText("Write asks");
	const boxes = [];
	for (const el of four) {
		await el.scrollIntoViewIfNeeded();
		expect(await tapHeight(el)).toBeGreaterThanOrEqual(48);
		boxes.push(await boxOf(el));
	}
	const lefts = new Set(boxes.map((b) => Math.round(b.x)));
	// One under the other on a phone, side by side on a desktop.
	expect(lefts.size).toBe(isMobile ? 1 : 4);
	const add = askBox(page).getByRole("button", { name: "Add to the list" });
	await add.scrollIntoViewIfNeeded();
	expect(await tapHeight(add)).toBeGreaterThanOrEqual(40);
	expect(await tapWidth(add)).toBeGreaterThanOrEqual(40);
	await expectNoPageOverflow(page);
	await shot(page, "frame2");
	await composer(page).fill("x".repeat(300));
	await composer(page).press("Enter");
	await expect(bubbles(page)).toHaveCount(1);
	await expect(four[0] as Locator).toContainText("1 ask");
	await expectNoPageOverflow(page);
	const remove = bubbles(page).getByRole("button", { name: /^Remove/ });
	expect(await tapHeight(remove)).toBeGreaterThanOrEqual(40);
	expect(await tapWidth(remove)).toBeGreaterThanOrEqual(40);
});
