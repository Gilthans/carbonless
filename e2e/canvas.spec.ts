import type { Locator, Page } from "@playwright/test";
import { fileAction, fileSection, openFiles } from "./files-ui";
import { expect, type PrOptions, reviewPage, test } from "./fixtures";

/*
 * The canvas pattern (CAR-400): tiny skulls and dots on the body, behind
 * every page but Files changed (plain canvas there), never through a card or
 * panel, and never under text that has no backing of its own.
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

/**
 * Files changed keeps master's plain canvas (the owner, 2026-12-02: "the
 * background shouldn't be used in the Files changed view").
 */
async function expectPlain(page: Page) {
	await expect(page.locator("html")).toHaveAttribute("data-plain-canvas", "");
	expect(
		await page.evaluate(() => getComputedStyle(document.body).backgroundImage),
	).toBe("none");
}

test("Files changed has no pattern, full diff and since view; leaving it brings the pattern back", async ({
	page,
	pr,
	startCrb,
}) => {
	await installAlpha(page);
	const p = await pr(fixture);
	const s = await startCrb();
	await openFiles(page, s.url);
	await expectPlain(page);
	const section = fileSection(page, "src/core.ts");
	await section.getByRole("button", { name: "Expand file" }).click();
	await expect(section.locator("table").first()).toBeVisible();
	await expectPlain(page);

	// The since view: PS1 reviewed, PS2 pushed and viewed.
	await fileAction(section, "Mark remaining reviewed");
	await expect(page.getByTestId("sync-notices")).toHaveCount(0);
	p.moveHead({
		message: "PS2",
		files: {
			"src/core.ts": text(
				core.map((l, i) =>
					i === 4 ? "core 5 changed" : i === 9 ? "core 10 new" : l,
				),
			),
		},
	});
	await page.reload();
	await expect(page.getByTestId("ps-tail")).toHaveAttribute(
		"data-state",
		"head",
		// The head check waits on git in crb's child processes.
		{ timeout: 30_000 },
	);
	await page
		.getByTestId("head-toast")
		.getByRole("button", { name: "View" })
		.click();
	await expect(
		section
			.locator('[data-testid="since-chips"] [data-testid="kind-chip"]')
			.first(),
	).toBeVisible({ timeout: 30_000 });
	await expectPlain(page);

	// Another page, the kept Files page hidden: the pattern is back.
	await page.getByRole("link", { name: "Overview" }).first().click();
	await expect(page.getByRole("link", { name: /Review files/ })).toBeVisible();
	await expect(page.locator("html")).not.toHaveAttribute("data-plain-canvas");
	await expectPattern(page);
});

test("a direct load of Files changed never paints the pattern, not even before the app runs", async ({
	page,
	pr,
	startCrb,
}) => {
	// Before any page script: as soon as the body exists, and again at
	// DOMContentLoaded (styles in, the app not yet rendered), note whether
	// the canvas is plain and what the body paints.
	await page.addInitScript(() => {
		const seen: { at: string; plain: boolean; image: string }[] = [];
		(window as unknown as { __canvasSeen: typeof seen }).__canvasSeen = seen;
		const note = (at: string) =>
			seen.push({
				at,
				plain: document.documentElement.hasAttribute("data-plain-canvas"),
				image: document.body
					? getComputedStyle(document.body).backgroundImage
					: "",
			});
		const watch = new MutationObserver(() => {
			if (!document.body) return;
			watch.disconnect();
			note("body");
		});
		watch.observe(document, { childList: true, subtree: true });
		document.addEventListener("DOMContentLoaded", () => note("ready"));
	});
	await pr(fixture);
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "files"));
	await expect(page.getByRole("region", { name: "src/core.ts" })).toBeVisible();
	const seen = await page.evaluate(
		() =>
			(
				window as unknown as {
					__canvasSeen: { at: string; plain: boolean; image: string }[];
				}
			).__canvasSeen,
	);
	expect(seen.map((x) => x.at)).toEqual(["body", "ready"]);
	for (const x of seen) {
		expect(x.plain, x.at).toBe(true);
		expect(x.image, x.at).not.toContain("data:image/svg+xml");
	}
	expect(seen.find((x) => x.at === "ready")?.image).toBe("none");
	await expectPlain(page);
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
		// Each region is a solid panel, like Overview's: the view's row and
		// every section, headings and "none" inside them.
		const sections = page.locator("section[data-section]");
		expect(await sections.count()).toBeGreaterThan(0);
		for (const section of await sections.all()) {
			expect(await opaque(section)).toBe(true);
			await expect(section.getByRole("heading")).toBeVisible();
		}
		const view = page.getByRole("heading", { level: 1 }).locator("..");
		expect(await opaque(view)).toBe(true);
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
