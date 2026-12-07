import type { QueryClient } from "@tanstack/react-query";
import { createContext, useContext } from "react";
import type { StateSync } from "./stateSync";

/**
 * Whose files the Files components show (CAR-438): the PR's (Files
 * changed, the default) or the review's artifacts, drawn with the same
 * page, tree, diffs and renderers. A source says where marks are written
 * and whether threads exist at all; every component below the page reads
 * it from here, so Files changed renders exactly as before without a
 * provider.
 */
export interface ReviewSource {
	id: "files" | "artifacts";
	/**
	 * Each file section's element id is this and its index (`file-3`):
	 * both pages stay mounted, so their ids never clash.
	 */
	idPrefix: string;
	/**
	 * False: no review threads, agent threads, composers, Comment or Ask
	 * agent anywhere on the page (a hard off-switch: an artifact's path is
	 * no PR path, and a thread started on it would go to GitHub).
	 */
	threads: boolean;
	/** The mark sync (stateSync.ts); none: Files changed's (stateSyncFor). */
	sync?: (client: QueryClient) => StateSync;
}

export const FILES_SOURCE: ReviewSource = {
	id: "files",
	idPrefix: "file-",
	threads: true,
};

const SourceContext = createContext<ReviewSource>(FILES_SOURCE);

export const ReviewSourceProvider = SourceContext.Provider;

export const useReviewSource = (): ReviewSource => useContext(SourceContext);

/** Whether threads may show and start here (ReviewSource.threads). */
export const useThreadsOn = (): boolean => useContext(SourceContext).threads;

/** A file section's element id on the source's page. */
export const fileSectionId = (source: ReviewSource, index: number): string =>
	`${source.idPrefix}${index}`;
