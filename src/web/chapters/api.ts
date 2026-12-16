/**
 * The split as the page reads it (CAR-537): `GET /api/chapters`, addressed
 * as the review read is. Keyed by the target and by revisions (the
 * chapters ref's tip and the review's snapshot), never polled itself: the
 * agent status's `chaptersRev` moving asks again (useAgentSync).
 */
import { queryOptions } from "@tanstack/react-query";
import type { SplitPage } from "../../shared/chapters";
import { fetchJson, type ReviewTarget, reviewApiPath } from "../api";

/** The chapters reads' key: apart from `["agent"]` and `["review"]`. */
export const CHAPTERS_KEY = ["chapters"] as const;

export interface ChaptersAnswer {
	split: SplitPage | null;
}

const targetKey = (target: ReviewTarget): string =>
	target.kind === "current"
		? "current"
		: target.kind === "patchset"
			? `ps:${target.number}`
			: `head:${target.oid}`;

const chaptersPath = (target: ReviewTarget): string =>
	target.kind === "current"
		? "/api/chapters"
		: `/api/chapters?${new URLSearchParams(
				target.kind === "patchset"
					? { patchset: String(target.number) }
					: { head: target.oid },
			)}`;

/**
 * The split of `target`'s snapshot. `rev` is the chapters ref's tip the
 * read is for; `revision`, the review data's snapshot it will be drawn
 * over (a snapshot that moves under the same target and tip asks again).
 */
export const chaptersQuery = (
	target: ReviewTarget,
	rev: string,
	revision: string,
) =>
	queryOptions({
		queryKey: [...CHAPTERS_KEY, targetKey(target), rev, revision],
		queryFn: () =>
			fetchJson<ChaptersAnswer>(reviewApiPath(chaptersPath(target))),
		staleTime: Number.POSITIVE_INFINITY,
		refetchOnWindowFocus: false,
		retry: false,
		retryOnMount: false,
	});
