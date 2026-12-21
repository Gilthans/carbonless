/**
 * An agent message's ```comment blocks (CAR-83): where each posts, its
 * box's draft, and the post itself. The agent only suggests: a block
 * posts on the reviewer's press alone, exactly the box's text, as the
 * reviewer, where its conversation sits (a new thread on its lines or
 * file at the snapshot's head, or a reply to its GitHub thread).
 *
 * Never twice: each block posts under one client id
 * (agentCommentClientId), the same on every device and after a reload.
 * A resend (a press kept as on its way from an earlier try: a failure, a
 * reload, a restart) goes as a retry, so the server looks for it on
 * GitHub before posting (newThreads.ts by its marker); a first press
 * doesn't list the PR's comments (CAR-550): the server answers a client id
 * it already posted, or left in doubt, as it is. A reply always goes as a
 * retry (threadWrites.ts looks in its thread alone, by its text). Once GitHub
 * has it, `agent-comment-posted` is recorded (POST agent/threads/:tid/posted)
 * and the box shows Posted from then on; until that lands it shows Posted
 * for this page's life (`postedHere`). Nothing posts on its own but a
 * press cut short by a reload, which the box resends once (it may have
 * landed: the server looks first). A refusal is never resent.
 */
import type { QueryClient } from "@tanstack/react-query";
import {
	type AgentMessage,
	type AgentPostedComment,
	type AgentPostedRequest,
	type AgentSpanAnchor,
	type AgentThread,
	agentCommentClientId,
} from "../../shared/agent";
import type { ThreadPlacement } from "../../shared/rereview/placement";
import type { NewThreadAnswer, ThreadComments } from "../../shared/types";
import {
	ApiError,
	commentsQuery,
	findThread,
	overviewQuery,
	postReply,
	postThread,
	sessionQuery,
} from "../api";
import { describeSpan } from "../files/selectionActions";
import { isTransient } from "../files/stateSync";
import type { NewTarget } from "../threads/drafts";
import { newThreadError } from "../threads/NewThread";
import {
	addThread,
	applyThreadUpdate,
	replacePending,
	untilFound,
} from "../threads/threadWrites";
import { agentThreadsQuery, postAgentPosted, withThread } from "./api";

export const LINES_GONE = "These lines are gone in the latest push";
export const THREAD_GONE = "This GitHub thread was deleted";
export const UNTRACED = "Couldn't trace these lines to the latest push";
export const CHANGED = "The code here changed since the agent wrote this";
export const WRITES_OFF = "Not writing to GitHub here";
export const GITHUB_UNKNOWN = "Couldn't read GitHub's threads";
export const SIBLING_SENDING = "Waiting for the other comment";

/**
 * Another block of the same conversation, as this browser has it
 * (siblingOf): one GitHub took as a new thread, its record not in yet
 * (the conversation is that thread's: reply to it), or one on its way or
 * in doubt (wait: it may start the thread).
 */
export type Sibling = { kind: "reply"; thread: string } | { kind: "pending" };

/** A conversation a block can post from: on lines, a file or a GitHub thread. */
export type PostingThread = Omit<AgentThread, "anchor"> & {
	anchor: AgentSpanAnchor;
};

const POSTS_FROM: ReadonlySet<string> = new Set(["line", "file", "thread"]);

/**
 * Whether the conversation has a place to post (an allowlist: the whole
 * review's, or any kind added later, shows its blocks read-only).
 */
export const postsFrom = (thread: AgentThread): thread is PostingThread =>
	POSTS_FROM.has(thread.anchor.subject);

/** Where a block posts, or why it can't (yet). */
export type CommentPlace =
	/** A reply to the conversation's GitHub thread. */
	| { kind: "reply"; thread: string }
	/** A new thread; `changed`: on the lines that replaced the asked ones. */
	| { kind: "new"; target: NewTarget; changed: boolean }
	/**
	 * The placement is on its way, or another block of the conversation is
	 * (`why`): a spinner, never "gone" (principle 8).
	 */
	| { kind: "pending"; why?: string }
	| { kind: "off"; why: string };

