// @vitest-environment jsdom
import type { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type FileHunks,
	type FileView,
	HUNKS_BATCH,
	type HunksBatch,
} from "../../../shared/types";
import { ApiError, HUNKS_KEPT_MS, hunksQuery } from "../../api";
import { newQueryClient } from "../../queryClient";
import {
	acquirePrefetcher,
	HUNKS_IN_FLIGHT,
	HunksPrefetcher,
	prefetchOrder,
} from "./hunksPrefetch";

const hunks = (tag: string) => ({ tag }) as unknown as FileHunks;
const nums = (from: number, n: number) =>
	Array.from({ length: n }, (_, i) => from + i);

interface Call {
	indexes: readonly number[];
	resolve: (answer: HunksBatch) => void;
	reject: (error: unknown) => void;
}

let client: QueryClient;
let calls: Call[];
const fetchBatch = vi.fn(
	(_revision: string, indexes: readonly number[]) =>
		new Promise<HunksBatch>((resolve, reject) => {
			calls.push({ indexes, resolve, reject });
		}),
);
const prefetcher = () => new HunksPrefetcher(client, "r", fetchBatch);
/** Lets the prefetcher's awaits after a settled promise run. */
const settle = () => new Promise<void>((r) => queueMicrotask(r));
const flushAll = async () => {
	for (let i = 0; i < 5; i++) await settle();
};

beforeEach(() => {
	client = newQueryClient();
	calls = [];
	fetchBatch.mockClear();
});

describe("prefetchOrder", () => {
	const file = (index: number, extra: Partial<FileView> = {}) =>
		({ index, binary: false, submodule: false, ...extra }) as FileView;
	const files = [file(5), file(2), file(8, { binary: true }), file(1), file(9)];

	it("orders files outward from the open one, leaving binary and submodule files out", () => {
		expect(prefetchOrder(files, 8)).toEqual([1, 2, 9, 5]);
		expect(prefetchOrder(files, null)).toEqual([5, 2, 1, 9]);
		expect(
			prefetchOrder([file(0), file(1, { submodule: true }), file(2)], null),
		).toEqual([0, 2]);
	});
});

