import { join } from "node:path";
import type { Locator, Page, Route } from "@playwright/test";
import { newEvent } from "../src/server/review/events";
import { RefStore } from "../src/server/review/refStore";
import { TriageStore } from "../src/server/triage/store";
import { DEFAULT_ANALYSIS_PROMPT } from "../src/shared/triage";
import { release, reviewThread, threadComment } from "../test/fake-gh/scenario";
import { analysis } from "../test/triage";
import { chip, reviewDrawer, test } from "./agent-ui";
import { expectNoPageOverflow, tapHeight, tapWidth } from "./files-ui";
import {
	type Crb,
	expect,
	expectLoadingThen,
	type Pr,
	reviewPage,
} from "./fixtures";
import { holdApi } from "./layout-shift";

/*
 * The triage Overview (CAR-604): where `/r/<id>` lands, and the review's
 * tabs. Layout: both projects.
 */

const shots = process.env.DESIGN_SHOTS;
/** The top of the screen: the header, or its row once docked. */
async function shotHeader(page: Page, name: string, isMobile: boolean) {
	if (!shots) return;
	const width = page.viewportSize()?.width ?? 0;
	await page.screenshot({
		path: `${shots}/${name}-${isMobile ? "phone" : "desktop"}.png`,
		clip: { x: 0, y: 0, width, height: 150 },
	});
}

const tabs = (page: Page) =>
	page.getByRole("navigation", { name: "PR pages" }).getByRole("link");
const tab = (page: Page, name: string) =>
	page
		.getByRole("navigation", { name: "PR pages" })
		.getByRole("link", { name, exact: true });
const path = (page: Page) => new URL(page.url()).pathname;
/** The path of the review at `url`. */
const review = (url: string) => new URL(url).pathname;

/** As many threads as every list shows unfolded; the last is below the fold. */
const threads = Array.from({ length: 5 }, (_, i) =>
	reviewThread({ path: `src/f${i}.ts`, line: 3 }, [
		threadComment({ login: "rev1", text: `Question ${i}` }),
	]),
);

test("a new review lands on the Overview, and Back leaves the review", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr();
	const s = await startCrb();
	const home = new URL(s.url);
	home.pathname = "/";
	await page.goto(home.href);
	await expect(page).toHaveURL((url) => url.pathname === "/");
	await page.goto(s.url);
	await expect.poll(() => path(page)).toBe(`${review(s.url)}/overview`);
	await expect(tab(page, "Overview")).toHaveAttribute("aria-current", "page");
	await expect(page.locator('[data-page="/overview"]')).toHaveCount(1);
	await page.goBack();
	await expect(page).toHaveURL((url) => url.pathname === "/");
});

test("while the landing is read: one page spinner, under the PR's header", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr();
	const s = await startCrb();
	const held: Route[] = [];
	await page.route(
		(url) => /^\/api\/r\/[^/]+\/triage\/landing$/.test(url.pathname),
		(route) => {
			held.push(route);
		},
	);
	await page.goto(s.url);
	await expect(page.getByTestId("header-title")).toBeVisible();
	await expectLoadingThen({
		// Strict: a second spinner fails it.
		loading: page.getByRole("status", { name: "Loading the page" }),
		empty: [page.locator("[data-page]")],
		release: async () => {
			expect(path(page)).toBe(review(s.url));
			await expect.poll(() => held.length).toBe(1);
			for (const r of held) await r.continue();
		},
		result: page.locator('[aria-current="page"]', { hasText: "Overview" }),
	});
	expect(path(page)).toBe(`${review(s.url)}/overview`);
});