const lineTarget = (
	path: string,
	commit: string,
	a: {
		side: NewTarget["side"];
		line: number;
		startSide: NewTarget["side"];
		startLine: number;
	},
	cols: { startCol?: number | null; endCol?: number | null } | null,
): NewTarget => ({
	path,
	commit,
	subject: "line",
	startSide: a.startSide,
	startLine: a.startLine,
	side: a.side,
	line: a.line,
	...(cols && cols.startCol != null && cols.endCol != null
		? { startCol: cols.startCol, endCol: cols.endCol }
		: {}),
});

/**
 * Where a block of `thread` posts on `head` (the snapshot's), from the
 * conversation's placement there (GET agent/placements?head=): an anchor
 * already on the head as it is; placed keeps lines and columns, changed
 * the lines only, a file comment its file; unplaced or outside are gone.
 * A GitHub-thread conversation replies to its thread, unless it's gone;
 * so does one whose comment started its thread (CAR-236: the server
 * serves it on that thread). Shown on its lines only because GitHub
 * couldn't be read (`githubUnknown`), it is off: it may have a thread,
 * and a second one is never started.
 */
export function commentPlace(args: {
	thread: PostingThread;
	head: string | undefined;
	placement: ThreadPlacement | undefined;
	/** The placements: in (`placement` undefined: not traced), on their way, or failed. */
	placing: "in" | "pending" | "failed";
	/** Another block of the conversation this browser posted or is posting (siblingOf). */
	sibling?: Sibling;
	/**
	 * The since view: the conversation is on lines only its compared patch
	 * set had (earlierSpan, CAR-264): the target there, or why none.
	 */
	earlier?: NewTarget | string;
}): CommentPlace {
	const { sibling } = args;
	const base = ownPlace(args);
	// Its record not in yet (CAR-236): the thread another block started (a
	// reply needs no lines, so it wins over an off); while another is on
	// its way, a block that would start a thread waits. An off keeps its
	// reason: a sibling left in doubt where it can't be pressed never
	// spins this one forever.
	if (sibling?.kind === "reply" && base.kind !== "reply") {
		if (base.kind !== "off" || !args.thread.githubUnknown) return sibling;
	}
	if (
		sibling?.kind === "pending" &&
		(base.kind === "new" || base.kind === "pending")
	) {
		return { kind: "pending", why: SIBLING_SENDING };
	}
	return base;
}

export const REPLY = "Reply";
export const ADD_COMMENT = "Add review comment";

/**
 * Whether a block's box reads as a reply to a GitHub thread (CAR-237):
 * its button, its header's icon and its target. A reply, or a joined
 * conversation shown on its lines because GitHub couldn't be read (off,
 * but still its thread's: it never starts a second one). A block waiting
 * for a sibling's post isn't one until that thread exists: a refused
 * sibling leaves it a new comment, never flipping back and forth.
 */
export function postsAsReply(
	place: CommentPlace,
	thread: Pick<AgentThread, "joined">,
): boolean {
	if (place.kind === "reply") return true;
	return (
		place.kind === "off" && place.why === GITHUB_UNKNOWN && !!thread.joined
	);
}

/** The box's button (CAR-237): Reply where it posts as a reply (postsAsReply), else Add review comment. */
export function postLabel(
	place: CommentPlace,
	thread: Pick<AgentThread, "joined">,
): typeof REPLY | typeof ADD_COMMENT {
	return postsAsReply(place, thread) ? REPLY : ADD_COMMENT;
}

