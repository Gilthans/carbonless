/**
 * The page's own scroll waits for a press (CAR-628). A page that scrolls
 * itself while a button is held moves its controls from under the pointer:
 * press and release then hit different elements, the browser sends no click,
 * and the reviewer's click is lost (the gear, as a reload lands on its file).
 */

/** How long after the release its click has surely come (a tap's comes in a later task). */
export const CLICK_MS = 50;

/** The presses under way, by pointer. */
const down = new Set<number>();
/** What waits for them to end. */
const waiting = new Set<() => void>();
let timer: number | undefined;

function ended() {
	if (down.size > 0 || waiting.size === 0) return;
	window.clearTimeout(timer);
	timer = window.setTimeout(() => {
		// Pressed again meanwhile: that press's end runs them.
		if (down.size > 0) return;
		const run = [...waiting];
		waiting.clear();
		for (const fn of run) fn();
	}, CLICK_MS);
}

function onDown(event: PointerEvent) {
	// The main button only (another's menu may swallow its release), and not
	// the page's scrollbar (its target is the root), whose release never comes.
	if (event.button !== 0 || event.target === document.documentElement) return;
	down.add(event.pointerId);
}

function onUp(event: PointerEvent) {
	if (down.delete(event.pointerId)) ended();
}

/** A pointer moving with nothing held: its release was missed. */
function onMove(event: PointerEvent) {
	if (event.buttons === 0) onUp(event);
}

function onBlur() {
	down.clear();
	ended();
}

if (typeof window !== "undefined") {
	const options = { capture: true, passive: true };
	window.addEventListener("pointerdown", onDown, options);
	window.addEventListener("pointerup", onUp, options);
	window.addEventListener("pointercancel", onUp, options);
	window.addEventListener("pointermove", onMove, options);
	window.addEventListener("blur", onBlur);
}

/**
 * Runs `fn` now, or, with a press under way, once it has ended and its click
 * has been sent. Returns its cancel.
 */
export function whenNotPressed(fn: () => void): () => void {
	if (down.size === 0) {
		fn();
		return () => {};
	}
	waiting.add(fn);
	return () => {
		waiting.delete(fn);
	};
}
