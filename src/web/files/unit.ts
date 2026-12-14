import { useState } from "react";
import { unitClusters } from "../../shared/layoutMarks";
import { size } from "../../shared/lineRanges";
import { withoutWhitespaceOnly } from "../../shared/progress";
import type { Counts, FileView, Progress } from "../../shared/types";

/**
 * The unit every count on the Files page is shown in. Lines and files only:
 * a count of clusters isn't shown anywhere (CAR-532).
 */
export type Unit = "lines" | "files";

export const UNITS: { id: Unit; label: string }[] = [
	{ id: "lines", label: "Lines" },
	{ id: "files", label: "Files" },
];

export const UNIT_STORAGE_KEY = "crb.files.unit";

const isUnit = (value: unknown): value is Unit =>
	UNITS.some((u) => u.id === value);

/**
 * The remembered unit; lines when storage is empty, unknown (a `clusters`
 * kept from before CAR-532 too) or unavailable.
 */
export function readUnit(): Unit {
	try {
		const stored = localStorage.getItem(UNIT_STORAGE_KEY);
		return isUnit(stored) ? stored : "lines";
	} catch {
		return "lines";
	}
}

/** Remembers the unit for this viewer; silently does nothing without storage. */
export function writeUnit(unit: Unit): void {
	try {
		localStorage.setItem(UNIT_STORAGE_KEY, unit);
	} catch {
		// Storage is a convenience only.
	}
}

export function useUnit(): [Unit, (unit: Unit) => void] {
	const [unit, setUnit] = useState(readUnit);
	return [
		unit,
		(next) => {
			setUnit(next);
			writeUnit(next);
		},
	];
}

/** Reviewed out of what isn't crossed off, floored; 100 when nothing is left to review. */
export function percent({ total, reviewed, crossedOff }: Counts): number {
	const denominator = total - crossedOff;
	return denominator === 0 ? 100 : Math.floor((reviewed / denominator) * 100);
}

export function pageCounts(progress: Progress, unit: Unit): Counts {
	const { total, reviewed, crossedOff } = progress[unit];
	return { total, reviewed, crossedOff };
}

/**
 * Clusters neither reviewed nor crossed off: never shown as a number, only
 * what keeps the page from looking finished (principle 2).
 */
export const clustersLeft = (progress: Progress) =>
	progress.clusters.total -
	progress.clusters.reviewed -
	progress.clusters.crossedOff;

/** Files not done: what the bar names while lines look finished. */
export const filesLeft = (progress: Progress) =>
	progress.files.total - progress.files.done;

/**
 * The page's percentage in the unit. Clusters without changed lines (a rename,
 * a mode change) weigh nothing in lines, so while any cluster is left the
 * percentage stays below 100 (0 when the unit has nothing to count):
 * nothing unreviewed may look finished.
 */
export function pagePercent(progress: Progress, unit: Unit): number {
	const counts = pageCounts(progress, unit);
	return capped(percent(counts), counts, clustersLeft(progress));
}

/** Caps a percentage below 100 while clusters are left (0 if nothing counts). */
function capped(value: number, counts: Counts, left: number): number {
	if (left === 0) return value;
	return counts.total === counts.crossedOff ? 0 : Math.min(value, 99);
}

/**
 * Everything the unit still counts was crossed off, and no cluster is left:
 * say "nothing left to review" rather than a bare 100%.
 */
export function nothingLeft(progress: Progress, unit: Unit): boolean {
	const counts = pageCounts(progress, unit);
	return (
		counts.total > 0 &&
		counts.total === counts.crossedOff &&
		clustersLeft(progress) === 0
	);
}

export interface FileUnitProgress {
	/** Counts behind the meter: clusters when the file has no changed lines. */
	counts: Counts;
	/** Never 100 while a cluster is unreviewed. */
	percent: number;
	/** "3 / 8" (reviewed / not crossed off), or null when `status` says it all. */
	fraction: string | null;
	/**
	 * "done", "crossed off" or "not done", when there's no fraction
	 * (see formatFileProgress for a partly crossed-off "done").
	 */
	status: string | null;
	/** Unreviewed clusters: never shown as a number, only what keeps the file unfinished. */
	clustersLeft: number;
	/** Crossed-off lines of a done file that isn't wholly crossed off (it counts reviewed). */
	partlyCrossedOff: number;
	/**
	 * Such a file has a crossed-off part at all: also one without lines (a
	 * rename crossed off), which `partlyCrossedOff` can't count.
	 */
	partlyCrossed: boolean;
	/** The fraction looks finished but clusters without changed lines are left. */
	hiddenLeft: boolean;
}

/** A file not done whose counts say nothing (no changed lines, or all crossed off). */
const NOT_DONE = "not done";

/** Weighs a cluster by its lines (a partly reviewed one's reviewed lines count). */
const BY_LINES = (lines: number) => lines;
const BY_CLUSTER = () => 1;

