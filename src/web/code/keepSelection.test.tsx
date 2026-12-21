// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodeLine, type Token } from "./Invisibles";
import {
	keepSelection,
	noteSelection,
	resetKeepSelection,
} from "./keepSelection";

/** The highlighting, held until `highlight` (as a grammar chunk still loading). */
const held: (() => void)[] = [];
vi.mock("../files/highlight", () => ({
	highlightLine: (text: string): Promise<Token[]> =>
		new Promise((resolve) => {
			held.push(() => {
				// Each word its own colored token, as shiki gives.
				const tokens: Token[] = [];
				for (const m of text.matchAll(/\S+|\s+/g))
					tokens.push({
						content: m[0],
						offset: m.index ?? 0,
						color: /\S/.test(m[0]) ? "#f00" : undefined,
					});
				resolve(tokens);
			});
		}),
}));

const LINES = ["const answer = 42;", "return answer + 1;"];

function tree(client: QueryClient, lines: readonly string[]) {
	return (
		<QueryClientProvider client={client}>
			<p data-testid="outside">elsewhere</p>
			{lines.map((text, i) => (
				// Rows keyed by position, as DiffBody's: a row may show other code.
				// biome-ignore lint/suspicious/noArrayIndexKey: that is the point
				<div key={i} data-testid={`line${i}`} className="whitespace-pre">
					<CodeLine text={text} lang="typescript" />
				</div>
			))}
		</QueryClientProvider>
	);
}

function renderLines() {
	const client = new QueryClient();
	const view = render(tree(client, LINES));
	return {
		show: (lines: readonly string[]) => view.rerender(tree(client, lines)),
	};
}

/** The point at a column of a line, in its (current) text nodes. */
function at(i: number, col: number): [Node, number] {
	const code = screen
		.getByTestId(`line${i}`)
		.querySelector("[data-code]") as Element;
	const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
	let left = col;
	for (let n = walker.nextNode(); n; n = walker.nextNode()) {
		const len = (n as Text).data.length;
		if (left <= len) return [n, left];
		left -= len;
	}
	throw new Error("no such column");
}

function select(anchor: [Node, number], focus: [Node, number]) {
	document.getSelection()?.setBaseAndExtent(...anchor, ...focus);
}

const colored = (i: number) =>
	screen.getByTestId(`line${i}`).querySelector("span[style]");

/** Lets the highlighting through, once both lines asked for it. */
async function highlight() {
	await waitFor(() => expect(held).toHaveLength(LINES.length));
	await act(async () => {
		for (const release of held.splice(0)) release();
	});
	await waitFor(() => {
		expect(colored(0)).not.toBeNull();
		expect(colored(1)).not.toBeNull();
	});
}

beforeEach(() => {
	held.length = 0;
	resetKeepSelection();
	document.getSelection()?.removeAllRanges();
});
afterEach(cleanup);

describe("a selection across the highlighting's arrival (CAR-591)", () => {
	it("keeps a selection inside one line", async () => {
		renderLines();
		expect(colored(0)).toBeNull();
		select(at(0, 6), at(0, 12));
		expect(document.getSelection()?.toString()).toBe("answer");
		await highlight();
		const selection = document.getSelection() as Selection;
		expect(selection.toString()).toBe("answer");
		// Its ends sit in the new text nodes, not on the line's element.
		expect(selection.anchorNode?.nodeType).toBe(Node.TEXT_NODE);
		expect(selection.focusNode?.nodeType).toBe(Node.TEXT_NODE);
	});

	it("keeps a backwards selection over two lines, and its direction", async () => {
		renderLines();
		select(at(1, 6), at(0, 15));
		const before = document.getSelection()?.toString();
		expect(before).toBe("42;return");
		await highlight();
		const selection = document.getSelection() as Selection;
		expect(selection.toString()).toBe(before);
		expect(
			screen.getByTestId("line1").contains(selection.anchorNode),
		).toBeTruthy();
		expect(
			screen.getByTestId("line0").contains(selection.focusNode),
		).toBeTruthy();
	});

	it("leaves a selection made elsewhere since as it is", async () => {
		renderLines();
		select(at(0, 6), at(0, 12));
		const outside = screen.getByTestId("outside").firstChild as Node;
		select([outside, 0], [outside, 4]);
		await highlight();
		expect(document.getSelection()?.toString()).toBe("else");
		expect(document.getSelection()?.anchorNode).toBe(outside);
	});

	it("doesn't bring back a selection cleared since", async () => {
		renderLines();
		select(at(0, 6), at(0, 12));
		document.getSelection()?.removeAllRanges();
		await highlight();
		expect(document.getSelection()?.rangeCount).toBe(0);
	});

	it("doesn't put a selection onto other text: a row now showing other code", async () => {
		const view = renderLines();
		await highlight();
		select(at(0, 6), at(0, 12));
		expect(document.getSelection()?.toString()).toBe("answer");
		// The row shows other code (a new head, another view), plain until
		// its colors arrive: the same columns there are other characters.
		view.show(["let result = 42;", LINES[1] as string]);
		expect(colored(0)).toBeNull();
		expect(screen.getByTestId("line0").textContent).toBe("let result = 42;");
		expect(document.getSelection()?.toString()).toBe("");
	});
});

describe("keepSelection", () => {
	afterEach(() => {
		document.body.replaceChildren();
	});

	it("leaves a selection changed between the note and the redraw as it is", () => {
		const code = document.createElement("span");
		code.setAttribute("data-code", "");
		code.textContent = "const answer = 42;";
		const outside = document.createElement("p");
		outside.textContent = "elsewhere";
		document.body.append(outside, code);
		const selection = document.getSelection() as Selection;
		selection.setBaseAndExtent(
			code.firstChild as Node,
			6,
			code.firstChild as Node,
			12,
		);
		noteSelection();
		// The reviewer selects elsewhere, then the line is drawn anew.
		const text = outside.firstChild as Node;
		selection.setBaseAndExtent(text, 0, text, 4);
		code.replaceChildren(
			Object.assign(document.createElement("span"), { textContent: "const" }),
			" answer = 42;",
		);
		keepSelection();
		expect(selection.toString()).toBe("else");
		expect(selection.anchorNode).toBe(text);
		// Forgotten: a later redraw doesn't bring it back either.
		keepSelection();
		expect(selection.toString()).toBe("else");
	});
});
