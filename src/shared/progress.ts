import { noteFiltered, unitClusters } from "./layoutMarks.js";
import { size } from "./lineRanges.js";
import type { ClusterView, Counts, FileView, Progress } from "./types.js";

/** A file's flags from its clusters' states (see FileView). */
export function fileFlags(
	clusters: ClusterView[],
): Pick<FileView, "done" | "reviewed" | "crossedOff"> {
	const any = clusters.length > 0;
	return {
		done: any && clusters.every((c) => c.state !== "unreviewed"),
		// A done file counts as crossed off only when every cluster is; one
		// with any reviewed cluster counts as reviewed (owner: "Otherwise it
		// should count as reviewed"). A file with any unreviewed cluster is
		// neither.
		reviewed:
			any &&
			clusters.every((c) => c.state !== "unreviewed") &&
			clusters.some((c) => c.state === "reviewed"),
		crossedOff: any && clusters.every((c) => c.state === "crossed-off"),
	};
}

/** The whole review's progress from its files (server and client alike). */
export function reviewProgress(files: FileView[]): Progress {
	const clusters = counts();
	const lines = counts();
	const fileCounts = { ...counts(), done: 0 };
	for (const file of files) {
		// The clusters unit counts the file's units (layout clusters under
		// a custom layout, CAR-240), each done only on its lines; the lines
		// unit counts its clusters' lines, whatever the layout.
		for (const c of unitClusters(file)) {
			clusters.total++;
			if (c.state === "reviewed") clusters.reviewed++;
			else if (c.state === "crossed-off") clusters.crossedOff++;
		}
		for (const c of file.clusters) {
			lines.total += c.lines;
			const crossed = size(c.crossedLines ?? []);
			if (c.state === "reviewed") {
				// Some lines may be crossed off one piece at a time.
				lines.reviewed += c.lines - crossed;
				lines.crossedOff += crossed;
			} else if (c.state === "crossed-off") {
				lines.crossedOff += c.lines;
			} else {
				// Partly marked: unreviewed, but its marked lines count.
				lines.reviewed += size(c.reviewedLines ?? []);
				lines.crossedOff += crossed;
			}
		}
		fileCounts.total++;
		if (file.done) fileCounts.done++;
		if (file.reviewed) fileCounts.reviewed++;
		else if (file.crossedOff) fileCounts.crossedOff++;
	}
	return { clusters, lines, files: fileCounts };
}

function counts(): Counts {
	return { total: 0, reviewed: 0, crossedOff: 0 };
}

/**
 * With "Ignore whitespace" on, the file as progress counts it: its
 * whitespace-only clusters (Cluster.whitespaceOnly) left out, whatever
 * their marks, and its flags from the rest. The same object when it has
 * none; no clusters at all when every one is whitespace-only. A view of
 * the reviewer's choosing (the switch, CAR-156): the clusters stay in the
 * review, shown and markable, and count again with the switch off. Its
 * layout stays: read over the whole file, its whitespace-only layout
 * clusters drop and mixed ones keep their other parts (layoutMarks.ts).
 */
export function withoutWhitespaceOnly(file: FileView): FileView {
	const hit = filtered.get(file.clusters);
	if (hit) return hit.clusters ? { ...file, ...hit } : file;
	if (!file.clusters.some((c) => c.whitespaceOnly)) {
		filtered.set(file.clusters, {});
		return file;
	}
	const clusters = file.clusters.filter((c) => !c.whitespaceOnly);
	noteFiltered(clusters, file.clusters);
	const out = { clusters, ...fileFlags(clusters) };
	filtered.set(file.clusters, out);
	return { ...file, ...out };
}

/**
 * The filtered clusters (and their flags) per file clusters array, so a
 * render with the switch on hands layoutViews the same array each time
 * and its memo holds (CAR-456: a miss rebuilt a large file's layout
 * clusters, ~3 ms, on every render). A mark makes a new array, so a new
 * entry: never a stale one. Empty: nothing to leave out.
 */
const filtered = new WeakMap<
	readonly ClusterView[],
	Partial<Pick<FileView, "clusters" | "done" | "reviewed" | "crossedOff">>
>();

/**
 * The review's progress with "Ignore whitespace" on: every file without
 * its whitespace-only clusters (a file of nothing else counts nowhere,
 * not even in files), and how many clusters (units) that left out.
 */
export function countedProgress(files: FileView[]): {
	progress: Progress;
	leftOut: number;
} {
	let leftOut = 0;
	const counted: FileView[] = [];
	for (const file of files) {
		const shown = withoutWhitespaceOnly(file);
		leftOut += unitClusters(file).length - unitClusters(shown).length;
		if (shown.clusters.length > 0 || file.clusters.length === 0) {
			counted.push(shown);
		}
	}
	return { progress: reviewProgress(counted), leftOut };
}

const addCounts = <C extends Counts>(a: C, b: C): C => {
	const out = { ...a };
	for (const k of Object.keys(b) as (keyof C)[]) {
		(out[k] as number) = (a[k] as number) + (b[k] as number);
	}
	return out;
};

/**
 * Two parts' progress as one (Files changed's bar counts the review's
 * artifacts with the PR's files, the owner's call 2026-12-09): every
 * count, unit by unit, summed.
 */
export function addProgress(a: Progress, b: Progress): Progress {
	return {
		clusters: addCounts(a.clusters, b.clusters),
		lines: addCounts(a.lines, b.lines),
		files: addCounts(a.files, b.files),
	};
}

/**
 * A review's share as one number, where a single one is shown (Home's row,
 * the Overview's button, the verdict's meter): reviewed out of what isn't
 * crossed off, in lines. When the lines look finished but changes without
 * changed lines (renames, mode changes) are left, files stand in, every
 * file not done being one of theirs, so nothing unreviewed looks done
 * (principle 2). Never clusters (CAR-532).
 */
export function shownCoverage(progress: Progress): {
	done: number;
	total: number;
	unit: "lines" | "files";
} {
	const { lines, clusters, files } = progress;
	const left = clusters.total - clusters.reviewed - clusters.crossedOff;
	const lineTotal = lines.total - lines.crossedOff;
	if (left > 0 && lines.reviewed >= lineTotal) {
		return {
			done: files.reviewed,
			total: files.total - files.crossedOff,
			unit: "files",
		};
	}
	return { done: lines.reviewed, total: lineTotal, unit: "lines" };
}
