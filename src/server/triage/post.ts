/**
 * What a path posts (CAR-604, spec "Writing", "A post"): the asks, as one
 * review on GitHub in the reviewer's name, through the verdict's own code.
 * Written in this order: the `triage-path` with its `post`, the review, the
 * `triage-posted` with GitHub's answer. So a post whose answer nobody
 * recorded is in doubt, and is looked for on GitHub by its marker before
 * anything else posts. `failed` is written only for one that certainly
 * isn't there.
 */
import { asksBody } from "../../shared/asksBody.js";
import { cleanName } from "../../shared/text.js";
import {
	cleanValue,
	editProblem,
	TRIAGE_LIMITS,
} from "../../shared/triageLimits.js";
import type { VerdictAnswer, VerdictRequest } from "../../shared/types.js";
import type { HandoffDeps } from "../attention/handoff.js";
import { WriteRefusedError } from "../errors.js";
import { oneError } from "../oneError.js";
import {
	type CrbEvent,
	isTriageChange,
	newEvent,
	type TriageEvent,
} from "../review/events.js";
import { TriageRefusedError } from "./edits.js";
import { foldTriage, type StoredPost, type TriageFold } from "./fold.js";
import { idsOf } from "./items.js";
import type { TriageStore } from "./store.js";

/** Why nothing was posted, or nobody knows yet, in a code the page can act on. */
export class TriagePostError extends Error {
	override name = "TriagePostError";
	constructor(
		message: string,
		/**
		 * `pr-over`: the PR is merged or closed. `triage-posting`: an earlier
		 * post is still in doubt, so this one didn't start. `triage-in-doubt`:
		 * this one may be on GitHub; crb goes on looking for it.
		 */
		readonly code: "pr-over" | "triage-posting" | "triage-in-doubt",
	) {
		super(message);
	}
}

/** The reviewer's verdicts on GitHub, as a post needs them (Session). */
export interface AsksPoster {
	/** Refuses (throws) where this review writes nothing to GitHub. */
	check(): void;
	/** The PR is merged or closed. */
	over(): boolean;
	/** Who holds the turn after it; undefined when it can't be told. */
	next(turn: StoredPost["next"]): Promise<string[] | undefined>;
	/** Posts it (Session.submitVerdict). */
	send(req: VerdictRequest, handoff?: HandoffDeps): Promise<VerdictAnswer>;
	/** Looks for it, posting nothing (verdict.ts findVerdict); null when it isn't there. */
	find(
		req: VerdictRequest,
		opts: { once?: boolean },
		handoff?: HandoffDeps,
	): Promise<VerdictAnswer | null>;
	/** What this session knows is on GitHub under the id, whatever failed after it. */
	landed(clientId: string): VerdictAnswer | undefined;
}

export interface PostsSource {
	store: TriageStore;
	slug: string;
	poster: AsksPoster;
	/** Refuses (throws) a head that isn't the review's, and a pinned review. */
	checkHead: (head: string) => void;
	changed?: () => void;
}

/** A press that posts: a path with asks. */
export interface PostInput {
	head: string;
	path: "send-back" | "prepare";
	asks: readonly { id: string; text: string }[];
	clientId: string;
}

/** The review a press is on GitHub as. */
export interface Posted {
	url?: string;
	handoffFailed?: string;
	stillStands?: string;
}

/** When a post in doubt is looked for again, and given up on. Tests change it. */
export const postTiming = {
	now: (): number => Date.now(),
	/**
	 * A post this process didn't see end (crb stopped, another crb) may still
	 * be on its way: the gh it started outlives it. Not there, it counts as
	 * failed only once this old: longer than gh's own minute (gh.ts).
	 */
	orphanMs: 90_000,
	/** The wait after a look that settled nothing, doubled each time up to the last. */
	againMs: 15_000,
	againMaxMs: 5 * 60_000,
};

/**
 * What this process did with each post, by client id: a review closed and
 * opened again in it still knows. Ids are ULIDs, so never two reviews'.
 */
const attempts = new Map<string, "running" | "ended">();

/** How often a press starts over because another crb wrote under it. */
const MAX_TRIES = 3;
const NEVER_LANDED = "It never reached GitHub";

export class TriagePosts {
	/** One at a time: a press, or a look for the posts in doubt. */
	#turn: Promise<unknown> = Promise.resolve();
	#doubt = false;
	#looking = false;
	/** Not looked for again before this (ms), and how long the next wait is. */
	#nextLook = 0;
	#wait = 0;
	/** When this process first saw a post in doubt: a clock ahead when it was written can't keep it so. */
	readonly #seen = new Map<string, number>();

