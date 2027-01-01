// Home's contract between the server (src/server/home) and the page
// (src/web/home). Spec: docs/superpowers/specs/2026-10-28-home-and-always-on-server-design.md.

import type { PrAttention } from "./attention.js";
import type { Path, Score } from "./triage.js";

/** "turn": Your turn, the open PRs whose attention set holds the viewer (CAR-47). */
export type SectionId =
	"turn" | "mine" | "reviewing" | "grabs" | "other" | "closed";
export interface Person {
	login: string;
	avatarUrl: string;
}
export interface Coverage {
	done: number;
	total: number;
	unit: "lines" | "files";
}
export interface RowReview {
	id: string; // review id, for /r/<id>
	label: string; // "head", or the pinned head's 7-char sha
	pinnedHead: string | null;
	/**
	 * Null: not counted (its patch set's commits not readable yet), shown
	 * as such, never as "0 / 0" (CAR-336, principle 8).
	 */
	coverage: Coverage | null;
	lastActedAt: string;
	/** The PR's head moved past the head this review's patch set is on. */
	headMoved: boolean;
}
export interface Annotations {
	snooze?: { until: string; wakeOnActivity: boolean; at: string };
	note?: string;
}
export interface HomeRow {
	owner: string;
	repo: string;
	number: number;
	/**
	 * Its details were read long ago (STALE_DETAILS_MS, CAR-415):
	 * "refreshing" while its repo's read is out (shown greyed and busy),
	 * "unrefreshed" once a read ended without it (a failure: marked).
	 * Absent: fresh enough.
	 */
	stale?: "refreshing" | "unrefreshed";
	/** The one section it belongs to (the page merges every repo's rows). */
	section: SectionId;
	title: string;
	url: string;
	author: Person;
	draft: boolean;
	state: "OPEN" | "MERGED" | "CLOSED";
	closedAt: string | null;
	updatedAt: string; // last GitHub activity, the row's age
	/**
	 * When the PR was opened (GitHub's createdAt); "" when GitHub gave
	 * none. Missing in an answer saved before it (CAR-453): its cell spins
	 * until the next read, never empty.
	 */
	createdAt: string;
	checks: "passing" | "failing" | "running" | null;
	decision: "approved" | "changes-requested" | null;
	unresolvedThreads: number;
	/** Who holds the PR's turn, and why (src/server/attention/fold.ts). */
	attention: PrAttention;
	/**
	 * Everyone requested as a reviewer or who submitted a review (teams as
	 * `org/slug`), the viewer first if present, the author never.
	 */
	reviewers: string[];
	/** Avatars for the holders, `attention.reviewers` and `reviewers`. */
	people: Record<string, Person>;
	annotations: Annotations;
	hidden: "snoozed" | null;
	woke: { at: string; by: "activity" | "time" } | null;
	reviews: RowReview[]; // started reviews, newest activity first; [] when none
}
export interface HomeSection {
	id: SectionId;
	rows: HomeRow[];
} // hidden rows included, flagged; newest updatedAt first
/** GET /api/home: everything Home shows that isn't one repo's. */
export interface HomeView {
	viewer: Person;
	view: { name: string; repos: string[] };
	configProblems: string[];
	/** Why the viewer's login can't be read (offline, logged out); null when it can. */
	viewerError: string | null;
	/** The config's refresh.minutes: how often the page reads each repo again. */
	refreshMinutes: number;
	/**
	 * Repos (`owner/repo`, lowercased) of the viewer's started reviews,
	 * newest activity first, in the view or not: the view dialog suggests
	 * the ones it doesn't list.
	 */
	startedRepos: string[];
}
/** GET /api/home/repos/:owner/:repo: one view repo's rows. */
export interface RepoHome {
	repo: string; // owner/repo, lowercased
	rows: HomeRow[]; // every section's, unordered (composeSections orders them)
	refreshedAt: string | null; // the last read of GitHub that worked
	error: string | null; // the last read's failure, rows kept
	/** Reads in a row that failed: the page backs off (doubling, up to 30 min). */
	failures: number;
	/**
	 * False while the repo's first read is still landing: `rows` are those
	 * read so far (newest updatedAt first), more are coming. Never a count
	 * or an empty state yet (principle 8). Absent (an older answer): true.
	 */
	complete?: boolean;
	/** Batches of the first read in so far: the page's next ask sends it as `seen`. */
	progress?: number;
	/**
	 * True while a read of a repo read before is out: `rows` are the last
	 * whole list, newer ones are coming (CAR-415). The page asks again at
	 * once with `wait`, and the server answers as that read ends. Absent
	 * (an older answer): false.
	 */
	refreshing?: boolean;
	/**
	 * The login its rows were folded for (CAR-462): one other than the
	 * view's (a gh account switch the view hasn't caught up with) has the
	 * page ask for the view again. "" while none is known.
	 */
	viewer?: string;
}
/**
 * A row's triage (CAR-604): what an analysis of the PR says, or where one
 * is. A run under way or that failed is shown over an older analysis.
 */
