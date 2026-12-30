import { type LineRanges, subtract, union } from "../../shared/lineRanges.js";
import { marksOf, viewOfLines } from "../../shared/pieces.js";
import { fileFlags, reviewProgress } from "../../shared/progress.js";
import type {
	Cluster,
	ClusterView,
	FileView,
	ReviewView,
	Snapshot,
} from "../../shared/types.js";
import { clusterStates, type ProgressState, type StateEntry } from "./fold.js";

/**
 * The coverage join (CLAUDE.md principle 2): clusters come only from the
 * snapshot's git diff, and each takes its state from the reviewer's folded
 * progress. Anything that doesn't match exactly stays unreviewed, so bad or
 * foreign data can only make coverage look less complete:
 * - a cluster with no stored state is unreviewed;
 * - a stored state with no matching cluster is ignored;
 * - only the states of the patch set on the snapshot's own revision count
 *   (an older patch set folds against its own snapshot the same way);
 * - clusters sharing a key (never expected) stay unreviewed.
 * A crossed-off state counts as crossed off with or without a reason (a blank
 * reason is dropped). Crossed off never counts as reviewed. A state the
 * engine carried keeps its `carried` mark, so the page can say so. A
 * partly reviewed cluster (pieces.ts) is unreviewed with its reviewed
 * lines, only when they all lie within it, and reviewed once they are all.
 */
export function buildReviewView(
	snapshot: Snapshot,
	progress: ProgressState,
): ReviewView {
	const record = progress.patchsets.find(
		(p) => p.revision === snapshot.revision,
	);
	const states = clusterStates(progress, snapshot);
	const keyCount = new Map<string, number>();
	for (const file of snapshot.files) {
		for (const c of file.clusters) {
			keyCount.set(c.key, (keyCount.get(c.key) ?? 0) + 1);
		}
	}

	// Layouts (CAR-240) only of the patch set on this revision; they shape
	// clusters, never a state (layoutMarks.ts reads states from lines).
	const layouts = record ? progress.layouts.get(snapshot.revision) : undefined;
	const fileViews = snapshot.files.map((file): FileView => {
		const views = file.clusters.map((c) =>
			clusterView(
				c,
				record && keyCount.get(c.key) === 1 ? states.get(c.key) : undefined,
			),
		);
		const { clusters: _, ...summary } = file;
		const layout = layouts?.get(file.path);
		return {
			...summary,
			clusters: views,
			...fileFlags(views),
			...(layout ? { layout } : {}),
		};
	});

	const sinceMarks = record ? progress.sinceMarks.get(snapshot.revision) : [];
	return {
		revision: snapshot.revision,
		mergeBase: snapshot.base,
		patchset: record?.number ?? null,
		files: fileViews,
		progress: reviewProgress(fileViews),
		...(sinceMarks && sinceMarks.length > 0 ? { sinceMarks } : {}),
	};
}

/**
 * One cluster under its stored state (none: unreviewed), as the coverage
 * join reads it: a whole mark as it is (its carry kept), a mark of part
 * of it only when its lines all lie within it (else unreviewed: fail
 * closed).
 */
export function clusterView(c: Cluster, stored?: StateEntry): ClusterView {
	const carried = stored?.carried ? { carried: stored.carried } : {};
	if (stored?.state === "reviewed") {
		return { ...c, state: "reviewed", ...carried };
	}
	if (stored?.state === "crossed-off") {
		const reason = stored.reason?.trim();
		return reason
			? { ...c, state: "crossed-off", reason, ...carried }
			: { ...c, state: "crossed-off", ...carried };
	}
	// Marked one piece at a time: only lines the cluster has count; a
	// range past them voids the marks (forged or stale: fail closed).
	if (stored?.state === "unreviewed" && (stored.lines || stored.crossed)) {
		const shown = viewOfLines(c, stored.lines ?? [], stored.crossed ?? []);
		if (shown) return withLinesCarried(shown, stored.linesCarried);
	}
	return { ...c, state: "unreviewed" };
}

/**
 * A view of a cluster marked by lines, with the lines the engine carried
 * (CAR-195): only lines it has, and only while they are marked.
 */
function withLinesCarried(
	view: ClusterView,
	carried: { from: number; lines: LineRanges } | undefined,
): ClusterView {
	if (!carried) return view;
	const { reviewed, crossed } = marksOf(view);
	const marked = union(reviewed, crossed);
	const lines = subtract(carried.lines, subtract(carried.lines, marked));
	return lines.length > 0
		? { ...view, linesCarried: { from: carried.from, lines } }
		: view;
}

/** A cluster of a patch set and the lines it counts as marked there. */
export interface EffectiveMarks {
	cluster: Cluster;
	reviewed: LineRanges;
	crossed: LineRanges;
}

/**
 * The lines each cluster of a patch set counts as reviewed and crossed
 * off (its snapshot and folded, content-checked states), by cluster key,
 * under the coverage join's rules (clusters sharing a key: none): the
 * reviewer's own marks and the marks carried into it (a cluster's or
 * lines'), as its full view shows them. What a later since view's line
 * carry reads (CAR-195), so a mark carries on through any number of
 * patch sets, hop by hop under the same rules (CAR-443). A line the
 * reviewer unticked there holds nothing: no older mark comes back. A
 * carry whose lines read otherwise was dropped by the content check
 * before this (statesOf, verifiedMarks), so it never seeds another.
 */
export function effectiveMarksOf(
	snapshot: Snapshot,
	states: ReadonlyMap<string, StateEntry>,
): Map<string, EffectiveMarks> {
	const out = new Map<string, EffectiveMarks>();
	const twice = new Set<string>();
	for (const file of snapshot.files) {
		for (const c of file.clusters) {
			if (out.has(c.key)) twice.add(c.key);
			const { reviewed, crossed } = marksOf(clusterView(c, states.get(c.key)));
			out.set(c.key, { cluster: c, reviewed, crossed });
		}
	}
	for (const key of twice) out.delete(key);
	return out;
}
