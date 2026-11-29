import { useRef, useSyncExternalStore } from "react";
import type { GlossaryMatch } from "../../../../shared/glossary";
import {
	hasLinesIndex,
	lineMatches,
	subscribeLines,
} from "../../../glossary/useGlossaryIndex";
import { BLOCK_TAGS, wrapBetween } from "./renderBlocks";

/**
 * Glossary underlines in the Rendered view (CAR-335, spec "Markdown
 * renderer"): the rendered blocks' HTML is the sanitized output of
 * renderBlocks / renderPair, and the underlines are added to it after
 * sanitizing, as the word marks are: matching runs on the document's own
 * text as it renders (the text nodes of each block element: a paragraph,
 * an item, a cell), and each match's edges become marker nodes that
 * `wrapBetween` turns into `span.glossary-term[data-glossary=<entry id>]`.
 * No character of the content is read as a mark, so a document can't forge
 * an underline (its own private-use code points and `data-glossary`
 * attributes stay text, or are DOMPurify's to drop), and the term and its
 * definition never enter the HTML: only the entry's id, as an attribute.
 *
 * Composes with the word marks: a merged block's added words and shared
 * text are matched as the new side reads (removed words left out), and a
 * removed word as the old side reads; a match crossing a mark's edge is cut
 * at it (`wrapBetween`). Inside a link or a code span the underline goes
 * inside the element, which keeps working. Text the renderer wrote itself
 * (an image placeholder's alt and path) is never matched.
 */

/** Text the renderer wrote (an image placeholder's words): not the document's. */
const SKIP = "button, .md-image-alt, .md-image-path";
const DEL = "del.md-del";
const INS = "ins.md-ins";

/** A run of one block element's text, as one side reads it. */
interface Run {
	text: string;
	pieces: { node: Text; start: number }[];
	/** The old side's run: only its matches touching a removed word count. */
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
		{
			acceptNode: (n) =>
				n instanceof Element && n.matches(SKIP)
					? NodeFilter.FILTER_REJECT
					: NodeFilter.FILTER_ACCEPT,
		},
	);
	for (let n = walker.nextNode(); n; n = walker.nextNode()) {
		if (n.nodeType === Node.TEXT_NODE) items.push(n as Text);
		else if (n.nodeName === "BR") items.push("br");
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

/** Where a run offset falls: the piece holding character `at` (`end`: `at - 1`). */
function pointOf(run: Run, at: number, end: boolean) {
	for (const p of run.pieces) {
		const len = p.node.data.length;
		if (end ? at > p.start && at <= p.start + len : at < p.start + len) {
			return { node: p.node, offset: at - p.start };
		}
	}
	return null;
}

interface Edge {
	offset: number;
	marker: Text;
	close: boolean;
}

/**
 * `html` with the glossary's matches underlined: `matchesOf` gives a run
 * text's matches (`glossaryTexts`'s texts). The HTML as it was when
 * nothing matches, or when the marks can't be placed.
 */
export function glossHtml(
	html: string,
	matchesOf: (text: string) => readonly GlossaryMatch[],
): string {
	const t = parse(html);
	const root = t.content;
	const doc = root.ownerDocument;
	const spans: { open: Text; close: Text; entry: string }[] = [];
	const edges = new Map<Text, Edge[]>();
	const edge = (node: Text, e: Edge) => {
		const list = edges.get(node);
		if (list) list.push(e);
		else edges.set(node, [e]);
	};
	for (const run of runsOf(root)) {
		for (const m of matchesOf(run.text)) {
			const from = pointOf(run, m.from, false);
			const to = pointOf(run, m.to, true);
			if (!from || !to) continue;
			if (run.old) {
				// The old side's text but a removed word: the new side's run has it.
				const touched = run.pieces.filter(
					(p) => p.start < m.to && p.start + p.node.data.length > m.from,
				);
				if (!touched.some((p) => within(p.node, DEL))) continue;
			}
			const open = doc.createTextNode("");
			const close = doc.createTextNode("");
			edge(from.node, { offset: from.offset, marker: open, close: false });
			edge(to.node, { offset: to.offset, marker: close, close: true });
			spans.push({ open, close, entry: m.entry });
		}
	}
	if (spans.length === 0) return html;
	try {
		for (const [node, list] of edges) {
			const parent = node.parentNode;
			if (!parent) throw new Error("detached");
			const offsets = [...new Set(list.map((e) => e.offset))].sort(
				(a, b) => b - a,
			);
			for (const offset of offsets) {
				const ref =
					offset >= node.data.length
						? node.nextSibling
						: offset === 0
							? node
							: node.splitText(offset);
				// At one spot, a match's end before the next one's start.
				const here = list.filter((e) => e.offset === offset);
				for (const e of [
					...here.filter((x) => x.close),
					...here.filter((x) => !x.close),
				]) {
					parent.insertBefore(e.marker, ref);
				}
			}
		}
		for (const s of spans) {
			wrapBetween(s.open, s.close, () => {
				const el = doc.createElement("span");
				el.className = "glossary-term";
				el.setAttribute("data-glossary", s.entry);
				return el;
			});
		}
		for (const s of spans) {
			s.open.remove();
			s.close.remove();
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
