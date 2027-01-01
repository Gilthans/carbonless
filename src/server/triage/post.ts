/**
 * What a path posts (CAR-604, spec "Writing", "A post"): the asks, as one
 * review on GitHub in the reviewer's name, through the verdict's own code.
 * Written in this order: the `triage-path` with its `post`, the review, the
 * `triage-posted` with GitHub's answer.
 *
 * Never twice, never "posted" when it isn't:
 * - One post at a time. None starts while another is in doubt, checked on
 *   the very tip its own `triage-path` lands on.
 * - A post in doubt becomes `posted` only from GitHub's list, by its marker,
 *   and `failed` only once no gh sent for it can still land
 *   (`mayStillLand`). GitHub's own refusal, and an error from before the
 *   review was sent, say so at once.
 * - So a post sends its review soon after its `triage-path`, or not at all.
 * - The same asks again are the review that is there while it stands. A
 *   review the ref holds is there, whatever GitHub's list lacks.
 * - Only a press writes to GitHub. A look reads, and records what it found.
 */
import { type AsksAt, asksBody } from "../../shared/asksBody.js";
import { cleanName } from "../../shared/text.js";
import {
	cleanValue,
	editProblem,
	TRIAGE_LIMITS,
} from "../../shared/triageLimits.js";
import type { VerdictAnswer, VerdictRequest } from "../../shared/types.js";
import type { HandoffDeps } from "../attention/handoff.js";
import { WriteRefusedError } from "../errors.js";
import { GH_TIMEOUT_MS, type PrRef, type RestReview } from "../gh.js";
import { oneError } from "../oneError.js";
import {
	type CrbEvent,
	isTriageChange,
	newEvent,
	type TriageEvent,
} from "../review/events.js";
import { LIST_WAITS_MS, writeWaits } from "../threadWrites.js";
import { followedIn, verdictIn } from "../verdict.js";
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
		 * post is in doubt, or can't be checked, so this one didn't start.
		 * `triage-not-sent`: this one took too long to start. `triage-in-doubt`:
		 * this one may be on GitHub; crb goes on looking for it.
		 */
		readonly code:
			| "pr-over"
			| "triage-posting"
			| "triage-not-sent"
			| "triage-in-doubt",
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
	/** The PR it all posts on. */
	pr(): PrRef;
	/** The reviewer's slug: whose reviews are theirs. */
	viewer: string;
	/** Their login, as GitHub spells it. */
	login(): string;
	/** Posts it and runs its steps (Session.submitVerdict); `beforePost` runs last before it goes, and throws to stop it. */
	send(
		req: VerdictRequest,
		beforePost: () => Promise<void>,
		handoff?: HandoffDeps,
	): Promise<VerdictAnswer>;
	/** The PR's reviews on GitHub now, oldest first. */
	reviews(): Promise<RestReview[]>;
	/** Holds what still keeps the reviewer's turn while a Send Back is out (handoff.ts holdKeeps). */
	holdKeeps(): Promise<(goOn: boolean) => boolean>;
	/** Runs the steps of one that is there as review `id` (verdict.ts finishVerdict); null when `reviews` doesn't list it. */
	finish(
		req: VerdictRequest,
		id: string,
		reviews: readonly RestReview[],
		handoff?: HandoffDeps,
	): Promise<VerdictAnswer | null>;
	/** A look found one the session's kept reads of GitHub lack. */
	found(): void;
	/** What this session knows is on GitHub under the id, whatever failed after it. */
	landed(clientId: string): VerdictAnswer | undefined;
}

export interface PostsSource {
	store: TriageStore;
	slug: string;
	poster: AsksPoster;
	/** Refuses (throws) a head that isn't the triage's, and a pinned review. */
	checkHead: (head: string) => void;
	/** The files the PR has at the triage's head (ReviewTriage.files). */
	files: () => string[];
	changed?: () => void;
}

/** A press that posts: a path with asks. */
export interface PostInput {
	head: string;
	path: "send-back" | "prepare";
	asks: readonly { id: string; text: string }[];
	clientId: string;
}

/** What of the steps after a Prepare's Comment isn't done: why. */
export interface Undone {
	handoffFailed?: string;
	stillStands?: string;
}

/** The review a press is on GitHub as. */
export interface Posted extends Undone {
	url?: string;
}

