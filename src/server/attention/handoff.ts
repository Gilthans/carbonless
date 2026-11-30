import type { PrAttention } from "../../shared/attention.js";
import {
	fetchPullRequests,
	type PrRef,
	removeRequestedReviewers,
	requestReviewers,
} from "../gh.js";
import { slugify } from "../slug.js";

/**
 * Hand-offs (CAR-47): the GitHub writes that turn a Next line into the
 * attention set, after a verdict posts or from Pass to… Only review
 * requests are written (REST `requested_reviewers`), never assignees.
 * Spec: docs/superpowers/specs/2026-11-12-attention-set-design.md,
 * "Handing off in carbonless".
 */

/** The writes of one hand-off: users or `org/slug` teams; a re-send is in both. */
export interface HandoffPlan {
	withdraw: string[];
	request: string[];
}

/** What a hand-off needs of Home (HomeService). */
export interface HandoffDeps {
	attentionOf(
		owner: string,
		repo: string,
		number: number,
	): Promise<PrAttention>;
	refreshPr(owner: string, repo: string, number: number): Promise<void>;
}

/** The same GitHub login, any case (the session's viewer is its slug). */
const sameLogin = (a: string, b: string) => slugify(a) === slugify(b);
const has = (list: readonly string[], login: string) =>
	list.some((x) => sameLogin(x, login));

/** `list` without repeats (case-insensitively), in order. */
function unique(list: readonly string[]): string[] {
	const out: string[] = [];
	for (const x of list) if (!has(out, x)) out.push(x);
	return out;
}

/**
 * The writes that make the set what the Next line shows:
 * - the author is never written (on the line only as the locked default);
 * - everyone on the line who isn't pending is requested; the viewer on the
 *   line after a review (keeping their turn) always is;
 * - when the viewer is the author, everyone on the line already pending is
 *   withdrawn and requested again, so GitHub records the hand-off as the
 *   author's (an event that takes the author out);
 * - withdrawn otherwise: only pending holders the viewer took off the line
 *   (holders ∩ pending − next), and the viewer when pending and off it.
 *   Nobody else, so a reviewer's approval never withdraws another
 *   reviewer still asked.
 */
export function planHandoff(p: {
	viewer: string;
	author: string;
	/** The set's logins before the send. */
	holders: string[];
	/** GitHub's pending requests now (users and `org/slug` teams). */
	pending: string[];
	/** The Next line. */
	next: string[];
	/** A review just posted (it dropped the viewer's own request). */
	afterReview: boolean;
}): HandoffPlan {
	const notAuthor = (x: string) => !sameLogin(x, p.author);
	const line = unique(p.next).filter(notAuthor);
	const byAuthor = sameLogin(p.viewer, p.author);
	const withdraw: string[] = [];
	const request: string[] = [];
	for (const who of line) {
		if (p.afterReview && sameLogin(who, p.viewer)) {
			request.push(who);
		} else if (!has(p.pending, who)) {
			request.push(who);
		} else if (byAuthor) {
			withdraw.push(who);
			request.push(who);
		}
	}
	for (const who of unique(p.holders).filter(notAuthor)) {
		if (has(p.pending, who) && !has(line, who) && !has(withdraw, who)) {
			withdraw.push(who);
		}
	}
	if (
		notAuthor(p.viewer) &&
		has(p.pending, p.viewer) &&
		!has(line, p.viewer) &&
		!has(withdraw, p.viewer)
	) {
		withdraw.push(p.viewer);
	}
	return { withdraw, request };
}

const split = (list: string[]) => ({
	users: list.filter((x) => !x.includes("/")),
	teams: list.filter((x) => x.includes("/")),
});

const messageOf = (error: unknown) =>
	error instanceof Error && error.message
		? error.message
		: "GitHub refused the hand-off";

/**
 * Runs `plan` on GitHub, in the order that never empties the set on the
 * way (the fold gives an empty set to the author): the re-sends'
 * withdrawals first (each must land before its request), then the
 * requests, then the other withdrawals (a reviewer passing on leaves only
 * once the next holder is in; not at all when the requests were refused).
 * At most one call each; a failed withdrawal doesn't stop the requests.
 * Null when all went, else the first failure's message (GitHub's).
 */
export async function applyHandoff(
	ref: PrRef,
	plan: HandoffPlan,
): Promise<string | null> {
	let failed: string | null = null;
	const run = async (
		list: string[],
		write: typeof requestReviewers,
	): Promise<void> => {
		if (list.length === 0) return;
		const { users, teams } = split(list);
		try {
			await write(ref, users, teams);
		} catch (error) {
			failed ??= messageOf(error);
		}
	};
	const resent = plan.withdraw.filter((x) => has(plan.request, x));
	await run(resent, removeRequestedReviewers);
	const before = failed;
	await run(plan.request, requestReviewers);
	// A refused request keeps the rest where they are: nobody leaves the
	// set for a holder who never came in (a turn lost as a side effect).
	if (failed !== null && before === null) return failed;
	await run(
		plan.withdraw.filter((x) => !has(resent, x)),
		removeRequestedReviewers,
	);
	return failed;
}

/**
 * Reads what a plan needs (GitHub's pending requests by REST, the set
 * from Home), plans and applies it, then re-reads the PR into Home when
 * anything was written. Reads that fail throw (GhError), before any
 * write; a failed write is the answer's message.
 */
async function handOff(
	deps: HandoffDeps | undefined,
	ref: PrRef,
	viewer: string,
	next: string[],
	afterReview: boolean,
): Promise<string | null> {
	const pr = await fetchPullRequests(ref);
	const pending = [...pr.users, ...pr.teams];
	const before = deps
		? await deps.attentionOf(ref.owner, ref.repo, ref.number)
		: undefined;
	const plan = planHandoff({
		viewer,
		author: pr.author || before?.author || "",
		// Without Home, GitHub's pending requests stand in for the set.
		holders: before ? before.holders.map((h) => h.login) : pending,
		pending,
		next,
		afterReview,
	});
	const failed = await applyHandoff(ref, plan);
	if (deps && (plan.withdraw.length > 0 || plan.request.length > 0)) {
		await deps
			.refreshPr(ref.owner, ref.repo, ref.number)
			.catch(() => undefined);
	}
	return failed;
}

/** The hand-off after a verdict posted (verdict.ts settle): null, or GitHub's message. */
export function handOffAfterReview(
	deps: HandoffDeps | undefined,
	ref: PrRef,
	viewer: string,
	next: string[],
): Promise<string | null> {
	return handOff(deps, ref, viewer, next, true);
}

/** Pass to…: hands the turn to the Next line; answers the set after it. */
export async function passTurn(
	deps: HandoffDeps,
	ref: PrRef,
	viewer: string,
	next: string[],
): Promise<{ attention: PrAttention; failed?: string }> {
	const failed = await handOff(deps, ref, viewer, next, false);
	const attention = await deps.attentionOf(ref.owner, ref.repo, ref.number);
	return failed === null ? { attention } : { attention, failed };
}
