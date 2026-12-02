import type { DiffSide } from "../../../../shared/types";

/**
 * A text selection in the Rendered view of a Markdown file (CAR-356, spec
 * 2026-11-30-rendered-selection-design.md) as source lines: those of the
 * blocks it touches, on the side it is on, from the first block's first
 * line to the last block's last line, in the view's own numbering (the
 * since view's old side is the compared patch set's: MarkdownView maps it
 * to GitHub's, and keeps it to the lines GitHub's diff has). No columns: a
 * rendered character has no exact source one.
 *
 * What it reads of the DOM (MarkdownView):
 * - `[data-testid="md-doc"]`: the document; the selection lies in one, its
 *   rows (`[data-testid="md-block"]`) its children;
 * - a row's `data-tone` (`same` for an unchanged block, whose lines are the
 *   new side's on either column, as a context line is RIGHT from either
 *   cell in the line view), `data-new-lines` and `data-old-lines`
 *   (`from-to`, the side's source lines of its blocks; none when it has
 *   none on that side);
 * - the document's text in a row: its rendered blocks (`.md-content`) and
 *   changed lines shown as source (`md-hidden-line`); never its controls,
 *   chips or threads;
 * - the side of a piece of text: side by side, its column
 *   (`data-col="old"`/`"new"`); unified, a struck old block
 *   (`.md-content.md-old`) or a struck word of a changed block (`del.md-del`) is
 *   the old side, any other the new one; a changed line shown as source
 *   by its `data-kind` (`del`, `add`).
 *
 * Each end is read from the selected text nearest it in its row, so an end
 * that lies outside the text (in a thread under the block, between rows)
 * keeps its block, on that block's own side. Only the rows between the
 * ends are looked at: cheap on every scroll frame, however long the
 * document.
 */
export interface RenderedRange {
	startSide: DiffSide;
	startLine: number;
	side: DiffSide;
	line: number;
	/** The first block's lines on `startSide`, and the last one's on `side`. */
	blocks: { first: [number, number]; last: [number, number] };
	/** The rows of its first and last block, as shown. */
	rows: { head: Element; last: Element };
	/** The text selected in its first and last block: where the bar goes. */
	text: { first: Range; last: Range };
}

const MD_DOC = '[data-testid="md-doc"]';
const MD_BLOCK = '[data-testid="md-block"]';
const CONTENT = '.md-content, [data-testid="md-hidden-line"]';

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

/** The column (side by side) a node is in, or null. */
function colOf(node: Node): "old" | "new" | null {
	const col = elementOf(node)?.closest("[data-col]")?.getAttribute("data-col");
	return col === "old" || col === "new" ? col : null;
}

/** The side of a piece of the document's text in its row. */
function sideOf(row: Element, text: Node): DiffSide {
	if (row.getAttribute("data-tone") === "same") return "RIGHT";
	const el = elementOf(text);
	const hidden = el?.closest('[data-testid="md-hidden-line"]');
	if (hidden) {
		// An orphan run's lines (md-orphan) are the head's.
		if (!hidden.closest('[data-testid="md-hidden"]')) return "RIGHT";
		return hidden.getAttribute("data-kind") === "del" ? "LEFT" : "RIGHT";
	}
	const col = colOf(text);
	if (col) return col === "old" ? "LEFT" : "RIGHT";
	if (el?.closest(".md-content.md-old")) return "LEFT";
	// A changed block's merged rendering: its struck words (the word diff's
	// `md-del`, never the document's own ~~strike~~) are the old side's.
	if (el?.closest("del.md-del") && row.hasAttribute("data-old-lines")) {
		return "LEFT";
	}
	return "RIGHT";
}

/**
 * The selected text nodes of the document's text in `row` (on `col`, side
 * by side), with something besides white space selected.
 */
function selectedText(
	range: Range,
	row: Element,
	col: "old" | "new" | null,
): Text[] {
	const out: Text[] = [];
	const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
	for (let t = walker.nextNode(); t; t = walker.nextNode()) {
		const text = t as Text;
		if (!range.intersectsNode(text)) continue;
		if (!text.parentElement?.closest(CONTENT)) continue;
		if (col && colOf(text) !== col) continue;
		if (partOf(range, text).toString().trim() === "") continue;
		out.push(text);
	}
	return out;
}

/** The part of `text` the range holds. */
function partOf(range: Range, text: Text): Range {
	const part = document.createRange();
	part.setStart(text, text === range.startContainer ? range.startOffset : 0);
	part.setEnd(
		text,
		text === range.endContainer ? range.endOffset : text.data.length,
	);
	return part;
}

