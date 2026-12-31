import {
	notifyManager,
	type QueryClient,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { type AgentThread, linkedAnchor } from "../../shared/agent";
import {
	type EditRequest,
	isPendingThread,
	type NewThreadAnswer,
	type NewThreadRequest,
	type ReplyRequest,
	type ResolveRequest,
	type ReviewThread,
	type ThreadComment,
	type ThreadComments,
	type ThreadGone,
	type ThreadsView,
	type ThreadUpdate,
	type VerdictAnswer,
	type VerdictEvent,
	type VerdictRequest,
} from "../../shared/types";
import { moveCardReply } from "../agent/agentWrites";
import { setLinkProblem } from "../agent/linkProblems";
import { prepareLanding } from "../agent/pendingThread";
import { holdWhilePosting } from "../agent/postingHold";
import { agentDraftText, setAgentDraft } from "../agent/threadAgent";
import {
	AGENT_PLACEMENTS_KEY,
	AGENT_THREADS_KEY,
	ApiError,
	commentsQuery,
	deleteComment,
	findThread,
	mergeQuery,
	overviewQuery,
	patchComment,
	postReply,
	postResolved,
	postThread,
	postVerdict,
	REVIEW_KEY,
	sessionQuery,
	verdictQuery,
} from "../api";
import {
	DELAYED_MS,
	isTransient,
	RETRY_DELAYS_MS,
	STALL_ATTEMPTS,
} from "../files/stateSync";
import { useReviewId } from "../reviewId";
import { verdictCommitOf } from "../verdict/verdictCommit";
import {
	dropPrWideVerdict,
	type VerdictSending,
	type VerdictStore,
	verdictDraftFor,
	verdictKey,
} from "../verdict/verdictDraft";
import {
	type Draft,
	type DraftStore,
	draftsFor,
	draftsKey,
	NEW_THREAD,
	newThreadKey,
	type SendingId,
} from "./drafts";
import {
	type RefusalStore,
	type RefusedAction,
	refusalsFor,
	refusalsKey,
	type StoredRefusal,
} from "./refusals";

/** The verdict's lane: one verdict at a time, refused ones listed as "Verdict". */
export const VERDICT_LANE = "verdict";

/** A random id for a reply; unique enough where randomUUID is missing (plain http). */
function newClientId(): string {
	try {
		if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
	} catch {}
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
}

/** How long an Overview card resolved or unresolved fades before it moves. */
export const FADE_MS = 4000;
/** Threads with a write out at once; the others wait their turn. */
export const MAX_IN_FLIGHT = 4;
/** How long a deleted comment can be undone before the delete is sent. */
export const DELETE_UNDO_MS = 5000;

type WriteAction = RefusedAction;

type Op =
	| {
			kind: "reply";
			text: string;
			/** The first attempt, its client id and the comments known then: the server's duplicate check. */
			id: SendingId;
			/** A resend after a failed or unknown attempt: dedupe first. */
			retry: boolean;
			/** Resent on load, left unconfirmed by an earlier page. */
			resumed?: boolean;
			/** The reviewer discarded it: not sent again (one already out may land). */
			discarded?: boolean;
			again?: boolean;
	  }
	| { kind: "resolve"; resolved: boolean; again?: boolean }
	| {
			kind: "edit";
			commentId: string;
			text: string;
			/** The body the edit started from: refused (409) if GitHub's differs. */
			from: string;
			/** "Save anyway": no check. */
			force: boolean;
			/** Resent on load, left unconfirmed by an earlier page (always with the check). */
			resumed?: boolean;
			/** The reviewer discarded it: not sent again (one already out may land). */
			discarded?: boolean;
			again?: boolean;
	  }
	| { kind: "delete"; commentId: string; again?: boolean }
	| {
			kind: "verdict";
			/** The press, as kept across reloads: every resend sends it again. */
			sending: VerdictSending;
			/** A resend after a failed or unknown attempt: the server looks for it first. */
			retry: boolean;
			/** Resent on load, left unconfirmed by an earlier page. */
			resumed?: boolean;
			/** The reviewer discarded it: not sent again (one already out may land). */
			discarded?: boolean;
			/** A refused verdict's Retry: landing settles the refusal. */
			again?: boolean;
	  }
	| {
			kind: "create";
			clientId: string;
			/** A resend after a failed or unknown attempt: the server looks for it first. */
			retry: boolean;
			/** Resent on load, left unconfirmed by an earlier page. */
			resumed?: boolean;
			/** The reviewer discarded it: not sent again (one already out may land). */
			discarded?: boolean;
			/** A refused write's Retry: landing settles the refusal. */
			again?: boolean;
			/**
			 * Lets go of its agent conversation's hold (deps.hold), taken when
			 * it first goes out and kept across retries until it lands or
			 * leaves the line.
			 */
			release?: (answer?: NewThreadAnswer) => void;
	  };

/**
 * A write refused for a reason retrying won't fix: listed (RefusedWrites)
 * until a Retry GitHub takes, or the reviewer drops it.
 */
export interface WriteFailure {
	/** Its slot in the thread (refusalKey): one per reply box, new thread, resolve, and comment edit or delete. */
	key: string;
	action: WriteAction;
	error: Error;
	code?: string;
	/** Where to fix it (a pending review: the PR's Files changed on GitHub). */
	url?: string;
	/** An edit or delete: the comment it was for. */
	commentId?: string;
	/** An edit refused as `changed`: the comment as GitHub has it now. */
	current?: ThreadComment;
	/** A refused "Save anyway": its Retry saves anyway too. */
	force?: boolean;
	/** A refused resolve or unresolve: the state intended. */
	resolved?: boolean;
	/** A refused verdict: the event pressed. */
	event?: VerdictEvent;
	/**
	 * A refused verdict: the message it was sent with (none when "Include a
	 * message" was off): what its Retry sends, never the box's text now.
	 */
	body?: string;
	/** A refused verdict: its Next line (CAR-47), which its Retry sends too. */
	next?: string[];
	/** A refused verdict: the chips taken off its Next line. */
	removed?: string[];
	/** When GitHub refused it (ISO; a repeat keeps the first): the list's order. */
	at: string;
	/** Retried: on its way again, listed until GitHub has it. */
	retrying?: boolean;
	/** When GitHub last refused it (ISO): a repeat refusal is news again. */
	last?: string;
}

/** A refused write and its thread (`new:<clientId>` for a new thread). */
export interface RefusedWrite extends WriteFailure {
	threadId: string;
}

/** One thread's writes as the UI shows them. */
export interface ThreadWriteView {
	threadId: string;
	/**
	 * The resolved state the reviewer intends while GitHub hasn't confirmed
	 * it (queued, on its way, or refused); undefined once it has.
	 */
	resolved?: boolean;
	/** Replies sent and not yet confirmed, oldest first. */
	replies: { text: string; attemptedAt: string }[];
	/** Edits saved and not yet confirmed: the comment's new text, shown at once. */
	edits: { commentId: string; text: string }[];
	/**
	 * Comments deleted and not yet confirmed: `undo` while the delete waits
	 * out DELETE_UNDO_MS (nothing sent yet), then on its way.
	 */
	deletes: { commentId: string; undo: boolean }[];
	/** The write waiting now (the first in line). */
	action: WriteAction | null;
	/** A reply an earlier page left unconfirmed is being resent (it can be discarded). */
	resumed: boolean;
	/** It has waited over DELAYED_MS. */
	delayed: boolean;
	/** Why it waits: the last transient failure, in a few words. */
	waiting: string | null;
	/** The last transient failure once STALL_ATTEMPTS in a row failed (retrying goes on). */
	stalled: Error | null;
	/** Writes GitHub refused, oldest first. */
	refused: WriteFailure[];
}

export interface ThreadWritesState {
	/** Threads with a write waiting, refused or intended. */
	threads: ReadonlyMap<string, ThreadWriteView>;
	/** A reply was refused for a pending review on GitHub (409). */
	pendingReview: { url: string } | null;
	/** Anything not yet on GitHub (a refused write and a delete still undoable included). */
	busy: boolean;
	/**
	 * Leaving would lose something, or leave a refusal unsettled: a resolve
	 * or unresolve (queued or on its way), a delete (in its undo window or
	 * on its way), any refused write until a Retry lands or it is dropped.
	 * Replies, edits and new threads on their way aren't: their drafts keep
	 * them, and the next page resends them (resume()).
	 */
	lost: boolean;
	/** Every refused write, oldest first (RefusedWrites). */
	refused: readonly RefusedWrite[];
	/** A verdict pressed and not yet on GitHub: shown at once, as sending. */
	verdict: { event: VerdictEvent; attemptedAt: string } | null;
	/**
	 * The last comment this page sent posted, but the opinion it withdraws
	 * still stands on GitHub (VerdictAnswer.stillStands); until the next press.
	 */
	verdictStillStands: NonNullable<VerdictAnswer["stillStands"]> | null;
	/**
	 * The last verdict this page sent posted, but a hand-off write failed
	 * (VerdictAnswer.handoffFailed: GitHub's message); until the next press.
	 */
	verdictHandoffFailed: string | null;
	/**
	 * Threads whose last comment the viewer deleted: gone on GitHub, still
	 * listed for FADE_MS (an Overview card fades) before the page drops them.
	 */
	gone: ReadonlySet<string>;
}

/** A verdict's hand-off (CAR-47): the Next line, and the chips taken off it. */
export interface Handoff {
	next: string[];
	removed: string[];
}

export interface ThreadWritesDeps {
	reply: (threadId: string, req: ReplyRequest) => Promise<ThreadUpdate>;
	resolve: (threadId: string, req: ResolveRequest) => Promise<ThreadUpdate>;
	edit: (
		threadId: string,
		commentId: string,
		req: EditRequest,
	) => Promise<ThreadUpdate>;
	remove: (
		threadId: string,
		commentId: string,
	) => Promise<ThreadUpdate | ThreadGone>;
	/** The thread is gone on GitHub (its last comment deleted): drop it from the page. */
	gone: (threadId: string) => void;
	/** "Show theirs": the comment as GitHub has it now, into the page. */
	theirs: (threadId: string, comment: ThreadComment) => void;
	/** A write's answer: the thread as GitHub has it now. */
	applied: (update: ThreadUpdate) => void;
	/**
	 * GitHub took a write that can change whether the PR may merge (a
	 * required conversation resolution): a resolve or unresolve, or a
	 * thread gone. Not a reply or an edit, which leave it as it was.
	 */
	mergeMayChange?: () => void;
	drafts: DraftStore;
	/**
	 * The thread's comment ids as the page has them now, read first if
	 * they aren't in (its opener at least).
	 */
	knownComments: (threadId: string) => string[] | Promise<string[]>;
	/** A new client id for a reply (crypto.randomUUID by default). */
	newId?: () => string;
	/** Whether GitHub has the thread resolved, as last read or answered; undefined if unknown. */
	confirmedResolved?: (threadId: string) => boolean | undefined;
	/** A reply was newly posted: no pending review stands in the way any more. */
	posted?: () => void;
	/** Starts a thread (`POST /api/threads`). */
	create?: (req: NewThreadRequest) => Promise<NewThreadAnswer>;
	/** A new thread's answer: into every thread list and its comments. */
	created?: (answer: NewThreadAnswer) => void;
	/**
	 * The full answer of a post under `clientId` (`GET
	 * threads/started/:clientId`): a just-posted thread's, once its id is
	 * known (CAR-603); null when GitHub has no such comment.
	 */
	find?: (clientId: string) => Promise<NewThreadAnswer | null>;
	/**
	 * A just-posted thread (stand-in id `pendingId`) found: GitHub's
	 * thread takes its place in the page; null, it's gone from GitHub.
	 */
	identified?: (pendingId: string, answer: NewThreadAnswer | null) => void;
	/**
	 * A new thread carrying agent conversation `conversation` goes out: the
	 * page holds where that conversation shows until it lands (the answer,
	 * right before `landTogether`) or leaves the line (refused, discarded:
	 * no answer). Kept across retries (postingHold.ts).
	 */
	hold?: (conversation: string) => (answer?: NewThreadAnswer) => void;
	/**
	 * Runs `created` and drops the new thread's draft as one change the
	 * page sees at once (TanStack's notify batch: its lists tell the page a
	 * task later, so a draft dropped at once would leave the spot empty
	 * in between). Default: both now.
	 */
	landTogether?: (
		answer: NewThreadAnswer,
		created: () => void,
		dropDraft: () => void,
	) => void;
	/** Where refusals are kept across reloads (none: memory only). */
	refusals?: RefusalStore;
	/** Submits a verdict (`POST /api/verdict`). */
	verdict?: (req: VerdictRequest) => Promise<VerdictAnswer>;
	/** A verdict GitHub took: into the page. */
	verdictLanded?: (answer: VerdictAnswer, event: VerdictEvent) => void;
	/** The verdict's message and the verdict on its way, kept across reloads. */
	verdictDraft?: VerdictStore;
	/** The head a verdict goes on now (verdictCommitOf: what the buttons name). */
	verdictCommit?: () => string;
}

interface Lane {
	ops: Op[];
	/** The first op is out. */
	sending: boolean;
	attempt: number;
	timer: ReturnType<typeof setTimeout> | undefined;
	/** When the first op started waiting (Date.now()). */
	since: number;
	waiting: string | null;
	lastTransient: Error | null;
	/** Refused writes by key (refusalKey), until settled. */
	refused: Map<string, WriteFailure>;
	/** Deletes waiting out DELETE_UNDO_MS, by comment id: nothing sent yet. */
	undo: Map<string, ReturnType<typeof setTimeout>>;
}

const actionOf = (op: Op): WriteAction =>
	op.kind === "verdict"
		? "Verdict"
		: op.kind === "create"
			? "New comment"
			: op.kind === "reply"
				? "Reply"
				: op.kind === "edit"
					? "Edit"
					: op.kind === "delete"
						? "Delete"
						: op.resolved
							? "Resolve"
							: "Unresolve";

/** A write's slot for its refusal: a thread has one reply box and one resolve state. */
export const refusalKey = (
	op:
		| { kind: "reply" | "create" | "resolve" | "verdict" }
		| { kind: "edit" | "delete"; commentId: string },
): string =>
	op.kind === "edit" || op.kind === "delete"
		? `${op.kind}:${op.commentId}`
		: op.kind;

/** Those whose text a drop loses (a resolve or delete only leaves GitHub as it is). */
export const dropLosesText = (f: Pick<WriteFailure, "action">) =>
	f.action === "Reply" || f.action === "Edit" || f.action === "New comment";

const isGone = (answer: ThreadUpdate | ThreadGone): answer is ThreadGone =>
	(answer as Partial<ThreadGone>).gone === true;

/** The thread's comments couldn't be read: a reply waits (retried like a lost server). */
class NoKnownCommentsError extends ApiError {
	constructor() {
		super(0, "Couldn't read the thread's comments");
		this.name = "NoKnownCommentsError";
	}
}

function waitReason(error: unknown): string {
	if (error instanceof NoKnownCommentsError) return error.message;
	if (error instanceof ApiError && error.status === 0) return "Can't reach crb";
	return error instanceof Error ? error.message : String(error);
}

/** A refusal as storage keeps it: GitHub's message, not the error (nor a changed comment's text). */
const stored = (threadId: string, f: WriteFailure): StoredRefusal => ({
	threadId,
	key: f.key,
	action: f.action,
	message: f.error.message,
	at: f.at,
	...(f.code ? { code: f.code } : {}),
	...(f.url ? { url: f.url } : {}),
	...(f.commentId ? { commentId: f.commentId } : {}),
	...(f.force ? { force: true } : {}),
	...(f.resolved !== undefined ? { resolved: f.resolved } : {}),
	...(f.event ? { event: f.event } : {}),
	...(f.body ? { body: f.body } : {}),
});

const asError = (error: unknown) =>
	error instanceof Error ? error : new Error(String(error ?? "Unknown error"));

/** Lets go of a new thread's hold on its agent conversation (once). */
function letGo(
	op: Extract<Op, { kind: "create" }>,
	answer?: NewThreadAnswer,
): void {
	const release = op.release;
	op.release = undefined;
	release?.(answer);
}

/**
 * The reviewer's writes to GitHub threads (replies, resolve, unresolve,
 * editing and deleting their comments), with the review states' timing
 * (stateSync.ts). Each is one explicit
 * action and shows at once; this sends it until GitHub has it:
 * - one thread's writes go one at a time, in order (a reply then a resolve
 *   lands in that order); threads go in parallel, MAX_IN_FLIGHT at most;
 * - transient failures (unreachable, 408, 429, 5xx) retry with backoff
 *   (RETRY_DELAYS_MS), red after STALL_ATTEMPTS in a row while retrying
 *   goes on. A reply resent after a failed or unknown attempt says
 *   `retry: true` with its first `attemptedAt`, so the server checks GitHub
 *   for it before posting again;
 * - any other refusal (400, 403, 404, 409) is listed at once (`refused`,
 *   kept across reloads in RefusalStore) and never sent again by itself: a
 *   refused reply's text goes back into the box, a refused resolve keeps
 *   its intended state, a refused edit goes back to its editor (the draft
 *   kept), until a retry() GitHub takes or drop();
 * - a delete waits DELETE_UNDO_MS first (undoDelete() cancels it, nothing
 *   sent), then goes in line like the rest.
 * Nothing is ever written without the reviewer's action: a reply left
 * unconfirmed by a reload is resent only through resume() (an edit too:
 * the server finds it landed).
 */
export class ThreadWrites {
	readonly #deps: ThreadWritesDeps;
	readonly #lanes = new Map<string, Lane>();
	#inFlight = 0;
	#pendingReview: { url: string } | null = null;
	#stillStands: ThreadWritesState["verdictStillStands"] = null;
	#handoffFailed: string | null = null;
	#lastAttempt = 0;
	#delayTimer: ReturnType<typeof setTimeout> | undefined;
	/** Threads gone on GitHub, fading before the page drops them. */
	readonly #gone = new Map<string, ReturnType<typeof setTimeout>>();
	/** `#gone`'s ids as the state shows them: a new set only when they change. */
	#goneIds: ReadonlySet<string> = new Set();
	readonly #listeners = new Set<() => void>();
	#state: ThreadWritesState;

	constructor(deps: ThreadWritesDeps) {
		this.#deps = deps;
		this.#state = this.#build();
	}

	get drafts(): DraftStore {
		return this.#deps.drafts;
	}

	/** Posts `text` as a reply (blank text is never sent); the box clears. */
	reply(threadId: string, text: string): void {
		// Just posted, GitHub's id on its way (CAR-603): nothing to reply to yet.
		if (!text.trim() || isPendingThread(threadId)) return;
		const id = this.#newSending();
		const { drafts } = this.#deps;
		drafts.addSending(threadId, text, id);
		drafts.setText(threadId, "");
		const lane = this.#lane(threadId);
		this.#settle(threadId, lane, "reply");
		this.#push(lane, { kind: "reply", text, id, retry: false });
	}

	/**
	 * Posts the new thread's draft (drafts.ts `create`, blank never sent): it
	 * shows at once as sending, the draft kept until GitHub has it. Its lane
	 * is `new:<clientId>`.
	 */
	createThread(clientId: string): void {
		const { drafts } = this.#deps;
		const draft = drafts.newThread(clientId);
		if (!draft?.create || !draft.text.trim() || draft.create.sending) return;
		const laneId = newThreadKey(clientId);
		const lane = this.#lane(laneId);
		this.#settle(laneId, lane, "create");
		drafts.markNewSending(clientId, this.#stamp());
		this.#push(lane, { kind: "create", clientId, retry: false });
	}

	/**
	 * Submits the reviewer's verdict on `commit` (one review on GitHub),
	 * with `body` when a message is included (needed for COMMENT and
	 * REQUEST_CHANGES: blank, nothing is sent). It shows at once as
	 * sending, kept across reloads (verdictDraft) until GitHub has it; the
	 * message leaves the box meanwhile. One at a time: a press while one is
	 * on its way sends nothing (false). `handoff`: the Next line (CAR-47)
	 * and the chips taken off it, whose hand-off follows the review.
	 */
	submitVerdict(
		event: VerdictEvent,
		body: string | undefined,
		commit: string,
		handoff?: Handoff,
	) {
		const store = this.#deps.verdictDraft;
		const text = body?.trim() ? body : undefined;
		if (event !== "APPROVE" && !text) return false;
		if (this.#verdictOut() || store?.sending()) return false;
		const lane = this.#lane(VERDICT_LANE);
		const sending = this.#newVerdict(event, text, commit, true, handoff);
		this.#stillStands = null;
		this.#handoffFailed = null;
		// The new press supersedes a refused one; its message stays the reviewer's.
		this.#settleVerdict(lane, sending.body);
		this.#push(lane, { kind: "verdict", sending, retry: false });
		return true;
	}

	/**
	 * A refused verdict is superseded (a new press, or another verdict
	 * landed): settled, so its Retry can't post a second review, but its
	 * message is never lost: back in the box (after a blank line if the box
	 * has other text; left as is if it already holds it), unless `sent` is
	 * that same message.
	 */
	#settleVerdict(lane: Lane, sent: string | undefined): void {
		const key = refusalKey({ kind: "verdict" });
		const body = lane.refused.get(key)?.body;
		this.#settle(VERDICT_LANE, lane, key);
		const store = this.#deps.verdictDraft;
		if (!store || !body?.trim() || body === sent) return;
		const now = store.text();
		if (now === body || now.split("\n\n").includes(body)) return;
		store.setText(now.trim() ? `${now}\n\n${body}` : body);
	}

	/** A verdict is in line, on its way or waiting out a backoff. */
	#verdictOut(): boolean {
		return (this.#lanes.get(VERDICT_LANE)?.ops.length ?? 0) > 0;
	}

	/**
	 * A new verdict's identity, kept until GitHub has it; a press (`fromBox`)
	 * takes its message out of the box.
	 */
	#newVerdict(
		event: VerdictEvent,
		body: string | undefined,
		commit: string,
		fromBox = true,
		handoff?: Handoff,
	): VerdictSending {
		const sending: VerdictSending = {
			clientId: (this.#deps.newId ?? newClientId)(),
			event,
			...(body ? { body } : {}),
			commit,
			attemptedAt: this.#stamp(),
			sentOnce: false,
			...(handoff ? { next: handoff.next, removed: handoff.removed } : {}),
		};
		const store = this.#deps.verdictDraft;
		store?.setSending(sending);
		if (body && fromBox) store?.setText("");
		return sending;
	}

	/**
	 * Resolves or unresolves the thread. Back to the state GitHub has with
	 * none of it on its way (an undo, a refused one let go): nothing is sent,
	 * and what waited in line for it is dropped.
	 */
	setResolved(threadId: string, resolved: boolean): void {
		// Just posted, GitHub's id on its way (CAR-603): nothing to resolve yet.
		if (isPendingThread(threadId)) return;
		const lane = this.#lane(threadId);
		this.#settle(threadId, lane, "resolve");
		const outResolve = lane.sending && lane.ops[0]?.kind === "resolve";
		if (!outResolve && this.#deps.confirmedResolved?.(threadId) === resolved) {
			lane.ops = lane.ops.filter(
				(op, i) => op.kind !== "resolve" || (i === 0 && lane.sending),
			);
			this.#prune(threadId);
			this.#changed();
			return;
		}
		// A resolve still in line takes the newer intent.
		const last = lane.ops.at(-1);
		const queued = lane.ops.length > (lane.sending ? 1 : 0);
		if (last?.kind === "resolve" && queued) {
			last.resolved = resolved;
			this.#changed();
			return;
		}
		this.#push(lane, { kind: "resolve", resolved });
	}

	/**
	 * Sends the thread's writes again now: a stalled one at once, and a
	 * refused one (`key`; all of the thread's without it, but an edit
	 * changed on GitHub): a reply with what its box holds, a resolve as
	 * intended. It stays listed, retrying, until GitHub has it; refused
	 * again, with GitHub's new message.
	 */
	retry(threadId: string, key?: string): void {
		const lane = this.#lanes.get(threadId);
		if (!lane) return;
		const keys = key
			? [key]
			: [...lane.refused.values()]
					.filter((f) => f.code !== "changed")
					.map((f) => f.key);
		for (const k of keys) this.#again(threadId, lane, k);
		if (lane.timer !== undefined) {
			clearTimeout(lane.timer);
			lane.timer = undefined;
		}
		lane.attempt = 0;
		lane.since = Date.now();
		this.#prune(threadId);
		this.#changed();
		this.#pump();
	}

	/**
	 * Whether a refused write's Retry has something to send now: a reply's
	 * box, an edit's or new thread's draft with text (an edit's changed from
	 * where it started); a resolve or delete always.
	 */
	sendable(
		threadId: string,
		f: Pick<
			WriteFailure,
			"action" | "commentId" | "resolved" | "event" | "body"
		>,
	): boolean {
		const { drafts } = this.#deps;
		if (f.action === "Verdict") {
			// What was pressed, again: Approve goes without a message; the
			// others had one. Not while a verdict is on its way.
			const store = this.#deps.verdictDraft;
			if (!f.event || !this.#deps.verdict || store?.sending()) return false;
			if (this.#verdictOut()) return false;
			return f.event === "APPROVE" || (f.body?.trim() ?? "") !== "";
		}
		if (f.action === "Reply") return drafts.text(threadId).trim() !== "";
		if (f.action === "New comment") {
			const d = drafts.newThread(threadId.slice(NEW_THREAD.length));
			return Boolean(d?.create && !d.create.sending && d.text.trim());
		}
		if (f.action === "Edit") {
			const d = drafts.edit(f.commentId ?? "");
			return Boolean(d?.edit && d.text.trim() && d.text !== d.edit.from);
		}
		if (f.action === "Delete") return Boolean(f.commentId);
		return f.resolved !== undefined;
	}

	/** Retries every refused write (but edits changed on GitHub). */
	retryAll(): void {
		for (const threadId of [...this.#lanes.keys()]) {
			const lane = this.#lanes.get(threadId);
			if (lane && [...lane.refused.values()].some((f) => !f.retrying)) {
				this.retry(threadId);
			}
		}
	}

	/** The refusal's write, in line again (nothing to send: settled). */
	#again(threadId: string, lane: Lane, key: string): void {
		const failed = lane.refused.get(key);
		if (!failed || failed.retrying || !this.sendable(threadId, failed)) return;
		let op: Op | null = null;
		if (failed.action === "Verdict" && failed.event) {
			// Refused for good: a new verdict (a new client id, today's head),
			// sending exactly what was pressed (its message, or none).
			op = {
				kind: "verdict",
				sending: this.#newVerdict(
					failed.event,
					failed.body?.trim() ? failed.body : undefined,
					this.#deps.verdictCommit?.() ?? "",
					false,
					failed.next
						? { next: failed.next, removed: failed.removed ?? [] }
						: undefined,
				),
				retry: false,
			};
		} else if (failed.action === "Reply") {
			const text = this.#deps.drafts.text(threadId);
			if (text.trim()) {
				// Refused for good: a new reply to GitHub (a new client id, and
				// the comments known when it goes), never the refused one again.
				const id = this.#newSending();
				this.#deps.drafts.addSending(threadId, text, id);
				this.#deps.drafts.setText(threadId, "");
				// Certainly new: nothing to look for first.
				op = { kind: "reply", text, id, retry: false };
			}
		} else if (failed.action === "New comment") {
			const clientId = threadId.slice(NEW_THREAD.length);
			const draft = this.#deps.drafts.newThread(clientId);
			if (draft?.create && draft.text.trim() && !draft.create.sending) {
				this.#deps.drafts.markNewSending(clientId, this.#stamp());
				// Refused (4xx): it didn't land, but a look first costs little.
				op = { kind: "create", clientId, retry: true };
			}
		} else if (failed.action === "Edit" && failed.commentId) {
			op = this.#editOp(failed.commentId, failed.force === true);
		} else if (failed.action === "Delete" && failed.commentId) {
			// Asked for again, explicitly: sent now, no second undo window.
			op = { kind: "delete", commentId: failed.commentId };
		} else if (failed.resolved !== undefined) {
			op = { kind: "resolve", resolved: failed.resolved };
		}
		// Nothing to send (a cleared box, a gone draft): it stays listed;
		// only Drop lets it go.
		if (!op) return;
		op.again = true;
		lane.refused.set(key, { ...failed, retrying: true });
		// A reply's, edit's or new thread's draft holds it now, resent after
		// a reload; a resolve or delete stays kept until GitHub has it.
		if (dropLosesText(failed)) this.#deps.refusals?.remove(threadId, key);
		lane.ops.push(op);
	}

	/**
	 * Resends every reply the drafts hold as sent but unconfirmed (a reload
	 * cut it short), each with `retry: true`: the server finds one that did
	 * land, so it shows once.
	 */
	resume(): void {
		const verdict = this.#deps.verdictDraft?.sending();
		if (verdict) {
			const lane = this.#lane(VERDICT_LANE);
			const known = lane.ops.some(
				(op) =>
					op.kind === "verdict" && op.sending.clientId === verdict.clientId,
			);
			if (!known) {
				// Cut short by a reload: it may have landed, so the server looks first.
				// A refused verdict listed again (restore()) is the one this
				// Retry was for: retrying, settled when it lands.
				const refused = lane.refused.get(refusalKey({ kind: "verdict" }));
				if (refused) {
					lane.refused.set(refused.key, { ...refused, retrying: true });
				}
				lane.ops.push({
					kind: "verdict",
					sending: verdict,
					retry: true,
					resumed: true,
					...(refused ? { again: true } : {}),
				});
				if (lane.ops.length === 1) lane.since = Date.now();
			}
		}
		for (const d of this.#deps.drafts.get()) {
			if (d.create?.sending) {
				const { clientId } = d.create;
				const lane = this.#lane(d.threadId);
				const known = lane.ops.some(
					(op) => op.kind === "create" && op.clientId === clientId,
				);
				if (known) continue;
				lane.ops.push({
					kind: "create",
					clientId,
					retry: true,
					resumed: true,
				});
				if (lane.ops.length === 1) lane.since = Date.now();
				continue;
			}
			if (d.edit?.saving) {
				const { commentId } = d.edit;
				const lane = this.#lane(d.threadId);
				const known = lane.ops.some(
					(op) => op.kind === "edit" && op.commentId === commentId,
				);
				if (known) continue;
				// The server finds it landed (GitHub's body is the new text);
				// never forced: GitHub may have a newer edit since.
				lane.ops.push({
					kind: "edit",
					commentId,
					text: d.text,
					from: d.edit.from,
					force: false,
					resumed: true,
				});
				if (lane.ops.length === 1) lane.since = Date.now();
				continue;
			}
			if (!d.sending) continue;
			const { sentOnce: _, ...id } = d.sending;
			const lane = this.#lane(d.threadId);
			const known = lane.ops.some(
				(op) => op.kind === "reply" && op.id.clientId === id.clientId,
			);
			if (known) continue;
			lane.ops.push({
				kind: "reply",
				text: d.text,
				id,
				retry: true,
				resumed: true,
			});
			if (lane.ops.length === 1) lane.since = Date.now();
		}
		this.#changed();
		this.#pump();
	}

	/**
	 * Drops a refused write (the reviewer confirmed): a reply's box, an
	 * edit's or a new thread's draft is gone; a resolve or delete leaves
	 * GitHub's state as it is. Not one being retried.
	 */
	drop(threadId: string, key: string): void {
		const lane = this.#lanes.get(threadId);
		const failed = lane?.refused.get(key);
		if (!lane || !failed || failed.retrying) return;
		this.#settle(threadId, lane, key);
		// A draft on its way (sent again, from another tab) isn't this
		// refusal's any more: it stays, to land or be refused anew.
		const { drafts } = this.#deps;
		// A refused verdict's message goes with it (it lives on the refusal).
		if (failed.action === "Reply") drafts.setText(threadId, "");
		else if (failed.action === "New comment") {
			const d = drafts.newThread(threadId.slice(NEW_THREAD.length));
			if (!d?.create?.sending) drafts.discard(threadId);
		} else if (failed.action === "Edit" && failed.commentId) {
			if (!drafts.edit(failed.commentId)?.edit?.saving) {
				drafts.dropEdit(failed.commentId);
			}
		}
		this.#prune(threadId);
		this.#changed();
	}

	/**
	 * Drops the thread's draft, its edit drafts and its replies and edits not
	 * yet sent or resent (one already out may still land: GitHub then shows
	 * it). The reviewer's
	 * explicit choice; nothing else ever drops typed text.
	 */
	discard(threadId: string): void {
		const lane = this.#lanes.get(threadId);
		if (lane) {
			lane.ops = lane.ops.filter((op, i) => {
				if (op.kind === "edit") return i === 0 && lane.sending;
				if (op.kind === "create") {
					if (i === 0 && lane.sending) {
						op.discarded = true;
						return true;
					}
					letGo(op);
					return false;
				}
				if (op.kind !== "reply") return true;
				if (i === 0 && lane.sending) {
					op.discarded = true;
					return true;
				}
				return false;
			});
			for (const f of [...lane.refused.values()]) {
				if (dropLosesText(f)) this.#settle(threadId, lane, f.key);
			}
			if (lane.ops.length === 0 && lane.timer !== undefined) {
				clearTimeout(lane.timer);
				lane.timer = undefined;
			}
			this.#prune(threadId);
		}
		this.#deps.drafts.discard(threadId);
		this.#changed();
	}

	/**
	 * Drops only the replies and edits resent from an earlier page (their
	 * drafts too): the box and writes made since stay. One already out is
	 * marked so it's never sent again (if it lands, GitHub shows it).
	 */
	discardResumed(threadId: string): void {
		const lane = this.#lanes.get(threadId);
		if (!lane) return;
		const dropped: string[] = [];
		const edits: string[] = [];
		const created: string[] = [];
		let verdict = false;
		lane.ops = lane.ops.filter((op, i) => {
			if (op.kind === "verdict" && op.resumed) {
				verdict = true;
				if (i === 0 && lane.sending) {
					op.discarded = true;
					return true;
				}
				return false;
			}
			if (op.kind === "edit" && op.resumed) {
				edits.push(op.commentId);
				if (i === 0 && lane.sending) {
					op.discarded = true;
					return true;
				}
				return false;
			}
			if (op.kind === "create" && op.resumed) {
				created.push(op.clientId);
				if (i === 0 && lane.sending) {
					op.discarded = true;
					return true;
				}
				letGo(op);
				return false;
			}
			if (op.kind !== "reply" || !op.resumed) return true;
			dropped.push(op.id.attemptedAt);
			if (i === 0 && lane.sending) {
				op.discarded = true;
				return true;
			}
			return false;
		});
		// The one waiting out a backoff is gone: the next goes now.
		if (
			dropped.length + edits.length + created.length + (verdict ? 1 : 0) > 0 &&
			!lane.sending &&
			lane.timer !== undefined
		) {
			clearTimeout(lane.timer);
			lane.timer = undefined;
			lane.attempt = 0;
			lane.waiting = null;
			lane.lastTransient = null;
			lane.since = Date.now();
		}
		for (const at of dropped) this.#deps.drafts.confirm(threadId, at);
		for (const id of edits) this.#deps.drafts.dropEdit(id);
		for (const id of created) this.#deps.drafts.discard(newThreadKey(id));
		if (verdict) {
			this.#deps.verdictDraft?.setSending(null);
			// The refusal this resend was the Retry of is listed again, not
			// retrying: Retry and Drop work, and leaving asks.
			const key = refusalKey({ kind: "verdict" });
			const refused = lane.refused.get(key);
			if (refused?.retrying) {
				const { retrying: _, ...rest } = refused;
				lane.refused.set(key, rest);
			}
		}
		this.#prune(threadId);
		this.#changed();
		this.#pump();
	}

	/**
	 * Saves the comment's edit draft to GitHub (`force`: "Save anyway", no
	 * changed-on-GitHub check). Its new text shows at once; the editor
	 * closes. Nothing when the draft is blank or unchanged.
	 */
	saveEdit(threadId: string, commentId: string, force = false): void {
		const lane = this.#lane(threadId);
		const op = this.#editOp(commentId, force);
		if (!op) {
			this.#prune(threadId);
			return;
		}
		this.#settle(threadId, lane, refusalKey({ kind: "edit", commentId }));
		this.#push(lane, op);
	}

	/** Lets the comment's edit go: its draft dropped, a refusal of it cleared. */
	cancelEdit(threadId: string, commentId: string): void {
		this.#deps.drafts.dropEdit(commentId);
		const lane = this.#lanes.get(threadId);
		if (lane) {
			this.#settle(threadId, lane, refusalKey({ kind: "edit", commentId }));
			this.#prune(threadId);
		}
		this.#changed();
	}

	/**
	 * An edit refused as changed on GitHub: GitHub's text into the page, and
	 * the draft starts from it now (the reviewer has seen theirs: a Save
	 * then saves over it). The draft stays in the editor.
	 */
	showTheirs(threadId: string, commentId: string): void {
		const lane = this.#lanes.get(threadId);
		const failed = lane?.refused.get(refusalKey({ kind: "edit", commentId }));
		if (!lane || failed?.action !== "Edit" || !failed.commentId) return;
		if (failed.current) {
			try {
				this.#deps.theirs(threadId, failed.current);
			} catch {}
			this.#deps.drafts.setFrom(failed.commentId, failed.current.body);
		}
		// Not saved yet: listed (Retry saves it over theirs now, or Drop)
		// until it is saved, cancelled or dropped.
		const { current: _, ...rest } = failed;
		lane.refused.set(failed.key, rest);
		this.#changed();
	}

	/**
	 * Deletes the comment: shown deleted at once, sent after DELETE_UNDO_MS
	 * unless undone (GitHub blanks a thread's opener with replies after it
	 * to "[deleted]" instead; the server decides).
	 */
	deleteComment(threadId: string, commentId: string): void {
		if (!commentId) return;
		const lane = this.#lane(threadId);
		const out = lane.ops.some(
			(op) => op.kind === "delete" && op.commentId === commentId,
		);
		if (out || lane.undo.has(commentId)) return;
		this.#settle(threadId, lane, refusalKey({ kind: "delete", commentId }));
		lane.undo.set(
			commentId,
			setTimeout(() => {
				lane.undo.delete(commentId);
				this.#push(lane, { kind: "delete", commentId });
			}, DELETE_UNDO_MS),
		);
		this.#changed();
	}

	/** Undoes a delete still waiting out its window: nothing is sent. */
	undoDelete(threadId: string, commentId: string): void {
		const lane = this.#lanes.get(threadId);
		const timer = lane?.undo.get(commentId);
		if (!lane || timer === undefined) return;
		clearTimeout(timer);
		lane.undo.delete(commentId);
		this.#prune(threadId);
		this.#changed();
	}

	state = (): ThreadWritesState => this.#state;
	getState = this.state;

	subscribe = (listener: () => void) => {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	};

	/**
	 * A new reply's identity: now and a client id. The comments it knows
	 * are taken at its first send (#send), once the thread's earlier
	 * writes are answered.
	 */
	#newSending(): SendingId {
		return {
			attemptedAt: this.#stamp(),
			clientId: (this.#deps.newId ?? newClientId)(),
			knownCommentIds: [],
		};
	}

	/** A unique ISO time for a reply's first attempt. */
	#stamp(): string {
		const now = Math.max(Date.now(), this.#lastAttempt + 1);
		this.#lastAttempt = now;
		return new Date(now).toISOString();
	}

	/** The edit draft's save, or null when blank or unchanged (the draft is dropped then). */
	#editOp(commentId: string, force: boolean): Op | null {
		const { drafts } = this.#deps;
		const draft = drafts.edit(commentId);
		if (!draft?.edit) return null;
		if (!draft.text.trim() || draft.text === draft.edit.from) {
			if (draft.text === draft.edit.from) drafts.dropEdit(commentId);
			return null;
		}
		drafts.markSaving(commentId, true);
		return {
			kind: "edit",
			commentId,
			text: draft.text,
			from: draft.edit.from,
			force,
		};
	}

	/** The thread is gone on GitHub: listed as gone for FADE_MS, then dropped. */
	#markGone(threadId: string) {
		if (this.#gone.has(threadId)) return;
		this.#gone.set(
			threadId,
			setTimeout(() => this.#dropGone(threadId), FADE_MS),
		);
		this.#goneIds = new Set(this.#gone.keys());
	}

	#dropGone(threadId: string) {
		clearTimeout(this.#gone.get(threadId));
		this.#gone.delete(threadId);
		this.#goneIds = new Set(this.#gone.keys());
		try {
			this.#deps.gone(threadId);
		} catch {}
		this.#changed();
	}

	/** Those of these threads fading out as gone leave now (the list was switched). */
	settleGone(threadIds: Iterable<string>): void {
		for (const id of threadIds) if (this.#gone.has(id)) this.#dropGone(id);
	}

	#lane(threadId: string): Lane {
		let lane = this.#lanes.get(threadId);
		if (!lane) {
			lane = {
				ops: [],
				sending: false,
				attempt: 0,
				timer: undefined,
				since: Date.now(),
				waiting: null,
				lastTransient: null,
				refused: new Map(),
				undo: new Map(),
			};
			this.#lanes.set(threadId, lane);
		}
		return lane;
	}

	#push(lane: Lane, op: Op) {
		if (lane.ops.length === 0) {
			lane.since = Date.now();
			lane.attempt = 0;
		}
		lane.ops.push(op);
		this.#changed();
		this.#pump();
	}

	/** The refusal under `key` is settled: out of the list and of storage. */
	#settle(threadId: string, lane: Lane, key: string) {
		if (!lane.refused.delete(key)) return;
		this.#deps.refusals?.remove(threadId, key);
	}

	/** GitHub refused it: listed (a repeat keeps its place, with the new message) and kept. */
	#refuse(threadId: string, lane: Lane, failure: Omit<WriteFailure, "at">) {
		const last = new Date().toISOString();
		const at = lane.refused.get(failure.key)?.at ?? last;
		const f: WriteFailure = { ...failure, at, last };
		lane.refused.set(f.key, f);
		this.#deps.refusals?.put(stored(threadId, f));
	}

	/**
	 * Lists the refusals an earlier page kept (once the drafts are bound),
	 * all of them: one whose draft is empty or gone (cleared, or sent from
	 * another tab) shows with no text, and only Drop lets it go.
	 */
	restore(): void {
		const store = this.#deps.refusals;
		if (!store) return;
		for (const r of store.get()) {
			const lane = this.#lane(r.threadId);
			if (lane.refused.has(r.key)) continue;
			const { threadId: _, message, ...rest } = r;
			lane.refused.set(r.key, {
				...rest,
				error: new Error(message),
				last: r.at,
			});
		}
		this.#changed();
	}

	/** Drops a lane with nothing left to show. */
	#prune(threadId: string) {
		const lane = this.#lanes.get(threadId);
		if (
			lane &&
			lane.ops.length === 0 &&
			lane.refused.size === 0 &&
			lane.timer === undefined &&
			lane.undo.size === 0
		) {
			this.#lanes.delete(threadId);
		}
	}

	#pump() {
		for (const [threadId, lane] of this.#lanes) {
			if (this.#inFlight >= MAX_IN_FLIGHT) return;
			if (lane.sending || lane.timer !== undefined) continue;
			const op = lane.ops[0];
			if (!op) continue;
			lane.sending = true;
			this.#inFlight++;
			void this.#send(threadId, lane, op);
		}
	}

	async #send(threadId: string, lane: Lane, op: Op) {
		if (op.kind === "create") return this.#sendCreate(threadId, lane, op);
		if (op.kind === "verdict") return this.#sendVerdict(threadId, lane, op);
		let update: ThreadUpdate | ThreadGone;
		try {
			if (op.kind === "reply") {
				if (op.id.knownCommentIds.length === 0) {
					// First send: the thread as it is now, its earlier writes in.
					const found = this.#deps.knownComments(threadId);
					// In the cache: sent at once, no tick lost.
					const known = Array.isArray(found) ? found : await found;
					// Discarded while the comments were read: never posted.
					if (op.discarded) throw new Error("Discarded");
					if (known.length === 0) throw new NoKnownCommentsError();
					op.id = { ...op.id, knownCommentIds: known };
					this.#deps.drafts.setKnown(threadId, op.id.attemptedAt, known);
				}
				const req: ReplyRequest = {
					body: op.text,
					attemptedAt: op.id.attemptedAt,
					retry: op.retry,
					clientId: op.id.clientId,
					knownCommentIds: op.id.knownCommentIds,
				};
				const answer = this.#deps.reply(threadId, req);
				this.#deps.drafts.markSent(threadId, op.id.attemptedAt);
				update = await answer;
			} else if (op.kind === "edit") {
				update = await this.#deps.edit(threadId, op.commentId, {
					body: op.text,
					from: op.from,
					force: op.force,
				});
			} else if (op.kind === "delete") {
				update = await this.#deps.remove(threadId, op.commentId);
			} else {
				update = await this.#deps.resolve(threadId, { resolved: op.resolved });
			}
		} catch (error) {
			lane.sending = false;
			this.#inFlight--;
			this.#failed(threadId, lane, op, error);
			return;
		}
		lane.sending = false;
		this.#inFlight--;
		this.#landed(threadId, op, update);
		if (op.again) this.#settle(threadId, lane, refusalKey(op));
		if (op.kind === "reply") {
			this.#deps.drafts.confirm(threadId, op.id.attemptedAt);
			// GitHub took a new reply: a pending review no longer blocks. (A
			// retry may have found an earlier one while a review is pending.)
			if (!op.retry) {
				this.#pendingReview = null;
				this.#deps.posted?.();
			}
		}
		lane.ops.shift();
		lane.attempt = 0;
		lane.waiting = null;
		lane.lastTransient = null;
		lane.since = Date.now();
		this.#prune(threadId);
		this.#changed();
		this.#pump();
	}

	/** A new thread's post: its draft is the request (the text as it is now). */
	async #sendCreate(
		laneId: string,
		lane: Lane,
		op: Extract<Op, { kind: "create" }>,
	) {
		const { drafts } = this.#deps;
		let answer: NewThreadAnswer;
		let carried: string | undefined;
		let sent: { req: NewThreadRequest; draft: Draft } | undefined;
		try {
			const draft = drafts.newThread(op.clientId);
			const c = draft?.create;
			carried = c?.agentThread;
			if (!draft || !c || op.discarded) throw new Error("Discarded");
			if (!this.#deps.create) throw new Error("Can't start threads here");
			const { clientId: _, createdAt: __, sending, ...target } = c;
			const req: NewThreadRequest = {
				...target,
				clientId: op.clientId,
				body: draft.text,
				attemptedAt: sending?.attemptedAt ?? this.#stamp(),
				retry: op.retry || sending?.sentOnce === true,
			};
			if (c.agentThread && !op.release && this.#deps.hold) {
				op.release = this.#deps.hold(c.agentThread);
			}
			sent = { req, draft };
			const out = this.#deps.create(req);
			drafts.markNewSent(op.clientId);
			answer = await out;
		} catch (error) {
			lane.sending = false;
			this.#inFlight--;
			this.#failed(laneId, lane, op, error);
			return;
		}
		lane.sending = false;
		this.#inFlight--;
		const created = () => {
			try {
				this.#deps.created?.(answer);
			} catch {
				// Showing it failed; GitHub has it all the same.
			}
		};
		const drop = () => drafts.discard(laneId);
		// GitHub took it, its thread's id still on its way (CAR-603): shown
		// posted now, its conversation on it (where the pending thread was)
		// and held until GitHub's thread is found and takes its place.
		if (answer.pending) {
			if (sent) void this.#identify(op, answer.thread.id, sent);
			if (carried && op.release) answer = { ...answer, agentThread: carried };
		} else letGo(op, answer);
		if (this.#deps.landTogether) {
			this.#deps.landTogether(answer, created, drop);
		} else {
			created();
			drop();
		}
		if (op.again) this.#settle(laneId, lane, "create");
		if (!op.retry) {
			this.#pendingReview = null;
			this.#deps.posted?.();
		}
		lane.ops.shift();
		lane.attempt = 0;
		lane.waiting = null;
		lane.lastTransient = null;
		lane.since = Date.now();
		this.#prune(laneId);
		this.#changed();
		this.#pump();
	}

	/**
	 * Finds the thread a post GitHub took started (deps.find), asked again
	 * after each of RETRY_DELAYS_MS (the last one over and over) until the
	 * server answers: then GitHub's thread takes the stand-in's place, and
	 * its agent conversation is let go, linked.
	 */
	async #identify(
		op: Extract<Op, { kind: "create" }>,
		pendingId: string,
		sent: { req: NewThreadRequest; draft: Draft },
	): Promise<void> {
		const { find, create } = this.#deps;
		if (!find) return letGo(op);
		let found: NewThreadAnswer | null;
		try {
			found = await untilFound(() => find(op.clientId));
		} catch (error) {
			return this.#unfound(op, pendingId, sent, error);
		}
		if (!found) return this.#unfound(op, pendingId, sent, null);
		// Found without the link its conversation asked for (the server's
		// read of the id failed, or crb restarted meanwhile): sent again as
		// a retry, which finds the post (never posting) and links it.
		const asked = sent.req.agentThread;
		if (asked && create && !found.agentThread && !found.agentLinkProblem) {
			const known = found;
			found = await untilFound(() =>
				create({ ...sent.req, retry: true }),
			).catch((error: unknown) => ({
				...known,
				agentLinkProblem: {
					thread: asked,
					reason: asError(error).message,
				},
			}));
		}
		letGo(op, found);
		try {
			this.#deps.identified?.(pendingId, found);
		} catch {
			// Showing it failed; GitHub has it all the same.
		}
	}

	/**
	 * A just-posted thread couldn't be found (CAR-603): the stand-in
	 * leaves, why is listed (RefusedWrites), and its text is back in its
	 * draft under the same client id, so Retry goes as a retry: the server
	 * looks for it by its marker first (one GitHub lists by then is found,
	 * never posted twice; one deleted meanwhile is posted again). GitHub
	 * having said the thread is gone (`gone`, read by GitHub's id), the
	 * text goes under a new client id instead: the same one would only
	 * find that thread again.
	 */
	#unfound(
		op: Extract<Op, { kind: "create" }>,
		pendingId: string,
		sent: { req: NewThreadRequest; draft: Draft },
		error: unknown,
	): void {
		letGo(op);
		try {
			this.#deps.identified?.(pendingId, null);
		} catch {
			// Showing it failed; the notice below says why all the same.
		}
		const code = error instanceof ApiError ? error.write?.code : undefined;
		const gone = code === "gone";
		const {
			clientId: _,
			body,
			attemptedAt: __,
			retry: ___,
			...target
		} = sent.req;
		const clientId = gone ? (this.#deps.newId ?? newClientId)() : op.clientId;
		this.#deps.drafts.setNew(clientId, target, body, sent.draft.create?.texts);
		const laneId = newThreadKey(clientId);
		this.#refuse(laneId, this.#lane(laneId), {
			key: "create",
			action: "New comment",
			error: new Error(
				gone
					? "GitHub no longer has this comment"
					: error === null
						? "Posted, but crb couldn't find it on GitHub yet"
						: `Posted, but crb couldn't find it on GitHub yet: ${asError(error).message}`,
			),
		});
		this.#changed();
	}

	/** A verdict's post: the press as kept, resent as it was. */
	async #sendVerdict(
		laneId: string,
		lane: Lane,
		op: Extract<Op, { kind: "verdict" }>,
	) {
		const store = this.#deps.verdictDraft;
		let answer: VerdictAnswer;
		const { sending } = op;
		try {
			if (op.discarded) throw new Error("Discarded");
			if (!this.#deps.verdict) throw new Error("Can't send a verdict here");
			const req: VerdictRequest = {
				clientId: sending.clientId,
				event: sending.event,
				...(sending.body ? { body: sending.body } : {}),
				commit: sending.commit,
				attemptedAt: sending.attemptedAt,
				...(sending.next
					? { next: sending.next, removed: sending.removed ?? [] }
					: {}),
				// Out once already (this page or an earlier one): look first.
				retry:
					op.retry ||
					(store?.sending()?.clientId === sending.clientId &&
						store.sending()?.sentOnce === true),
			};
			const out = this.#deps.verdict(req);
			store?.markSent(sending.clientId);
			answer = await out;
		} catch (error) {
			lane.sending = false;
			this.#inFlight--;
			this.#failed(laneId, lane, op, error);
			return;
		}
		lane.sending = false;
		this.#inFlight--;
		if (store?.sending()?.clientId === sending.clientId) {
			store.setSending(null);
		}
		// A comment landed and the opinion it withdraws still stands: said
		// once, as a notice; never "not posted" (the comment is on GitHub).
		this.#stillStands = answer.stillStands ?? null;
		// The review landed and a hand-off write didn't: a notice, never
		// "not posted".
		this.#handoffFailed = answer.handoffFailed ?? null;
		try {
			this.#deps.verdictLanded?.(answer, sending.event);
		} catch {
			// Showing it failed; GitHub has it all the same.
		}
		// Whichever verdict landed (a Retry, a resend after a reload, a new
		// press), a refused one listed is settled: GitHub has the reviewer's
		// verdict, and its Retry would post a second review. Its own Retry
		// sent its message; another's leaves it in the box.
		if (op.again) this.#settle(laneId, lane, refusalKey(op));
		else this.#settleVerdict(lane, sending.body);
		// GitHub took a review: no pending review stands in the way.
		this.#pendingReview = null;
		this.#deps.posted?.();
		lane.ops.shift();
		lane.attempt = 0;
		lane.waiting = null;
		lane.lastTransient = null;
		lane.since = Date.now();
		this.#prune(laneId);
		this.#changed();
		this.#pump();
	}

	/** GitHub's answer into the page, and what it settles. */
	#landed(threadId: string, op: Op, answer: ThreadUpdate | ThreadGone) {
		try {
			if (isGone(answer)) this.#markGone(threadId);
			else this.#deps.applied(answer);
		} catch {
			// Showing the answer failed; GitHub has it all the same.
		}
		if (op.kind === "resolve" || isGone(answer)) {
			try {
				this.#deps.mergeMayChange?.();
			} catch {
				// The merge facts' own pace reads them again.
			}
		}
		if (op.kind === "edit") {
			// Saved: the draft has served (unless typed in again since).
			const draft = this.#deps.drafts.edit(op.commentId);
			if (draft?.edit?.saving && draft.text === op.text) {
				this.#deps.drafts.dropEdit(op.commentId);
			}
		} else if (op.kind === "delete") {
			this.#deps.drafts.dropEdit(op.commentId);
		}
	}

	#failed(threadId: string, lane: Lane, op: Op, error: unknown) {
		if (
			(op.kind === "reply" ||
				op.kind === "edit" ||
				op.kind === "create" ||
				op.kind === "verdict") &&
			op.discarded
		) {
			if (op.kind === "create") letGo(op);
			// Discarded while out: it didn't land, or a reload shows it did.
			// A verdict's refusal stays listed (discardResumed let it go).
			if (op.again && op.kind !== "verdict") {
				this.#settle(threadId, lane, refusalKey(op));
			}
			lane.ops.shift();
			lane.attempt = 0;
			lane.waiting = null;
			lane.lastTransient = null;
			lane.since = Date.now();
			this.#prune(threadId);
			this.#changed();
			this.#pump();
			return;
		}
		if (isTransient(error)) {
			// It may have landed: the resend asks GitHub first.
			if (
				op.kind === "reply" ||
				op.kind === "create" ||
				op.kind === "verdict"
			) {
				op.retry = true;
			}
			const wait =
				RETRY_DELAYS_MS[Math.min(lane.attempt, RETRY_DELAYS_MS.length - 1)];
			lane.attempt++;
			lane.waiting = waitReason(error);
			lane.lastTransient = asError(error);
			lane.timer = setTimeout(() => {
				lane.timer = undefined;
				this.#pump();
			}, wait);
			this.#changed();
			this.#pump();
			return;
		}
		// Refused: it won't go again (a Retry is a new press).
		if (op.kind === "create") letGo(op);
		const write = error instanceof ApiError ? error.write : undefined;
		if (op.kind === "delete" && write?.code === "gone") {
			// The thread is gone on GitHub (a comment already gone answers
			// 200): what the delete wanted, at the least.
			this.#landed(threadId, op, { threadId, gone: true });
			if (op.again) this.#settle(threadId, lane, refusalKey(op));
			lane.ops.shift();
			lane.attempt = 0;
			lane.waiting = null;
			lane.lastTransient = null;
			lane.since = Date.now();
			this.#prune(threadId);
			this.#changed();
			this.#pump();
			return;
		}
		lane.ops.shift();
		lane.attempt = 0;
		lane.waiting = null;
		lane.lastTransient = null;
		lane.since = Date.now();
		const failure: Omit<WriteFailure, "at"> = {
			key: refusalKey(op),
			action: actionOf(op),
			error: asError(error),
			...(write?.code ? { code: write.code } : {}),
			...(write?.url ? { url: write.url } : {}),
			...(op.kind === "edit" || op.kind === "delete"
				? { commentId: op.commentId }
				: {}),
			...(op.kind === "edit" && write?.current
				? { current: write.current }
				: {}),
			...(op.kind === "edit" && op.force ? { force: true } : {}),
			...(op.kind === "verdict"
				? {
						event: op.sending.event,
						...(op.sending.body ? { body: op.sending.body } : {}),
						...(op.sending.next ? { next: op.sending.next } : {}),
						...(op.sending.removed ? { removed: op.sending.removed } : {}),
					}
				: {}),
		};
		if (op.kind === "verdict") {
			// Not on GitHub: kept on the refusal, as sent (its Retry sends it).
			if (
				this.#deps.verdictDraft?.sending()?.clientId === op.sending.clientId
			) {
				this.#deps.verdictDraft.setSending(null);
			}
			if (write?.code === "pending-review" && write.url) {
				this.#pendingReview = { url: write.url };
			}
			this.#refuse(threadId, lane, failure);
		} else if (op.kind === "edit") {
			// Back in its editor, as typed: nothing typed is lost.
			this.#deps.drafts.markSaving(op.commentId, false);
			this.#refuse(threadId, lane, failure);
		} else if (op.kind === "delete") {
			// The comment shows again; Retry deletes it.
			this.#refuse(threadId, lane, failure);
		} else if (op.kind === "reply" || op.kind === "create") {
			// Back to its box, as typed: nothing typed is lost.
			if (op.kind === "reply") {
				this.#deps.drafts.returnToBox(threadId, op.id.attemptedAt);
			} else this.#deps.drafts.markNewSending(op.clientId, null);
			if (write?.code === "pending-review" && write.url) {
				this.#pendingReview = { url: write.url };
			}
			this.#refuse(threadId, lane, failure);
		} else if (lane.ops.some((o) => o.kind === "resolve")) {
			// A newer resolve behind it already says what's intended.
			this.#settle(threadId, lane, failure.key);
		} else {
			this.#refuse(threadId, lane, { ...failure, resolved: op.resolved });
		}
		this.#changed();
		this.#pump();
	}

	#changed() {
		this.#state = this.#build();
		for (const listener of this.#listeners) listener();
	}

	#build(): ThreadWritesState {
		if (this.#delayTimer !== undefined) clearTimeout(this.#delayTimer);
		this.#delayTimer = undefined;
		const now = Date.now();
		let nextDelay = Number.POSITIVE_INFINITY;
		const threads = new Map<string, ThreadWriteView>();
		let busy = false;
		let lost = false;
		const refused: RefusedWrite[] = [];
		const verdictOp = this.#lanes
			.get(VERDICT_LANE)
			// One discarded but still out shows too: the buttons wait for it.
			?.ops.find((op) => op.kind === "verdict");
		const verdict =
			verdictOp?.kind === "verdict"
				? {
						event: verdictOp.sending.event,
						attemptedAt: verdictOp.sending.attemptedAt,
					}
				: null;
		for (const [threadId, lane] of this.#lanes) {
			const head = lane.ops[0];
			let delayed = false;
			if (head) {
				const left = lane.since + DELAYED_MS - now;
				if (left <= 0) delayed = true;
				else nextDelay = Math.min(nextDelay, left);
			}
			const lastResolve = lane.ops.findLast((op) => op.kind === "resolve");
			const resolved =
				lastResolve?.kind === "resolve"
					? lastResolve.resolved
					: lane.refused.get("resolve")?.resolved;
			const laneRefused = [...lane.refused.values()].sort((a, b) =>
				a.at < b.at ? -1 : a.at > b.at ? 1 : 0,
			);
			for (const f of laneRefused) refused.push({ ...f, threadId });
			if (
				head ||
				resolved !== undefined ||
				lane.undo.size > 0 ||
				laneRefused.length > 0
			) {
				busy = true;
			}
			if (
				resolved !== undefined ||
				lane.undo.size > 0 ||
				lane.ops.some((op) => op.kind === "delete") ||
				laneRefused.length > 0
			) {
				lost = true;
			}
			threads.set(threadId, {
				threadId,
				...(resolved === undefined ? {} : { resolved }),
				replies: lane.ops.flatMap((op) =>
					op.kind === "reply"
						? [{ text: op.text, attemptedAt: op.id.attemptedAt }]
						: [],
				),
				edits: lane.ops.flatMap((op) =>
					op.kind === "edit"
						? [{ commentId: op.commentId, text: op.text }]
						: [],
				),
				deletes: [
					...[...lane.undo.keys()].map((commentId) => ({
						commentId,
						undo: true,
					})),
					...lane.ops.flatMap((op) =>
						op.kind === "delete"
							? [{ commentId: op.commentId, undo: false }]
							: [],
					),
				],
				action: head ? actionOf(head) : null,
				resumed:
					(head?.kind === "reply" ||
						head?.kind === "edit" ||
						head?.kind === "create" ||
						head?.kind === "verdict") &&
					head.resumed === true &&
					!head.discarded,
				delayed,
				waiting: head ? lane.waiting : null,
				stalled:
					head && lane.attempt >= STALL_ATTEMPTS ? lane.lastTransient : null,
				refused: laneRefused,
			});
		}
		if (nextDelay < Number.POSITIVE_INFINITY) {
			this.#delayTimer = setTimeout(() => {
				this.#delayTimer = undefined;
				this.#changed();
			}, nextDelay);
		}
		return {
			threads,
			pendingReview: this.#pendingReview,
			busy,
			lost,
			refused: refused.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)),
			verdict,
			verdictStillStands: this.#stillStands,
			verdictHandoffFailed: this.#handoffFailed,
			gone: this.#goneIds,
		};
	}
}

