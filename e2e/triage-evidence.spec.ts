import type { Page } from "@playwright/test";
import type { Analysis, Evidence } from "../src/shared/triage";
import { type Scenario, timelineComment } from "../test/fake-gh/scenario";
import { dimension, evidence, itemId } from "../test/triage";
import { spawnAgent, test } from "./agent-ui";
import {
	expectNoPageOverflow,
	fileSection,
	marksStored,
	openFiles,
	tapHeight,
} from "./files-ui";
import { expect, expectLoadingThen, type Pr, reviewPage } from "./fixtures";
import { png } from "./images";
import { holdApi } from "./layout-shift";
import {
	evidenceItem,
	evidenceSide,
	overviewPage,
	storeAnalysis,
	tile,
	triageOf,
} from "./triage-ui";

void spawnAgent;

/**
 * The evidence of the Overview (CAR-604, step 2, item 6): Valuable and
 * Safe, each item with its sources as chips that open where they come
 * from. Layout: both projects.
 */

const shots = process.env.DESIGN_SHOTS;
async function shot(page: Page, name: string) {
	if (!shots) return;
	await page.evaluate(() => {
		window.scrollTo(0, 0);
		return document.fonts.ready.then(() => {});
	});
	const width = page.viewportSize()?.width ?? 0;
	await page.screenshot({
		path: `${shots}/task-6-${name}-${width}.png`,
		fullPage: true,
	});
}
const sized = async (page: Page, isMobile: boolean) => {
	await page.setViewportSize(
		isMobile ? { width: 360, height: 780 } : { width: 1280, height: 900 },
	);
};

const LONG =
	"src/webhooks/deliveries/retry/schedules/exponential-backoff-with-jitter.table-driven.test.ts";
const CAMO = "https://camo.githubusercontent.com/abc/dash";
const PR = {
	bodyHTML: `<p>Fixes the lost order events support reported.</p><p><img src="${CAMO}" data-canonical-src="https://example.com/dash.png" alt="chart"></p>`,
	timeline: [
		timelineComment({
			login: "maya-k",
			at: "2026-01-02T10:00:00Z",
			text: "Looks right to me",
			id: "IC_kwDOissuecomment1",
		}),
	],
	files: [
		{
			message: "Retry deliveries",
			files: {
				"src/metrics.ts":
					"export const a = 1;\nexport const b = 2;\nexport const c = 3;\n",
				"src/webhooks/delivery.ts": "export const tries = 6;\n",
				[LONG]: "export {};\n",
			},
		},
	],
	overview: {
		title: "Retry failed webhook deliveries with backoff",
		body: "Fixes the lost order events support reported.\n\n![chart](https://example.com/dash.png)",
		statusCheckRollup: [
			{
				__typename: "CheckRun",
				name: "e2e-webhooks",
				status: "COMPLETED",
				conclusion: "SUCCESS",
				detailsUrl: "https://ci.example/e2e",
			},
			{
				__typename: "CheckRun",
				name: "lint",
				status: "COMPLETED",
				conclusion: "FAILURE",
				detailsUrl: "javascript:alert(1)",
			},
		],
	},
};

const FIVE = [
	dimension("blast-radius", 4, { name: "Blast radius" }),
	dimension("monitoring", 3, { name: "Monitoring", headline: "No alert" }),
];
const item = (
	i: number,
	title: string,
	sources: Evidence["sources"],
	more: Partial<Evidence> = {},
) => evidence(i, { title, sources, ...more });

const VALUABLE = [
	item(
		1,
		"Failed deliveries drop from 2.1% to 0.3% in staging",
		[{ artifact: "perf/failure-rate.png", side: "head" }],
		{ details: "Measured over **a week** of staging traffic." },
	),
	item(2, "Fixes the lost order events support reported", [
		{ description: "Fixes the lost order events <b>support</b> reported" },
		{ link: "https://example.com/dash.png" },
	]),
];
const SAFE = [
	item(3, "Every attempt count's delay is tested", [
		{ file: "src/metrics.ts", range: [1, 2] },
		{ file: LONG, range: [12, 58] },
	]),
	item(4, "E2E delivers through an endpoint that fails twice", [
		{ check: "e2e-webhooks" },
		{ check: "lint" },
		{ comment: "IC_kwDOissuecomment1" },
	]),
	item(5, "Retries stop when the flag is off", []),
];
const ANALYSIS: Partial<Analysis> = {
	dimensions: FIVE,
	value: VALUABLE,
	safety: SAFE,
};

