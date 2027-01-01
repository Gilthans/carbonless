import {
	hashKey,
	type Query,
	type QueryClient,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { ReviewView, StateChange } from "../../shared/types";
import { agentCommentsUnsent, subscribeKept } from "../agent/agentComments";
import { useUnaskedQuestion } from "../agent/agentWrites";
import {
	ARTIFACTS_KEY,
	CURRENT_REVIEW,
	postStates,
	REVIEW_KEY,
	type ReviewTarget,
	reviewQuery,
	sessionQuery,
} from "../api";
import { artifactsSyncFor } from "../artifacts/artifactsSync";
import { noteOwnMark } from "../brand/bloomRules";
import { coverageOwedFor } from "../home/coverageOwed";
import { viewSaverFor } from "../home/viewSaver";
import { unsent, useDrafts, useDraftsDurable } from "../threads/drafts";
import { useThreadWrites } from "../threads/threadWrites";
import { useTriageUnsaved } from "../triage/fieldEdits";
import { useTypedFields } from "../typedFields";
import { useVerdictDraft, verdictDraftFor } from "../verdict/verdictDraft";
import { noteOwnMark as noteOwnMeterMark } from "./ownMark";
import { useReviewSource } from "./source";
import { overlayReview, StateSync, type SyncState } from "./stateSync";

export const STALE_MESSAGE = "The review moved to a new snapshot; reloaded.";

/** Query clients whose review is being read again after a 409 (reloadStale). */
const reloading = new WeakSet<QueryClient>();

/**
 * The snapshot moved (a 409 `stale`: another tab or device refreshed the
 * review): read the review and what hangs on its revision again, so the
 * page moves to the new snapshot. A refused write and an image that
 * answered 409 (ImageView) both take this path.
 */
export function reloadStale(queryClient: QueryClient): void {
	// A burst (several images at once) reads once: a 409 while the
	// re-read is out joins it.
	if (reloading.has(queryClient)) return;
	reloading.add(queryClient);
	void queryClient
		.invalidateQueries({ queryKey: REVIEW_KEY })
		.finally(() => reloading.delete(queryClient));
	void queryClient.invalidateQueries({ queryKey: sessionQuery.queryKey });
	void queryClient.invalidateQueries({ queryKey: ["hunks"] });
	void queryClient.invalidateQueries({ queryKey: ["rereview"] });
	// Byte reads keep a stale answer as an answer: asked again too (CAR-489).
	void queryClient.invalidateQueries({ queryKey: ["mermaid-source"] });
	void queryClient.invalidateQueries({ queryKey: ["md-image-since"] });
	// Review artifacts' files are read by revision too (an image there).
	void queryClient.invalidateQueries({ queryKey: ARTIFACTS_KEY });
}

const syncs = new WeakMap<QueryClient, StateSync>();

/**
 * The page's one StateSync (stateSync.ts), per query client.
 *
 * The UI owns the review state: every cluster state action shows at once
 * (useReviewView lays the reviewer's intended states over the server's
 * view), and the sync keeps writing the server until it stores them. A
 * failure never rolls a change back; a reload shows what the server stored.
 * This doesn't loosen principle 2: every state still comes from the
 * reviewer's own explicit action, and an unsaved one is flagged (SyncNotices)
 * and guarded on leaving the page (useUnsavedGuard).
 *
 * A review read in flight may have been answered before a write: reads are
 * cancelled right before a write's answer lands, so no older read can
 * replace that answer (intended states stay on top of either).
 */
export function stateSyncFor(queryClient: QueryClient): StateSync {
	let sync = syncs.get(queryClient);
	if (!sync) {
		// Home, shown in this page while marks land, reads them again
		// (CAR-409): it never shows a count older than the last stored mark.
		const owed = coverageOwedFor(queryClient);
		sync = new StateSync({
			post: postStates,
			stored: async (view) => {
				// The reads the cancel drops: a cancelled read is left as it
				// was before it left (no data: pending for good; data: the
				// old answer, e.g. rereadReview's after a 409), and nothing
				// asks again. Those the write's answer doesn't replace are
				// asked again after it (CAR-521).
				const sessionKey = reviewQuery().queryKey;
				const replaced = (q: Query) =>
					q.queryHash === hashKey(sessionKey) ||
					(q.state.data as ReviewView | undefined)?.revision === view.revision;
				const dropped = new Set(
					queryClient
						.getQueryCache()
						.findAll({ queryKey: REVIEW_KEY, fetchStatus: "fetching" })
						.filter((q) => !replaced(q)),
				);
				await queryClient.cancelQueries({ queryKey: REVIEW_KEY });
				// The session's own review is the written snapshot's now (a
				// first mark on a viewed head started its patch set); so is any
				// other read of that snapshot (the viewed head's), at once.
				queryClient.setQueryData(sessionKey, view);
				queryClient.setQueriesData<ReviewView>(
					{
						queryKey: REVIEW_KEY,
						predicate: (q) =>
							(q.state.data as ReviewView | undefined)?.revision ===
							view.revision,
					},
					view,
				);
				if (dropped.size > 0) {
					void queryClient.refetchQueries({
						queryKey: REVIEW_KEY,
						predicate: (q) => dropped.has(q),
					});
				}
				// The first check-off starts a patch set, which the session
				// reports; the carries follow the marks.
				void queryClient.invalidateQueries({
					queryKey: sessionQuery.queryKey,
				});
				void queryClient.invalidateQueries({ queryKey: ["rereview"] });
				owed.landed();
			},
			staled: () => {
				reloadStale(queryClient);
				owed.landed();
			},
			// A batch's marks land whole or not at all, but a patch set it
			// started may have been written: reread what the server has.
			failed: () => {
				void queryClient.invalidateQueries({ queryKey: REVIEW_KEY });
				owed.landed();
			},
		});
		const s = sync;
		s.subscribe(() => {
			const state = s.getState();
			owed.saving(savingOf(state), state.stalled !== null);
		});
		syncs.set(queryClient, sync);
	}
	return sync;
}

/** Marks on their way: pending changes not refused for good. */
const savingOf = (s: SyncState) => s.pending.size > s.rejected.size;

/**
 * The page's sync: its source's (source.tsx; review artifacts' own),
 * else Files changed's. Never none: a missing provider is Files'.
 */
function useSync(): StateSync {
	const client = useQueryClient();
	const source = useReviewSource();
	return (source.sync ?? stateSyncFor)(client);
}

/** The sync's state: what is pending, delayed, failed or stale. */
export function useSyncState(): SyncState {
	const sync = useSync();
	return useSyncExternalStore(sync.subscribe, sync.getState, sync.getState);
}

/**
 * One part of the sync's state: the component renders again only when that
 * part changes, not on every notice (a save turning delayed, a retry's
 * wait). `select` must return the same value while its part is unchanged:
 * a value kept across states (SyncState's maps and `stale` are) or a
 * primitive, never a new object per call. The Files page and the review overlay read
 * this way: a whole long file rendering again for a notice costs a
 * notification per highlighted line (CAR-147).
 */
function useSyncPart<T>(select: (state: SyncState) => T): T {
	const sync = useSync();
	const get = () => select(sync.getState());
	return useSyncExternalStore(sync.subscribe, get, get);
}

const pendingOf = (s: SyncState) => s.pending;
const staleOf = (s: SyncState) => s.stale;
const anyPending = (s: SyncState) => s.pending.size > 0;

/** The write the server refused because the snapshot moved (SyncState.stale). */
export const useSyncStale = () => useSyncPart(staleOf);

/**
 * Every cluster state write: `save(revision, path, changes)` shows them at
 * once and resolves once stored (see StateSync.apply).
 */
export function useSetStates() {
	const sync = useSync();
	return {
		save: (revision: string, path: string, changes: StateChange[]) => {
			// The reviewer's own mark in this tab: what may bloom (bloomRules.ts).
			noteOwnMark(path);
			// The reviewer's own action: meters may play their fill.
			noteOwnMeterMark();
			return sync.apply(revision, path, changes);
		},
		retry: () => sync.retry(),
	};
}

/**
 * The review query of `target` (the session's own by default), its data as
 * the reviewer intends it (overlayReview).
 */
export function useReviewView(target: ReviewTarget = CURRENT_REVIEW) {
	const review = useQuery(reviewQuery(target));
	const pending = useSyncPart(pendingOf);
	const data = useMemo(
		() => review.data && overlayReview(review.data, pending),
		[review.data, pending],
	);
	// `raw` and `pending` for a caller that lays something of its own under
	// the pending states (useSince).
	return { review, data, raw: review.data, pending };
}

/**
 * Asks before the page unloads (reload, close, leave) only when leaving
 * would lose something (owner: "refresh should only be dirty if
 * information is lost"):
 * - review states not yet stored: nothing keeps them past the page;
 * - Home's view list not yet saved (viewSaverFor), for the same reason;
 * - a resolve or unresolve, or a delete (in its undo window or on its
 *   way), not yet on GitHub: nothing resends them (ThreadWritesState.lost);
 * - any write GitHub refused, until a Retry lands or it is dropped (owner:
 *   "Until dropped or succeeded, page should still ask"): kept across a
 *   reload (refusals.ts), but leaving shouldn't pass it by unnoticed;
 * - drafts and their writes (replies, edits, new threads) only while
 *   storage can't keep them (DraftStore.durable): kept, a reload brings
 *   them back and resends what was sent (ThreadWrites.resume);
 * - a question typed in an Ask agent composer, or a follow-up in a
 *   conversation's reply box, not yet sent: it isn't a
 *   draft, nothing keeps it (owner: "it should mark the page dirty so the
 *   user confirms before refreshing, but no need to save it"). One on
 *   its way doesn't count (useUnaskedQuestion);
 * - a text or a score of the triage not saved yet: typed, on its way or
 *   refused (triage/fieldEdits.ts, in memory only).
 */
export function useUnsavedGuard() {
	const unsaved = useUnsaved();
	useEffect(() => {
		if (!unsaved) return;
		const ask = (event: BeforeUnloadEvent) => {
			event.preventDefault();
			// Older browsers ask only when returnValue is set.
			event.returnValue = "";
		};
		window.addEventListener("beforeunload", ask);
		return () => window.removeEventListener("beforeunload", ask);
	}, [unsaved]);
}

/**
 * Whether leaving the page now would lose something (useUnsavedGuard's
 * list): what an update's restart asks about first, as leaving does.
 */
export function useUnsaved(): boolean {
	const states = useSyncPart(anyPending);
	// Review artifacts' marks too, wherever this is asked from.
	const artifactSync = artifactsSyncFor(useQueryClient());
	const getArtifacts = () => anyPending(artifactSync.getState());
	const artifactStates = useSyncExternalStore(
		artifactSync.subscribe,
		getArtifacts,
		getArtifacts,
	);
	const drafts = unsent(useDrafts());
	const durable = useDraftsDurable();
	const { busy, lost } = useThreadWrites();
	// The verdict's message and a verdict on its way, kept like the drafts.
	const verdict = useVerdictDraft();
	const verdictDurable = verdictDraftFor(useQueryClient()).durable();
	const verdictUnsaved =
		!verdictDurable &&
		(verdict.text.trim() !== "" || verdict.sending !== undefined);
	// Home's view list not yet saved: nothing sends it after the page.
	const saver = viewSaverFor(useQueryClient());
	const view =
		useSyncExternalStore(saver.subscribe, saver.snapshot).intended !== null;
	const question = useUnaskedQuestion();
	const triage = useTriageUnsaved();
	return (
		states ||
		artifactStates ||
		view ||
		lost ||
		verdictUnsaved ||
		question ||
		triage ||
		(!durable && (drafts || busy))
	);
}

/**
 * Whether this page has anything typed and unsent (CAR-423: an
 * auto-install waits while any tab says so): whatever leaving would lose
 * (useUnsaved), and also what a reload would keep: reply, edit and
 * new-thread drafts and their writes, the verdict's message, an edited
 * suggested comment, and text typed into any other field (typedFields.ts).
 */
export function useTypedUnsent(): boolean {
	const unsaved = useUnsaved();
	const drafts = unsent(useDrafts());
	const { busy } = useThreadWrites();
	const verdict = useVerdictDraft();
	const agentComments = useSyncExternalStore(
		subscribeKept,
		agentCommentsUnsent,
		agentCommentsUnsent,
	);
	// Any other field's typed text (a glossary pane, a one-tap question,
	// the agent setup): memory only, so it counts too.
	const fields = useTypedFields();
	return (
		unsaved ||
		fields ||
		drafts ||
		busy ||
		verdict.text.trim() !== "" ||
		verdict.sending !== undefined ||
		agentComments
	);
}