test("an old thread link opens the card on Details", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr({ threads });
	const s = await startCrb();
	// The Final Verdict's row links to the card: its thread's id, in the
	// address such links had when the threads were at `/r/<id>`.
	await page.goto(reviewPage(s.url, "verdict"));
	const row = page
		.locator('[data-kind="thread"]')
		.getByRole("link", { name: /src\/f4\.ts/ });
	const to = new URL((await row.getAttribute("href")) ?? "", s.url);
	expect(to.pathname).toBe(`${review(s.url)}/details`);
	const link = new URL(s.url);
	link.searchParams.set("thread", to.searchParams.get("thread") ?? "");
	await page.goto(link.href);
	const card = page.getByTestId("thread").filter({ hasText: "Question 4" });
	await expect(card).toBeFocused();
	await expect(card).toBeInViewport();
	expect(path(page)).toBe(`${review(s.url)}/details`);
	await expect(tab(page, "Details")).toHaveAttribute("aria-current", "page");
});

/** The PR of the Overview's own tests: red CI, a conflict, open threads. */
const TITLE =
	"Retry failed webhook deliveries with exponential backoff instead of dropping them, behind the webhook-retries flag";
const PR = {
	files: [
		{
			message: "Retry deliveries",
			files: {
				"a.txt": "1\n2\n3\n",
				"src/webhooks/delivery.ts": "export const tries = 6;\n",
			},
		},
	],
	overview: {
		title: TITLE,
		headRefName:
			"feature/webhooks/retry-failed-deliveries-with-exponential-backoff-and-a-cutoff",
		mergeable: "CONFLICTING",
		statusCheckRollup: [
			{
				__typename: "CheckRun",
				name: "e2e-webhooks",
				status: "COMPLETED",
				conclusion: "FAILURE",
				detailsUrl: "https://ci.example/e2e",
			},
			{
				__typename: "CheckRun",
				name: "unit",
				status: "COMPLETED",
				conclusion: "SUCCESS",
				detailsUrl: "https://ci.example/unit",
			},
		],
	},
	threads: threads.slice(0, 2),
};
const SIZE = /^2 files \+\d+ \u2212\d+$/;

const overviewPage = (page: Page) =>
	page.getByRole("region", { name: "Overview", exact: true });
const statusRow = (page: Page) =>
	overviewPage(page).getByRole("list", { name: "Status" });
const quickReview = (page: Page) =>
	overviewPage(page).getByRole("link", { name: /^Quick Review/ });

/** An analysis of the PR's head in the review's triage ref, as the agent's tool stores one. */
async function storeAnalysis(p: Pr, s: Crb, env: NodeJS.ProcessEnv) {
	const [owner = "", repo = ""] = p.ownerRepo.toLowerCase().split("/");
	const cache = env.XDG_CACHE_HOME as string;
	const store = new TriageStore(
		new RefStore(join(cache, "carbonless", "repos", owner, `${repo}.git`)),
		new URL(s.url).pathname.split("/")[2] ?? "",
		"octo-cat",
	);
	const [base = ""] = p.repo.shas;
	const payload = {
		...analysis(p.repo.shas.at(-1) ?? "", { base }),
		agent: { name: "claude", version: "1.0.0" },
	};
	await store.append((events) => {
		// The reviewer's own ref: the path they chose is in it.
		expect(events).toHaveLength(1);
		const event = newEvent("triage-set", "octo-cat", payload, "ai");
		return { summary: "crb: triage analysis", events: [event] };
	});
}

const notTriaged = (page: Page) =>
	overviewPage(page).getByRole("heading", { name: "PR not yet triaged" });
const triageButton = (page: Page) =>
	overviewPage(page).getByRole("button", { name: "Triage", exact: true });

/** The whole window, as the reviewer sees it. */
async function shotPage(page: Page, name: string, isMobile: boolean) {
	if (!shots) return;
	await page.screenshot({
		path: `${shots}/${name}-${isMobile ? "phone" : "desktop"}.png`,
	});
}

/** The paths the page asks the server to record from now on. */
function recordedPaths(page: Page): unknown[] {
	const sent: unknown[] = [];
	page.on("request", (r) => {
		if (r.method() === "POST" && r.url().includes("/triage/path")) {
			sent.push(r.postDataJSON());
		}
	});
	return sent;
}

