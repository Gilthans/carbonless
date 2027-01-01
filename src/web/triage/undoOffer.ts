import type { Undoable } from "./useTriage";

let offered: Undoable | null = null;
const listeners = new Set<() => void>();
const set = (next: Undoable | null) => {
	offered = next;
	for (const l of listeners) l();
};

/** What Undo would put back now (UndoToast). */
export const undoOffer = {
	subscribe: (l: () => void): (() => void) => {
		listeners.add(l);
		return () => {
			listeners.delete(l);
		};
	},
	get: () => offered,
	clear: () => set(null),
};

/**
 * Offers Undo for a change of the triage just saved, in place of the one
 * before. With no toast on the page (the reviewer left the review) there
 * is nothing to offer it: it isn't kept for their next visit.
 */
export function offerTriageUndo(undo: Undoable): void {
	if (listeners.size > 0) set(undo);
}
