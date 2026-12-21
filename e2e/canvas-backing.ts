import type { Locator, Page } from "@playwright/test";

/*
 * The canvas pattern's backing checks (CAR-400): text, controls and code
 * never sit right on the body's pattern. Shared by canvas.spec.ts (whole
 * pages) and specs that check one popover or sheet.
 */

declare global {
	interface Window {
		/** A computed colour's alpha: rgb(), rgba() or color() (color-mix). */
		__alpha: (c: string) => number;
	}
}

/** Before the first navigation: the checks share one colour parser. */
export const installAlpha = (page: Page) =>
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
export const opaque = (el: Locator) =>
	el.evaluate(
		(e) => window.__alpha(getComputedStyle(e).backgroundColor) >= 0.99,
	);

/**
 * Visible text, controls and code with no opaque background anywhere
 * between them and the body: the pattern would sit right under them. A
 * gradient (the call-to-action buttons) is a backing too. A backing under
 * `opacity` (its own or an ancestor's, a disabled button's) lets the
 * pattern through, so it counts only when the whole chain is opaque.
 *
 * With `root` (a popover, a sheet), only what is inside it, which must
 * be its own backing: the root itself unpainted is reported too.
 */
export const unbacked = (page: Page, root?: Locator) =>
	(root ?? page.locator("body")).evaluate((top, scoped) => {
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
		// The body's background is the pattern itself: never a backing.
		if (scoped && !backed(top)) out.push("the root itself");
		for (const el of top.querySelectorAll("*")) {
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
			while (a && a !== top && !backed(a)) a = a.parentElement;
			if (!a || (a === top && !(scoped && backed(top))))
				out.push(
					`${el.tagName.toLowerCase()}: ${el.textContent?.trim().slice(0, 40)}`,
				);
		}
		return out;
	}, root !== undefined);
