import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentThread } from "../../shared/agent";
import type { CodeSpan } from "../files/selectionActions";
import { RETRY_DELAYS_MS } from "../files/stateSync";
import {
	askAgent,
	askAgentOnThread,
	askReview,
	dropAgentWrite,
	getAgentWrites,
	replyAgent,
	resetAgentWrites,
	retryAgentWrite,
} from "./agentWrites";
import { agentStatusQuery, agentThreadsQuery } from "./api";
import {
	getAgentComposers,
	openAgentComposer,
	resetAgentComposers,
} from "./askAgentAction";

const span: CodeSpan = {
	path: "src/a.ts",
	commit: "h",
	subject: "line",
	startSide: "RIGHT",
	startLine: 3,
	side: "RIGHT",
	line: 3,
};

const thread = (id: string, text: string): AgentThread => ({
	id,
	anchor: {
		subject: "line",
		path: "src/a.ts",
		commit: "h",
		side: "RIGHT",
		line: 3,
		startSide: "RIGHT",
		startLine: 3,
	},
	openedBy: "human",
	at: "2026-11-07T10:00:00Z",
	messages: [{ id: "m1", by: "human", at: "2026-11-07T10:00:00Z", text }],
	resolved: false,
	waiting: true,
	unread: false,
});

const answer = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

let fetchMock: ReturnType<typeof vi.fn>;
let client: QueryClient;

beforeEach(() => {
	vi.useFakeTimers();
	fetchMock = vi.fn();
	vi.stubGlobal("fetch", fetchMock);
	client = new QueryClient();
});