// ---- The page's writes, per query client ----

const pages = new WeakMap<QueryClient, ThreadWrites>();

/**
 * GitHub took a write that can change whether the PR may merge (CAR-526):
 * the merge facts are read again. A read still out was asked before the
 * write, so it is cancelled first, never joined (an invalidation joins one
 * while no facts are in yet); the facts on screen stay while it reads.
 */
function rereadMerge(client: QueryClient): void {
	void client
		.cancelQueries({ queryKey: mergeQuery.queryKey })
		.then(() => client.invalidateQueries({ queryKey: mergeQuery.queryKey }));
}

/**
 * GitHub's answer to a write, into what the page shows: the thread in
 * every read's thread lists (card, bubble, dot) and its comments
 * (commentsQuery), the read on screen included when they weren't read yet.
 */
export function applyThreadUpdate(
	client: QueryClient,
	update: ThreadUpdate,
): void {
	const { threadId } = update;
	// An edit or blanking of the opener: the card shows its new text.
	const first = update.comments.comments[0];
	const opener =
		update.comment && first && update.comment.id === first.id
			? openerText(first)
			: {};
	client.setQueriesData<ThreadsView>({ queryKey: ["threads"] }, (view) => {
		if (!view?.threads.some((t) => t.id === threadId)) return view;
		return {
			...view,
			threads: view.threads.map((t) =>
				t.id === threadId
					? {
							...t,
							...opener,
							resolved: update.resolved,
							commentCount: update.commentCount,
							lastActivityAt: update.lastActivityAt,
							lastAuthor: update.lastAuthor,
							attention: update.attention,
							yourTurn: update.yourTurn,
							viewerCan: update.viewerCan,
							hasReply:
								t.hasReply ||
								update.comments.comments.some(
									(c) => !c.pending && c.author !== t.author,
								),
						}
					: t,
			),
		};
	});
	const comments = { ...update.comments, threadId };
	client.setQueriesData<ThreadComments>(
		{
			queryKey: ["comments"],
			predicate: (q) => q.queryKey[2] === threadId,
		},
		(old) => (old ? comments : old),
	);
	const readId = client.getQueryData(overviewQuery.queryKey)?.readId;
	if (readId) {
		client.setQueryData(commentsQuery(readId, threadId).queryKey, comments);
	}
}

