import type { Cluster } from "./types.js";

type Placed = Pick<
	Cluster,
	"kind" | "oldStart" | "oldCount" | "newStart" | "newCount"
>;

export interface Span<C extends Placed> {
	cluster: C;
	/** Last unchanged line above the cluster, 0 if none (both sides). */
	newAbove: number;
	oldAbove: number;
	/** First unchanged new-side line below the cluster. */
	newBelow: number;
	/** newCount − oldCount of every cluster above this one. */
	shiftBefore: number;
}

/** Line clusters in file order, with their position among unchanged lines. */
export function spans<C extends Placed>(clusters: readonly C[]): Span<C>[] {
	const sorted = clusters
		.filter((c) => c.kind === "lines")
		.sort((a, b) => a.newStart - b.newStart || a.oldStart - b.oldStart);
	let shift = 0;
	return sorted.map((cluster) => {
		const newAbove =
			cluster.newCount === 0 ? cluster.newStart : cluster.newStart - 1;
		const span: Span<C> = {
			cluster,
			newAbove,
			oldAbove:
				cluster.oldCount === 0 ? cluster.oldStart : cluster.oldStart - 1,
			newBelow: newAbove + cluster.newCount + 1,
			shiftBefore: shift,
		};
		shift += cluster.newCount - cluster.oldCount;
		return span;
	});
}

/**
 * The spans of the line clusters grouped as GitHub/git style display hunks:
 * clusters ≤ 2 × `contextSize` unchanged lines apart share a group.
 */
export function displaySpanGroups<C extends Placed>(
	clusters: readonly C[],
	contextSize = 3,
): Span<C>[][] {
	const groups: Span<C>[][] = [];
	for (const span of spans(clusters)) {
		const group = groups[groups.length - 1];
		const prev = group?.[group.length - 1];
		if (group && prev && span.newAbove - prev.newBelow + 1 <= 2 * contextSize) {
			group.push(span);
		} else {
			groups.push([span]);
		}
	}
	return groups;
}

/** The line clusters of each display hunk, in file order (`buildDisplayHunks`' grouping). */
export function displayGroups<C extends Placed>(
	clusters: readonly C[],
	contextSize = 3,
): C[][] {
	return displaySpanGroups(clusters, contextSize).map((g) =>
		g.map((s) => s.cluster),
	);
}
