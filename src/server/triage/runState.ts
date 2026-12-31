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
	/** The agent is down or gave up: why, and when it last did (ISO). */
	failed?: { error: string; at: string };
}

/**
 * What the queue says of a PR (queue.ts): it waits for its turn, its run is
 * on, or its last run failed before it asked anything (`at`, ms). What came
 * of a question asked is in the refs, never here.
 */
export type QueueState =
	| { state: "queued" }
	| { state: "running" }
	| { state: "failed"; error: string; at: number };

/**
 * The run as Home and the review's Overview both show it: the refs' (`run`),
 * with what the queue knows and they can't. `since`: when the newest request
 * or analysis was stored (ms; 0 with none): a failure older than that is over.
 */
export function withQueue(
	run: TriageRun | null,
	queue: QueueState | null,
	since: number,
): TriageRun | null {
	if (!queue) return run;
	if (queue.state === "failed") {
		if (queue.at < since) return run;
		return { state: "failed", error: queue.error };
	}
	// An agent is on the question already: nothing is waited for.
	if (run?.state === "running") return run;
	return {
		state: queue.state,
		...(run?.state === "waiting" && run.message
			? { message: run.message }
			: {}),
	};
}

/**
 * The run both pages show, of the newest request with no analysis after it
 * (foldTriage's `asked`). While its question waits, or an agent is on it, it
 * shows whatever its head is: the agent reads the PR's head as it starts, so
 * it answers for a push made since. Over with nothing stored, it was about
 * its own head: `head`, the PR's now, being another, it is gone.
 */
export function runOf(
	asked: { head: string; message: string } | null,
	head: string,
	facts: RunFacts,
): TriageRun | null {
	const run = runState(
		asked,
		facts.thread,
		facts.connected,
		facts.answering,
		facts.failed,
	);
	if (!asked || !run) return null;
	// `message`: over, there is nothing to stop.
	if (run.state === "waiting" || run.state === "running") {
		return { ...run, message: asked.message };
	}
	return asked.head === head ? run : null;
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
	/** RunFacts.failed. */
	failed?: { error: string; at: string },
): TriageRun | null {
	if (!request) return null;
	// The conversation or its question gone: nothing will ever answer it. It
	// was there when the request was recorded (ReviewTriage.request).
	const question = thread?.messages.find((m) => m.id === request.message);
	if (!thread || !question) return { state: "unfinished" };
	const ended = answerTo(thread.messages, request.message);
	if (ended) {
		return ended.stop === "error"
			? { state: "failed", error: ended.error || NO_REASON }
			: { state: "unfinished" };
	}
	if (answering === thread.id) return { state: "running" };
	// It crashed, or ignored its wake-ups, with the question waiting: nobody
	// takes it until the reviewer asks again. A failure from before the
	// question says nothing of it: the agent is about to be told.
	if (failed && !(failed.at < question.at)) {
		return { state: "failed", error: failed.error };
	}
	return { state: connected ? "running" : "waiting" };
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
