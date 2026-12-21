// @vitest-environment jsdom
import {
	focusManager,
	onlineManager,
	QueryObserver,
} from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ApiError,
	REREVIEW_POLL_MS,
	rereviewError,
	rereviewQuery,
	resetRereviewRuns,
} from "./api";
import { newQueryClient } from "./queryClient";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
	resetRereviewRuns();
	focusManager.setFocused(undefined);
	onlineManager.setOnline(true);
});

const answer = { from: 1, toRevision: "r2", files: [], threads: [] };

/**
 * The server as it is (Session.rereview): an ask with no job starts one
 * (`pending`); the job fails `runMs` later; its error is answered once,
 * and the next ask starts it anew. Once `healed`, a job started answers.
 */
function server(runMs: number) {
	let job: { doneAt: number; fails: boolean } | null = null;
	const seen = { asks: 0, jobs: 0, healed: false };
	const fetch = vi.fn(async () => {
		seen.asks++;
		const now = Date.now();
		if (!job) {
			seen.jobs++;
			job = { doneAt: now + runMs, fails: !seen.healed };
			return Response.json({ pending: true });
		}
		if (now < job.doneAt) return Response.json({ pending: true });
		if (job.fails) {
			job = null;
			return Response.json({ error: "git failed" }, { status: 500 });
		}
		return Response.json(answer);
	});
	return { fetch, seen };
}

/** Each comparison its own key: the failures in a row are kept by key. */
let next = 100;

function observe(fetch: typeof globalThis.fetch) {
	vi.useFakeTimers();
	vi.stubGlobal("fetch", fetch);
	// The app's client (no refetch on focus by default), as production.
	const client = newQueryClient();
	// As QueryClientProvider does: focus and reconnect reach the queries.
	client.mount();
	const from = next++;
	const to = { patchset: from + 1 };
	const query = rereviewQuery(from, to);
	let observer = new QueryObserver(client, query);
	const log: {
		at: number;
		status: string;
		error: boolean;
		pending: boolean;
	}[] = [];
	const start = Date.now();
	const watch = () =>
		observer.subscribe((r) =>
			log.push({
				at: Date.now() - start,
				status: r.status,
				error: rereviewError(from, to, r) !== null,
				pending: r.data !== undefined && "pending" in r.data,
			}),
		);
	let off = watch();
	return {
		log,
		client,
		from,
		to,
		queryKey: query.queryKey,
		result: () => observer.getCurrentResult(),
		failure: () => rereviewError(from, to, observer.getCurrentResult()),
		/** The reader leaves the comparison. */
		leave: () => off(),
		/** A reader comes to it again. */
		comeBack: () => {
			observer = new QueryObserver(client, query);
			off = watch();
		},
		done: () => {
			off();
			client.clear();
			client.unmount();
		},
	};
}