/** Attaches the chart as a review artifact the way the upload dialog does. */
async function attach(url: string, path: string, content: Uint8Array) {
	const u = new URL(url);
	const id = /^\/r\/([^/]+)/.exec(u.pathname)?.[1];
	const key = u.searchParams.get("key");
	const form = new FormData();
	form.set("side", "head");
	form.set("path", path);
	form.set("file", new Blob([content as BlobPart]), path.split("/").at(-1));
	const res = await fetch(
		`${u.origin}/api/r/${id}/artifacts${key ? `?${new URLSearchParams({ key })}` : ""}`,
		{ method: "POST", body: form },
	);
	if (!res.ok) throw new Error(`attach answered ${res.status}`);
}

/** Any https image the page loads: a 1×1 PNG, so the tests stay offline. */
async function stubImages(page: Page): Promise<string[]> {
	const body = Buffer.from(png(8, 8, [30, 120, 90, 255]));
	/** Every remote image address the page asked for. */
	const asked: string[] = [];
	await page.route("https://**/*", (route) => {
		asked.push(route.request().url());
		return route.fulfill({ contentType: "image/png", body });
	});
	return asked;
}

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
	prOptions: typeof PR & { scenario?: Partial<Scenario> } = PR,
): Promise<{ p: Pr; url: string; env: NodeJS.ProcessEnv; asked: string[] }> => {
	await sized(page, isMobile);
	const asked = await stubImages(page);
	const p = await pr(prOptions);
	const s = await startCrb();
	const { env } = await sharedCrb.start();
	await attach(s.url, "perf/failure-rate.png", png(40, 20, [200, 60, 80, 255]));
	await storeAnalysis(p, s.url, env, extra);
	return { p, url: s.url, env, asked };
};

