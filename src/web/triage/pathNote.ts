import type { PathProblem } from "./pathError";

/** What a path left to say where its page isn't shown (PathToast). */
export type PathNote =
	/** One that posted, or that only asked the agent: what was done, and the review's page. */
	| { kind: "sent-back" | "prepared"; text: string; url?: string }
	/** What didn't go as pressed; `back`: the review whose Overview says more. */
	| { kind: "problem"; text: string; back?: string };

/** Why the last press came to nothing, for whichever Overview is shown. */
export interface PressProblem extends PathProblem {
	/** The review's head as it was pressed, and as the refusal gave it: on any other it is old news. */
	heads: readonly (string | undefined)[];
	/** The path the page knew before the press (its time): a later one's outcome is the answer to `unsure`. */
	pathAt: string | null;
}

/** One value for the whole page: the press outlives the Overview it was made on. */
function holder<T>() {
	let now: T | null = null;
	const listeners = new Set<() => void>();
	return {
		subscribe: (l: () => void): (() => void) => {
			listeners.add(l);
			return () => {
				listeners.delete(l);
			};
		},
		get: (): T | null => now,
		show: (next: T | null): void => {
			now = next;
			for (const l of listeners) l();
		},
	};
}

export const pathToast = holder<PathNote>();
export const pressProblem = holder<PressProblem>();