describe("HunksPrefetcher", () => {
	it("sends HUNKS_BATCH files a request, two requests at a time, in the order queued", async () => {
		const p = prefetcher();
		p.queue(nums(0, 60));
		expect(HUNKS_IN_FLIGHT).toBe(2);
		expect(calls.map((c) => c.indexes)).toEqual([
			nums(0, HUNKS_BATCH),
			nums(25, 25),
		]);
		expect(p.snapshot().pending).toBe(60);
		calls[0]?.resolve({ files: [] });
		await flushAll();
		expect(calls).toHaveLength(3);
		expect(calls[2]?.indexes).toEqual(nums(50, 10));
		expect(p.snapshot().pending).toBe(35);
		calls[1]?.resolve({ files: [] });
		await flushAll();
		expect(calls).toHaveLength(3);
		expect(p.snapshot().pending).toBe(10);
		calls[2]?.resolve({ files: [] });
		await flushAll();
		expect(p.snapshot().pending).toBe(0);
	});

	it("puts each answer in the file's own hunksQuery entry and skips cached or fetching files", async () => {
		client.setQueryData(hunksQuery("r", 3).queryKey, hunks("cached"));
		void client.fetchQuery({
			...hunksQuery("r", 4),
			queryFn: () => new Promise<FileHunks>(() => {}),
		});
		const p = prefetcher();
		p.queue([3, 4, 5, 5]);
		expect(calls.map((c) => c.indexes)).toEqual([[5]]);
		const h = hunks("five");
		calls[0]?.resolve({ files: [{ index: 5, hunks: h }] });
		await flushAll();
		expect(client.getQueryData(hunksQuery("r", 5).queryKey)).toBe(h);
		expect(p.snapshot()).toEqual({ pending: 0, failed: [] });
	});

	it("a failed request marks its files, a per-file error marks that file, and retry asks again", async () => {
		const p = prefetcher();
		p.queue([1, 2]);
		calls[0]?.reject(new Error("down"));
		await flushAll();
		expect(p.snapshot().failed).toEqual([1, 2]);
		expect(p.snapshot().pending).toBe(0);

		p.queue([7, 8]);
		const h = hunks("eight");
		calls[1]?.resolve({
			files: [
				{ index: 7, error: "boom" },
				{ index: 8, hunks: h },
			],
		});
		await flushAll();
		expect(p.snapshot().failed).toEqual([1, 2, 7]);
		expect(client.getQueryData(hunksQuery("r", 8).queryKey)).toBe(h);

		p.retry();
		expect(p.snapshot().failed).toEqual([]);
		expect(calls).toHaveLength(3);
		expect(calls[2]?.indexes).toEqual([1, 2, 7]);
		expect(p.snapshot().pending).toBe(3);
	});

	it("a file the answer leaves out is failed", async () => {
		const p = prefetcher();
		p.queue([1, 2]);
		calls[0]?.resolve({ files: [{ index: 1, hunks: hunks("one") }] });
		await flushAll();
		expect(p.snapshot()).toEqual({ pending: 0, failed: [2] });
	});

	it("a 409 keeps its files pending, asks for nothing more and tells onStale once", async () => {
		// The page's read of the review, still out.
		const onStale = vi.fn(() => new Promise<boolean>(() => {}));
		const p = new HunksPrefetcher(client, "r", fetchBatch, onStale);
		// Three batches: two out, one waiting its turn.
		p.queue(nums(0, HUNKS_BATCH * 3));
		expect(calls).toHaveLength(2);
		calls[0]?.reject(new ApiError(409, "stale"));
		await flushAll();
		expect(onStale).toHaveBeenCalledTimes(1);
		// The stale revision's files are neither searched nor failed: pending.
		expect(p.snapshot().failed).toEqual([]);
		expect(p.snapshot().pending).toBe(HUNKS_BATCH * 3);
		// The waiting batch isn't sent to a revision known to be stale.
		expect(calls).toHaveLength(2);
		calls[1]?.reject(new ApiError(409, "stale"));
		await flushAll();
		expect(onStale).toHaveBeenCalledTimes(1);
		expect(p.snapshot().pending).toBe(HUNKS_BATCH * 3);
		expect(calls).toHaveLength(2);
	});

	const answerAll = (call: Call | undefined) =>
		call?.resolve({
			files: call.indexes.map((index) => ({
				index,
				hunks: hunks(String(index)),
			})),
		});

	it("after a 409, when the review comes back on the same revision (its session replaced: the re-read built it again, CAR-489), the held files are asked once more, first, and land", async () => {
		const onStale = vi.fn(() => Promise.resolve(false));
		const p = new HunksPrefetcher(client, "r", fetchBatch, onStale);
		p.queue(nums(0, HUNKS_BATCH * 3));
		calls[0]?.reject(new ApiError(409, "stale"));
		await flushAll();
		expect(onStale).toHaveBeenCalledTimes(1);
		expect(p.snapshot()).toEqual({ pending: HUNKS_BATCH * 3, failed: [] });
		// The held batch goes first, before the one waiting its turn.
		expect(calls).toHaveLength(3);
		expect(calls[2]?.indexes).toEqual(nums(0, HUNKS_BATCH));
		answerAll(calls[1]);
		answerAll(calls[2]);
		await flushAll();
		expect(calls).toHaveLength(4);
		expect(calls[3]?.indexes).toEqual(nums(HUNKS_BATCH * 2, HUNKS_BATCH));
		answerAll(calls[3]);
		await flushAll();
		expect(p.snapshot()).toEqual({ pending: 0, failed: [] });
	});

	it("a 409 again on the files asked once more, the review still on the same revision: they and the queue fail, never an endless loop", async () => {
		const onStale = vi.fn(() => Promise.resolve(false));
		const p = new HunksPrefetcher(client, "r", fetchBatch, onStale);
		p.queue(nums(0, HUNKS_BATCH * 3));
		calls[0]?.reject(new ApiError(409, "stale"));
		await flushAll();
		calls[2]?.reject(new ApiError(409, "stale"));
		await flushAll();
		expect(onStale).toHaveBeenCalledTimes(2);
		expect(p.snapshot().failed).toEqual(
			nums(0, HUNKS_BATCH).concat(nums(HUNKS_BATCH * 2, HUNKS_BATCH)),
		);
		expect(calls).toHaveLength(3);
		// An answer in between starts the next 409 afresh: asked once more.
		answerAll(calls[1]);
		await flushAll();
		p.retry();
		calls[3]?.reject(new ApiError(409, "stale"));
		await flushAll();
		expect(onStale).toHaveBeenCalledTimes(3);
		expect(p.snapshot().failed).toEqual([]);
		expect(calls.at(-1)?.indexes).toEqual(calls[3]?.indexes);
	});

	it.each([
		["the review can't be read again", () => Promise.reject(new Error("down"))],
	])(
		"after a 409, when %s, its files and the queue fail (no endless spinner), and Retry sends again",
		async (_, answer) => {
			const onStale = vi.fn(answer);
			const p = new HunksPrefetcher(client, "r", fetchBatch, onStale);
			p.queue(nums(0, HUNKS_BATCH * 3));
			calls[0]?.reject(new ApiError(409, "stale"));
			await flushAll();
			expect(onStale).toHaveBeenCalledTimes(1);
			expect(p.snapshot().failed).toEqual(
				nums(0, HUNKS_BATCH).concat(nums(HUNKS_BATCH * 2, HUNKS_BATCH)),
			);
			// The batch still out answers in its own time.
			expect(p.snapshot().pending).toBe(HUNKS_BATCH);
			calls[1]?.resolve({
				files: nums(HUNKS_BATCH, HUNKS_BATCH).map((index) => ({
					index,
					hunks: hunks(String(index)),
				})),
			});
			await flushAll();
			expect(p.snapshot().pending).toBe(0);
			expect(p.snapshot().failed).toHaveLength(HUNKS_BATCH * 2);
			p.retry();
			expect(calls).toHaveLength(4);
			expect(p.snapshot()).toEqual({ pending: HUNKS_BATCH * 2, failed: [] });
			// Stale again: the page is asked again.
			calls[2]?.reject(new ApiError(409, "stale"));
			await flushAll();
			expect(onStale).toHaveBeenCalledTimes(2);
		},
	);

	it("subscribers are told on each change; stop drops the queue but keeps an answer in flight", async () => {
		const p = prefetcher();
		const onChange = vi.fn();
		p.subscribe(onChange);
		p.queue(nums(0, 80));
		expect(onChange).toHaveBeenCalledTimes(1);
		p.stop();
		expect(onChange).toHaveBeenCalledTimes(2);
		expect(p.snapshot().pending).toBe(0);
		const h = hunks("zero");
		calls[0]?.resolve({ files: [{ index: 0, hunks: h }] });
		await flushAll();
		expect(calls).toHaveLength(2);
		expect(client.getQueryData(hunksQuery("r", 0).queryKey)).toBe(h);
	});

	it("an answer's entry is kept HUNKS_KEPT_MS, like a query's own", async () => {
		const p = prefetcher();
		p.queue([5]);
		calls[0]?.resolve({ files: [{ index: 5, hunks: hunks("five") }] });
		await flushAll();
		expect(
			client.getQueryCache().find({ queryKey: hunksQuery("r", 5).queryKey })
				?.gcTime,
		).toBe(HUNKS_KEPT_MS);
	});

	it("a failed file is not asked for again by queue, only by retry, and leaves failed once answered", async () => {
		const p = prefetcher();
		p.queue([1]);
		calls[0]?.reject(new Error("down"));
		await flushAll();
		p.queue([1]);
		expect(calls).toHaveLength(1);
		expect(p.snapshot().failed).toEqual([1]);
		p.retry();
		expect(calls).toHaveLength(2);
		calls[1]?.resolve({ files: [{ index: 1, hunks: hunks("one") }] });
		await flushAll();
		expect(p.snapshot().failed).toEqual([]);
	});

	it("a queued file whose own fetch started while it waited is dropped", async () => {
		const p = prefetcher();
		p.queue(nums(0, 51));
		expect(calls).toHaveLength(2);
		void client.fetchQuery({
			...hunksQuery("r", 50),
			queryFn: () => new Promise<FileHunks>(() => {}),
		});
		calls[0]?.resolve({ files: [] });
		await flushAll();
		expect(calls).toHaveLength(2);
		expect(p.snapshot().pending).toBe(25);
	});

	it("retry after stop changes nothing", async () => {
		const p = prefetcher();
		p.queue([1]);
		calls[0]?.reject(new Error("down"));
		await flushAll();
		p.stop();
		const onChange = vi.fn();
		p.subscribe(onChange);
		p.retry();
		expect(onChange).not.toHaveBeenCalled();
		expect(p.snapshot().failed).toEqual([1]);
	});
});

