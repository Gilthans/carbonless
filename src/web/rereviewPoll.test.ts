// @vitest-environment jsdom
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ApiError,
	REREVIEW_POLL_MS,
	rereviewFailure,
	rereviewQuery,
} from "./api";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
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
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const from = next++;
	const query = rereviewQuery(from, { patchset: from + 1 });
	const observer = new QueryObserver(client, query);
	const log: {
		at: number;
		status: string;
		error: boolean;
		pending: boolean;
	}[] = [];
	const start = Date.now();
	const off = observer.subscribe((r) =>
		log.push({
			at: Date.now() - start,
			status: r.status,
			error: r.error !== null,
			pending: r.data !== undefined && "pending" in r.data,
		}),
	);
	return {
		log,
		result: () => observer.getCurrentResult(),
		failure: () => rereviewFailure(from, { patchset: from + 1 }),
		done: () => {
			off();
			client.clear();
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
});
