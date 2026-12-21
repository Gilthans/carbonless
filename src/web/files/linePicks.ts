import { useSyncExternalStore } from "react";
import type { DiffSide } from "../../shared/types";
import { type CellLine, cellLine, LINE_CELL } from "./codeSpan";

/** A picked row: its code cell's line, without the element. */
export type PickedLine = Omit<CellLine, "cell">;

/** `RIGHT:12`: a picked row by its code cell's side and line. */
export const pickKey = (l: Pick<PickedLine, "side" | "line">) =>
	`${l.side}:${l.line}`;

/**
 * Lines picked by their numbers in one file: `anchor` where the pick
 * started, `focus` where it was extended to; `lines` every row between
 * them, top down (the first and last make the span). `column`, side by
 * side only: the number column `focus` was picked from (a context line's
 * old number picks its RIGHT line from the left), where the bar goes.
 */
export interface Picks {
	path: string;
	anchor: PickedLine;
	focus: PickedLine;
	lines: PickedLine[];
	column?: DiffSide;
	/**
	 * Picked by a link (the address, CAR-449): highlighted, without the
	 * selection bar until the reader clicks a picked number.
	 */
	quiet?: boolean;
}

let picks: Picks | null = null;
const listeners = new Set<() => void>();

export function setPicks(next: Picks | null): void {
	if (next === picks) return;
	picks = next;
	for (const l of listeners) l();
}

export const getPicks = (): Picks | null => picks;

const subscribe = (l: () => void) => {
	listeners.add(l);
	return () => {
		listeners.delete(l);
	};
};

export function usePicks(): Picks | null {
	return useSyncExternalStore(subscribe, getPicks, getPicks);
}

/** A cell's picked line (CellLine without the element). */
export function picked(c: CellLine): PickedLine {
	const { cell: _, ...rest } = c;
	return rest;
}

/**
 * Picks extended: every line between `anchor` and `focus`. Both in one
 * hunk, that is GitHub's order of it (`order`): the lines between the two
 * in that order, first to last, so the span's ends are what GitHub takes
 * whichever way the pick went and whichever way the view lays the lines
 * out (side by side shows a pair's old and new line in one row; unified
 * with Ignore whitespace shows a pair where its added line goes). Else
 * (expanded context, or across hunks) the order of `cells` (the file's
 * code cells, top down). Null if either isn't there.
 */
export function pickRange(
	cells: readonly CellLine[],
	anchor: PickedLine,
	focus: PickedLine,
): Picks | null {
	const at = (l: PickedLine) =>
		cells.findIndex((c) => c.side === l.side && c.line === l.line);
	const a = at(anchor);
	const f = at(focus);
	if (a < 0 || f < 0) return null;
	const from = cells[a] as CellLine;
	const to = cells[f] as CellLine;
	const lines =
		from.hunk === to.hunk && from.order !== undefined && to.order !== undefined
			? between(cells, from.hunk, from.order, to.order)
			: cells.slice(Math.min(a, f), Math.max(a, f) + 1);
	return { path: anchor.path, anchor, focus, lines: lines.map(picked) };
}

/** Whether `b` picks the very lines `a` does (in one file). */
export function samePicks(a: Picks, b: Picks | null): boolean {
	return (
		b !== null &&
		a.path === b.path &&
		a.lines.length === b.lines.length &&
		a.lines.every((l, i) => pickKey(l) === pickKey(b.lines[i] as PickedLine))
	);
}

/** A line's whole row in the Table view (CAR-516): its record's first and last line on its side. */
export type RecordOf = (
	l: PickedLine,
) => { first: number; last: number } | null;

/**
 * Picks as `pickRange` makes them, widened to whole rows (the Table view,
 * CAR-516: a number picks its row, a multi-line record's every line): the
 * end that comes first widens to its row's first line, the other to its
 * row's last, each on its own side and among the lines shown (`cells`).
 * One line (anchor and focus the same): its row, first to last line.
 */
export function pickRecords(
	cells: readonly CellLine[],
	anchor: PickedLine,
	focus: PickedLine,
	recordOf: RecordOf,
): Picks | null {
	const at = (l: PickedLine) =>
		cells.findIndex((c) => c.side === l.side && c.line === l.line);
	const a = at(anchor);
	const f = at(focus);
	if (a < 0 || f < 0) return null;
	const from = cells[a] as CellLine;
	const to = cells[f] as CellLine;
	// Which end comes first: GitHub's order in one hunk, else as shown.
	const anchorFirst =
		from.hunk === to.hunk && from.order !== undefined && to.order !== undefined
			? from.order <= to.order
			: a <= f;
	/** `l`'s row's first (`start`) or last line that is shown, else `l`. */
	const widen = (l: PickedLine, start: boolean): PickedLine => {
		const rec = recordOf(l);
		if (!rec) return l;
		let best: CellLine | undefined;
		for (const c of cells) {
			if (c.side !== l.side || c.line < rec.first || c.line > rec.last)
				continue;
			if (!best || (start ? c.line < best.line : c.line > best.line)) best = c;
		}
		return best ? picked(best) : l;
	};
	const range =
		pickKey(anchor) === pickKey(focus)
			? pickRange(cells, widen(anchor, true), widen(anchor, false))
			: pickRange(
					cells,
					widen(anchor, anchorFirst),
					widen(focus, !anchorFirst),
				);
	return range && withPairs(cells, range, recordOf);
}

