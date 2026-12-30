/**
 * The view switch's bar pinned over `el` (CAR-317): its file's
 * `[data-view-bar]` when `el` is inside what the bar pins over (its
 * parent: the whole file, or an image's view with the file's rows under
 * the picture, CAR-345). Null otherwise.
 */
export function viewBarOver(el: Element): HTMLElement | null {
	const bar = el
		// A card's section: a file's, or a since-view gone file's (CAR-269).
		.closest("[data-card], [data-file-index], [data-gone-file]")
		?.querySelector<HTMLElement>("[data-view-bar]");
	return bar?.parentElement?.contains(el) ? bar : null;
}
