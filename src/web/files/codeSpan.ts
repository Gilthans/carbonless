import type { DiffSide } from "../../shared/types";
import { type CellSpan, lineRangeOf, spanOfRuns } from "./renderers/table/csv";
import type { CodeSpan } from "./selectionActions";

/**
 * Mapping a selection in Files changed to a CodeSpan, from what the diff's
 * DOM says about each code cell (DiffBody; the spec's "Cells" contract,
 * which side by side builds on):
 * - `data-code-cell`: a code cell, with `data-side` (RIGHT for added and
 *   context lines, LEFT for deleted ones, the shown side's for whitespace
 *   rows), `data-len` (its text's UTF-16 length) and `data-hunk` (the hunk
 *   it is in, `h<i>`, or the gap of expanded context, `g<i>`), `data-order`
 *   (in a hunk: its line's index in GitHub's order of it); its line is
 *   its row's number on that side (`data-old-no` / `data-new-no`), never
 *   read from the row otherwise. The since view numbers its old side in
 *   the earlier patch set: its removed rows also carry `data-base-no`,
 *   the base line GitHub knows a LEFT line by on the head (empty: a line
 *   only that patch set had, which GitHub has no line for; CAR-217); such
 *   a line also carries `data-ps-no`, its line on that patch set's commit,
 *   when that commit's diff adds it (a comment goes there, CAR-233). Side
 *   by side, a context line is shown in a cell on each side
 *   (`data-kind="context"`, `data-side` the cell's column): it is one
 *   line, RIGHT from either cell;
 * - inside it, `[data-code]` holds exactly the line's characters (CodeLine):
 *   a column is the text before a point in it;
 * - the file's section carries `data-path`; a since-view file the full
 *   diff doesn't have (GoneFile) also carries `data-gone-file`: none of its
 *   lines is in GitHub's diff on the head (CAR-256).
 * The side comes from the cell, never the row: a side-by-side view puts
 * two cells in one row.
 *
 * The Table view (CAR-437) shows a line as cells, a pair's two lines
 * interleaved in one code cell (CAR-510): there, each value is a piece of
 * its line (`data-csv-value`), carrying the code cell's attributes for its
 * own line (`data-side`, `data-kind`, `data-hunk`, `data-order`,
 * `data-len`) and where its characters are in that line: `data-csv-at`,
 * `data-csv-runs` (its characters' runs of line indexes, when they don't
 * run on: csv.ts spanRuns) and `data-csv-esc` (escaped quotes' second
 * characters), `data-csv-field` (its field as written: `from,to`, its
 * quotes); `data-csv-first` / `data-csv-last` on the line's first and
 * last cell. Its `[data-code]` holds the value as shown. Only a selection
 * in a file shown as Table (`data-renderer="table"`) is read this way.
 */

export const CODE_CELL = "data-code-cell";

/**
 * Every row's line cell, its characters mapped (CODE_CELL) or not (a Table
 * view row's cells): what line picks, the selection bar and a link's
 * landing find a line by (CAR-516: a Table row's number picks it too).
 */
export const LINE_CELL = "data-line-cell";

/** A Table view's value: a piece of its line (CAR-510). */
const CSV_VALUE = "data-csv-value";

/** A code cell's line, as its attributes say. */
export interface CellLine {
	cell: Element;
	side: DiffSide;
	line: number;
	len: number;
	/** The hunk (`h<i>`) or gap of expanded context (`g<i>`) it is in. */
	hunk: string;
	/** Its line's place in its hunk as GitHub lists it (`data-order`); none in a gap. */
	order?: number;
	path: string;
	/**
	 * A LEFT cell of the since view (`data-base-no`): GitHub's number for
	 * its line (in the base), null when GitHub has none (a line only the
	 * earlier patch set had), "unknown" when the row doesn't say (never
	 * its own number then: fails closed). Absent elsewhere: `line` is
	 * GitHub's.
	 */
	base?: number | null | "unknown";
	/**
	 * A since-view LEFT cell with `base` null (`data-ps-no`): its line on
	 * the compared patch set's commit, an added line of that commit's diff
	 * (GitHub's RIGHT line there, CAR-233). Absent when that diff hasn't it.
	 */
	ps?: number;
	/**
	 * A since-view LEFT cell with `base` null whose line that patch set's
	 * diff adds at another path than this file's (`data-ps-moved`): no
	 * comment can name it (CAR-233).
	 */
	psMoved?: boolean;
	/**
	 * The cell is in a since-view file the full diff doesn't have (GoneFile,
	 * `data-gone-file`): GitHub's diff has none of its lines on the head,
	 * only those on the compared patch set's commit (`ps`, CAR-256).
	 */
	gone?: boolean;
	/**
	 * A since-view RIGHT cell whose line GitHub's diff hasn't
	 * (`data-off-github`, DiffLine.offGithub): no comment can go on it
	 * (CAR-293).
	 */
	offGithub?: boolean;
	/**
	 * One of the two lines of a unified Table row that pairs a removed and
	 * an added line (`data-pair`, CAR-516): the row's cell is its added
	 * line, a hidden marker in it its removed one. A pick takes both; a
	 * comment anchors on the added one, as Text's paired line.
	 */
	pair?: boolean;
}

