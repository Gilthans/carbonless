import type { Locator, Page } from "@playwright/test";
import { fileSection, openFiles, withTree } from "./files-ui";
import { expect, type PrOptions, reviewPage, test } from "./fixtures";

/*
 * The canvas pattern (CAR-400): tiny skulls and dots on the body, behind
 * every page, never through a card, panel, the tree, a file's header or its
 * code, and never under text that has no backing of its own.
 */

const text = (lines: string[]) => `${lines.join("\n")}\n`;
const core = Array.from({ length: 12 }, (_, i) => `core ${i + 1}`);

const fixture: PrOptions = {
	base: { "src/core.ts": text(core) },
	files: [
		{
			message: "PR change",
			files: {
				"src/core.ts": text(
					core.map((l, i) => (i === 4 ? "core 5 changed" : l)),
				),
				"src/added.ts": "export const added = 1;\n",
			},
		},
	],
};

declare global {
	interface Window {
		/** A computed colour's alpha: rgb(), rgba() or color() (color-mix). */
		__alpha: (c: string) => number;
	}
}

/** Before the first navigation: the pages' checks share one colour parser. */
const installAlpha = (page: Page) =>
	page.addInitScript(() => {
		window.__alpha = (c: string) => {
			if (c === "transparent") return 0;
			const rgb = c.match(/^rgba?\(([^)]+)\)/);
			if (rgb?.[1]) {
				const p = rgb[1].split(/[\s,/]+/).filter(Boolean);
				return p.length > 3 ? Number(p[3]) : 1;
			}
			const color = c.match(/^color\([^/)]*(?:\/\s*([\d.]+))?\)/);
			if (color) return color[1] === undefined ? 1 : Number(color[1]);
			return 0;
		};
	});

/** The element's own background colour is fully opaque. */
const opaque = (el: Locator) =>
	el.evaluate(
		(e) => window.__alpha(getComputedStyle(e).backgroundColor) >= 0.99,
	);

async function expectPattern(page: Page) {
	const body = await page.evaluate(() => {
		const s = getComputedStyle(document.body);
		return {
			image: s.backgroundImage,
			size: s.backgroundSize,
			dim: s.getPropertyValue("--canvas-dim").trim(),
		};
	});
	expect(body.image).toContain("data:image/svg+xml");
	// The dimming layer over the whole body, then the 40px tile.
	expect(body.size).toBe("100% 100%, 40px 40px");
	// A phone's canvas dims the tile; a wide screen shows it as drawn.
	const narrow = (page.viewportSize()?.width ?? 1280) < 640;
	if (narrow) expect(body.dim).not.toBe("transparent");
	else expect(body.dim).toBe("transparent");
	// The page roots are see-through, so the body's pattern is the canvas.
	const root = page.locator("#root > div").first();
	expect(await opaque(root)).toBe(false);
}

/**
 * Visible text, controls and code with no opaque background anywhere
 * between them and the body: the pattern would sit right under them. A
 * gradient (the call-to-action buttons) is a backing too. A backing under
 * `opacity` (its own or an ancestor's, a disabled button's) lets the
 * pattern through, so it counts only when the whole chain is opaque.
 */
