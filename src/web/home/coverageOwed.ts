import {
	hashKey,
	isCancelledError,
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
 * (principle 8). An error is never a spinner: a save that keeps failing
 * (StateSync's `stalled`) or a read after the landing that failed shows
 * as such.
 *
 * A save that lands invalidates the repo's rows (and the view, whose
 * started repos may now include it), so a Home on screen reads them again
 * at once; one not on screen reads nothing now (an inactive query is only
 * marked stale) and reads them as it mounts, as it does anyway. A repo
 * outside Home's view is never read: it stays owed, with no row to show it.
 */

/**
 * What Home's count of the owed review is waiting on: "loading" (the save
 * or Home's read is on its way), "unsaved" (the save keeps failing,
 * retries going on), "unread" (Home's read after it failed).
 */
export type OwedState = "loading" | "unsaved" | "unread";

interface OwedReview {
	/** owner/repo, lowercased (repoKey's). */
	repo: string;
	number: number;
	/** The review marked (the page's bound one). */
	reviewId: string;
	state: OwedState;
}

type Target = Omit<OwedReview, "state">;

class CoverageOwed {
	readonly #client: QueryClient;
	readonly #listeners = new Set<() => void>();
	#owed: Target | null = null;
	/** Marks not yet stored (StateSync's sendable pending changes). */
	#saving = false;
	/** Their save keeps failing (StateSync's `stalled`). */
	#stalled = false;
	/** Home's read since the last landing failed. */
	#unread = false;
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
			if (query.queryHash !== hashKey(repoKey(owed.repo))) return;
			if (action.type === "fetch") {
				this.#started.set(query.queryHash, ++this.#tick);
				// Asked again: loading, until it answers.
				if (this.#unread) {
					this.#unread = false;
					this.#changed();
				}
			} else if (action.type === "success" && !action.manual) {
				this.#read = this.#started.get(query.queryHash) ?? 0;
				if (this.#read < this.#landed) {
					// A read asked before the save landed: its answer is old,
					// and it cleared the invalidation: mark it stale again.
					this.#invalidate(owed);
					return;
				}
				this.#settle();
			} else if (action.type === "error" && !isCancelledError(action.error)) {
				const start = this.#started.get(query.queryHash) ?? 0;
				// Only a read that would have settled it: its failure is the answer.
				if (!this.#saving && this.#landed > 0 && start > this.#landed) {
					this.#unread = true;
					this.#changed();
				}
			}
		});
	}

	/** The PR of the page's bound review; null off a review page. */
	#current(): Target | null {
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

	/** Whether marks are still on their way, and whether their save keeps failing (StateSync's state). */
	saving(saving: boolean, stalled = false): void {
		if (saving === this.#saving && stalled === this.#stalled) return;
		this.#saving = saving;
		this.#stalled = saving && stalled;
		if (saving) this.#owed ??= this.#current();
		this.#settle();
	}

	/** A save landed (stored, or failed or refused: the server may hold part). */
	landed(): void {
		const owed = this.#owed ?? this.#current();
		if (!owed) return;
		this.#owed = owed;
		this.#landed = ++this.#tick;
		this.#unread = false;
		this.#invalidate(owed);
		this.#changed();
	}

	#invalidate(owed: Target): void {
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

	/** Owed no more once nothing is on its way and a read since the last landing answered. */
	#settle(): void {
		if (this.#owed && !this.#saving && this.#landed > 0) {
			if (this.#read > this.#landed) this.#owed = null;
		}
		this.#changed();
	}

	#state(): OwedState {
		if (this.#stalled) return "unsaved";
		if (!this.#saving && this.#unread) return "unread";
		return "loading";
	}

	#changed(): void {
		const owed = this.#owed;
		const state = this.#state();
		const shown = this.#shown;
		if (owed === null) {
			if (shown === null) return;
			this.#shown = null;
		} else if (
			shown === null ||
			shown.reviewId !== owed.reviewId ||
			shown.repo !== owed.repo ||
			shown.number !== owed.number ||
			shown.state !== state
		) {
			this.#shown = { ...owed, state };
		} else {
			return;
		}
		for (const listener of this.#listeners) listener();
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
 * Whose coverage on `row` is old (a mark Home hasn't read), and why:
 * `target` is a review id (that review's) or "row" (the PR's, a review
 * not listed yet). Null: none.
 */
export function useOwedCoverage(
	row: HomeRow,
): { target: string; state: OwedState } | null {
	const tracker = coverageOwedFor(useQueryClient());
	const owed = useSyncExternalStore(tracker.subscribe, tracker.get);
	if (
		!owed ||
		owed.number !== row.number ||
		owed.repo !== `${row.owner}/${row.repo}`.toLowerCase()
	) {
		return null;
	}
	return {
		target: row.reviews.some((r) => r.id === owed.reviewId)
			? owed.reviewId
			: "row",
		state: owed.state,
	};
}
