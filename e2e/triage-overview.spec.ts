import type { Page, Route } from "@playwright/test";
import { reviewThread, threadComment } from "../test/fake-gh/scenario";
import { chip, test } from "./agent-ui";
import { expectNoPageOverflow, tapHeight, tapWidth } from "./files-ui";
import { expect, expectLoadingThen, reviewPage } from "./fixtures";

/*
 * The triage Overview (CAR-604): where `/r/<id>` lands, and the review's
 * tabs. Layout: both projects.
 */

const shots = process.env.DESIGN_SHOTS;
async function shot(page: Page, name: string, isMobile: boolean) {
	if (!shots) return;
	await page.screenshot({
		path: `${shots}/${name}-${isMobile ? "phone" : "desktop"}.png`,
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
		(url) => /^\/api\/r\/[^/]+\/triage$/.test(url.pathname),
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

test.describe("with an agent", () => {
	// Its own crb serve: the agent's config and its fake ACP env.
	test.use({ crbServer: "own" });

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
		await shot(page, "tabs-top", isMobile);
		await expectNoPageOverflow(page);
		// Scrolled: the row sticks, the agent chip docked at its right end.
		await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
		const row = page.getByTestId("app-header-row");
		await expect(row.locator(chip(page))).toBeVisible();
		await expectNoPageOverflow(page);
		await shot(page, "tabs-docked", isMobile);
		const details = tab(page, "Details");
		if (isMobile) {
			// An icon alone, its name in a tooltip.
			await expect(details.getByText("Details")).toBeHidden();
			await expect(details.locator("svg.octicon-info")).toBeVisible();
			// Nothing overlaps: each control is a whole tap target.
			for (const el of [...(await tabs(page).all()), chip(page)]) {
				expect(await tapHeight(el)).toBeGreaterThanOrEqual(40);
				expect(await tapWidth(el)).toBeGreaterThanOrEqual(40);
			}
			for (const name of ["Find in PR", "Refresh", "Settings"]) {
				const button = row.getByRole("button", { name, exact: true });
				expect(await tapHeight(button)).toBeGreaterThanOrEqual(40);
			}
			await page.keyboard.press("Tab");
			await details.focus();
			await expect(
				page.locator("[role=tooltip]:not([hidden])", { hasText: /^Details$/ }),
			).toBeVisible();
			await expect(details).toHaveAccessibleName("Details");
		} else {
			// Its label shows: no tooltip.
			await expect(details.getByText("Details")).toBeVisible();
			await expect(
				page.locator("[role=tooltip]", { hasText: /^Details$/ }),
			).toHaveCount(0);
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
			if (!isMobile) continue;
			// The row fits with each tab current (its label is bolder), at both
			// sides of the width where the labels change size. A low window, so
			// even a short page scrolls until the chip docks.
			for (const width of [409, 410, 360]) {
				await page.setViewportSize({ width, height: 200 });
				await page.evaluate(() =>
					window.scrollTo(0, document.body.scrollHeight),
				);
				await expect(row.locator(chip(page))).toBeVisible();
				const box = await chip(page).boundingBox();
				expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(width);
				await expectNoPageOverflow(page);
			}
		}
	});
});