/**
 * Why a since-view span can't go to GitHub: a line only an earlier patch
 * set had and not in its diff either ("earlier"), a line it doesn't know
 * ("unknown"), or lines of the earlier patch set's commit mixed with the
 * head's ("mixed").
 */
export type NoLine = "earlier" | "unknown" | "mixed" | "renamed" | "split";

/** A line only the compared patch set had, on its commit (CAR-233). */
const onEarlier = (c: Pick<CellLine, "base" | "ps">) =>
	c.base === null && c.ps !== undefined;

/** The line GitHub knows a cell's line by: its base number in the since view. */
const githubLine = (c: Pick<CellLine, "line" | "base">) =>
	typeof c.base === "number" ? c.base : c.line;

/** Why a cell's line has no GitHub line (codeSpan's NoLine), or null when it has one. */
export const noLineOf = (
	c: Pick<CellLine, "base" | "ps" | "psMoved">,
): NoLine | null =>
	c.base === null
		? c.ps !== undefined
			? null
			: c.psMoved
				? "renamed"
				: "earlier"
		: c.base === "unknown"
			? "unknown"
			: null;

/**
 * Why the span over `cells` can't go to GitHub (the first line's reason),
 * or null. Lines on the earlier patch set's commit go there all together
 * or not at all: mixed with others, "mixed"; with no such commit known
 * (`earlier`), "unknown".
 */
export function noLineIn(
	cells: readonly Pick<CellLine, "base" | "ps" | "psMoved">[],
	earlier?: string,
): NoLine | null {
	for (const c of cells) {
		const why = noLineOf(c);
		if (why) return why;
	}
	const on = cells.filter(onEarlier).length;
	if (on === 0) return null;
	if (on < cells.length) return "mixed";
	if (!earlier) return "unknown";
	// One run of lines on that commit: else its range would hold lines the
	// view never showed (a base change between them since).
	const ps = cells.map((c) => c.ps as number).sort((a, b) => a - b);
	return ps.every((n, i) => i === 0 || n === (ps[i - 1] as number) + 1)
		? null
		: "split";
}

export function cellLine(cell: Element): CellLine | null {
	// A context line's left cell (side by side) is the same line as its right one.
	const side =
		cell.getAttribute("data-kind") === "context"
			? "RIGHT"
			: cell.getAttribute("data-side");
	const row = cell.closest("tr");
	const line = Number(
		row?.getAttribute(side === "LEFT" ? "data-old-no" : "data-new-no"),
	);
	const baseAttr = side === "LEFT" ? row?.getAttribute("data-base-no") : null;
	const psAttr = baseAttr === "" ? row?.getAttribute("data-ps-no") : null;
	// The since view's LEFT line without a base number: not known (CAR-217).
	const unknown =
		side === "LEFT" &&
		baseAttr == null &&
		cell.closest("[data-since]") !== null;
	const path = cell.closest("[data-path]")?.getAttribute("data-path");
	const gone = cell.closest("[data-gone-file]") !== null;
	if ((side !== "LEFT" && side !== "RIGHT") || !line || path == null) {
		return null;
	}
	const hunk = cell.getAttribute("data-hunk");
	const order = cell.getAttribute("data-order");
	return {
		cell,
		side,
		line,
		len: Number(cell.getAttribute("data-len")) || 0,
		hunk: hunk ?? "",
		...(order !== null && order !== "" ? { order: Number(order) } : {}),
		path,
		...(unknown
			? { base: "unknown" as const }
			: baseAttr == null
				? {}
				: { base: baseAttr === "" ? null : Number(baseAttr) }),
		...(psAttr ? { ps: Number(psAttr) } : {}),
		...(baseAttr === "" && row?.hasAttribute("data-ps-moved")
			? { psMoved: true }
			: {}),
		...(gone ? { gone: true } : {}),
		...(cell.hasAttribute("data-pair") ? { pair: true } : {}),
		...(side === "RIGHT" && row?.hasAttribute("data-off-github")
			? { offGithub: true }
			: {}),
	};
}

