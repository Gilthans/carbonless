import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentThread } from "../../shared/agent";
import { agentThreadsQuery } from "./api";
import {
	holdWhilePosting,
	isHeldWhilePosting,
	keepHeld,
	resetPostingHolds,
} from "./postingHold";

const H = "1".repeat(40);

const asked = (id: string): AgentThread => ({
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
	messages: [],
	resolved: false,
	waiting: false,
	unread: false,
});

/** As the server reads it once the post's thread holds it (CAR-236). */
const joined = (id: string): AgentThread => {
	const a = asked(id);
	return {
		...a,
		anchor: { subject: "thread", thread: "T1", path: "a.ts", commit: H },
		joined: {
			thread: "T1",
			asked: a.anchor as Exclude<AgentThread["anchor"], { subject: "review" }>,
		},
	};
};

afterEach(() => resetPostingHolds());

describe("keepHeld", () => {
	it("keeps a held conversation as the page had it; the others come in as read", () => {
		const release = holdWhilePosting("c1");
		const old = { threads: [asked("c1"), asked("c2")] };
		const next = { threads: [joined("c1"), joined("c2")] };
		const kept = keepHeld(old, next) as typeof old;
		expect(kept.threads[0]).toBe(old.threads[0]);
		expect(kept.threads[1]).toBe(next.threads[1]);
		release();
		expect(keepHeld(old, next)).toBe(next);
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

describe("the agent threads query", () => {
	it("a read while a post is out leaves the held conversation as it was; after it, the read lands", async () => {
		const client = new QueryClient();
		// What the page shows: the cache, as structural sharing left it.
		const read = async (threads: AgentThread[]) => {
			await client.fetchQuery({
				...agentThreadsQuery,
				queryFn: () => Promise.resolve({ threads }),
				staleTime: 0,
			});
			return client.getQueryData(agentThreadsQuery.queryKey) ?? { threads: [] };
		};
		await read([asked("c1"), asked("c2")]);
		const release = holdWhilePosting("c1");
		const during = await read([joined("c1"), joined("c2")]);
		expect(during.threads.map((t) => t.anchor.subject)).toEqual([
			"line",
			"thread",
		]);
		// The post's own write (addThread) lands once it lets go.
		release();
		const after = await read([joined("c1"), joined("c2")]);
		expect(after.threads.map((t) => t.anchor.subject)).toEqual([
			"thread",
			"thread",
		]);
		client.clear();
	});
});