	constructor(private readonly source: PostsSource) {}

	/**
	 * Posts the asks as the reviewer pressed it, once. The same asks on the
	 * same head and path, on GitHub already, are answered with that review.
	 * Rejects with GitHub's refusal, or a TriagePostError.
	 */
	press(input: PostInput, handoff?: HandoffDeps): Promise<Posted> {
		return this.#serial(() => this.#press(input, handoff));
	}

	/**
	 * A read found these posts: those in doubt are looked for, in the
	 * background, unless a look is out or the last one was just now.
	 */
	notice(fold: TriageFold): void {
		this.#doubt = inDoubt(fold).length > 0;
		this.due();
	}

	/** The same, on what the last read found (the page's poll, which reads no triage). */
	due(): void {
		if (!this.#doubt || this.#looking) return;
		if (postTiming.now() < this.#nextLook) return;
		try {
			this.source.poster.check();
		} catch {
			return;
		}
		this.#looking = true;
		void this.#serial(() => this.#look())
			.catch((error: unknown) => {
				this.#later();
				console.warn(`crb: a triage's post wasn't settled: ${oneError(error)}`);
			})
			.finally(() => {
				this.#looking = false;
			});
	}

	#serial<T>(run: () => Promise<T>): Promise<T> {
		const next = this.#turn.then(run);
		this.#turn = next.catch(() => {});
		return next;
	}

	#later(): void {
		this.#wait = Math.min(
			this.#wait === 0 ? postTiming.againMs : this.#wait * 2,
			postTiming.againMaxMs,
		);
		this.#nextLook = postTiming.now() + this.#wait;
	}

	async #look(): Promise<void> {
		// As it is now: a press before this look may have settled them.
		const fold = foldTriage(await this.source.store.events());
		for (const post of inDoubt(fold)) {
			if ((await this.#settle(post)) === null) {
				this.#later();
				return;
			}
		}
		this.#doubt = false;
		this.#wait = 0;
		this.#nextLook = 0;
	}

	async #press(input: PostInput, handoff?: HandoffDeps): Promise<Posted> {
		const { store, poster, checkHead } = this.source;
		/** Failed ones looked for once more already. */
		const looked = new Set<string>();
		for (let tries = 0; tries < MAX_TRIES; tries++) {
			poster.check();
			const fold = foldTriage(await store.events());
			const known = fold.posts.get(input.clientId);
			if (known && !sameReview(known, input)) {
				refuse("this press was sent before with something else");
			}
			// A resend of one that posted is answered, wherever the head is now.
			if (known?.state !== "posted") checkHead(input.head);
			// Whatever may be on GitHub already is settled before anything posts:
			// what is in doubt, and a failed try at this same review, whose post
			// may have landed after the look that found none.
			const maybe = [...fold.posts.values()].filter(
				(p) =>
					p.state === "posting" ||
					(p.state === "failed" &&
						sameReview(p, input) &&
						!looked.has(p.clientId)),
			);
			let there: { post: StoredPost; posted: Posted } | null = null;
			for (const post of maybe) {
				looked.add(post.clientId);
				const became = await this.#settle(post, { pressed: true, handoff });
				if (became === null) {
					throw new TriagePostError(
						"An earlier one may already be on GitHub, and GitHub can't say yet. Try again in a minute.",
						"triage-posting",
					);
				}
				if (became !== "failed" && sameReview(post, input)) {
					there = { post, posted: became };
				}
			}
			const before = [...fold.posts.values()].findLast(
				(p) => p.state === "posted" && sameReview(p, input),
			);
			if (!there && before) {
				const { url } = before;
				there = { post: before, posted: url === undefined ? {} : { url } };
			}
			if (there) {
				await this.#again(there.post, input.head).catch(warnUnrecorded);
				return there.posted;
			}
			if (poster.over()) {
				throw new TriagePostError(
					"This PR is merged or closed: there is no one to send it to.",
					"pr-over",
				);
			}
			const post = await this.#start(input);
			if (post) return this.#send(post, handoff);
		}
		throw new TriagePostError(
			"Another crb is posting on this review. Try again in a minute.",
			"triage-posting",
		);
	}

	/** The latest path is again the one that posted `post`: written where another came since. */
	async #again(post: StoredPost, head: string): Promise<void> {
		const { clientId, asks, next, path } = post;
		await this.#append("crb: triage path", (events) => {
			this.source.checkHead(head);
			if (foldTriage(events).latestPost?.clientId === clientId) return null;
			return newEvent(
				"triage-path",
				this.source.slug,
				{ head, path, post: { clientId, asks, next } },
				"human",
			);
		});
	}

	/**
	 * Stores what is about to post. Null where the ref now holds another post
	 * that is in doubt, or this review posted: another crb wrote since.
	 */
	async #start(input: PostInput): Promise<StoredPost | null> {
		const { head, path, clientId } = input;
		const next = path === "send-back" ? "author" : "kept";
		let post = null as StoredPost | null;
		// Before the event is there: a read must never take it for one in doubt.
		const before = attempts.get(clientId);
		attempts.set(clientId, "running");
		try {
			await this.#append("crb: triage path", (events) => {
				post = null;
				this.source.checkHead(head);
				const fold = foldTriage(events);
				const taken = [...fold.posts.values()].some(
					(p) =>
						p.state === "posting" ||
						(p.state === "posted" && sameReview(p, input)),
				);
				if (taken) return null;
				const asks = asksOf(input.asks, fold);
				const event = newEvent(
					"triage-path",
					this.source.slug,
					{ head, path, post: { clientId, asks, next } },
					"human",
				);
				post = {
					clientId,
					path,
					head,
					at: event.ts,
					asks,
					next,
					state: "posting",
				};
				return event;
			});
		} catch (error) {
			post = null;
			throw error;
		} finally {
			if (!post) {
				if (before) attempts.set(clientId, before);
				else attempts.delete(clientId);
			}
		}
		return post;
	}

	async #send(post: StoredPost, handoff?: HandoffDeps): Promise<Posted> {
		const { poster } = this.source;
		const { clientId } = post;
		try {
			const req = await this.#request(post);
			let error: unknown;
			try {
				return await this.#took(post, await poster.send(req, handoff));
			} catch (e) {
				error = e;
			}
			if (error instanceof WriteRefusedError && !poster.landed(clientId)) {
				await this.#failed(post, error).catch(warnUnrecorded);
				throw error;
			}
			// It landed and a step after it failed, which is finished now; or
			// nobody knows: gh's call is over, so GitHub's list says.
			attempts.set(clientId, "ended");
			const became = await this.#settle(post, {
				pressed: true,
				handoff,
				why: error,
			}).catch(() => null);
			if (became === "failed") throw error;
			if (became) return became;
			this.#doubt = true;
			this.#later();
			throw new TriagePostError(
				`GitHub didn't answer, so it may be posted: ${oneError(error)}. crb is checking.`,
				"triage-in-doubt",
			);
		} finally {
			attempts.set(clientId, "ended");
		}
	}

	/**
	 * What became of a post nobody recorded the end of, recorded now; null
	 * while GitHub can't say, or it may still be on its way. A failed one is
	 * looked for once: it stays failed unless it is there after all.
	 */
	async #settle(
		post: StoredPost,
		{
			pressed = false,
			handoff,
			why,
		}: { pressed?: boolean; handoff?: HandoffDeps; why?: unknown } = {},
	): Promise<Posted | "failed" | null> {
		const { poster } = this.source;
		const once = post.state === "failed";
		let found: VerdictAnswer | null;
		try {
			found = await poster.find(await this.#request(post), { once }, handoff);
		} catch (error) {
			const there = pressed ? poster.landed(post.clientId) : undefined;
			// Landed or not: in the background, a later look finishes it.
			if (!there) return null;
			const posted = await this.#took(post, there);
			return { ...posted, stillStands: oneError(error) };
		}
		if (found) return this.#took(post, found);
		if (once) return "failed";
		const here = attempts.get(post.clientId);
		// Still being sent here, by another session of the review.
		if (here === "running") return null;
		if (here === undefined && this.#young(post)) return null;
		await this.#failed(post, why ?? NEVER_LANDED);
		return "failed";
	}

	#young({ clientId, at }: StoredPost): boolean {
		const now = postTiming.now();
		const seen = this.#seen.get(clientId) ?? now;
		this.#seen.set(clientId, seen);
		return now - Math.min(at, seen) < postTiming.orphanMs;
	}

	/** The verdict a post is: the asks as stored, nothing else. */
	async #request(post: StoredPost): Promise<VerdictRequest> {
		const next = await this.source.poster.next(post.next);
		return {
			clientId: post.clientId,
			event: post.path === "send-back" ? "REQUEST_CHANGES" : "COMMENT",
			body: asksBody(post.asks),
			commit: post.head,
			attemptedAt: new Date(post.at).toISOString(),
			retry: false,
			...(next ? { next } : {}),
		};
	}

	/** GitHub has it. A record that can't be written leaves it to a later look. */
	async #took(post: StoredPost, answer: VerdictAnswer): Promise<Posted> {
		const { id, url } = answer.review;
		// A link the ref wouldn't take (never GitHub's own) is no link.
		const link = url?.startsWith("https://") ? { url } : {};
		await this.#record(post, { review: id, ...link }).catch(warnUnrecorded);
		return {
			...link,
			...(answer.handoffFailed !== undefined
				? { handoffFailed: answer.handoffFailed }
				: {}),
			...(answer.stillStands
				? { stillStands: answer.stillStands.message }
				: {}),
		};
	}

	#failed(post: StoredPost, why: unknown): Promise<void> {
		return this.#record(post, { failed: failureLine(why) });
	}

	async #record(
		{ clientId }: StoredPost,
		what: { review: string; url?: string } | { failed: string },
	): Promise<void> {
		await this.#append("crb: triage posted", (events) => {
			const state = foldTriage(events).posts.get(clientId)?.state;
			// Settled meanwhile (another crb): GitHub's review stands over a failure.
			if (state === "posted" || state === undefined) return null;
			if ("failed" in what && state === "failed") return null;
			return newEvent(
				"triage-posted",
				this.source.slug,
				{ clientId, ...what },
				"human",
			);
		});
	}

	async #append(
		summary: string,
		build: (events: CrbEvent[]) => TriageEvent | null,
	): Promise<void> {
		let wrote = false;
		await this.source.store.append((events) => {
			const event = build(events);
			wrote = event !== null && isTriageChange(event);
			return event && { summary, events: [event] };
		});
		if (wrote) this.source.changed?.();
	}
}