test("the Overview: the header, the status row and Quick Review, down to 360px", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	await pr(PR);
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "overview"));
	await expect(
		overviewPage(page).getByRole("heading", { name: TITLE }),
	).toBeVisible();
	const row = statusRow(page);
	await expect(row.getByText("1 failing")).toBeVisible();
	await expect(row.getByText("Conflicts")).toBeVisible();
	const unresolved = row.getByRole("link", { name: "2 unresolved threads" });
	await expect(unresolved).toBeVisible();
	// On a phone, the icon and the number.
	await expect(unresolved).toHaveText(isMobile ? "2" : "2 unresolved", {
		useInnerText: true,
	});
	await expect(row.getByRole("img", { name: SIZE })).toBeVisible();
	const quick = quickReview(page);
	await expect(quick.getByRole("img", { name: SIZE })).toBeVisible();
	await expect(notTriaged(page)).toBeVisible();
	await expectNoPageOverflow(page);
	await shotPage(page, "overview", isMobile);
	expect(await tapHeight(unresolved)).toBeGreaterThanOrEqual(40);
	const box = await quick.boundingBox();
	expect(box?.height).toBeGreaterThanOrEqual(64);
	const pageBox = await overviewPage(page).boundingBox();
	if (isMobile) expect(box?.width).toBe(pageBox?.width);
	await row.getByRole("button", { name: "1 failing" }).click();
	await expect(
		overviewPage(page).getByRole("link", { name: "e2e-webhooks" }),
	).toHaveAttribute("href", "https://ci.example/e2e");
	await expectNoPageOverflow(page);
	// A long title leaves it below a phone's fold.
	await triageButton(page).scrollIntoViewIfNeeded();
	expect(await tapHeight(triageButton(page))).toBeGreaterThanOrEqual(40);
});

test("the Overview while GitHub is read, then while the files are: skeletons, never none", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	await pr(PR);
	const s = await startCrb();
	const overview = await holdApi(page, /^\/overview$/);
	const threadReads = await holdApi(page, /^\/threads$/);
	const files = await holdApi(page, /^\/review$/);
	await page.goto(reviewPage(s.url, "overview"));
	const none = overviewPage(page).getByText(
		/\b0 files|No files|0 unresolved|No unresolved|No checks/,
	);
	await expect(quickReview(page)).toBeVisible();
	const button = await quickReview(page).boundingBox();
	await shotPage(page, "overview-loading", isMobile);
	await expectLoadingThen({
		loading: overviewPage(page).getByText("Loading the PR from GitHub…"),
		empty: [none],
		release: overview.release,
		result: statusRow(page),
	});
	await shotPage(page, "overview-loading-size", isMobile);
	await expectLoadingThen({
		loading: statusRow(page).getByText("Loading the threads"),
		empty: [none],
		release: threadReads.release,
		result: statusRow(page).getByRole("link", { name: "2 unresolved threads" }),
	});
	await expectLoadingThen({
		loading: overviewPage(page).getByText("Loading the size").first(),
		empty: [none],
		release: files.release,
		result: quickReview(page).getByRole("img", { name: SIZE }),
	});
	// The size came in the skeleton's place: the button is as it was.
	const after = await quickReview(page).boundingBox();
	expect([after?.width, after?.height]).toEqual([
		button?.width,
		button?.height,
	]);
});

/** A PR of ordinary length: nothing in its header wraps on a desktop. */
const SHORT = {
	overview: {
		title: "Retry failed deliveries",
		headRefName: "webhook-retries",
		statusCheckRollup: [
			{
				__typename: "CheckRun",
				name: "unit",
				status: "COMPLETED",
				conclusion: "SUCCESS",
				detailsUrl: "https://ci.example/unit",
			},
		],
	},
};

