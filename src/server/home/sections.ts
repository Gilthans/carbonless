import type { SectionId } from "../../shared/home.js";
import { type PrFacts, type StartedReview, sameLogin } from "./facts.js";

/**
 * Home's role sections, from GitHub's PR facts only (principle 7). Your
 * turn (the attention set holding the viewer) is HomeService's, over these. Spec: "Sections" and "A row" in
 * docs/superpowers/specs/2026-10-28-home-and-always-on-server-design.md.
 */

/** Merged or closed PRs stay in Recently closed this long (owner, 2026-10-29). */
export const RECENTLY_CLOSED_MS = 3 * 86_400_000;

/** Whether the viewer counts as having started it: a patch set, not as of a cutoff. */
const countsAsStarted = (reviews: readonly StartedReview[]) =>
	reviews.some((r) => r.asOf === null);

/** Whether a merged or closed PR closed within RECENTLY_CLOSED_MS of `now`. */
function recentlyClosed(pr: PrFacts, now: number): boolean {
	if (pr.state === "OPEN" || pr.closedAt === null) return false;
	const at = Date.parse(pr.closedAt);
	return Number.isFinite(at) && now - at <= RECENTLY_CLOSED_MS;
}

/**
 * The one section the PR belongs to, or null when Home doesn't list it (closed
 * longer ago than RECENTLY_CLOSED_MS). `viewerTeams` (`org/slug`) is null when
 * unknown: a team's request then isn't the viewer's. `started`: the viewer's
 * started reviews of this PR. A PR asked only of the viewer's teams is up for
 * grabs until someone (not a bot) reviews it (owner, 2026-10-30); a team's
 * request is never Reviewing on its own.
 */
export function sectionOf(
	pr: PrFacts,
	viewer: string,
	viewerTeams: readonly string[] | null,
	started: readonly StartedReview[],
	now: number,
): SectionId | null {
	if (pr.state !== "OPEN") return recentlyClosed(pr, now) ? "closed" : null;
	if (sameLogin(pr.author.login, viewer)) return "mine";
	if (
		pr.requested.users.some((u) => sameLogin(u, viewer)) ||
		pr.reviewers.some((r) => sameLogin(r, viewer)) ||
		countsAsStarted(started)
	) {
		return "reviewing";
	}
	const askedOfOthers =
		pr.requested.users.length > 0 ||
		pr.requested.teams.some(
			(t) => !(viewerTeams ?? []).some((v) => sameLogin(v, t)),
		);
	const reviewed = pr.reviewers.some(
		(r) => !pr.bots.some((b) => sameLogin(b, r)),
	);
	if (!pr.draft && !askedOfOthers && !reviewed) return "grabs";
	return "other";
}
