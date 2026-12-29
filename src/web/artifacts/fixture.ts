import type { ArtifactsResponse } from "../../shared/artifacts";
import { reviewProgress } from "../../shared/progress";

/** Test data for the review artifacts (CAR-438): a review's artifacts view. */
export function response(
	more: Partial<ArtifactsResponse> = {},
): ArtifactsResponse {
	return {
		revision: "rev1",
		patchset: null,
		since: null,
		files: [],
		progress: reviewProgress(more.files ?? []),
		inconclusive: { lines: 0, clusters: 0, files: 0 },
		unplaced: [],
		attacher: "octo",
		shared: false,
		writable: true,
		github: { state: "ok", busy: false, error: null, url: null, skipped: [] },
		sync: [],
		...more,
	};
}
