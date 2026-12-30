import { layoutViews } from "../../shared/layoutMarks";
import { intersect, size } from "../../shared/lineRanges";
import {
	crossedCount,
	marksOf,
	reviewedCount,
	type SincePiece,
	type SinceUnit,
} from "../../shared/pieces";
import { fileFlags, withoutWhitespaceOnly } from "../../shared/progress";
import { overlayCarries } from "../../shared/rereview/overlay";
import { sinceProgress, unitsOf } from "../../shared/rereview/sinceProgress";
import type {
	ClusterView,
	FileView,
	MarkdownSkipped,
	RereviewAnswer,
	ReviewView,
	StateChange,
} from "../../shared/types";
import { overlayReview, type PendingChange } from "./stateSync";
import type { Unit } from "./unit";

/**
 * What a to-read count counts in: the page's unit, or clusters (the
 * engine's own count, as fullDiffToRead's: something to read at all, never
 * shown as a number, CAR-532).
 */
export type CountUnit = Unit | "clusters";

// The page's and the agent's `progress` (CAR-451) share these.
export { sinceProgress, unitsOf };

/**
 * The review to show: the engine's provisional carries laid over the
 * served view only while it is no patch set yet (a started one has its
 * marks in the fold, as the server guards too), and the reviewer's pending
 * states over that, so a human mark always wins over a carry (principle 2:
 * an untick the reviewer made never snaps back to the engine's mark).
 */
export function shownView(
	raw: ReviewView,
	answer: RereviewAnswer | null,
	pending: ReadonlyMap<string, PendingChange>,
): ReviewView {
	// A key with a pending change is the reviewer's: no carry lands on it
	// (not even its `carried` tag).
	const theirs =
		answer && pending.size > 0
			? {
					...answer,
					files: answer.files.map((f) => ({
						...f,
						clusters: f.clusters.filter((c) => !pending.has(c.key)),
					})),
				}
			: answer;
	const carried =
		raw.patchset === null && theirs ? overlayCarries(raw, theirs) : raw;
	return overlayReview(carried, pending);
}

/** One cluster of the engine's answer: its kind, and its source for carried and gone. */
export type KindEntry = RereviewAnswer["files"][number]["clusters"][number];

/** What the engine says about one file of the viewed snapshot. */
export interface FileSince {
	/** Each cluster key's entry (gone keys are the compared patch set's). */
	kinds: Map<string, KindEntry>;
	conflict: boolean;
	/**
	 * Its since pieces are cut at Markdown blocks (CAR-167, the since
	 * answer's flag): the Rendered view is offered in this comparison.
	 */
	markdownBlocks?: true;
	/** Over the size cap in this comparison (CAR-365): Rendered shown disabled. */
	markdownSkipped?: MarkdownSkipped;
	/** The interdiff changes it at file level: its file-level cluster is to read here (CAR-444). */
	fileLevelSince?: true;
	/**
	 * The full diff still has unreviewed clusters in it (with "Ignore
	 * whitespace" on, not counting whitespace-only ones): with no unit
	 * left, the file is unchanged since, never "carried" (eyesOf, CAR-444).
	 */
	unreviewed?: boolean;
	/**
	 * The file's units (sinceUnits) not marked yet, by kind: what its
	 * header chips count, dropping as pieces are marked; `carried` counts
	 * the view's clusters that carry a mark (the view decides).
	 */
	counts: {
		reworked: number;
		new: number;
		gone: number;
		carried: number;
		reverted: number;
		removed: number;
		/** Clusters whose carried mark the reviewer replaced (no chip). */
		unticked: number;
	};
	/** Its units not marked yet: how many, and their lines. */
	left: { units: number; lines: number };
	/**
	 * It has units at all, marked or not: it changed in this comparison,
	 * so with nothing left it was read here, never "unchanged since"
	 * (eyesOf, CAR-445).
	 */
	changed?: true;
}

/**
 * How many whitespace-only changes `units` are, for the `~`: a cluster's
 * units (its old and new pieces) as one, each unit without a cluster (a
 * piece of an earlier patch set's cluster this one no longer has) on its
 * own.
 */
function leftOutOf(units: readonly SinceUnit[]): number {
	const clusters = new Set<string>();
	let alone = 0;
	for (const u of units) {
		if (u.cluster === undefined) alone++;
		else clusters.add(`${u.index}:${u.cluster}`);
	}
	return clusters.size + alone;
}