for (const [length, options] of [
	["long", PR],
	["short", SHORT],
] as const) {
	test(`Quick Review stays where it is as the PR loads (a ${length} title and branch)`, async ({
		page,
		pr,
		startCrb,
		isMobile,
	}) => {
		if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
		await pr(options);
		const s = await startCrb();
		const reads = [
			await holdApi(page, /^\/triage$/),
			await holdApi(page, /^\/overview$/),
			await holdApi(page, /^\/threads$/),
			await holdApi(page, /^\/review$/),
		];
		await page.goto(reviewPage(s.url, "overview"));
		await expect(
			overviewPage(page).getByText("Loading the PR from GitHub…"),
		).toBeVisible();
		await expect(page.getByTestId("header-title")).toBeVisible();
		await page.evaluate(() => document.fonts.ready.then(() => {}));
		const top = async () => (await quickReview(page).boundingBox())?.y;
		const before = await top();
		await expect(
			overviewPage(page).getByText("Loading the triage"),
		).toBeAttached();
		const loaded = [
			notTriaged(page),
			statusRow(page),
			statusRow(page).getByRole("link", { name: /unresolved/ }),
			quickReview(page).getByRole("img", { name: /file/ }),
		];
		for (const [i, read] of reads.entries()) {
			await read.release();
			await expect(loaded[i] as Locator).toBeVisible();
			expect(await top()).toBe(before);
		}
	});
}

test("Quick Review lands on Files changed, and the review reopens there", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(PR);
	const s = await startCrb();
	await page.goto(s.url);
	await expect.poll(() => path(page)).toBe(`${review(s.url)}/overview`);
	const sent = recordedPaths(page);
	const recorded = page.waitForResponse((r) =>
		r.url().includes("/triage/path"),
	);
	await quickReview(page).click();
	await expect(tab(page, "Files changed")).toHaveAttribute(
		"aria-current",
		"page",
	);
	expect(path(page)).toBe(`${review(s.url)}/files`);
	expect((await recorded).status()).toBe(204);
	expect(sent).toEqual([{ head: p.repo.shas.at(-1), path: "quick" }]);
	await page.goto(s.url);
	await expect(page.locator("[data-file-index]").first()).toBeVisible();
	expect(path(page)).toBe(`${review(s.url)}/files`);
});

test("reopening with an analysis: Files changed opens while the open waits, and the Overview shows its skeleton, never not yet triaged", async ({
	page,
	pr,
	startCrb,
	sharedCrb,
}) => {
	const p = await pr(PR);
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "overview"));
	const recorded = page.waitForResponse((r) =>
		r.url().includes("/triage/path"),
	);
	await quickReview(page).click();
	expect((await recorded).status()).toBe(204);
	await expect(page.locator("[data-file-index]").first()).toBeVisible();
	await storeAnalysis(p, s, (await sharedCrb.start()).env);
	// Away from the review, then every session closed, as a restart would: the
	// next read reopens it, its PR read held.
	const home = new URL(s.url);
	home.pathname = "/";
	await page.goto(home.href);
	await sharedCrb.reset();
	p.editScenario((sc) => {
		sc.hold = ["prView"];
	});
	await page.goto(s.url);
	await expect.poll(() => path(page)).toBe(`${review(s.url)}/files`);
	await expect(tab(page, "Files changed")).toHaveAttribute(
		"aria-current",
		"page",
	);
	await expect(page.locator("[data-file-index]")).toHaveCount(0);
	const answer = page.waitForResponse((r) => /\/triage$/.test(r.url()));
	await tab(page, "Overview").click();
	const loading = page.getByText("Loading the triage");
	await expectLoadingThen({
		loading,
		empty: [notTriaged(page)],
		release: () => release(p.scenarioPath, "prView"),
		result: quickReview(page).getByRole("img"),
	});
	expect(await (await answer).json()).toMatchObject({
		landing: "files",
		analysis: { older: false, summary: { value: "Adds a thing." } },
	});
	await expect(loading).toHaveCount(0);
});

