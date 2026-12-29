/**
 * A file's lines on a card that shows a part of it (CAR-537, spec "The
 * invariant, and how it is enforced", 7): the changed lines the part owns
 * are drawn, in runs that each have a box of their own; every other changed
 * line is counted in exactly one row that names where it is ("12 lines in
 * 2 ›"), never just absent. Pure, so the property test can prove that the
 * lines drawn and the lines counted add up to the file's.
 *
 * Fail closed (principle 2): a line no piece of the part owns is elsewhere,
 * in the chapter `chapterOf` names, or in Unplaced when it names none. A
 * fault in the split shows as lines elsewhere or unplaced, never as fewer
 * lines.
 */

import { union } from "../../shared/lineRanges";
import { lineIndex, type SincePiece } from "../../shared/pieces";
import type { ClusterView, DiffLine, DisplayHunk } from "../../shared/types";
import { type FilePart, type PartPiece, UNPLACED } from "./model";

/** Where a run starts: GitHub's side and line. */
export interface RunStart {
	side: "LEFT" | "RIGHT";
	line: number;
}

/** A run of a hunk's changed lines on a card that shows a part. */
export type PartRun =
	/** Lines of one cluster the part owns: a box of its own. */
	| { kind: "here"; key: string; owns: PartPiece["owns"] }
	/** Lines of another chapter (or Unplaced): one row, none of them drawn. */
	| { kind: "elsewhere"; chapter: string; lines: number; first: RunStart };

/** The hunks as the card draws them: a hunk with a "here" run is drawn; a stretch of hunks with none is one row. */
export type BodyItem =
	| { kind: "hunk"; index: number }
	| {
			kind: "stretch";
			from: number;
			to: number;
			where: { chapter: string; lines: number; first: RunStart }[];
	  };

/** Whether `index` is in the normalized ranges (binary search). */
function inRanges(
	ranges: readonly (readonly [number, number])[],
	index: number,
) {
	let lo = 0;
	let hi = ranges.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		const [s, e] = ranges[mid] as readonly [number, number];
		if (index < s) hi = mid - 1;
		else if (index >= e) lo = mid + 1;
		else return true;
	}
	return false;
}

/** A changed line's place as GitHub names it, and as `chapterOf` reads it. */
function placeOf(line: DiffLine): RunStart | undefined {
	if (line.kind === "del" && line.oldNo !== undefined) {
		return { side: "LEFT", line: line.oldNo };
	}
	if (line.kind === "add" && line.newNo !== undefined) {
		return { side: "RIGHT", line: line.newNo };
	}
	return undefined;
}

/**
 * Each run by its first line. Consecutive changed lines of one cluster the
 * part owns are one "here" run; consecutive changed lines of one other
 * chapter (or of Unplaced) are one "elsewhere" run. A context line ends a
 * run. Linear in the hunk's lines (a binary search per line in its piece).
 */
export function partRuns(
	hunk: Pick<DisplayHunk, "lines">,
	clusters: readonly ClusterView[],
	part: FilePart,
	chapterOf: (side: "old" | "new", line: number) => string | undefined,
): Map<DiffLine, PartRun> {
	const byKey = new Map<string, ClusterView>();
	for (const c of clusters) byKey.set(c.key, c);
	const owned = new Map<string, PartPiece["owns"]>();
	for (const p of part.pieces) {
		// Two pieces of one key own the union of their lines.
		owned.set(p.key, union(owned.get(p.key) ?? [], p.owns));
	}
	const out = new Map<DiffLine, PartRun>();
	let open: PartRun | null = null;
	let ownsOf: number[] = [];
	const close = () => {
		if (open?.kind === "here") open.owns = toRanges(ownsOf);
		open = null;
		ownsOf = [];
	};
	for (const line of hunk.lines) {
		if (line.kind === "context") {
			close();
			continue;
		}
		const key = line.clusterKey;
		const cluster = key === undefined ? undefined : byKey.get(key);
		const owns = key === undefined ? undefined : owned.get(key);
		const index = cluster && owns ? lineIndex(cluster, line) : undefined;
		if (
			key !== undefined &&
			owns &&
			index !== undefined &&
			inRanges(owns, index)
		) {
			const run = open as PartRun | null;
			if (run?.kind === "here" && run.key === key) {
				ownsOf.push(index);
				continue;
			}
			close();
			open = { kind: "here", key, owns: [] };
			ownsOf = [index];
			out.set(line, open);
			continue;
		}
		const at = placeOf(line);
		const chapter =
			(at && chapterOf(at.side === "LEFT" ? "old" : "new", at.line)) ??
			UNPLACED;
		const run = open as PartRun | null;
		if (run?.kind === "elsewhere" && run.chapter === chapter) {
			run.lines += 1;
			continue;
		}
		close();
		open = {
			kind: "elsewhere",
			chapter,
			lines: 1,
			first: at ?? { side: "RIGHT", line: 0 },
		};
		out.set(line, open);
	}
	close();
	return out;
}

/** Line indexes (each once) as normalized half-open ranges. */
function toRanges(indexes: number[]): PartPiece["owns"] {
	const sorted = [...indexes].sort((a, b) => a - b);
	const out: PartPiece["owns"] = [];
	for (const i of sorted) {
		const last = out.at(-1);
		if (last && i <= last[1]) last[1] = Math.max(last[1], i + 1);
		else out.push([i, i + 1]);
	}
	return out;
}

/**
 * The hunks as the card draws them: a hunk with a "here" run is drawn
 * (its elsewhere runs as their rows); neighbouring hunks with none are one
 * stretch, which adds up their lines by chapter (each chapter first where
 * its lines first are, with its first line). A hunk with no changed line
 * is drawn, as it is without a part.
 */
