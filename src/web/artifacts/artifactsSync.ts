import type { QueryClient } from "@tanstack/react-query";
import type { ArtifactsResponse } from "../../shared/artifacts";
import type { ReviewView } from "../../shared/types";
import { ARTIFACTS_KEY, artifactsKey, postArtifactStates } from "../api";
import type { ReviewSource } from "../files/source";
import { StateSync } from "../files/stateSync";

/**
 * The Review Artifacts tab's mark sync (CAR-438): Files changed's StateSync
 * (marks show at once, retried until stored, never rolled back; undo,
 * delayed and stalled notices, the unsaved guard), writing the tab's own
 * route, which never starts a patch set. One per query client.
 */

const syncs = new WeakMap<QueryClient, StateSync>();

/** The view (full or since) a write's revision was made on, from the cache. */
function sinceOf(client: QueryClient, revision: string): number | null {
	for (const [, data] of client.getQueriesData<ArtifactsResponse>({
		queryKey: ARTIFACTS_KEY,
	})) {
		if (data?.revision === revision) return data.since;
	}
	// None shows it any more: the full view's route answers 409 (stale).
	return null;
}

export function artifactsSyncFor(client: QueryClient): StateSync {
	let sync = syncs.get(client);
	if (!sync) {
		sync = new StateSync({
			post: (revision, changes): Promise<ReviewView> =>
				postArtifactStates(revision, changes, sinceOf(client, revision)),
			stored: async (view) => {
				const answer = view as ArtifactsResponse;
				const key = artifactsKey(answer.since);
				await client.cancelQueries({ queryKey: key });
				client.setQueryData(key, answer);
			},
			staled: () => {
				void client.invalidateQueries({ queryKey: ARTIFACTS_KEY });
				void client.invalidateQueries({ queryKey: ["hunks"] });
			},
			failed: () => {
				void client.invalidateQueries({ queryKey: ARTIFACTS_KEY });
			},
		});
		syncs.set(client, sync);
	}
	return sync;
}

/** The tab's source for the Files components (source.tsx): no threads. */
export const ARTIFACTS_SOURCE: ReviewSource = {
	id: "artifacts",
	idPrefix: "artifact-file-",
	threads: false,
	sync: artifactsSyncFor,
};