test("a Quick Review the server refuses still opens Files changed, saying so", async ({
	page,
	pr,
	startCrb,
	isMobile,
	expectConsoleError,
}) => {
	expectConsoleError(/status of 500/);
	await pr(PR);
	const s = await startCrb();
	await page.route(
		(url) => url.pathname.endsWith("/triage/path"),
		(route) => route.fulfill({ status: 500, json: { error: "git failed" } }),
	);
	await page.goto(reviewPage(s.url, "overview"));
	await quickReview(page).click();
	await expect(tab(page, "Files changed")).toHaveAttribute(
		"aria-current",
		"page",
	);
	const toast = page.getByTestId("quick-review-failed");
	await expect(toast).toBeVisible();
	await expect(toast).toContainText("git failed");
	await expect(page.locator("[data-file-index]").first()).toBeVisible();
	await shotPage(page, "quick-review-failed", isMobile);
	await toast.getByRole("button", { name: "Dismiss" }).click();
	await expect(toast).toHaveCount(0);
	await page.goto(s.url);
	await expect(
		quickReview(page).getByRole("img", { name: SIZE }),
	).toBeVisible();
	expect(path(page)).toBe(`${review(s.url)}/overview`);
});

test("a review pinned on a head: Quick Review opens Files changed and records nothing", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr(PR);
	const reviewed = p.repo.shas.at(-1) ?? "";
	p.editScenario((s) => {
		const graphql = s.prs[p.number]?.graphql;
		if (!graphql) throw new Error("no graphql");
		graphql.reviews = [
			{
				author: { login: "Octo_Cat", __typename: "User" },
				state: "CHANGES_REQUESTED",
				submittedAt: "2026-01-02T00:00:00Z",
				commit: { oid: reviewed },
			},
		];
	});
	const s = await startCrb(undefined, ["--head", "reviewed"]);
	const sent = recordedPaths(page);
	await page.goto(reviewPage(s.url, "overview"));
	await expect(quickReview(page).getByRole("img")).toBeVisible();
	await quickReview(page).click();
	await expect(tab(page, "Files changed")).toHaveAttribute(
		"aria-current",
		"page",
	);
	await expect(page.locator("[data-file-index]").first()).toBeVisible();
	expect(sent).toEqual([]);
	await expect(page.getByTestId("quick-review-failed")).toHaveCount(0);
});

test("the unresolved chip opens Details", async ({ page, pr, startCrb }) => {
	await pr(PR);
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "overview"));
	await statusRow(page)
		.getByRole("link", { name: "2 unresolved threads" })
		.click();
	await expect.poll(() => path(page)).toBe(`${review(s.url)}/details`);
	await expect(page.getByTestId("thread")).toHaveCount(2);
});