/**
 * A pick in the unified Table with every line of the rows it touches
 * (CAR-516): a row pairing a removed and an added line (`pair`) is both
 * of them, and each of those its whole record on its side (an old record
 * longer than its new one: its later, removed lines too), until nothing
 * more joins. Its lines in GitHub's order in a hunk, else as shown.
 */
function withPairs(
	cells: readonly CellLine[],
	picks: Picks,
	recordOf: RecordOf,
): Picks {
	if (!cells.some((c) => c.pair)) return picks;
	const byKey = new Map(cells.map((c, i) => [pickKey(c), { c, i }]));
	const rowOf = (c: CellLine) => c.cell.closest("tr");
	const taken = new Map<string, { c: CellLine; i: number }>();
	const queue: CellLine[] = [];
	const take = (key: string) => {
		const hit = byKey.get(key);
		if (!hit || taken.has(key)) return;
		taken.set(key, hit);
		queue.push(hit.c);
	};
	for (const l of picks.lines) take(pickKey(l));
	for (let c = queue.pop(); c; c = queue.pop()) {
		const rec = recordOf(c);
		if (rec) {
			for (let n = rec.first; n <= rec.last; n++) take(`${c.side}:${n}`);
		}
		if (c.pair) {
			const row = rowOf(c);
			for (const other of cells) {
				if (other.pair && other !== c && rowOf(other) === row)
					take(pickKey(other));
			}
		}
	}
	if (taken.size === picks.lines.length) return picks;
	const lines = [...taken.values()].sort((x, y) =>
		x.c.hunk === y.c.hunk && x.c.order !== undefined && y.c.order !== undefined
			? x.c.order - y.c.order
			: x.i - y.i,
	);
	return { ...picks, lines: lines.map((t) => picked(t.c)) };
}

/**
 * The picked lines a comment anchors on: a unified Table pair row's added
 * line, not its removed one (`pair` on LEFT), as Text anchors a paired
 * line (CAR-516); every line elsewhere.
 */
export function anchorLines<T extends Pick<CellLine, "side" | "pair">>(
	lines: readonly T[],
): readonly T[] {
	const own = lines.filter((l) => !(l.pair && l.side === "LEFT"));
	return own.length > 0 ? own : lines;
}

/** The hunk's cells whose place in GitHub's order lies between `a` and `b`, in that order. */
function between(
	cells: readonly CellLine[],
	hunk: string,
	a: number,
	b: number,
): CellLine[] {
	const [lo, hi] = a <= b ? [a, b] : [b, a];
	return cells
		.filter(
			(c) =>
				c.hunk === hunk &&
				c.order !== undefined &&
				c.order >= lo &&
				c.order <= hi,
		)
		.sort((x, y) => (x.order as number) - (y.order as number));
}

/**
 * The lines Split cluster puts in the new cluster, by pickKey, in file
 * `path` (CAR-240, side by side: every changed line of the picked rows,
 * both columns): the bar works them out, the diff outlines those not
 * picked, so what shows is what the scissors make (owner, 2026-12-06,
 * 2026-12-07). Null when there is no such preview.
 */
export interface SplitPreview {
	path: string;
	keys: ReadonlySet<string>;
}

let preview: SplitPreview | null = null;
const previewListeners = new Set<() => void>();

const samePreview = (a: SplitPreview | null, b: SplitPreview | null) =>
	a === b ||
	(a !== null &&
		b !== null &&
		a.path === b.path &&
		a.keys.size === b.keys.size &&
		[...a.keys].every((k) => b.keys.has(k)));

export function setSplitPreview(next: SplitPreview | null): void {
	if (samePreview(next, preview)) return;
	preview = next;
	for (const l of previewListeners) l();
}

const getPreview = (): SplitPreview | null => preview;

const subscribePreview = (l: () => void) => {
	previewListeners.add(l);
	return () => {
		previewListeners.delete(l);
	};
};

export function useSplitPreview(): SplitPreview | null {
	return useSyncExternalStore(subscribePreview, getPreview, getPreview);
}

/**
 * The code cells under `root` top down, one per line and side: a context
 * line shown twice (side by side) is one pick.
 */
export function codeCellsIn(root: Element | null | undefined): CellLine[] {
	const out: CellLine[] = [];
	for (const el of root?.querySelectorAll(`[${LINE_CELL}]`) ?? []) {
		const c = cellLine(el);
		if (!c) continue;
		const last = out[out.length - 1];
		if (last && last.side === c.side && last.line === c.line) continue;
		out.push(c);
	}
	return out;
}
