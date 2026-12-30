/**
 * Questions and replies to the agent on their way to the server. One press
 * is one write. A transient failure (no answer, 5xx, 408, 429) is sent again
 * by itself after RETRY_DELAYS_MS, with the same clientId, so the server
 * (which dedupes by it) keeps one thread or message however many attempts
 * land. Any other refusal stays on the item, shown inline, and is sent again
 * only by retryAgentWrite. Kept apart from threadWrites.ts: those are
 * GitHub's writes and their unions stay closed.
 */
import {
	notifyManager,
	type QueryClient,
	useQuery,
} from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";
import type { AgentThread, AgentView, ChaptersAsk } from "../../shared/agent";
import { ApiError } from "../api";
import type { CodeSpan } from "../files/selectionActions";
import { isTransient, RETRY_DELAYS_MS } from "../files/stateSync";
import {
	agentStatusQuery,
	agentThreadsQuery,
	postAgentMessage,
	postAgentThread,
	withThread,
} from "./api";
import {
	anchorOf,
	closeAgentComposer,
	useAgentComposers,
} from "./askAgentAction";
import { agentDraftText, setAgentDraft, useAgentDrafts } from "./threadAgent";

export interface AgentWrite {
	/** A new thread's span, or the thread a reply goes to. */
	span?: CodeSpan;
	thread?: string;
	/** A new conversation on this GitHub review thread (its id). */
	githubThread?: string;
	/** Opens the review conversation (the whole review's). */
	review?: true;
	/** The comparison on screen when it was sent. */
	view?: Omit<AgentView, "left" | "right">;
	/** A chapters ask (CAR-539): crb starts this snapshot's patch set first. */
	chaptersAsk?: ChaptersAsk;
	text: string;
	/** Refused: why, until a retry or a drop. */
	error?: ApiError | Error;
	/** Failed transiently: sent again by itself. */
	retrying: boolean;
}

export interface AgentWriteState {
	pending: ReadonlyMap<string, AgentWrite>;
}

let state: AgentWriteState = { pending: new Map() };
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const attempts = new Map<string, number>();
const listeners = new Set<() => void>();
/** Who waits for a write to land (askReview's promise), by clientId. */
const waiters = new Map<
	string,
	{ resolve: (t: AgentThread) => void; reject: (e: Error) => void }[]
>();
/** Threads opened by a question from this page, until their row opens them. */
const justAsked = new Set<string>();

/** Whether `thread` was just asked from this page (once: it is forgotten). */
export function takeJustAsked(thread: string): boolean {
	return justAsked.delete(thread);
}

function set(clientId: string, item: AgentWrite | null): void {
	const next = new Map(state.pending);
	if (item) next.set(clientId, item);
	else next.delete(clientId);
	state = { pending: next };
	for (const l of listeners) l();
}

const subscribe = (l: () => void) => {
	listeners.add(l);
	return () => {
		listeners.delete(l);
	};
};
const getState = () => state;

export function useAgentWrites(): AgentWriteState {
	return useSyncExternalStore(subscribe, getState, getState);
}

export const getAgentWrites = getState;

/** Whether the question of composer `clientId` is on its way (or retrying). */
export function agentAsking(clientId: string): boolean {
	const write = state.pending.get(clientId);
	return write !== undefined && !write.error;
}

/**
 * Whether an Ask agent composer or box (a code span's, a thread's, the
 * review conversation's) holds a question not yet asked, or a
 * conversation's reply box a follow-up not yet sent: nothing keeps them
 * past the page (they aren't drafts), so leaving would lose them
 * (useUnsaved). One on its way, or one cleared, doesn't count; one the
 * server refused does (its text is still only in the box).
 */
export function useUnaskedQuestion(): boolean {
	const composers = useAgentComposers();
	const { pending } = useAgentWrites();
	// A card's kept follow-up, while its box can show it again: its
	// conversation still a span one, not resolved (Resolve drops it).
	const kept = useSyncExternalStore(
		subscribeReplies,
		() => cardReplies,
		() => cardReplies,
	);
	const conversations = useQuery({ ...agentThreadsQuery, enabled: false }).data
		?.threads;
	const cardTyped = [...kept].some(
		([id, text]) =>
			text.trim() !== "" &&
			conversations?.some(
				(c) => c.id === id && c.anchor.subject !== "thread" && !c.resolved,
			) === true,
	);
	// A thread's Ask agent box, the review conversation's "Ask agent…"
	// box, or a follow-up that went along onto a posted thread's agent box
	// (moveCardReply): kept only in memory, until sent or cleared there.
	const agentDrafts = useAgentDrafts();
	const draftTyped = [...agentDrafts.values()].some((t) => t.trim() !== "");
	return (
		cardTyped ||
		draftTyped ||
		composers.some((c) => {
			const write = pending.get(c.clientId);
			return c.text.trim() !== "" && (write === undefined || !!write.error);
		})
	);
}