/**
 * The row an end of the range lies in or next to: its own row, else the
 * first row after it (`dir` 1, the start) or before it (-1, the end).
 */
function rowAt(
	doc: Element,
	node: Node,
	offset: number,
	dir: 1 | -1,
): Element | null {
	let child: Node | null;
	if (node === doc) {
		child =
			dir > 0
				? (doc.childNodes[offset] ?? null)
				: (doc.childNodes[offset - 1] ?? null);
	} else {
		child = node;
		while (child && child.parentNode !== doc) child = child.parentNode;
	}
	for (let c = child; c; c = dir > 0 ? c.nextSibling : c.previousSibling) {
		if (c instanceof Element && c.matches(MD_BLOCK)) return c;
	}
	return null;
}

/** Whether an end of the range is in the document's text (not a control). */
const inText = (node: Node) => elementOf(node)?.closest(CONTENT) != null;

/**
 * The source lines a selection in a Rendered document makes, or null: it
 * isn't inside one document, holds no block's text, or runs from one
 * column of a side-by-side view into the other.
 */
export function renderedRange(range: Range): RenderedRange | null {
	if (range.collapsed) return null;
	const doc = elementOf(range.commonAncestorContainer)?.closest(MD_DOC);
	if (!doc) return null;
	const head = rowAt(doc, range.startContainer, range.startOffset, 1);
	const tail = rowAt(doc, range.endContainer, range.endOffset, -1);
	if (!head || !tail) return null;
	let rows: Element[] = [];
	for (let r: Element | null = head; r; r = r.nextElementSibling) {
		if (r.matches(MD_BLOCK)) rows.push(r);
		if (r === tail) break;
	}
	if (rows.at(-1) !== tail) return null;
	// Side by side, a selection is on one column (as in the line view): an
	// end in the text says which; else the text it holds does.
	const startCol = inText(range.startContainer)
		? colOf(range.startContainer)
		: null;
	const endCol = inText(range.endContainer) ? colOf(range.endContainer) : null;
	if (startCol && endCol && startCol !== endCol) return null;
	let col = startCol ?? endCol;
	// A row it only touches at an edge (a triple click ends at the next
	// block's start), or only in its controls, isn't in it.
	let firstText: Text[] = [];
	while (rows.length > 0) {
		firstText = selectedText(range, rows[0] as Element, col);
		if (firstText.length > 0) break;
		rows = rows.slice(1);
	}
	let lastText: Text[] = firstText;
	while (rows.length > 1) {
		lastText = selectedText(range, rows.at(-1) as Element, col);
		if (lastText.length > 0) break;
		rows = rows.slice(0, -1);
	}
	if (rows.length === 1) lastText = firstText;
	const first = firstText[0];
	const last = lastText.at(-1);
	if (!first || !last) return null;
	col ??= colOf(first);
	if (col && colOf(last) !== col) return null;
	const headRow = rows[0] as Element;
	const lastRow = rows.at(-1) as Element;
	// The side a row between has its lines on: the column's, else the end's.
	const between = (row: Element, side: DiffSide): DiffSide =>
		row.getAttribute("data-tone") === "same"
			? "RIGHT"
			: col
				? col === "old"
					? "LEFT"
					: "RIGHT"
				: side;
	// The first row from the start with lines on its side, and the last
	// from the end (a column's empty cell, an added block's old side,
	// holds none).
	const startOf = sideOf(headRow, first);
	const endOf = sideOf(lastRow, last);
	let startSide: DiffSide = startOf;
	let firstLines: [number, number] | null = null;
	for (const [i, row] of rows.entries()) {
		startSide = i === 0 ? startOf : between(row, startOf);
		firstLines = linesOn(row, startSide);
		if (firstLines) break;
	}
	let endSide: DiffSide = endOf;
	let lastLines: [number, number] | null = null;
	for (let i = rows.length - 1; i >= 0; i--) {
		const row = rows[i] as Element;
		endSide = i === rows.length - 1 ? endOf : between(row, endOf);
		lastLines = linesOn(row, endSide);
		if (lastLines) break;
	}
	if (!firstLines || !lastLines) return null;
	return {
		startSide,
		startLine: firstLines[0],
		side: endSide,
		line: lastLines[1],
		blocks: { first: firstLines, last: lastLines },
		rows: { head: headRow, last: lastRow },
		text: { first: partOf(range, first), last: partOf(range, last) },
	};
}