afterEach(() => {
	resetAgentWrites();
	resetAgentComposers();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

const bodies = () =>
	fetchMock.mock.calls.map(([url, init]) => ({
		url,
		method: (init as RequestInit).method,
		body: JSON.parse(String((init as RequestInit).body ?? "null")),
	}));

describe("agent writes", () => {
	it("one press is one POST; success lists the thread and closes the composer", async () => {
		fetchMock.mockResolvedValue(answer(200, thread("T1", "why?")));
		const id = openAgentComposer(span);
		const invalidate = vi.spyOn(client, "invalidateQueries");
		askAgent(client, span, "why?", id);
		// A second press while it is out sends nothing.
		askAgent(client, span, "why?", id);
		expect(getAgentWrites().pending.get(id)).toMatchObject({
			text: "why?",
			retrying: false,
		});
		await vi.runAllTimersAsync();
		expect(bodies()).toEqual([
			{
				url: "/api/agent/threads",
				method: "POST",
				body: {
					clientId: id,
					text: "why?",
					span: {
						subject: "line",
						path: "src/a.ts",
						commit: "h",
						side: "RIGHT",
						line: 3,
						startSide: "RIGHT",
						startLine: 3,
					},
				},
			},
		]);
		expect(client.getQueryData(agentThreadsQuery.queryKey)).toEqual({
			threads: [thread("T1", "why?")],
		});
		expect(invalidate).toHaveBeenCalledWith({
			queryKey: agentStatusQuery.queryKey,
		});
		expect(getAgentWrites().pending.size).toBe(0);
		expect(getAgentComposers()).toEqual([]);
	});

	it("a 503 is sent again with the same clientId until it lands", async () => {
		fetchMock
			.mockResolvedValueOnce(answer(503, { error: "busy" }))
			.mockRejectedValueOnce(new TypeError("network"))
			.mockResolvedValue(answer(200, thread("T1", "why?")));
		askAgent(client, span, "why?", "c1");
		await vi.advanceTimersByTimeAsync(0);
		expect(getAgentWrites().pending.get("c1")).toMatchObject({
			retrying: true,
		});
		expect(fetchMock).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0] ?? 0);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[1] ?? 0);
		expect(fetchMock).toHaveBeenCalledTimes(3);
		expect(new Set(bodies().map((b) => b.body.clientId))).toEqual(
			new Set(["c1"]),
		);
		// The pending row goes with the list's notify, a tick after it lands
		// (only that timer: a 0 ms timeout set during a tick is due 1 ms on).
		await vi.advanceTimersToNextTimerAsync();
		expect(fetchMock).toHaveBeenCalledTimes(3);
		expect(getAgentWrites().pending.size).toBe(0);
		expect(client.getQueryData(agentThreadsQuery.queryKey)).toEqual({
			threads: [thread("T1", "why?")],
		});
	});

	it("a 400 lands as an inline error and is not sent again by itself", async () => {
		fetchMock.mockResolvedValue(answer(400, { error: "text is too long" }));
		askAgent(client, span, "x", "c1");
		await vi.runAllTimersAsync();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const item = getAgentWrites().pending.get("c1");
		expect(item?.error?.message).toBe("text is too long");
		expect(item?.retrying).toBe(false);
		// Retry sends it once more; drop forgets it.
		fetchMock.mockResolvedValue(answer(200, thread("T1", "x")));
		retryAgentWrite(client, "c1");
		await vi.runAllTimersAsync();
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(getAgentWrites().pending.size).toBe(0);
	});

	it("a reply goes to its thread and replaces it in the list", async () => {
		client.setQueryData(agentThreadsQuery.queryKey, {
			threads: [thread("T1", "why?"), thread("T2", "and?")],
		});
		const replied = { ...thread("T1", "why?"), waiting: true };
		replied.messages = [
			...replied.messages,
			{ id: "m2", by: "human", at: "2026-11-07T10:01:00Z", text: "more" },
		];
		fetchMock.mockResolvedValue(answer(200, replied));
		replyAgent(client, "T1", "more", "r1");
		await vi.runAllTimersAsync();
		expect(bodies()).toEqual([
			{
				url: "/api/agent/threads/T1/messages",
				method: "POST",
				body: { clientId: "r1", text: "more" },
			},
		]);
		expect(
			client.getQueryData(agentThreadsQuery.queryKey)?.threads.map((t) => t.id),
		).toEqual(["T1", "T2"]);
		expect(
			client.getQueryData(agentThreadsQuery.queryKey)?.threads[0]?.messages,
		).toHaveLength(2);
	});

	it("drop stops a waiting retry", async () => {
		fetchMock.mockResolvedValue(answer(503, {}));
		askAgent(client, span, "x", "c1");
		await vi.advanceTimersByTimeAsync(0);
		dropAgentWrite("c1");
		await vi.advanceTimersByTimeAsync(60_000);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(getAgentWrites().pending.size).toBe(0);
	});

	it("a span question that gets 502 is still resent", async () => {
		fetchMock
			.mockResolvedValueOnce(answer(502, { error: "Bad gateway" }))
			.mockResolvedValue(answer(200, thread("T1", "x")));
		askAgent(client, span, "x", "c1");
		await vi.advanceTimersByTimeAsync(0);
		expect(getAgentWrites().pending.get("c1")).toMatchObject({
			retrying: true,
		});
		expect(getAgentWrites().pending.get("c1")?.error).toBeUndefined();
		await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0] ?? 0);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		// The pending row goes with the list's notify, a tick after it lands
		// (only that timer: a 0 ms timeout set during a tick is due 1 ms on).
		await vi.advanceTimersToNextTimerAsync();
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(getAgentWrites().pending.size).toBe(0);
	});

	it("a span reply that gets 502 is still resent", async () => {
		client.setQueryData(agentThreadsQuery.queryKey, {
			threads: [thread("T1", "x")],
		});
		fetchMock
			.mockResolvedValueOnce(answer(502, {}))
			.mockResolvedValue(answer(200, thread("T1", "x")));
		replyAgent(client, "T1", "more", "r1");
		await vi.advanceTimersByTimeAsync(0);
		expect(getAgentWrites().pending.get("r1")?.retrying).toBe(true);
		await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0] ?? 0);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("a 502 on a GitHub thread's conversation is shown, never resent by itself", async () => {
		const onThread: AgentThread = {
			...thread("C1", "x"),
			anchor: {
				subject: "thread",
				thread: "RT1",
				path: "src/a.ts",
				commit: "h",
			},
		};
		client.setQueryData(agentThreadsQuery.queryKey, { threads: [onThread] });
		fetchMock.mockImplementation(async () =>
			answer(502, { error: "GitHub couldn't be read" }),
		);
		replyAgent(client, "C1", "fixed?", "r1");
		askAgentOnThread(client, "RT2", "and here?", "o1");
		await vi.advanceTimersByTimeAsync(60_000);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(getAgentWrites().pending.get("r1")).toMatchObject({
			retrying: false,
			error: expect.objectContaining({ message: "GitHub couldn't be read" }),
		});
		expect(getAgentWrites().pending.get("o1")?.error?.message).toBe(
			"GitHub couldn't be read",
		);
	});

	it("askReview opens the review conversation with review: true", async () => {
		const whole: AgentThread = {
			...thread("R1", "all ok?"),
			anchor: { subject: "review" },
		};
		fetchMock.mockResolvedValue(answer(200, whole));
		const view = { target: { patchset: 2 }, from: { branch: true as const } };
		const got = askReview(client, "all ok?", "c1", view);
		await vi.runAllTimersAsync();
		await expect(got).resolves.toEqual(whole);
		expect(bodies()).toEqual([
			{
				url: "/api/agent/threads",
				method: "POST",
				body: { clientId: "c1", text: "all ok?", review: true, view },
			},
		]);
		expect(client.getQueryData(agentThreadsQuery.queryKey)).toEqual({
			threads: [whole],
		});
		expect(getAgentWrites().pending.size).toBe(0);
	});

	it("askReview on 409 (another tab opened it) posts the text once to that conversation, same clientId", async () => {
		const existing: AgentThread = {
			...thread("R0", "first tab"),
			anchor: { subject: "review" },
		};
		const joined: AgentThread = {
			...existing,
			messages: [
				...existing.messages,
				{ id: "m2", by: "human", at: "2026-11-07T10:01:00Z", text: "mine" },
			],
		};
		fetchMock
			.mockResolvedValueOnce(
				answer(409, { error: "There is one already", thread: "R0" }),
			)
			.mockResolvedValue(answer(200, joined));
		const got = askReview(client, "mine", "c2");
		await vi.runAllTimersAsync();
		await expect(got).resolves.toEqual(joined);
		expect(bodies()).toEqual([
			{
				url: "/api/agent/threads",
				method: "POST",
				body: { clientId: "c2", text: "mine", review: true },
			},
			{
				url: "/api/agent/threads/R0/messages",
				method: "POST",
				body: { clientId: "c2", text: "mine" },
			},
		]);
		expect(client.getQueryData(agentThreadsQuery.queryKey)).toEqual({
			threads: [joined],
		});
		expect(getAgentWrites().pending.size).toBe(0);
	});

	it("a chapters and a triage ask go with it: askReview's opening, its 409 resend as a message, and a reply", async () => {
		const existing: AgentThread = {
			...thread("R0", "first tab"),
			anchor: { subject: "review" },
		};
		fetchMock
			.mockResolvedValueOnce(
				answer(409, { error: "There is one already", thread: "R0" }),
			)
			.mockResolvedValueOnce(answer(200, existing))
			.mockResolvedValueOnce(answer(200, existing));
		const asks = {
			chaptersAsk: { revision: "rev-2" },
			triageAsk: { head: "a".repeat(40) },
		};
		const got = askReview(client, "Split.", "c3", undefined, asks);
		await vi.runAllTimersAsync();
		await got;
		replyAgent(client, "R0", "Place.", "c4", undefined, asks);
		await vi.runAllTimersAsync();
		expect(bodies().map((b) => b.body)).toEqual([
			{ clientId: "c3", text: "Split.", review: true, ...asks },
			{ clientId: "c3", text: "Split.", ...asks },
			{ clientId: "c4", text: "Place.", ...asks },
		]);
	});

	it("askReview: a refusal stays on the item and rejects; a second press while out sends nothing", async () => {
		fetchMock.mockResolvedValue(answer(400, { error: "text is too long" }));
		const first = askReview(client, "x", "c1");
		const second = askReview(client, "x", "c1");
		const caught = Promise.allSettled([first, second]);
		await vi.runAllTimersAsync();
		const [a, b] = await caught;
		expect(a.status).toBe("rejected");
		expect(b.status).toBe("rejected");
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(getAgentWrites().pending.get("c1")?.error?.message).toBe(
			"text is too long",
		);
	});

	it("askReview: a 409 that names no conversation is a visible refusal; nothing else is posted", async () => {
		fetchMock.mockResolvedValue(answer(409, { error: "There is one already" }));
		const got = askReview(client, "mine", "c1");
		const settled = got.then(
			() => "resolved",
			(e: unknown) => e,
		);
		await vi.runAllTimersAsync();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const item = getAgentWrites().pending.get("c1");
		expect(item?.retrying).toBe(false);
		expect((item?.error as { status?: number } | undefined)?.status).toBe(409);
		expect(await settled).toBe(item?.error);
	});

	it("askReview: a transient failure on the joining message resends under the same clientId, never a second conversation", async () => {
		const existing: AgentThread = {
			...thread("R0", "first tab"),
			anchor: { subject: "review" },
		};
		fetchMock
			.mockResolvedValueOnce(answer(409, { error: "exists", thread: "R0" }))
			.mockResolvedValueOnce(answer(503, { error: "busy" }))
			.mockResolvedValueOnce(answer(409, { error: "exists", thread: "R0" }))
			.mockResolvedValue(answer(200, existing));
		const got = askReview(client, "mine", "c2");
		await vi.advanceTimersByTimeAsync(0);
		expect(getAgentWrites().pending.get("c2")?.retrying).toBe(true);
		await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0] ?? 0);
		await expect(got).resolves.toEqual(existing);
		const sent = bodies();
		expect(sent.map((b) => b.url)).toEqual([
			"/api/agent/threads",
			"/api/agent/threads/R0/messages",
			"/api/agent/threads",
			"/api/agent/threads/R0/messages",
		]);
		expect(new Set(sent.map((b) => b.body.clientId))).toEqual(new Set(["c2"]));
		// Every open names the review: none is a fresh span or thread open.
		for (const b of sent.filter((x) => x.url === "/api/agent/threads")) {
			expect(b.body).toEqual({ clientId: "c2", text: "mine", review: true });
		}
		expect(client.getQueryData(agentThreadsQuery.queryKey)).toEqual({
			threads: [existing],
		});
		// The pending row goes with the list's notify, a tick after it lands
		// (only that timer: a 0 ms timeout set during a tick is due 1 ms on).
		await vi.advanceTimersToNextTimerAsync();
		expect(fetchMock).toHaveBeenCalledTimes(4);
		expect(getAgentWrites().pending.size).toBe(0);
	});
});
