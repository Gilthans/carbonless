import { describe, expect, it } from "vitest";
import { itemId } from "../../../test/triage.js";
import type { AgentMessage, AgentThread } from "../../shared/agent.js";
import { runState, withQueue } from "./runState.js";

const AT = "2026-01-01T00:00:00.000Z";
const THREAD = itemId(90);
const asked = (i: number): AgentMessage => ({
	id: itemId(i),
	by: "human",
	at: AT,
	text: "Triage this PR",
});
const answer = (
	i: number,
	extra: Partial<AgentMessage> = {},
): AgentMessage => ({
	id: itemId(i),
	by: "ai",
	at: AT,
	text: "Done.",
	stop: "end_turn",
	...extra,
});
const thread = (...messages: AgentMessage[]): AgentThread => ({
	id: THREAD,
	anchor: { subject: "review" },
	openedBy: "human",
	at: AT,
	messages,
	resolved: false,
	waiting: messages.at(-1)?.by === "human",
	unread: false,
});
const request = { message: itemId(1) };

describe("runState", () => {
	it("no request out: null", () => {
		expect(runState(null, thread(asked(1)), true, undefined)).toBeNull();
	});

	it("the question waits: for an agent, and running once one holds the review", () => {
		const t = thread(asked(1));
		expect(runState(request, t, false, undefined)).toEqual({
			state: "waiting",
		});
		expect(runState(request, t, true, undefined)).toEqual({ state: "running" });
		// A turn under way on this conversation, whatever the connection says.
		expect(runState(request, t, false, THREAD)).toEqual({ state: "running" });
		expect(runState(request, t, false, itemId(91))).toEqual({
			state: "waiting",
		});
	});

	it("an earlier turn's answer isn't this question's", () => {
		const t = thread(asked(0), asked(1), answer(2, { replyTo: itemId(0) }));
		expect(runState(request, t, true, undefined)).toEqual({ state: "running" });
	});

	it("a turn that failed says why; one that ended any other way is unfinished", () => {
		const failed = thread(
			asked(1),
			answer(2, { replyTo: itemId(1), stop: "error", error: "Out of credit" }),
		);
		expect(runState(request, failed, true, undefined)).toEqual({
			state: "failed",
			error: "Out of credit",
		});
		const silent = thread(asked(1), answer(2, { stop: "error" }));
		expect(runState(request, silent, true, undefined)).toEqual({
			state: "failed",
			error: expect.stringMatching(/./),
		});
		for (const stop of ["end_turn", "cancelled", "refusal"] as const) {
			const t = thread(asked(1), answer(2, { replyTo: itemId(1), stop }));
			expect(runState(request, t, true, undefined)).toEqual({
				state: "unfinished",
			});
		}
	});

	it("a follow-up question doesn't hide how the request's own turn ended", () => {
		const t = thread(asked(1), answer(2, { replyTo: itemId(1) }), asked(3));
		expect(runState(request, t, true, THREAD)).toEqual({ state: "unfinished" });
	});

	it("a question sent while a turn ran is answered by the one that included it", () => {
		const t = thread(
			asked(0),
			asked(1),
			answer(2, { replyTo: itemId(0), stop: "error", error: "Not this one" }),
			answer(3, { replyTo: itemId(1) }),
		);
		expect(runState(request, t, false, undefined)).toEqual({
			state: "unfinished",
		});
	});

	it("what the agent opened by itself answers nothing", () => {
		const t = thread(
			asked(1),
			answer(2, { origin: { thread: THREAD, message: itemId(1) } }),
		);
		expect(runState(request, t, true, undefined)).toEqual({ state: "running" });
	});

	it("an agent that failed since the question waits ends the run as failed, with its reason", () => {
		const t = thread(asked(1));
		const failed = (ms: number) => ({
			error: "No answer",
			at: new Date(Date.parse(AT) + ms).toISOString(),
		});
		// Connected but asleep (an ignored wake-up), or gone (a crash).
		for (const connected of [true, false]) {
			for (const ms of [0, 5]) {
				expect(runState(request, t, connected, undefined, failed(ms))).toEqual({
					state: "failed",
					error: "No answer",
				});
			}
		}
		// A failure from before the question: the agent is told of it next.
		expect(runState(request, t, true, undefined, failed(-1))).toEqual({
			state: "running",
		});
		// It answers this conversation now.
		expect(runState(request, t, true, THREAD, failed(5))).toEqual({
			state: "running",
		});
		// Its turn ended: what the conversation says goes first.
		const ended = thread(asked(1), answer(2, { replyTo: itemId(1) }));
		expect(runState(request, ended, true, undefined, failed(5))).toEqual({
			state: "unfinished",
		});
	});

	it("the thread, or its question, is gone: unfinished, whatever agent there is", () => {
		// Nothing will ever answer it: a way on, never an endless wait.
		for (const connected of [true, false]) {
			for (const t of [null, thread(asked(5))]) {
				expect(runState(request, t, connected, THREAD)).toEqual({
					state: "unfinished",
				});
			}
		}
	});
});

describe("withQueue", () => {
	const RUNNING = { state: "running", message: itemId(1) } as const;
	const WAITING = { state: "waiting", message: itemId(1) } as const;
	const FAILED = { state: "failed", error: "It crashed" } as const;

	it("with nothing in the queue, or done there: the ref's run", () => {
		expect(withQueue(null, null, 0)).toBeNull();
		expect(withQueue(FAILED, null, 0)).toBe(FAILED);
	});

	it("queued: whatever became of an earlier request; one an agent is on already is running", () => {
		const queued = { state: "queued" } as const;
		expect(withQueue(null, queued, 0)).toEqual(queued);
		expect(withQueue(FAILED, queued, 0)).toEqual(queued);
		expect(withQueue(WAITING, queued, 0)).toEqual({
			state: "queued",
			message: itemId(1),
		});
		expect(withQueue(RUNNING, queued, 0)).toBe(RUNNING);
	});

	it("running: from its opening on, with the question once there is one", () => {
		const running = { state: "running" } as const;
		expect(withQueue(null, running, 0)).toEqual(running);
		expect(withQueue({ state: "unfinished" }, running, 0)).toEqual(running);
		expect(withQueue(WAITING, running, 0)).toEqual(RUNNING);
	});

	it("failed before it asked: until something newer is in the ref", () => {
		const failed = { state: "failed", error: "No such PR", at: 50 } as const;
		const shown = { state: "failed", error: "No such PR" };
		expect(withQueue(null, failed, 0)).toEqual(shown);
		expect(withQueue(FAILED, failed, 49)).toEqual(shown);
		expect(withQueue(null, failed, 51)).toBeNull();
		expect(withQueue(FAILED, failed, 51)).toBe(FAILED);
	});
});
