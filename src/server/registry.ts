import type { SessionInfo } from "../shared/types.js";
import { join, shared } from "./activity.js";
import { answerClosedHead, type ClosedHead } from "./closedHead.js";
import { GitError } from "./git.js";
import { cacheDir } from "./paths.js";
import type { HeadSpec } from "./pinnedHead.js";
import { ReopenReads } from "./reopenReads.js";
import { RefStore } from "./review/refStore.js";
import {
	findReviewById,
	ReviewService,
	rememberReviewClone,
} from "./review/reviews.js";
import { Session, SessionClosedError } from "./session.js";
import { queueKey, type TriageQueue } from "./triage/queue.js";
import { ViewerCache } from "./viewerCache.js";

/** What opens a review: today's `crb <pr>` arguments. */
export interface OpenRequest {
	/** A PR URL, `owner/repo#n`, or `n` (resolved against `cwd`). */
	pr: string;
	cwd?: string;
	head?: HeadSpec;
	asOf?: string;
	viewer?: string;
	/** An earlier review of the PR, read-only (CAR-334: before a Reset to preset). */
	review?: string;
}

/** No clone in the cache has a review by this id (HTTP 404). */
export class UnknownReviewError extends Error {}

/**
 * A review that can't be opened: no such PR, gh not logged in, an earlier
 * review with nothing started (HTTP 409, with why). A merged or closed PR
 * is never one (CAR-527).
 */
export class RefusedReviewError extends Error {}

/** Session.open's failure as a refusal; git trouble and bugs stay as they are. */
function asRefusal(error: unknown): unknown {
	if (
		error instanceof GitError ||
		error instanceof SessionClosedError ||
		error instanceof UnknownReviewError ||
		error instanceof RefusedReviewError ||
		error instanceof TypeError ||
		error instanceof RangeError ||
		!(error instanceof Error)
	) {
		return error;
	}
	return new RefusedReviewError(error.message);
}

interface Entry {
	session: Session;
	lastUsed: number;
	/** The --viewer it was opened with (dev mode). */
	viewer: string | undefined;
}

const IDLE_MS = 30 * 60_000;
/**
 * How long past its last use a session with an unfinished artifact push is
 * kept open, so its retries go on with no page (CAR-617).
 */
export const PUSH_HOLD_MS = 24 * 60 * 60_000;
/** Reviews closed as idle whose head checks answer without a reopen (CAR-593). */
const CLOSED_HEADS = 256;
const REVIEW_ID = /^[0-9a-hjkmnp-tv-z]{26}$/;

/**
 * The server's open reviews, by review id. A review opens on the first
 * request that needs it (by its PR, or by id from the refs: a bookmark
 * after a restart) and closes after `idleMs` without one. Nothing here is
 * state: the clone and the refs hold it, so closing loses nothing.
 */
export class SessionRegistry {
	readonly #idleMs: number;
	readonly #now: () => number;
	readonly #open = new Map<string, Entry>();
	/** Opens under way, by request. */
	readonly #opening = new Map<
		string,
		Promise<{ id: string; session: Session }>
	>();
	/** Which review each request opened: a repeat needs no read of GitHub. */
	readonly #idOf = new Map<string, string>();
	/** Opens by id under way. */
	readonly #reopening = new Map<string, Promise<Session>>();
	/**
	 * The reads each open by id answers before its session is in (CAR-546),
	 * once its review is found; null for a review they don't serve.
	 */
	readonly #reopenReads = new Map<string, Promise<ReopenReads | null>>();
	/** Every ReopenReads with reads still out: a reset and closeAll stop them. */
	readonly #liveReads = new Set<ReopenReads>();
	/**
	 * Reviews closed as idle, by id: what their pages' head checks answer
	 * without reopening them (CAR-593). At most CLOSED_HEADS, the oldest
	 * close first out (#closedHeadCap); gone once the review is open again.
	 */
	readonly #closedHeads = new Map<string, ClosedHead>();
	readonly #closedHeadCap: number;
	/** Stops the closed heads' GitHub reads (a reset, closeAll). */
	#closedHeadStop = new AbortController();
	readonly #timer: NodeJS.Timeout;
	#closed = false;
	/**
	 * Bumped by reset(): an open or get begun before it closes the session
	 * it lands with, rather than keep it in the reset registry.
	 */
	#generation = 0;
	/** Resets under way: opens and gets are refused meanwhile (a straggler's). */
	#resetting = 0;
	/**
	 * Closes under way of sessions already out of #open, to their review ids:
	 * reset waits for them, and a reopen for its review's (the old session
	 * releases the agent claim a new one restores a join under).
	 */
	readonly #closing = new Map<Promise<void>, string>();

