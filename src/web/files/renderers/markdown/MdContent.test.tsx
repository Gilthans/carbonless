// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GlossaryEntry } from "../../../../shared/glossary";
import type { PrOverview } from "../../../../shared/types";
import { overviewQuery } from "../../../api";
import { GLOSSARY_KEY, type GlossaryAnswer } from "../../../glossary/api";
import { GlossaryMatchProvider } from "../../../glossary/useGlossaryIndex";
import { coalesced, MdContent } from "./MdContent";

const entry = (term: string): GlossaryEntry => ({
	id: `id-${term}`,
	books: [],
	term,
	synonyms: [],
	definition: "",
	by: "human",
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const PARAS = Array.from(
	{ length: 20 },
	(_, i) => `<p>Paragraph ${i} names a shard.</p>`,
);
const TABLE =
	'<div class="md-table"><table><tbody><tr><td>a shard</td></tr></tbody></table></div>';

/** The blocks under a glossary of `Role`; `define` adds `shard`, which every block names. */
function setup(blocks: string[]) {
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
	const realign = vi.fn();
	const onRedrawn = coalesced(realign);
	render(
		<QueryClientProvider client={client}>
			<GlossaryMatchProvider>
				{blocks.map((h, i) => (
					<div key={h} data-testid={`b${i}`}>
						<MdContent html={h} className="md-content" onRedrawn={onRedrawn} />
					</div>
				))}
			</GlossaryMatchProvider>
		</QueryClientProvider>,
	);
	const define = async () => {
		act(() => {
			client.setQueryData<GlossaryAnswer>(GLOSSARY_KEY, {
				entries: [entry("Role"), entry("shard")],
				revision: "r2",
			});
		});
		for (let i = 0; i < blocks.length; i++) {
			await waitFor(() =>
				expect(
					screen.getByTestId(`b${i}`).querySelector("[data-glossary]"),
				).not.toBeNull(),
			);
		}
		// The coalesced call runs on a microtask.
		await act(async () => {
			await Promise.resolve();
		});
	};
	return { realign, define };
}

describe("MdContent", () => {
	it("a glossary change redrawing many blocks aligns the tables once, for the one with a table", async () => {
		const { realign, define } = setup([...PARAS, TABLE]);
		expect(realign).not.toHaveBeenCalled();
		await define();
		expect(realign).toHaveBeenCalledTimes(1);
	});

	it("blocks with no table redrawn: no alignment pass", async () => {
		const { realign, define } = setup(PARAS);
		await define();
		expect(realign).not.toHaveBeenCalled();
	});
});