describe("acquirePrefetcher (one per comparison, shared: CAR-382)", () => {
	const acquire = (revision = "r", from?: number) =>
		acquirePrefetcher(client, revision, from, async () => false, fetchBatch);

	it("two holders share one prefetcher: a file is asked once", async () => {
		const a = acquire();
		const b = acquire();
		expect(b.p).toBe(a.p);
		a.p.queue([1, 2]);
		b.p.queue([2, 3]);
		await flushAll();
		expect(calls.flatMap((c) => c.indexes).sort()).toEqual([1, 2, 3]);
		// Another comparison has its own.
		expect(acquire("r", 1).p).not.toBe(a.p);
		expect(acquire("r2").p).not.toBe(a.p);
	});

	it("a release and an acquire in the same turn keep it (a card handing over to the panel)", async () => {
		const a = acquire();
		a.p.queue([1]);
		a.release();
		const b = acquire();
		await flushAll();
		expect(b.p).toBe(a.p);
		calls[0]?.resolve({ files: [{ index: 1, hunks: hunks("1") }] });
		await flushAll();
		expect(b.p.snapshot().pending).toBe(0);
		expect(fetchBatch).toHaveBeenCalledTimes(1);
	});

	it("stops after the last release; the next acquire makes a new one", async () => {
		const a = acquire();
		const b = acquire();
		a.p.queue(nums(0, HUNKS_BATCH * (HUNKS_IN_FLIGHT + 1)));
		a.release();
		await flushAll();
		// One holder left: still going.
		expect(a.p.snapshot().pending).toBeGreaterThan(0);
		b.release();
		await flushAll();
		// Stopped: its queue dropped.
		expect(a.p.snapshot().pending).toBe(0);
		const c = acquire();
		expect(c.p).not.toBe(a.p);
		// A release twice counts once.
		c.release();
		c.release();
		const d = acquire();
		expect(d.p).toBe(c.p);
	});
});