test.describe("with an agent", () => {
	// Its own crb serve: the agent's config and its fake ACP env.
	test.use({ crbServer: "own" });

	test("Triage opens the conversation with the request in its box, the setup over it with no agent; nothing is sent, and typed text stays", async ({
		page,
		pr,
		agentCrb,
		isMobile,
	}) => {
		if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
		const p = await pr(PR);
		const s = await agentCrb({ spawn: false });
		const sent: string[] = [];
		page.on("request", (r) => {
			if (r.method() !== "GET" && /\/(agent|triage)\b/.test(r.url())) {
				sent.push(`${r.method()} ${r.url()}`);
			}
		});
		const ask = DEFAULT_ANALYSIS_PROMPT;
		const setup = page.getByRole("dialog", { name: "Setup Review Agent" });
		const box = page.locator('textarea[aria-label="Ask agent"]');
		await page.goto(reviewPage(s.url, "overview"));
		await triageButton(page).click();
		await expect(setup).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(setup).toBeHidden();
		await expect(reviewDrawer(page)).toBeVisible();
		await expect(box).toHaveValue(ask);
		await expect(box).toBeFocused();
		await shotPage(page, "triage-ask", isMobile);
		await box.fill("Look at the retries");
		await reviewDrawer(page).getByRole("button", { name: "Close" }).click();
		await expect(reviewDrawer(page)).toBeHidden();
		await triageButton(page).click();
		await expect(setup).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(box).toHaveValue(`Look at the retries\n${ask}`);
		expect(sent).toEqual([]);
		expect(p.ghLog()).not.toMatch(/mutation|-X (POST|PATCH|PUT|DELETE)/);
	});

	test("the tabs: Overview, Details, Files changed, Final Verdict", async ({
		page,
		pr,
		agentCrb,
		isMobile,
	}) => {
		if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
		await pr({ threads });
		const s = await agentCrb();
		await page.goto(reviewPage(s.url, "details"));
		await expect(page.getByTestId("thread")).toHaveCount(threads.length);
		await expect(chip(page)).toHaveAttribute("data-state", "ready");
		const names = ["Overview", "Details", "Files changed", "Final Verdict"];
		await expect(tabs(page)).toHaveCount(names.length);
		for (const [i, name] of names.entries()) {
			await expect(tabs(page).nth(i)).toHaveAccessibleName(name);
		}
		await expectNoPageOverflow(page);
		await shotHeader(page, "tabs-top", isMobile);
		// Scrolled: the row sticks, the agent chip docked at its right end.
		const row = page.getByTestId("app-header-row");
		const dock = async () => {
			await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
			await expect(row.locator(chip(page))).toBeVisible();
			await expect(page.getByTestId("compact-home-link")).not.toHaveAttribute(
				"inert",
			);
		};
		await dock();
		await expect.poll(async () => (await row.boundingBox())?.y).toBe(0);
		await shotHeader(page, "tabs-docked", isMobile);
		// On a phone all but the Overview are icons, named in a tooltip; on a
		// desktop their labels show, with no tooltip.
		await expect(tab(page, "Overview").getByText("Overview")).toBeVisible();
		for (const [name, icon] of [
			["Details", "info"],
			["Files changed", "file-diff"],
			["Final Verdict", "law"],
		] as const) {
			const label = tab(page, name).getByText(name, { exact: true });
			const tip = page
				.locator("[role=tooltip]")
				.filter({ hasText: new RegExp(`^${name}$`) });
			await expect(label).toBeVisible({ visible: !isMobile });
			await expect(tab(page, name).locator(`svg.octicon-${icon}`)).toBeVisible({
				visible: isMobile,
			});
			await expect(tip).toHaveCount(isMobile ? 1 : 0);
			if (!isMobile) continue;
			await page.keyboard.press("Shift");
			await tab(page, name).focus();
			await expect(tip).toBeVisible();
			await expect(tab(page, name)).toHaveAccessibleName(name);
		}
		// Each opens its own address.
		for (const [name, at] of [
			["Overview", "overview"],
			["Files changed", "files"],
			["Final Verdict", "verdict"],
			["Details", "details"],
		] as const) {
			await tab(page, name).click();
			await expect.poll(() => path(page)).toBe(`${review(s.url)}/${at}`);
			await expect(tab(page, name)).toHaveAttribute("aria-current", "page");
			// The Overview's label is the row's only one, bolder while current:
			// the row at its widest.
			if (!isMobile || name !== "Overview") continue;
			// Docked, at both sides of the width where the row tightens (388px):
			// it fits, and every control is a whole tap target. Two are narrower
			// than 40px, for want of room: Refresh (36px), and the mark below
			// 388px (32px). A low window, so even a short page scrolls until the
			// chip docks.
			for (const width of [387, 388, 360]) {
				await page.setViewportSize({ width, height: 200 });
				await dock();
				await expectNoPageOverflow(page);
				const button = (label: string) =>
					row.getByRole("button", { name: label, exact: true });
				const controls: [string, Locator, number][] = [
					[
						"Home",
						page.getByTestId("compact-home-link"),
						width < 388 ? 32 : 40,
					],
					...names.map((n): [string, Locator, number] => [n, tab(page, n), 40]),
					["Find in PR", button("Find in PR"), 40],
					["Refresh", button("Refresh"), 36],
					["Settings", button("Settings"), 40],
					["the agent chip", chip(page), 40],
				];
				for (const [what, el, wide] of controls) {
					const said = `${what} at ${width}px`;
					expect(await tapWidth(el), said).toBeGreaterThanOrEqual(wide);
					expect(await tapHeight(el), said).toBeGreaterThanOrEqual(40);
				}
			}
		}
	});
});

