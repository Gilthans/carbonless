import type { DiffSide } from "../../../../shared/types";

/**
 * A text selection in the Rendered view of a Markdown file (CAR-356, spec
 * 2026-11-30-rendered-selection-design.md) as source lines: those of the
 * blocks it touches, on the side it is on, from the first block's first
 * line to the last block's last line, in the view's own numbering (the
 * since view's old side is the compared patch set's: MarkdownView maps it
 * to GitHub's). No columns: a rendered character has no exact source one.
 *
 * What it reads of the DOM (MarkdownView):
 * - `[data-testid="md-doc"]`: the document; the selection lies in one;
 * - `[data-testid="md-block"]`: a block's row, `data-tone` (`same` for an
 *   unchanged block, whose lines are the new side's on either column, as
 *   a context line is RIGHT from either cell in the line view),
 *   `data-new-lines` and `data-old-lines` (`from-to`, the side's source
 *   lines of its blocks; none when it has none on that side);
 * - inside a row, the side of a point: side by side, its column
 *   (`data-col="old"`/`"new"`); unified, a struck old block
 *   (`.md-content.md-old`) is the old side, any other content the new
 *   one; a changed line shown as source (`md-hidden-line`) by its
 *   `data-kind` (`del`, `add`).
 */
export interface RenderedRange {
	startSide: DiffSide;
	startLine: number;
	side: DiffSide;
	line: number;
	/** The rows of its first and last block, as shown (the bar's geometry). */
	rows: { head: Element; last: Element };
}

export const MD_DOC = '[data-testid="md-doc"]';
const MD_BLOCK = '[data-testid="md-block"]';

const elementOf = (node: Node): Element | null =>
	node instanceof Element ? node : node.parentElement;

/** The `from-to` lines a row has on a side, or null. */
function linesOn(row: Element, side: DiffSide): [number, number] | null {
	const attr = row.getAttribute(
		side === "RIGHT" ? "data-new-lines" : "data-old-lines",
	);
	const m = attr ? /^(\d+)-(\d+)$/.exec(attr) : null;
	return m ? [Number(m[1]), Number(m[2])] : null;
}

/** A point's side and column in its row, as far as the DOM says. */
function pointOf(
	row: Element,
	node: Node,
): { side: DiffSide | null; col: string | null } {
	const el = elementOf(node);
	if (!el || !row.contains(el)) return { side: null, col: null };
	const col = el.closest("[data-col]")?.getAttribute("data-col") ?? null;
	const inCol = col === "old" || col === "new" ? col : null;
	if (row.getAttribute("data-tone") === "same") {
		return { side: "RIGHT", col: inCol };
	}
	const hidden = el.closest('[data-testid="md-hidden-line"]');
	if (hidden && el.closest('[data-testid="md-hidden"]')) {
		const kind = hidden.getAttribute("data-kind");
		if (kind === "del") return { side: "LEFT", col: inCol };
		if (kind === "add") return { side: "RIGHT", col: inCol };
	}
	if (inCol) return { side: inCol === "old" ? "LEFT" : "RIGHT", col: inCol };
	const content = el.closest(".md-content");
	if (!content) return { side: null, col: null };
	return {
		side: content.classList.contains("md-old") ? "LEFT" : "RIGHT",
		col: null,
	};
}

/** What of a row is the document's text (not its controls, chips, threads). */
const CONTENT = '.md-content, [data-testid="md-hidden-line"]';

/** Whether the selection holds any of `row`'s document text. */
function holdsText(range: Range, row: Element): boolean {
	const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
	for (let t = walker.nextNode(); t; t = walker.nextNode()) {
		const text = t as Text;
		if (!range.intersectsNode(text)) continue;
		if (!text.parentElement?.closest(CONTENT)) continue;
		let data = text.data;
		if (text === range.endContainer) data = data.slice(0, range.endOffset);
		if (text === range.startContainer) data = data.slice(range.startOffset);
		if (data.trim() !== "") return true;
	}
	return false;
}

/**
 * The source lines a selection in a Rendered document makes, or null: it
 * isn't inside one document, holds no block's text, or runs from one
 * column of a side-by-side view into the other.
 */
export function renderedRange(range: Range): RenderedRange | null {
	if (range.collapsed) return null;
	const doc = elementOf(range.commonAncestorContainer)?.closest(MD_DOC);
	if (!doc) return null;
	let rows = [...doc.querySelectorAll(MD_BLOCK)].filter((r) =>
		range.intersectsNode(r),
	);
	// A row it only touches at an edge (a triple click ends at the next
	// block's start) isn't in it.
	while (rows.length > 0 && !holdsText(range, rows[0] as Element)) {
		rows = rows.slice(1);
	}
	while (rows.length > 0 && !holdsText(range, rows.at(-1) as Element)) {
		rows = rows.slice(0, -1);
	}
	const head = rows[0];
	const last = rows.at(-1);
	if (!head || !last) return null;
	const start = pointOf(head, range.startContainer);
	const end = pointOf(last, range.endContainer);
	// Side by side, a selection is on one column (as in the line view).
	if (start.col && end.col && start.col !== end.col) return null;
	const col = start.col ?? end.col;
	const fallback: DiffSide =
		col === "old"
			? "LEFT"
			: col === "new"
				? "RIGHT"
				: (start.side ?? end.side ?? "RIGHT");
	const sideOf = (row: Element, side: DiffSide | null): DiffSide =>
		row.getAttribute("data-tone") === "same" ? "RIGHT" : (side ?? fallback);
	// The first row from the start with lines on its side, and the last
	// from the end (a column's empty cell, an added block's old side,
	// holds none).
	let startSide: DiffSide = "RIGHT";
	let first: [number, number] | null = null;
	let firstRow: Element | null = null;
	for (const [i, row] of rows.entries()) {
		startSide = sideOf(row, i === 0 ? start.side : null);
		first = linesOn(row, startSide);
		if (first) {
			firstRow = row;
			break;
		}
	}
	let endSide: DiffSide = "RIGHT";
	let final: [number, number] | null = null;
	let lastRow: Element | null = null;
	for (let i = rows.length - 1; i >= 0; i--) {
		const row = rows[i] as Element;
		endSide = sideOf(row, i === rows.length - 1 ? end.side : null);
		final = linesOn(row, endSide);
		if (final) {
			lastRow = row;
			break;
		}
	}
	if (!first || !final || !firstRow || !lastRow) return null;
	return {
		startSide,
		startLine: first[0],
		side: endSide,
		line: final[1],
		rows: { head: firstRow, last: lastRow },
	};
}