/** Where a block posts, from its own conversation alone (commentPlace without siblings). */
function ownPlace(args: {
	thread: PostingThread;
	head: string | undefined;
	placement: ThreadPlacement | undefined;
	placing: "in" | "pending" | "failed";
	earlier?: NewTarget | string;
}): CommentPlace {
	const { thread, head, placement, placing } = args;
	const a = thread.anchor;
	if (a.subject === "thread") {
		return thread.orphaned
			? { kind: "off", why: THREAD_GONE }
			: { kind: "reply", thread: a.thread };
	}
	// Joined (CAR-236), shown where it was asked: its thread isn't in this
	// view (an earlier patch set), or GitHub's threads couldn't be read.
	if (thread.githubUnknown) return { kind: "off", why: GITHUB_UNKNOWN };
	// Back on its lines because its thread is gone: a new thread, as
	// before the post (the fold adds it; the join moves it there).
	if (thread.joined && !thread.orphaned) {
		return { kind: "reply", thread: thread.joined.thread };
	}
	// On lines only the since view's compared patch set had: a new thread
	// there, on that commit, as a direct comment on them (CAR-264).
	if (typeof args.earlier === "string") {
		return { kind: "off", why: args.earlier };
	}
	if (args.earlier) {
		return { kind: "new", changed: false, target: args.earlier };
	}
	if (!head) return { kind: "pending" };
	if (a.commit === head) {
		return {
			kind: "new",
			changed: false,
			target:
				a.subject === "file"
					? {
							path: a.path,
							commit: head,
							subject: "file",
							// Asked on a box on an image: the comment is on it too (CAR-165).
							...(a.region ? { region: a.region } : {}),
						}
					: lineTarget(a.path, head, a, a),
		};
	}
	if (placing === "pending") return { kind: "pending" };
	if (placing === "failed" || !placement) return { kind: "off", why: UNTRACED };
	switch (placement.kind) {
		case "placed":
			return {
				kind: "new",
				changed: false,
				target: lineTarget(
					placement.anchor.path,
					head,
					placement.anchor,
					a.subject === "line" ? a : null,
				),
			};
		case "changed":
			return {
				kind: "new",
				changed: true,
				target: lineTarget(placement.anchor.path, head, placement.anchor, null),
			};
		case "file":
			return {
				kind: "new",
				changed: false,
				target: { path: placement.path, commit: head, subject: "file" },
			};
		case "pending":
			return { kind: "pending" };
		default:
			return { kind: "off", why: LINES_GONE };
	}
}

/** `L41–44`, `L41:8–44:20` (columns 1-based, the end inclusive), `L3`. */
function shortLines(s: {
	startLine?: number;
	line?: number;
	startCol?: number | null;
	endCol?: number | null;
}): string {
	const end = s.line ?? 0;
	const start = s.startLine ?? end;
	if (s.startCol != null && s.endCol != null) {
		return `L${start}:${s.startCol + 1}–${end}:${s.endCol}`;
	}
	return start === end ? `L${end}` : `L${start}–${end}`;
}

/** The header's target: short (`L41–44`, `File`, `Reply`) and in full for its tooltip. */
export function placeLabel(
	place: CommentPlace,
	anchor: AgentSpanAnchor,
	/** postsAsReply: shown as a reply whatever the place (a joined conversation GitHub can't be read for). */
	reply = false,
): { short: string; full: string } {
	if (place.kind === "reply" || reply) {
		return { short: "Reply", full: "Reply on this GitHub thread" };
	}
	if (place.kind === "new") {
		const t = place.target;
		if (t.subject === "file") {
			return { short: "File", full: `New comment on ${t.path}` };
		}
		const moved = t.commit !== anchor.commit || t.path !== anchor.path;
		return {
			short: shortLines(t),
			full: `New thread on ${t.path}, ${describeSpan(t)}${moved ? ", at the latest push" : ""}`,
		};
	}
	// Where it was asked.
	if (anchor.subject === "file") return { short: "File", full: anchor.path };
	if (anchor.subject === "thread" && anchor.line === undefined) {
		return { short: "Reply", full: "Reply on this GitHub thread" };
	}
	const short = shortLines(anchor);
	return { short, full: `${anchor.path}, ${short}` };
}

/**
 * The thread's comment ids a reply's retry may not take for itself: those
 * published by the time the agent wrote the block (`at`), and pending
 * ones. Any later comment of the viewer's with the same text is this one.
 */
export function knownBefore(
	comments: readonly { id: string; publishedAt: string | null }[],
	at: string,
): string[] {
	const by = Date.parse(at);
	return comments
		.filter(
			(c) =>
				c.id && (c.publishedAt === null || Date.parse(c.publishedAt) <= by),
		)
		.map((c) => c.id);
}

/**
 * What a reply of block `message` may not take for itself on a retry:
 * knownBefore the agent's message, and always the thread's opener (the
 * first listed). A reply is never
 * the opener, so it never hides a real send; a thread younger than the
 * message (one its conversation's block started, CAR-236) has it known.
 */
