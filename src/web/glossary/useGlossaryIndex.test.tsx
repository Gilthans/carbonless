// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GlossaryEntry } from "../../shared/glossary";
import type { PrOverview } from "../../shared/types";
import { overviewQuery } from "../api";
import { GLOSSARY_KEY, type GlossaryAnswer } from "./api";
import { GlossaryMatchProvider, useLineGlossary } from "./useGlossaryIndex";

const entry = (n: number, term: string): GlossaryEntry => ({
	id: `01jgl${String(n).padStart(21, "0")}`,
	books: [],
	term,
	synonyms: [],
	definition: "",
	by: "human",
});

const renders = new Map<string, number>();

/** A line, as CodeCell reads it: counts its renders. */
function Line(props: { text: string }) {
	const matches = useLineGlossary(props.text);
	renders.set(props.text, (renders.get(props.text) ?? 0) + 1);
	return (
		<p data-testid={props.text}>
			{matches.map((m) => props.text.slice(m.from, m.to)).join("|")}
		</p>
	);
}

const LINES = Array.from({ length: 50 }, (_, i) => `const value${i} = role;`);

afterEach(() => {
	cleanup();
	renders.clear();
	vi.unstubAllGlobals();
});

describe("useLineGlossary", () => {
	it("a glossary change re-renders only the lines whose matches changed", async () => {
		// Never asked: the answer is set in the cache.
		vi.stubGlobal(
			"fetch",
			vi.fn(() => new Promise(() => {})),
		);
		const client = new QueryClient();
		client.setQueryData(overviewQuery.queryKey, {
			writes: "on",
		} as PrOverview);
		client.setQueryData<GlossaryAnswer>(GLOSSARY_KEY, {
			entries: [entry(1, "Role")],
			revision: "r1",
		});
		render(
			<QueryClientProvider client={client}>
				<GlossaryMatchProvider>
					{LINES.map((t) => (
						<Line key={t} text={t} />
					))}
					<Line text="const shard = 1;" />
				</GlossaryMatchProvider>
			</QueryClientProvider>,
		);
		await waitFor(() =>
			expect(screen.getByTestId(LINES[0] as string)).toHaveTextContent("role"),
		);
		const before = new Map(renders);
		// A define that only the last line names.
		act(() => {
			client.setQueryData<GlossaryAnswer>(GLOSSARY_KEY, {
				entries: [entry(1, "Role"), entry(2, "Shard")],
				revision: "r2",
			});
		});
		await waitFor(() =>
			expect(screen.getByTestId("const shard = 1;")).toHaveTextContent("shard"),
		);
		expect(renders.get("const shard = 1;")).toBeGreaterThan(
			before.get("const shard = 1;") ?? 0,
		);
		// Every other line: not rendered again.
		for (const t of LINES) expect(renders.get(t), t).toBe(before.get(t));
	});
});