describe("the comparison poll after a failure (CAR-504)", () => {
	it("an engine that keeps failing is restarted with backoff, never every 2 s, and the failure stays shown between restarts", async () => {
		const { fetch, seen } = server(1500);
		const o = observe(fetch);
		try {
			await vi.advanceTimersByTimeAsync(120_000);
			const firstError = o.log.findIndex((l) => l.error);
			expect(firstError).toBeGreaterThan(-1);
			// Failed within seconds: the first job's error is answered at once.
			expect(o.log[firstError]?.at).toBeLessThan(5_000);
			// From the first failure on, never back to "still computing": the
			// restarted job's pending answers keep the failure.
			const after = o.log.slice(firstError);
			expect(after.filter((l) => !l.error)).toEqual([]);
			expect(o.result().status).toBe("error");
			// Bounded: without the backoff, a job every 4 s (30 in two
			// minutes); with it (1 s, 2 s, 4 s … 30 s, plus the 2 s poll of a
			// restarted job), a handful.
			expect(seen.jobs).toBeLessThanOrEqual(10);
		} finally {
			o.done();
		}
	});

	it("waits 1 s, 2 s, 4 s … up to 30 s after each failure in a row, and asks a restarted job every 2 s", async () => {
		const asks: number[] = [];
		const o = observe(
			vi.fn(async () => {
				asks.push(Date.now());
				return Response.json({ error: "down" }, { status: 500 });
			}),
		);
		try {
			await vi.advanceTimersByTimeAsync(100_000);
			const gaps = asks.slice(1).map((t, i) => t - (asks[i] as number));
			expect(gaps.slice(0, 7)).toEqual([
				1000, 2000, 4000, 8000, 16000, 30000, 30000,
			]);
			expect(REREVIEW_POLL_MS).toBe(2000);
		} finally {
			o.done();
		}
	});

	it("a first ask that fails (no data yet) still reads as failed while it is asked again, and clears once the engine answers", async () => {
		let failing = true;
		let open: (r: Response) => void = () => {};
		let held = false;
		const o = observe(
			vi.fn(async () => {
				if (held) return new Promise<Response>((r) => (open = r));
				return failing
					? Response.json({ error: "down" }, { status: 500 })
					: Response.json(answer);
			}),
		);
		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(o.result().status).toBe("error");
			// The next ask is out: the query itself drops its error (no data
			// to stand on); the failure is still what the comparison is at.
			held = true;
			await vi.advanceTimersByTimeAsync(1000);
			expect(o.result().isFetching).toBe(true);
			expect(o.failure()).toBeInstanceOf(ApiError);
			failing = false;
			held = false;
			open(Response.json(answer));
			await vi.advanceTimersByTimeAsync(0);
			expect(o.result().status).toBe("success");
			expect(o.result().data).toEqual(answer);
			expect(o.failure()).toBeNull();
		} finally {
			o.done();
		}
	});

	it("once the engine answers after failures, the answer shows and nothing is asked again", async () => {
		const { fetch, seen } = server(1500);
		const o = observe(fetch);
		try {
			await vi.advanceTimersByTimeAsync(10_000);
			expect(o.result().status).toBe("error");
			seen.healed = true;
			await vi.advanceTimersByTimeAsync(60_000);
			expect(o.result().status).toBe("success");
			expect(o.result().data).toEqual(answer);
			const asks = seen.asks;
			await vi.advanceTimersByTimeAsync(120_000);
			expect(seen.asks).toBe(asks);
		} finally {
			o.done();
		}
	});

	it("a refusal (a 4xx) is never asked again", async () => {
		const fetch = vi.fn(async () =>
			Response.json({ error: "No patch set 9" }, { status: 404 }),
		);
		const o = observe(fetch);
		try {
			await vi.advanceTimersByTimeAsync(120_000);
			expect(fetch).toHaveBeenCalledTimes(1);
			expect(o.result().status).toBe("error");
		} finally {
			o.done();
		}
	});
	it("while failed, asks again at once when the window gets focus or the network is back", async () => {
		const fetch = vi.fn(async () =>
			Response.json({ error: "down" }, { status: 500 }),
		);
		const o = observe(fetch);
		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(fetch).toHaveBeenCalledTimes(1);
			// A second failure in a row: the next ask by itself is 2 s away.
			await vi.advanceTimersByTimeAsync(1000);
			expect(fetch).toHaveBeenCalledTimes(2);
			focusManager.setFocused(false);
			focusManager.setFocused(true);
			await vi.advanceTimersByTimeAsync(0);
			expect(fetch).toHaveBeenCalledTimes(3);
			onlineManager.setOnline(false);
			onlineManager.setOnline(true);
			await vi.advanceTimersByTimeAsync(0);
			expect(fetch).toHaveBeenCalledTimes(4);
			expect(o.result().status).toBe("error");
		} finally {
			o.done();
		}
	});

	it("an answer in is never asked again on focus", async () => {
		const fetch = vi.fn(async () => Response.json(answer));
		const o = observe(fetch);
		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(o.result().status).toBe("success");
			focusManager.setFocused(false);
			focusManager.setFocused(true);
			await vi.advanceTimersByTimeAsync(0);
			expect(fetch).toHaveBeenCalledTimes(1);
		} finally {
			o.done();
		}
	});

	it("a comparison left while failing and come back to reads as loading while its job computes, never the old failure (principle 8)", async () => {
		let reply: "fail" | "pending" | "hold" = "fail";
		let open: (r: Response) => void = () => {};
		const o = observe(
			vi.fn(async () => {
				if (reply === "hold")
					return new Promise<Response>((r) => {
						open = r;
					});
				return reply === "fail"
					? Response.json({ error: "down" }, { status: 500 })
					: Response.json({ pending: true });
			}),
		);
		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(o.failure()).not.toBeNull();
			o.leave();
			await vi.advanceTimersByTimeAsync(0);
			// Come back: the ask is out, then the engine is computing.
			reply = "hold";
			o.comeBack();
			await vi.advanceTimersByTimeAsync(0);
			expect(o.result().isFetching).toBe(true);
			expect(o.result().status).toBe("pending");
			expect(o.failure()).toBeNull();
			open(Response.json({ pending: true }));
			await vi.advanceTimersByTimeAsync(0);
			expect(o.result().data).toEqual({ pending: true });
			expect(o.failure()).toBeNull();
		} finally {
			o.done();
		}
	});

	it("after an answer, a fresh job (the carries asked again) reads as loading, never as the failure before it", async () => {
		let reply: "fail" | "answer" | "pending" = "fail";
		const o = observe(
			vi.fn(async () =>
				reply === "fail"
					? Response.json({ error: "down" }, { status: 500 })
					: Response.json(reply === "answer" ? answer : { pending: true }),
			),
		);
		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(o.failure()).not.toBeNull();
			reply = "answer";
			await vi.advanceTimersByTimeAsync(1000);
			expect(o.result().data).toEqual(answer);
			// A mark asks again; the engine computes the new carries.
			reply = "pending";
			await o.client.invalidateQueries({ queryKey: o.queryKey });
			await vi.advanceTimersByTimeAsync(0);
			expect(o.result().data).toEqual({ pending: true });
			expect(o.failure()).toBeNull();
		} finally {
			o.done();
		}
	});
	it("an ask left out from before (cancelled, its fetch not) that fails after a newer answer leaves no failure behind", async () => {
		const asks: ((r: Response) => void)[] = [];
		const o = observe(
			vi.fn(
				() =>
					new Promise<Response>((r) => {
						asks.push(r);
					}),
			),
		);
		try {
			await vi.advanceTimersByTimeAsync(0);
			asks[0]?.(Response.json(answer));
			await vi.advanceTimersByTimeAsync(0);
			expect(o.result().data).toEqual(answer);
			// A mark asks again (A); another mark asks again (B), A cancelled.
			void o.client.invalidateQueries({ queryKey: o.queryKey });
			await vi.advanceTimersByTimeAsync(0);
			void o.client.invalidateQueries({ queryKey: o.queryKey });
			await vi.advanceTimersByTimeAsync(0);
			expect(asks).toHaveLength(3);
			asks[2]?.(Response.json(answer));
			await vi.advanceTimersByTimeAsync(0);
			asks[1]?.(Response.json({ error: "down" }, { status: 500 }));
			await vi.advanceTimersByTimeAsync(0);
			expect(o.result().data).toEqual(answer);
			// The next ask out reads as loading, never A's failure.
			expect(
				rereviewError(o.from, o.to, { error: null, isFetching: true }),
			).toBeNull();
		} finally {
			o.done();
		}
	});
});
