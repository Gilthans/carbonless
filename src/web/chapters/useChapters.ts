/**
 * The page's one way to a split (CAR-537): the Chapters switch, the read
 * and the model, as one state that names every case the page tells apart.
 * Loading never looks empty: `none` only when the review (or the read)
 * said there is no split. A split is drawn only over review data of its
 * own `revision`: while they differ, the state is `loading`.
 */
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { ReviewView } from "../../shared/types";
import { agentStatusQuery } from "../agent/api";
import type { ReviewTarget } from "../api";
import { chaptersOn } from "../viewSettings";
import { chaptersQuery } from "./api";
import { type SplitModel, splitModel } from "./model";

export type ChaptersState =
	/** The switch is off, or the session has no chapters. */
	| { kind: "off" }
	| { kind: "none"; splitting: boolean }
	/** A split exists, and this is the since view. */
	| { kind: "since" }
	| { kind: "loading"; splitting: boolean }
	| { kind: "failed"; retry: () => void }
	| { kind: "ready"; model: SplitModel; splitting: boolean };

export function useChapters(view: {
	target: ReviewTarget;
	data: ReviewView | undefined;
	since: boolean;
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
	const enabled = on && !view.since && ask;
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
	if (!on) return { kind: "off" };
	if (!view.data) return { kind: "loading", splitting };
	if (!info) return { kind: "off" };
	if (view.since) return info.split ? { kind: "since" } : NONE(splitting);
	if (!ask) return NONE(splitting);
	if (read.isError) return { kind: "failed", retry: () => void read.refetch() };
	if (!read.data) return { kind: "loading", splitting };
	if (read.data.split === null)
		return read.isPlaceholderData
			? { kind: "loading", splitting }
			: NONE(splitting);
	if (!model || model.split.revision !== view.data.revision)
		return { kind: "loading", splitting };
	return { kind: "ready", model, splitting };
}

const NONE = (splitting: boolean): ChaptersState => ({
	kind: "none",
	splitting,
});
