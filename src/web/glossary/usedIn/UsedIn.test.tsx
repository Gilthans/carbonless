// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GlossaryEntry } from "../../../shared/glossary";
import type {
	FileHunks,
	FileView,
	PrOverview,
	ReviewView,
} from "../../../shared/types";
import { overviewQuery, reviewQuery } from "../../api";
import { GLOSSARY_KEY, type GlossaryAnswer } from "../api";
import { UsedInCount, UsedInSection } from "./UsedIn";

const ENTITY: GlossaryEntry = {
	id: "01jgl000000000000000000001",
	term: "Entity",
	synonyms: [],
	definition: "One record.",
	by: "human",
};

const file = (index: number, path: string): FileView => ({
	index,
	path,
	status: "modified",
	binary: false,
	submodule: false,
	additions: 1,
	deletions: 0,
	done: false,
	reviewed: false,
	crossedOff: false,
	clusters: [],
});

const hunks = (text: string): FileHunks => ({
	newLineCount: 3,
	hunks: [
		{
			oldStart: 1,
			oldCount: 0,
			newStart: 1,
			newCount: 1,
			lines: [{ kind: "add", newNo: 1, text }],
		},
	],
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

/** The section over a review of `files`, the hunks batch held until `release`. */
function show(files: FileView[], answer: Record<number, string>, card = false) {
	let release = () => {};
	const fetch = vi.fn(
		(url: string) =>
			new Promise<Response>((resolve) => {
				if (!url.includes("/files/hunks")) return;
				const indexes = new URL(url, "http://x").searchParams
					.get("indexes")
					?.split(",")
					.map(Number);
				release = () =>
					resolve(
						new Response(
							JSON.stringify({
								files: (indexes ?? files.map((f) => f.index)).map((index) => ({
									index,
									hunks: hunks(answer[index] ?? ""),
								})),
							}),
						),
					);
			}),
	);
	vi.stubGlobal("fetch", fetch);
	const client = new QueryClient();
	client.setQueryData(overviewQuery.queryKey, { writes: "on" } as PrOverview);
	client.setQueryData<GlossaryAnswer>(GLOSSARY_KEY, {
		entries: [ENTITY],
		revision: "g1",
	});
	client.setQueryData(reviewQuery().queryKey, {
		revision: "r1",
		files,
	} as unknown as ReviewView);
	render(
		<QueryClientProvider client={client}>
			{card ? (
				<UsedInCount id={ENTITY.id} onOpen={() => {}} />
			) : (
				<UsedInSection id={ENTITY.id} />
			)}
		</QueryClientProvider>,
	);
	return {
		fetch,
		release: async () => {
			await act(async () => {
				release();
			});
		},
	};
}

describe("UsedInSection", () => {
	it("while the hunks load: Searching…, busy, never a count or 'Not in this diff'; then the places", async () => {
		const held = show([file(0, "a.ts")], { 0: "const e = new Entity()" });
		const section = screen.getByTestId("glossary-used-in");
		expect(section).toHaveAttribute("aria-busy", "true");
		expect(screen.getByTestId("used-in-searching")).toHaveTextContent(
			"Searching…",
		);
		expect(screen.queryByTestId("used-in-none")).toBeNull();
		expect(screen.queryByTestId("used-in-summary")).toBeNull();
		await vi.waitFor(() => expect(held.fetch).toHaveBeenCalled());
		await held.release();
		await vi.waitFor(() =>
			expect(screen.getByTestId("used-in-summary")).toHaveTextContent(
				"1 place · 1 file",
			),
		);
		expect(section).not.toHaveAttribute("aria-busy");
		expect(screen.queryByTestId("used-in-searching")).toBeNull();
		expect(screen.getByTestId("used-in-row")).toHaveTextContent(
			"1const e = new Entity()",
		);
	});

	it("once every file is searched with none: Not in this diff", async () => {
		const held = show([file(0, "a.ts")], { 0: "nothing here" });
		expect(screen.queryByTestId("used-in-none")).toBeNull();
		await vi.waitFor(() => expect(held.fetch).toHaveBeenCalled());
		await held.release();
		await vi.waitFor(() =>
			expect(screen.getByTestId("used-in-none")).toHaveTextContent(
				"Not in this diff",
			),
		);
	});

	it("a line or path with markup is text, never HTML", async () => {
		const held = show([file(0, '<img src=x onerror="alert(1)">.ts')], {
			0: '<b onclick="x">Entity</b>',
		});
		await vi.waitFor(() => expect(held.fetch).toHaveBeenCalled());
		await held.release();
		await vi.waitFor(() => screen.getByTestId("used-in-row"));
		expect(document.querySelector("img")).toBeNull();
		expect(document.querySelector("b")).toBeNull();
		expect(screen.getByTestId("used-in-row")).toHaveTextContent(
			'<b onclick="x">Entity</b>',
		);
		expect(screen.getByTestId("used-in-file")).toHaveAttribute(
			"data-path",
			'<img src=x onerror="alert(1)">.ts',
		);
	});
});

describe("UsedInCount", () => {
	it("is hidden until the count is known, then says it", async () => {
		const held = show(
			[file(0, "a.ts"), file(1, "b.ts")],
			{ 0: "Entity", 1: "an Entity and Entity" },
			true,
		);
		expect(screen.queryByTestId("glossary-card-uses")).toBeNull();
		await vi.waitFor(() => expect(held.fetch).toHaveBeenCalled());
		await held.release();
		await vi.waitFor(() =>
			expect(screen.getByTestId("glossary-card-uses")).toHaveTextContent(
				"2 uses",
			),
		);
	});
});
