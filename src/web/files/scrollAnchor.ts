/**
 * Keeps what the reviewer is reading where it is on screen across a change
 * that re-renders the Files page (switching the unit): the first diff row or
 * file at or below the sticky stack is the anchor; afterwards the page
 * scrolls by however far it moved.
 */

import { findBarElement } from "./find/hitSeen";
import { viewBarOver } from "./viewBar";

/** What to find again after the change, and where it was in the viewport. */
export type ScrollAnchor = {
	el: Element;
	/**
	 * Finds the same row again should `el` have been replaced, tried in
	 * order: by its exact numbers, then by its old number alone, then by its
	 * new number alone (`selectorsOf`).
	 */
	selectors: string[];
	top: number;
};

/**
 * Index of the first box whose bottom is below `line`, or -1. The boxes are
 * in document order, which on this page is top to bottom, so bottoms only
 * grow: a binary search finds it without measuring every row.
 */
export function firstBelow(
	count: number,
	bottomOf: (index: number) => number,
	line: number,
): number {
	let lo = 0;
	let hi = count;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (bottomOf(mid) > line) hi = mid;
		else lo = mid + 1;
	}
	return lo < count ? lo : -1;
}

/** File sections and the open file's rows, top to bottom. */
const CANDIDATES =
	"[data-file-index], [data-file-index] [data-testid=diff-line]";

/**
 * Where `el` lies in the flow, in viewport px. A file counts as its header,
 * measured from the section's top: an open file's header may be stuck
 * elsewhere, and the section itself spans all its rows (that would break
 * the top-to-bottom order).
 */
function boxOf(el: Element): { top: number; bottom: number } {
	const rect = el.getBoundingClientRect();
	if (!el.matches("[data-file-index]")) return rect;
	const top = rect.top + el.clientTop;
	const header = el.firstElementChild as HTMLElement | null;
	return { top, bottom: top + (header?.offsetHeight ?? 0) };
}

/**
 * Selectors for `el` that survive a remount, by its card (`data-card`; a
 * section without one, by its file) and line numbers:
 * the exact numbers first, then the old number alone, then the new number
 * alone. The fallbacks find the row again across a change of layout: a
 * unified del row `old=5` is the side-by-side pair row `old=5,new=5`, and
 * that pair row is the unified del row again.
 */
export function selectorsOf(el: Element): string[] {
	const section = el.closest("[data-file-index]");
	// By its card: two cards of one file both carry its index (CAR-537).
	const card = section?.getAttribute("data-card") ?? null;
	const fileSel =
		card !== null
			? `[data-card="${CSS.escape(card)}"]`
			: `[data-file-index="${section?.getAttribute("data-file-index")}"]`;
	if (el.matches("[data-file-index]")) return [fileSel];
	const old = el.getAttribute("data-old-no");
	const nu = el.getAttribute("data-new-no");
	const row = `${fileSel} [data-testid=diff-line]`;
	const byOld = old ? `[data-old-no="${old}"]` : ":not([data-old-no])";
	const byNew = nu ? `[data-new-no="${nu}"]` : ":not([data-new-no])";
	const selectors = [`${row}${byOld}${byNew}`];
	if (old) selectors.push(`${row}${byOld}`);
	if (nu) selectors.push(`${row}${byNew}`);
	return selectors;
}

/**
 * The first file or diff row in `root` reaching below `line` (the bottom of
 * the sticky stack, in viewport px), with its viewport top.
 */
export function captureAnchor(
	root: ParentNode,
	line: number,
): ScrollAnchor | null {
	const all = Array.from(root.querySelectorAll(CANDIDATES));
	const i = firstBelow(
		all.length,
		(k) => boxOf(all[k] as Element).bottom,
		line,
	);
	const el = all[i];
	if (!el) return null;
	return { el, selectors: selectorsOf(el), top: boxOf(el).top };
}

/**
 * What the reader is working on: the first diff row of the box (or row)
 * that holds the focus, as a mark leaves it (CAR-537), or the file whose
 * header does; else, by the same rule, of `pressed`, the control last
 * clicked (Safari never focuses a box it clicks, CAR-588). Null when neither
 * is in a file of `root`, or its top isn't on screen, between `line` (the
 * sticky stack's bottom) and the viewport's bottom: the reader has scrolled
 * away from it, and what they see is the anchor then (`captureAnchor`).
 */
export function workedAnchor(
	root: ParentNode & Node,
	line: number,
	pressed: Element | null = null,
): ScrollAnchor | null {
	const f = document.activeElement;
	const at = f && f !== document.body && root.contains(f) ? f : pressed;
	if (!at || !root.contains(at)) return null;
	const section = at.closest("[data-file-index]");
	if (!section) return null;
	const el =
		at.closest("[data-testid=diff-line]") ??
		at.closest("tbody")?.querySelector("[data-testid=diff-line]") ??
		(section.firstElementChild?.contains(at) ? section : null);
	if (!el) return null;
	const top = boxOf(el).top;
	if (top < line || top >= window.innerHeight) return null;
	return { el, selectors: selectorsOf(el), top };
}

/** How far the anchor is from its viewport top now; null if it's gone. */
export function anchorDrift(
	anchor: ScrollAnchor,
	root: ParentNode,
): number | null {
	let el: Element | null = anchor.el.isConnected ? anchor.el : null;
	for (const selector of anchor.selectors) {
		if (el) break;
		el = root.querySelector(selector);
	}
	return el && boxOf(el).top - anchor.top;
}

/** Scrolls so the anchor is back at its viewport top; no-op if it's gone. */
export function restoreAnchor(anchor: ScrollAnchor, root: ParentNode): void {
	const delta = anchorDrift(anchor, root);
	if (delta !== null && Math.abs(delta) >= 1) window.scrollBy(0, delta);
}

/**
 * How far down the viewport the sticky stack over `el` reaches: the app
 * header's row (the find bar in it: `--app-header`), the Files bar, its
 * file's header and the view bar pinned under it; and the find bar itself
 * should it reach lower.
 */
export function stickyBottom(el: Element): number {
	const header = el.closest("section")?.querySelector("header");
	const vars = getComputedStyle(el);
	const stack =
		(Number.parseFloat(vars.getPropertyValue("--app-header")) || 0) +
		(Number.parseFloat(vars.getPropertyValue("--files-bar")) || 0) +
		((header as HTMLElement | null | undefined)?.offsetHeight ?? 0) +
		(viewBarOver(el)?.offsetHeight ?? 0);
	return Math.max(stack, findBarElement()?.getBoundingClientRect().bottom ?? 0);
}