// --- Follow-ups typed in a conversation's reply box --------------------------
// Kept in the box only (no draft): the boxes holding text, so leaving asks.

const replyListeners = new Set<() => void>();
const subscribeReplies = (l: () => void) => {
	replyListeners.add(l);
	return () => {
		replyListeners.delete(l);
	};
};

/** Forgets every typed reply (tests). */
export function resetRepliesTyped(): void {
	cardReplies = new Map();
	for (const l of replyListeners) l();
}

// The text in a span conversation's reply box, by conversation id: it
// outlives the card (Comment turns the card into the thread it will be;
// Cancel brings it back with the text), and counts as typed meanwhile.
let cardReplies: ReadonlyMap<string, string> = new Map();

/** What is typed in conversation `id`'s card's reply box ("" for nothing). */
export const cardReplyText = (id: string): string => cardReplies.get(id) ?? "";

export function setCardReply(id: string, text: string): void {
	if ((cardReplies.get(id) ?? "") === text) return;
	const next = new Map(cardReplies);
	if (text) next.set(id, text);
	else next.delete(id);
	cardReplies = next;
	for (const l of replyListeners) l();
}

/** The card's follow-up of a conversation now on GitHub thread `githubId` goes to its agent box. */
export function moveCardReply(conversation: string, githubId: string): void {
	const text = cardReplyText(conversation);
	if (!text) return;
	if (!agentDraftText(githubId)) setAgentDraft(githubId, text);
	setCardReply(conversation, "");
}

/** A card's reply box text, kept by its conversation's id. */
export function useCardReply(id: string): [string, (text: string) => void] {
	const text = useSyncExternalStore(
		subscribeReplies,
		() => cardReplyText(id),
		() => cardReplyText(id),
	);
	const set = useCallback((t: string) => setCardReply(id, t), [id]);
	return [text, set];
}

function send(client: QueryClient, clientId: string): void {
	const item = state.pending.get(clientId);
	if (!item) return;
	let write: Promise<AgentThread>;
	const view = {
		...(item.view ? { view: item.view } : {}),
		...(item.chaptersAsk ? { chaptersAsk: item.chaptersAsk } : {}),
	};
	if (item.thread !== undefined) {
		write = postAgentMessage(item.thread, {
			clientId,
			text: item.text,
			...view,
		});
	} else if (item.githubThread !== undefined || item.review) {
		const which =
			item.githubThread !== undefined
				? { thread: item.githubThread }
				: { review: true as const };
		write = postAgentThread({
			clientId,
			text: item.text,
			...which,
			...view,
		}).catch((error: unknown) => {
			// Opened meanwhile (the other device or tab): the question joins
			// it, under the same clientId (one message however many tries).
			const tid = conversationOf(error);
			if (tid === null || state.pending.get(clientId) !== item) throw error;
			return postAgentMessage(tid, { clientId, text: item.text, ...view });
		});
	} else {
		const span = item.span && anchorOf(item.span);
		if (!span) {
			set(clientId, {
				...item,
				retrying: false,
				error: new Error("Pick a line or the file to ask about"),
			});
			return;
		}
		write = postAgentThread({ clientId, text: item.text, span, ...view });
	}
	write.then(
		(thread) => {
			// Dropped meanwhile: the answer still lands in the list.
			attempts.delete(clientId);
			// The pending row goes in the same notify as the list that shows
			// the stored message: one render swaps the one for the other.
			// Apart, the card (its thread a prop from the list's reader, which
			// hears the list a task later) rendered without either: its box
			// shrank by the row for a moment, and the clamp's scroll event,
			// read once the message was back, looked like the reader leaving
			// the end. The pin let go and the answer landed out of sight
			// (CAR-301).
			notifyManager.batch(() => {
				client.setQueryData(agentThreadsQuery.queryKey, (list) =>
					withThread(list, thread),
				);
				notifyManager.schedule(() => {
					if (state.pending.get(clientId) === item) set(clientId, null);
				});
			});
			void client.invalidateQueries({ queryKey: agentStatusQuery.queryKey });
			settle(clientId, (w) => w.resolve(thread));
			if (item.span) {
				justAsked.add(thread.id);
				closeAgentComposer(clientId);
			}
		},
		(error: unknown) => {
			if (state.pending.get(clientId) !== item) return;
			if (isTransient(error) && !githubUnread(client, item, error)) {
				const n = attempts.get(clientId) ?? 0;
				attempts.set(clientId, n + 1);
				const wait = RETRY_DELAYS_MS[Math.min(n, RETRY_DELAYS_MS.length - 1)];
				const again = { ...item, retrying: true };
				set(clientId, again);
				timers.set(
					clientId,
					setTimeout(() => {
						timers.delete(clientId);
						send(client, clientId);
					}, wait),
				);
				return;
			}
			const refused =
				error instanceof Error ? error : new Error(String(error ?? "Failed"));
			set(clientId, { ...item, retrying: false, error: refused });
			settle(clientId, (w) => w.reject(refused));
		},
	);
}