/** Where a boundary point lies against a cell's text, and its column there. */
function pointIn(
	cell: Element,
	len: number,
	node: Node,
	offset: number,
): { col: number; where: "before" | "in" | "after" } {
	const code = cell.querySelector("[data-code]");
	if (!code) return { col: 0, where: "before" };
	const whole = document.createRange();
	whole.selectNodeContents(code);
	let cmp: number;
	try {
		cmp = whole.comparePoint(node, offset);
	} catch {
		return { col: 0, where: "before" };
	}
	if (cmp < 0) return { col: 0, where: "before" };
	if (cmp > 0) return { col: len, where: "after" };
	const head = document.createRange();
	head.setStart(code, 0);
	head.setEnd(node, offset);
	return { col: Math.min(head.toString().length, len), where: "in" };
}

/** What a span's end needs of a cell: its line, and the since view's numbers for it. */
export type SpanCell = Pick<
	CellLine,
	"path" | "side" | "line" | "base" | "ps"
> &
	Partial<CellLine>;

/**
 * Whether the cell's line is in GitHub's diff (a hunk's, not expanded
 * context). A gone file's (CAR-256) never is on the head: only a line on
 * the compared patch set's commit (`ps`), which that commit's diff adds.
 */
export const inHunk = (c: Pick<CellLine, "hunk" | "gone" | "ps">) =>
	c.hunk.startsWith("h") && (!c.gone || c.ps !== undefined);

/**
 * Whether GitHub takes a comment on the cell's line: a hunk's, and not a
 * since-view line GitHub's diff hasn't (CAR-293).
 */
export const onGithub = (
	c: Pick<CellLine, "hunk" | "offGithub" | "gone" | "ps">,
) => inHunk(c) && !c.offGithub;

/**
 * A span over cells `start`..`end` (in the order shown), whole lines unless
 * cols are given; each end by GitHub's number for it (`base` in the since
 * view). Both ends lines only the compared patch set had, on its commit
 * (`earlier`): that commit's RIGHT lines (`ps`), marked `earlier`
 * (CAR-233).
 */
export function spanOfCells(
	start: SpanCell,
	end: SpanCell,
	commit: string,
	cols?: { startCol: number; endCol: number },
	earlier?: string,
): CodeSpan {
	const whole = !cols || (cols.startCol === 0 && cols.endCol === end.len);
	if (earlier && onEarlier(start) && onEarlier(end)) {
		return {
			path: start.path,
			commit: earlier,
			subject: "line",
			startSide: "RIGHT",
			startLine: start.ps as number,
			side: "RIGHT",
			line: end.ps as number,
			startCol: whole ? null : (cols?.startCol ?? null),
			endCol: whole ? null : (cols?.endCol ?? null),
			earlier: true,
		};
	}
	return {
		path: start.path,
		commit,
		subject: "line",
		startSide: start.side,
		startLine: githubLine(start),
		side: end.side,
		line: githubLine(end),
		startCol: whole ? null : (cols?.startCol ?? null),
		endCol: whole ? null : (cols?.endCol ?? null),
	};
}

/** Whether the cell is on the side a side-by-side selection leaves out. */
function unselectable(cell: Element): boolean {
	const selecting = cell.closest("table")?.getAttribute("data-selecting");
	if (!selecting) return false;
	const side = cell.getAttribute("data-side");
	return selecting === "old" ? side === "RIGHT" : side === "LEFT";
}

