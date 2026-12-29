/**
 * Merging a PR from crb (CAR-454): what GitHub says the viewer may do now
 * (`GET /api/r/<id>/merge`), and the writes they make on the banner
 * (`POST /api/r/<id>/merge`, `POST /api/r/<id>/merge/prefs`).
 */

/** GitHub's merge methods (PullRequestMergeMethod), in GitHub's menu order. */
export const MERGE_METHODS = ["MERGE", "SQUASH", "REBASE"] as const;
export type MergeMethod = (typeof MERGE_METHODS)[number];

/** A method's name in the menu. */
export const METHOD_LABELS: Record<MergeMethod, string> = {
	MERGE: "Merge commit",
	SQUASH: "Squash",
	REBASE: "Rebase",
};

/** How long the armed Merge button waits for its confirming click. */
export const MERGE_ARM_MS = 5_000;

/**
 * A confirm this soon after the arm is ignored (a double click, a bounce,
 * a held key), as are a held key's repeats.
 */
export const MERGE_CONFIRM_MIN_MS = 500;

/**
 * The banner's one-click buttons (Delete branch, Remove from queue) ignore
 * clicks this soon after they appear, where the clicks that merged or
 * queued may still land.
 */
export const MERGE_CLICK_GUARD_MS = 1_000;

const FULL_OID = /^[0-9a-f]{40}$/;

/**
 * The head the page shows, which a merge must expect: the head Files
 * changed shows (`viewed`: from its own parsed comparison, on that page
 * only, once its diff has loaded) when it is exactly GitHub's head (a full
 * lowercase SHA: no prefix, no case folding), else the session's snapshot
 * head (the patch set's once started, or the pinned head). Never GitHub's
 * head just because it was read: that is code the reviewer may not have
 * seen.
 */
export function shownHeadFor(
	snapshotHead: string,
	viewed: string | null,
	gitHubHead: string,
): string {
	return viewed !== null && FULL_OID.test(viewed) && viewed === gitHubHead
		? gitHubHead
		: snapshotHead;
}

/** The pages a merge block can sit on. */
export type MergePage = "overview" | "files" | "verdict";

/**
 * Whether the merge block shows on `page` (the owner, 2026-12-07: "if I'm
 * the author of the PR, the block should appear like today; if I'm not,
 * the block should only appear under the "Final Verdict" tab"): every
 * page for the PR's author, the Final Verdict alone for anyone else.
 */
export function mergeBlockOn(page: MergePage, yours: boolean): boolean {
	return yours || page === "verdict";
}

/** A commit title and message (merge and squash only). */
export interface MergeMessage {
	title: string;
	body: string;
}

/**
 * What the merge banner offers, from GitHub's facts alone (never crb's
 * coverage or the shape of history):
 * - "merge": GitHub would merge it now (Merge);
 * - "enqueue": its base needs a merge queue and GitHub would take it
 *   (Merge when ready);
 * - "queued": it is in the merge queue (its state, Remove from queue);
 * - "delete-branch": merged, its head branch still there and the viewer
 *   may delete it (Delete branch);
 * - null: nothing (closed, a draft, conflicting, blocked, behind, no
 *   permission, as of a cutoff, or GitHub couldn't be read).
 */
export type MergeOffer = "merge" | "enqueue" | "queued" | "delete-branch";

export interface MergeFacts {
	offer: MergeOffer | null;
	/**
	 * GitHub is still working out whether it can merge (mergeable or
	 * mergeStateStatus UNKNOWN):
	 * the page asks again a few times, briefly.
	 */
	computing: boolean;
	/** The PR's head on GitHub at this read: what a merge expects. */
	headOid: string;
	/** The methods the repo allows (none offered for a merge queue). */
	methods: MergeMethod[];
	/**
	 * The method shown first: the viewer's last used on this repo while it
	 * still allows it, else GitHub's default for them, else the first allowed.
	 */
	method: MergeMethod | null;
	/** Whether the commit message box opens by default (remembered per repo). */
	edit: boolean;
	/** GitHub's own title and message for a merge and a squash. */
	messages: Partial<Record<MergeMethod, MergeMessage>>;
	/** In the merge queue: its position (1 is next) and GitHub's state. */
	queue: { position: number | null; state: string } | null;
	/** The head branch's name ("delete-branch"). */
	branch: string | null;
	/**
	 * Nothing can change any more (closed, or merged with no branch left
	 * to delete): the page stops asking.
	 */
	final: boolean;
	/**
	 * GitHub says the PR is merged (its state MERGED): the page shows it
	 * merged at once, before its other reads catch up (CAR-572).
	 */
	merged: boolean;
	/** The viewer is the PR's author (GitHub's viewerDidAuthor). */
	yours: boolean;
	/** Why GitHub couldn't be read (no banner then). */
	error?: string;
}