export function knownForReply(
	comments: readonly { id: string; publishedAt: string | null }[],
	message: Pick<AgentMessage, "at">,
): string[] {
	const known = knownBefore(comments, message.at);
	// GitHub lists a thread's comments in order: the first is its opener.
	const opener = comments.find((c) => c.id);
	if (opener && !known.includes(opener.id)) known.unshift(opener.id);
	return known;
}

/** Why GitHub (or crb) refused the post, in a few words. */
export function refusalText(error: Error, place: CommentPlace): string {
	const code = error instanceof ApiError ? error.write?.code : undefined;
	if (place.kind === "reply" && code === "gone") return THREAD_GONE;
	return newThreadError(
		{ ...(code ? { code } : {}), error },
		place.kind === "new" ? { subject: place.target.subject } : undefined,
	);
}

// ---- Per block, in this browser: its draft, a press, a post not yet recorded. ----

/** A post GitHub took whose record (`agent-comment-posted`) isn't known to be written. */
export interface KeptPosted extends AgentPostedComment {
	github: AgentPostedRequest["github"];
}

/** What the browser keeps for one block (by client id). */
interface Kept {
	/** The box's text, when it differs from the agent's. */
	text?: string;
	/**
	 * Pressed, GitHub's answer not seen yet: its body is fixed from then on
	 * (a retry looks for exactly it), and it is resent once on the next load.
	 */
	sending?: { attemptedAt: string; body: string; known?: string[] };
	/** On GitHub, the record not yet written: shown Posted, the record retried. */
	posted?: KeptPosted;
}

const keyOf = (clientId: string) => `crb:agent-comment:${clientId}`;

function storage(): Storage | undefined {
	try {
		return globalThis.localStorage ?? undefined;
	} catch {
		return undefined;
	}
}

/** Memory, where storage throws or is missing (and in front of it). */
const memory = new Map<string, Kept>();
const listeners = new Set<() => void>();

const isStr = (v: unknown): v is string => typeof v === "string";

function parseSending(v: unknown): Kept["sending"] | undefined {
	if (typeof v !== "object" || v === null) return undefined;
	const s = v as Record<string, unknown>;
	if (!isStr(s.attemptedAt) || !isStr(s.body)) return undefined;
	const known = s.known;
	if (known !== undefined && !(Array.isArray(known) && known.every(isStr))) {
		return undefined;
	}
	return {
		attemptedAt: s.attemptedAt,
		body: s.body,
		...(known ? { known: known as string[] } : {}),
	};
}

function parsePosted(v: unknown): KeptPosted | undefined {
	if (typeof v !== "object" || v === null) return undefined;
	const p = v as Record<string, unknown>;
	const g = p.github as Record<string, unknown> | null | undefined;
	if (
		typeof p.block !== "number" ||
		!isStr(p.url) ||
		!isStr(p.at) ||
		!isStr(p.text) ||
		typeof g !== "object" ||
		g === null ||
		!isStr(g.thread) ||
		!isStr(g.comment) ||
		!isStr(g.url)
	) {
		return undefined;
	}
	return {
		block: p.block,
		url: p.url,
		at: p.at,
		text: p.text,
		github: { thread: g.thread, comment: g.comment, url: g.url },
	};
}

export function keptOf(clientId: string): Kept {
	const inMemory = memory.get(clientId);
	if (inMemory) return inMemory;
	try {
		const raw = storage()?.getItem(keyOf(clientId));
		if (!raw) {
			memory.set(clientId, {});
			return memory.get(clientId) as Kept;
		}
		const parsed = JSON.parse(raw) as unknown;
		if (typeof parsed !== "object" || parsed === null) return {};
		const p = parsed as Record<string, unknown>;
		const sending = parseSending(p.sending);
		const posted = parsePosted(p.posted);
		const kept: Kept = {
			...(isStr(p.text) ? { text: p.text } : {}),
			...(sending ? { sending } : {}),
			...(posted ? { posted } : {}),
		};
		// Read once: later reads (useSyncExternalStore's) see one object.
		memory.set(clientId, kept);
		return kept;
	} catch {
		return {};
	}
}

function setKept(clientId: string, kept: Kept): void {
	const empty =
		kept.text === undefined &&
		kept.sending === undefined &&
		kept.posted === undefined;
	memory.set(clientId, kept);
	try {
		const s = storage();
		if (empty) s?.removeItem(keyOf(clientId));
		else s?.setItem(keyOf(clientId), JSON.stringify(kept));
	} catch {
		// Memory only: the page keeps it for its life.
	}
	for (const l of listeners) l();
}