describe("queue first", () => {
	it("puts the given files before those queued, moving ones already queued up", async () => {
		const p = prefetcher();
		// Fill the requests out, so the rest wait in the queue.
		p.queue(nums(0, HUNKS_BATCH * HUNKS_IN_FLIGHT));
		p.queue([100, 101, 102]);
		p.queue([102, 103], { first: true });
		await flushAll();
		calls[0]?.resolve({ files: [] });
		calls[1]?.resolve({ files: [] });
		await flushAll();
		expect(calls[2]?.indexes).toEqual([102, 103, 100, 101]);
	});
});

describe("routes (CAR-438: the artifacts' files read their own revision)", () => {
	const ART = 1000;
	const routeOf = (index: number) =>
		index >= ART ? { revision: "art", from: undefined } : undefined;

	it("never mixes two routes in one request, and caches each file under its own", async () => {
		const p = new HunksPrefetcher(
			client,
			"r",
			fetchBatch,
			undefined,
			3,
			routeOf,
		);
		p.queue([ART, ART + 1, 0, 1]);
		expect(fetchBatch.mock.calls.map((c) => [...c])).toEqual([
			["art", [ART, ART + 1], undefined],
			["r", [0, 1], 3],
		]);
		calls[0]?.resolve({
			files: [{ index: ART, hunks: hunks("artifact") }],
		} as unknown as HunksBatch);
		await flushAll();
		expect(client.getQueryData(hunksQuery("art", ART).queryKey)).toEqual(
			hunks("artifact"),
		);
		expect(client.getQueryData(hunksQuery("r", ART, 3).queryKey)).toBe(
			undefined,
		);
		// Already answered on its route: not asked again.
		p.queue([ART]);
		expect(fetchBatch).toHaveBeenCalledTimes(2);
	});
});
