import { useRef, useSyncExternalStore } from "react";
import type { GlossaryMatch } from "../../../../shared/glossary";
import {
	hasLinesIndex,
	lineMatches,
	subscribeLines,
} from "../../../glossary/useGlossaryIndex";
import { BLOCK_TAGS } from "./renderBlocks";

/**
 * Glossary underlines in the Rendered view (CAR-335, spec "Markdown
 * renderer"): the rendered blocks' HTML is the sanitized output of
 * renderBlocks / renderPair, and the underlines are added to it after
 * sanitizing, as the word marks are: matching runs on the document's own
 * text as it renders (the text nodes of each block element: a paragraph,
 * an item, a cell, cut at a line break or an image), and each match's
 * slice of each text node it covers is wrapped in
 * `span.glossary-term[data-glossary=<entry id>]`. No character of the
 * content is read as a mark, so a document can't forge an underline (its
 * own private-use code points and `data-glossary` attributes stay text, or
 * are DOMPurify's to drop), and the term and its definition never enter
 * the HTML: only the entry's id, as an attribute.
 *
 * Composes with the word marks: a merged block's added words and shared
 * text are matched as the new side reads (removed words left out), and
 * removed words as the old side reads (only their own slices underlined),
 * so the two never overlap and a removed word never takes a new-side
 * term's card. Inside a link or a code span the underline goes inside the
 * element, which keeps working. Text the renderer wrote itself (an image
 * placeholder's alt and path) is never matched.
 */

/** Text the renderer wrote (an image placeholder's words): not the document's. */
const SKIP = "button, .md-image-alt, .md-image-path";
/** What breaks a run of text: a line break, an image, a placeholder, a checkbox. */
const BREAKS = "br, img, input, button, .md-local-image";
const DEL = "del.md-del";
const INS = "ins.md-ins";

/** A run of one block element's text, as one side reads it. */
interface Run {
	text: string;
	pieces: { node: Text; start: number }[];
	/** The old side's run: only its slices in removed words are underlined. */
	old: boolean;
}

/** The block element holding `n` (or the root): a run never crosses one. */
function blockOf(n: Node, root: Node): Node {
	for (let p = n.parentNode; p && p !== root; p = p.parentNode) {
		if (BLOCK_TAGS.has(p.nodeName)) return p;
	}
	return root;
}

const within = (t: Text, selector: string): boolean =>
	t.parentElement?.closest(selector) != null;

/**
 * The runs of `root`'s text: per block element, cut at each `<br>`, first
 * as the new side reads (removed words left out), then, for runs holding a
 * removed word, as the old side reads (added words left out). The same
 * HTML gives the same runs, in the same order.
 */
function runsOf(root: DocumentFragment): Run[] {
	const doc = root.ownerDocument;
	const items: (Text | "br")[] = [];
	const walker = doc.createTreeWalker(
		root,
		NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
	);
	for (let n = walker.nextNode(); n; n = walker.nextNode()) {
		if (n.nodeType === Node.TEXT_NODE) {
			if (!within(n as Text, SKIP)) items.push(n as Text);
		} else if ((n as Element).matches(BREAKS)) items.push("br");
	}
	const side = (old: boolean): Run[] => {
		const out: Run[] = [];
		let run: Run | null = null;
		let block: Node | null = null;
		for (const item of items) {
			if (item === "br") {
				run = null;
				continue;
			}
			if (within(item, old ? INS : DEL)) continue;
			const b = blockOf(item, root);
			if (!run || b !== block) {
				run = { text: "", pieces: [], old };
				block = b;
				out.push(run);
			}
			run.pieces.push({ node: item, start: run.text.length });
			run.text += item.data;
		}
		return out.filter((r) => r.text.trim() !== "");
	};
	const removed = side(true).filter((r) =>
		r.pieces.some((p) => within(p.node, DEL)),
	);
	return [...side(false), ...removed];
}

const parse = (html: string): HTMLTemplateElement => {
	// A template: its content is inert (no image loads, no scripts).
	const t = document.createElement("template");
	t.innerHTML = html;
	return t;
};

/** The texts `glossHtml` matches in `html`, in its order. */
export function glossaryTexts(html: string): string[] {
	return runsOf(parse(html).content).map((r) => r.text);
}

