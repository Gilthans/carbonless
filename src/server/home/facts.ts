import type { Coverage, HomeRow, Person } from "../../shared/home.js";

/**
 * One PR as Home needs it from GitHub (prFacts.ts reads it): what the
 * sections, the turn rules and a row show. Logins are GitHub's spelling;
 * every comparison is case-insensitive (sameLogin).
 */
export interface PrFacts {
	owner: string;
	repo: string;
	number: number;
	title: string;
	url: string;
	author: Person;
	draft: boolean;
	state: HomeRow["state"];
	/** When it was merged or closed; null while open. */
	closedAt: string | null;
	/** The PR's head commit (`headRefOid`); "" when GitHub gave none. */
	headOid: string;
	/** GitHub's `updatedAt`: any push, comment, review or state change. */
	updatedAt: string;
	/** GitHub's `createdAt`: when the PR was opened; "" when GitHub gave none. */
	createdAt: string;
	checks: HomeRow["checks"];
	decision: HomeRow["decision"];
	unresolvedThreads: number;
	/** Pending review requests (GitHub drops one once its reviewer submits). */
	requested: {
		users: string[];
		/** `org/slug`. */
		teams: string[];
	};
	/** Logins (not the author) who submitted a review or a review comment. */
	reviewers: string[];
	/** Those of `reviewers` who are bots (GitHub's Bot type, or a login ending `[bot]`). */
	bots: string[];
	/**
	 * Each login's last activity on the PR (a commit, a comment, a review):
	 * ISO time, by lowercased login.
	 */
	lastActivity: Record<string, string>;
	/** Review-request events and submitted reviews, oldest first (the last ATTENTION_WINDOW). */
	attentionEvents: AttentionEvent[];
	/**
	 * The reviews window's oldest time when the window is full (older
	 * reviews weren't read), else null: a hand-off review may lie before it.
	 */
	reviewsFrom: string | null;
	/** Each reviewer's latest review state (latestReviews), by lowercased login; the author never. */
	opinions: Record<string, ReviewState>;
	/** Avatars of the people above (author, requested, reviewers), by lowercased login; teams by `org/slug`. */
	people: Record<string, Person>;
}

export type ReviewState =
	| "APPROVED"
	| "CHANGES_REQUESTED"
	| "COMMENTED"
	| "DISMISSED";

/**
 * What moves a PR's attention set (src/server/attention/fold.ts): a review
 * request made or withdrawn, or a submitted review. `who` is a login, or
 * `org/slug` for a team (`team: true`); `by` the actor. `summary`: the
 * review has a non-empty body (only then does a Comment hand off).
 */
export type AttentionEvent =
	| {
			type: "requested";
			who: string;
			team: boolean;
			by: string;
			byBot: boolean;
			at: string;
	  }
	| {
			type: "request-removed";
			who: string;
			team: boolean;
			by: string;
			byBot: boolean;
			at: string;
	  }
	| {
			type: "review";
			by: string;
			byBot: boolean;
			state: ReviewState;
			summary: boolean;
			at: string;
	  };

export const sameLogin = (a: string, b: string) =>
	a.toLowerCase() === b.toLowerCase();

export const prSlug = (p: { owner: string; repo: string; number: number }) =>
	`${p.owner.toLowerCase()}/${p.repo.toLowerCase()}#${p.number}`;

/**
 * A review the viewer has started (has a patch set in), from the cache
 * clones (started.ts). `asOf` reviews are dev mode: never counted as started.
 */
export interface StartedReview {
	owner: string;
	repo: string;
	number: number;
	/** Review id. */
	id: string;
	/** The head a `crb --head` review is pinned on; null for the PR's plain review. */
	pinnedHead: string | null;
	/** The head of the viewer's patch set: what the coverage is of. */
	head: string;
	asOf: string | null;
	/**
	 * Absent when not asked for (a repo outside the view: never shown);
	 * null when asked but not counted (the patch set's commits not readable
	 * in the clone): never a count of nothing (CAR-336, principle 8).
	 */
	coverage?: Coverage | null;
	/** The viewer's last event in the review's progress ref. */
	lastActedAt: string;
}
