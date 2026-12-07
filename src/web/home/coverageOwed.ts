import {
	hashKey,
	type QueryClient,
	useQueryClient,
} from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import type { HomeRow } from "../../shared/home";
import type { SessionInfo } from "../../shared/types";
import { boundReviewId, sessionQuery } from "../api";
import { homeQuery, repoKey } from "./homeApi";

/**
 * Marks this page made that Home hasn't read yet (CAR-409). The Home link
 * of a review is a move within the page: its saves go on (StateSync), and
 * Home may read its rows before they land. Until a read of the PR's repo
 * asked after the last one landed has answered, Home's count for that
 * review is old: its coverage spins rather than show it as current
 * (principle 8).
 *
 * A save that lands invalidates the repo's rows (and the view, whose
 * started repos may now include it), so a Home on screen reads them again
 * at once; one not on screen reads nothing now (an inactive query is only
 * marked stale) and reads them as it mounts, as it does anyway.
 */
interface OwedReview {
	/** owner/repo, lowercased (repoKey's). */
	repo: string;
	number: number;
	/** The review marked (the page's bound one). */
	reviewId: string;
}

class CoverageOwed {
	readonly #client: QueryClient;
	readonly #listeners = new Set<() => void>();
	#owed: OwedReview | null = null;
	/** Marks not yet stored (StateSync's sendable pending changes). */
	#saving = false;
	/** Ticks of the last landed save, and of each repo read's start. */
	#tick = 0;
	#landed = 0;
	/** The start of the last read of the owed repo that answered. */
	#read = 0;
	readonly #started = new Map<string, number>();
	#shown: OwedReview | null = null;

	constructor(client: QueryClient) {
		this.#client = client;
		client.getQueryCache().subscribe((event) => {
			if (event.type !== "updated") return;
			const owed = this.#owed;
			if (!owed) return;
			const { query, action } = event;
			if (query.queryHash !== this.#hash(owed)) return;
			if (action.type === "fetch") {
				this.#started.set(query.queryHash, ++this.#tick);
			} else if (action.type === "success" && !action.manual) {
				this.#read = this.#started.get(query.queryHash) ?? 0;
				if (this.#read < this.#landed) {
					// A read asked before the save landed: its answer is old,
					// and it cleared the invalidation: mark it stale again.
					this.#invalidate(owed);
					return;
				}
				this.#settle();
			}
		});
	}

	#hash(owed: OwedReview): string {
		return hashKey(repoKey(owed.repo));
	}

	/** The PR of the page's bound review; null off a review page. */
	#current(): OwedReview | null {
		const reviewId = boundReviewId();
		const pr = this.#client.getQueryData<SessionInfo>(
			sessionQuery.queryKey,
		)?.pr;
		if (!reviewId || !pr) return null;
		return {
			repo: `${pr.owner}/${pr.repo}`.toLowerCase(),
			number: pr.number,
			reviewId,
		};
	}

	/** Whether marks are still on their way (StateSync's state). */
	saving(saving: boolean): void {
		if (saving === this.#saving) return;
		this.#saving = saving;
		if (saving) this.#owed ??= this.#current();
		this.#settle();
	}

	/** Owed no more once nothing is on its way and a read since the last landing answered. */
	#settle(): void {
		if (this.#owed && !this.#saving && this.#landed > 0) {
			if (this.#read > this.#landed) this.#owed = null;
		}
		this.#changed();
	}

	/** A save landed (stored, or failed or refused: the server may hold part). */
	landed(): void {
		const owed = this.#owed ?? this.#current();
		if (!owed) return;
		this.#owed = owed;
		this.#landed = ++this.#tick;
		this.#invalidate(owed);
		this.#changed();
	}

	#invalidate(owed: OwedReview): void {
		// Read again now only where Home shows it (an active query).
		void this.#client.invalidateQueries({
			queryKey: repoKey(owed.repo),
			exact: true,
		});
		void this.#client.invalidateQueries({
			queryKey: homeQuery.queryKey,
			refetchType: "none",
		});
	}

	#changed(): void {
		const next = this.#owed;
		if (next !== this.#shown) {
			this.#shown = next;
			for (const listener of this.#listeners) listener();
		}
	}

	get = (): OwedReview | null => this.#shown;

	subscribe = (listener: () => void) => {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	};
}

const trackers = new WeakMap<QueryClient, CoverageOwed>();

/** The page's tracker of marks Home hasn't read yet, per query client. */
export function coverageOwedFor(client: QueryClient): CoverageOwed {
	let tracker = trackers.get(client);
	if (!tracker) {
		tracker = new CoverageOwed(client);
		trackers.set(client, tracker);
	}
	return tracker;
}

/**
 * Whose coverage on `row` is old (a mark Home hasn't read): a review id
 * (that review's), "row" (the PR's, a review not listed yet), or null.
 */
export function useOwedCoverage(row: HomeRow): string | "row" | null {
	const tracker = coverageOwedFor(useQueryClient());
	const owed = useSyncExternalStore(tracker.subscribe, tracker.get);
	if (
		!owed ||
		owed.number !== row.number ||
		owed.repo !== `${row.owner}/${row.repo}`.toLowerCase()
	) {
		return null;
	}
	return row.reviews.some((r) => r.id === owed.reviewId)
		? owed.reviewId
		: "row";
}
