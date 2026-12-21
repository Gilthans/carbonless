// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectLoadingThen, heldJson } from "../../../test/loading";
import type { GlossaryEntry } from "../../shared/glossary";
import type { PrOverview } from "../../shared/types";
import {
	closeReviewDrawer,
	isReviewDrawerOpen,
	openReviewDrawer,
} from "../agent/drawerStore";
import { overviewQuery } from "../api";
import { closeGlossary, isGlossaryOpen, openGlossary } from "./drawerStore";
import { GlossaryDrawer } from "./GlossaryDrawer";
import { exactEntry } from "./panes/Add";
import { entryMatches } from "./panes/List";
import { UNDO_MS } from "./UndoToast";

const ID = (n: number) => `01jgl${String(n).padStart(21, "0")}`;
const entry = (
	n: number,
	term: string,
	more: Partial<GlossaryEntry> = {},
): GlossaryEntry => ({
	id: ID(n),
	term,
	synonyms: [],
	definition: `${term} defined.`,
	by: "human",
	books: [{ id: "review", name: "This review" }],
	...more,
});

const ENTRIES: GlossaryEntry[] = [
	entry(1, "Backfill", { definition: "Replays an old Shard." }),
	entry(2, "EnrichmentWorker", {
		synonyms: ["enricher"],
		by: "ai",
		definition: "Pulls Entities off the queue.",
	}),
	entry(3, "Entity"),
	entry(4, "Shard"),
];

let read: () => Promise<Response>;
let writes: { method: string; path: string; body: unknown }[];
let answer: (method: string, path: string, body: unknown) => Response;

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status });

beforeEach(() => {
	writes = [];
	read = async () => json({ entries: ENTRIES, revision: "r1" });
	answer = () => json({}, 500);
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string, init?: RequestInit) => {
			const url = new URL(input, "http://crb");
			const method = init?.method ?? "GET";
			if (method === "GET" && url.pathname === "/api/glossary") return read();
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;
			writes.push({ method, path: url.pathname, body });
			return answer(method, url.pathname, body);
		}),
	);
});

