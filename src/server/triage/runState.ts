/**
 * What became of the reviewer's request for an analysis (CAR-604, spec
 * "Fold", "Run state"): read from the request and the review conversation
 * that holds its question, never stored. A run that is done has no request
 * out any more (foldTriage's `request`), so it reads null here.
 */
import type { AgentMessage, AgentThread } from "../../shared/agent.js";
import type { TriageRun } from "../../shared/triage.js";

/** What the conversation says of a request's question (Session). */
export interface RunFacts {
	/** The conversation that holds it; null when it is gone. */
	thread: AgentThread | null;
	/** An agent holds the review: its next turn takes the question. */
	connected: boolean;
	/** The thread an agent's turn is answering now. */
	answering?: string;
}

/** Why a turn failed, when the agent gave no reason. */
const NO_REASON = "The agent's turn failed";

export function runState(
	/** The request out: `message` is its question. */
	request: { message: string } | null,
	thread: AgentThread | null,
	connected: boolean,
	/** The thread an agent's turn is answering now. */
	answering: string | undefined,
): TriageRun | null {
	if (!request) return null;
	// The conversation or its question gone: nothing will ever answer it. It
	// was there when the request was recorded (ReviewTriage.request).
	if (!thread?.messages.some((m) => m.id === request.message)) {
		return { state: "unfinished" };
	}
	const ended = answerTo(thread.messages, request.message);
	if (ended) {
		return ended.stop === "error"
			? { state: "failed", error: ended.error || NO_REASON }
			: { state: "unfinished" };
	}
	const held = connected || answering === thread.id;
	return { state: held ? "running" : "waiting" };
}

/**
 * The end of the turn that answered message `id`: the first answer whose
 * prompt included it (`replyTo` names it or a later one; without one, the
 * first after it). What the agent opened by itself (`origin`) answers
 * nothing.
 */
function answerTo(
	messages: readonly AgentMessage[],
	id: string,
): AgentMessage | undefined {
	const at = messages.findIndex((m) => m.id === id);
	return messages.find((m, i) => {
		if (m.by !== "ai" || m.origin || i < at) return false;
		const upTo = messages.findIndex((x) => x.id === m.replyTo);
		return upTo < 0 || upTo >= at;
	});
}
