/**
 * Keeps a text selection across a code line's highlighting arriving
 * (CAR-591). CodeLine then draws the same characters anew, as colored
 * tokens: the text nodes the selection's ends sat in are removed, and the
 * browser moves those ends to their parent, collapsing a selection inside
 * one line. (A redraw that keeps an end's text node, changing its text,
 * moves that end itself: it is left where the browser put it.) A CodeLine that is about to redraw notes the selection
 * (`noteSelection`, while rendering, before the DOM changes), each end as a
 * column in its line's `[data-code]` where it is in one; once the DOM has
 * changed (`keepSelection`, a layout effect: before paint, so nothing
 * flickers or moves), the ends the redraw displaced are put back at their
 * columns. Only a selection the redraw displaced is put back, and only
 * onto the same text: one the reviewer has changed since, or cleared, or
 * whose line is gone or shows other text now (a row reused for other code,
 * as a new head or another view arrives), is left as it is. Setting a selection doesn't scroll or move focus.
 */

interface End {
	node: Node;
	offset: number;
	/**
	 * The line's `[data-code]` holding this end, its column there, and the
	 * line's text then (the end goes back only onto the same text).
	 */
	line?: { root: Element; col: number; text: string };
}

interface Noted {
	anchor: End;
	focus: End;
}

let noted: Noted | null = null;

const same = (end: End, node: Node | null, offset: number) =>
	end.node === node && end.offset === offset;

/** The column of a point in a line: the text before it (codeSpan.ts reads columns the same way). */
function colOf(root: Element, node: Node, offset: number): number {
	const head = document.createRange();
	head.setStart(root, 0);
	head.setEnd(node, offset);
	return head.toString().length;
}

function endOf(node: Node, offset: number): End {
	const el = node instanceof Element ? node : node.parentElement;
	const root = el?.closest("[data-code]");
	return root
		? {
				node,
				offset,
				line: {
					root,
					col: colOf(root, node, offset),
					text: root.textContent ?? "",
				},
			}
		: { node, offset };
}

/**
 * Notes the current selection, unless it is the one already noted. Called
 * by a CodeLine while it renders an update (the DOM still the old one).
 */
export function noteSelection(): void {
	const selection = document.getSelection();
	if (
		!selection ||
		selection.rangeCount === 0 ||
		selection.isCollapsed ||
		!selection.anchorNode ||
		!selection.focusNode
	) {
		noted = null;
		return;
	}
	if (
		noted &&
		same(noted.anchor, selection.anchorNode, selection.anchorOffset) &&
		same(noted.focus, selection.focusNode, selection.focusOffset)
	) {
		return;
	}
	const anchor = endOf(selection.anchorNode, selection.anchorOffset);
	const focus = endOf(selection.focusNode, selection.focusOffset);
	noted = anchor.line || focus.line ? { anchor, focus } : null;
}

/** The text node and offset at a column of a line (the end of a text when two meet). */
function pointAt(root: Element, col: number): { node: Node; offset: number } {
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	let left = col;
	let last: Text | null = null;
	for (let n = walker.nextNode(); n; n = walker.nextNode()) {
		const text = n as Text;
		if (left <= text.data.length) return { node: text, offset: left };
		left -= text.data.length;
		last = text;
	}
	return last
		? { node: last, offset: last.data.length }
		: { node: root, offset: root.childNodes.length };
}

/**
 * Where an end goes back to, or null when the selection there isn't the
 * noted one any more: an end is either where it was, or was in a line the
 * redraw displaced it within (its text node gone, the end now on an element
 * of that line) and that still shows the same text.
 */
function settle(
	end: End,
	node: Node | null,
	offset: number,
): { node: Node; offset: number; moved: boolean } | null {
	if (!node) return null;
	if (same(end, node, offset)) return { node, offset, moved: false };
	const line = end.line;
	if (
		!line?.root.isConnected ||
		line.root.contains(end.node) ||
		node.nodeType !== Node.ELEMENT_NODE ||
		!line.root.contains(node) ||
		line.root.textContent !== line.text
	) {
		return null;
	}
	return { ...pointAt(line.root, line.col), moved: true };
}

/**
 * Puts back the noted selection's ends a redraw displaced. Called by a
 * CodeLine after its DOM changed (a layout effect); a no-op when nothing
 * was displaced.
 */
export function keepSelection(): void {
	if (!noted) return;
	const selection = document.getSelection();
	if (!selection || selection.rangeCount === 0) {
		noted = null;
		return;
	}
	const anchor = settle(
		noted.anchor,
		selection.anchorNode,
		selection.anchorOffset,
	);
	const focus = settle(noted.focus, selection.focusNode, selection.focusOffset);
	if (!anchor || !focus) {
		noted = null;
		return;
	}
	if (!anchor.moved && !focus.moved) return;
	selection.setBaseAndExtent(
		anchor.node,
		anchor.offset,
		focus.node,
		focus.offset,
	);
	noted = {
		anchor: { ...noted.anchor, node: anchor.node, offset: anchor.offset },
		focus: { ...noted.focus, node: focus.node, offset: focus.offset },
	};
}

/** Forgets the noted selection (tests). */
export function resetKeepSelection(): void {
	noted = null;
}