/** The selection's cells: those it touches, in one file (the first one's). */
function selectedCells(range: Range): CellLine[] {
	const root =
		range.commonAncestorContainer instanceof Element
			? range.commonAncestorContainer
			: range.commonAncestorContainer.parentElement;
	if (!root) return [];
	const within = root.closest(`[${CODE_CELL}]`)
		? [root.closest(`[${CODE_CELL}]`) as Element]
		: [...root.querySelectorAll(`[${CODE_CELL}]`)];
	// Cells are in document order: skip those ending before the range by a
	// binary search, and stop at the first one past it.
	const endsBefore = (el: Element) => {
		try {
			return range.comparePoint(el, el.childNodes.length) < 0;
		} catch {
			return false;
		}
	};
	let lo = 0;
	let hi = within.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (endsBefore(within[mid] as Element)) lo = mid + 1;
		else hi = mid;
	}
	const cells: CellLine[] = [];
	for (let i = lo; i < within.length; i++) {
		const el = within[i] as Element;
		if (!range.intersectsNode(el)) {
			if (cells.length > 0) break;
			continue;
		}
		// Side by side, a selection is on one side (DiffBody's
		// `data-selecting`): the other side's cells, which the range runs
		// through in the DOM, hold none of it.
		if (unselectable(el)) continue;
		const c = cellLine(el);
		if (!c) continue;
		if (cells.length > 0 && c.path !== cells[0]?.path) break;
		cells.push(c);
	}
	return cells;
}

/** A value's characters in its line (its `data-csv-*` attributes). */
function valueSpan(el: Element): CellSpan {
	return spanOfRuns(
		Number(el.getAttribute("data-csv-at")) || 0,
		el.getAttribute("data-csv-runs"),
		el.getAttribute("data-csv-esc"),
	);
}

const elementOf = (node: Node): Element | null =>
	node instanceof Element ? node : node.parentElement;

/**
 * Whether a selection is the Table view's: its start (else its end) in a
 * file shown as Table. Two lookups up the tree: a selection in Text never
 * reads more (spanOfRange's own path, unchanged).
 */
function inTableView(range: Range): boolean {
	const shown =
		elementOf(range.startContainer)?.closest("[data-renderer]") ??
		elementOf(range.endContainer)?.closest("[data-renderer]");
	return shown?.getAttribute("data-renderer") === "table";
}

/** The diff row after `tr`, across the table's row groups (a cluster's tbody each). */
function nextRow(tr: Element): Element | null {
	if (tr.nextElementSibling) return tr.nextElementSibling;
	for (
		let g = tr.parentElement?.nextElementSibling;
		g;
		g = g.nextElementSibling
	) {
		const first = g.querySelector(":scope > tr");
		if (first) return first;
	}
	return null;
}

const PIECES = `[${CODE_CELL}], [${CSV_VALUE}]`;

/**
 * The pieces (values, and code cells of lines shown as text) a Table
 * selection may hold, in document order: those of the rows from its
 * start's to its end's, walked row by row, so the cost is the rows
 * selected, never the file's. Where an end isn't in a row of the same
 * table, the common ancestor's pieces from the first that doesn't end
 * before the range (a binary search, as selectedCells).
 */
function selectedPieces(range: Range): Element[] {
	const start = elementOf(range.startContainer);
	const end = elementOf(range.endContainer);
	const inPiece = start?.closest(PIECES);
	if (inPiece && inPiece === end?.closest(PIECES)) return [inPiece];
	const first = start?.closest("tr");
	const last = end?.closest("tr");
	const table = first?.closest("table");
	if (first && last && table && last.closest("table") === table) {
		const out: Element[] = [];
		for (let tr: Element | null = first; tr; tr = nextRow(tr)) {
			out.push(...tr.querySelectorAll(PIECES));
			if (tr === last) return out;
		}
	}
	const root = elementOf(range.commonAncestorContainer);
	if (!root) return [];
	const within = [...root.querySelectorAll(PIECES)];
	const endsBefore = (el: Element) => {
		try {
			return range.comparePoint(el, el.childNodes.length) < 0;
		} catch {
			return false;
		}
	};
	let lo = 0;
	let hi = within.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (endsBefore(within[mid] as Element)) lo = mid + 1;
		else hi = mid;
	}
	return within.slice(lo);
}