/** When a post in doubt is looked for again, and given up on. Tests change it. */
export const postTiming = {
	now: (): number => Date.now(),
	/**
	 * How long a review may take to land, from when its `triage-path` was
	 * written, or from when its attempt ended here. A margin we chose: crb
	 * kills its gh after a minute (GH_TIMEOUT_MS), but a crb that stopped
	 * leaves its gh running, with no limit of its own.
	 */
	orphanMs: 90_000,
	/** The part of it kept free: a review is sent only if its gh would end this long before. */
	spareMs: 10_000,
	/** The wait after a look that settled nothing, doubled each time up to the last. */
	againMs: 15_000,
	againMaxMs: 5 * 60_000,
};

/**
 * What this process did with each post, by client id: sending it, or when
 * its attempt ended (ms). A review closed and opened again in it still
 * knows. Ids are ULIDs, so never two reviews'.
 */
const attempts = new Map<string, "running" | number>();

/** How often a press starts over because another crb wrote under it. */
const MAX_TRIES = 3;
const NEVER_LANDED = "It never reached GitHub";
const IS_OVER = "The PR is merged or closed";

/** A post about to go, with its text as GitHub gets it. */
type Started = StoredPost & { body: string };

type OnGitHub = { review: string; url?: string; unfinished?: true };

export class TriagePosts {
	/** One at a time: a press, or a look for the posts in doubt. */
	#turn: Promise<unknown> = Promise.resolve();
	#doubt = false;
	#looking = false;
	/** Not looked for again before this (ms), and how long the next wait is. */
	#nextLook = 0;
	#wait = 0;
	/**
	 * When this process first saw a try in doubt, by its client id and its
	 * time: a clock ahead when it was written can't keep it so.
	 */
	readonly #seen = new Map<string, number>();

	constructor(private readonly source: PostsSource) {}

	/**
	 * Posts the asks as the reviewer pressed it, once: a resend, or the same
	 * asks again while their review stands, are answered with it, its steps
	 * finished. Rejects with GitHub's refusal, or a TriagePostError.
	 */
	press(input: PostInput, handoff?: HandoffDeps): Promise<Posted> {
		return this.#serial(() => this.#press(input, handoff));
	}

	/**
	 * A Prepare with nothing to post: it finishes what an earlier one on
	 * `head` was left without. What still isn't done; never rejects.
	 */
	finish(head: string, handoff?: HandoffDeps): Promise<Undone> {
		return this.#serial(() => this.#finishLeft(head, handoff));
	}

	/**
	 * A read found these posts: those in doubt are looked for, in the
	 * background, unless a look is out or the last one was just now.
	 */
	notice(fold: TriageFold): void {
		this.#doubt = inDoubt(fold).length > 0;
		if (!this.#doubt) this.#settled();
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
		this.#doubt = true;
		this.#wait = Math.min(
			this.#wait === 0 ? postTiming.againMs : this.#wait * 2,
			postTiming.againMaxMs,
		);
		this.#nextLook = postTiming.now() + this.#wait;
	}

