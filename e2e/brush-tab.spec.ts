import type { Page } from "@playwright/test";
import { expect, reviewPage, test } from "./fixtures";

/*
 * The active tab's underline is a brush stroke (CAR-408): only on the active
 * tab, decoration only, and in its place when the header sticks.
 */
const TABS = ["Overview", "Files changed", "Final Verdict"] as const;

async function expectActive(page: Page, active: (typeof TABS)[number]) {
	const nav = page.getByRole("navigation", { name: "PR pages" });
	for (const name of TABS) {
		const brush = nav.getByRole("link", { name }).getByTestId("brush-stroke");
		if (name === active) await expect(brush).toBeVisible();
		else await expect(brush).toBeHidden();
	}
	const tab = nav.getByRole("link", { name: active });
	const brush = tab.getByTestId("brush-stroke");
	await expect(brush).toHaveAttribute("aria-hidden", "true");
	expect(await brush.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe(
		"none",
	);
	// Under the label, across the tab, never over its text.
	const t = await tab.boundingBox();
	const b = await brush.boundingBox();
	const label = await tab.evaluate((el) => {
		const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
		let bottom = Number.NEGATIVE_INFINITY;
		for (let n = walk.nextNode(); n; n = walk.nextNode()) {
			const r = document.createRange();
			r.selectNodeContents(n);
			for (const x of r.getClientRects())
				if (x.width > 0) bottom = Math.max(bottom, x.bottom);
		}
		return bottom;
	});
	if (!t || !b) throw new Error("no box");
	expect(b.y).toBeGreaterThanOrEqual(label);
	expect(b.x).toBeGreaterThanOrEqual(t.x - 0.5);
	expect(b.x + b.width).toBeLessThanOrEqual(t.x + t.width + 0.5);
	expect(b.height).toBeGreaterThanOrEqual(12);
}

test("the active tab wears the brush stroke, the others don't", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr({ overview: { title: "Add widgets" } });
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "files"));
	await expectActive(page, "Files changed");
	const nav = page.getByRole("navigation", { name: "PR pages" });
	const navBox = await nav.boundingBox();

	await nav.getByRole("link", { name: "Overview" }).click();
	await expect(
		page.getByRole("region", { name: "What it does" }),
	).toContainText("Add widgets");
	await expectActive(page, "Overview");

	await nav.getByRole("link", { name: "Final Verdict" }).click();
	await expect(page.getByTestId("github-status")).toBeVisible();
	await expectActive(page, "Final Verdict");
	// The stroke takes no room: the tab row keeps its height.
	expect((await nav.boundingBox())?.height).toBe(navBox?.height);

	// Stuck (compact) header: still there, under the active tab.
	await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
	await expectActive(page, "Final Verdict");
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth - window.innerWidth,
		),
	).toBeLessThanOrEqual(0);
});
