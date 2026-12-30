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

function onKey(event: KeyboardEvent) {
	if (SCROLL_KEYS.has(event.key)) drop();
}

/**
 * A scroll with neither wheel nor key is the reviewer's when they hold the
 * scrollbar, drag a selection past the window's edge, or have just clicked
 * something that scrolls (back to top). Any other isn't told apart from the
 * browser keeping the lines in place as the page loads, and drops nothing.
 */
function onScroll(event: Event) {
	if (event.target !== document || waiting.size === 0) return;
	const atEdge =
		pointerY <= EDGE_PX || pointerY >= window.innerHeight - EDGE_PX;
	if (onBar || atEdge || down.size === 0) drop();
}

function onBlur() {
	down.clear();
	ended();
}

if (typeof window !== "undefined") {
	const options = { capture: true, passive: true };
	window.addEventListener("pointerdown", onDown, options);
	window.addEventListener("pointerup", onUp, options);
	window.addEventListener("pointercancel", onCancel, options);
	window.addEventListener("pointermove", onMove, options);
	window.addEventListener("wheel", drop, options);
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
	const w = { run, moved };
	waiting.add(w);
	return () => {
		waiting.delete(w);
	};
}