// The tabs are icons until their words fit (the app's WIDE, 768px), on every
// page, at the top and docked beside the agent chip (CAR-604 CI: the page
// scrolled sideways at 640-676px, where the words didn't fit yet). The row
// is shared, so the tabs are read on one page; the overflow on all four.
test("the tabs show icons until the words fit, with no sideways scroll from 360 to 800px, docked or not", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	test.skip(isMobile, "sets its own widths");
	await pr();
	const s = await startCrb();
	const widths = [360, 388, 639, 640, 676, 767, 768, 800];
	const icons = {
		Details: "info",
		"Files changed": "file-diff",
		"Final Verdict": "law",
	};
	/** What is wrong with the header now, read in one go: [] when nothing. */
	const problems = (args: {
		docked: boolean;
		words: boolean;
		tabs: boolean;
		icons: Record<string, string>;
	}) =>
		page.evaluate(({ docked, words, tabs, icons }) => {
			const out: string[] = [];
			const root = document.documentElement;
			if (root.scrollWidth > root.clientWidth)
				out.push("page scrolls sideways");
			const row = document.querySelector('[data-testid="app-header-row"]');
			if (docked && !row?.querySelector('[data-testid="agent-chip"]')) {
				out.push("the chip isn't docked in the row");
			}
			if (!tabs) return out;
			const shown = (el: Element | null | undefined) => {
				const b = el?.getBoundingClientRect();
				return !!b && b.width > 0 && b.height > 0;
			};
			const nav = document.querySelector('nav[aria-label="PR pages"]');
			for (const [name, icon] of Object.entries(icons)) {
				const link = [...(nav?.querySelectorAll("a") ?? [])].find(
					(a) =>
						a.getAttribute("aria-label") === name || a.textContent === name,
				);
				const word = [...(link?.querySelectorAll("span") ?? [])].find(
					(x) => x.textContent === name,
				);
				if (shown(word) !== words) out.push(`${name}: word ${shown(word)}`);
				if (shown(link?.querySelector(`svg.octicon-${icon}`)) === words) {
					out.push(`${name}: icon ${!words}`);
				}
				if (link?.getAttribute("aria-label") !== name)
					out.push(`${name}: name`);
			}
			return out;
		}, args);
	for (const at of ["overview", "details", "files", "verdict"]) {
		await page.goto(reviewPage(s.url, at));
		await expect(tabs(page)).toHaveCount(4);
		for (const width of widths) {
			// A low window, so even a short page scrolls until the chip docks.
			await page.setViewportSize({ width, height: 200 });
			for (const docked of [false, true]) {
				await page.evaluate((to) => {
					window.scrollTo(0, to ? document.body.scrollHeight : 0);
				}, docked);
				// Settled: the layout answers the resize and the scroll.
				await expect
					.poll(
						() =>
							problems({
								docked,
								words: width >= 768,
								tabs: at === "details",
								icons,
							}),
						{
							message: `${at} at ${width}px${docked ? " docked" : ""}`,
						},
					)
					.toEqual([]);
			}
		}
	}
});