/**
 * The since view's units as its bar counts them: with "Ignore whitespace"
 * on, without the whitespace-only ones (SinceUnit.whitespaceOnly, judged
 * on the interdiff, CAR-218), as countedProgress leaves them out of the
 * full diff's; and how many that left out for the `~` (a cluster's units
 * as one, each unit without a cluster on its own). The same list with the
 * switch off.
 */
export function countedUnits(
	units: readonly SinceUnit[],
	ignoreWhitespace: boolean,
): { units: readonly SinceUnit[]; leftOut: number } {
	if (!ignoreWhitespace || !units.some((u) => u.whitespaceOnly)) {
		return { units, leftOut: 0 };
	}
	const counted = units.filter((u) => !u.whitespaceOnly);
	return {
		units: counted,
		leftOut: leftOutOf(units.filter((u) => u.whitespaceOnly)),
	};
}

/**
 * One file's units as its header, chips and dot count them: as
 * countedUnits, unless the file is nothing but whitespace-only units
 * (decided by its since units, not its snapshot clusters): then they all
 * count, its own marks shown.
 */
export function countedFileUnits(
	units: readonly SinceUnit[],
	ignoreWhitespace: boolean,
): { units: readonly SinceUnit[]; leftOut: number } {
	const nothingElse = units.length > 0 && units.every((u) => u.whitespaceOnly);
	return nothingElse
		? { units, leftOut: 0 }
		: countedUnits(units, ignoreWhitespace);
}

/**
 * Whether `changes` (marks on one file) finish it in the since view, by
 * its units as its header counts them (countedFileUnits), not by the
 * snapshot's clusters: something of them is unmarked now and nothing
 * once the changes apply. So a file never closes while a unit its header
 * counts is unmarked (CAR-218). Undefined for a file the engine didn't
 * answer: the caller judges it by its clusters.
 */
export function unitsFinish(
	answer: RereviewAnswer,
	view: ReviewView,
	index: number,
	path: string,
	changes: readonly StateChange[],
	ignoreWhitespace: boolean,
): boolean | undefined {
	const file = answer.files.find((f) => f.index === index);
	if (!file) return undefined;
	const one = { ...answer, files: [file] };
	const left = (v: ReviewView) =>
		countedFileUnits(unitsOf(one, v), ignoreWhitespace).units.some(
			(u) => u.state === "unreviewed",
		);
	if (!left(view)) return false;
	const pending = new Map<string, PendingChange>(
		changes.map((change, version) => [
			change.key,
			{ change, revision: view.revision, path, version, since: 0 },
		]),
	);
	return !left(overlayReview(view, pending));
}

const rangesSize = (r: readonly (readonly [number, number])[] = []) =>
	r.reduce((n, [a, b]) => n + (b - a), 0);

/**
 * Whether `changes` only add marks to the view (ticks, cross-offs), never
 * take any away (an untick, a reset): a deferred move-on judges only
 * those (CAR-445). A cluster counts its marked lines, a since mark its
 * marked lines on both sides.
 */
export function marksMore(
	view: ReviewView,
	changes: readonly StateChange[],
): boolean {
	const clusters = new Map(
		view.files.flatMap((f) => f.clusters.map((c) => [c.key, c] as const)),
	);
	return changes.every((change) => {
		if (change.sinceMark) {
			const m = change.sinceMark;
			const was = view.sinceMarks?.find(
				(s) => s.since === m.since && s.path === m.path,
			);
			const size = (x: typeof m | undefined) =>
				x
					? rangesSize(x.reviewed.old) +
						rangesSize(x.reviewed.new) +
						rangesSize(x.crossed.old) +
						rangesSize(x.crossed.new)
					: 0;
			return size(m) > size(was);
		}
		const c = clusters.get(change.key);
		if (!c) return false;
		const marked = (
			state: ClusterView["state"],
			reviewed?: readonly (readonly [number, number])[],
			crossed?: readonly (readonly [number, number])[],
		) =>
			state === "unreviewed"
				? rangesSize(reviewed) + rangesSize(crossed)
				: c.lines;
		return (
			marked(change.state, change.reviewedLines, change.crossedLines) >
			marked(c.state, c.reviewedLines, c.crossedLines)
		);
	});
}

