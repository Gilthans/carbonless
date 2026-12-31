import type { TriageView } from "../../shared/triage";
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

/**
 * Whether the review a triage's path posted is still what the reviewer last
 * said on GitHub: no later opinion of theirs took its place, by the
 * Overview's read. One that read doesn't have yet (GitHub's list is behind,
 * or it isn't in) stands. A Send Back with no post (a preset's) counts as
 * posted.
 */
export function postStands(
	path: TriageView["path"],
	overview: PrOverview | undefined,
): boolean {
	if (!path || (!path.post && path.path !== "send-back")) return false;
	if (path.post && path.post.state !== "posted") return false;
	const mine = overview?.reviews.find((r) => r.you);
	if (!mine || Date.parse(mine.submittedAt) <= Date.parse(path.at)) return true;
	// A Send Back is an opinion itself; a Prepare is a comment, over once one
	// follows it (never by one from before, that a comment can leave).
	return path.path === "send-back"
		? mine.opinion === "CHANGES_REQUESTED"
		: mine.state === "COMMENTED";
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
