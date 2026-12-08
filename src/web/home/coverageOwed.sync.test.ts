import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RepoHome } from "../../shared/home";
import type { SessionInfo } from "../../shared/types";
import { bindReview, sessionQuery } from "../api";
import { RETRY_DELAYS_MS, STALL_ATTEMPTS } from "../files/stateSync";
import { stateSyncFor } from "../files/useSetStates";
import { coverageOwedFor } from "./coverageOwed";
import { repoKey } from "./homeApi";

/**
 * The tracker as the page feeds it (CAR-409): through stateSyncFor's
 * hooks, on each way a save can end. Whatever the save's outcome, Home's
 * cell ends settled after a read, or shows why it can't: never a spinner
 * left to turn.
 */

const REPO = "acme/widget";

const VIEW = { revision: "r1", patchset: 1, files: [], progress: {} };

const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

/** A page bound to review r1 of acme/widget#7, with Home on screen. */
function page(states: () => Response) {
	bindReview("r1");
	const posts: string[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string) => {
			posts.push(url);
			return states();
		}),
	);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
	});
	client.setQueryData(sessionQuery.queryKey, {
		pr: { owner: "acme", repo: "widget", number: 7, title: "", url: "" },
	} as SessionInfo);
	let reads = 0;
	let answer: (() => void) | undefined;
	const observer = new QueryObserver(client, {
		queryKey: repoKey(REPO),
		queryFn: () =>
			new Promise<RepoHome>((resolve) => {
				reads++;
				answer = () => resolve({ rows: [] } as unknown as RepoHome);
			}),
	});
	const stop = observer.subscribe(() => {});
	const sync = stateSyncFor(client);
	const tracker = coverageOwedFor(client);
	return {
		sync,
		tracker,
		posts: () => posts.length,
		reads: () => reads,
		answerRead: () => answer?.(),
		stop,
		mark: () =>
			sync
				.apply("r1", "a.ts", [{ key: "k1", state: "reviewed" }])
				.catch(() => {}),
	};
}

const flush = () => vi.advanceTimersByTimeAsync(0);

describe("coverageOwed through the page's StateSync (CAR-409)", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("a stored save: loading, then settled by Home's read after it", async () => {
		vi.useFakeTimers();
		const p = page(() => json(200, VIEW));
		// Home's first read, before the mark, answered.
		await flush();
		p.answerRead();
		await flush();
		void p.mark();
		expect(p.tracker.get()?.state).toBe("loading");
		await flush();
		expect(p.posts()).toBe(1);
		// Landed: Home reads again at once, and stays loading until it answers.
		expect(p.reads()).toBe(2);
		expect(p.tracker.get()?.state).toBe("loading");
		p.answerRead();
		await flush();
		expect(p.tracker.get()).toBeNull();
		p.stop();
	});

	it("a refused save (400): Home reads what the server holds, and settles", async () => {
		vi.useFakeTimers();
		const p = page(() => json(400, { error: "bad change" }));
		await flush();
		p.answerRead();
		await flush();
		void p.mark();
		await flush();
		expect(p.sync.getState().rejected.size).toBe(1);
		expect(p.reads()).toBe(2);
		p.answerRead();
		await flush();
		expect(p.tracker.get()).toBeNull();
		p.stop();
	});

	it("a stale save (409): Home reads again, and settles", async () => {
		vi.useFakeTimers();
		const p = page(() => json(409, { error: "stale" }));
		await flush();
		p.answerRead();
		await flush();
		void p.mark();
		await flush();
		expect(p.sync.getState().stale).not.toBeNull();
		expect(p.reads()).toBe(2);
		p.answerRead();
		await flush();
		expect(p.tracker.get()).toBeNull();
		p.stop();
	});

	it("a save failing over and over shows as unsaved while it retries, then settles once stored", async () => {
		vi.useFakeTimers();
		let down = true;
		const p = page(() =>
			down ? json(503, { error: "busy" }) : json(200, VIEW),
		);
		await flush();
		p.answerRead();
		await flush();
		void p.mark();
		await flush();
		expect(p.posts()).toBe(1);
		expect(p.tracker.get()?.state).toBe("loading");
		for (let i = 1; i < STALL_ATTEMPTS; i++) {
			await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[i - 1] ?? 0);
		}
		expect(p.posts()).toBe(STALL_ATTEMPTS);
		expect(p.sync.getState().stalled).not.toBeNull();
		expect(p.tracker.get()?.state).toBe("unsaved");
		// No landing yet: Home read nothing more.
		expect(p.reads()).toBe(1);
		down = false;
		await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[STALL_ATTEMPTS - 1] ?? 0);
		expect(p.posts()).toBe(STALL_ATTEMPTS + 1);
		expect(p.tracker.get()?.state).toBe("loading");
		expect(p.reads()).toBe(2);
		p.answerRead();
		await flush();
		expect(p.tracker.get()).toBeNull();
		p.stop();
	});
});