const unbacked = (page: Page) =>
	page.evaluate(() => {
		const solid = (el: Element) => {
			for (let e: Element | null = el; e; e = e.parentElement)
				if (Number(getComputedStyle(e).opacity) < 0.99) return false;
			return true;
		};
		const backed = (el: Element) => {
			const s = getComputedStyle(el);
			const painted =
				s.backgroundImage.includes("gradient") ||
				window.__alpha(s.backgroundColor) >= 0.99;
			return painted && solid(el);
		};
		const out: string[] = [];
		for (const el of document.body.querySelectorAll("*")) {
			if (el.closest("[aria-hidden=true], .sr-only")) continue;
			const own =
				[...el.childNodes].some(
					(n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim(),
				) || ["INPUT", "TEXTAREA", "SELECT", "CODE"].includes(el.tagName);
			if (!own) continue;
			const r = el.getBoundingClientRect();
			if (!r.width || !r.height) continue;
			if (!el.checkVisibility({ visibilityProperty: true })) continue;
			let a: Element | null = el;
			while (a && a !== document.body && !backed(a)) a = a.parentElement;
			if (a === document.body || !a)
				out.push(
					`${el.tagName.toLowerCase()}: ${el.textContent?.trim().slice(0, 40)}`,
				);
		}
		return out;
	});

test("the canvas has the pattern; Overview's cards and text keep their own backing", async ({
	page,
	pr,
	startCrb,
}) => {
	await installAlpha(page);
	await pr(fixture);
	const s = await startCrb();
	await page.goto(s.url);
	await expect(page.getByRole("link", { name: /Review files/ })).toBeVisible();
	await expectPattern(page);
	const cards = page.locator("main section");
	await expect(cards.first()).toBeVisible();
	expect(await opaque(cards.first())).toBe(true);
	expect(await opaque(page.locator("header[data-app-header]"))).toBe(true);
	expect(await unbacked(page)).toEqual([]);
});

test("Files changed: the tree, a file's header and its code are opaque over the pattern", async ({
	page,
	pr,
	startCrb,
}) => {
	await installAlpha(page);
	await pr(fixture);
	const s = await startCrb();
	await openFiles(page, s.url);
	await expectPattern(page);
	const section = fileSection(page, "src/core.ts");
	await section.getByRole("button", { name: "Expand file" }).click();
	const code = section.locator("table").first();
	await expect(code).toBeVisible();
	// The file's header, sticky over its diff.
	expect(await opaque(section.locator("header").first())).toBe(true);
	// A code cell, or the row or table it paints through, inside the file.
	expect(
		await code
			.locator("td")
			.last()
			.evaluate((td) => {
				for (let e: Element | null = td; e; e = e.parentElement) {
					if (window.__alpha(getComputedStyle(e).backgroundColor) >= 0.99)
						return true;
					if (e.matches("section")) return false;
				}
				return false;
			}),
	).toBe(true);
	await withTree(page, async (tree) => {
		// The panel (desktop sidebar, or the phone's sheet) under the tree.
		const panel = tree.locator(
			"xpath=ancestor::*[self::aside or self::dialog][1]",
		);
		expect(await opaque(panel)).toBe(true);
	});
	expect(await unbacked(page)).toEqual([]);
});

test("Final Verdict and an unknown page keep their text off the pattern", async ({
	page,
	pr,
	startCrb,
}) => {
	await installAlpha(page);
	await pr(fixture);
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "verdict"));
	await expect(page.getByTestId("github-status")).toBeVisible();
	await expectPattern(page);
	expect(await unbacked(page)).toEqual([]);

	await page.goto(reviewPage(s.url, "no-such-page"));
	await expect(page.getByTestId("not-found")).toBeVisible();
	expect(await unbacked(page)).toEqual([]);
});

test.describe("Home", () => {
	// Its own crb serve: Home reads and may write config views.
	test.use({ crbServer: "own" });

	test("Home's title, section headings, hints and none keep their text off the pattern", async ({
		page,
		pr,
		startCrb,
	}) => {
		await installAlpha(page);
		await pr(fixture);
		const s = await startCrb();
		await page.goto(new URL("/", s.url).href);
		await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
		// Every section answered: a count, never a spinner.
		await expect(page.getByRole("img", { name: "Loading" })).toHaveCount(0);
		await expect(page.getByTestId("section-none").first()).toBeVisible();
		await expectPattern(page);
		expect(await unbacked(page)).toEqual([]);
	});
});

test("the opening page's Opening… keeps its text off the pattern", async ({
	page,
	pr,
	startCrb,
	ownerRepo,
	prNumber,
}) => {
	await installAlpha(page);
	await pr(fixture);
	const s = await startCrb();
	// The open's answer held until the audit is done.
	let answer = () => {};
	const held = new Promise<void>((done) => {
		answer = done;
	});
	await page.route("**/api/reviews", async (route) => {
		await held;
		await route.continue();
	});
	await page.goto(new URL(`/pr/${ownerRepo}/${prNumber}`, s.url).href);
	await expect(
		page.getByRole("main").getByRole("status", { name: "Opening the PR" }),
	).toBeVisible();
	await expectPattern(page);
	expect(await unbacked(page)).toEqual([]);
	answer();
	await expect(page).toHaveURL(/\/r\//);
});
