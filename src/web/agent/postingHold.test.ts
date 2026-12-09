import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentMessage, AgentThread } from "../../shared/agent";
import { agentThreadsQuery, withThread } from "./api";
import {
	holdWhilePosting,
	isHeldWhilePosting,
	keepHeld,
	resetPostingHolds,
} from "./postingHold";

const H = "1".repeat(40);

const asked = (id: string, messages: AgentMessage[] = []): AgentThread => ({
	id,
	anchor: {
		subject: "line",
		path: "a.ts",
		commit: H,
		side: "RIGHT",
		line: 3,
		startSide: "RIGHT",
		startLine: 3,
	},
	openedBy: "human",
	at: "2026-12-07T10:00:00Z",
	messages,
	resolved: false,
	waiting: false,
	unread: false,
});

/** As the server reads it once the post's thread holds it (CAR-236). */
const joined = (id: string, messages: AgentMessage[] = []): AgentThread => {
	const a = asked(id, messages);
	return {
		...a,
		anchor: { subject: "thread", thread: "T1", path: "a.ts", commit: H },
		joined: {
			thread: "T1",
			asked: a.anchor as Exclude<AgentThread["anchor"], { subject: "review" }>,
		},
	};
};

/** As the server reads it when its own read lacks the new thread yet. */
const orphaned = (id: string, messages: AgentMessage[] = []): AgentThread => ({
	...asked(id, messages),
	orphaned: true,
});

const msg = (id: string, more: Partial<AgentMessage> = {}): AgentMessage => ({
	id,
	by: "ai",
	at: "2026-12-07T10:01:00Z",
	text: id,
	...more,
});

afterEach(() => resetPostingHolds());

describe("keepHeld", () => {
	it("a held conversation stays placed as the page had it; the rest of it, and the others, come in as read", () => {
		const release = holdWhilePosting("c1");
		const old = { threads: [asked("c1"), asked("c2")] };
		const next = {
			threads: [
				{ ...joined("c1", [msg("m1")]), unread: true, waiting: true },
				joined("c2"),
			],
		};
		const kept = keepHeld(old, next) as typeof old;
		expect(kept.threads[0]).toEqual({
			...asked("c1", [msg("m1")]),
			unread: true,
			waiting: true,
		});
		expect(kept.threads[1]).toBe(next.threads[1]);
		release();
		expect(keepHeld(old, next)).toBe(next);
	});

	it("an orphan read (the server's read lacks the new thread) keeps the page's placement too", () => {
		const release = holdWhilePosting("c1");
		const kept = keepHeld(
			{ threads: [asked("c1")] },
			{ threads: [orphaned("c1")] },
		) as { threads: AgentThread[] };
		expect(kept.threads[0]?.orphaned).toBeUndefined();
		release();
	});

	it("one the page didn't have comes in as read; nothing held: the read as it is", () => {
		const next = { threads: [joined("c1")] };
		expect(keepHeld(undefined, next)).toBe(next);
		const release = holdWhilePosting("c1");
		expect(keepHeld({ threads: [] }, next)).toEqual(next);
		release();
	});

	it("two posts of one conversation: held until both let go; a release twice counts once", () => {
		const a = holdWhilePosting("c1");
		const b = holdWhilePosting("c1");
		a();
		a();
		expect(isHeldWhilePosting("c1")).toBe(true);
		b();
		expect(isHeldWhilePosting("c1")).toBe(false);
	});
});

describe("the agent threads query while a post is out", () => {
	/** The cache as the page shows it, after structural sharing. */
	const shown = (client: QueryClient, id = "c1") =>
		client
			.getQueryData(agentThreadsQuery.queryKey)
			?.threads.find((t) => t.id === id);
	const read = async (client: QueryClient, threads: AgentThread[]) => {
		await client.fetchQuery({
			...agentThreadsQuery,
			queryFn: () => Promise.resolve({ threads }),
			staleTime: 0,
		});
	};
	const setUp = async () => {
		const client = new QueryClient();
		await read(client, [asked("c1", [msg("m1")])]);
		return client;
	};

	it("a read joined to a thread the page doesn't list yet: the card stays on its lines; after it, the read lands", async () => {
		const client = await setUp();
		const release = holdWhilePosting("c1");
		await read(client, [joined("c1", [msg("m1")])]);
		expect(shown(client)?.anchor.subject).toBe("line");
		release();
		await read(client, [joined("c1", [msg("m1")])]);
		expect(shown(client)?.anchor.subject).toBe("thread");
		client.clear();
	});

	it("an agent message streamed in meanwhile shows", async () => {
		const client = await setUp();
		const release = holdWhilePosting("c1");
		await read(client, [joined("c1", [msg("m1"), msg("m2")])]);
		expect(shown(client)?.messages.map((m) => m.id)).toEqual(["m1", "m2"]);
		expect(shown(client)?.anchor.subject).toBe("line");
		release();
		client.clear();
	});

	it("the reviewer's follow-up, written by the page meanwhile, shows", () => {
		const client = new QueryClient();
		client.setQueryData(agentThreadsQuery.queryKey, {
			threads: [asked("c1", [msg("m1")])],
		});
		const release = holdWhilePosting("c1");
		const followUp = msg("h2", { by: "human", text: "And v3?" });
		client.setQueryData(agentThreadsQuery.queryKey, (list) =>
			withThread(list, asked("c1", [msg("m1"), followUp])),
		);
		expect(shown(client)?.messages.at(-1)).toEqual(followUp);
		release();
		client.clear();
	});

	it("a suggested comment's Posted record, written meanwhile, shows", () => {
		const client = new QueryClient();
		client.setQueryData(agentThreadsQuery.queryKey, {
			threads: [asked("c1", [msg("m1")])],
		});
		const release = holdWhilePosting("c1");
		const posted = [
			{ block: 0, url: "https://x/1", at: "2026-12-07T10:02:00Z", text: "Hm" },
		];
		// The record's answer, joined to the thread it started (CAR-236).
		client.setQueryData(agentThreadsQuery.queryKey, (list) =>
			withThread(list, joined("c1", [msg("m1", { posted })])),
		);
		expect(shown(client)?.messages[0]?.posted).toEqual(posted);
		release();
		client.clear();
	});
});
