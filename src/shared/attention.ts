/**
 * A PR's attention set (CAR-47): who holds its turn now, and why. Computed
 * from GitHub's review requests and reviews alone
 * (src/server/attention/fold.ts), the same for every viewer.
 * Spec: docs/superpowers/specs/2026-11-12-attention-set-design.md.
 */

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
const MAX_NEXT = 20;
/** A Next line's entry: a GitHub login, or a team as `org/slug`. */
const NEXT_ENTRY =
	/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\/[A-Za-z0-9_.-]{1,100})?$/;

/** Why `next` is no Next line to send (a hand-off's), or null when it is one. */
export function nextProblem(next: unknown): string | null {
	if (
		!Array.isArray(next) ||
		next.length === 0 ||
		next.length > MAX_NEXT ||
		!next.every((x) => typeof x === "string" && NEXT_ENTRY.test(x))
	) {
		return `next must be 1 to ${MAX_NEXT} GitHub logins or org/team names`;
	}
	return null;
}
