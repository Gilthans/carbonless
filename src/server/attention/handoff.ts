import {
	type AttentionKind,
	type PrAttention,
	sameLogin,
} from "../../shared/attention.js";
import {
	fetchPullRequests,
	fetchRequestRemovals,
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
	/** `own`: a read of its own, begun after the hand-off's write. */
	attentionOf(
		owner: string,
		repo: string,
		number: number,
		opts?: { own?: boolean },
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
	const lost: string[] = [];
	let lostWhy: string | null = null;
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
		try {
			await requestReviewers(ref, users, teams);
		} catch (error) {
			// Still gone: say whose, not only GitHub's words.
			lost.push(who);
			lostWhy ??= messageOf(error);
		}
	}
	if (lost.length > 0) {
		return `${lost.join(", ")} ${lost.length === 1 ? "was" : "were"} no longer asked for a review: ${lostWhy ?? failed}`;
	}
	if (refused) return failed;
	await run(plan.withdraw, removeRequestedReviewers);
	return failed;
}

/** A keepRequest under way: a later hand-off on its PR, or the server closing, stops it. */
interface Keep {
	done: Promise<void>;
	stopped: boolean;
	stop: () => void;
	/** Its request's end, once it is on its way (never rejects). */
	asking: Promise<unknown> | null;
}

/** keepRequest runs not yet done, by PR (`owner/repo#n`, lowercased). */
const keeps = new Map<string, Set<Keep>>();
const prKey = (ref: PrRef) =>
	`${ref.owner}/${ref.repo}#${ref.number}`.toLowerCase();

/** Resolves once every keepRequest started so far is done (tests). */
export async function keepsSettled(): Promise<void> {
	for (;;) {
		const all = [...keeps.values()].flatMap((set) => [...set]);
		if (all.length === 0) return;
		await Promise.all(all.map((k) => k.done));
	}
}

/**
 * Hand-offs by PR (prKey): `gen` counts their starts and ends, `running`
 * those under way. A keep writes only if neither moved since it started,
 * so a keep that began while a hand-off ran never undoes it. Entries stay
 * (one per PR handed off), so a generation never comes round again.
 * `hold`: no keep asks for anybody before it resolves (holdKeeps).
 */
const handoffs = new Map<
	string,
	{ gen: number; running: number; hold: Promise<void> | null }
>();
const handoffOf = (key: string) => {
	let h = handoffs.get(key);
	if (!h) {
		h = { gen: 0, running: 0, hold: null };
		handoffs.set(key, h);
	}
	return h;
};

/** Stops the keeps of `ref`'s PR: a later hand-off there has the last word. */
function stopKeeps(ref: PrRef): void {
	for (const k of keeps.get(prKey(ref)) ?? []) k.stop();
}

/**
 * Before a review that hands the turn on by itself goes to GitHub (a
 * triage's Send Back, CAR-604): from here no keep of `ref`'s PR asks for the
 * viewer, and a request already on its way has ended, so GitHub has it
 * before the review. Answers how to end that, once the review's own end is
 * known (a second call does nothing): `goOn`, it certainly isn't there, and
 * the keeps go on; else they all stop. True when that stopped one.
 */
export async function holdKeeps(
	ref: PrRef,
): Promise<(goOn: boolean) => boolean> {
	const key = prKey(ref);
	const h = handoffOf(key);
	let open = () => {};
	const hold = new Promise<void>((r) => {
		open = r;
	});
	h.hold = hold;
	await Promise.all([...(keeps.get(key) ?? [])].map((k) => k.asking));
	let ended = false;
	return (goOn) => {
		if (ended) return false;
		ended = true;
		// Another review's hold may have taken its place: that one stays, but
		// a keep waiting on this one is let go all the same.
		if (h.hold === hold) h.hold = null;
		const stops = !goOn && (keeps.get(key)?.size ?? 0) > 0;
		if (stops) stopKeeps(ref);
		open();
		return stops;
	};
}

/** Stops every keep and waits for them (the server closing). */
export async function stopAllKeeps(): Promise<void> {
	for (const set of keeps.values()) for (const k of set) k.stop();
	await keepsSettled();
}

/** How keepRequest waits between reads (tests swap it). */
export const keepWaits = {
	sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
};

/**
 * Whether GitHub records a withdrawal of `viewer`'s request at or after
 * `since` (ms; GitHub's times are whole seconds), by anyone: GitHub's own
 * drop after a comment records none (spec, GitHub behaviour 4), so an
 * event is someone's deliberate act, the viewer's own on github.com too.
 */
async function withdrawnSince(
	ref: PrRef,
	viewer: string,
	since: number,
): Promise<boolean> {
	const from = Math.floor(since / 1000) * 1000;
	return (await fetchRequestRemovals(ref)).some(
		(e) => sameLogin(e.who, viewer) && Date.parse(e.at) >= from,
	);
}

/**
 * Keeps `viewer`'s own review request after they commented: GitHub drops
 * a requested reviewer's request seconds after any comment of theirs, and
 * re-requesting while it's still pending records nothing. So it reads
 * `pulls/<n>` until the request is gone (up to `polls` reads, `everyMs`
 * apart), then requests it once; a request GitHub never drops is never
 * re-sent. It writes nothing once the PR is closed or merged, nor once a
 * later hand-off on the PR (stopKeeps; or one that ran or still runs
 * since it started: `handoffs`) or the server closing stopped it.
 * Never throws: a failure is logged (it runs after the answer).
 */