/**
 * A new thread GitHub took, into the page: listed first in every read's
 * thread lists (no one else has it twice), its comments in; then the
 * session and the review read again (it may have started a patch set).
 */
export function addThread(client: QueryClient, answer: NewThreadAnswer): void {
	const { thread } = answer;
	client.setQueriesData<ThreadsView>({ queryKey: ["threads"] }, (view) =>
		!view || view.threads.some((t) => t.id === thread.id)
			? view
			: { ...view, threads: [thread, ...view.threads] },
	);
	const comments = { ...answer.comments, threadId: thread.id };
	const readId = client.getQueryData(overviewQuery.queryKey)?.readId;
	if (readId) {
		client.setQueryData(commentsQuery(readId, thread.id).queryKey, comments);
	}
	// A new thread on a head that was no patch set yet started one (as a
	// first mark or a verdict does): the graph's new dot, its carries, and
	// the comparisons and since line that follow it.
	void client.invalidateQueries({ queryKey: sessionQuery.queryKey });
	void client.invalidateQueries({ queryKey: REVIEW_KEY });
	void client.invalidateQueries({ queryKey: ["rereview"] });
	void client.invalidateQueries({ queryKey: verdictQuery.queryKey });
	// One more open conversation: a PR whose base requires conversations
	// resolved can't merge now (CAR-526).
	rereadMerge(client);
	// Made on another commit than the snapshot's (an earlier patch set's,
	// CAR-233): placed anew (the server computes the placements again), so
	// every view shows it, never only the since view.
	const head = client.getQueryData(sessionQuery.queryKey)?.snapshotHead;
	if (head && thread.commit !== head) {
		void client.invalidateQueries({ queryKey: ["placements"] });
	}
	// An agent conversation moved onto it: its card leaves the code for the
	// thread's agent button.
	if (answer.agentThread) {
		// At once, as the server folds it (no frame where the card is back
		// on the code before the read lands), then read again.
		const moved = answer.agentThread;
		client.setQueryData<{ threads: AgentThread[] }>(
			AGENT_THREADS_KEY,
			(list) =>
				list
					? {
							...list,
							threads: list.threads.map((t) =>
								t.id === moved
									? { ...t, anchor: linkedAnchor(t.anchor, thread.id) }
									: t,
							),
						}
					: list,
		);
		void client.invalidateQueries({ queryKey: AGENT_THREADS_KEY });
		void client.invalidateQueries({ queryKey: AGENT_PLACEMENTS_KEY });
		// A follow-up typed in its card's reply box goes along: the box
		// that asks it on the thread (its agent panel's) has it.
		moveCardReply(moved, thread.id);
	}
	// It didn't: the conversation stays on its span, its card says why.
	const problem = answer.agentLinkProblem;
	if (problem) setLinkProblem(problem.thread, problem.reason);
}

