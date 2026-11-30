import { type PrAttention, sameLogin } from "../../shared/attention.js";
import {
	fetchPullRequests,
	type PrRef,
	removeRequestedReviewers,
	requestReviewers,
} from "../gh.js";

/**
 * Hand-offs (CAR-47): the GitHub writes that turn a Next line into the
 * attention set, after a verdict posts or from Pass to… Only review
 * requests are written (REST `requested_reviewers`), never assignees.
 * Spec: docs/superpowers/specs/2026-11-12-attention-set-design.md,
 * "Handing off in carbonless".
 */

/**
 * The writes of one hand-off: users or `org/slug` teams. `request`: asked
 * anew (not pending); `resend`: pending, withdrawn and asked again (the
 * author's re-send); `withdraw`: taken out; `keep`: the viewer's login
 * (as the line spells it) when they keep their turn after their review
 * (keepRequest, once GitHub has dropped it), else null.
 */
export interface HandoffPlan {
	request: string[];
	resend: string[];
	withdraw: string[];
	keep: string | null;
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
 * - everyone on the line who isn't pending is requested;
 * - when the viewer is the author, everyone on the line already pending is
 *   re-sent (withdrawn and requested again), so GitHub records the
 *   hand-off as the author's (an event that takes the author out);
 * - the viewer on the line after their review keeps their turn (`keep`):
 *   never a plain request, which GitHub ignores while their request is
 *   still pending and drops seconds later;
 * - withdrawn: only chips the viewer took off the line (`removed`, as the
 *   line was built) that are still pending, and, outside a review, the
 *   viewer when pending and off the line. Nobody the viewer didn't see,
 *   so a reviewer's approval never withdraws another reviewer still asked.
 */
export function planHandoff(p: {
	viewer: string;
	author: string;
	/** GitHub's pending requests now (users and `org/slug` teams). */
	pending: string[];
	/** The Next line. */
	next: string[];
	/** Chips the viewer took off the line, against the set it was built from. */
	removed: string[];
	/** A review just posted (GitHub drops the viewer's own request). */
	afterReview: boolean;
}): HandoffPlan {
	const notAuthor = (x: string) => !sameLogin(x, p.author);
	const line = unique(p.next).filter(notAuthor);
	const byAuthor = sameLogin(p.viewer, p.author);
	const plan: HandoffPlan = {
		request: [],
		resend: [],
		withdraw: [],
		keep: null,
	};
	for (const who of line) {
		if (p.afterReview && sameLogin(who, p.viewer)) plan.keep = who;
		else if (!has(p.pending, who)) plan.request.push(who);
		else if (byAuthor) plan.resend.push(who);
	}
	for (const who of unique(p.removed).filter(notAuthor)) {
		if (has(p.pending, who) && !has(line, who)) plan.withdraw.push(who);
	}
	// GitHub's spelling: the session's viewer is its slug.
	const own = p.pending.find((x) => sameLogin(x, p.viewer));
	if (
		!p.afterReview &&
		own !== undefined &&
		notAuthor(own) &&
		!has(line, own) &&
		!has(plan.withdraw, own)
	) {
		plan.withdraw.push(own);
	}
	return plan;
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
 * Runs `plan` on GitHub, so that nobody pending is lost on the way:
 * 1. the new requests, one call;
 * 2. each re-send on its own: its withdrawal, then its request; a refused
 *    request is sent once more to put it back (and reported);
 * 3. the other withdrawals, only when every request went (a reviewer
 *    passing on leaves only once the next holder is in).
 * Null when all went, else the first failure's message (GitHub's).
 */
export async function applyHandoff(
	ref: PrRef,
	plan: Pick<HandoffPlan, "request" | "resend" | "withdraw">,
): Promise<string | null> {
	let failed: string | null = null;
	let refused = false;
	const run = async (
		list: string[],
		write: typeof requestReviewers,
	): Promise<boolean> => {
		if (list.length === 0) return true;
		const { users, teams } = split(list);
		try {
			await write(ref, users, teams);
			return true;
		} catch (error) {
			failed ??= messageOf(error);
			return false;
		}
	};
	if (!(await run(plan.request, requestReviewers))) refused = true;
	for (const who of plan.resend) {
		if (!(await run([who], removeRequestedReviewers))) continue;
		if (await run([who], requestReviewers)) continue;
		refused = true;
		// Withdrawn but not asked again: put the request back.
		const { users, teams } = split([who]);
		await requestReviewers(ref, users, teams).catch(() => undefined);
	}
	if (refused) return failed;
	await run(plan.withdraw, removeRequestedReviewers);
	return failed;
}

/** keepRequest runs started after verdicts and not yet done. */
const keeping = new Set<Promise<void>>();

/** Resolves once every keepRequest started so far is done (tests). */
export async function keepsSettled(): Promise<void> {
	while (keeping.size > 0) await Promise.all([...keeping]);
}

/** How keepRequest waits between reads (tests swap it). */
export const keepWaits = {
	sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
};

/**
 * Keeps `viewer`'s own review request after they commented: GitHub drops
 * a requested reviewer's request seconds after any comment of theirs, and
 * re-requesting while it's still pending records nothing. So it reads
 * `pulls/<n>` until the request is gone (up to `polls` reads, `everyMs`
 * apart), then requests it once; a request GitHub never drops is never
 * re-sent. Never throws: a failure is logged (it runs after the answer).
 */
export async function keepRequest(
	ref: PrRef,
	viewer: string,
	opts: { polls?: number; everyMs?: number; deps?: HandoffDeps } = {},
): Promise<void> {
	const polls = opts.polls ?? 10;
	const everyMs = opts.everyMs ?? 1000;
	try {
		for (let i = 0; i < polls; i++) {
			if (i > 0) await keepWaits.sleep(everyMs);
			const pr = await fetchPullRequests(ref);
			if (has(pr.users, viewer)) continue;
			await requestReviewers(ref, [viewer], []);
			await opts.deps
				?.refreshPr(ref.owner, ref.repo, ref.number)
				.catch(() => undefined);
			return;
		}
	} catch (error) {
		console.error(
			`crb: keeping ${viewer}'s review request on ${ref.owner}/${ref.repo}#${ref.number}: ${messageOf(error)}`,
		);
	}
}

/**
 * Reads GitHub's pending requests (REST), plans and applies the hand-off,
 * then re-reads the PR into Home when anything was written. A read that
 * fails is the answer's message too: nothing was written.
 */
async function handOff(
	deps: HandoffDeps | undefined,
	ref: PrRef,
	line: { viewer: string; next: string[]; removed: string[] },
	afterReview: boolean,
): Promise<{ failed: string | null; keep: string | null }> {
	let pr: Awaited<ReturnType<typeof fetchPullRequests>>;
	try {
		pr = await fetchPullRequests(ref);
	} catch (error) {
		return {
			failed: `Couldn't read the PR's review requests: ${messageOf(error)}`,
			keep: null,
		};
	}
	const plan = planHandoff({
		...line,
		author: pr.author,
		pending: [...pr.users, ...pr.teams],
		afterReview,
	});
	const failed = await applyHandoff(ref, plan);
	const wrote =
		plan.request.length + plan.resend.length + plan.withdraw.length > 0;
	if (deps && wrote) {
		await deps
			.refreshPr(ref.owner, ref.repo, ref.number)
			.catch(() => undefined);
	}
	return { failed, keep: plan.keep };
}

/**
 * The hand-off after a verdict posted (verdict.ts settle): null, or the
 * message of what failed. Keeping the viewer's turn runs in the
 * background (keepRequest), never delaying or failing the answer.
 */
export async function handOffAfterReview(
	deps: HandoffDeps | undefined,
	ref: PrRef,
	line: { viewer: string; next: string[]; removed: string[] },
	keep: { polls?: number; everyMs?: number } = {},
): Promise<string | null> {
	const done = await handOff(deps, ref, line, true);
	if (done.keep !== null) {
		const kept = keepRequest(ref, done.keep, {
			...keep,
			...(deps ? { deps } : {}),
		});
		keeping.add(kept);
		void kept.finally(() => keeping.delete(kept));
	}
	return done.failed;
}

/** Pass to…: hands the turn to the Next line; answers the set after it. */
export async function passTurn(
	deps: HandoffDeps,
	ref: PrRef,
	line: { viewer: string; next: string[]; removed: string[] },
): Promise<{ attention: PrAttention; failed?: string }> {
	const { failed } = await handOff(deps, ref, line, false);
	const attention = await deps.attentionOf(ref.owner, ref.repo, ref.number);
	return failed === null ? { attention } : { attention, failed };
}
