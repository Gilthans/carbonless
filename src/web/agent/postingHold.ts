/**
 * Conversations whose pending thread (Comment on an agent card) is on its
 * way to GitHub. The server joins the conversation to the new thread
 * before its answer reaches the page, so a read of the agent threads in
 * between (the status poll's, on its stored write) would bring the
 * conversation already joined to a thread this page doesn't list yet, or
 * orphaned where the server's own read lacks it: its card would leave
 * the code under the pending thread, which then lands somewhere else.
 *
 * While held, only where the conversation shows (its anchor, join and
 * orphan flags) stays as the page has it; everything else (messages, a
 * follow-up's pending row, a Posted record, waiting, unread, resolved)
 * comes in from the read or the page's own write as ever. The post's
 * answer lets go and links it (addThread). A post that never answers
 * keeps only that placement, the card on its lines under its pending
 * thread, which shows the post as still on its way: the hold ends when
 * the post does (landed, refused, discarded; ThreadWrites).
 */
import type { AgentThread } from "../../shared/agent";

/** Conversation id → how many posts carrying it are out. */
const held = new Map<string, number>();

/**
 * Holds where conversation `id` shows; the returned call lets go (once).
 * Two posts of one conversation (not reached from the UI: a card holds one
 * pending thread) hold it until both let go, the first one's link too.
 */
export function holdWhilePosting(id: string): () => void {
	held.set(id, (held.get(id) ?? 0) + 1);
	let done = false;
	return () => {
		if (done) return;
		done = true;
		const n = (held.get(id) ?? 1) - 1;
		if (n > 0) held.set(id, n);
		else held.delete(id);
	};
}

/** Whether conversation `id` is held (tests). */
export const isHeldWhilePosting = (id: string): boolean => held.has(id);

/** Lets every hold go (tests). */
export function resetPostingHolds(): void {
	held.clear();
}

type ThreadsData = { threads: AgentThread[] };

const isThreadsData = (d: unknown): d is ThreadsData =>
	typeof d === "object" &&
	d !== null &&
	Array.isArray((d as Partial<ThreadsData>).threads);

/** `t` placed as `was` is: its anchor, join and orphan flags, the rest its own. */
function placedAs(t: AgentThread, was: AgentThread): AgentThread {
	const { joined: _j, orphaned: _o, githubUnknown: _g, ...rest } = t;
	return {
		...rest,
		anchor: was.anchor,
		...(was.joined !== undefined ? { joined: was.joined } : {}),
		...(was.orphaned !== undefined ? { orphaned: was.orphaned } : {}),
		...(was.githubUnknown !== undefined
			? { githubUnknown: was.githubUnknown }
			: {}),
	};
}

/**
 * The agent threads' new data, each held conversation placed as `old` had
 * it (one `old` lacks comes in as read).
 */
export function keepHeld(old: unknown, next: unknown): unknown {
	if (held.size === 0 || !isThreadsData(old) || !isThreadsData(next)) {
		return next;
	}
	const before = new Map(old.threads.map((t) => [t.id, t] as const));
	let kept = false;
	const threads = next.threads.map((t) => {
		const was = held.has(t.id) ? before.get(t.id) : undefined;
		if (!was) return t;
		kept = true;
		return placedAs(t, was);
	});
	return kept ? { ...next, threads } : next;
}