afterEach(() => {
	cleanup();
	closeGlossary();
	closeReviewDrawer();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function show(writes: PrOverview["writes"] = "on") {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	client.setQueryData(overviewQuery.queryKey, {
		readId: "r1",
		writes,
		pendingReview: null,
	} as PrOverview);
	render(
		<QueryClientProvider client={client}>
			<GlossaryDrawer />
		</QueryClientProvider>,
	);
	return { client, user: userEvent.setup() };
}

const panel = () => screen.getByRole("complementary", { name: "Glossary" });

describe("the list", () => {
	it("shows skeleton rows while loading, then the entries; never the empty state before the answer", async () => {
		const held = heldJson();
		read = () => held.response;
		act(() => openGlossary({ kind: "list" }));
		show();
		await expectLoadingThen({
			loading: () => screen.queryByTestId("glossary-loading"),
			empty: [() => screen.queryByTestId("glossary-empty")],
			release: () => held.release({ entries: ENTRIES, revision: "r1" }),
			result: () => screen.queryByTestId("glossary-list"),
		});
	});

	it("says empty only once the answer is empty, and an error apart from both", async () => {
		const held = heldJson();
		read = () => held.response;
		act(() => openGlossary({ kind: "list" }));
		show();
		await expectLoadingThen({
			loading: () => screen.queryByTestId("glossary-loading"),
			release: () => held.release({ entries: [], revision: "" }),
			result: () => screen.queryByTestId("glossary-empty"),
		});
		cleanup();
		read = async () => json({ error: "boom" }, 500);
		act(() => openGlossary({ kind: "list" }));
		show();
		expect(await screen.findByTestId("glossary-failed")).toBeInTheDocument();
		expect(screen.queryByTestId("glossary-empty")).toBeNull();
		expect(screen.queryByTestId("glossary-loading")).toBeNull();
	});

	it("search filters by term and synonym, normalized as matching does", async () => {
		act(() => openGlossary({ kind: "list" }));
		const { user } = show();
		await screen.findByTestId("glossary-list");
		const rows = () =>
			screen.getAllByTestId("glossary-row").map((r) => r.dataset.entry);
		expect(rows()).toEqual(ENTRIES.map((e) => e.id));
		await user.type(screen.getByRole("searchbox"), "ENRICH");
		expect(rows()).toEqual([ID(2)]);
		await user.clear(screen.getByRole("searchbox"));
		await user.type(screen.getByRole("searchbox"), "enrichment_worker");
		expect(rows()).toEqual([ID(2)]);
		await user.clear(screen.getByRole("searchbox"));
		await user.type(screen.getByRole("searchbox"), "zzz");
		expect(screen.getByTestId("glossary-no-match")).toBeInTheDocument();
		expect(entryMatches(ENTRIES[1] as GlossaryEntry, "Enricher")).toBe(true);
		// The agent's entry carries ✨.
		await user.clear(screen.getByRole("searchbox"));
		const ai = screen
			.getAllByTestId("glossary-row")
			.find((r) => r.dataset.entry === ID(2));
		expect(
			within(ai as HTMLElement).getByRole("img", {
				name: "Written by your agent",
			}),
		).toBeInTheDocument();
	});
});

describe("Add new term", () => {
	it("is prefilled with the selection and lists up to 5 similar entries under the OR heading", async () => {
		act(() => openGlossary({ kind: "add", text: "backfiller" }));
		show();
		const add = await screen.findByTestId("glossary-add");
		expect(within(add).getByRole("textbox", { name: "Term" })).toHaveValue(
			"backfiller",
		);
		expect(
			screen.getByRole("heading", { name: "OR: add as a synonym of…" }),
		).toBeInTheDocument();
		const similar = within(screen.getByTestId("glossary-similar"))
			.getAllByRole("listitem")
			.map((li) => li.dataset.entry);
		expect(similar.length).toBeLessThanOrEqual(5);
		expect(similar[0]).toBe(ID(1));
	});

	it("has no similar list with an empty glossary", async () => {
		read = async () => json({ entries: [], revision: "" });
		act(() => openGlossary({ kind: "add", text: "backfiller" }));
		show();
		await screen.findByTestId("glossary-add");
		expect(screen.queryByTestId("glossary-similar")).toBeNull();
		expect(
			screen.queryByRole("heading", { name: "OR: add as a synonym of…" }),
		).toBeNull();
	});

	it("a selection that names an entry opens that entry, saying so", async () => {
		expect(exactEntry(ENTRIES, "enrichment_worker")?.id).toBe(ID(2));
		act(() => openGlossary({ kind: "add", text: "Enricher" }));
		show();
		expect(await screen.findByTestId("glossary-already")).toHaveTextContent(
			"Already defined",
		);
		expect(screen.getByTestId("glossary-entry")).toHaveAttribute(
			"data-entry",
			ID(2),
		);
	});

	it("adds the selection as a synonym of a similar entry, then shows it", async () => {
		answer = (_method, _path, body) =>
			json({
				...(ENTRIES[0] as GlossaryEntry),
				synonyms: [(body as { synonym: string }).synonym],
			});
		act(() => openGlossary({ kind: "add", text: "backfiller" }));
		const { user } = show();
		await user.click(
			await screen.findByRole("button", {
				name: "Add as a synonym of Backfill",
			}),
		);
		await waitFor(() =>
			expect(screen.getByTestId("glossary-entry")).toHaveAttribute(
				"data-entry",
				ID(1),
			),
		);
		expect(writes[0]).toMatchObject({
			method: "POST",
			path: `/api/glossary/${ID(1)}/synonyms`,
			body: { synonym: "backfiller" },
		});
		// The pane's own write moved it: not "Already defined".
		expect(screen.queryByTestId("glossary-already")).toBeNull();
	});

	it("Add shows the new entry, never as already defined", async () => {
		const made = entry(9, "backfiller", { definition: "Fills back." });
		answer = () => json(made);
		act(() => openGlossary({ kind: "add", text: "backfiller" }));
		const { user } = show();
		await user.type(
			await screen.findByRole("textbox", { name: "Definition" }),
			"Fills back.",
		);
		await user.click(screen.getByRole("button", { name: "Add" }));
		await waitFor(() =>
			expect(screen.getByTestId("glossary-entry")).toHaveAttribute(
				"data-entry",
				ID(9),
			),
		);
		expect(screen.queryByTestId("glossary-already")).toBeNull();
	});
});

describe("Edit", () => {
	it("counts the characters and disables Save over a limit and on another entry's name", async () => {
		act(() => openGlossary({ kind: "edit", id: ID(3) }));
		const { user } = show();
		const term = await screen.findByRole("textbox", { name: "Term" });
		const save = screen.getByRole("button", { name: "Save" });
		expect(save).toBeEnabled();
		await user.clear(term);
		await user.type(term, "enricher");
		expect(save).toBeDisabled();
		expect(screen.getByTestId("glossary-problem")).toHaveTextContent(
			"Taken by EnrichmentWorker",
		);
		await user.clear(term);
		await user.type(term, "Entity");
		const definition = screen.getByRole("textbox", { name: "Definition" });
		await user.click(definition);
		await user.paste("x".repeat(2001));
		expect(save).toBeDisabled();
		expect(screen.getByTestId("glossary-problem")).toHaveTextContent("2000");
		expect(
			screen.getAllByText(/^\d+\/2000$/).map((e) => e.textContent),
		).toEqual([`${"Entity defined.".length + 2001}/2000`]);
	});
});

describe("Edit: the chips' writes", () => {
	it("Save waits while a chip's write is out, so it never sends a stale synonym list", async () => {
		const held = heldJson();
		const worker = ENTRIES[1] as GlossaryEntry;
		answer = (method) =>
			method === "DELETE"
				? (held.response as unknown as Response)
				: json({ ...worker, definition: "New." });
		act(() => openGlossary({ kind: "edit", id: worker.id }));
		const { user } = show();
		const save = await screen.findByRole("button", { name: "Save" });
		expect(save).toBeEnabled();
		await user.click(screen.getByRole("button", { name: "Remove enricher" }));
		await waitFor(() => expect(save).toBeDisabled());
		await user.click(save);
		expect(writes.filter((w) => w.method === "POST")).toEqual([]);
		held.release({ ...worker, synonyms: [] });
		await waitFor(() => expect(save).toBeEnabled());
		await user.click(save);
		await waitFor(() =>
			expect(writes.at(-1)).toMatchObject({
				method: "POST",
				body: { id: worker.id, synonyms: [] },
			}),
		);
	});
});

describe("names with markup characters", () => {
	it("render as text everywhere: list, title, chips, toast", async () => {
		const odd = entry(7, "<img src=x onerror=alert(1)>", {
			synonyms: ["<T>", "C++"],
			definition: "Odd `<b>` names.",
		});
		read = async () => json({ entries: [odd], revision: "r1" });
		answer = (method) =>
			method === "DELETE" ? new Response(null, { status: 204 }) : json(odd);
		act(() => openGlossary({ kind: "list" }));
		const { user } = show();
		const row = await screen.findByTestId("glossary-row");
		expect(row).toHaveTextContent("<img src=x onerror=alert(1)>");
		expect(row).toHaveTextContent("<T>, C++");
		expect(document.querySelector("img")).toBeNull();
		await user.click(row);
		expect(screen.getByTestId("glossary-title")).toHaveTextContent(
			"<img src=x onerror=alert(1)>",
		);
		expect(screen.getByTestId("glossary-synonyms")).toHaveTextContent("<T>C++");
		await user.click(within(panel()).getByRole("button", { name: "Edit" }));
		expect(screen.getByRole("textbox", { name: "Term" })).toHaveValue(
			"<img src=x onerror=alert(1)>",
		);
		expect(
			screen.getByRole("button", { name: "Remove <T>" }),
		).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Cancel" }));
		await user.click(within(panel()).getByRole("button", { name: "Delete" }));
		expect(await screen.findByTestId("glossary-undo-toast")).toHaveTextContent(
			"Deleted <img src=x onerror=alert(1)>",
		);
		expect(document.querySelector("img")).toBeNull();
	});
});

describe("Retry", () => {
	it("a Retry after a failed read shows the loading state, never the error, until the answer", async () => {
		read = async () => json({ error: "boom" }, 500);
		act(() => openGlossary({ kind: "list" }));
		const { user } = show();
		const retry = within(
			await screen.findByTestId("glossary-failed"),
		).getByRole("button", { name: "Retry" });
		const held = heldJson();
		read = () => held.response;
		await user.click(retry);
		await expectLoadingThen({
			loading: () =>
				screen.queryByTestId("glossary-loading") ??
				screen.queryByRole("status", { name: "Reading the glossary" }),
			empty: [
				() => screen.queryByTestId("glossary-empty"),
				() => screen.queryByRole("button", { name: "Retry" }),
			],
			release: () => held.release({ entries: ENTRIES, revision: "r1" }),
			result: () => screen.queryByTestId("glossary-list"),
		});
	});
});

describe("Delete", () => {
	it("deletes with Undo in a toast; Undo defines the entry again with its id and content", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const shard = ENTRIES[3] as GlossaryEntry;
		answer = (method) =>
			method === "DELETE" ? new Response(null, { status: 204 }) : json(shard);
		act(() => openGlossary({ kind: "entry", id: shard.id }));
		const { user } = show();
		await screen.findByTestId("glossary-entry");
		await user.click(within(panel()).getByRole("button", { name: "Delete" }));
		const toast = await screen.findByTestId("glossary-undo-toast");
		expect(toast).toHaveTextContent("Deleted Shard");
		expect(writes[0]).toMatchObject({
			method: "DELETE",
			path: `/api/glossary/${shard.id}`,
		});
		await user.click(within(toast).getByRole("button", { name: "Undo" }));
		await waitFor(() =>
			expect(screen.queryByTestId("glossary-undo-toast")).toBeNull(),
		);
		expect(writes[1]).toMatchObject({
			method: "POST",
			path: "/api/glossary",
			body: {
				id: shard.id,
				term: shard.term,
				synonyms: shard.synonyms,
				definition: shard.definition,
				restore: true,
			},
		});
	});

	it("the toast goes by itself", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		answer = () => new Response(null, { status: 204 });
		act(() => openGlossary({ kind: "entry", id: ID(4) }));
		const { user } = show();
		await screen.findByTestId("glossary-entry");
		await user.click(within(panel()).getByRole("button", { name: "Delete" }));
		await screen.findByTestId("glossary-undo-toast");
		act(() => vi.advanceTimersByTime(UNDO_MS + 1));
		expect(screen.queryByTestId("glossary-undo-toast")).toBeNull();
	});
});

describe("one drawer at a time", () => {
	it("opening the glossary closes the review conversation's drawer, and the other way round", () => {
		act(() => openReviewDrawer());
		act(() => openGlossary({ kind: "list" }));
		expect(isReviewDrawerOpen()).toBe(false);
		expect(isGlossaryOpen()).toBe(true);
		act(() => openReviewDrawer());
		expect(isGlossaryOpen()).toBe(false);
	});

	it("there is no panel where the review has no glossary", () => {
		act(() => openGlossary({ kind: "list" }));
		show("as-of");
		expect(
			screen.queryByRole("complementary", { name: "Glossary" }),
		).toBeNull();
	});
});