/** A file's clusters as the clusters unit counts them: its layout clusters (CAR-240). */
function clusterCounts(file: FileView, weight: (lines: number) => number) {
	const counts: Counts = { total: 0, reviewed: 0, crossedOff: 0 };
	for (const c of unitClusters(file)) {
		const w = weight(c.lines);
		counts.total += w;
		const crossed = weight === BY_LINES ? size(c.crossedLines ?? []) : 0;
		if (c.state === "reviewed") {
			counts.reviewed += w - crossed;
			counts.crossedOff += crossed;
		} else if (c.state === "crossed-off") counts.crossedOff += w;
		else if (weight === BY_LINES) {
			counts.reviewed += size(c.reviewedLines ?? []);
			counts.crossedOff += crossed;
		}
	}
	return counts;
}

/**
 * One file's progress in the unit, by the same rules as the page's bar. A
 * file counts crossed off only when every cluster is; a done file with any
 * reviewed cluster counts as reviewed.
 */
export function fileUnitProgress(file: FileView, unit: Unit): FileUnitProgress {
	// Its units: its layout clusters under a custom layout (CAR-240).
	const units = unitClusters(file);
	const clustersLeft = units.filter((c) => c.state === "unreviewed").length;
	// The server's rule (FileView.reviewed), not re-derived here.
	const reviewed = file.reviewed;
	const partlyCrossedOff =
		file.done && !file.crossedOff
			? clusterCounts(file, BY_LINES).crossedOff
			: 0;
	const partlyCrossed =
		file.done &&
		!file.crossedOff &&
		units.some(
			(c) => c.state === "crossed-off" || size(c.crossedLines ?? []) > 0,
		);
	const base = {
		clustersLeft,
		partlyCrossedOff,
		partlyCrossed,
		hiddenLeft: false,
	};
	// A finished file: "crossed off" when all of it is, else "done" (plus
	// how much was crossed off, when formatted).
	const finished = file.crossedOff ? "crossed off" : "done";
	if (unit === "files") {
		const counts = {
			total: 1,
			reviewed: reviewed ? 1 : 0,
			crossedOff: file.crossedOff ? 1 : 0,
		};
		return {
			...base,
			counts,
			percent: percent(counts),
			fraction: file.done ? null : "0 / 1",
			status: file.done ? finished : null,
		};
	}
	let counts = clusterCounts(file, BY_LINES);
	const noLines = counts.total === 0;
	if (noLines) counts = clusterCounts(file, BY_CLUSTER);
	const value = capped(percent(counts), counts, clustersLeft);
	// Nothing to show as a fraction: no changed lines, or all of what's left
	// in the unit was crossed off.
	if (file.crossedOff || noLines || counts.total === counts.crossedOff) {
		return {
			...base,
			counts,
			percent: value,
			fraction: null,
			status: file.done ? finished : NOT_DONE,
		};
	}
	return {
		...base,
		counts,
		percent: value,
		fraction: `${counts.reviewed} / ${counts.total - counts.crossedOff}`,
		status: null,
		hiddenLeft:
			clustersLeft > 0 &&
			counts.total - counts.reviewed - counts.crossedOff === 0,
	};
}

export interface FormatOptions {
	/** "3 / 8 lines" rather than "3 / 8". */
	withUnit?: boolean;
	/** "done · ⊘3" rather than "done · 3 lines crossed off". */
	short?: boolean;
}

/** "lines", or "line" when `count` is 1. */
export function unitWord(unit: Unit, count?: number): string {
	const plural = UNITS.find((u) => u.id === unit)?.label.toLowerCase() ?? unit;
	return count === 1 ? plural.replace(/s$/, "") : plural;
}

export function formatFileProgress(
	p: FileUnitProgress,
	unit: Unit,
	opts: FormatOptions = {},
): string {
	if (p.status === "done" && p.partlyCrossedOff > 0) {
		return opts.short
			? `done · ⊘${p.partlyCrossedOff}`
			: `done · ${crossedOffLines(p.partlyCrossedOff)}`;
	}
	// Only a part without lines crossed off (a rename): said, with no number.
	if (p.status === "done" && p.partlyCrossed) {
		return opts.short ? "done · ⊘" : "done · crossed off";
	}
	if (p.status !== null || p.fraction === null) return p.status ?? "";
	let text = p.fraction;
	if (opts.withUnit && unit !== "files") {
		const shown = p.counts.total - p.counts.crossedOff;
		text += ` ${unitWord(unit, shown)}`;
	}
	// Every line reviewed, but a change without lines (a rename, a mode
	// change) isn't: never a finished-looking fraction (principle 2).
	if (p.hiddenLeft) text += ` · ${NOT_DONE}`;
	return text;
}

/** "3 lines crossed off". */
export const crossedOffLines = (n: number) =>
	`${n} ${unitWord("lines", n)} crossed off`;

/**
 * The file's progress as a sentence with the exact numbers, for tooltips and
 * screen readers: "3 of 8 lines reviewed, 2 crossed off", or the status.
 */