test.describe("the evidence of an analysis", () => {
	test("two columns on a desktop, stacked on a phone; chips wrap, a long path breaks, no sideways scroll, every target a finger's", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
	}) => {
		const { url } = await analyzed({ page, pr, startCrb, sharedCrb, isMobile });
		await page.goto(reviewPage(url, "overview"));
		const valuable = evidenceSide(page, "Valuable");
		const safe = evidenceSide(page, "Safe");
		await expect(valuable.getByRole("listitem")).toHaveCount(2);
		await expect(safe.getByRole("listitem")).toHaveCount(3);
		const a = await valuable.boundingBox();
		const b = await safe.boundingBox();
		if (isMobile) {
			expect(b?.y).toBeGreaterThan((a?.y ?? 0) + (a?.height ?? 0) - 1);
			expect(Math.abs((b?.x ?? 0) - (a?.x ?? 1))).toBeLessThan(1);
		} else {
			expect(Math.abs((a?.y ?? 0) - (b?.y ?? 1))).toBeLessThan(1);
			expect(b?.x).toBeGreaterThan((a?.x ?? 0) + (a?.width ?? 0) - 1);
		}
		await expect(
			evidenceItem(page, "Safe", "Retries stop when the flag is off").getByText(
				"No source",
			),
		).toBeVisible();
		// The long path stays inside its card, the page doesn't scroll sideways.
		await expectNoPageOverflow(page);
		const chip = safe.getByRole("link", {
			name: /exponential-backoff.*:12–58/,
		});
		const inside = await chip.evaluate((el) => {
			const card = el.closest("section")?.getBoundingClientRect();
			const at = el.getBoundingClientRect();
			return !!card && at.right <= card.right + 0.5;
		});
		expect(inside).toBe(true);
		for (const target of [
			valuable.getByRole("link", { name: /failure-rate\.png/ }),
			safe.getByRole("link", { name: /^metrics\.ts/ }),
			safe.getByRole("button", { name: /^Details of Every/ }),
			safe.getByRole("button", { name: /^Remove "Every/ }),
			safe.getByRole("button", { name: /^Edit the title of "Every/ }),
		]) {
			await target.evaluate((el) => el.scrollIntoView({ block: "center" }));
			expect(await tapHeight(target)).toBeGreaterThanOrEqual(39.5);
		}
		await tile(page, "Monitoring").click();
		await shot(page, isMobile ? "frame4" : "frame1");
	});

	test("a file's lines open in Files changed on those lines", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
	}) => {
		const { url } = await analyzed({ page, pr, startCrb, sharedCrb, isMobile });
		await page.goto(reviewPage(url, "overview"));
		await evidenceSide(page, "Safe")
			.getByRole("link", { name: /^metrics\.ts:1–2/ })
			.click();
		await expect(page).toHaveURL(/\/files\?/);
		const at = new URL(page.url());
		expect(at.searchParams.get("path")).toBe("src/metrics.ts");
		expect(at.searchParams.get("line")).toBe("1");
		expect(at.searchParams.get("end")).toBe("2");
		await expect(
			page.locator('[data-path="src/metrics.ts"] tr[data-new-no="1"]'),
		).toBeVisible();
		await expect(
			page.locator('[data-path="src/metrics.ts"] tr[data-new-no="2"]'),
		).toBeVisible();
	});

	test("an artifact opens in Files changed, its image shows as a thumbnail", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
	}) => {
		const { url } = await analyzed({ page, pr, startCrb, sharedCrb, isMobile });
		await page.goto(reviewPage(url, "overview"));
		const row = evidenceItem(
			page,
			"Valuable",
			"Failed deliveries drop from 2.1% to 0.3% in staging",
		);
		const thumb = row.getByRole("img", { name: /failure-rate\.png/ });
		await expect(thumb).toBeVisible();
		expect(
			await thumb.evaluate((el: HTMLImageElement) => el.naturalWidth),
		).toBeGreaterThan(0);
		await row.getByRole("link", { name: /failure-rate\.png/ }).click();
		await expect(page).toHaveURL(/\/files\?/);
		await expect(
			page.getByRole("region", {
				name: "Review Artifacts/perf/failure-rate.png",
			}),
		).toBeVisible();
		await expect(
			page
				.getByRole("region", { name: "Review Artifacts/perf/failure-rate.png" })
				.getByRole("button", { name: "Collapse file" }),
		).toBeVisible();
	});

	test("a quote expands as text; a check and a link open in a new tab only over http(s); a comment opens Details", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
	}) => {
		const { url, asked } = await analyzed({
			page,
			pr,
			startCrb,
			sharedCrb,
			isMobile,
		});
		await page.goto(reviewPage(url, "overview"));
		const quote = evidenceItem(
			page,
			"Valuable",
			"Fixes the lost order events support reported",
		);
		const chip = quote.getByRole("button", { name: /description/ });
		await chip.click();
		await expect(
			quote.getByText("Fixes the lost order events <b>support</b> reported"),
		).toBeVisible();
		await expect(quote.locator("b")).toHaveCount(0);
		const link = quote.getByRole("link", { name: /example\.com\/dash\.png/ });
		await expect(link).toHaveAttribute("href", "https://example.com/dash.png");
		await expect(link).toHaveAttribute("target", "_blank");
		// The thumbnail is GitHub's own address for the image, never the PR's.
		const thumb = quote.getByRole("img", { name: /dash\.png/ });
		await expect(thumb).toBeVisible();
		await expect(thumb).toHaveAttribute("src", CAMO);
		expect(asked.filter((u) => u.startsWith("https://example.com"))).toEqual(
			[],
		);
		const checks = evidenceItem(
			page,
			"Safe",
			"E2E delivers through an endpoint that fails twice",
		);
		await expect(
			checks.getByRole("link", { name: /e2e-webhooks/ }),
		).toHaveAttribute("href", "https://ci.example/e2e");
		await expect(
			checks.getByRole("link", { name: /lint/ }),
		).not.toHaveAttribute("href", /./);
		await expect(checks.locator('a[href^="javascript:"]')).toHaveCount(0);
		await checks.getByRole("link", { name: /^comment/ }).click();
		await expect(page).toHaveURL(/\/details/);
	});

	test("Remove takes an item out with Undo, kept over a reload; the keyboard goes on to the next item", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
	}) => {
		const { url } = await analyzed({ page, pr, startCrb, sharedCrb, isMobile });
		await page.goto(reviewPage(url, "overview"));
		const safe = evidenceSide(page, "Safe");
		await safe.getByRole("button", { name: /^Remove "Every attempt/ }).focus();
		await page.keyboard.press("Enter");
		await expect(safe.getByRole("listitem")).toHaveCount(2);
		await expect(
			safe
				.getByRole("listitem", { name: /^E2E delivers/ })
				.getByRole("button", { name: /^Remove/ }),
		).toBeFocused();
		const toast = page.getByTestId("triage-undo-toast");
		await expect(toast).toContainText("Every attempt");
		await page.reload();
		await expect(safe.getByRole("listitem")).toHaveCount(2);
		expect(
			(await triageOf(url)).analysis?.safety.some((e) => e.id === itemId(3)),
		).toBe(false);
		// The toast went with the page: bring the item back by hand.
		await page.reload();
		await safe.getByRole("button", { name: /^Remove "E2E/ }).click();
		await page.getByTestId("triage-undo").click();
		await expect(safe.getByRole("listitem")).toHaveCount(2);
		await expect(
			safe.getByRole("listitem", { name: /^E2E delivers/ }),
		).toBeVisible();
	});

	test("while the triage is read no Valuable or Safe and never Nothing found; an empty side says so once it is in", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
	}) => {
		const { url } = await analyzed(
			{ page, pr, startCrb, sharedCrb, isMobile },
			{ ...ANALYSIS, safety: [] },
		);
		const read = await holdApi(page, /^\/triage$/);
		await page.goto(reviewPage(url, "overview"));
		await expectLoadingThen({
			loading: overviewPage(page).getByText("Loading the triage"),
			empty: [
				overviewPage(page).getByText("Nothing found"),
				evidenceSide(page, "Safe"),
			],
			release: read.release,
			result: evidenceSide(page, "Valuable"),
		});
		await expect(
			evidenceSide(page, "Safe").getByText("Nothing found"),
		).toBeVisible();
		await expect(
			evidenceSide(page, "Valuable").getByText("Nothing found"),
		).toHaveCount(0);
	});

	test("of an earlier push that is no patch set: its file opens in the current diff, marked", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
	}) => {
		const { p, url } = await analyzed(
			{ page, pr, startCrb, sharedCrb, isMobile },
			{ ...ANALYSIS, head: p0() },
		);
		void p;
		await page.goto(reviewPage(url, "overview"));
		const row = evidenceItem(
			page,
			"Safe",
			"Every attempt count's delay is tested",
		);
		await expect(row.getByText("Older push")).toBeVisible();
		await expect(
			row.getByRole("link", { name: /^metrics\.ts:1–2/ }),
		).not.toHaveAttribute("href", /ps=/);
	});

	test("a file the PR doesn't change opens on GitHub at the analyzed head in a new tab", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
	}) => {
		const { p, url } = await analyzed(
			{ page, pr, startCrb, sharedCrb, isMobile },
			{
				...ANALYSIS,
				safety: [
					item(6, "The base file is untouched", [
						{ file: "a.txt", range: [2, 4] },
					]),
				],
			},
		);
		await page.goto(reviewPage(url, "overview"));
		const chip = evidenceItem(
			page,
			"Safe",
			"The base file is untouched",
		).getByRole("link", { name: /^a\.txt:2–4/ });
		await expect(chip).toHaveAttribute(
			"href",
			`https://github.com/${p.ownerRepo}/blob/${p.repo.shas.at(-1)}/a.txt#L2-L4`,
		);
		await expect(chip).toHaveAttribute("target", "_blank");
	});

	test("a source of an earlier patch set opens that patch set's lines, not the comparison last viewed", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
	}) => {
		test.setTimeout(120_000);
		await sized(page, isMobile);
		await stubImages(page);
		const p = await pr(PR);
		const first = p.repo.shas.at(-1) ?? "";
		const s = await startCrb();
		const { env } = await sharedCrb.start();
		// Patch set 1 on the first head, then a push that moves metrics.ts's
		// first line down, and patch set 2 on it.
		await openFiles(page, s.url);
		await fileSection(page, "src/webhooks/delivery.ts")
			.getByRole("button", { name: "Mark remaining reviewed" })
			.click();
		await marksStored(page);
		p.moveHead({
			message: "Insert lines",
			files: {
				"src/metrics.ts":
					"export const x = 0;\nexport const y = 0;\nexport const a = 1;\nexport const b = 2;\nexport const c = 3;\n",
			},
		});
		await page.reload();
		await page
			.getByRole("status")
			.getByRole("button", { name: "View" })
			.click();
		await fileSection(page, "src/metrics.ts")
			.getByRole("button", { name: "Mark remaining reviewed" })
			.click();
		await marksStored(page);
		await page.reload();
		await storeAnalysis(p, s.url, env, {
			...ANALYSIS,
			head: first,
			safety: [
				item(7, "Numbers of the earlier push", [
					{ file: "src/metrics.ts", range: [1, 1] },
				]),
			],
		});
		await page.goto(reviewPage(s.url, "overview"));
		const chip = evidenceItem(
			page,
			"Safe",
			"Numbers of the earlier push",
		).getByRole("link", { name: /^metrics\.ts:1/ });
		await expect(chip).toHaveAttribute("href", /ps=1/);
		await chip.click();
		await expect(page).toHaveURL(/\/files\?/);
		expect(new URL(page.url()).searchParams.get("ps")).toBe("1");
		// Line 1 of patch set 1, not of the head that moved it down.
		await expect(
			page.locator('[data-path="src/metrics.ts"] tr[data-new-no="1"]'),
		).toContainText("export const a = 1;");
	});

	test("pending, then in: the chips keep their place and their size, the thumbnail's slot is there from the start; a failed read says why", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
	}) => {
		const { url } = await analyzed({ page, pr, startCrb, sharedCrb, isMobile });
		const held = await holdApi(page, /^\/artifacts/);
		await page.goto(reviewPage(url, "overview"));
		const row = evidenceItem(
			page,
			"Valuable",
			"Failed deliveries drop from 2.1% to 0.3% in staging",
		);
		const chip = row.getByRole("link", { name: /failure-rate\.png/ });
		await expect(chip).toHaveAttribute("aria-busy", "true");
		const slot = row.getByTestId("thumb-slot");
		await expect(slot).toBeVisible();
		const before = await row.boundingBox();
		const slotBefore = await slot.boundingBox();
		await chip.focus();
		await held.release();
		await expect(chip).not.toHaveAttribute("aria-busy", "true");
		await expect(chip).toHaveAttribute("href", /\/files\?/);
		await expect(chip).toBeFocused();
		await expect(slot.getByRole("img")).toBeVisible();
		const after = await row.boundingBox();
		const slotAfter = await slot.boundingBox();
		expect(slotAfter?.width).toBe(slotBefore?.width);
		expect(slotAfter?.height).toBe(slotBefore?.height);
		expect(after?.height).toBe(before?.height);
	});

	test("a read that failed is its own state with the reason, not an empty one", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
		expectConsoleError,
	}) => {
		expectConsoleError(/Failed to load resource/);
		const { url } = await analyzed({ page, pr, startCrb, sharedCrb, isMobile });
		await page.route(
			(u) => /\/artifacts(\?|$)/.test(u.pathname + u.search),
			(route) =>
				route.request().method() === "GET"
					? route.fulfill({
							status: 500,
							contentType: "application/json",
							body: JSON.stringify({ error: "Artifacts are down" }),
						})
					: route.continue(),
		);
		await page.goto(reviewPage(url, "overview"));
		const chip = evidenceItem(
			page,
			"Valuable",
			"Failed deliveries drop from 2.1% to 0.3% in staging",
		).getByRole("link", { name: /failure-rate\.png/ });
		await expect(chip).toHaveAttribute("data-state", "failed");
		await expect(chip).not.toHaveAttribute("href", /./);
		await chip.focus();
		await expect(
			page
				.getByRole("tooltip", { includeHidden: true })
				.filter({ hasText: "Artifacts are down" }),
		).toBeVisible();
	});

	test("one chip pending and one failed, in a third column of the same card", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
		expectConsoleError,
	}) => {
		expectConsoleError(/Failed to load resource/);
		const { url } = await analyzed({ page, pr, startCrb, sharedCrb, isMobile });
		await page.route(
			(u) => /\/artifacts(\?|$)/.test(u.pathname + u.search),
			(route) =>
				route.fulfill({
					status: 500,
					contentType: "application/json",
					body: JSON.stringify({ error: "Artifacts are down" }),
				}),
		);
		await holdApi(page, /^\/review$/);
		await page.goto(reviewPage(url, "overview"));
		await expect(
			evidenceSide(page, "Valuable").locator('a[data-state="failed"]'),
		).toBeVisible();
		await expect(
			evidenceSide(page, "Safe").locator('a[data-state="pending"]').first(),
		).toBeVisible();
		await shot(page, "states");
	});

	test("a check turned red since the first read: Refresh and the chip agrees with the header", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
	}) => {
		const passing = {
			__typename: "CheckRun",
			name: "e2e-webhooks",
			status: "COMPLETED",
			conclusion: "SUCCESS",
			detailsUrl: "https://ci.example/e2e",
		};
		const { p, url } = await analyzed(
			{ page, pr, startCrb, sharedCrb, isMobile },
			{
				...ANALYSIS,
				safety: [item(8, "CI is green", [{ check: "e2e-webhooks" }])],
			},
			{
				...PR,
				overview: { ...PR.overview, statusCheckRollup: [passing] },
			},
		);
		await page.goto(reviewPage(url, "overview"));
		const chip = evidenceItem(page, "Safe", "CI is green").getByRole("link", {
			name: /e2e-webhooks/,
		});
		await expect(chip).toHaveAttribute("data-status", "passing");
		await expect(
			overviewPage(page).getByText("1 passing").first(),
		).toBeVisible();
		p.editScenario((scenario) => {
			const view = scenario.prs?.[p.number]?.view as {
				statusCheckRollup: { conclusion: string }[];
			};
			for (const check of view.statusCheckRollup) check.conclusion = "FAILURE";
		});
		await page.getByRole("button", { name: /^Refresh/ }).click();
		await expect(
			overviewPage(page).getByText("1 failing").first(),
		).toBeVisible();
		await expect(chip).toHaveAttribute("data-status", "failing");
	});

	test("a first overview read that failed, then Refresh: the header and the chips are both right", async ({
		page,
		pr,
		startCrb,
		sharedCrb,
		isMobile,
		expectConsoleError,
	}) => {
		expectConsoleError(/Failed to load resource/);
		const passing = {
			__typename: "CheckRun",
			name: "e2e-webhooks",
			status: "COMPLETED",
			conclusion: "SUCCESS",
			detailsUrl: "https://ci.example/e2e",
		};
		const { p, url } = await analyzed(
			{ page, pr, startCrb, sharedCrb, isMobile },
			{
				...ANALYSIS,
				safety: [item(9, "CI is green", [{ check: "e2e-webhooks" }])],
			},
			{
				...PR,
				overview: { ...PR.overview, statusCheckRollup: [passing] },
				scenario: { failGraphql: "query PrOverview(" },
			},
		);
		await page.goto(reviewPage(url, "overview"));
		const chip = evidenceItem(page, "Safe", "CI is green").getByRole("link", {
			name: /e2e-webhooks/,
		});
		await expect(chip).toHaveAttribute("data-state", "failed");
		// GitHub answers again.
		p.editScenario((scenario) => {
			delete scenario.failGraphql;
		});
		await page.getByRole("button", { name: /^Refresh/ }).click();
		await expect(
			overviewPage(page).getByText("1 passing").first(),
		).toBeVisible();
		await expect(chip).toHaveAttribute("data-status", "passing");
		await expect(chip).toHaveAttribute("data-state", "ready");
	});
});

/** Stand-in for an earlier head: a commit the PR no longer has. */
function p0(): string {
	return "1".repeat(40);
}
