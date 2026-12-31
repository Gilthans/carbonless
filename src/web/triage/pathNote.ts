/** What a path left to say once the review's Overview is gone (PathToast). */
export type PathNote =
	/** A Send Back that posted: which PR, to whom, and the review's page. */
	| { kind: "sent-back"; number: number; author: string; url?: string }
	/** What didn't go as pressed, in a sentence. */
	| { kind: "problem"; text: string };

let note: PathNote | null = null;
const listeners = new Set<() => void>();

/** One at a time, for the whole page: the reviewer may be on Home by then. */
export const pathToast = {
	subscribe: (l: () => void): (() => void) => {
		listeners.add(l);
		return () => {
			listeners.delete(l);
		};
	},
	get: (): PathNote | null => note,
	show: (next: PathNote | null): void => {
		note = next;
		for (const l of listeners) l();
	},
};
