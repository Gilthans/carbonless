import { type DiffRow, type HunkItems, hunkItems } from "./hunkPairs.js";
import { orderRun, type Partners, partnersOf } from "./pairOrder.js";
import { lineRuns } from "./pieces.js";
import type { DiffLine } from "./types.js";

/**
 * Splits a hunk into runs of context lines and runs of one cluster's
 * lines; a run of orphan lines (CAR-216) stays apart from its cluster's
 * other lines. `starts` (the since view's pieces' first lines, CAR-218): a
 * changed run is also cut before each line in it, keeping its key, so
 * every piece is a run of its own with its own controls. `shaped`: the
 * run it was cut from is its removed lines, then its added ones (what
 * pairRun pairs; a part of a run of another shape stays plain, as the
 * whole run would, so the rows follow the server's cut).
 */
export function runs(
	lines: DiffLine[],
	starts?: ReadonlySet<DiffLine>,
): { key?: string; orphan?: true; lines: DiffLine[]; shaped: boolean }[] {
	const out: {
		key?: string;
		orphan?: true;
		lines: DiffLine[];
		shaped: boolean;
	}[] = [];
	// A changed run without a key stays apart from context (pieces.ts).
	for (const { key, change, orphan, lines: all } of lineRuns(lines)) {
		const firstAdd = all.findIndex((l) => l.kind === "add");
		const shaped =
			change &&
			all.every((l, i) =>
				firstAdd < 0 || i < firstAdd ? l.kind === "del" : l.kind === "add",
			);
		let part: DiffLine[] = [];
		const flush = () => {
			if (part.length === 0) return;
			out.push({
				...(key === undefined ? {} : { key }),
				...(orphan ? { orphan } : {}),
				lines: part,
				shaped,
			});
			part = [];
		};
		for (const line of all) {
			if (change && starts?.has(line)) flush();
			part.push(line);
		}
		flush();
	}
	return out;
}

/** A run of a hunk's rows as git lays them out (see `orderHunkRuns`). */
export interface GitRun {
	key?: string;
	rows: DiffRow[];
}

/**
 * A hunk's runs put in the order the view shows (the one place for it,
 * the page's hunkView and the server's display order, CAR-240): `items`
 * (pairs and groups, CAR-130) come from the rows in git's order (a stretch
 * ends at a context or `~` row; a group stays in its run, and only in a
 * cluster's run, as orderRun reorders only those); then each cluster
 * run's rows are put in unified B's order (orderRun): a pair or a group
 * reads together.
 */
export function orderHunkRuns<R extends GitRun>(
	git: readonly R[],
	order: typeof orderRun = orderRun,
): { runs: R[]; items: HunkItems; partners: Partners } {
	const items = hunkItems(
		git.map((run) => run.rows),
		undefined,
		(r) => git[r]?.key !== undefined,
	);
	const partners = partnersOf(items);
	return {
		runs: git.map((run) =>
			run.key === undefined ? run : { ...run, rows: order(run.rows, partners) },
		),
		items,
		partners,
	};
}
