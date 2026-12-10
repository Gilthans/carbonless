// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildGlossaryIndex,
	type GlossaryEntry,
	matchText,
} from "../../../../shared/glossary";
import { markdownBlocks } from "../../../../shared/markdownBlocks";
import type { PrOverview } from "../../../../shared/types";
import { overviewQuery } from "../../../api";
import { GLOSSARY_KEY, type GlossaryAnswer } from "../../../glossary/api";
import { GlossaryMatchProvider } from "../../../glossary/useGlossaryIndex";
import { glossaryTexts, glossHtml, useGlossedHtml } from "./glossaryMarks";
import { renderBlocks, renderPair, sideBlocks } from "./renderBlocks";

const entry = (term: string, synonyms: string[] = []): GlossaryEntry => ({
	id: `id-${term}`,
	books: [],
	term,
	synonyms,
	definition: `What ${term} means`,
	by: "human",
});

const ENTRIES = [
	entry("EnrichmentWorker"),
	entry("EnrichmentJob"),
	entry("Role"),
	entry("RoleMap"),
];
const index = buildGlossaryIndex(ENTRIES);
const match = (text: string) => matchText(index, text);

const opts = { image: (src: string) => `/blob?path=${src}` };

/** Each block of `text`, rendered and glossed, as one parsed element. */
function glossed(text: string): HTMLElement {
	const lines = text.split("\n");
	const html = renderBlocks(lines, markdownBlocks(lines), opts)
		.map((b) => glossHtml(b.html, match))
		.join("");
	const div = document.createElement("div");
	div.innerHTML = html;
	return div;
}

