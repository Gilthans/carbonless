// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderedRange } from "./renderedSelection";

/*
 * The span a selection in the Rendered view makes (CAR-356): the source
 * lines of the blocks it touches, on its side, whole blocks.
 */

afterEach(() => {
	document.body.innerHTML = "";
});

/** Unified: an unchanged block, a changed one (old struck, new), an added one. */
function unified() {
	document.body.innerHTML = `
<section data-path="README.md">
	<div class="head">README.md</div>
	<div data-testid="md-doc">
		<div data-testid="md-block" data-tone="same" data-row="s0" data-new-lines="1-1">
			<div class="md-gutter"></div>
			<div class="md-body" data-col="doc"><div class="markdown-body md-content"><h1 id="h">Widget</h1></div></div>
		</div>
		<div data-testid="md-block" data-tone="changed" data-row="c1" data-new-lines="3-4" data-old-lines="3-5">
			<div class="md-gutter"><button>Comment</button></div>
			<div class="md-body" data-col="doc">
				<div class="markdown-body md-content md-old"><p id="old">Old words here.</p></div>
				<div class="markdown-body md-content md-new"><p id="new">New <span data-glossary="g1">words</span> here.</p></div>
			</div>
		</div>
		<div data-testid="md-block" data-tone="added" data-row="c2" data-new-lines="6-8">
			<div class="md-gutter"></div>
			<div class="md-body" data-col="doc"><div class="markdown-body md-content md-new"><p id="added">Added para.</p></div></div>
		</div>
		<div data-testid="md-block" data-tone="removed" data-row="c3" data-old-lines="10-11">
			<div class="md-gutter"></div>
			<div class="md-body" data-col="doc"><div class="markdown-body md-content md-old"><p id="removed">Removed para.</p></div></div>
			<div class="threads"><p id="thread">A thread under it.</p></div>
		</div>
		<div data-testid="md-block" data-tone="changed" data-row="c4" data-new-lines="13-13" data-old-lines="14-14">
			<div class="md-gutter"></div>
			<div class="md-body" data-col="doc"><div class="markdown-body md-content"><p id="merged">Keep <del class="md-del" id="struck">gone</del><ins class="md-ins" id="put">put</ins> here, <del id="strike">struck in the text</del>.</p></div></div>
		</div>
	</div>
</section>`;
}

/** Side by side: a changed block's old and new columns, then an unchanged one. */
function split() {
	document.body.innerHTML = `
<section data-path="README.md">
	<div data-testid="md-doc">
		<div data-testid="md-block" class="md-row md-split" data-tone="changed" data-row="c0" data-new-lines="3-4" data-old-lines="3-5">
			<div class="md-gutter" data-col="old"></div>
			<div class="md-body" data-col="old"><div class="markdown-body md-content"><p id="old">Old words here.</p></div></div>
			<div class="md-gutter" data-col="new"></div>
			<div class="md-body" data-col="new"><div class="markdown-body md-content"><p id="new">New words here.</p></div></div>
		</div>
		<div data-testid="md-block" class="md-row md-split" data-tone="removed" data-row="c1" data-old-lines="7-9">
			<div class="md-gutter" data-col="old"></div>
			<div class="md-body" data-col="old"><div class="markdown-body md-content md-old"><p id="gone">Gone para.</p></div></div>
			<div class="md-gutter" data-col="new"></div>
			<div class="md-body" data-col="new"></div>
		</div>
		<div data-testid="md-block" class="md-row md-split" data-tone="same" data-row="s2" data-new-lines="9-9">
			<div class="md-gutter" data-col="old"></div>
			<div class="md-body" data-col="old"><div class="markdown-body md-content"><p id="sameOld">Same.</p></div></div>
			<div class="md-gutter" data-col="new"></div>
			<div class="md-body" data-col="new"><div class="markdown-body md-content"><p id="sameNew">Same.</p></div></div>
		</div>
	</div>
</section>`;
}

/** The first text node under `#id`, at `offset`. */
const at = (id: string, offset: number): [Node, number] => {
	const el = document.getElementById(id);
	const walker = document.createTreeWalker(el as Node, NodeFilter.SHOW_TEXT);
	const t = walker.nextNode();
	if (!t) throw new Error(`no text in #${id}`);
	return [t, offset];
};

const range = (start: [Node, number], end: [Node, number]) => {
	const r = document.createRange();
	r.setStart(...start);
	r.setEnd(...end);
	return r;
};

const lines = (r: Range) => {
	const got = renderedRange(r);
	return got
		? {
				startSide: got.startSide,
				startLine: got.startLine,
				side: got.side,
				line: got.line,
			}
		: null;
};

