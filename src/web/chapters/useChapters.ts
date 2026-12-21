/**
 * The page's one way to a split (CAR-537): the Chapters switch, the read
 * and the model, as one state that names every case the page tells apart.
 * Loading never looks empty: `none` only when the review (or the read)
 * said there is no split. A split is drawn only over review data of its
 * own `revision`: while they differ, the state is `loading`.
 */
import {
	keepPreviousData,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useMemo, useRef } from "react";
import type { PlaceBody } from "../../shared/chapters";
import type { RereviewAnswer, ReviewView } from "../../shared/types";
import { agentStatusQuery } from "../agent/api";
import {
	ApiError,
	fetchJson,
	REVIEW_KEY,
	type ReviewTarget,
	reviewApiPath,
} from "../api";
import { chaptersOn } from "../viewSettings";
import { CHAPTERS_KEY, chaptersQuery } from "./api";
import { type SplitModel, splitModel } from "./model";
import { type SinceModel, sinceModel } from "./sinceModel";
import { removalOut } from "./usePage";

export type ChaptersState =
	/** The switch is off, or the session has no chapters. */
	| { kind: "off" }
	| { kind: "none"; splitting: boolean }
	| { kind: "loading"; splitting: boolean }
	/** `retry` absent: the since view's answer failed (the page says so; its poll asks again). */
	| { kind: "failed"; retry?: () => void }
	| {
			kind: "ready";
			model: SplitModel;
			splitting: boolean;
			/** The since view (CAR-538): the since units on the viewed split's chapters. */
			since?: SinceModel;
			/** The since view's patch sets: compared from, and the viewed one. */
			sinceAt?: { from: number; to: number };
			/**
			 * The compared split was needed and couldn't be read: the
			 * taken-back pieces are Unplaced; this asks again.
			 */
			comparedFailed?: () => void;
	  };

/**
 * The since view as useChapters takes it, from the page's useSince: null
 * when the comparison isn't a since view, or names one the engine is
 * never asked for (a base at or after the viewed patch set): the page
 * shows the viewed snapshot's full diff there, and so does the strip.
 */
export function chaptersSince(
	view: {
		since: number | null;
		asked: boolean;
		answer: RereviewAnswer | null;
		error: unknown;
	},
	to: number,
): ChaptersSince | null {
	if (view.since === null || !view.asked) return null;
	return {
		from: view.since,
		to,
		answer: view.answer,
		failed: view.error !== null,
	};
}

/** The since view, as useChapters reads it. */
export interface ChaptersSince {
	/** The compared patch set. */
	from: number;
	/** The viewed patch set (a head no patch set yet: the next one). */
	to: number;
	/** The engine's answer; null while on its way or failed. */
	answer: RereviewAnswer | null;
	failed: boolean;
}

/**
 * The answer places something by the compared split: a gone cluster, or a
 * file only the interdiff has (an index the viewed snapshot lacks).
 */
function needsCompared(answer: RereviewAnswer, view: ReviewView): boolean {
	const indexes = new Set(view.files.map((f) => f.index));
	return answer.files.some(
		(f) => !indexes.has(f.index) || f.clusters.some((c) => c.kind === "gone"),
	);
}

export function useChapters(view: {
	target: ReviewTarget;
	data: ReviewView | undefined;
	/** The since view; null on the full diff. */
	since: ChaptersSince | null;
}): ChaptersState {
	const on = chaptersOn.use();
	const status = useQuery({ ...agentStatusQuery, enabled: false }).data;
	const info = view.data?.chapters;
	// The status's once it has arrived, the review's before.
	const splitting = status
		? status.splitting === true
		: info?.splitting === true;
	// The status's tip once it has arrived (and says one), the review's before.
	const rev = status?.chaptersRev ?? info?.rev ?? "";
	// The review said a split, or the ref moved since the review was read.
	const ask =
		info !== undefined && (info.split || (rev !== info.rev && rev !== ""));
	const enabled = on && ask;
	const read = useQuery({
		...chaptersQuery(view.target, rev, view.data?.revision ?? ""),
		enabled,
		placeholderData: keepPreviousData,
	});
	const split = enabled ? read.data?.split : undefined;
	const files = view.data?.files;
	const model = useMemo(
		() => (split && files ? splitModel(split, files) : undefined),
		[split, files],
	);
	// The since view (CAR-538): the compared patch set's split, read only
	// once the answer places something by it. An answer over another
	// snapshot than the one viewed is no answer yet.
	const data = view.data;
	const given = view.since?.answer ?? null;
	const answer =
		given && data && given.toRevision === data.revision ? given : null;
	const needed =
		enabled &&
		split != null &&
		answer !== null &&
		data !== undefined &&
		needsCompared(answer, data);
	// Keyed by the compared patch set and the chapters ref's tip, not by
	// the viewed snapshot: viewing another patch set or head never reads it
	// again. The tip stays in the key because an ended patch set's split can
	// still change: a push back to its commit makes it the head again (the
	// server reuses the patch set of a known snapshot), and writes land on it.
	const comparedRead = useQuery({
		...chaptersQuery(
			{ kind: "patchset", number: view.since?.from ?? 0 },
			rev,
			"",
		),
		enabled: needed,
	});
	const comparedFailed = needed && comparedRead.isError;
	const compared = needed ? comparedRead.data?.split : undefined;
	const comparedReady = !needed || comparedFailed || compared !== undefined;
	const sinceOf = useMemo(
		() =>
			model && answer && data && comparedReady
				? sinceModel(model, answer, data, compared ?? null)
				: undefined,
		[model, answer, data, comparedReady, compared],
	);
	if (!on) return { kind: "off" };
	if (!view.data) return { kind: "loading", splitting };
	if (!info) return { kind: "off" };
	if (!ask) return NONE(splitting);
	if (read.isError) return { kind: "failed", retry: () => void read.refetch() };
	if (!read.data) return { kind: "loading", splitting };
	if (read.data.split === null)
		return read.isPlaceholderData
			? { kind: "loading", splitting }
			: NONE(splitting);
	if (!model || model.split.revision !== view.data.revision)
		return { kind: "loading", splitting };
	if (!view.since) return { kind: "ready", model, splitting };
	if (view.since.failed) return { kind: "failed" };
	if (!sinceOf) return { kind: "loading", splitting };
	return {
		kind: "ready",
		model,
		splitting,
		since: sinceOf,
		sinceAt: { from: view.since.from, to: view.since.to },
		...(comparedFailed
			? { comparedFailed: () => void comparedRead.refetch() }
			: {}),
	};
}

