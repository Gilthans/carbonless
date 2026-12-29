import type { Locator, Page, Route } from "@playwright/test";
import { reviewThread, threadComment } from "../test/fake-gh/scenario";
import { chip, test } from "./agent-ui";
import { expectNoPageOverflow, tapHeight, tapWidth } from "./files-ui";
import { expect, expectLoadingThen, reviewPage } from "./fixtures";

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