/** One line's part of a selection in the Table view, as its line's characters. */
interface TableLine {
	c: CellLine;
	from: number;
	to: number;
	/** Its first and last piece selected, as shown. */
	first: Element;
	last: Element;
	/** Its row's place top down, then LEFT before RIGHT (a pair's two lines). */
	row: number;
	/** Its row. */
	tr: Element | null;
}

/**
 * The span of a selection in the Table view (CAR-510), or undefined when
 * it isn't one (spanOfRange reads the code cells, as ever). Each piece
 * selected (a value, or a code cell of a line shown as text) gives its
 * characters in its line; a line's span runs from the first of them to
 * just after the last, so a selection across cells maps to the raw
 * line's range, delimiters and quotes between them included. A cell
 * selected whole is its field as written, both quotes; the line's first
 * cell from the line's start (a BOM), its last to the line's end (a CR):
 * over every cell, the whole line. Part of a cell is its characters
 * alone, never a quote. Lines go top down, a pair row's removed line
 * before its added one; the span runs from the first line's first
 * character to the last line's last. When its first or last row holds
 * both lines of a pair (their `-` and `+` values interleaved cell by
 * cell), it is whole lines: no one span of columns says which of their
 * characters it holds. A pair row between them doesn't change its ends.
 */
function tableSpanOfRange(
	range: Range,
	commit: string,
	earlier?: string,
): ReturnType<typeof spanOfRange> | undefined {
	if (!inTableView(range)) return undefined;
	const lines = new Map<string, TableLine>();
	const rows = new Map<Element, number>();
	const sides = new Map<Element, Set<DiffSide>>();
	let path: string | undefined;
	let any = false;
	for (const el of selectedPieces(range)) {
		if (!range.intersectsNode(el)) {
			if (any) break;
			continue;
		}
		if (unselectable(el)) continue;
		const c = cellLine(el);
		if (!c) continue;
		if (path !== undefined && c.path !== path) break;
		path = c.path;
		any = true;
		const code = el.querySelector("[data-code]");
		const shown = code?.textContent ?? "";
		const a = pointIn(
			el,
			shown.length,
			range.startContainer,
			range.startOffset,
		);
		const b = pointIn(el, shown.length, range.endContainer, range.endOffset);
		const from =
			a.where === "in" ? a.col : a.where === "before" ? 0 : shown.length;
		const to =
			b.where === "in" ? b.col : b.where === "before" ? 0 : shown.length;
		if (from >= to) continue;
		const value = el.hasAttribute(CSV_VALUE);
		const at = value
			? lineRangeOf(valueSpan(el), from, to)
			: ([from, Math.min(to, c.len)] as [number, number]);
		if (!at) continue;
		// A whole cell: its field as written (its quotes); the line's first
		// cell from the line's start (a BOM), its last to the line's end (a CR).
		const raw = el.getAttribute("data-csv-field")?.split(",").map(Number);
		if (value && from === 0 && to === shown.length && shown.length > 0) {
			if (el.hasAttribute("data-csv-first")) at[0] = 0;
			else if (raw?.[0] !== undefined) at[0] = Math.min(at[0], raw[0]);
			if (el.hasAttribute("data-csv-last")) at[1] = c.len;
			else if (raw?.[1] !== undefined) at[1] = Math.max(at[1], raw[1]);
		}
		const tr = el.closest("tr");
		if (tr && !rows.has(tr)) rows.set(tr, rows.size);
		if (tr) sides.set(tr, (sides.get(tr) ?? new Set()).add(c.side));
		const key = `${c.side}:${c.line}`;
		const had = lines.get(key);
		if (had) {
			had.from = Math.min(had.from, at[0]);
			had.to = Math.max(had.to, at[1]);
			had.last = el;
		} else {
			lines.set(key, {
				c,
				from: at[0],
				to: at[1],
				first: el,
				last: el,
				row: (tr ? (rows.get(tr) ?? 0) : 0) * 2 + (c.side === "LEFT" ? 0 : 1),
				tr,
			});
		}
	}
	const order = [...lines.values()].sort((x, y) => x.row - y.row);
	const head = order[0];
	const last = order.at(-1);
	if (!head || !last) return null;
	// The first or last row holding both its lines: no columns say which of
	// their interleaved characters it holds. A pair row between them is
	// whole lines in the span anyway.
	const both = (tr: Element | null) => (tr ? sides.get(tr)?.size : 0) === 2;
	const pairRow = both(head.tr) || both(last.tr);
	const swapped =
		head.c.hunk === last.c.hunk &&
		head.c.order !== undefined &&
		last.c.order !== undefined &&
		head.c.order > last.c.order;
	const cells = order.map((l) => l.c);
	return {
		span:
			swapped || pairRow
				? spanOfCells(
						swapped ? last.c : head.c,
						swapped ? head.c : last.c,
						commit,
						undefined,
						earlier,
					)
				: spanOfCells(
						head.c,
						last.c,
						commit,
						{ startCol: head.from, endCol: last.to },
						earlier,
					),
		inDiff: onGithub(head.c) && onGithub(last.c),
		sameAsBase: !!(head.c.offGithub || last.c.offGithub),
		noLine: noLineIn(cells, earlier),
		cells: { head: head.first, last: last.last },
		lines: cells.map((c) => ({
			side: c.side,
			line: c.line,
			...(c.base === undefined ? {} : { base: c.base }),
		})),
	};
}

