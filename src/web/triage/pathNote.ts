import type { Path } from "../../shared/triage";
import type { PressError } from "./pathError";

/** What a path left to say where its page isn't shown (PathToast). */
export type PathNote =
	/** One that posted, or that only asked the agent: what was done, and the review's page. */
	| { kind: "sent-back" | "prepared"; text: string; url?: string }
	/**
	 * What didn't go as pressed; `back`: the review it is about, for the way
	 * there. `of`: what else says it, or takes it back: the press's own
	 * problem, which that Overview shows, or a Snooze, until the next one.
	 */
	| {
			kind: "problem";
			text: string;
			back?: string;
			of?: PressProblem | "snooze";
	  };

/** Why the last press came to nothing, for whichever Overview is shown. */
export interface PressProblem extends PressError {
	press: {
		path: Path;
		/** The review's head they saw. */
		head: string;
		/** The asks' texts as they were to post; none where nothing was. */
		asks: readonly string[];
	};
	/** The review's head as it was pressed, and as the refusal gave it: on any other it is old news. */
	heads: readonly (string | undefined)[];
	/** The path the page knew before the press (its time): a later one's outcome says what became of it (pressSays). */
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
