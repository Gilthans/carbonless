/**
 * Runs `then` once the press under way is over, its click included (at
 * once, after this task, with none): what a blur closes moves the page,
 * and moved between a press and its release, the button pressed would
 * never get its click.
 */
export function afterPress(then: () => void): void {
	if (!pressed) {
		setTimeout(then, 0);
		return;
	}
	const ends = ["pointerup", "pointercancel"] as const;
	const over = () => {
		for (const e of ends) window.removeEventListener(e, over, true);
		// The click comes after the release, in the same task.
		setTimeout(then, 0);
	};
	for (const e of ends) window.addEventListener(e, over, true);
}

/** Whether a button or a finger is down on the page now. */
let pressed = false;
if (typeof window !== "undefined") {
	window.addEventListener("pointerdown", () => (pressed = true), true);
	window.addEventListener("pointerup", () => (pressed = false), true);
	window.addEventListener("pointercancel", () => (pressed = false), true);
}