	/** Nothing is in doubt: the next one is looked for at once. */
	#settled(): void {
		this.#doubt = false;
		this.#wait = 0;
		this.#nextLook = 0;
		this.#seen.clear();
	}

	/** Reads the ref and GitHub, and records what it finds. Writes nothing to GitHub. */
	async #look(): Promise<void> {
		// As it is now: a press before this look may have settled them.
		const posts = inDoubt(foldTriage(await this.source.store.events()));
		const reviews = posts.length > 0 ? await this.#reviews() : [];
		if (reviews && (await this.#settle(posts, reviews))) this.#settled();
		else this.#later();
	}

	/** GitHub's list; null when it can't be read. */
	#reviews(): Promise<RestReview[] | null> {
		return this.source.poster.reviews().catch(() => null);
	}

	/**
	 * Records what became of `posts` by GitHub's list. False while one that
	 * isn't there may still land. One recorded as failed stays so, unless it
	 * is there after all.
	 */
	async #settle(
		posts: readonly StoredPost[],
		reviews: readonly RestReview[],
	): Promise<boolean> {
		let all = true;
		for (const post of posts) {
			const found = this.#in(reviews, post)?.review;
			if (found) {
				await this.#record(post, recordOf(found, post.path === "prepare"));
				this.source.poster.found();
			} else if (post.state === "posting") {
				if (this.#mayStillLand(post)) all = false;
				else await this.#record(post, { failed: NEVER_LANDED });
			}
		}
		return all;
	}

	/**
	 * Timed from its latest `triage-path` (a resend under the id of one that
	 * failed is a try of its own, maybe another crb's), or from when that
	 * try's attempt ended here.
	 */
	#mayStillLand({ clientId, at }: StoredPost): boolean {
		const here = attempts.get(clientId);
		if (here === "running") return true;
		const now = postTiming.now();
		const key = `${clientId} ${at}`;
		const seen = this.#seen.get(key) ?? now;
		this.#seen.set(key, seen);
		const from = Math.max(here ?? 0, Math.min(at, seen));
		return now - from < postTiming.orphanMs;
	}

	/** Whether a review that posted is still what the reviewer last said, by GitHub's list. */
	#stands(reviews: readonly RestReview[], post: StoredPost): boolean {
		const found = this.#in(reviews, post);
		if (found || post.postedAt === undefined) return found?.stands ?? false;
		const { event } = this.#request(post);
		const { viewer } = this.source.poster;
		return !followedIn(reviews, event, viewer, post.postedAt);
	}

	async #press(input: PostInput, handoff?: HandoffDeps): Promise<Posted> {
		const { store, poster, checkHead } = this.source;
		const { clientId } = input;
		for (let tries = 0; tries < MAX_TRIES; tries++) {
			poster.check();
			const { posts } = foldTriage(await store.events());
			const known = posts.get(clientId);
			if (known && !sameReview(known, input)) {
				refuse("this press was sent before with something else");
			}
			// A resend of one that posted is answered, wherever the head is now.
			if (known?.state === "posted") return this.#answer(known, handoff);
			checkHead(input.head);
			// What may be on GitHub is settled before anything posts: every post
			// in doubt, and this same review, posted before or failed.
			const same = [...posts.values()].filter((p) => sameReview(p, input));
			const unsure = [...posts.values()].filter((p) => p.state === "posting");
			if (same.length + unsure.length > 0) {
				const reviews = await this.#reviews();
				const gone = same.filter((p) => p.state === "failed");
				if (!reviews || !(await this.#settle([...unsure, ...gone], reviews))) {
					throw new TriagePostError(
						"An earlier one may already be on GitHub, and GitHub can't say yet. Try again in a minute.",
						"triage-posting",
					);
				}
				const there =
					known && this.#in(reviews, known)
						? known
						: same.findLast((p) => this.#stands(reviews, p));
				if (there) return this.#answer(there, handoff, reviews);
			}
			if (poster.over()) {
				throw new TriagePostError(
					`${IS_OVER}: there is no one to send it to.`,
					"pr-over",
				);
			}
			const started = await this.#start(input, posts);
			if (started) return this.#send(started, handoff);
		}
		throw new TriagePostError(
			"Another crb is posting on this review. Try again in a minute.",
			"triage-posting",
		);
	}

	/**
	 * A press answered with the review that is there: it is the latest path
	 * again, and a Prepare finishes what was left undone. `reviews`: GitHub's
	 * list, where the press read it.
	 */
	async #answer(
		{ clientId, head, path, asks, next }: StoredPost,
		handoff?: HandoffDeps,
		reviews?: readonly RestReview[],
	): Promise<Posted> {
		const { store, slug, checkHead } = this.source;
		await this.#append("crb: triage path", (events) => {
			checkHead(head);
			if (foldTriage(events).latestPost?.clientId === clientId) return null;
			const post = { clientId, asks, next };
			return newEvent("triage-path", slug, { head, path, post }, "human");
		}).catch(warnUnrecorded);
		// As recorded now: a look, or this press, may have just settled it.
		const post = foldTriage(await store.events()).posts.get(clientId);
		const link = post?.url === undefined ? {} : { url: post.url };
		if (path !== "prepare") return link;
		return { ...link, ...(await this.#finishLeft(head, handoff, { reviews })) };
	}

	/**
	 * Runs, on a Prepare press, the steps the Comments posted on `head` were
	 * left without, whatever their asks were; `except`: one whose steps this
	 * press just ran. What still isn't done; never throws.
	 */
	async #finishLeft(
		head: string,
		handoff?: HandoffDeps,
		{
			reviews,
			except,
		}: { reviews?: readonly RestReview[]; except?: string } = {},
	): Promise<Undone> {
		const { store, poster } = this.source;
		const undone = (why: string): Undone => ({
			stillStands: why,
			handoffFailed: why,
		});
		let left: Undone = {};
		try {
			const { posts } = foldTriage(await store.events());
			const unfinished = [...posts.values()].filter(
				(p) => p.unfinished && p.head === head && p.clientId !== except,
			);
			if (unfinished.length === 0) return {};
			if (poster.over()) return undone(IS_OVER);
			const list = reviews ?? (await poster.reviews());
			for (const post of unfinished) {
				const { review = "" } = post;
				const req = this.#request(post);
				const answer = await poster.finish(req, review, list, handoff);
				const now = answer
					? leftOf(answer)
					: undone("GitHub doesn't list the comment yet");
				if (answer) await this.#took(post, answer.review, now);
				left = { ...left, ...now };
			}
			return left;
		} catch (error) {
			return undone(oneError(error));
		}
	}

	/**
	 * Stores what is about to post, and answers it with its text on GitHub.
	 * Null where the ref now holds a post that
	 * is in doubt, or this review posted since the press read `had`: another
	 * crb wrote.
	 */
	async #start(
		input: PostInput,
		had: TriageFold["posts"],
	): Promise<Started | null> {
		const { head, path, clientId } = input;
		const { checkHead, files, poster } = this.source;
		const next = path === "send-back" ? "author" : "kept";
		let post = null as Started | null;
		const isNew = (p: StoredPost) => had.get(p.clientId)?.state !== "posted";
		// Before the event is there: a read must never take it for one in doubt.
		const before = attempts.get(clientId);
		attempts.set(clientId, "running");
		const at = postTiming.now();
		try {
			await this.#append("crb: triage path", (events) => {
				post = null;
				checkHead(head);
				const fold = foldTriage(events);
				const taken = [...fold.posts.values()].some(
					(p) =>
						p.state === "posting" ||
						(p.state === "posted" && sameReview(p, input) && isNew(p)),
				);
				if (taken) return null;
				const asks = asksOf(input.asks, fold);
				// Of the head just checked, so what Preview showed of it.
				const { owner, repo, number } = poster.pr();
				const there: AsksAt = {
					owner,
					repo,
					number,
					commit: head,
					files: new Set(files()),
				};
				post = {
					...{ clientId, path, head, at, asks, next, state: "posting" },
					body: asksBody(asks, there),
				};
				return newEvent(
					"triage-path",
					this.source.slug,
					{ head, path, post: { clientId, asks, next } },
					"human",
				);
			});
		} catch (error) {
			post = null;
			throw error;
		} finally {
			if (!post) {
				if (before === undefined) attempts.delete(clientId);
				else attempts.set(clientId, before);
			}
		}
		return post;
	}

	async #send(post: Started, handoff?: HandoffDeps): Promise<Posted> {
		const { store, poster } = this.source;
		const { clientId } = post;
		let sent = false;
		let endHold = (_goOn: boolean): boolean => false;
		/** It certainly isn't on GitHub: whatever kept their turn goes on. */
		let refused = false;
		try {
			const beforePost = async () => {
				// It hands the turn on by itself: nothing asks for them meanwhile.
				if (post.next === "author") endHold = await poster.holdKeeps();
				const now = foldTriage(await store.events()).posts.get(clientId);
				const { orphanMs, spareMs } = postTiming;
				const age = postTiming.now() - post.at;
				if (
					now?.state !== "posting" ||
					age + GH_TIMEOUT_MS + spareMs > orphanMs
				) {
					throw new TriagePostError(
						"It took too long to start, so nothing was posted. Try again.",
						"triage-not-sent",
					);
				}
				sent = true;
			};
			const req = { ...this.#request(post), body: post.body };
			const answer = await poster.send(req, beforePost, handoff);
			const posted = await this.#took(post, answer.review, leftOf(answer));
			if (post.path !== "prepare") return posted;
			const except = clientId;
			const before = await this.#finishLeft(post.head, handoff, { except });
			return { ...before, ...posted };
		} catch (error) {
			// It landed, and reading the PR for its steps failed: none ran.
			const there = poster.landed(clientId);
			if (there) {
				const why = oneError(error);
				return await this.#took(post, there.review, {
					stillStands: why,
					handoffFailed: why,
				});
			}
			if (!sent || error instanceof WriteRefusedError) {
				refused = true;
				await this.#record(post, { failed: failureLine(error) }).catch(
					warnUnrecorded,
				);
				throw error;
			}
			// Nobody knows: it may be there, or land yet.
			attempts.set(clientId, postTiming.now());
			if (await this.#find(post)) return this.#answer(post, handoff);
			// Only a press writes to GitHub, and this one ends here: their turn is
			// the next Prepare's to keep.
			if (endHold(false)) await this.#leaveTurn().catch(warnUnrecorded);
			this.#later();
			throw new TriagePostError(
				`GitHub didn't answer, so it may be posted: ${oneError(error)}. crb is checking.`,
				"triage-in-doubt",
			);
		} finally {
			endHold(refused);
			if (attempts.get(clientId) === "running") {
				attempts.set(clientId, postTiming.now());
			}
		}
	}

	/** The turn the last Prepare was keeping isn't kept any more: its steps are undone again. */
	#leaveTurn(): Promise<void> {
		return this.#append("crb: triage turn not kept", (events) => {
			const last = [...foldTriage(events).posts.values()].findLast(
				(p) => p.path === "prepare" && p.state === "posted",
			);
			if (!last?.review || last.unfinished) return null;
			const { clientId, review: nodeId, url } = last;
			return newEvent(
				"triage-posted",
				this.source.slug,
				{ clientId, ...recordOf({ nodeId, url }, true) },
				"human",
			);
		});
	}

	/** Looks for a review whose answer was lost, as the verdict's retry does; whether it is there, and recorded. */
	async #find(post: StoredPost): Promise<boolean> {
		for (const wait of [0, ...LIST_WAITS_MS]) {
			if (wait > 0) await writeWaits.sleep(wait);
			const reviews = await this.#reviews();
			if (!reviews) return false;
			if (!this.#in(reviews, post)) continue;
			return this.#settle([post], reviews).catch(() => false);
		}
		return false;
	}

	/** A post in GitHub's list: by the review it was recorded as, else by its marker. */
	#in(reviews: readonly RestReview[], post: StoredPost) {
		const { viewer } = this.source.poster;
		return verdictIn(reviews, this.#request(post), viewer, post.review);
	}

	/**
	 * The verdict a post is: the asks as stored, nothing else. A review hands
	 * the turn on by itself; a Comment asks for the reviewer again. To look for
	 * one, or finish it: found by its marker or its id, never by its text, so
	 * its links lead nowhere here (#send has the text that posts).
	 */
	#request(post: StoredPost): VerdictRequest {
		return {
			clientId: post.clientId,
			event: post.path === "send-back" ? "REQUEST_CHANGES" : "COMMENT",
			body: asksBody(post.asks, null),
			commit: post.head,
			attemptedAt: new Date(post.at).toISOString(),
			retry: false,
			...(post.next === "kept" ? { next: [this.source.poster.login()] } : {}),
		};
	}

	/** GitHub has it, `left` undone. A record that can't be written leaves it to a later look. */
	async #took(
		post: StoredPost,
		review: VerdictAnswer["review"],
		left: Undone,
	): Promise<Posted> {
		const { id: nodeId, url } = review;
		const record = recordOf({ nodeId, url }, Object.keys(left).length > 0);
		await this.#record(post, record).catch(warnUnrecorded);
		return {
			...(record.url === undefined ? {} : { url: record.url }),
			...left,
		};
	}

	async #record(
		{ clientId }: StoredPost,
		what: OnGitHub | { failed: string },
	): Promise<void> {
		await this.#append("crb: triage posted", (events) => {
			const post = foldTriage(events).posts.get(clientId);
			if (!post) return null;
			// Settled meanwhile (another crb): GitHub's review stands over a
			// failure, and its steps, once done, stay done.
			if (post.state === "posted") {
				if (!post.unfinished || "failed" in what || what.unfinished)
					return null;
			} else if (post.state === "failed" && "failed" in what) return null;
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

/** Why a review's steps aren't all done, in the answer's words; nothing when they are. */
const leftOf = ({ handoffFailed, stillStands }: VerdictAnswer): Undone => ({
	...(handoffFailed !== undefined ? { handoffFailed } : {}),
	...(stillStands ? { stillStands: stillStands.message } : {}),
});

/** What the ref keeps of a review that is on GitHub. A link it wouldn't take (never GitHub's own) is none. */
const recordOf = (
	{ nodeId, url }: { nodeId: string; url?: string | undefined },
	unfinished: boolean,
): OnGitHub => ({
	review: nodeId,
	...(url?.startsWith("https://") ? { url } : {}),
	...(unfinished ? { unfinished: true } : {}),
});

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