export type TriageSlot = (
	| {
			/** `none`: not analyzed; `queued`: others go first; `waiting`: asked, with no agent there to answer. */
			state: "none" | "queued" | "waiting" | "running";
	  }
	| { state: "failed"; error: string }
	| {
			state: "done";
			/** What the reviewer chose on the version analyzed, else what the agent recommends. */
			path: Path;
			/** The agent's reason for what it recommends. */
			reason: string;
			/** The highest score on the page, the reviewer's where they edited. */
			score: Score;
			/** The PR was pushed since. */
			older: boolean;
			/** What the agent recommends, once the reviewer chose (`path`). */
			suggested?: Path;
	  }
) & {
	/** The review's id, for its Overview; absent while there is none. */
	review?: string;
};
/** Where a PR's slot is in TriageSlots. */
export const slotKey = (pr: {
	owner: string;
	repo: string;
	number: number;
}): string => `${pr.owner}/${pr.repo}#${pr.number}`.toLowerCase();
/**
 * GET /api/home/triage, from this machine alone (never GitHub), and what
 * POST /api/home/triage/analyze `{ prs: [{ owner, repo, number }] }` answers
 * (202): a slot for every open PR Home knows that the viewer didn't write,
 * by slotKey, and for a merged or closed one that was analyzed.
 */
export interface TriageSlots {
	slots: Record<string, TriageSlot>;
}
export type AnnotationOp =
	| { op: "snooze"; until: string; wakeOnActivity: boolean }
	| { op: "note"; text: string }
	| { op: "wake" }; // clears the snooze
export interface SearchResult {
	repos: { name: string; inView: boolean; openCount: number | null }[];
	prs: {
		owner: string;
		repo: string;
		number: number;
		title: string;
		author: Person;
		state: HomeRow["state"];
		updatedAt: string;
		hidden: HomeRow["hidden"];
	}[];
	scope: string | null; // "owner/repo" when the query named one
	/** A bare number (`123`, `#123`): that PR in each candidate repo, shown first. */
	numbered?: { number: number; prs: SearchResult["prs"]; pending: boolean };
	pending: boolean; // a GitHub search is still running; ask again
	reposPending: boolean; // the viewer's repo list isn't in yet: Repos shows a spinner (pending too)
	error?: string; // the GitHub search failed (not pending); the rest still shows
}
/** GET /api/home/people: who the people picker suggests for `q`. */
export interface PeopleResult {
	close: Person[]; // the viewer's orgs' members and the people on their repos' PRs
	others: Person[]; // GitHub's user search, from 2 characters; none of `close`
	pending: boolean; // the org members or the user search are still coming; ask again
	error?: string; // a GitHub read failed (not pending); the rest still shows
}