export function partBody(
	hunks: readonly Pick<DisplayHunk, "lines">[],
	runs: (index: number) => Map<DiffLine, PartRun>,
): BodyItem[] {
	const out: BodyItem[] = [];
	let stretch: Extract<BodyItem, { kind: "stretch" }> | null = null;
	hunks.forEach((_, index) => {
		const list = [...runs(index).values()];
		if (list.length === 0 || list.some((r) => r.kind === "here")) {
			stretch = null;
			out.push({ kind: "hunk", index });
			return;
		}
		const s: Extract<BodyItem, { kind: "stretch" }> = stretch ?? {
			kind: "stretch",
			from: index,
			to: index,
			where: [],
		};
		if (!stretch) {
			stretch = s;
			out.push(s);
		}
		s.to = index;
		for (const r of list) {
			if (r.kind !== "elsewhere") continue;
			const w = s.where.find((x) => x.chapter === r.chapter);
			if (w) w.lines += r.lines;
			else s.where.push({ chapter: r.chapter, lines: r.lines, first: r.first });
		}
	});
	return out;
}

/** What a card that shows a part draws, for its threads (CAR-537). */
export interface PartShown {
	/** Whether the card has a row of this line (GitHub's side and number): false only for a changed line elsewhere, or a line of a hunk in a stretch. */
	line(side: "LEFT" | "RIGHT", line: number): boolean;
	/** Whether the card draws hidden-lines row `index` (gaps.ts: the one above hunk `index`): not between two hunks of one stretch. */
	gap(index: number): boolean;
}

/**
 * Which rows a card that shows a part draws (`partBody`'s items and each
 * hunk's `partRuns`): a thread shows on it when its line has a row there.
 * Fail open, so no thread is absent from all of a file's cards: only a
 * line the card is known not to draw reads false. A changed line in an
 * elsewhere run is drawn on the card whose part owns it; a hunk in a
 * stretch, on a card that holds one of its lines; a gap inside a stretch,
 * on the card that draws the hunk above it.
 */
export function partShown(
	hunks: readonly Pick<DisplayHunk, "lines">[],
	runs: (index: number) => Map<DiffLine, PartRun>,
	body: readonly BodyItem[],
): PartShown {
	const hidden = new Set<string>();
	const hiddenGaps = new Set<number>();
	const hide = (line: DiffLine, all: boolean) => {
		if (line.oldNo !== undefined && (all || line.kind === "del")) {
			hidden.add(`LEFT:${line.oldNo}`);
		}
		if (line.newNo !== undefined && (all || line.kind === "add")) {
			hidden.add(`RIGHT:${line.newNo}`);
		}
	};
	for (const item of body) {
		if (item.kind === "stretch") {
			for (let i = item.from; i <= item.to; i++) {
				for (const line of hunks[i]?.lines ?? []) hide(line, true);
				if (i > item.from) hiddenGaps.add(i);
			}
			continue;
		}
		const map = runs(item.index);
		let run: PartRun | undefined;
		for (const line of hunks[item.index]?.lines ?? []) {
			if (line.kind === "context") {
				run = undefined;
				continue;
			}
			run = map.get(line) ?? run;
			if (run?.kind === "elsewhere") hide(line, false);
		}
	}
	return {
		line: (side, line) => !hidden.has(`${side}:${line}`),
		gap: (index) => !hiddenGaps.has(index),
	};
}

/**
 * Before the hunks are in: whether a thread on this line may show on the
 * card. False only for a changed line of the file (a line cluster's, by
 * `lineIndex`) that the part doesn't own; a line no cluster changes may
 * be a context row of a hunk the card draws, so it counts here until the
 * hunks say (partShown).
 */
export function partMayShow(
	clusters: readonly ClusterView[],
	part: Pick<FilePart, "pieces">,
	side: "LEFT" | "RIGHT",
	line: number,
): boolean {
	return partOwnsLine(clusters, part, side, line) ?? true;
}

/** Whether the part owns this changed line of the file; undefined for a line no cluster changes. */
function partOwnsLine(
	clusters: readonly ClusterView[],
	part: Pick<FilePart, "pieces">,
	side: "LEFT" | "RIGHT",
	line: number,
): boolean | undefined {
	const at =
		side === "LEFT"
			? { kind: "del" as const, oldNo: line }
			: { kind: "add" as const, newNo: line };
	for (const c of clusters) {
		const index = lineIndex(c, at);
		if (index === undefined) continue;
		return part.pieces.some((p) => p.key === c.key && inRanges(p.owns, index));
	}
	return undefined;
}

/**
 * A since page's card before its hunks are in (CAR-539): whether a thread
 * on the viewed head's line shows on the card, by what the since model
 * knows of the part's lines. A changed line of the file: the part's when
 * it owns it. A head line of a since piece (`pieces`, the answer's): the
 * part's when it holds that piece whole, or the piece's rest and the line
 * is in it. Undefined where neither places it (a context line, a base
 * line no cluster changes): the caller counts it on the file's first card
 * alone, so it counts once, never nowhere.
 */
export function sincePartPlaces(
	clusters: readonly ClusterView[],
	part: Pick<FilePart, "pieces"> & {
		whole: readonly number[];
		rests: readonly number[];
	},
	pieces: readonly SincePiece[],
	side: "LEFT" | "RIGHT",
	line: number,
): boolean | undefined {
	const owned = partOwnsLine(clusters, part, side, line);
	if (owned !== undefined) return owned;
	if (side !== "RIGHT") return undefined;
	for (let k = 0; k < pieces.length; k++) {
		const piece = pieces[k] as SincePiece;
		if (piece.owns === null && inRanges(piece.new, line))
			return part.whole.includes(k);
		if (piece.rest && inRanges(piece.rest.new, line))
			return part.rests.includes(k);
	}
	return undefined;
}
