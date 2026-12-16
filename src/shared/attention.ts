/**
 * A PR's attention set (CAR-47): who holds its turn now, and why. Computed
 * from GitHub's review requests and reviews alone
 * (src/server/attention/fold.ts), the same for every viewer.
 * Spec: docs/superpowers/specs/2026-11-12-attention-set-design.md.
 */

import type { Person } from "./home.js";

/** Why a holder holds the set. */
export type AttentionKind =
	| "requested"
	| "rerequested"
	| "kept"
	| "changes-requested"
	| "commented"
	| "approved"
	| "reviewed"
	| "merge"
	| "request-review"
	| "nobody-else"
	| "author"
	| "draft"
	| "pending";

export interface AttentionHolder {
	/** GitHub's spelling; `org/slug` for a team. */
	login: string;
	kind: AttentionKind;
	/** The exact text of reasonText(kind, by). */
	reason: string;
	/** ISO; null when unknown (seeded, or the default author with no event). */
	since: string | null;
	team?: true;
}

export type Opinion =
	| "requested"
	| "approved"
	| "changes-requested"
	| "commented"
	| "dismissed";

/** One PR's set and what a Next line needs. */
export interface PrAttention {
	/** [] when merged or closed. */
	holders: AttentionHolder[];
	author: string;
	/** Everyone requested or who reviewed (not the author, not bots), with their latest opinion. */
	reviewers: { login: string; opinion: Opinion; team?: true }[];
	state: "OPEN" | "MERGED" | "CLOSED";
	draft: boolean;
	/**
	 * Answered from old details while the PR is read again (CAR-463,
	 * `GET /api/attention/…`); `?fresh=1` waits for that read.
	 */
	refreshing?: true;
	/**
	 * Everyone the PR's facts list with their GitHub avatar (the author,
	 * requested reviewers and teams, reviewers, other actors), by lowercased
	 * login (teams by `org/slug`): what the page draws them with (CAR-529).
	 */
	people?: Record<string, Person>;
}

/**
 * A holder's reason. `by`: who made the request, or who reviewed (for
 * changes-requested, commented, approved, reviewed). Text from GitHub:
 * shown as React text only, never HTML.
 */
export function reasonText(kind: AttentionKind, by = ""): string {
	switch (kind) {
		case "requested":
			return `review requested by ${by}`;
		case "rerequested":
			return `review re-requested by ${by}`;
		case "kept":
			return "kept their turn";
		case "changes-requested":
			return `changes requested by ${by}`;
		case "commented":
			return `${by} commented`;
		case "approved":
			return `approved by ${by}`;
		case "reviewed":
			return `${by} reviewed`;
		case "merge":
			return "approved, merge";
		case "request-review":
			return "request review";
		case "nobody-else":
			return "nobody else";
		case "author":
			return "author";
		case "draft":
			return "draft";
		case "pending":
			return "review requested";
	}
}

/** The most people a Next line may hand to. */
export const MAX_NEXT = 20;
/**
 * A Next line's entry: a GitHub login (an Enterprise Managed User's has a
 * `_`), or a team as `org/slug`.
 */
const NEXT_ENTRY =
	/^[A-Za-z0-9][A-Za-z0-9_-]{0,38}(?:\/[A-Za-z0-9_.-]{1,100})?$/;

/** Whether `x` can be on a Next line: a login or `org/slug`. */
export const isNextEntry = (x: unknown): x is string =>
	typeof x === "string" && NEXT_ENTRY.test(x);

/** Why `next` is no Next line to send (a hand-off's), or null when it is one. */
export function nextProblem(next: unknown): string | null {
	if (
		!Array.isArray(next) ||
		next.length === 0 ||
		next.length > MAX_NEXT ||
		!next.every(isNextEntry)
	) {
		return `next must be 1 to ${MAX_NEXT} GitHub logins or org/team names`;
	}
	return null;
}

/** The most chips a line can lose: everyone it was built with. */
const MAX_REMOVED = 100;

/** Why `removed` (the chips taken off a line) can't be used, or null. */
export function removedProblem(removed: unknown): string | null {
	if (
		!Array.isArray(removed) ||
		removed.length > MAX_REMOVED ||
		!removed.every(isNextEntry)
	) {
		return `removed must be at most ${MAX_REMOVED} GitHub logins or org/team names`;
	}
	return null;
}