/**
 * What the engine says, by file index, over the view's files and marks.
 * With "Ignore whitespace" on, a file's counts leave its whitespace-only
 * units out (countedFileUnits). `full`: for the full diff (the base on
 * the branch, a newer head viewed), whose dots and "needs eyes" count
 * every unreviewed line, never only the since view's (unitsOf).
 */
export function sinceByFile(
	answer: RereviewAnswer,
	view: ReviewView,
	ignoreWhitespace = false,
	full = false,
): Map<number, FileSince> {
	const out = new Map<number, FileSince>();
	const viewFiles = new Map(view.files.map((f) => [f.index, f]));
	for (const file of answer.files) {
		out.set(file.index, {
			kinds: new Map(file.clusters.map((c) => [c.key, c])),
			conflict: file.conflict,
			...(file.markdownBlocks ? { markdownBlocks: true as const } : {}),
			...(file.markdownSkipped
				? { markdownSkipped: file.markdownSkipped }
				: {}),
			...(file.fileLevelSince ? { fileLevelSince: true as const } : {}),
			unreviewed: (() => {
				const whole = viewFiles.get(file.index);
				if (!whole) return false;
				const f = ignoreWhitespace ? withoutWhitespaceOnly(whole) : whole;
				return f.clusters.some((c) => c.state === "unreviewed");
			})(),
			counts: {
				reworked: 0,
				new: 0,
				gone: 0,
				reverted: 0,
				removed: 0,
				unticked: 0,
				carried:
					viewFiles.get(file.index)?.clusters.filter((c) => c.carried).length ??
					0,
			},
			left: { units: 0, lines: 0 },
		});
	}
	const byIndex = new Map<number, SinceUnit[]>();
	for (const u of unitsOf(answer, view, full)) {
		const list = byIndex.get(u.index);
		if (list) list.push(u);
		else byIndex.set(u.index, [u]);
	}
	const counted = [...byIndex.entries()].flatMap(
		([, list]) => countedFileUnits(list, ignoreWhitespace).units,
	);
	for (const u of counted) {
		const info = out.get(u.index);
		if (!info) continue;
		// Counted units, as the header counts them: with "Ignore whitespace"
		// on, whitespace-only units next to other changes are left out, but
		// a file changed here by whitespace alone keeps them all
		// (countedFileUnits), so it is still `changed`: "read since" once
		// marked, never "unchanged since".
		info.changed = true;
		if (u.state !== "unreviewed") continue;
		info.counts[u.kind]++;
		info.left.units++;
		info.left.lines += u.open;
	}
	return out;
}

/** The answer's files past the view's: everything the reviewer saw of them was undone. */
export function goneFiles(
	answer: RereviewAnswer,
	view: ReviewView,
): RereviewAnswer["files"] {
	const indexes = new Set(view.files.map((f) => f.index));
	return answer.files.filter(
		(f) =>
			!indexes.has(f.index) &&
			(f.clusters.some((c) => c.kind === "gone") ||
				(f.pieces?.length ?? 0) > 0),
	);
}

/**
 * A gone file (goneFiles) as a file the diff and the search read: no
 * clusters of its own, its lines are the since view's hunks.
 */
export function goneFileView(file: {
	index: number;
	path: string;
	gone?: RereviewAnswer["files"][number]["gone"];
}): FileView {
	// How the interdiff changes it (CAR-565): one deleted since is a
	// deleted file, as the full diff lists one.
	const gone = file.gone;
	return {
		index: file.index,
		path: file.path,
		status: gone?.status ?? "modified",
		...(gone?.oldPath !== undefined ? { oldPath: gone.oldPath } : {}),
		binary: false,
		submodule: false,
		additions: gone?.additions ?? 0,
		deletions: gone?.deletions ?? 0,
		clusters: [],
		done: false,
		reviewed: false,
		crossedOff: false,
	};
}

/**
 * A gone file's +n −m on one chapter's since page (CAR-565): the lines of
 * the pieces placed there (`whole`: positions in the file's `pieces`),
 * never the whole file's when it is cut over chapters.
 */
export function gonePartCount(
	pieces: readonly SincePiece[] | undefined,
	whole: readonly number[],
): { additions: number; deletions: number } {
	let additions = 0;
	let deletions = 0;
	for (const i of whole) {
		const p = pieces?.[i];
		// A file-level piece has no lines (its line 0 is the change itself).
		if (!p || p.file !== undefined) continue;
		additions += rangesSize(p.new);
		deletions += rangesSize(p.old);
	}
	return { additions, deletions };
}

