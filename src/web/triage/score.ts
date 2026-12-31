import type { Score } from "../../shared/triage";

export const SCORES: readonly Score[] = [1, 2, 3, 4, 5];

/** 1 and 2 are the good end, 5 the one to keep on a leash (the spec's call 1). */
export type ScoreTone = "ok" | "warn" | "bad";
export const scoreTone = (score: Score): ScoreTone =>
	score <= 2 ? "ok" : score === 3 ? "warn" : "bad";

/** The number's colour. */
export const SCORE_INK: Record<ScoreTone, string> = {
	ok: "text-ok",
	warn: "text-warn",
	bad: "text-bad",
};

/** The bar on top of a tile. */
export const SCORE_BAR: Record<ScoreTone, string> = {
	ok: "border-t-ok-fill",
	warn: "border-t-warn",
	bad: "border-t-bad",
};
