import type { QueryClient } from "@tanstack/react-query";
import { type FileView, HUNKS_BATCH } from "../../../shared/types";
import { ApiError, fetchHunksBatch, hunksQuery } from "../../api";

/** Batched requests out at once. */
export const HUNKS_IN_FLIGHT = 2;

export interface PrefetchSnapshot {
	/** Files asked for and not answered yet (queued or in flight). */
	pending: number;
	/** Files whose request failed or whose answer carried an error, by index, in the order they failed. */
	failed: readonly number[];
}

/**
 * Fetches files' hunks in batches of HUNKS_BATCH, HUNKS_IN_FLIGHT requests
 * at a time, in the order queued, and puts each answer in that file's own
 * hunksQuery cache entry (so the diff reads the same data). Skips a file
 * whose entry is already a success or fetching (a file just opened), or
 * already queued. `stop()` drops the queue; answers of requests out still
 * land in the cache.
 *
 * A request that fails with 409 (stale revision: another tab or device
 * refreshed the review) marks nothing failed and leaves its files pending,
 * sends nothing more, and calls `onStale` once: the page reads the review
 * again, moves to the new revision and starts a new prefetcher (stopping
 * this one), so the search never looks final with files unsearched. When
 * that read finds the same revision (`onStale` resolves false), the review's
 * session was replaced and the read had it build this revision's snapshot
 * again (CAR-489): the held files are asked once more. When the read fails,
 * or the same revision comes back from a second 409 in a row, the held
 * files and the queue fail instead (Retry sends them, and a 409 again asks
 * the page again), so the spinner never stays. Any
 * other failure marks every file of the request failed; so does a file the
 * answer leaves out.
 */
export class HunksPrefetcher {
	readonly #client: QueryClient;
	readonly #revision: string;
	/** The since view's patch set: its hunks (hunksQuery's `from`), not the full diff's. */
	readonly #from: number | undefined;
	readonly #fetchBatch: typeof fetchHunksBatch;
	readonly #onStale: () => Promise<boolean>;
	/** A request answered 409 and the page is reading the review again. */
	#stale = false;
	/**
	 * The held files were asked once more after a same-revision re-read; a
	 * 409 again fails them. Cleared by an answer.
	 */
	#askedAgain = false;
	/** Files of the requests answered 409, held pending meanwhile. */
	#held = new Set<number>();
	#queue: number[] = [];
	/** The queue's files, for lookups. */
	#queued = new Set<number>();
	/** Files of the requests out. */
	#inFlight = new Set<number>();
	#out = 0;
	#failed: number[] = [];
	#failedSet = new Set<number>();
	#stopped = false;
	readonly #listeners = new Set<() => void>();
	#snapshot: PrefetchSnapshot = { pending: 0, failed: [] };

	constructor(
		client: QueryClient,
		revision: string,
		fetchBatch: typeof fetchHunksBatch = fetchHunksBatch,
		/** Reads the review again; true when it moved to a new revision. */
		onStale: () => Promise<boolean> = async () => false,
		from?: number,
	) {
		this.#client = client;
		this.#revision = revision;
		this.#from = from;
		this.#fetchBatch = fetchBatch;
		this.#onStale = onStale;
	}

