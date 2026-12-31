import { SCROLL_KEYS } from "./smoothScroll";

/**
 * The page's own scroll waits for a press (CAR-628). A page that scrolls
 * itself while a button is held moves its controls from under the pointer:
 * press and release then hit different elements, the browser sends no click,
 * and the reviewer's click is lost (the gear, as a reload lands on its file).
 * Once the reviewer moves the page themselves meanwhile, theirs stands: the
 * waiting scroll is dropped, never run later.
 */

/** How long after the release its click has surely come (a tap's comes in a later task). */
export const CLICK_MS = 50;

/**
 * This near the window's top or bottom, a drag that selects text scrolls the
 * page (the browser's own, with no wheel or key).
 */
const EDGE_PX = 20;

/**
 * How many frames after a wheel or a scroll key the scroll it makes has begun.
 * In frames, not time: on a busy page both come late.
 */
export const SCROLL_FRAMES = 10;

interface Waiting {
	run: () => void;
	moved?: () => void;
}

/** The presses under way, by pointer. */
const down = new Set<number>();
/** One of them is on the page's scrollbar. */
let onBar = false;
/** Where the pointer last was, from the window's top. */
let pointerY = 0;
/** Which way the reviewer's wheel or key is scrolling (1: down), 0 for none. */
let scrolling: -1 | 0 | 1 = 0;
let frame = 0;
/** Where the page was at its last scroll, or as the wait began. */
let pageY = 0;
/** What waits for them to end. */
const waiting = new Set<Waiting>();
let timer: number | undefined;

function take(): Waiting[] {
	const all = [...waiting];
	waiting.clear();
	return all;
}

function ended() {
	if (down.size > 0) return;
	onBar = false;
	if (waiting.size === 0) return;
	window.clearTimeout(timer);
	timer = window.setTimeout(() => {
		// Pressed again meanwhile: that press's end runs them.
		if (down.size > 0) return;
		for (const w of take()) w.run();
	}, CLICK_MS);
}

/** The reviewer moved the page: what waited to move it is dropped. */
function drop() {
	scrolling = 0;
	for (const w of take()) w.moved?.();
}

function onDown(event: PointerEvent) {
	// The main button only: another's menu may swallow its release.
	if (event.button !== 0) return;
	pointerY = event.clientY;
	down.add(event.pointerId);
	// The page's scrollbar: its target is the root. Its release may never be
	// told; the pointer's next move tells it (onMove).
	if (event.target === document.documentElement) onBar = true;
}

function onUp(event: PointerEvent) {
	if (down.delete(event.pointerId)) ended();
}

/** A finger's press cancelled: the browser took it to pan or zoom. A mouse's: a drag began. */
function onCancel(event: PointerEvent) {
	if (down.has(event.pointerId) && event.pointerType !== "mouse") drop();
	onUp(event);
}

function onMove(event: PointerEvent) {
	pointerY = event.clientY;
	// Moving with nothing held: its release was missed.
	if (event.buttons === 0) onUp(event);
}

/**
 * A wheel or a scroll key alone drops nothing: it may move nothing (at the
 * page's top, a finger resting on a trackpad, a panel's own scroll). The
 * page's scroll that follows does (onScroll).
 */
function mark(way: -1 | 0 | 1) {
	if (way === 0 || waiting.size === 0) return;
	scrolling = way;
	let left = SCROLL_FRAMES;
	const next = () => {
		left -= 1;
		if (left === 0) scrolling = 0;
		else frame = requestAnimationFrame(next);
	};
	cancelAnimationFrame(frame);
	frame = requestAnimationFrame(next);
}

function onWheel(event: WheelEvent) {
	// With Ctrl it zooms.
	if (!event.ctrlKey) mark(Math.sign(event.deltaY) as -1 | 0 | 1);
}

const UP_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);

function onKey(event: KeyboardEvent) {
	if (!SCROLL_KEYS.has(event.key)) return;
	const up = UP_KEYS.has(event.key) || (event.key === " " && event.shiftKey);
	mark(up ? -1 : 1);
}

/**
 * A scroll is the reviewer's when it goes the way their wheel or key just
 * did, or when they hold the scrollbar, drag a selection past the window's
 * edge, or have just clicked something that scrolls (back to top). Any other
 * isn't told apart from the browser keeping the lines in place as the page
 * loads, and drops nothing. One the page makes itself the same way within
 * SCROLL_FRAMES of a wheel that moved nothing is taken for the reviewer's.
 */
function onScroll(event: Event) {
	if (event.target !== document || waiting.size === 0) return;
	const way = Math.sign(window.scrollY - pageY);
	pageY = window.scrollY;
	const atEdge =
		pointerY <= EDGE_PX || pointerY >= window.innerHeight - EDGE_PX;
	const theirs = scrolling !== 0 && way === scrolling;
	if (theirs || onBar || atEdge || down.size === 0) drop();
}

function onBlur() {
	down.clear();
	ended();
}

// From the app's start (main.tsx imports this), not once Files loads: a press
// begun before then counts too.
if (typeof window !== "undefined") {
	const options = { capture: true, passive: true };
	window.addEventListener("pointerdown", onDown, options);
	window.addEventListener("pointerup", onUp, options);
	window.addEventListener("pointercancel", onCancel, options);
	window.addEventListener("pointermove", onMove, options);
	window.addEventListener("wheel", onWheel, options);
	window.addEventListener("keydown", onKey, options);
	window.addEventListener("scroll", onScroll, options);
	window.addEventListener("blur", onBlur);
}

/**
 * Runs `run` (a scroll of the page) now, or, with a press under way, once it
 * has ended and its click has been sent. When the reviewer moves the page
 * first, `run` never runs, and `moved` does, at once. Returns its cancel:
 * then neither runs.
 */
export function whenNotPressed(
	run: () => void,
	moved?: () => void,
): () => void {
	if (down.size === 0) {
		run();
		return () => {};
	}
	if (waiting.size === 0) {
		scrolling = 0;
		pageY = window.scrollY;
	}
	const w = { run, moved };
	waiting.add(w);
	return () => {
		waiting.delete(w);
	};
}
