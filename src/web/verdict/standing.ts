import type { PrOverview, VerdictFacts } from "../../shared/types";

/*
 * What the verdict card and the triage's buttons both ask before a review
 * is posted: whether one can be, and what it would replace.
 */

export const OWN_PR_TIP = "Authors can't approve their own PR";

/** A verdict that stands until another one, or a Comment that withdraws it. */
export type Opinion = "APPROVED" | "CHANGES_REQUESTED";

/**
 * The viewer's approval or change request standing on GitHub (Comment
 * withdraws it): the verdict read's, else the Overview's opinion.
 */
export function standingOpinion(
	facts: VerdictFacts | undefined,
	overview: PrOverview,
): Opinion | null {
	const state = facts
		? facts.reviews.find((r) => r.you)?.state
		: overview.reviews.find((r) => r.you)?.opinion;
	return state === "APPROVED" || state === "CHANGES_REQUESTED" ? state : null;
}

/** Why every button is off here, if they are: as-of, another viewer, merged, closed. */
export function offReason(overview: PrOverview): string | null {
	if (overview.writes === "as-of") return "Shown as of a past moment";
	if (overview.writes === "viewer") return "Viewing as someone else";
	if (overview.writes === "old-review") return "An earlier review";
	if (overview.state === "MERGED") return "Merged: a verdict no longer counts";
	if (overview.state === "CLOSED") return "Closed: a verdict no longer counts";
	return null;
}
