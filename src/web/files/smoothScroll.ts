/**
 * The move on to the next file (FilesPage `finished`): a short ease-out
 * scroll instead of a jump (the owner, 2026-12-02: "The switch to the next
 * file should be animated as well"). It lands where the jump lands: the
 * target is read again each frame (what closes above it may still move it)
 * and the last frame sets it exactly (the page's own shifts meanwhile, a
 * file's lines arriving, are set over). Instant with reduced motion. A
 * scroll the reviewer starts meanwhile (wheel, touch, a scroll key, a press
 * on the scrollbar) wins: the animation stops where it is, as does an
 * abort of `signal` (the reviewer opened or closed a file meanwhile:
 * FilesPage, CAR-465).
 */

/** How long the move on scrolls (ms): short, one gesture with the bloom. */
export const MOVE_SCROLL_MS = 320;

/** Ease-out cubic: fast at first, settling into place. */
export const easeOut = (t: number) =>
	1 - (1 - Math.min(Math.max(t, 0), 1)) ** 3;

/** Keys that scroll the page: pressing one during the move takes over. */
export const SCROLL_KEYS = new Set([
	"ArrowUp",
	"ArrowDown",
	"PageUp",
	"PageDown",
	"Home",
	"End",
	" ",
]);

const reduced = () =>
	typeof window.matchMedia === "function" &&
	window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Scrolls the window to `target()` (read each frame) over `ms`, ease-out;
 * at once with reduced motion. Resolves once in place, or once the
 * reviewer's own scroll took over or `signal` aborted it.
 */
export function scrollPageTo(
	target: () => number,
	ms = MOVE_SCROLL_MS,
	signal?: AbortSignal,
): Promise<void> {
	if (signal?.aborted) return Promise.resolve();
	if (reduced() || ms <= 0) {
		window.scrollTo({ top: target() });
		return Promise.resolve();
	}
	return new Promise((resolve) => {
		const from = window.scrollY;
		const start = performance.now();
		let frame = 0;
		const stop = () => {
			cancelAnimationFrame(frame);
			for (const type of ["wheel", "touchstart"] as const) {
				window.removeEventListener(type, stop);
			}
			window.removeEventListener("keydown", onKey);
			window.removeEventListener("pointerdown", onPointer);
			signal?.removeEventListener("abort", stop);
			resolve();
		};
		const onKey = (event: KeyboardEvent) => {
			if (SCROLL_KEYS.has(event.key)) stop();
		};
		// A press on the page's scrollbar (its target is the root).
		const onPointer = (event: PointerEvent) => {
			if (event.target === document.documentElement) stop();
		};
		for (const type of ["wheel", "touchstart"] as const) {
			window.addEventListener(type, stop, { passive: true });
		}
		window.addEventListener("keydown", onKey);
		window.addEventListener("pointerdown", onPointer);
		signal?.addEventListener("abort", stop);
		const step = () => {
			const t = Math.min((performance.now() - start) / ms, 1);
			const to = target();
			const top = t >= 1 ? to : from + (to - from) * easeOut(t);
			window.scrollTo({ top, behavior: "instant" });
			if (t >= 1) return stop();
			frame = requestAnimationFrame(step);
		};
		frame = requestAnimationFrame(step);
	});
}