const NONE = (splitting: boolean): ChaptersState => ({
	kind: "none",
	splitting,
});

/**
 * "Remove chapters" (CAR-539): `DELETE /api/chapters` on the review's
 * head. `onRemoved` runs once it is stored. Settles once the page has read the review, the agent status and
 * the split again, so the strip goes as the spinner does; a refusal
 * changes nothing on the page.
 */
export function useRemoveChapters(onRemoved?: () => void) {
	const client = useQueryClient();
	return useMutation({
		mutationFn: async (head: string) => {
			// Out: a split gone meanwhile (the poll's re-read first) is ours.
			const done = removalOut();
			try {
				await fetchJson<unknown>(reviewApiPath("/api/chapters"), {
					method: "DELETE",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ head }),
				});
				// Stored: the page leaves a chapter's page before the split goes.
				onRemoved?.();
				await Promise.all([
					client.invalidateQueries({ queryKey: agentStatusQuery.queryKey }),
					client.invalidateQueries({ queryKey: REVIEW_KEY }),
					client.invalidateQueries({ queryKey: CHAPTERS_KEY }),
				]);
			} finally {
				done();
			}
		},
	});
}

/**
 * A refused or failed removal in the page's words, never the server's
 * (written for agents): a newer patch set, another head, anything else.
 * `retry`: whether pressing again can help.
 */
export function removeFailure(error: unknown): {
	text: string;
	retry: boolean;
} {
	const code =
		error instanceof ApiError
			? (error.body as { code?: unknown } | null | undefined)?.code
			: undefined;
	if (code === "behind")
		return { text: "A newer patch set is out · reload", retry: false };
	if (code === "head")
		return { text: "The PR has a new head · reload", retry: false };
	return { text: "Couldn't remove chapters", retry: true };
}

/**
 * "Move to chapter" and its Undo (CAR-539): `POST /api/chapters/place`
 * with the reviewer's moves. Settles once the page has read the agent
 * status and the split again (the `chaptersRev` the poll reads), so the
 * file leaves the page as the spinner goes and a second tab follows on its
 * poll. `onStored` runs once the write is stored. A refusal changes
 * nothing on the page. Never a mark: a move writes no state.
 */
export function useMoveLines(onStored?: (body: PlaceBody) => void) {
	const client = useQueryClient();
	const stored = useRef(onStored);
	stored.current = onStored;
	return useMutation({
		mutationFn: async (body: PlaceBody) => {
			await fetchJson<unknown>(reviewApiPath("/api/chapters/place"), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			// Stored: before the page reads the split again (the file may
			// leave the page, and what offered the move with it).
			stored.current?.(body);
			await Promise.all([
				client.invalidateQueries({ queryKey: agentStatusQuery.queryKey }),
				client.invalidateQueries({ queryKey: CHAPTERS_KEY }),
			]);
		},
	});
}

/**
 * A refused or failed move in the page's words, never the server's
 * (written for agents): a newer patch set, another head, a read-only
 * review, anything else. `retry`: whether pressing again can help.
 */
export function moveFailure(error: unknown): { text: string; retry: boolean } {
	const code = errorCode(error);
	if (code === "behind")
		return { text: "A newer patch set is out · reload", retry: false };
	if (code === "head")
		return { text: "The PR has a new head · reload", retry: false };
	if (code === "read-only")
		return { text: "This review is read-only now · reload", retry: false };
	return { text: "Couldn't move", retry: true };
}

const errorCode = (error: unknown): unknown =>
	error instanceof ApiError
		? (error.body as { code?: unknown } | null | undefined)?.code
		: undefined;
