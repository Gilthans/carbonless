import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import { anchorDrift, restoreAnchor, type ScrollAnchor } from "./scrollAnchor";

/**
 * Room that scrolling can't give (CAR-588): rows gone above a box ticked at
 * the very top of the page, or below one at its end, leave nothing to
 * scroll by. The list then keeps that much empty room at that end, its
 * padding (FilesPage reads the two variables), until dropping it moves
 * nothing on screen, or another view or page shows. On a page too short to
 * ever scroll it out of sight it goes at the reader's next step instead: a
 * file opened or closed, a wheel or a touch scroll (useAnchorRoom).
 */
const ABOVE = "--room-above";
const BELOW = "--room-below";

const roomOf = (root: HTMLElement, name: string) =>
	Number.parseFloat(root.style.getPropertyValue(name)) || 0;

/** Puts the anchor back at its viewport top, with room where scrolling falls short. */
export function restoreInPlace(anchor: ScrollAnchor, root: HTMLElement): void {
	restoreAnchor(anchor, root);
	const off = anchorDrift(anchor, root);
	if (off === null || Math.abs(off) < 1) return;
	const name = off < 0 ? ABOVE : BELOW;
	root.style.setProperty(name, `${roomOf(root, name) + Math.abs(off)}px`);
	// Room below is there to scroll into; room above moved it already.
	restoreAnchor(anchor, root);
}

export function clearRoom(root: HTMLElement): void {
	root.style.removeProperty(ABOVE);
	root.style.removeProperty(BELOW);
}

/** Drops the room as the reader scrolls, once nothing on screen moves by it. */
function release(root: HTMLElement): void {
	const above = roomOf(root, ABOVE);
	const below = roomOf(root, BELOW);
	// None, or another page shows (this one is kept mounted, hidden).
	if ((!above && !below) || root.offsetHeight === 0) return;
	if (above && window.scrollY >= above) {
		const first = root.firstElementChild;
		const was = first?.getBoundingClientRect().top ?? 0;
		root.style.removeProperty(ABOVE);
		const by = (first?.getBoundingClientRect().top ?? 0) - was;
		if (Math.abs(by) >= 1) window.scrollBy(0, by);
	}
	const end = document.documentElement.scrollHeight - below;
	if (below && window.scrollY + window.innerHeight <= end) {
		root.style.removeProperty(BELOW);
	}
}

/** Drops the room the page is too short to scroll out of sight. */
function dropStuck(root: HTMLElement): void {
	const above = roomOf(root, ABOVE);
	const below = roomOf(root, BELOW);
	if ((!above && !below) || root.offsetHeight === 0) return;
	const spare = document.documentElement.scrollHeight - window.innerHeight;
	if (above && spare < above) root.style.removeProperty(ABOVE);
	if (below && spare < below) root.style.removeProperty(BELOW);
}

/**
 * Lets the list's room go as the reader scrolls, or opens or closes a file
 * (`open`, the open one's key); gives the control last clicked.
 */
export function useAnchorRoom(
	list: RefObject<HTMLElement | null>,
	open: string | null,
): RefObject<Element | null> {
	const pressed = useRef<Element | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs after each open/close.
	useLayoutEffect(() => {
		if (list.current) dropStuck(list.current);
	}, [open, list]);
	useEffect(() => {
		const onScroll = () => {
			if (list.current) release(list.current);
		};
		// A page that fits the screen never fires "scroll".
		const onReach = () => {
			if (list.current) dropStuck(list.current);
		};
		// Keyboard presses too (Space on a box clicks it).
		const onClick = (e: MouseEvent) => {
			pressed.current = e.target instanceof Element ? e.target : null;
		};
		window.addEventListener("scroll", onScroll, { passive: true });
		window.addEventListener("wheel", onReach, { passive: true });
		window.addEventListener("touchmove", onReach, { passive: true });
		window.addEventListener("click", onClick, true);
		return () => {
			window.removeEventListener("scroll", onScroll);
			window.removeEventListener("wheel", onReach);
			window.removeEventListener("touchmove", onReach);
			window.removeEventListener("click", onClick, true);
		};
	}, [list]);
	return pressed;
}