/** How many times a just-posted thread is looked for (untilFound): about 3 minutes. */
const FIND_ATTEMPTS = RETRY_DELAYS_MS.length + 4;

/**
 * `ask()` until it answers (CAR-603), asked again after each of
 * RETRY_DELAYS_MS (the last one over and over) while it fails as a
 * retry may fix (unreachable, 5xx, GitHub not listing it yet), at most
 * FIND_ATTEMPTS times; any other failure, or the last, rejects.
 */
export async function untilFound<T>(ask: () => Promise<T>): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await ask();
		} catch (error) {
			if (!isTransient(error) || attempt >= FIND_ATTEMPTS - 1) throw error;
			const wait =
				RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
			await new Promise((resolve) => setTimeout(resolve, wait));
		}
	}
}

/**
 * A just-posted thread found (CAR-603): GitHub's thread takes the place
 * of its stand-in (pendingId) in every list, what's typed in its reply
 * box moves to it, and it goes in as any new thread does (addThread).
 * Null: GitHub has no such comment any more, the stand-in leaves.
 */
export function replacePending(
	client: QueryClient,
	pendingId: string,
	answer: NewThreadAnswer | null,
): void {
	const real = answer?.thread;
	client.setQueriesData<ThreadsView>({ queryKey: ["threads"] }, (view) => {
		const at = view?.threads.findIndex((t) => t.id === pendingId) ?? -1;
		if (!view || at < 0) return view;
		const threads = view.threads.filter((t) => t.id !== pendingId);
		if (real && !threads.some((t) => t.id === real.id)) {
			threads.splice(at, 0, real);
		}
		return { ...view, threads };
	});
	if (!answer) return;
	const drafts = draftsFor(client);
	const typed = drafts.text(pendingId);
	if (typed) {
		drafts.setText(pendingId, "");
		if (!drafts.text(answer.thread.id).trim()) {
			drafts.setText(answer.thread.id, typed);
		}
	}
	// What was asked of its agent meanwhile, too.
	const asked = agentDraftText(pendingId);
	if (asked) {
		setAgentDraft(pendingId, "");
		if (!agentDraftText(answer.thread.id).trim()) {
			setAgentDraft(answer.thread.id, asked);
		}
	}
	addThread(client, answer);
}