	/** The server's queue of analyses, which every review's triage shows its part of. */
	triageQueue: Pick<TriageQueue, "stateOf"> | null = null;

	/** The gh login every open reads (the server's, shared with Home). */
	readonly viewers: ViewerCache;

	constructor(
		options: {
			idleMs?: number;
			now?: () => number;
			viewers?: ViewerCache;
			/** How many closed reviews' head answers are kept (CLOSED_HEADS). */
			closedHeads?: number;
		} = {},
	) {
		this.#idleMs = options.idleMs ?? IDLE_MS;
		this.#closedHeadCap = options.closedHeads ?? CLOSED_HEADS;
		this.#now = options.now ?? (() => Date.now());
		this.viewers = options.viewers ?? new ViewerCache();
		this.#timer = setInterval(
			() => void this.sweep(),
			Math.min(this.#idleMs, 60_000),
		);
		this.#timer.unref();
	}

	/**
	 * The review for `req`, opened unless it already is. `progress` gets the
	 * slow startup steps (cloning, fetching) of an open.
	 */
	async open(
		req: OpenRequest,
		progress?: (m: string) => void,
	): Promise<{ id: string; session: Session }> {
		const opened = await this.#openFor(req, progress, false);
		// It may be one the queue opened, or is opening.
		opened.session.noteSeen();
		return opened;
	}

	/**
	 * The same with no reviewer looking (the queue of analyses): what the PR's
	 * head is by now isn't taken for seen, so its toast shows when they come.
	 */
	openUnattended(req: OpenRequest): Promise<{ id: string; session: Session }> {
		return this.#openFor(req, undefined, true);
	}

