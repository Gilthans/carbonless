/**
 * When the reviewer last marked something themselves (a cluster, a file, a
 * selection): the progress meters fill flag by flag only right after one
 * (PicadoMeter), never on load, a poll or another person's marks arriving.
 */
let markedAt = Number.NEGATIVE_INFINITY;

/** How long after the reviewer's mark a meter's change counts as its own, in ms. */
export const OWN_MARK_WINDOW = 1000;

/** The reviewer marked something just now. */
export function noteOwnMark(): void {
	markedAt = performance.now();
}

/** Whether the reviewer marked something within the last `OWN_MARK_WINDOW`. */
export function ownMarkRecent(): boolean {
	return performance.now() - markedAt < OWN_MARK_WINDOW;
}