/** A thread's opener text fields, from its first comment. */
const openerText = (c: ThreadComment) => ({
	html: c.html,
	body: c.body,
	excerpt: c.text.replace(/\s+/g, " ").trim().slice(0, 200),
});

/** The comment as GitHub has it now ("Show theirs"), into the page. */
export function applyComment(
	client: QueryClient,
	threadId: string,
	comment: ThreadComment,
): void {
	let first = false;
	client.setQueriesData<ThreadComments>(
		{
			queryKey: ["comments"],
			predicate: (q) => q.queryKey[2] === threadId,
		},
		(old) => {
			if (!old) return old;
			const i = old.comments.findIndex((c) => c.id === comment.id);
			if (i < 0) return old;
			if (i === 0) first = true;
			const comments = [...old.comments];
			comments[i] = comment;
			return { ...old, comments };
		},
	);
	if (!first) return;
	client.setQueriesData<ThreadsView>({ queryKey: ["threads"] }, (view) =>
		view?.threads.some((t) => t.id === threadId)
			? {
					...view,
					threads: view.threads.map((t) =>
						t.id === threadId ? { ...t, ...openerText(comment) } : t,
					),
				}
			: view,
	);
}

/**
 * A thread gone on GitHub (its last comment deleted): out of every list,
 * its comments gone. Its agent conversation is then back on its lines (the
 * server's join): read again, with the placements.
 */