const warnUnrecorded = (error: unknown): void =>
	console.warn(`crb: a triage's post wasn't recorded: ${oneError(error)}`);

/** In doubt, and not being sent by this process now. */
const inDoubt = (fold: TriageFold): StoredPost[] =>
	[...fold.posts.values()].filter(
		(p) => p.state === "posting" && attempts.get(p.clientId) !== "running",
	);

function refuse(problem: string): never {
	throw new TriageRefusedError(`Not sent: ${problem}`);
}

const textOf = (text: string): string =>
	cleanValue({ kind: "ask", id: "" }, "text", text);

/**
 * Whether a press would post what `post` did: the ids say nothing, as an ask
 * removed and written again reads the same on GitHub.
 */
const sameReview = (post: StoredPost, input: PostInput): boolean =>
	post.path === input.path &&
	post.head === input.head &&
	post.asks.length === input.asks.length &&
	post.asks.every((a, i) => a.text === textOf(input.asks[i]?.text ?? ""));

/** The asks to post, cleaned; refused where one isn't the page's to post. */
function asksOf(asks: PostInput["asks"], fold: TriageFold): StoredPost["asks"] {
	if (asks.length > TRIAGE_LIMITS.pageAsks) {
		refuse(`${asks.length} asks: at most ${TRIAGE_LIMITS.pageAsks}`);
	}
	const ids = idsOf(fold);
	// Removed, or only suggested back: not on the page.
	const removed = new Set(
		fold
			.handEdits("", "")
			.flatMap((h) => (h.removed && "id" in h.target ? [h.target.id] : [])),
	);
	const own = new Set(
		fold.shown("", "").asks.flatMap((k) => (k.added ? [k.id] : [])),
	);
	const seen = new Set<string>();
	return asks.map(({ id, text }, i) => {
		const target = { kind: "ask", id } as const;
		const problem = editProblem(target, "text", text);
		if (problem) refuse(`ask ${i + 1}: ${problem}`);
		const here = ids.asks.has(id) ? !removed.has(id) : own.has(id);
		if (!here) refuse(`ask ${i + 1} is no longer on the page`);
		if (seen.has(id)) refuse(`ask ${i + 1} is there twice`);
		seen.add(id);
		return { id, text: cleanValue(target, "text", text) };
	});
}

/** Why a post failed, as the ref keeps it: one line, never over its limit. */
function failureLine(why: unknown): string {
	return (
		cleanName(oneError(why)).slice(0, TRIAGE_LIMITS.failure) || NEVER_LANDED
	);
}
