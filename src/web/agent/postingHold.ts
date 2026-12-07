/**
 * Conversations whose pending thread (Comment on an agent card) is on its
 * way to GitHub. The server joins the conversation to the new thread
 * before its answer reaches the page, so a read of the agent threads in
 * between (the status poll's, on its stored write) would bring the
 * conversation already joined to a thread this page doesn't list yet, or
 * orphaned where the server's own read lacks it: its card would leave
 * the code under the pending thread, which then lands somewhere else.
 * While held, the page keeps its own copy of the conversation; the post's
 * answer links it (addThread) and reads the threads again.
 */
import type { AgentThread } from "../../shared/agent";

/** Conversation id → how many posts carrying it are out. */
const held = new Map<string, number>();

/** Holds conversation `id` as the page has it; the returned call lets go (once). */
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

/**
 * The agent threads' new data, each held conversation as `old` had it
 * (one `old` lacks comes in as read).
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
		return was;
	});
	return kept ? { ...next, threads } : next;
}