export function dropThread(client: QueryClient, threadId: string): void {
	client.setQueriesData<ThreadsView>({ queryKey: ["threads"] }, (view) =>
		view?.threads.some((t) => t.id === threadId)
			? { ...view, threads: view.threads.filter((t) => t.id !== threadId) }
			: view,
	);
	client.setQueriesData<ThreadComments>(
		{
			queryKey: ["comments"],
			predicate: (q) => q.queryKey[2] === threadId,
		},
		(old) => (old ? { threadId, comments: [], unavailable: "deleted" } : old),
	);
	void client.invalidateQueries({ queryKey: AGENT_THREADS_KEY });
	void client.invalidateQueries({ queryKey: AGENT_PLACEMENTS_KEY });
}

/**
 * A verdict GitHub took, into the page at once (the tab's and the
 * Overview's "you" review), then everything it changes read again:
 * the overview ("Who's on it"), the verdict facts and the timeline.
 */
export function applyVerdict(client: QueryClient, answer: VerdictAnswer): void {
	const { review } = answer;
	const viewer = client.getQueryData(sessionQuery.queryKey)?.viewer ?? "";
	client.setQueryData(verdictQuery.queryKey, (facts) => {
		if (!facts) return facts;
		// A comment whose withdrawal failed: the opinion still stands, so
		// nothing reads "commented" over it; the re-read shows GitHub's.
		if (answer.stillStands) return facts;
		return {
			...facts,
			// A verdict on the head a verdict goes on: nothing since it
			// (the re-read says what the server works out).
			since:
				facts.since && review.commitId === facts.since.to.head
					? null
					: facts.since,
			// A Comment always has a message: every verdict sent here is one.
			yourVerdict: {
				author: viewer,
				state: review.state,
				submittedAt: review.submittedAt,
				commitId: review.commitId,
				...(review.url ? { url: review.url } : {}),
				you: true,
				bot: false,
			},
			reviews: [
				{
					author: viewer,
					state: review.state,
					submittedAt: review.submittedAt,
					commitId: review.commitId,
					...(review.url ? { url: review.url } : {}),
					you: true,
					bot: false,
				},
				...facts.reviews.filter((r) => !r.you),
			],
		};
	});
	client.setQueryData(overviewQuery.queryKey, (o) => {
		if (!o) return o;
		const mine = o.reviews.find((r) => r.you);
		// A comment keeps the opinion before it, unless it withdrew it (or
		// it was dismissed: a comment after that reads as the comment).
		const opinion =
			review.state !== "COMMENTED"
				? review.state
				: answer.dismissed || mine?.opinion === "DISMISSED"
					? undefined
					: mine?.opinion;
		return {
			...o,
			reviews: [
				{
					author: mine?.author ?? viewer,
					state: review.state,
					...(opinion ? { opinion } : {}),
					submittedAt: review.submittedAt,
					you: true,
					bot: false,
				},
				...o.reviews.filter((r) => !r.you),
			],
		};
	});
	void client.invalidateQueries({ queryKey: overviewQuery.queryKey });
	void client.invalidateQueries({ queryKey: verdictQuery.queryKey });
	void client.invalidateQueries({ queryKey: ["timeline"] });
	// A review can unblock the merge, or block it (CAR-526).
	rereadMerge(client);
	// A verdict on a head that was no patch set yet started one (the
	// graph's new dot, its carried marks).
	void client.invalidateQueries({ queryKey: sessionQuery.queryKey });
	void client.invalidateQueries({ queryKey: REVIEW_KEY });
}