	#openFor(
		req: OpenRequest,
		progress: ((m: string) => void) | undefined,
		unattended: boolean,
	): Promise<{ id: string; session: Session }> {
		if (this.#closed) {
			return Promise.reject(new SessionClosedError("The server is closing"));
		}
		if (this.#resetting > 0) {
			return Promise.reject(new SessionClosedError("The server is resetting"));
		}
		const key = JSON.stringify([
			req.pr,
			req.cwd ?? null,
			req.head ?? null,
			req.asOf ?? null,
			req.viewer ?? null,
			req.review ?? null,
		]);
		const known = this.#idOf.get(key);
		const entry = known === undefined ? undefined : this.#open.get(known);
		if (known !== undefined && entry) {
			entry.lastUsed = this.#now();
			return Promise.resolve({ id: known, session: entry.session });
		}
		const pending = this.#opening.get(key);
		// Joined: a request waiting on the open shows its step (activity.ts).
		if (pending) return join(pending);
		const generation = this.#generation;
		const run = shared(async () => {
			if (known !== undefined) await this.#afterClose(known);
			const session = await Session.open(
				req.pr,
				req.cwd ?? process.cwd(),
				progress,
				{
					head: req.head,
					asOf: req.asOf,
					viewer: req.viewer,
					viewers: this.viewers,
					reuseOpenHead: true,
					unattended,
					triageState: (pr) => this.triageQueue?.stateOf(queueKey(pr)) ?? null,
					...(req.review ? { review: req.review } : {}),
				},
			).catch((error: unknown) => {
				throw asRefusal(error);
			});
			if (generation !== this.#generation) {
				// Tracked in #closing (a reset waits for it); handled there.
				void this.#closeLater(session);
				throw new SessionClosedError("The server was reset");
			}
			const kept = this.#keep(session, req.viewer);
			// A restart's /r/<id> then finds its clone with no scan (CAR-326).
			const { owner, repo } = kept.prMeta();
			void rememberReviewClone(cacheDir(), kept.id, owner, repo);
			// The agent spawns after the open, never in its way (first open).
			kept.agent?.start();
			this.#idOf.set(key, kept.id);
			return { id: kept.id, session: kept };
		});
		this.#opening.set(key, run);
		// Only its own entry: a reset may have dropped it, and a newer open
		// of the same request taken the key.
		const forget = () => {
			if (this.#opening.get(key) === run) this.#opening.delete(key);
		};
		run.then(forget, forget);
		return join(run);
	}

	/** Whether review `current` replaced `old` by Reset to preset, through any number of resets. */
	async #resetFrom(current: string, old: string): Promise<boolean> {
		let at: string | undefined = current;
		for (let i = 0; at && i < 64; i++) {
			const found = await findReviewById(cacheDir(), at);
			at = found?.review.resetFrom;
			if (at === old) return true;
		}
		return false;
	}

	/**
	 * Reset to preset of review `id` (CAR-334): the new review's id. The old
	 * session is closed and forgotten, so the PR's next open is the new one.
	 */
	async resetToPreset(id: string): Promise<{ id: string }> {
		const session = await this.get(id);
		const result = await session.resetToPreset();
		if (result.id !== id) {
			this.#open.delete(id);
			for (const [key, known] of this.#idOf) {
				if (known === id) this.#idOf.delete(key);
			}
			void this.#closeLater(session);
		}
		return result;
	}

	/** Closes `session`, out of #open already, tracked until it has closed. */
	#closeLater(session: Session): Promise<void> {
		const closing = session.close();
		this.#closing.set(closing, session.id);
		const done = () => this.#closing.delete(closing);
		closing.then(done, done);
		return closing;
	}

	/**
	 * Keeps `session` as its review's. Another request form of a review
	 * already open (a URL, then owner/repo#n) keeps the one open; another
	 * --viewer (dev mode) replaces it.
	 */
	#keep(session: Session, viewer: string | undefined): Session {
		const existing = this.#open.get(session.id);
		if (this.#closed) {
			// Tracked in #closing (closeAll waits for it); handled there.
			void this.#closeLater(session);
			throw new SessionClosedError("The server is closing");
		}
		if (existing && !existing.session.closed && existing.viewer === viewer) {
			// The duplicate goes in the background, tracked in #closing.
			void this.#closeLater(session);
			existing.lastUsed = this.#now();
			return existing.session;
		}
		if (existing) void this.#closeLater(existing.session);
		this.#open.set(session.id, { session, lastUsed: this.#now(), viewer });
		this.#closedHeads.delete(session.id);
		return session;
	}

	/**
	 * Whether a head check of review `id` answers without opening it
	 * (headWhileClosed): it isn't open, and it closed as idle in this
	 * process with an answer kept (a reopen under way still has it).
	 */
	hasClosedHead(id: string): boolean {
		return !this.peek(id) && this.#closedHeads.has(id);
	}

	/**
	 * A head check of review `id` while it is closed (CAR-593): its last
	 * info when GitHub's PR read finds the head, base and state as they
	 * were. Null when they moved, or none was kept: the caller opens it
	 * (a new head needs its fetch).
	 */
	async headWhileClosed(id: string): Promise<SessionInfo | null> {
		const kept = this.#closedHeads.get(id);
		if (!kept) return null;
		const signal = this.#closedHeadStop.signal;
		const info = await answerClosedHead(kept, signal);
		if (signal.aborted) throw new SessionClosedError("The server was reset");
		// Opened meanwhile (an Update, a mark): the session answers; the
		// closed-time info would undo what it did.
		if (this.peek(id) || this.#closedHeads.get(id) !== kept) return null;
		if (!info) this.#closedHeads.delete(id);
		return info;
	}

	/**
	 * The review `id`: the open one, or opened from the refs of the cache's
	 * clone that holds it. UnknownReviewError when none does.
	 */
	async get(id: string): Promise<Session> {
		if (this.#closed) throw new SessionClosedError("The server is closing");
		if (this.#resetting > 0) {
			throw new SessionClosedError("The server is resetting");
		}
		// Idle sessions leave the map now; their closes finish on their own.
		void this.sweep();
		const entry = this.#open.get(id);
		if (entry) {
			entry.lastUsed = this.#now();
			return entry.session;
		}
		if (!REVIEW_ID.test(id)) throw new UnknownReviewError(`No review ${id}`);
		const pending = this.#reopening.get(id);
		if (pending) return join(pending);
		const generation = this.#generation;
		let offer: (reads: ReopenReads | null) => void = () => {};
		let ended = false;
		const reads = new Promise<ReopenReads | null>((resolve) => {
			offer = resolve;
		});
		const reopen = async () => {
			await this.#afterClose(id);
			const found = await findReviewById(cacheDir(), id);
			if (!found) throw new UnknownReviewError(`No review ${id}`);
			// Reset meanwhile: a late request of the last test opens nothing.
			if (generation !== this.#generation) {
				throw new SessionClosedError("The server was reset");
			}
			const { pr, head, asOf } = found.review;
			// Beside the open, never in its way.
			void this.#readsFor(generation, id, found.repoDir, pr, head, asOf).then(
				(r) => {
					// Too late: the session answers already.
					if (r && ended) this.#liveReads.delete(r);
					offer(ended ? null : r);
				},
				() => offer(null),
			);
			const { session } = await this.open({
				pr: `${pr.owner}/${pr.repo}#${pr.number}`,
				...(head ? { head: { kind: "sha", prefix: head } } : {}),
				...(asOf ? { asOf } : {}),
			});
			if (session.id !== id) {
				// A review a Reset to preset replaced (CAR-334): read-only.
				if (await this.#resetFrom(session.id, id)) {
					return (
						await this.open({
							pr: `${pr.owner}/${pr.repo}#${pr.number}`,
							review: id,
						})
					).session;
				}
				throw new UnknownReviewError(
					`Review ${id} is no longer the one of ${pr.owner}/${pr.repo}#${pr.number}`,
				);
			}
			return session;
		};
		const run = shared(async () => {
			try {
				return await reopen();
			} finally {
				// The session answers from here on (or the open failed).
				ended = true;
				offer(null);
				void reads.then((r) =>
					r?.idle().then(() => {
						if (!r.busy) this.#liveReads.delete(r);
					}),
				);
				if (this.#reopenReads.get(id) === reads) this.#reopenReads.delete(id);
			}
		});
		this.#reopening.set(id, run);
		this.#reopenReads.set(id, reads);
		const forget = () => {
			if (this.#reopening.get(id) === run) this.#reopening.delete(id);
		};
		run.then(forget, forget);
		return join(run);
	}

	/**
	 * The reads review `id`'s open answers before its session is in
	 * (ReopenReads): only a review that writes, as its own reviewer (not as
	 * of a cutoff, not pinned) and still its PR's review (no Reset to
	 * preset moved it on). Null for any other.
	 */
	async #readsFor(
		generation: number,
		id: string,
		repoDir: string,
		pr: { owner: string; repo: string; number: number },
		head: string | undefined,
		asOf: string | undefined,
	): Promise<ReopenReads | null> {
		if (head || asOf) return null;
		const ref = { owner: pr.owner, repo: pr.repo, number: pr.number };
		const current = await new ReviewService(new RefStore(repoDir))
			.findReview(ref)
			.catch(() => null);
		if (current !== id) return null;
		// A reset meanwhile: nothing of the old process's reads after it.
		if (generation !== this.#generation) return null;
		const viewer = this.viewers.me().then((v) => v.slug);
		// Its failure is a read's to answer with, never unhandled.
		viewer.catch(() => {});
		const made = new ReopenReads(ref, repoDir, id, viewer, {
			// Tracked while a read of it is out, for a reset to stop.
			busy: (r) => {
				this.#liveReads.add(r);
				void r.idle().then(() => {
					if (!r.busy) this.#liveReads.delete(r);
				});
			},
			closed: () => new SessionClosedError("The server was reset"),
			queued: () => Boolean(this.triageQueue?.stateOf(queueKey(ref))),
			live: () => generation === this.#generation,
		});
		// Until its reopen ends (then busy() tracks it while a read is out).
		this.#liveReads.add(made);
		return made;
	}

	/**
	 * What a request for review `id` gets while its session isn't in yet:
	 * the open (started now if it isn't under way) and its ReopenReads,
	 * resolving once the review is found (null when they don't serve it).
	 * Undefined when the review is open: the session answers.
	 */
	reopening(
		id: string,
	):
		| { session: Promise<Session>; reads: Promise<ReopenReads | null> }
		| undefined {
		if (this.peek(id)) return undefined;
		const session = this.get(id);
		const reads = this.#reopenReads.get(id);
		if (!reads) return undefined;
		// The caller may answer from the reads alone: the open's failure is
		// the next request's to see.
		session.catch(() => {});
		return { session, reads };
	}

	/** Drops the closed heads, and stops their reads under way. */
	#forgetClosedHeads(): void {
		this.#closedHeads.clear();
		this.#closedHeadStop.abort();
		this.#closedHeadStop = new AbortController();
	}

	/** Stops every ReopenReads' reads; resolves once none runs. */
	#stopReads(): Promise<void> {
		const all = [...this.#liveReads];
		this.#liveReads.clear();
		return Promise.all(all.map((r) => r.close())).then(() => {});
	}

	/**
	 * Review `id` if it is open now; never opens one, and isn't a use
	 * (touch() once the caller knows the request is good).
	 */
	peek(id: string): Session | undefined {
		const entry = this.#open.get(id);
		return entry && !entry.session.closed ? entry.session : undefined;
	}

	/**
	 * A request from review `id`'s page (never /mcp or the watcher): the
	 * reviewer is here (Session.noteSeen), and its spawned agent's page-idle
	 * clock restarts. A use too. No-op when closed.
	 */
	pageSeen(id: string): void {
		const entry = this.#open.get(id);
		if (!entry || entry.session.closed) return;
		entry.lastUsed = this.#now();
		entry.session.noteSeen();
		entry.session.agent?.pageSeen();
	}

	/** Counts as a use of open review `id` (it isn't closed as idle); no-op otherwise. */
	touch(id: string): void {
		const entry = this.#open.get(id);
		if (entry) entry.lastUsed = this.#now();
	}

	/** The reviews open now, with when each was last used (ms); none is touched. */
	list(): { session: Session; lastUsed: number }[] {
		return [...this.#open.values()]
			.filter((e) => !e.session.closed)
			.map((e) => ({ session: e.session, lastUsed: e.lastUsed }));
	}

	/** Whether `e` has been unused long enough to close. */
	#unused(e: Entry, now: number): boolean {
		const unused = now - e.lastUsed;
		// A joined session (or a request to join) is use: its watcher and
		// tools may be all that reaches the review.
		if (unused <= this.#idleMs || e.session.agent?.active()) return false;
		// An artifact push not finished holds it, for a day (CAR-617).
		return !e.session.pushPending || unused > PUSH_HOLD_MS;
	}

	/**
	 * Closes the sessions idle for longer than idleMs (not one a session is
	 * joined to, nor one with a push to finish).
	 */
	async sweep(): Promise<void> {
		const now = this.#now();
		const idle = [...this.#open].filter(
			([, e]) => e.session.closed || this.#unused(e, now),
		);
		for (const [id, e] of idle) {
			this.#open.delete(id);
			// Its page's head check answers without reopening it (CAR-593).
			const kept =
				e.viewer === undefined && !e.session.closed
					? e.session.closedHead()
					: null;
			this.#closedHeads.delete(id);
			if (!kept) continue;
			this.#closedHeads.set(id, kept);
			for (const old of this.#closedHeads.keys()) {
				if (this.#closedHeads.size <= this.#closedHeadCap) break;
				this.#closedHeads.delete(old);
			}
		}
		await Promise.all(idle.map(([, e]) => this.#closeLater(e.session)));
	}

	/** Resolves once no close of review `id` is under way. */
	async #afterClose(id: string): Promise<void> {
		for (;;) {
			const mine = [...this.#closing].filter(([, of]) => of === id);
			if (mine.length === 0) return;
			await Promise.allSettled(mine.map(([c]) => c));
		}
	}

	/**
	 * Closes every session, as closeAll does (so no gh or git of theirs runs
	 * after), and forgets which request opened which review, but stays open:
	 * the next open of any PR is a new session, as in a fresh process (the
	 * test hook's reset, testHooks.ts). An open or get under way, or begun
	 * while this runs, is refused or closes the session it lands with. Waits at most
	 * `timeoutMs` for those opens and every close (agents too); `pending`
	 * names what still hadn't ended then.
	 */
	async reset(
		timeoutMs = 5000,
	): Promise<{ closed: number; pending: string[] }> {
		this.#generation++;
		this.#resetting++;
		// A fresh process knows no login either (the next test's may differ).
		this.viewers.forget();
		try {
			return await this.#reset(Date.now() + timeoutMs);
		} finally {
			this.#resetting--;
		}
	}

	async #reset(
		deadline: number,
	): Promise<{ closed: number; pending: string[] }> {
		const opens = new Map<Promise<unknown>, string>();
		for (const [key, run] of this.#opening) {
			opens.set(run, `open ${String((JSON.parse(key) as unknown[])[0])}`);
		}
		for (const [id, run] of this.#reopening) opens.set(run, `reopen ${id}`);
		const all = [...this.#open.values()];
		this.#open.clear();
		this.#idOf.clear();
		this.#opening.clear();
		this.#reopening.clear();
		this.#reopenReads.clear();
		this.#forgetClosedHeads();
		// Their GitHub reads stop: waited for as a close is.
		const reads = this.#stopReads();
		this.#closing.set(reads, "reopen reads");
		void reads.then(() => this.#closing.delete(reads));
		// Not awaited here: the loop below waits for #closing, up to the deadline.
		for (const e of all) void this.#closeLater(e.session);
		for (const run of opens.keys()) {
			const done = () => opens.delete(run);
			run.then(done, done);
		}
		// Opens that land close their session (#closeLater): wait for those
		// closes too, as they come.
		for (;;) {
			const waiting = [...opens.keys(), ...this.#closing.keys()];
			const left = deadline - Date.now();
			if (waiting.length === 0 || left <= 0) break;
			let timer: NodeJS.Timeout | undefined;
			await Promise.race([
				Promise.allSettled(waiting),
				new Promise((resolve) => {
					timer = setTimeout(resolve, left);
				}),
			]);
			clearTimeout(timer);
		}
		const pending = [...opens.values()].map((o) => `${o} (pending)`);
		for (const id of this.#closing.values()) {
			pending.push(`session ${id} (still closing)`);
		}
		return { closed: all.length, pending };
	}

	/** Ids of the sessions open now (the test hook's state). */
	openIds(): string[] {
		return [...this.#open.keys()];
	}

	/** Closes every session (shutdown); opens under way close as they finish. */
	async closeAll(): Promise<void> {
		this.#closed = true;
		clearInterval(this.#timer);
		this.#forgetClosedHeads();
		const opening = [...this.#opening.values(), ...this.#reopening.values()];
		await Promise.allSettled(opening);
		const all = [...this.#open.values()];
		this.#open.clear();
		await Promise.all([
			...all.map((e) => e.session.close()),
			this.#stopReads(),
		]);
		await Promise.allSettled([...this.#closing.keys()]);
	}
}
