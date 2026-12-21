// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildGlossaryIndex,
	type GlossaryEntry,
	matchText,
} from "../../shared/glossary";
import { markdownBlocks } from "../../shared/markdownBlocks";
import type { PrOverview } from "../../shared/types";
import { overviewQuery } from "../api";
import { glossHtml } from "../files/renderers/markdown/glossaryMarks";
import { renderBlocks } from "../files/renderers/markdown/renderBlocks";
import { GLOSSARY_KEY, type GlossaryAnswer } from "./api";
import { GlossaryCardHost } from "./GlossaryCard";

const ODD: GlossaryEntry = {
	id: "01jgl000000000000000000001",
	term: "<img src=x onerror=alert(1)>",
	synonyms: ["<T>", "C++"],
	definition: "Odd names.",
	by: "ai",
	books: [{ id: "review", name: "This review" }],
};

afterEach(() => {
	document.getSelection()?.removeAllRanges();
	cleanup();
	document.body.innerHTML = "";
	vi.unstubAllGlobals();
});

function show(term = true) {
	vi.stubGlobal(
		"fetch",
		vi.fn(() => new Promise(() => {})),
	);
	const client = new QueryClient();
	client.setQueryData(overviewQuery.queryKey, { writes: "on" } as PrOverview);
	client.setQueryData<GlossaryAnswer>(GLOSSARY_KEY, {
		entries: [ODD],
		revision: "r1",
	});
	// The term outside React: a test may take it away as a re-render would.
	if (term) {
		const span = document.createElement("span");
		span.dataset.testid = "term";
		span.dataset.glossary = ODD.id;
		span.textContent = "odd";
		document.body.append(span);
	}
	return render(
		<QueryClientProvider client={client}>
			<GlossaryCardHost />
		</QueryClientProvider>,
	);
}

const card = () => screen.queryByTestId("glossary-card");

describe("GlossaryCardHost", () => {
	it("a click pins the card; its term and synonyms with markup are text", () => {
		show();
		fireEvent.click(screen.getByTestId("term"), { detail: 1 });
		expect(card()).not.toBeNull();
		expect(screen.getByTestId("glossary-card-term")).toHaveTextContent(
			"<img src=x onerror=alert(1)>",
		);
		expect(screen.getByTestId("glossary-card-synonyms")).toHaveTextContent(
			"also <T>, C++",
		);
		expect(document.querySelector("img")).toBeNull();
		expect(
			screen.getByRole("img", { name: "Written by your agent" }),
		).toBeInTheDocument();
	});

	it("a double click on a term (selecting the word) leaves no card", () => {
		show();
		const term = screen.getByTestId("term");
		fireEvent.click(term, { detail: 1 });
		expect(card()).not.toBeNull();
		// The double click selects the word.
		act(() => {
			const range = document.createRange();
			range.selectNodeContents(term);
			document.getSelection()?.addRange(range);
			document.dispatchEvent(new Event("selectionchange"));
		});
		expect(card()).toBeNull();
	});

	it("text selected inside the card (to copy a definition) keeps it open", () => {
		show();
		fireEvent.click(screen.getByTestId("term"), { detail: 1 });
		const definition = screen.getByTestId("glossary-card-definition");
		act(() => {
			const range = document.createRange();
			range.selectNodeContents(definition);
			document.getSelection()?.addRange(range);
			document.dispatchEvent(new Event("selectionchange"));
		});
		expect(document.getSelection()?.isCollapsed).toBe(false);
		expect(card()).not.toBeNull();
	});

	it("a click on a rendered image's placeholder between a term's words never pins a card", () => {
		show(false);
		// "Role", a remote image, "Map": RoleMap is a term, but an image
		// breaks the run, so no underline wraps the placeholder.
		const lines = ["Role![a](https://remote.example/y.png)Map"];
		const [block] = renderBlocks(lines, markdownBlocks(lines), {
			image: () => null,
		});
		const index = buildGlossaryIndex([
			{ ...ODD, term: "RoleMap", synonyms: [] },
		]);
		const doc = document.createElement("div");
		doc.innerHTML = glossHtml(block?.html ?? "", (t) => matchText(index, t));
		document.body.append(doc);
		const load = doc.querySelector("button.md-remote-image");
		expect(load).not.toBeNull();
		expect(doc.querySelector("[data-glossary]")).toBeNull();
		fireEvent.click(load as Element, { detail: 1 });
		expect(card()).toBeNull();
	});

	it("a click counted as a second one (a phone's tap) still opens the card", () => {
		show();
		fireEvent.click(screen.getByTestId("term"), { detail: 2 });
		expect(card()).not.toBeNull();
	});

	it("its term gone from the page, the card goes on the next placement", async () => {
		show();
		fireEvent.click(screen.getByTestId("term"), { detail: 1 });
		expect(card()).not.toBeNull();
		act(() => screen.getByTestId("term").remove());
		act(() => {
			window.dispatchEvent(new Event("resize"));
		});
		await waitFor(() => expect(card()).toBeNull());
	});
});