/**
 * A suggested comment's box this page shows (read) was edited and not
 * posted, or a press of one is on its way: something typed and unsent
 * (CAR-423's auto-install waits for it).
 */
export function agentCommentsUnsent(): boolean {
	for (const kept of memory.values()) {
		if (kept.posted) continue;
		if (kept.text !== undefined || kept.sending !== undefined) return true;
	}
	return false;
}

/** The box's text now edited to `text` (kept while it differs from the agent's). */
export function setDraft(clientId: string, text: string, agent: string): void {
	const { text: _, ...rest } = keptOf(clientId);
	setKept(clientId, text === agent ? rest : { ...rest, text });
}

const PREFIX = "crb:agent-comment:";
let listening = false;

/**
 * Another tab's writes: its block's entry is read from storage again (a
 * press it made fixes the text here too, a post it made shows Posted).
 */
function listenToOtherTabs(): void {
	if (listening || typeof window === "undefined") return;
	listening = true;
	window.addEventListener("storage", (e) => {
		if (e.key === null) memory.clear();
		else if (e.key.startsWith(PREFIX))
			memory.delete(e.key.slice(PREFIX.length));
		else return;
		for (const l of listeners) l();
	});
}

/** The client ids this browser keeps anything for that start with `prefix`. */
function keptIds(prefix: string): string[] {
	const ids = new Set<string>();
	for (const id of memory.keys()) if (id.startsWith(prefix)) ids.add(id);
	try {
		const s = storage();
		for (let i = 0; s && i < s.length; i++) {
			const key = s.key(i);
			if (key?.startsWith(PREFIX + prefix)) ids.add(key.slice(PREFIX.length));
		}
	} catch {
		// Memory only.
	}
	return [...ids];
}

/**
 * Another block of conversation `thread` than `clientId`, as this browser
 * keeps it (CAR-236): GitHub took one as a new thread and its record isn't
 * in (the earliest such: reply to its thread), else one is on its way or
 * in doubt (pending: it may start the thread). Encoded as a string
 * (`reply:<thread>`, `pending`, ""), for useSyncExternalStore.
 */
export function siblingKey(thread: string, clientId: string): string {
	let first: KeptPosted | undefined;
	let sending = false;
	for (const id of keptIds(`ag.${thread}.`)) {
		if (id === clientId) continue;
		const kept = keptOf(id);
		if (kept.posted) {
			if (!first || Date.parse(kept.posted.at) < Date.parse(first.at)) {
				first = kept.posted;
			}
		} else if (kept.sending) sending = true;
	}
	if (first) return `reply:${first.github.thread}`;
	return sending ? "pending" : "";
}

/** The Sibling a siblingKey names. */
export function siblingOf(key: string): Sibling | undefined {
	if (key.startsWith("reply:")) return { kind: "reply", thread: key.slice(6) };
	return key === "pending" ? { kind: "pending" } : undefined;
}

/** Drops a block's kept post (its record is in the agent ref). */
export function dropKeptPosted(clientId: string): void {
	const kept = keptOf(clientId);
	if (!kept.posted) return;
	const { posted: _, ...rest } = kept;
	setKept(clientId, rest);
}