	/**
	 * Asks for `indexes`, in their order after those queued already; with
	 * `first`, before them (one already queued moves up): a reader that
	 * needs these soonest (Find in PR, near the open file) keeps its order
	 * on a prefetcher another reader queued first.
	 */
	queue(indexes: readonly number[], opts: { first?: boolean } = {}): void {
		if (this.#stopped) return;
		if (opts.first) {
			const front: number[] = [];
			const seen = new Set<number>();
			for (const index of indexes) {
				if (seen.has(index)) continue;
				seen.add(index);
				if (this.#queued.has(index)) {
					front.push(index);
					continue;
				}
				if (
					this.#inFlight.has(index) ||
					this.#failedSet.has(index) ||
					this.#cached(index)
				)
					continue;
				front.push(index);
				this.#queued.add(index);
			}
			const moved = new Set(front);
			this.#queue = [...front, ...this.#queue.filter((n) => !moved.has(n))];
			this.#flush();
			this.#changed();
			return;
		}
		for (const index of indexes) {
			if (
				this.#queued.has(index) ||
				this.#inFlight.has(index) ||
				this.#failedSet.has(index) ||
				this.#cached(index)
			)
				continue;
			this.#queue.push(index);
			this.#queued.add(index);
		}
		this.#flush();
		this.#changed();
	}

	/** File `index` is asked and not answered yet (queued, out, or held by a 409). */
	has(index: number): boolean {
		return (
			this.#queued.has(index) ||
			this.#inFlight.has(index) ||
			this.#held.has(index)
		);
	}

	/** Only `retry` asks for a failed file again. */
	retry(): void {
		if (this.#stopped) return;
		const again = this.#failed;
		this.#failed = [];
		this.#failedSet = new Set();
		this.queue(again);
		this.#changed();
	}

	/** The file's own entry is answered or being fetched. */
	#cached(index: number): boolean {
		const state = this.#client.getQueryState(
			hunksQuery(this.#revision, index, this.#from).queryKey,
		);
		return state?.status === "success" || state?.fetchStatus === "fetching";
	}

	stop(): void {
		this.#stopped = true;
		this.#queue = [];
		this.#queued = new Set();
		this.#inFlight = new Set();
		this.#changed();
	}

	subscribe(onChange: () => void): () => void {
		this.#listeners.add(onChange);
		return () => {
			this.#listeners.delete(onChange);
		};
	}

	snapshot(): PrefetchSnapshot {
		return this.#snapshot;
	}

	#changed(): void {
		const pending = this.#queue.length + this.#inFlight.size;
		const prev = this.#snapshot;
		if (
			prev.pending === pending &&
			prev.failed.length === this.#failed.length &&
			prev.failed.every((n, i) => n === this.#failed[i])
		)
			return;
		this.#snapshot = { pending, failed: [...this.#failed] };
		for (const listener of [...this.#listeners]) listener();
	}

	#flush(): void {
		while (
			!this.#stale &&
			this.#out < HUNKS_IN_FLIGHT &&
			this.#queue.length > 0
		) {
			const batch: number[] = [];
			while (batch.length < HUNKS_BATCH && this.#queue.length > 0) {
				const index = this.#queue.shift() as number;
				this.#queued.delete(index);
				// Its own fetch may have started or ended while it waited.
				if (!this.#cached(index)) batch.push(index);
			}
			if (batch.length === 0) continue;
			for (const index of batch) this.#inFlight.add(index);
			this.#out++;
			void this.#send(batch);
		}
	}

	/**
	 * The page read the review and stayed on this revision: the first time,
	 * the held files are asked again, first in line; else they fail.
	 */
	#sameRevision(): void {
		if (this.#stopped) return;
		if (this.#askedAgain) {
			this.#notMoved();
			return;
		}
		this.#askedAgain = true;
		this.#stale = false;
		const held = [...this.#held].filter((i) => !this.#queued.has(i));
		this.#held = new Set();
		for (const index of held) {
			this.#inFlight.delete(index);
			this.#queued.add(index);
		}
		this.#queue = [...held, ...this.#queue];
		this.#flush();
		this.#changed();
	}

	/** The page stayed on this revision: what the 409 held, and the queue, fail. */
	#notMoved(): void {
		if (this.#stopped) return;
		this.#stale = false;
		const failed = [...this.#held, ...this.#queue];
		this.#held = new Set();
		this.#queue = [];
		this.#queued = new Set();
		for (const index of failed) {
			this.#inFlight.delete(index);
			if (this.#failedSet.has(index)) continue;
			this.#failedSet.add(index);
			this.#failed.push(index);
		}
		this.#flush();
		this.#changed();
	}

	async #send(batch: number[]): Promise<void> {
		let failed: number[] = [];
		try {
			const answer = await this.#fetchBatch(this.#revision, batch, this.#from);
			this.#askedAgain = false;
			const answered = new Set<number>();
			for (const file of answer.files) {
				if (!batch.includes(file.index) || answered.has(file.index)) continue;
				if (file.hunks && !file.error) {
					answered.add(file.index);
					// Built with the query's options, so its gcTime applies.
					const options = this.#client.defaultQueryOptions(
						hunksQuery(this.#revision, file.index, this.#from),
					);
					this.#client.getQueryCache().build(this.#client, options);
					this.#client.setQueryData(options.queryKey, file.hunks);
				} else {
					answered.add(file.index);
					failed.push(file.index);
				}
			}
			for (const index of batch) if (!answered.has(index)) failed.push(index);
		} catch (error) {
			if (error instanceof ApiError && error.status === 409) {
				this.#out--;
				if (this.#stopped) return;
				// Its files stay in flight (pending) while the page reads again.
				for (const index of batch) this.#held.add(index);
				if (this.#stale) return;
				this.#stale = true;
				void this.#onStale().then(
					(moved) => {
						if (!moved) this.#sameRevision();
					},
					() => this.#notMoved(),
				);
				return;
			}
			failed = batch;
		}
		this.#out--;
		if (this.#stopped) return;
		for (const index of batch) this.#inFlight.delete(index);
		for (const index of failed) {
			if (this.#failedSet.has(index)) continue;
			this.#failedSet.add(index);
			this.#failed.push(index);
		}
		this.#flush();
		this.#changed();
	}
}

/**
 * The order the prefetch asks for files: the open file's position in
 * `files` (tree order) first, then outward alternating after and before it
 * (i+1, i-1, i+2, i-2, …); from the start when none is open. Files with no
 * lines (binary, submodule) are left out.
 */
export function prefetchOrder(
	files: readonly FileView[],
	openIndex: number | null,
): number[] {
	const at =
		openIndex === null ? -1 : files.findIndex((f) => f.index === openIndex);
	const positions: number[] = [];
	if (at === -1) {
		files.forEach((_, i) => {
			positions.push(i);
		});
	} else {
		positions.push(at);
		for (let d = 1; positions.length < files.length; d++) {
			if (at + d < files.length) positions.push(at + d);
			if (at - d >= 0) positions.push(at - d);
		}
	}
	return positions
		.map((i) => files[i] as FileView)
		.filter((f) => !f.binary && !f.submodule)
		.map((f) => f.index);
}

interface Shared {
	p: HunksPrefetcher;
	refs: number;
}
/** The prefetchers out, per query client and comparison (acquirePrefetcher). */
const sharedPrefetchers = new WeakMap<QueryClient, Map<string, Shared>>();

/**
 * One prefetcher per comparison (`revision`, `from`) for everything that
 * reads every file's hunks at once (Find in PR, the glossary's Used in,
 * CAR-382): a file asked by one is never asked again by another while its
 * request is out. Made on the first acquire (its `onStale` is the one
 * used: every holder of a comparison reads the same review, so any one's
 * read answers a 409 for all); stopped once the last holder releases it
 * and none acquires it in the same turn (a card handing over to the panel
 * keeps it).
 */
export function acquirePrefetcher(
	client: QueryClient,
	revision: string,
	from: number | undefined,
	onStale: () => Promise<boolean>,
	fetchBatch: typeof fetchHunksBatch = fetchHunksBatch,
): { p: HunksPrefetcher; release: () => void } {
	let byKey = sharedPrefetchers.get(client);
	if (!byKey) {
		byKey = new Map();
		sharedPrefetchers.set(client, byKey);
	}
	const key = `${revision}\0${from ?? ""}`;
	let entry = byKey.get(key);
	if (!entry) {
		entry = {
			p: new HunksPrefetcher(client, revision, fetchBatch, onStale, from),
			refs: 0,
		};
		byKey.set(key, entry);
	}
	entry.refs++;
	const held = entry;
	const map = byKey;
	let released = false;
	return {
		p: held.p,
		release: () => {
			if (released) return;
			released = true;
			held.refs--;
			if (held.refs > 0) return;
			queueMicrotask(() => {
				if (held.refs > 0 || map.get(key) !== held) return;
				map.delete(key);
				held.p.stop();
			});
		},
	};
}
