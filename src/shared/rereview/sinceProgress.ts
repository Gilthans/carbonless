import { type SinceUnit, sinceUnits } from "../pieces.js";
import type { Progress, RereviewAnswer, ReviewView } from "../types.js";

/**
 * The since view's units under the view's marks (sinceUnits): only what
 * it shows (CAR-444), or, `full` (the full diff's per-file state: its
 * dots and "needs eyes"), every rest too, as the full diff shows every
 * unreviewed line (principle 2). Without an interdiff the since view counts
 * whole clusters, though it draws no line: every rest. The page's (src/web/files/since.ts) and the
 * agent's `progress` (CAR-451) alike.
 */
export function unitsOf(
	answer: RereviewAnswer,
	view: ReviewView,
	full = false,
): SinceUnit[] {
	const viewFiles = new Map(view.files.map((f) => [f.index, f]));
	return sinceUnits(
		answer.files,
		answer.from,
		(index) => viewFiles.get(index)?.clusters ?? [],
		view.sinceMarks,
		full || answer.interdiff !== "available" ? "all" : "shown",
	);
}

/**
 * The since view's progress (owner: "the progress bar should also be
 * related to the current view"): its units in the clusters unit, their
 * shown lines in lines, the files with any in files.
 */
export function sinceProgress(units: readonly SinceUnit[]): Progress {
	const clusters = { total: 0, reviewed: 0, crossedOff: 0 };
	const lines = { total: 0, reviewed: 0, crossedOff: 0 };
	const byFile = new Map<number, SinceUnit[]>();
	for (const u of units) {
		clusters.total++;
		lines.total += u.lines;
		if (u.state === "reviewed") {
			clusters.reviewed++;
			lines.reviewed += u.lines;
		} else if (u.state === "crossed-off") {
			clusters.crossedOff++;
			lines.crossedOff += u.lines;
		}
		byFile.set(u.index, [...(byFile.get(u.index) ?? []), u]);
	}
	const files = { total: 0, reviewed: 0, crossedOff: 0, done: 0 };
	for (const list of byFile.values()) {
		files.total++;
		const done = list.every((u) => u.state !== "unreviewed");
		if (done) files.done++;
		if (list.every((u) => u.state === "crossed-off")) files.crossedOff++;
		else if (done) files.reviewed++;
	}
	return { clusters, lines, files };
}