/**
 * The code span a selection makes, or null when it holds no code: clamped
 * to the code cells of one file (the first it touches); a row it only
 * touches at its edge (its end before the next row's first character, its
 * start after the last row's last one) isn't in it. Whole lines when it
 * runs from a line's start to the last line's end.
 *
 * The ends go in GitHub's order of the hunk, whichever way the view shows
 * them: Ignore whitespace shows a pair where its added line goes, ahead of
 * deleted lines GitHub lists first, so a selection from the pair's row
 * into such a deleted row starts after its end to GitHub. It is sent the
 * other way round (the earlier line first) as whole lines: the selected
 * characters are a tail of one line and a head of the other, which no
 * marker on the swapped ends describes.
 */
export function spanOfRange(
	range: Range,
	commit: string,
	/** The since view's compared patch set's head (CAR-233). */
	earlier?: string,
): {
	span: CodeSpan;
	inDiff: boolean;
	/** An end of it is a since-view line GitHub's diff hasn't (CAR-293). */
	sameAsBase: boolean;
	/** Why one of its lines has no GitHub line (the since view), or null. */
	noLine: NoLine | null;
	/** The code cells of its first and last line, as shown (SelectionBar's geometry). */
	cells: { head: Element; last: Element };
	/** Every line selected, as shown: side, line and (since view) base line. */
	lines: Pick<CellLine, "side" | "line" | "base">[];
} | null {
	if (range.collapsed) return null;
	const table = tableSpanOfRange(range, commit, earlier);
	if (table !== undefined) return table;
	let cells = selectedCells(range);
	if (cells.length === 0) return null;
	const first = cells[0] as CellLine;
	let start = pointIn(
		first.cell,
		first.len,
		range.startContainer,
		range.startOffset,
	);
	if (
		cells.length > 1 &&
		start.col === first.len &&
		first.len > 0 &&
		start.where !== "before"
	) {
		cells = cells.slice(1);
		start = { col: 0, where: "before" };
	}
	let last = cells[cells.length - 1] as CellLine;
	let end = pointIn(last.cell, last.len, range.endContainer, range.endOffset);
	if (cells.length > 1 && end.col === 0) {
		cells = cells.slice(0, -1);
		last = cells[cells.length - 1] as CellLine;
		end = { col: last.len, where: "after" };
	}
	const head = cells[0] as CellLine;
	if (cells.length === 1 && start.col >= end.col) return null;
	const swapped =
		head.hunk === last.hunk &&
		head.order !== undefined &&
		last.order !== undefined &&
		head.order > last.order;
	return {
		span: swapped
			? spanOfCells(last, head, commit, undefined, earlier)
			: spanOfCells(
					head,
					last,
					commit,
					{ startCol: start.col, endCol: end.col },
					earlier,
				),
		inDiff: onGithub(head) && onGithub(last),
		sameAsBase: !!(head.offGithub || last.offGithub),
		noLine: noLineIn(cells, earlier),
		cells: { head: head.cell, last: last.cell },
		lines: cells.map((c) => ({
			side: c.side,
			line: c.line,
			...(c.base === undefined ? {} : { base: c.base }),
		})),
	};
}
