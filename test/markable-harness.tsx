import { useState } from "react";
import {
	crossOffChange,
	sinceMarkChanges,
	toggleChange,
} from "../src/shared/pieces";
import { reviewProgress } from "../src/shared/progress";
import type {
	ClusterView,
	FileView,
	ReviewView,
	StateChange,
} from "../src/shared/types";
import type { FilePart } from "../src/web/chapters/model";
import { DiffBody } from "../src/web/files/DiffBody";
import type { KindEntry } from "../src/web/files/since";
import { overlayReview, type PendingChange } from "../src/web/files/stateSync";

/*
 * A file's diff with its review state kept the way the page keeps it
 * (FileDiff's changes: toggleChange, crossOffChange, sinceMarkChanges;
 * stateSync's overlayReview over the served view), for the markable
 * invariant's component tests (test/markable.ts). `store` is what a
 * remount reads, as a reload reads the stored marks.
 */

const REVISION = "r";

/** The marks made so far, by key, as the page's pending changes are. */
export type MarkStore = Map<string, PendingChange>;

function fileView(
	path: string,
	clusters: ClusterView[],
	layout?: FileView["layout"],
): FileView {
	return {
		...(layout ? { layout } : {}),
		index: 0,
		path,
		status: "modified",
		binary: false,
		submodule: false,
		additions: 1,
		deletions: 1,
		clusters,
		done: clusters.every((c) => c.state !== "unreviewed"),
		reviewed: clusters.every((c) => c.state === "reviewed"),
		crossedOff: false,
	};
}

export function MarkableDiff(props: {
	path: string;
	clusters: ClusterView[];
	/** The file's stored cluster layout (raw: may be anything, CAR-240). */
	layout?: FileView["layout"];
	store: MarkStore;
	/** The since view from this patch set, with the engine's kinds. */
	from?: number;
	kinds?: Map<string, KindEntry>;
	readOnly?: boolean;
	/** A card that shows a chapter's part of the file (CAR-537). */
	part?: FilePart;
	chapterOf?: (side: "old" | "new", line: number) => string | undefined;
}) {
	const [, bump] = useState(0);
	const files = [fileView(props.path, props.clusters, props.layout)];
	const served: ReviewView = {
		revision: REVISION,
		patchset: 2,
		files,
		progress: reviewProgress(files),
		sinceMarks: [],
	};
	const view = overlayReview(served, props.store);
	const file = view.files[0] as FileView;
	const save = (change: StateChange) => {
		props.store.set(change.key, {
			change,
			revision: REVISION,
			path: props.path,
			version: props.store.size + 1,
			since: 0,
		});
		bump((n) => n + 1);
	};
	return (
		<DiffBody
			file={file}
			revision={REVISION}
			from={props.from}
			kinds={props.kinds}
			readOnly={props.readOnly}
			sinceMarks={view.sinceMarks}
			part={props.part}
			chapterOf={props.chapterOf}
			onToggle={(c, piece) => save(toggleChange(c, piece))}
			onCrossOff={(c, piece) => save(crossOffChange(c, piece))}
			onMark={(changes) => {
				for (const change of changes) save(change);
			}}
			onSinceMark={(piece, cross) => {
				if (props.from === undefined) return;
				for (const c of sinceMarkChanges(
					file.clusters,
					piece,
					view.sinceMarks,
					props.from,
					props.path,
					cross,
				)) {
					save(c);
				}
			}}
		/>
	);
}