/** The underlined runs: [entry id, text]. */
const runs = (el: Element) =>
	[...el.querySelectorAll<HTMLElement>("[data-glossary]")].map((g) => [
		g.dataset.glossary,
		g.textContent,
	]);

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("glossHtml", () => {
	it("underlines a paragraph's terms with their entry's id, the text unchanged", () => {
		const el = glossed("The EnrichmentWorker reads each Role, and the roles.");
		expect(runs(el)).toEqual([
			["id-EnrichmentWorker", "EnrichmentWorker"],
			["id-Role", "Role"],
			["id-Role", "roles"],
		]);
		for (const g of el.querySelectorAll("[data-glossary]")) {
			expect(g.className).toBe("glossary-term");
			expect(g.tagName).toBe("SPAN");
		}
		expect(el.textContent?.trim()).toBe(
			"The EnrichmentWorker reads each Role, and the roles.",
		);
		// The definition never enters the HTML.
		expect(el.innerHTML).not.toContain("means");
	});

	it("underlines inside a link's text and a code span; the link keeps its href", () => {
		const el = glossed(
			"See [the RoleMap](https://example.com/RoleMap) and `EnrichmentWorker.run()`.",
		);
		const a = el.querySelector("a");
		expect(a?.getAttribute("href")).toBe("https://example.com/RoleMap");
		expect(a?.getAttribute("target")).toBe("_blank");
		expect(a?.textContent).toBe("the RoleMap");
		expect(a?.querySelector("[data-glossary]")?.textContent).toBe("RoleMap");
		const code = el.querySelector("code");
		expect(code?.textContent).toBe("EnrichmentWorker.run()");
		expect(code?.querySelector("[data-glossary]")?.textContent).toBe(
			"EnrichmentWorker",
		);
	});

	it("a term split by emphasis still matches, cut into a run per element", () => {
		const el = glossed("An Enrichment**Worker** here.");
		expect(runs(el)).toEqual([
			["id-EnrichmentWorker", "Enrichment"],
			["id-EnrichmentWorker", "Worker"],
		]);
		expect(el.querySelector("strong")?.textContent).toBe("Worker");
	});

	it("never matches across blocks or a hard line break", () => {
		// "role map" is RoleMap: across two items, or a <br>, it isn't.
		expect(runs(glossed("- the role\n- map it"))).toEqual([
			["id-Role", "role"],
		]);
		expect(runs(glossed("the role\\\nmap it"))).toEqual([["id-Role", "role"]]);
		expect(runs(glossed("the role map"))).toEqual([["id-RoleMap", "role map"]]);
	});

	it("never underlines an image placeholder's own words", () => {
		const el = glossed("![Role](https://remote.example/Role.png) Role");
		expect(el.querySelector("button.md-remote-image")).not.toBeNull();
		expect(
			el.querySelector("button.md-remote-image [data-glossary]"),
		).toBeNull();
		expect(runs(el)).toEqual([["id-Role", "Role"]]);
	});

	it("a document's own private-use code points and data-glossary markup forge nothing", () => {
		// The word marks' sentinels (U+E000–E003) and the next ones up, and
		// an attempt at the underline's markup: text (or dropped), never an
		// underline.
		const pua = (n: number) => String.fromCharCode(0xe000 + n);
		const own = `${pua(0)}x${pua(1)} ${pua(2)}y${pua(3)} ${pua(4)}z${pua(5)}`;
		const text = `Sentinels ${own} <span class="glossary-term" data-glossary="id-Role">fake</span> Role`;
		const lines = text.split("\n");
		const [block] = renderBlocks(lines, markdownBlocks(lines), opts);
		const html = block?.html ?? "";
		expect(html).not.toContain("data-glossary");
		const el = document.createElement("div");
		el.innerHTML = glossHtml(html, match);
		expect(runs(el)).toEqual([["id-Role", "Role"]]);
		expect(el.textContent).toContain(own);
		// No match: the HTML exactly as it was.
		expect(glossHtml(html, () => [])).toBe(html);
		// In a changed block's merge, the word marks' sentinels read as
		// U+FFFD (scrub); others stay themselves, never a mark.
		const mixed = `${pua(0)}x${pua(1)} ${pua(4)}z${pua(5)}`;
		const oldL = [`Sentinels ${mixed} the Role`];
		const newL = [`Sentinels ${mixed} the RoleMap`];
		const pair = renderPair(
			sideBlocks(oldL, markdownBlocks(oldL)),
			0,
			sideBlocks(newL, markdownBlocks(newL)),
			0,
			opts,
		);
		const merged = document.createElement("div");
		merged.innerHTML = glossHtml(pair?.merged ?? "", match);
		expect(merged.textContent).toContain(`\uFFFDx\uFFFD ${pua(4)}z${pua(5)}`);
		expect(merged.textContent).not.toMatch(/[\uE000-\uE003]/);
		expect(runs(merged)).toEqual([
			["id-Role", "Role"],
			["id-RoleMap", "RoleMap"],
		]);
	});

	it("composes with the word marks: removed words as the old side reads, added and shared as the new", () => {
		const oldL = ["The Role starts the EnrichmentJob now."];
		const newL = ["The Role starts the EnrichmentWorker today."];
		const pair = renderPair(
			sideBlocks(oldL, markdownBlocks(oldL)),
			0,
			sideBlocks(newL, markdownBlocks(newL)),
			0,
			opts,
		);
		expect(pair).not.toBeNull();
		const el = document.createElement("div");
		el.innerHTML = glossHtml(pair?.merged ?? "", match);
		expect(el.querySelector("del.md-del [data-glossary]")?.textContent).toBe(
			"EnrichmentJob",
		);
		expect(el.querySelector("ins.md-ins [data-glossary]")?.textContent).toBe(
			"EnrichmentWorker",
		);
		expect(runs(el)).toEqual([
			["id-Role", "Role"],
			["id-EnrichmentJob", "EnrichmentJob"],
			["id-EnrichmentWorker", "EnrichmentWorker"],
		]);
		// The marks themselves untouched: the same words struck and added.
		expect(el.querySelector("del.md-del")?.textContent).toBe(
			"EnrichmentJob now",
		);
		expect(el.querySelector("ins.md-ins")?.textContent).toBe(
			"EnrichmentWorker today",
		);
	});

	it("a term half in a mark: the new side's word, cut at the mark's edge", () => {
		// A table cell: the cell's words diff one by one; the term spans
		// shared text and an added word.
		const oldL = ["the role is set"];
		const newL = ["the role map is set"];
		const pair = renderPair(
			sideBlocks(oldL, markdownBlocks(oldL)),
			0,
			sideBlocks(newL, markdownBlocks(newL)),
			0,
			opts,
		);
		const el = document.createElement("div");
		el.innerHTML = glossHtml(pair?.merged ?? "", match);
		// One slice per text node, the space between them not underlined.
		expect(runs(el)).toEqual([
			["id-RoleMap", "role"],
			["id-RoleMap", "map"],
		]);
		expect(el.querySelector("ins.md-ins [data-glossary]")?.textContent).toBe(
			"map",
		);
	});

	const pairOf = (oldText: string, newText: string, m = match) => {
		const oldL = [oldText];
		const newL = [newText];
		const pair = renderPair(
			sideBlocks(oldL, markdownBlocks(oldL)),
			0,
			sideBlocks(newL, markdownBlocks(newL)),
			0,
			opts,
		);
		expect(pair).not.toBeNull();
		const el = document.createElement("div");
		el.innerHTML = glossHtml(pair?.merged ?? "", m);
		return el;
	};

	it("a renamed second word: the shared word keeps the new side's entry, never nested in the old side's", () => {
		const idx = buildGlossaryIndex([
			entry("Enrichment"),
			entry("Enrichment Worker"),
			entry("Pipeline"),
		]);
		const el = pairOf(
			"Enrichment Worker runs",
			"Enrichment Pipeline runs",
			(t) => matchText(idx, t),
		);
		expect(runs(el)).toEqual([
			["id-Enrichment", "Enrichment"],
			["id-Enrichment Worker", "Worker"],
			["id-Pipeline", "Pipeline"],
		]);
		expect(el.querySelector("[data-glossary] [data-glossary]")).toBeNull();
		// The old side's underline only in the removed word.
		expect(
			el
				.querySelector('[data-glossary="id-Enrichment Worker"]')
				?.closest("del.md-del"),
		).not.toBeNull();
	});

	it("a new-side term across a removed word never underlines the struck word", () => {
		const el = pairOf("Enrichment old Worker", "Enrichment Worker");
		expect(runs(el)).toEqual([
			["id-EnrichmentWorker", "Enrichment"],
			["id-EnrichmentWorker", "Worker"],
		]);
		expect(el.querySelector("del.md-del [data-glossary]")).toBeNull();
		expect(
			el.querySelector("del.md-del")?.closest("[data-glossary]"),
		).toBeNull();
	});

	it("a term split at a link's edge doesn't underline the space after the link", () => {
		const el = glossed("[Enrichment](https://example.com/e) Worker here");
		expect(runs(el)).toEqual([
			["id-EnrichmentWorker", "Enrichment"],
			["id-EnrichmentWorker", "Worker"],
		]);
		expect(el.querySelector("a [data-glossary]")?.textContent).toBe(
			"Enrichment",
		);
	});

	it("an image or its placeholder breaks a run: no underline wraps it", () => {
		for (const text of [
			"Role![a](https://remote.example/y.png)Map",
			"Role![a](pic.png)Map",
		]) {
			const el = glossed(text);
			expect(el.querySelector("img, button.md-remote-image")).not.toBeNull();
			expect(runs(el), text).toEqual([["id-Role", "Role"]]);
			expect(
				el
					.querySelector("img, button.md-remote-image")
					?.closest("[data-glossary]"),
			).toBeNull();
		}
	});

	it("an entry's id with quotes and angle brackets lands only as an attribute's value", () => {
		const hostile = '"><img src=x onerror=alert(1)><span data-glossary="x';
		const out = glossHtml("<p>A Role here.</p>", (t) =>
			t.includes("Role")
				? [
						{
							from: t.indexOf("Role"),
							to: t.indexOf("Role") + 4,
							entry: hostile,
						},
					]
				: [],
		);
		const el = document.createElement("div");
		el.innerHTML = out;
		expect(el.querySelector("img")).toBeNull();
		expect(el.querySelectorAll("[data-glossary]")).toHaveLength(1);
		expect(
			el.querySelector<HTMLElement>("[data-glossary]")?.dataset.glossary,
		).toBe(hostile);
		expect(el.textContent).toBe("A Role here.");
	});

	it("glossaryTexts reads one text per block element, and the old side only where words were removed", () => {
		expect(
			glossaryTexts("<p>a <em>b</em> c</p><ul><li>d</li><li>e</li></ul>"),
		).toEqual(["a b c", "d", "e"]);
		expect(
			glossaryTexts(
				'<p>x <del class="md-del">old</del><ins class="md-ins">new</ins> y</p>',
			),
		).toEqual(["x new y", "x old y"]);
	});
});