describe("renderedRange", () => {
	it("a word in one block: that block's lines, on its side", () => {
		unified();
		expect(lines(range(at("new", 0), at("new", 3)))).toEqual({
			startSide: "RIGHT",
			startLine: 3,
			side: "RIGHT",
			line: 4,
		});
		// An unchanged block: its new lines.
		expect(lines(range(at("h", 0), at("h", 6)))).toEqual({
			startSide: "RIGHT",
			startLine: 1,
			side: "RIGHT",
			line: 1,
		});
	});

	it("a glossary underline inside the selection changes nothing", () => {
		unified();
		const word = document.querySelector("[data-glossary]") as Element;
		const r = document.createRange();
		r.selectNodeContents(word);
		expect(lines(r)).toEqual({
			startSide: "RIGHT",
			startLine: 3,
			side: "RIGHT",
			line: 4,
		});
	});

	it("several blocks: the first block's first line to the last block's last", () => {
		unified();
		expect(lines(range(at("new", 4), at("added", 5)))).toEqual({
			startSide: "RIGHT",
			startLine: 3,
			side: "RIGHT",
			line: 8,
		});
		const got = renderedRange(range(at("h", 0), at("added", 5)));
		expect(got?.rows.head.getAttribute("data-row")).toBe("s0");
		expect(got?.rows.last.getAttribute("data-row")).toBe("c2");
	});

	it("a block only touched at its edge isn't in it", () => {
		unified();
		// From the heading to the very start of the next block's text.
		const r = range(at("h", 0), at("old", 0));
		expect(lines(r)).toEqual({
			startSide: "RIGHT",
			startLine: 1,
			side: "RIGHT",
			line: 1,
		});
	});

	it("the old side: a struck block's old lines are LEFT", () => {
		unified();
		expect(lines(range(at("old", 0), at("old", 3)))).toEqual({
			startSide: "LEFT",
			startLine: 3,
			side: "LEFT",
			line: 5,
		});
		// From the old words into the new ones: old start, new end.
		expect(lines(range(at("old", 4), at("new", 3)))).toEqual({
			startSide: "LEFT",
			startLine: 3,
			side: "RIGHT",
			line: 4,
		});
	});

	it("side by side: the old column's lines are LEFT, across blocks too", () => {
		split();
		expect(lines(range(at("old", 0), at("old", 3)))).toEqual({
			startSide: "LEFT",
			startLine: 3,
			side: "LEFT",
			line: 5,
		});
		expect(lines(range(at("old", 0), at("gone", 4)))).toEqual({
			startSide: "LEFT",
			startLine: 3,
			side: "LEFT",
			line: 9,
		});
		expect(lines(range(at("new", 0), at("new", 3)))).toEqual({
			startSide: "RIGHT",
			startLine: 3,
			side: "RIGHT",
			line: 4,
		});
		// An unchanged block's old column: its line, RIGHT, as in the line view.
		expect(lines(range(at("sameOld", 0), at("sameOld", 4)))).toEqual({
			startSide: "RIGHT",
			startLine: 9,
			side: "RIGHT",
			line: 9,
		});
	});

	it("a selection crossing both columns gives none", () => {
		split();
		expect(renderedRange(range(at("old", 0), at("new", 3)))).toBeNull();
		expect(renderedRange(range(at("gone", 0), at("sameNew", 3)))).toBeNull();
	});

	it("a selection starting outside the document gives none", () => {
		unified();
		const head = document.querySelector(".head") as Element;
		expect(
			renderedRange(range([head.firstChild as Node, 0], at("new", 3))),
		).toBeNull();
	});

	it("a selection with no block text gives none", () => {
		unified();
		const button = document.querySelector("button") as Element;
		const r = document.createRange();
		r.selectNodeContents(button);
		expect(renderedRange(r)).toBeNull();
	});

	it("an end outside the block's text (a thread under it) keeps that block, on its own side", () => {
		unified();
		expect(lines(range(at("added", 0), at("thread", 3)))).toEqual({
			startSide: "RIGHT",
			startLine: 6,
			side: "LEFT",
			line: 11,
		});
		// Both ends between rows: the rows' own sides.
		const md = document.querySelector('[data-testid="md-doc"]') as Element;
		const rows = [...md.children];
		const nodes = [...md.childNodes];
		const r = document.createRange();
		r.setStart(md, nodes.indexOf(rows[2] as Element));
		r.setEnd(md, nodes.indexOf(rows[3] as Element) + 1);
		expect(lines(r)).toEqual({
			startSide: "RIGHT",
			startLine: 6,
			side: "LEFT",
			line: 11,
		});
	});

	it("a changed block's merged rendering: a struck word is its old lines, an added one its new", () => {
		unified();
		expect(lines(range(at("struck", 0), at("struck", 4)))).toEqual({
			startSide: "LEFT",
			startLine: 14,
			side: "LEFT",
			line: 14,
		});
		// The document's own ~~strike~~ (a classless del) is its new text.
		expect(lines(range(at("strike", 0), at("strike", 6)))).toEqual({
			startSide: "RIGHT",
			startLine: 13,
			side: "RIGHT",
			line: 13,
		});
		expect(lines(range(at("put", 0), at("put", 3)))).toEqual({
			startSide: "RIGHT",
			startLine: 13,
			side: "RIGHT",
			line: 13,
		});
	});

	it("gives each end's block lines and selected text, for the bar and the clamp to GitHub's diff", () => {
		unified();
		const got = renderedRange(range(at("new", 4), at("added", 5)));
		expect(got?.blocks).toEqual({ first: [3, 4], last: [6, 8] });
		expect(got?.text.first.toString()).toBe("words");
		expect(got?.text.last.toString()).toBe("Added");
	});

	it("looks only at the rows between its ends, however long the document", () => {
		const blocks = Array.from(
			{ length: 400 },
			(_, i) =>
				`<div data-testid="md-block" data-tone="same" data-new-lines="${i + 1}-${i + 1}"><div class="md-body"><div class="markdown-body md-content"><p id="p${i}">Block ${i}.</p></div></div></div>`,
		).join("");
		document.body.innerHTML = `<div data-testid="md-doc">${blocks}</div>`;
		const spy = vi.spyOn(Range.prototype, "intersectsNode");
		const got = lines(range(at("p200", 0), at("p200", 5)));
		expect(got).toEqual({
			startSide: "RIGHT",
			startLine: 201,
			side: "RIGHT",
			line: 201,
		});
		expect(spy.mock.calls.length).toBeLessThan(20);
		spy.mockRestore();
	});
});