/** `POST /api/r/<id>/merge`: one write, on the reviewer's click. */
export type MergeRequest =
	| {
			action: "merge";
			/** The head the page shows: GitHub refuses to merge another. */
			headOid: string;
			method: MergeMethod;
			/** The reviewer's own title and message (the box open), else GitHub's. */
			message?: MergeMessage;
	  }
	| { action: "enqueue"; headOid: string }
	| { action: "dequeue" }
	| { action: "delete-branch" };

/** `POST /api/r/<id>/merge/prefs`: the reviewer's choices on this repo. */
export interface MergePrefs {
	method?: MergeMethod;
	edit?: boolean;
}

/** Longest commit title and message crb sends (GitHub's own limits are larger). */
export const MAX_MERGE_TITLE = 1_000;
export const MAX_MERGE_BODY = 65_000;

const isMethod = (v: unknown): v is MergeMethod =>
	typeof v === "string" && (MERGE_METHODS as readonly string[]).includes(v);

const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** Why `body` is no MergeRequest, or null when it is one. */
export function mergeRequestProblem(body: unknown): string | null {
	if (typeof body !== "object" || body === null) return "Not a merge request";
	const b = body as Record<string, unknown>;
	switch (b.action) {
		case "merge": {
			if (typeof b.headOid !== "string" || !OID.test(b.headOid)) {
				return "headOid must be a commit id";
			}
			if (!isMethod(b.method)) return "method must be MERGE, SQUASH or REBASE";
			if (b.message === undefined) return null;
			const m = b.message as Record<string, unknown> | null;
			if (
				typeof m !== "object" ||
				m === null ||
				typeof m.title !== "string" ||
				typeof m.body !== "string"
			) {
				return "message must have a title and a body";
			}
			if (b.method === "REBASE") return "A rebase takes no message";
			if (m.title.trim() === "") return "The commit title is empty";
			if (m.title.length > MAX_MERGE_TITLE)
				return "The commit title is too long";
			if (m.body.length > MAX_MERGE_BODY)
				return "The commit message is too long";
			return null;
		}
		case "enqueue":
			return typeof b.headOid === "string" && OID.test(b.headOid)
				? null
				: "headOid must be a commit id";
		case "dequeue":
		case "delete-branch":
			return null;
		default:
			return "action must be merge, enqueue, dequeue or delete-branch";
	}
}

/** Why `body` is no MergePrefs, or null when it is one. */
export function mergePrefsProblem(body: unknown): string | null {
	if (typeof body !== "object" || body === null) return "Not merge preferences";
	const b = body as Record<string, unknown>;
	if (b.method !== undefined && !isMethod(b.method)) {
		return "method must be MERGE, SQUASH or REBASE";
	}
	if (b.edit !== undefined && typeof b.edit !== "boolean") {
		return "edit must be true or false";
	}
	return null;
}

/** What the merge block will likely offer (PrOverview.mergeHint). */
export interface MergeHint {
	offer: MergeOffer | null;
	yours: boolean;
}

/**
 * The overview's guess at the merge block (CAR-594), from facts the
 * overview read already has (no field of its own: GitHub's merge state
 * slows that read by a third). Only where the block's place is kept until
 * `/merge` answers, never what it shows. Where the facts can't tell, it
 * guesses the more common answer: open, not a draft, mergeable, approved
 * with no change request standing and every check passing is "merge"
 * (an unapproved PR is most often blocked on its review); merged is no
 * block (most repos delete the branch, or the author does at once).
 */
export function guessMergeHint(o: {
	state: "OPEN" | "CLOSED" | "MERGED";
	isDraft: boolean;
	mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
	youAuthor: boolean;
	reviews: { opinion?: string }[];
	checks: { status: "failing" | "pending" | "passing" }[];
}): MergeHint {
	const yours = o.youAuthor;
	if (o.state !== "OPEN" || o.isDraft || o.mergeable !== "MERGEABLE") {
		return { offer: null, yours };
	}
	const opinions = o.reviews.map((r) => r.opinion);
	const approved =
		opinions.includes("APPROVED") && !opinions.includes("CHANGES_REQUESTED");
	const green = o.checks.every((c) => c.status === "passing");
	return { offer: approved && green ? "merge" : null, yours };
}