export function subscribeKept(listener: () => void): () => void {
	listenToOtherTabs();
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** Forgets this page's memory (tests: a reload). */
export function resetAgentComments(): void {
	memory.clear();
	resent.clear();
	lookups.clear();
	recording.clear();
	for (const l of listeners) l();
}

/** Blocks this page has looked at for a press a reload cut short (once each). */
const resent = new Set<string>();

/**
 * A press an earlier page left on its way, to resend now: asked once per
 * block per page, so a press made on this page is never taken for one.
 */
export function takeResend(clientId: string): Kept["sending"] | undefined {
	if (resent.has(clientId)) return undefined;
	resent.add(clientId);
	const kept = keptOf(clientId);
	return kept.posted ? undefined : kept.sending;
}

/** A failed post: refused (shown, never resent) or in doubt (it may have landed). */
export class AgentCommentError extends Error {
	constructor(
		override readonly cause: Error,
		readonly inDoubt: boolean,
	) {
		super(cause.message);
		this.name = "AgentCommentError";
	}
}

/**
 * The conversation's GitHub thread's comment ids, as the page has them or
 * reads them; null when they can't be had (nothing is sent then).
 */
async function threadCommentIds(
	client: QueryClient,
	threadId: string,
	at: string,
): Promise<string[] | null> {
	const readId = client.getQueryData(overviewQuery.queryKey)?.readId;
	if (!readId) return null;
	const q = commentsQuery(readId, threadId);
	const cached = client.getQueryData<ThreadComments>(q.queryKey);
	const comments = cached ?? (await client.fetchQuery(q).catch(() => null));
	if (!comments) return null;
	const known = knownForReply(comments.comments, { at });
	return known.length ? known : null;
}

/** Blocks whose record this page is writing (once each). */
const recording = new Set<string>();

/**
 * Writes the record of a post GitHub took (POST agent/threads/:tid/posted)
 * and, once it's in, drops the browser's copy. A failure keeps the copy:
 * the box stays Posted, and the next load tries again.
 */
export async function recordPosted(
	client: QueryClient,
	thread: string,
	message: string,
	clientId: string,
	posted: KeptPosted,
): Promise<boolean> {
	if (recording.has(clientId)) return false;
	recording.add(clientId);
	try {
		const t = await postAgentPosted(thread, {
			message,
			block: posted.block,
			github: posted.github,
			text: posted.text,
		});
		client.setQueryData(agentThreadsQuery.queryKey, (old) =>
			withThread(old, t),
		);
		const { posted: _, ...rest } = keptOf(clientId);
		setKept(clientId, rest);
		return true;
	} catch {
		// Posted all the same: kept here, recorded on a later load.
		return false;
	} finally {
		recording.delete(clientId);
	}
}

/**
 * Posts block `block` of `message` (in conversation `thread`) to GitHub at
 * `place` under the block's client id, so it never posts twice: a reply
 * always as a retry, a new thread as one only when a press is kept from
 * an earlier try (CAR-550). The body is the box's text, unless a press is already on
 * its way or in doubt: then the body it was sent with, so a retry looks
 * for exactly what may have landed. Then records it (recordPosted); until
 * the record is in, the post is kept in the browser and shows Posted.
 * Answers what was posted and the GitHub thread it's on.
 */
export async function postAgentComment(
	client: QueryClient,
	args: {
		thread: AgentThread;
		message: AgentMessage;
		block: number;
		body: string;
		place: Extract<CommentPlace, { kind: "reply" | "new" }>;
		/** A resend of a press cut short by a reload: as it was sent. */
		resend?: NonNullable<Kept["sending"]>;
		/**
		 * GitHub took it, before its thread's id is in (CAR-603): what to
		 * show posted meanwhile.
		 */
		onPosted?: (posted: AgentPostedComment) => void;
	},
): Promise<AgentPostedComment & { githubThread: string; recorded: boolean }> {
	const { thread, message, block, place } = args;
	const clientId = agentCommentClientId(thread.id, message.id, block);
	const earlier = args.resend ?? keptOf(clientId).sending;
	const sending = earlier ?? {
		attemptedAt: new Date().toISOString(),
		body: args.body,
	};
	const { body } = sending;
	let github: AgentPostedRequest["github"];
	let url: string | undefined;
	let text: string | undefined;
	// GitHub's answer came (a 2xx): whatever fails after it, the post is
	// on GitHub, never refused (a body that isn't JSON, CAR-550).
	let answered = false;
	try {
		if (place.kind === "reply") {
			const known =
				sending.known ??
				(await threadCommentIds(client, place.thread, message.at));
			// Nothing sent: a refusal, never "may have landed".
			if (!known) throw new Error("Couldn't read the thread's comments");
			setKept(clientId, {
				...keptOf(clientId),
				sending: { ...sending, known },
			});
			const answer = await postReply(place.thread, {
				body,
				attemptedAt: sending.attemptedAt,
				retry: true,
				clientId,
				knownCommentIds: known,
			});
			answered = true;
			try {
				applyThreadUpdate(client, answer);
			} catch {
				// Showing it failed; GitHub has it all the same.
			}
			github = {
				thread: answer.threadId,
				comment: answer.comment?.id || answer.threadId,
				url: "",
			};
			url = answer.url;
			text = answer.comment?.body;
		} else {
			setKept(clientId, { ...keptOf(clientId), sending });
			let answer = await postThread({
				...place.target,
				clientId,
				body,
				attemptedAt: sending.attemptedAt,
				// A resend may have landed: the server looks first. A first
				// press lists none of the PR's comments (CAR-550).
				retry: earlier !== undefined,
			});
			answered = true;
			try {
				addThread(client, answer);
			} catch {
				// Showing it failed; GitHub has it all the same.
			}
			// GitHub took it, its thread's id on its way (CAR-603): shown
			// posted now; the record (which names the thread) once it's in.
			// Until then the press stays kept: a reload resends it, found.
			if (answer.pending) {
				const opener = answer.comments.comments[0];
				const prUrl = client.getQueryData(sessionQuery.queryKey)?.pr.url;
				args.onPosted?.({
					block,
					url: answer.url ?? prUrl ?? "",
					at: new Date().toISOString(),
					text: opener?.body?.trim() ? opener.body : body,
				});
				const pendingId = answer.thread.id;
				const drop = () => {
					try {
						replacePending(client, pendingId, null);
					} catch {
						// Showing it failed; the box says why all the same.
					}
				};
				let found: NewThreadAnswer | null;
				try {
					found = await untilFound(
						async () => (await findThread(clientId)).answer,
					);
				} catch (error) {
					// Not found (crb refused, or GitHub kept not listing it):
					// in doubt, the press kept (a reload looks for it again).
					drop();
					const code =
						error instanceof ApiError ? error.write?.code : undefined;
					if (code === "gone") answered = false;
					throw error;
				}
				if (!found) {
					// Not found by its marker (GitHub's list may lag after a
					// restart): in doubt, the press kept, so the next one is a
					// retry that looks first (never posting it twice).
					drop();
					throw new Error("Posted, but crb couldn't find it on GitHub yet");
				}
				try {
					replacePending(client, pendingId, found);
				} catch {
					// Showing it failed; GitHub has it all the same.
				}
				answer = found;
			}
			const opener = answer.comments.comments[0];
			github = {
				thread: answer.thread.id,
				comment: opener?.id || answer.thread.id,
				url: "",
			};
			url = answer.url;
			text = opener?.body;
		}
	} catch (error) {
		const e = error instanceof Error ? error : new Error(String(error));
		const inDoubt = answered || isTransient(error);
		// Refused: not on GitHub, and never resent by itself.
		if (!inDoubt) {
			const { sending: _, ...rest } = keptOf(clientId);
			setKept(clientId, rest);
		}
		throw new AgentCommentError(e, inDoubt);
	}
	return landed(client, { thread, message, block, body, github, url, text });
}

/**
 * A post GitHub has: kept in the browser until its record is in (a reload
 * shows Posted, never the box), then recorded (recordPosted).
 */
async function landed(
	client: QueryClient,
	args: {
		thread: AgentThread;
		message: AgentMessage;
		block: number;
		/** What was sent. */
		body: string;
		github: AgentPostedRequest["github"];
		url: string | undefined;
		/** What GitHub has (as typed), if it said. */
		text: string | undefined;
	},
): Promise<AgentPostedComment & { githubThread: string; recorded: boolean }> {
	const { thread, message, block, github, text } = args;
	const clientId = agentCommentClientId(thread.id, message.id, block);
	const prUrl = client.getQueryData(sessionQuery.queryKey)?.pr.url ?? "";
	github.url = args.url ?? prUrl;
	const posted: KeptPosted = {
		block,
		url: github.url,
		at: new Date().toISOString(),
		// What GitHub has (as typed): a retry may have found an earlier send.
		text: text?.trim() ? text : args.body,
		github,
	};
	// Kept until the record is in: a reload shows Posted, never the box.
	setKept(clientId, { posted });
	const recorded = await recordPosted(
		client,
		thread.id,
		message.id,
		clientId,
		posted,
	);
	const { github: _, ...shown } = posted;
	return { ...shown, githubThread: github.thread, recorded };
}

/**
 * Blocks this page has looked for on GitHub (findAgentComment, once each):
 * the lookup on its way, or how it ended. Any box of the block (a second
 * one, or one mounted again) shows it, never "may have landed" while it
 * is out.
 */
const lookups = new Map<
	string,
	{
		state: "out" | "failed" | "done";
		found: Promise<AgentPostedComment | null>;
	}
>();

/**
 * Where block `clientId`'s lookup stands (findAgentComment): `due`, a
 * press an earlier page left is kept and nothing has looked yet; `out`,
 * on its way; `failed`, GitHub couldn't be asked (in doubt); `none`,
 * nothing to look for (no such press, or answered). For
 * useSyncExternalStore: read in render, so a box shows the spinner from
 * its first paint.
 */
export function lookupState(
	clientId: string,
): "due" | "out" | "failed" | "none" {
	const l = lookups.get(clientId);
	if (l) return l.state === "done" ? "none" : l.state;
	const kept = keptOf(clientId);
	const { sending } = kept;
	return sending && !sending.known && !kept.posted ? "due" : "none";
}

/**
 * Whether a press an earlier page left is still to be resent on this
 * page (takeResend hasn't taken it): read in render, so the box shows it
 * on its way from its first paint, never "may have landed" first.
 */
export function resendDue(clientId: string): boolean {
	if (resent.has(clientId)) return false;
	const kept = keptOf(clientId);
	return kept.sending !== undefined && !kept.posted;
}

/**
 * A press of block `block` an earlier page left on its way, where the
 * box can't post (its lines gone or untraced, CAR-502): looked for on
 * GitHub (once per block per page), never sent. Found, it is Posted (kept,
 * then recorded), its thread added to the page's, and answered. GitHub
 * having none when asked, the press didn't land: it is dropped, and the
 * box is as before it (null). The lookup already asked: the same promise.
 * Undefined, nothing asked, when there is no such press (none, or a
 * reply's: a reply posts from any view, which resends it). Rejects with
 * AgentCommentError (in doubt) when GitHub couldn't be asked: the press
 * stays, resent where it can post.
 */
export function findAgentComment(
	client: QueryClient,
	args: { thread: AgentThread; message: AgentMessage; block: number },
): Promise<AgentPostedComment | null> | undefined {
	const { thread, message, block } = args;
	const clientId = agentCommentClientId(thread.id, message.id, block);
	const asked = lookups.get(clientId);
	if (asked) return asked.found;
	if (lookupState(clientId) !== "due") return undefined;
	const sending = keptOf(clientId).sending as NonNullable<Kept["sending"]>;
	const found = (async () => {
		let answer: Awaited<ReturnType<typeof findThread>>["answer"];
		try {
			({ answer } = await findThread(clientId));
		} catch (error) {
			const e = error instanceof Error ? error : new Error(String(error));
			throw new AgentCommentError(e, true);
		}
		// Answered meanwhile (another tab's post, or its refusal).
		const now = keptOf(clientId);
		if (now.posted || now.sending !== sending) return null;
		if (!answer) {
			const { sending: _, ...rest } = now;
			setKept(clientId, rest);
			return null;
		}
		try {
			addThread(client, answer);
		} catch {
			// Showing it failed; GitHub has it all the same.
		}
		const opener = answer.comments.comments[0];
		const {
			githubThread: _,
			recorded: __,
			...shown
		} = await landed(client, {
			thread,
			message,
			block,
			body: sending.body,
			github: {
				thread: answer.thread.id,
				comment: opener?.id || answer.thread.id,
				url: "",
			},
			url: answer.url,
			text: opener?.body,
		});
		return shown;
	})();
	const entry = { state: "out" as "out" | "failed" | "done", found };
	lookups.set(clientId, entry);
	const settle = (state: "failed" | "done") => {
		entry.state = state;
		for (const l of listeners) l();
	};
	found.then(
		() => settle("done"),
		() => settle("failed"),
	);
	for (const l of listeners) l();
	return found;
}

/**
 * Whether a post's GitHub thread card should open with the conversation:
 * the conversation sat on lines or a file and the record is in, so it is
 * that thread's now (CAR-236) and leaves the card it was pressed in. A
 * record that failed joins nothing this load: no request left waiting.
 */
export function opensThreadCard(
	thread: Pick<AgentThread, "anchor">,
	recorded: boolean,
): boolean {
	return recorded && thread.anchor.subject !== "thread";
}