export function describeFileProgress(file: FileView, unit: Unit): string {
	const p = fileUnitProgress(file, unit);
	if (p.status !== null) return formatFileProgress(p, unit);
	const { counts } = p;
	const crossed =
		counts.crossedOff > 0 ? `, ${counts.crossedOff} crossed off` : "";
	const left = p.hiddenLeft ? ", a change without changed lines left" : "";
	const shown = counts.total - counts.crossedOff;
	return `${counts.reviewed} of ${shown} ${unitWord(unit, shown)} reviewed${crossed}${left}`;
}

export interface FolderUnitProgress {
	/**
	 * The folder's files' counts summed in the unit (clusters when none of
	 * them has changed lines: `noLines`), behind its meter.
	 */
	counts: Counts;
	/** In lines, none of its files has changed lines: `counts` are its clusters, never said as lines. */
	noLines: boolean;
	/** Unreviewed clusters in any of its files. */
	clustersLeft: number;
	/** Files not done. */
	filesLeft: number;
	/** Every file is done (reviewed or crossed off). */
	done: boolean;
	/** Every file is wholly crossed off. */
	crossedOff: boolean;
	additions: number;
	deletions: number;
}

/**
 * A folder's accumulated progress: its files' counts summed, by the same
 * rules as a file's. Done only when every file is; a cluster left anywhere
 * keeps it unfinished (the meter `incomplete`), whatever the counts say.
 */
export function folderUnitProgress(
	files: readonly FileView[],
	unit: Unit,
): FolderUnitProgress {
	const sum = (weight: (lines: number) => number): Counts => {
		const counts: Counts = { total: 0, reviewed: 0, crossedOff: 0 };
		for (const file of files) {
			const c = clusterCounts(file, weight);
			counts.total += c.total;
			counts.reviewed += c.reviewed;
			counts.crossedOff += c.crossedOff;
		}
		return counts;
	};
	let counts: Counts;
	let noLines = false;
	if (unit === "files") {
		counts = { total: 0, reviewed: 0, crossedOff: 0 };
		for (const file of files) {
			const c = fileUnitProgress(file, "files").counts;
			counts.total += c.total;
			counts.reviewed += c.reviewed;
			counts.crossedOff += c.crossedOff;
		}
	} else {
		counts = sum(BY_LINES);
		if (counts.total === 0) {
			counts = sum(BY_CLUSTER);
			noLines = true;
		}
	}
	return {
		counts,
		noLines,
		clustersLeft: files.reduce(
			(n, f) =>
				n + unitClusters(f).filter((c) => c.state === "unreviewed").length,
			0,
		),
		filesLeft: files.filter((f) => !f.done).length,
		done: files.every((f) => f.done),
		crossedOff: files.length > 0 && files.every((f) => f.crossedOff),
		additions: files.reduce((n, f) => n + f.additions, 0),
		deletions: files.reduce((n, f) => n + f.deletions, 0),
	};
}

/**
 * A folder's progress with the exact numbers, for its row's name and
 * tooltip: "3 / 8 lines · 2 files left", "1 / 3 files", "done" or
 * "crossed off". Files left are always said while any is, so a folder never
 * reads finished while something in it is unreviewed.
 */
export function describeFolderProgress(
	p: FolderUnitProgress,
	unit: Unit,
): string {
	if (p.done) return p.crossedOff ? "crossed off" : "done";
	const shown = p.counts.total - p.counts.crossedOff;
	const left = `${p.filesLeft} ${unitWord("files", p.filesLeft)} left`;
	if (unit === "files")
		return `${p.counts.reviewed} / ${shown} ${unitWord(unit, shown)}`;
	if (shown === 0 || p.noLines) return left;
	return `${p.counts.reviewed} / ${shown} ${unitWord(unit, shown)} · ${left}`;
}

/**
 * A file as its row, header and meter count it: with "Ignore whitespace"
 * on, without its whitespace-only clusters (withoutWhitespaceOnly); a
 * file of nothing else as it is, its own marks shown (the page's bar
 * leaves it out: countedProgress).
 */
export function countedFile(
	file: FileView,
	ignoreWhitespace: boolean,
): FileView {
	if (!ignoreWhitespace) return file;
	const counted = withoutWhitespaceOnly(file);
	return counted.clusters.length > 0 ? counted : file;
}

/**
 * A folder's files as its row counts them: with "Ignore whitespace" on,
 * each without its whitespace-only clusters, and a file of nothing else
 * left out, as the page's bar leaves it out, unless every file is one
 * (then they show as they are).
 */
export function countedFolder(
	files: readonly FileView[],
	ignoreWhitespace: boolean,
): readonly FileView[] {
	if (!ignoreWhitespace) return files;
	const counted = files
		.map(withoutWhitespaceOnly)
		.filter((f, i) => f.clusters.length > 0 || files[i]?.clusters.length === 0);
	return counted.length > 0 ? counted : files;
}
