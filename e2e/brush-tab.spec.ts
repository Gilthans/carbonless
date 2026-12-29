import type { Page } from "@playwright/test";
import { expect, type PrOptions, reviewPage, test } from "./fixtures";

/*
 * The active tab's underline is a brush stroke (CAR-408): only on the active
 * tab, decoration only, beneath the focus ring, and in its place when the
 * header sticks.
 */
const TABS = ["Overview", "Details", "Files changed", "Final Verdict"] as const;

const text = (lines: string[]) => `${lines.join("\n")}\n`;
const long = Array.from({ length: 300 }, (_, i) => `long ${i + 1}`);
/** Long enough that the overview scrolls and the header sticks. */
const fixture: PrOptions = {
	overview: { title: "Add widgets" },
	base: { "long.ts": text(long) },
	files: [
		{
			message: "PR change",
			files: {
				"long.ts": text(long.map((l, i) => (i < 150 ? `${l} changed` : l))),
			},
		},
	],
};

const nav = (page: Page) => page.getByRole("navigation", { name: "PR pages" });

async function expectActive(page: Page, active: (typeof TABS)[number]) {
	for (const name of TABS) {
		const brush = nav(page)
			.getByRole("link", { name })
			.getByTestId("brush-stroke");
		if (name === active) await expect(brush).toBeVisible();
		else await expect(brush).toBeHidden();
	}
	const tab = nav(page).getByRole("link", { name: active });
	const brush = tab.getByTestId("brush-stroke");
	await expect(brush).toHaveAttribute("aria-hidden", "true");
	expect(await brush.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe(
		"none",
	);
	// Under the label, across the tab, never over its text; at most on the
	// header's 1px border below it, never over the page beneath.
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
	expect(b.y + b.height).toBeLessThanOrEqual(t.y + t.height + 1.5);
	expect(b.height).toBeGreaterThanOrEqual(12);
}

test("the active tab wears the brush stroke, the others don't, also with the header stuck", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(fixture);
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "files"));
	await expectActive(page, "Files changed");

	await nav(page).getByRole("link", { name: "Final Verdict" }).click();
	await expect(page.getByTestId("github-status")).toBeVisible();
	await expectActive(page, "Final Verdict");

	await nav(page).getByRole("link", { name: "Overview" }).click();
	await expect(page.locator('[data-page="/overview"]')).toBeVisible();
	await expectActive(page, "Overview");

	await nav(page).getByRole("link", { name: "Details" }).click();
	await expect(
		page.getByRole("region", { name: "What it does" }),
	).toContainText("Add widgets");
	await expectActive(page, "Details");

	// Stuck (compact) header: the compact row is live, the stroke still
	// under the active tab, nothing overflows.
	await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
	await expect(page.getByTestId("compact-title")).not.toHaveAttribute("inert");
	await expect(page.getByTestId("compact-home-link")).not.toHaveAttribute(
		"inert",
	);
	await expectActive(page, "Details");
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth - window.innerWidth,
		),
	).toBeLessThanOrEqual(0);
});

test("the focus ring paints over the stroke, its bottom edge whole", async ({
	page,
	pr,
	startCrb,
}) => {
	await pr(fixture);
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "verdict"));
	const tab = nav(page).getByRole("link", { name: "Final Verdict" });
	await expect(tab.getByTestId("brush-stroke")).toBeVisible();
	// Keyboard focus (a key press first marks the input as the keyboard).
	await page.keyboard.press("Shift");
	await tab.focus();
	await expect(tab).toHaveCSS("outline-style", "solid");
	// Painted beneath the tab's own paint, the outline included: the tab is
	// its own stacking context and the stroke sits below it.
	await expect(tab).toHaveCSS("isolation", "isolate");
	await expect(tab.getByTestId("brush-stroke")).toHaveCSS("z-index", "-10");
	// The ring's colour, once its transition (transition-colors) has settled.
	const ring = await page.evaluate(() => {
		const probe = document.createElement("span");
		probe.style.color = "var(--color-accent)";
		document.body.append(probe);
		const c = getComputedStyle(probe).color;
		probe.remove();
		return c;
	});
	await expect(tab).toHaveCSS("outline-color", ring);
	const dpr = await page.evaluate(() => window.devicePixelRatio);
	const shot = await tab.screenshot({ animations: "disabled" });
	const misses = await page.evaluate(
		async ({ png, ring, dpr }) => {
			const img = new Image();
			img.src = `data:image/png;base64,${png}`;
			await img.decode();
			const c = document.createElement("canvas");
			c.width = img.width;
			c.height = img.height;
			const g = c.getContext("2d");
			if (!g) throw new Error("no canvas");
			g.drawImage(img, 0, 0);
			const want = ring.match(/\d+/g)?.slice(0, 3).map(Number);
			if (!want) throw new Error(`no ring colour: ${ring}`);
			const [w0 = 0, w1 = 0, w2 = 0] = want;
			// Each column across the middle of the tab shows the ring in its
			// bottom band (outline-2 at -2px: the tab's last 2px; rows at its
			// edges blend with the page, so any row of the band will do).
			const band = Math.ceil(2 * dpr) + 1;
			const rows = g.getImageData(0, img.height - band, img.width, band).data;
			let out = 0;
			for (let x = Math.round(img.width / 4); x < (img.width * 3) / 4; x++) {
				let hit = false;
				for (let y = 0; y < band && !hit; y++) {
					const i = (y * img.width + x) * 4;
					const d =
						Math.abs((rows[i] ?? 0) - w0) +
						Math.abs((rows[i + 1] ?? 0) - w1) +
						Math.abs((rows[i + 2] ?? 0) - w2);
					hit = d <= 30;
				}
				if (!hit) out++;
			}
			return out;
		},
		{ png: shot.toString("base64"), ring, dpr },
	);
	expect(misses).toBe(0);
});