/** The page's one ThreadWrites (and its drafts), per query client. */
export function threadWritesFor(client: QueryClient): ThreadWrites {
	let writes = pages.get(client);
	if (!writes) {
		writes = new ThreadWrites({
			reply: postReply,
			resolve: postResolved,
			edit: patchComment,
			remove: deleteComment,
			create: postThread,
			// Where a conversation a post carries shows, held until it lands
			// (postingHold.ts). Landed linked, addThread reads the threads
			// again; else (refused, discarded, not linked) they are read here.
			hold: (conversation) => {
				const release = holdWhilePosting(conversation);
				return (answer) => {
					release();
					if (answer?.agentThread) return;
					void client.invalidateQueries({
						queryKey: AGENT_THREADS_KEY,
						exact: true,
					});
				};
			},
			created: (answer) => addThread(client, answer),
			find: async (clientId) => (await findThread(clientId)).answer,
			identified: (pendingId, answer) => {
				// Where its pending thread is right before the swap (one that
				// carried a conversation GitHub's thread now holds).
				if (answer?.agentThread) prepareLanding(answer.agentThread);
				notifyManager.batch(() => replacePending(client, pendingId, answer));
			},
			// The draft goes in the same notify as the lists that show the
			// thread: one render swaps the one for the other.
			landTogether: (answer, created, drop) => {
				// Where its pending thread is right before the swap (one that
				// carried a conversation GitHub's thread now holds).
				if (answer.agentThread) prepareLanding(answer.agentThread);
				notifyManager.batch(() => {
					created();
					notifyManager.schedule(drop);
				});
			},
			applied: (update) => applyThreadUpdate(client, update),
			// The merge block shows (or goes) without a reload once a resolve
			// leaves no conversation open, or opens one (CAR-526). The facts
			// on screen stay while they're read again.
			mergeMayChange: () => rereadMerge(client),
			gone: (threadId) => dropThread(client, threadId),
			theirs: (threadId, comment) => applyComment(client, threadId, comment),
			drafts: draftsFor(client),
			refusals: refusalsFor(client),
			verdict: postVerdict,
			verdictDraft: verdictDraftFor(client),
			verdictCommit: () =>
				verdictCommitOf(
					client.getQueryData(verdictQuery.queryKey),
					client.getQueryData(sessionQuery.queryKey),
				),
			verdictLanded: (answer) => applyVerdict(client, answer),
			confirmedResolved: (threadId) => {
				const lists = client.getQueriesData<ThreadsView>({
					queryKey: ["threads"],
				});
				for (let i = lists.length - 1; i >= 0; i--) {
					const t = lists[i]?.[1]?.threads.find((x) => x.id === threadId);
					if (t) return t.resolved;
				}
				return undefined;
			},
			posted: () => {
				client.setQueryData(overviewQuery.queryKey, (o) =>
					o?.pendingReview ? { ...o, pendingReview: null } : o,
				);
			},
			knownComments: (threadId) => {
				const readId = client.getQueryData(overviewQuery.queryKey)?.readId;
				if (!readId) return [];
				const ids = (c: ThreadComments | undefined) =>
					(c?.comments ?? []).map((x) => x.id).filter(Boolean);
				const cached = client.getQueryData<ThreadComments>(
					commentsQuery(readId, threadId).queryKey,
				);
				if (cached) return ids(cached);
				return client
					.fetchQuery(commentsQuery(readId, threadId))
					.then(ids, () => []);
			},
		});
		pages.set(client, writes);
	}
	return writes;
}