/**
 * Why a verdict's line (`next`, `removed`) can't be handed off, in the
 * reviewer's words (the card's notice: "Posted; not handed on: …"), or
 * null. A login from the line is shown as text, cut at 60 characters.
 */
export function lineProblem(next: unknown, removed: unknown): string | null {
	if (!Array.isArray(next) || next.length === 0) {
		return "no one on the Next line";
	}
	if (next.length > MAX_NEXT) {
		return `more than ${MAX_NEXT} people on the Next line`;
	}
	const off = removed === undefined ? [] : removed;
	if (!Array.isArray(off) || off.length > MAX_REMOVED) {
		return "the Next line's changes couldn't be read";
	}
	const bad = [...next, ...off].find((x) => !isNextEntry(x));
	if (bad !== undefined) {
		const text = String(bad);
		const shown = text.length > 60 ? `${text.slice(0, 59)}…` : text;
		return `${shown} isn't a GitHub login`;
	}
	return null;
}

/**
 * The chips taken off a line: those of `built` (the pre-fill it started
 * from) not on `now`.
 */
export const removedFrom = (built: readonly string[], now: readonly string[]) =>
	built.filter((b) => !now.some((n) => sameLogin(n, b)));

/**
 * The same GitHub login, any case. A session's viewer is its slug
 * (lowercase, anything outside [a-z0-9-] a "-"), which a real login equals
 * lowercased.
 */
export const sameLogin = (a: string, b: string) => {
	const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9/-]/g, "-");
	return slug(a) === slug(b);
};

/** A Next line's pre-fill (CAR-47 spec, "The Next line" and "Pass to…"). */
export interface NextPrefill {
	/** On the line, in order. */
	logins: string[];
	/** Shown, can't be removed. */
	locked: string[];
	/** Offered greyed, with a tooltip; never on the line. */
	disabled: string[];
}

/**
 * Who a Next line starts with:
 * - the author, sending a review (or passing while they hold the set):
 *   every reviewer who hasn't approved (dismissed approvals included); with
 *   none, in review mode, the author's own chip, locked (the set is never
 *   empty);
 * - a reviewer's review: the holders but the viewer (other pending
 *   reviewers stay: an approval never takes their turn), and the author,
 *   locked (the review hands the PR to them);
 * - a reviewer's Pass (or the author's, while others hold): the holders
 *   but the viewer; the author locked when holding, else disabled (only a
 *   review hands back to them).
 * Teams are chips of their own.
 */
export function nextPrefill(
	a: PrAttention,
	viewer: string,
	mode: "review" | "pass",
): NextPrefill {
	const p = prefill(a, viewer, mode);
	// No author known (an account GitHub lost): no chip for them.
	const known = (list: string[]) => list.filter((x) => x !== "");
	return {
		logins: known(p.logins),
		locked: known(p.locked),
		disabled: known(p.disabled),
	};
}

function prefill(
	a: PrAttention,
	viewer: string,
	mode: "review" | "pass",
): NextPrefill {
	const isAuthor = sameLogin(viewer, a.author);
	const holders = a.holders.map((h) => h.login);
	const authorHolds = holders.some((h) => sameLogin(h, a.author));
	const others = holders.filter(
		(h) => !sameLogin(h, viewer) && !sameLogin(h, a.author),
	);
	if (isAuthor && (mode === "review" || authorHolds)) {
		const logins = a.reviewers
			.filter((r) => r.opinion !== "approved")
			.map((r) => r.login);
		if (logins.length === 0 && mode === "review") {
			return { logins: [a.author], locked: [a.author], disabled: [] };
		}
		return { logins, locked: [], disabled: [] };
	}
	if (isAuthor) return { logins: others, locked: [], disabled: [] };
	if (mode === "review") {
		return { logins: [a.author, ...others], locked: [a.author], disabled: [] };
	}
	return authorHolds
		? { logins: [a.author, ...others], locked: [a.author], disabled: [] }
		: { logins: others, locked: [], disabled: [a.author] };
}