/**
 * How much is still to read in the unit: the since view's units not
 * marked yet (its pieces: what changed since, CAR-444). Files: those with any. `units` are the bar's own
 * (countedUnits): with "Ignore whitespace" on, a file of nothing else
 * counts nowhere on the bar, its "to read" included, though its row and
 * header keep their counts (sinceByFile).
 */
export function toReadCount(
	units: readonly SinceUnit[],
	unit: CountUnit,
): number {
	let n = 0;
	const files = new Set<number>();
	for (const u of units) {
		if (u.state !== "unreviewed") continue;
		files.add(u.index);
		n += unit === "lines" ? u.open : 1;
	}
	return unit === "files" ? files.size : n;
}

/**
 * "N to read" as the bar shows it: in the unit, but never 0 while
 * something is to read. In lines, changes without changed lines (a mode
 * change, a rename) weigh nothing: while only they are left, the files
 * holding them are counted instead (principle 2, CAR-532).
 */
export function shownToRead(
	count: (unit: CountUnit) => number,
	unit: Unit,
): number {
	const n = count(unit);
	if (n > 0 || unit !== "lines" || count("clusters") === 0) return n;
	return Math.max(1, count("files"));
}

/**
 * The full diff's "to read" (it counts the snapshot's clusters): the
 * view's clusters the engine lists as reworked or new, not reviewed or
 * crossed off yet, in the unit (lines: the ones not marked). With
 * "Ignore whitespace" on, the bar's own files (withoutWhitespaceOnly):
 * whitespace-only clusters count nowhere, a file of nothing else included.
 */
export function toReadClusters(
	answer: RereviewAnswer,
	view: ReviewView,
	unit: CountUnit,
	ignoreWhitespace: boolean,
): number {
	let n = 0;
	for (const inFile of toReadByFile(answer, view, unit, ignoreWhitespace)) {
		n += unit === "files" ? (inFile.count > 0 ? 1 : 0) : inFile.count;
	}
	return n;
}

/**
 * toReadClusters by file: each file's index and what it has to read.
 */
function toReadByFile(
	answer: RereviewAnswer,
	view: ReviewView,
	unit: CountUnit,
	ignoreWhitespace: boolean,
): { index: number; count: number }[] {
	const kinds = new Map(
		answer.files.flatMap((f) => f.clusters.map((c) => [c.key, c.kind])),
	);
	const toRead = (c: ClusterView) => {
		const kind = kinds.get(c.key);
		return (kind === "reworked" || kind === "new") && c.state === "unreviewed";
	};
	const open = (c: ClusterView) => c.lines - reviewedCount(c) - crossedCount(c);
	return view.files.map((whole) => {
		const file = ignoreWhitespace ? withoutWhitespaceOnly(whole) : whole;
		let count = 0;
		// Under a custom layout the full diff's boxes are its layout clusters
		// (CAR-240): one to read while any of its parts' clusters is, its
		// lines those parts' lines not marked yet.
		const views = layoutViews(file);
		if (views) {
			for (const c of file.clusters) {
				if (c.kind !== "lines" && toRead(c))
					count += unit === "lines" ? open(c) : 1;
			}
			for (const lv of views) {
				const parts = lv.parts.filter((p) => toRead(p.whole));
				if (parts.length === 0 || lv.view.state !== "unreviewed") continue;
				if (unit !== "lines") {
					count += 1;
					continue;
				}
				for (const { whole: c, lines } of parts) {
					const marks = marksOf(c);
					count +=
						size(lines) -
						size(intersect(marks.reviewed, lines)) -
						size(intersect(marks.crossed, lines));
				}
			}
			return { index: whole.index, count };
		}
		for (const c of file.clusters) {
			if (toRead(c)) count += unit === "lines" ? open(c) : 1;
		}
		return { index: whole.index, count };
	});
}

/** The engine's reviewed clusters gone, in every file of its answer. */
export function goneCount(answer: RereviewAnswer): number {
	return answer.files.reduce(
		(n, f) => n + f.clusters.filter((c) => c.kind === "gone").length,
		0,
	);
}