/** Where a match lies in one text node: `[from, to)` of its data. */
interface Slice {
	from: number;
	to: number;
	entry: string;
}

const SPACE = /\s/;

/**
 * A match's slices, one per text node it covers (an old-side run's: only
 * those of removed words, the new side's run holds the rest), each
 * trimmed of the spaces at its ends (a match split at a link's edge
 * doesn't underline the space after it).
 */
function slicesOf(run: Run, m: GlossaryMatch): [Text, Slice][] {
	const out: [Text, Slice][] = [];
	for (const p of run.pieces) {
		const data = p.node.data;
		let from = Math.max(m.from, p.start) - p.start;
		let to = Math.min(m.to, p.start + data.length) - p.start;
		if (from >= to) continue;
		if (run.old && !within(p.node, DEL)) continue;
		while (from < to && SPACE.test(data[from] as string)) from++;
		while (to > from && SPACE.test(data[to - 1] as string)) to--;
		if (from < to) out.push([p.node, { from, to, entry: m.entry }]);
	}
	return out;
}

/**
 * `html` with the glossary's matches underlined: `matchesOf` gives a run
 * text's matches (`glossaryTexts`'s texts). Each match is underlined in
 * slices, one per text node it covers, so an underline never wraps an
 * element (a removed word, an image) and never nests in another. The HTML
 * as it was when nothing matches, or when the underlines can't be placed.
 */
export function glossHtml(
	html: string,
	matchesOf: (text: string) => readonly GlossaryMatch[],
): string {
	const t = parse(html);
	const root = t.content;
	const doc = root.ownerDocument;
	const slices = new Map<Text, Slice[]>();
	for (const run of runsOf(root)) {
		for (const m of matchesOf(run.text)) {
			for (const [node, slice] of slicesOf(run, m)) {
				const list = slices.get(node);
				if (list) list.push(slice);
				else slices.set(node, [slice]);
			}
		}
	}
	if (slices.size === 0) return html;
	try {
		for (const [node, list] of slices) {
			// Right to left: the node keeps the text before each slice. One
			// side's matches never overlap, and a node is one side's.
			list.sort((a, b) => b.from - a.from);
			let end = Number.POSITIVE_INFINITY;
			for (const s of list) {
				if (s.to > end) throw new Error("overlapping slices");
				end = s.from;
				if (s.to < node.data.length) node.splitText(s.to);
				const mid = s.from > 0 ? node.splitText(s.from) : node;
				const span = doc.createElement("span");
				span.className = "glossary-term";
				span.setAttribute("data-glossary", s.entry);
				mid.parentNode?.insertBefore(span, mid);
				span.appendChild(mid);
			}
		}
		return t.innerHTML;
	} catch {
		return html;
	}
}

const same = (
	a: readonly (readonly GlossaryMatch[])[],
	b: readonly (readonly GlossaryMatch[])[],
) => a.length === b.length && a.every((x, i) => x === b[i]);

interface Memo {
	html: string;
	texts: string[];
	matches: readonly (readonly GlossaryMatch[])[];
	out: string;
}

/**
 * A rendered block's HTML with the page's glossary underlined. Each text's
 * matches come from the lines' store (useGlossaryIndex.ts), which hands a
 * text whose matches didn't change the very array it had: a glossary
 * change gives a block whose matches are the same the same string, so it
 * doesn't render again (only the blocks a change touches do). The HTML is
 * read for its texts once per block, and only while there is a glossary.
 */
export function useGlossedHtml(html: string): string {
	const memo = useRef<Memo | null>(null);
	const get = (): string => {
		if (!hasLinesIndex()) return html;
		let m = memo.current;
		if (!m || m.html !== html) {
			m = { html, texts: glossaryTexts(html), matches: [], out: html };
			memo.current = m;
		}
		const matches = m.texts.map(lineMatches);
		if (m.matches.length > 0 && same(matches, m.matches)) return m.out;
		m.matches = matches;
		m.out = matches.every((x) => x.length === 0)
			? html
			: glossHtml(html, lineMatches);
		return m.out;
	};
	return useSyncExternalStore(subscribeLines, get, get);
}