/** Pending, stalled and refused writes per thread, for notices and the threads. */
export function useThreadWrites(): ThreadWritesState {
	const writes = threadWritesFor(useQueryClient());
	return useSyncExternalStore(
		writes.subscribe,
		writes.getState,
		writes.getState,
	);
}

/** The page's writes, to act with. */
export function useThreadWriter(): ThreadWrites {
	return threadWritesFor(useQueryClient());
}

/** Whether this session writes to GitHub at all (not as of a cutoff or as another viewer). */
export function useWritesOn(): boolean {
	const overview = useQuery({ ...overviewQuery, enabled: false });
	return overview.data?.writes === "on";
}

/**
 * Keeps drafts under the session's PR from the moment it's known, and once
 * the overview says writing is on, resends the replies a reload left
 * unconfirmed (once per page).
 */
export function useThreadWritesSetup(): void {
	const client = useQueryClient();
	const writes = threadWritesFor(client);
	const session = useQuery({ ...sessionQuery, enabled: false });
	const pr = session.data?.pr;
	// The verdict is the review's own (verdictDraft.ts); the rest the PR's.
	const review = useReviewId();
	const key = pr ? draftsKey(pr) : null;
	const refusedKey = pr ? refusalsKey(pr) : null;
	const ownRefusedKey = pr ? refusalsKey(pr, review) : null;
	const verdictDraft = pr ? verdictKey(pr, review) : null;
	const on = useWritesOn();
	const resumed = useRef(false);
	useEffect(() => {
		if (!key || !refusedKey || !ownRefusedKey || !verdictDraft) return;
		writes.drafts.bind(key);
		refusalsFor(client).bind(refusedKey, ownRefusedKey);
		verdictDraftFor(client).bind(verdictDraft);
		if (pr) dropPrWideVerdict(pr);
		if (on && !resumed.current) {
			resumed.current = true;
			writes.restore();
			writes.resume();
		}
	}, [writes, client, pr, key, refusedKey, ownRefusedKey, verdictDraft, on]);
}

/** Threads as the reviewer intends them: a resolve not yet confirmed shows at once. */
export function overlayThreads<T extends ReviewThread>(
	threads: readonly T[],
	state: ThreadWritesState,
): T[] {
	if (state.threads.size === 0) return threads as T[];
	let changed = false;
	const next = threads.map((t) => {
		const resolved = state.threads.get(t.id)?.resolved;
		if (resolved === undefined || resolved === t.resolved) return t;
		changed = true;
		// Resolved waits on no one (the server's rule): the dot goes at once.
		return resolved
			? { ...t, resolved, attention: [], yourTurn: false }
			: { ...t, resolved };
	});
	return changed ? next : (threads as T[]);
}