function settle(
	clientId: string,
	how: (w: {
		resolve: (t: AgentThread) => void;
		reject: (e: Error) => void;
	}) => void,
): void {
	const list = waiters.get(clientId);
	waiters.delete(clientId);
	for (const w of list ?? []) how(w);
}

/** The conversation a 409 on opening one names (it exists already). */
function conversationOf(error: unknown): string | null {
	if (!(error instanceof ApiError) || error.status !== 409) return null;
	const tid = (error.body as { thread?: unknown } | undefined)?.thread;
	return typeof tid === "string" && tid !== "" ? tid : null;
}

/**
 * A 502 on a write to a GitHub thread's conversation: the server couldn't
 * read GitHub, so it can't tell whether the thread is open. Shown with
 * Retry, never sent again silently. Any other 502 (a proxy's, while crb
 * restarts) is transient and resent as before.
 */
function githubUnread(
	client: QueryClient,
	item: AgentWrite,
	error: unknown,
): boolean {
	if (!(error instanceof ApiError) || error.status !== 502) return false;
	if (item.githubThread !== undefined) return true;
	if (item.thread === undefined) return false;
	const conversation = client
		.getQueryData(agentThreadsQuery.queryKey)
		?.threads.find((t) => t.id === item.thread);
	return conversation?.anchor.subject === "thread";
}

function start(client: QueryClient, clientId: string, item: AgentWrite): void {
	// One press, one write: a press while one is out sends nothing more.
	const out = state.pending.get(clientId);
	if (out && !out.error) return;
	set(clientId, item);
	send(client, clientId);
}

/** Opens a thread on the span with the reviewer's question. */
export function askAgent(
	client: QueryClient,
	span: CodeSpan,
	text: string,
	clientId: string,
	view?: Omit<AgentView, "left" | "right">,
): void {
	start(client, clientId, { span, text, view, retrying: false });
}

/** Opens the conversation of GitHub thread `githubThread` with a question. */
export function askAgentOnThread(
	client: QueryClient,
	githubThread: string,
	text: string,
	clientId: string,
	view?: Omit<AgentView, "left" | "right">,
): void {
	start(client, clientId, { githubThread, text, view, retrying: false });
}

/**
 * Opens the review conversation with the reviewer's first message, as one
 * write (resent like the others). When it exists already (another tab or
 * device opened it: 409 names it), the text goes to it as a message under
 * the same clientId: one conversation, both messages. Resolves with the
 * conversation once the write lands; rejects on a refusal, which also
 * stays on the item (retryAgentWrite sends it again), or on a drop.
 */
export function askReview(
	client: QueryClient,
	text: string,
	clientId: string,
	view?: Omit<AgentView, "left" | "right">,
	chaptersAsk?: ChaptersAsk,
): Promise<AgentThread> {
	const landed = new Promise<AgentThread>((resolve, reject) => {
		waiters.set(clientId, [
			...(waiters.get(clientId) ?? []),
			{ resolve, reject },
		]);
	});
	// The item shows a refusal; a caller that doesn't await isn't an
	// unhandled rejection.
	landed.catch(() => {});
	start(client, clientId, {
		review: true,
		text,
		view,
		...(chaptersAsk ? { chaptersAsk } : {}),
		retrying: false,
	});
	return landed;
}

/** Adds the reviewer's reply to an agent thread. */
export function replyAgent(
	client: QueryClient,
	thread: string,
	text: string,
	clientId: string,
	view?: Omit<AgentView, "left" | "right">,
	chaptersAsk?: ChaptersAsk,
): void {
	start(client, clientId, {
		thread,
		text,
		view,
		...(chaptersAsk ? { chaptersAsk } : {}),
		retrying: false,
	});
}

/** Sends a refused (or waiting) write again, now. */
export function retryAgentWrite(client: QueryClient, clientId: string): void {
	const item = state.pending.get(clientId);
	if (!item) return;
	const timer = timers.get(clientId);
	if (timer) clearTimeout(timer);
	timers.delete(clientId);
	const again = { ...item, retrying: false, error: undefined };
	set(clientId, again);
	send(client, clientId);
}

/** Forgets a write: its retries stop; what is typed goes back to the caller. */
export function dropAgentWrite(clientId: string): void {
	const timer = timers.get(clientId);
	if (timer) clearTimeout(timer);
	timers.delete(clientId);
	attempts.delete(clientId);
	settle(clientId, (w) => w.reject(new Error("Dropped")));
	if (state.pending.has(clientId)) set(clientId, null);
}

/** Forgets every write (tests). */
export function resetAgentWrites(): void {
	for (const t of timers.values()) clearTimeout(t);
	timers.clear();
	attempts.clear();
	justAsked.clear();
	waiters.clear();
	state = { pending: new Map() };
	for (const l of listeners) l();
}