const Block = (props: { html: string; onRender: (html: string) => void }) => {
	const html = useGlossedHtml(props.html);
	props.onRender(props.html);
	return (
		<div
			data-testid={props.html}
			// biome-ignore lint/security/noDangerouslySetInnerHtml: test HTML.
			dangerouslySetInnerHTML={{ __html: html }}
		/>
	);
};

describe("useGlossedHtml", () => {
	it("a glossary change redraws only the blocks whose matches changed", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(() => new Promise(() => {})),
		);
		const client = new QueryClient();
		client.setQueryData(overviewQuery.queryKey, { writes: "on" } as PrOverview);
		client.setQueryData<GlossaryAnswer>(GLOSSARY_KEY, {
			entries: [entry("Role")],
			revision: "r1",
		});
		const blocks = Array.from(
			{ length: 30 },
			(_, i) => `<p>Block ${i} names a Role.</p>`,
		);
		const shard = "<p>Every shard counts.</p>";
		const renders = new Map<string, number>();
		const onRender = (h: string) => renders.set(h, (renders.get(h) ?? 0) + 1);
		render(
			<QueryClientProvider client={client}>
				<GlossaryMatchProvider>
					{[...blocks, shard].map((h) => (
						<Block key={h} html={h} onRender={onRender} />
					))}
				</GlossaryMatchProvider>
			</QueryClientProvider>,
		);
		await waitFor(() =>
			expect(
				screen
					.getByTestId(blocks[0] as string)
					.querySelector("[data-glossary]"),
			).toHaveTextContent("Role"),
		);
		const before = new Map(renders);
		// Each read of a block's HTML (its texts, or glossing it) parses it
		// in a template: count them across the change.
		const create = document.createElement.bind(document);
		let parses = 0;
		vi.spyOn(document, "createElement").mockImplementation(
			(tag: string, o?: ElementCreationOptions) => {
				if (tag === "template") parses++;
				return create(tag, o);
			},
		);
		act(() => {
			client.setQueryData<GlossaryAnswer>(GLOSSARY_KEY, {
				entries: [entry("Role"), entry("shard")],
				revision: "r2",
			});
		});
		await waitFor(() =>
			expect(
				screen.getByTestId(shard).querySelector("[data-glossary]"),
			).toHaveTextContent("shard"),
		);
		expect(renders.get(shard)).toBeGreaterThan(before.get(shard) ?? 0);
		for (const h of blocks) expect(renders.get(h), h).toBe(before.get(h));
		// Only the changed block was glossed again: its texts were read once
		// already, and the 30 others kept their output without a parse.
		expect(parses).toBe(1);
	});
});