export function keepRequest(
	ref: PrRef,
	viewer: string,
	opts: {
		polls?: number;
		everyMs?: number;
		deps?: Pick<HandoffDeps, "refreshPr">;
		/**
		 * After a reply or a new thread (keepAfterComment), whose only word
		 * that the viewer is asked is Home's cache: requests only after one
		 * of its own reads listed the viewer and a later one doesn't (none
		 * listing them at first: nothing written), and not when GitHub
		 * records a withdrawal of the viewer, by anyone, since it started
		 * (GitHub's own drop records none).
		 */
		afterComment?: boolean;
	} = {},
): Promise<void> {
	const polls = opts.polls ?? 10;
	const everyMs = opts.everyMs ?? 1000;
	const key = prKey(ref);
	const startedAt = Date.now();
	const handoff = handoffOf(key);
	const startGen = handoff.gen;
	const handedOff = () => handoff.gen !== startGen || handoff.running > 0;
	let wake = () => {};
	const woken = new Promise<void>((r) => {
		wake = r;
	});
	const keep: Keep = {
		done: Promise.resolve(),
		stopped: false,
		stop: () => {
			keep.stopped = true;
			wake();
		},
		asking: null,
	};
	const run = async () => {
		try {
			// The verdict's keep follows its hand-off's own fresh read.
			let seen = opts.afterComment !== true;
			for (let i = 0; i < polls; i++) {
				if (i > 0) await Promise.race([keepWaits.sleep(everyMs), woken]);
				if (keep.stopped) return;
				const pr = await fetchPullRequests(ref);
				if (keep.stopped || !pr.open) return;
				if (has(pr.users, viewer)) {
					seen = true;
					continue;
				}
				if (!seen) return;
				if (opts.afterComment && (await withdrawnSince(ref, viewer, startedAt)))
					return;
				if (keep.stopped || handedOff()) return;
				const { hold } = handoff;
				if (hold !== null) {
					await Promise.race([hold, woken]);
					// What was read is old by now: the same poll again.
					i--;
					continue;
				}
				const asking = requestReviewers(ref, [viewer], []);
				keep.asking = asking.catch(() => {});
				await asking;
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
	};
	const set = keeps.get(key) ?? new Set<Keep>();
	keeps.set(key, set);
	set.add(keep);
	keep.done = run().finally(() => {
		set.delete(keep);
		if (set.size === 0 && keeps.get(key) === set) keeps.delete(key);
	});
	return keep.done;
}

/** What keeping a commenter's request needs of Home (HomeService). */
export interface KeepDeps {
	/**
	 * The PR's set from Home's cached facts (attentionOf's, while fresh),
	 * else null: never reads GitHub.
	 */
	knownAttention(
		owner: string,
		repo: string,
		number: number,
	): PrAttention | null;
	refreshPr(owner: string, repo: string, number: number): Promise<void>;
}

/** The kinds a reviewer holds the set by while their review is requested. */
const REQUEST_KINDS: ReadonlySet<AttentionKind> = new Set([
	"requested",
	"rerequested",
	"kept",
	"pending",
]);

/**
 * `viewer`'s login as `attention` spells it when they hold the set as a
 * reviewer whose review is requested (not the author, not a team), else
 * null.
 */
export function requestHolder(
	attention: PrAttention,
	viewer: string,
): string | null {
	if (sameLogin(attention.author, viewer)) return null;
	const holder = attention.holders.find(
		(h) => !h.team && sameLogin(h.login, viewer),
	);
	return holder && REQUEST_KINDS.has(holder.kind) ? holder.login : null;
}

/**
 * After the viewer's reply or new thread posted (threadWrites.ts,
 * newThreads.ts): GitHub drops a requested reviewer's request seconds
 * after any comment of theirs, so when Home's cached set has the viewer
 * holding it as a reviewer with a request, it is kept (keepRequest,
 * `afterComment`: only once its own reads saw GitHub drop it, never over a
 * withdrawal) in the background. Without cached facts nothing happens:
 * GitHub is never read just for this. Never waits, never throws.
 */
export function keepAfterComment(
	deps: KeepDeps | undefined,
	ref: PrRef,
	viewer: string,
	opts: { polls?: number; everyMs?: number } = {},
): void {
	if (!deps) return;
	let login: string | null;
	try {
		const attention = deps.knownAttention(ref.owner, ref.repo, ref.number);
		login = attention ? requestHolder(attention, viewer) : null;
	} catch {
		return;
	}
	if (login === null) return;
	void keepRequest(ref, login, { ...opts, deps, afterComment: true });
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
	// This hand-off is the viewer's latest word on the PR: no keep started
	// before it ends may undo it (keepRequest checks `handoffs`).
	stopKeeps(ref);
	const h = handoffOf(prKey(ref));
	h.gen++;
	h.running++;
	try {
		return await handOffNow(deps, ref, line, afterReview);
	} finally {
		h.gen++;
		h.running--;
		stopKeeps(ref);
	}
}

async function handOffNow(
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
		void keepRequest(ref, done.keep, { ...keep, ...(deps ? { deps } : {}) });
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
	// Never a read begun before the write (the review page's read behind).
	const attention = await deps.attentionOf(ref.owner, ref.repo, ref.number, {
		own: true,
	});
	return failed === null ? { attention } : { attention, failed };
}