/**
 * The connector's "to read" for the comparison open in the full diff
 * (CAR-266): clusters are the bar's own count there (toReadClusters, the
 * snapshot's clusters as marked, "Ignore whitespace" as the bar reads
 * it); files are those with any, plus every conflicted file, as the since
 * view's connector counts them (liveToRead): a conflict always counts on
 * the card, though the bar's files unit leaves a conflicted file with
 * nothing else to read out. Gone: the engine's (goneCount; the full diff
 * shows none of them).
 */
export function fullDiffToRead(
	answer: RereviewAnswer,
	view: ReviewView,
	since: Map<number, FileSince>,
	ignoreWhitespace: boolean,
): RereviewAnswer["toRead"] & { gone: number } {
	const files = new Set<number>();
	let clusters = 0;
	for (const f of toReadByFile(answer, view, "clusters", ignoreWhitespace)) {
		if (f.count > 0) files.add(f.index);
		clusters += f.count;
	}
	for (const [index, info] of since) if (info.conflict) files.add(index);
	return { files: files.size, clusters, gone: goneCount(answer) };
}

/**
 * The file as the since view counts it (its header meter and sentence):
 * one cluster per unit, with the unit's lines and state.
 */
export function unitsFile(
	file: FileView,
	units: readonly SinceUnit[],
): FileView {
	const clusters: ClusterView[] = units.map((u, i) => ({
		key: `unit:${i}`,
		kind: "lines",
		oldStart: 0,
		oldCount: 0,
		newStart: 0,
		newCount: 0,
		removed: [],
		added: [],
		lines: u.lines,
		state: u.state,
	}));
	// Units, not the snapshot's clusters: no layout reads them.
	const { layout: _, ...rest } = file;
	return { ...rest, clusters, ...fileFlags(clusters) };
}

/**
 * The connector's "to read" for the comparison on screen: the bar's own
 * units (countedUnits, as toReadCount reads them) not marked yet, and the
 * files with any or with a conflict.
 */
export function liveToRead(
	since: Map<number, FileSince>,
	units: readonly SinceUnit[],
): RereviewAnswer["toRead"] & { gone: number } {
	const files = new Set<number>();
	let clusters = 0;
	let gone = 0;
	for (const u of units) {
		if (u.state !== "unreviewed") continue;
		files.add(u.index);
		clusters++;
		if (u.kind === "gone") gone++;
	}
	for (const [index, info] of since) if (info.conflict) files.add(index);
	return { files: files.size, clusters, gone };
}

/** The tree's dot for a file in a comparison (eyesOf). */
export type Eyes = "read" | "carried" | "unchanged" | "readSince";

/**
 * The tree's dot for a file in a comparison the engine has answered:
 * "read" when anything in it needs eyes (a unit not marked, by the units
 * `since` was counted with: the since view's own, or the full diff's
 * every rest; or a conflict); "unchanged" when nothing of the since view
 * is left but the full diff still has unreviewed lines (unchanged since
 * the compared patch set, never reviewed there: not carried, CAR-444),
 * or "readSince" when the file did change here and the reviewer marked
 * all of that (CAR-445: a changed file is never "unchanged since");
 * "carried" when
 * nothing is left anywhere; null without an answer for it.
 */
export function eyesOf(
	_file: FileView,
	since: FileSince | undefined,
): Eyes | null {
	if (!since) return null;
	if (since.conflict || since.left.units > 0) {
		return "read";
	}
	if (since.unreviewed !== true) return "carried";
	// `changed` counts as the header does (countedFileUnits): with "Ignore
	// whitespace" on, a file whose only change since is whitespace still
	// counts as changed, so it never reads "unchanged since".
	return since.changed === true || since.fileLevelSince === true
		? "readSince"
		: "unchanged";
}

/**
 * Everything is carried: nothing to read and nothing gone, anywhere. With
 * "Ignore whitespace" leaving some units out, `counted` is what is left
 * (countedUnits): the engine's to-read is every unit as nothing was
 * marked, so nothing to read is none of them (any marks the reviewer made
 * since only add units: an untick).
 */
export function nothingSince(
	answer: RereviewAnswer,
	since: Map<number, FileSince>,
	counted?: readonly SinceUnit[],
): boolean {
	if (
		counted
			? counted.length > 0
			: answer.toRead.clusters > 0 || answer.toRead.files > 0
	) {
		return false;
	}
	if (answer.files.some((f) => f.clusters.some((c) => c.kind === "gone"))) {
		return false;
	}
	for (const s of since.values()) if (s.conflict) return false;
	return true;
}
