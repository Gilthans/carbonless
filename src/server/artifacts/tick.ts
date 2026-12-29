/**
 * crb serve's background sync of the open reviews' GitHub artifacts
 * (CAR-617, step 3 of the two-way sync CAR-560; docs/superpowers/specs/
 * 2026-12-04-review-artifacts-design.md, "GitHub artifacts (background
 * sync)"): with no page looking, GitHub's are pulled and the synced ones
 * kept pushed. Its cost follows the open reviews, never the stored ones
 * (principle 3): it opens and reopens none, and counts as no use of any.
 * What one tick does for a review is Session.syncArtifacts.
 */

/** A tick this often. */
export const SYNC_EVERY_MS = 60_000;

/**
 * Whether `crb serve` syncs on its own: always, except under the test
 * harness (`$CRB_TEST_HOOKS`), where its gh calls would be a test's
 * leftovers (as maintenance).
 */
export const artifactSyncOn = (testHooks: string | null): boolean => !testHooks;

export interface SyncedReview {
	syncArtifacts(stop?: AbortSignal): Promise<void>;
}

/**
 * Starts the ticks: every SYNC_EVERY_MS, over the reviews `open` lists then.
 * A review's sync never overlaps itself (still under way, it is skipped), and
 * a slow or failed one delays none of the others'. The timer doesn't
 * keep the process alive; after `stop` nothing more is started (a review's
 * gh under way ends with its close).
 */
export function startArtifactSync(o: {
	/** The reviews open now (SessionRegistry.list, which is no use of them). */
	open: () => readonly { session: SyncedReview }[];
	log?: (message: string) => void;
}): {
	/** One tick: resolves once each open review's sync has ended. */
	tick(): Promise<void>;
	stop(): void;
} {
	const stopping = new AbortController();
	/** The syncs under way, by review. */
	const running = new Map<SyncedReview, Promise<void>>();
	const failed = (error: unknown) =>
		o.log?.(
			`artifact sync failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	const tick = (): Promise<void> => {
		if (stopping.signal.aborted) return Promise.resolve();
		const runs = o.open().map(({ session }) => {
			let run = running.get(session);
			if (!run) {
				run = session
					.syncArtifacts(stopping.signal)
					.catch(failed)
					.finally(() => running.delete(session));
				running.set(session, run);
			}
			return run;
		});
		return Promise.all(runs).then(() => {});
	};
	const timer = setInterval(() => void tick().catch(failed), SYNC_EVERY_MS);
	timer.unref();
	return {
		tick,
		stop() {
			stopping.abort();
			clearInterval(timer);
		},
	};
}
