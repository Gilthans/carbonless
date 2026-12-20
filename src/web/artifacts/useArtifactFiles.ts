import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useSyncExternalStore } from "react";
import {
	type ArtifactFileView,
	type ArtifactsResponse,
	type GithubArtifactsState,
	inconclusiveOf,
} from "../../shared/artifacts";
import {
	addProgress,
	countedProgress,
	reviewProgress,
} from "../../shared/progress";
import type { FileView, Progress } from "../../shared/types";
import { artifactsQuery } from "../api";
import { overlayReview } from "../files/stateSync";
import { artifactsSyncFor } from "./artifactsSync";

/**
 * The review's artifacts as files of Files changed (CAR-438; the owner,
 * 2026-12-09: "I want the file list to have a pseudo-folder called Review
 * Artifacts"): the artifacts view for the page's comparison (its since
 * view on the same patch set), with the reviewer's pending marks laid
 * over it (their own sync, artifactsSync.ts) and its progress counted
 * again as the server counts it. Each file's path is under
 * ARTIFACTS_FOLDER: the tree's pseudo-folder, the header's path, and no
 * PR file's path.
 */

/** The pseudo-folder every artifact's shown path is under. */
export const ARTIFACTS_FOLDER = "Review Artifacts";

/**
 * Whether the Review Artifacts section (its title, and the Files title
 * after it) shows, in the tree and in the list alike: with artifacts (or
 * while they load, or when they failed to), and, with none, only under
 * Advanced (where Upload lives, so the section is never missing then).
 * With none and Advanced off, the page is as it was: a files list only.
 */
export function artifactSectionsShown(a: {
	count: number;
	pending: boolean;
	failed: boolean;
	advanced: boolean;
	/**
	 * GitHub's artifacts have news (CAR-575): the first read under way, one
	 * that failed, or one left out (githubHasNews).
	 */
	github?: boolean;
}): boolean {
	return a.count > 0 || a.pending || a.failed || a.advanced || !!a.github;
}

/** Files with something to read: the ones its progress counts. */
const countedOf = (files: readonly FileView[]): FileView[] =>
	files.filter((f) => f.clusters.length > 0);

export interface ArtifactFiles {
	/** The view as the page shows it; undefined until it is in (or failed). */
	view: ArtifactsResponse | undefined;
	files: ArtifactFileView[];
	/** Asked and not answered yet: never "no artifacts" meanwhile. */
	pending: boolean;
	/**
	 * Any answer in yet (this view's or an earlier one's): until then the
	 * page waits as a whole, so a review without artifacts never shows a
	 * busy folder it won't have.
	 */
	answered: boolean;
	/** The last answer had artifacts: a busy folder holds their place. */
	had: boolean;
	error: Error | null;
	/** GitHub's artifacts' state (CAR-575); undefined until the view is in. */
	github: GithubArtifactsState | undefined;
	/**
	 * GitHub's artifacts are being read for the first time (`pending`
	 * includes it): what they hold isn't in yet, so no count is final.
	 */
	importing: boolean;
}

const NO_FILES: ArtifactFileView[] = [];

export function useArtifactFiles(
	/** The since view's patch set (Files' comparison base), else null. */
	since: number | null,
): ArtifactFiles {
	const client = useQueryClient();
	// A new view (the since view once a patch set starts) keeps the last
	// one on screen, said pending, never a page that empties and refills.
	const query = useQuery({
		...artifactsQuery(since),
		placeholderData: (previous) => previous,
	});
	const sync = artifactsSyncFor(client);
	const state = useSyncExternalStore(
		sync.subscribe,
		sync.getState,
		sync.getState,
	);
	const pending = state.pending;
	const served = query.data;
	const last = useRef<{ had: boolean } | null>(null);
	if (served) last.current = { had: served.files.length > 0 };
	const failed = useRef(false);
	if (query.isError) failed.current = true;
	const view = useMemo(() => {
		if (!served) return undefined;
		const overlaid = overlayReview(served, pending) as ArtifactsResponse;
		const files = overlaid.files.map((f) => ({
			...f,
			path: `${ARTIFACTS_FOLDER}/${f.path}`,
		}));
		if (overlaid === served) return { ...served, files };
		// The pending marks' progress, counted as the server counts it.
		const counted = countedOf(overlaid.files);
		return {
			...overlaid,
			files,
			progress: reviewProgress(counted),
			inconclusive: inconclusiveOf(counted),
		};
	}, [served, pending]);
	const importing = served?.github.state === "pending";
	return {
		view,
		files: view?.files ?? NO_FILES,
		github: served?.github,
		importing,
		// No answer at all yet. A new view (the since view once a patch set
		// starts) keeps the last one on screen meanwhile: the bar never
		// blinks to a skeleton, and so never moves the page, on every mark
		// that starts a patch set. GitHub's artifacts still being read for
		// the first time count as not answered: a bar that reads complete
		// before they are in could be wrong (principle 2).
		pending: query.isPending || importing,
		// A failure counts too, for good: a read asked again after it (a new
		// reader's mount) is pending, never "not answered yet" (CAR-600).
		answered: last.current !== null || failed.current,
		had: last.current?.had ?? false,
		error: query.error,
	};
}

/**
 * The review's artifacts' part of a progress count shown outside Files
 * changed (Overview's Review files, the verdict card's "You reviewed"):
 * the full view's, counted as Files changed's bar counts them (Ignore
 * whitespace too), so every count of the review agrees with that bar
 * (the owner, 2026-12-09: one progress for both).
 */
export function useArtifactsCounted(ignoreWs: boolean): {
	counted: { progress: Progress; leftOut: number } | null;
	pending: boolean;
	error: Error | null;
} {
	const { view, pending, error } = useArtifactFiles(null);
	const counted = useMemo(() => {
		if (!view) return null;
		const counting = countedOf(view.files);
		return ignoreWs
			? countedProgress(counting)
			: { progress: view.progress, leftOut: 0 };
	}, [view, ignoreWs]);
	return { counted, pending, error };
}

/** `files`'s count with the artifacts' added (as is without them). */
export function withArtifacts(
	files: { progress: Progress; leftOut: number },
	artifacts: { progress: Progress; leftOut: number } | null,
): { progress: Progress; leftOut: number } {
	if (!artifacts) return files;
	return {
		progress: addProgress(files.progress, artifacts.progress),
		leftOut: files.leftOut + artifacts.leftOut,
	};
}
