// @vitest-environment jsdom
/** Glossary books in the panel and the card (CAR-377), against mocked answers. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectLoadingThen, heldJson } from "../../../test/loading";
import type {
	BookRef,
	GlossaryEntry,
	HiddenEntry,
	MyBook,
	UsedBook,
} from "../../shared/glossary";
import type {
	HomeRow,
	HomeView,
	RepoHome,
	SearchResult,
} from "../../shared/home";
import type { PrOverview, SessionInfo } from "../../shared/types";
import { overviewQuery, sessionQuery } from "../api";
import { CONFIRM_MS, UNDO_ARM_MS } from "../confirmArm";
import {
	closeGlossary,
	openGlossary,
	setBookFilter,
	shownGlossaryPane,
	useBookFilter,
} from "./drawerStore";
import { GlossaryCardHost } from "./GlossaryCard";
import { GlossaryDrawer } from "./GlossaryDrawer";
import { reviewChoices } from "./ReviewPicker";

const ID = (n: number) => `01jgl${String(n).padStart(21, "0")}`;
const REVIEW: BookRef = { id: "review", name: "This review" };
const KAFKA: BookRef = { id: "01jbk000000000000000000001", name: "Kafka" };
const BILLING: BookRef = { id: "01jbk000000000000000000002", name: "Billing" };

const entry = (
	n: number,
	term: string,
	books: BookRef[],
	more: Partial<GlossaryEntry> = {},
): GlossaryEntry => ({
	id: ID(n),
	term,
	synonyms: [],
	definition: `${term} defined.`,
	by: "human",
	books,
	...more,
});

const used = (b: BookRef, more: Partial<UsedBook> = {}): UsedBook => ({
	...b,
	count: 1,
	state: "ok",
	...more,
});

const ENTRIES: GlossaryEntry[] = [
	entry(1, "ConsumerGroup", [KAFKA]),
	entry(2, "EnrichmentWorker", [REVIEW]),
	entry(3, "RoleMap", [BILLING, KAFKA]),
	entry(4, "Worker", [REVIEW], {
		definition: "In this PR: the enrichment process.",
	}),
];
const HIDDEN: HiddenEntry[] = [
	{
		...entry(5, "Worker", [KAFKA], {
			definition: "A Kafka consumer process.",
		}),
		behind: ID(4),
	},
];
const PG: BookRef = { id: "01jbk000000000000000000004", name: "Postgres" };
const BOOKS: UsedBook[] = [used(KAFKA, { count: 3 }), used(BILLING)];

const mine = (b: BookRef, more: Partial<MyBook> = {}): MyBook => ({
	...b,
	count: 2,
	lastUsed: Date.now() - 3 * 86_400_000,
	used: false,
	...more,
});

const json = (body: unknown, status = 200) =>
	new Response(status === 204 ? null : JSON.stringify(body), { status });

let routes: Record<string, () => Promise<Response> | Response>;
let writes: { method: string; path: string; body: unknown }[];
let answer: (method: string, path: string, body: unknown) => Response;

beforeEach(() => {
	writes = [];
	routes = {
		"GET /api/glossary": () =>
			json({
				entries: ENTRIES,
				books: BOOKS,
				hidden: HIDDEN,
				revision: "r1",
			}),
		"GET /api/books": () =>
			json({
				books: [mine({ id: "01jbk000000000000000000003", name: "Postgres" })],
			}),
	};
	answer = () => json({}, 500);
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string, init?: RequestInit) => {
			const url = new URL(input, "http://crb");
			const method = init?.method ?? "GET";
			const route = routes[`${method} ${url.pathname}`];
			if (method === "GET" && route) return route();
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;
			writes.push({ method, path: url.pathname, body });
			return answer(method, url.pathname, body);
		}),
	);
});

afterEach(() => {
	cleanup();
	closeGlossary();
	setBookFilter(null);
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function show() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	client.setQueryData(overviewQuery.queryKey, {
		readId: "r1",
		writes: "on",
		pendingReview: null,
	} as PrOverview);
	render(
		<QueryClientProvider client={client}>
			<GlossaryDrawer />
		</QueryClientProvider>,
	);
	return { client, user: userEvent.setup() };
}

const strip = () => screen.getByTestId("glossary-strip");
const stripBooks = () =>
	within(strip())
		.getAllByTestId("glossary-strip-book")
		.map((b) => b.textContent);
const rows = () =>
	screen.getAllByTestId("glossary-row").map((r) => r.dataset.entry);
/**
 * Clicks a book menu item that asks first, then (once it takes its second
 * click: UNDO_ARM_MS after arming) the armed item.
 */
async function confirmItem(
	user: ReturnType<typeof userEvent.setup>,
	name: string,
	question: string,
) {
	await user.click(screen.getByRole("button", { name }));
	const armed = screen.getByRole("button", { name: question });
	const now = vi
		.spyOn(performance, "now")
		.mockReturnValue(Number(armed.dataset.clicksFrom) + 1);
	try {
		await user.click(armed);
	} finally {
		now.mockRestore();
	}
}

const chips = () =>
	screen.getAllByTestId("glossary-book-chip").map((c) => c.dataset.book);

describe("the books strip", () => {
	it("strip lists This review then used books, + Add book", async () => {
		act(() => openGlossary({ kind: "list" }));
		show();
		await screen.findByTestId("glossary-list");
		expect(stripBooks()).toEqual(["All", "This review", "Kafka", "Billing"]);
		expect(
			within(strip()).getByRole("button", { name: "Add book" }),
		).toBeInTheDocument();
		// All: book rows show their books; This review's carry none.
		const roleMap = screen
			.getAllByTestId("glossary-row")
			.find((r) => r.dataset.entry === ID(3)) as HTMLElement;
		expect(
			within(roleMap)
				.getAllByTestId("glossary-row-book")
				.map((c) => c.textContent),
		).toEqual(["Billing", "Kafka"]);
		const worker = screen
			.getAllByTestId("glossary-row")
			.find((r) => r.dataset.entry === ID(4)) as HTMLElement;
		expect(within(worker).queryByTestId("glossary-row-book")).toBeNull();
		// A clash: two definitions of Worker.
		expect(within(worker).getByTestId("glossary-clash")).toHaveTextContent("2");
		expect(
			within(worker).getByRole("img", { name: "Also in Kafka" }),
		).toBeInTheDocument();
	});

	it("tapping a book filters the list and shows its header and count", async () => {
		act(() => openGlossary({ kind: "list" }));
		const { user } = show();
		await screen.findByTestId("glossary-list");
		await user.click(within(strip()).getByRole("button", { name: "Kafka" }));
		expect(
			within(strip()).getByRole("button", { name: "Kafka" }),
		).toHaveAttribute("aria-pressed", "true");
		// All its terms, the one a clash hides too.
		expect(rows()).toEqual([ID(1), ID(3), ID(5)]);
		expect(screen.getByTestId("glossary-book-name")).toHaveTextContent("Kafka");
		expect(screen.getByTestId("glossary-book-count")).toHaveTextContent(
			"3 terms",
		);
		// Other books an entry is in stay as chips; the filtered one doesn't.
		const roleMap = screen
			.getAllByTestId("glossary-row")
			.find((r) => r.dataset.entry === ID(3)) as HTMLElement;
		expect(
			within(roleMap)
				.getAllByTestId("glossary-row-book")
				.map((c) => c.textContent),
		).toEqual(["Billing"]);
		// This review: its own terms, and no menu (it can't be renamed or used elsewhere).
		await user.click(
			within(strip()).getByRole("button", { name: "This review" }),
		);
		expect(rows()).toEqual([ID(2), ID(4)]);
		expect(screen.queryByRole("button", { name: "Book actions" })).toBeNull();
		await user.click(within(strip()).getByRole("button", { name: "All" }));
		expect(rows()).toEqual([ID(1), ID(2), ID(3), ID(4)]);
	});

	it("errored book chip shows Retry", async () => {
		let reads = 0;
		routes["GET /api/glossary"] = () => {
			reads++;
			return json({
				entries: ENTRIES.filter(
					(e) => !e.books.some((b) => b.id === BILLING.id),
				),
				books: [used(KAFKA), used(BILLING, { state: "error", count: 0 })],
				hidden: [],
				revision: "r1",
			});
		};
		act(() => openGlossary({ kind: "list" }));
		const { user } = show();
		await screen.findByTestId("glossary-list");
		const billing = within(strip())
			.getAllByTestId("glossary-strip-book")
			.find((b) => b.dataset.book === BILLING.id) as HTMLElement;
		expect(billing.dataset.state).toBe("error");
		// The rest works.
		expect(rows()).toContain(ID(2));
		await user.click(
			within(billing).getByRole("button", { name: "Retry Billing" }),
		);
		await waitFor(() => expect(reads).toBe(2));
	});

	it("shows a skeleton in the strip while the glossary loads, never only This review", async () => {
		const held = heldJson();
		routes["GET /api/glossary"] = () => held.response;
		act(() => openGlossary({ kind: "list" }));
		show();
		await expectLoadingThen({
			loading: () =>
				screen.queryByRole("status", { name: "Loading the books" }),
			release: () =>
				held.release({
					entries: ENTRIES,
					books: BOOKS,
					hidden: HIDDEN,
					revision: "r1",
				}),
			result: () =>
				screen
					.queryAllByTestId("glossary-strip-book")
					.find((b) => b.dataset.book === KAFKA.id) ?? null,
		});
		expect(strip()).not.toHaveAttribute("aria-busy");
	});

	it("+ Add book adds a book from the picker; New book… creates one for this review", async () => {
		act(() => openGlossary({ kind: "list" }));
		const { user } = show();
		await screen.findByTestId("glossary-list");
		answer = (method, path) =>
			method === "POST" && path === "/api/books"
				? json(mine({ id: "01jbk000000000000000000009", name: "Billing v2" }))
				: json(null, 204);
		await user.click(within(strip()).getByRole("button", { name: "Add book" }));
		const picker = await screen.findByTestId("book-picker");
		await user.click(await within(picker).findByText("Postgres"));
		await waitFor(() =>
			expect(writes).toContainEqual({
				method: "POST",
				path: "/api/glossary/books",
				body: { book: "01jbk000000000000000000003" },
			}),
		);
		await waitFor(() => expect(screen.queryByTestId("book-picker")).toBeNull());
		writes = [];
		await user.click(within(strip()).getByRole("button", { name: "Add book" }));
		await user.click(await screen.findByTestId("book-new"));
		const name = screen.getByRole("textbox", { name: "Book name" });
		// Names are unique among your books.
		await user.type(name, "postgres");
		expect(screen.getByTestId("book-name-problem")).toHaveTextContent(
			"Taken by Postgres",
		);
		await user.clear(name);
		await user.type(name, "this review");
		expect(screen.getByTestId("book-name-problem")).toHaveTextContent(
			"This review's name",
		);
		await user.clear(name);
		await user.type(name, "Billing v2{Enter}");
		await waitFor(() =>
			expect(writes.map((w) => `${w.method} ${w.path}`)).toEqual([
				"POST /api/books",
				"POST /api/glossary/books",
			]),
		);
		expect(writes[0]?.body).toEqual({ name: "Billing v2" });
	});

	it("the book menu renames, removes from this review, and deletes with Undo", async () => {
		act(() => openGlossary({ kind: "list" }));
		const { user } = show();
		await screen.findByTestId("glossary-list");
		answer = (method, path) =>
			method === "PATCH"
				? json(mine(KAFKA, { name: "Kafka streams" }))
				: path.endsWith("/restore") || method === "DELETE"
					? json(null, 204)
					: json({}, 500);
		await user.click(within(strip()).getByRole("button", { name: "Kafka" }));
		await user.click(screen.getByRole("button", { name: "Book actions" }));
		await user.click(screen.getByRole("button", { name: "Rename" }));
		const name = screen.getByRole("textbox", { name: "Book name" });
		await user.clear(name);
		await user.type(name, "Kafka streams{Enter}");
		await waitFor(() =>
			expect(writes).toContainEqual({
				method: "PATCH",
				path: `/api/books/${KAFKA.id}`,
				body: { name: "Kafka streams" },
			}),
		);
		await waitFor(() =>
			expect(screen.queryByTestId("glossary-book-rename")).toBeNull(),
		);
		await user.click(screen.getByRole("button", { name: "Book actions" }));
		await confirmItem(user, "Remove from this review", "Remove? Click again");
		await waitFor(() =>
			expect(writes).toContainEqual({
				method: "DELETE",
				path: `/api/glossary/books/${KAFKA.id}`,
				body: undefined,
			}),
		);
		// Back to All.
		await waitFor(() =>
			expect(screen.queryByTestId("glossary-book-header")).toBeNull(),
		);
		await user.click(within(strip()).getByRole("button", { name: "Kafka" }));
		await user.click(screen.getByRole("button", { name: "Book actions" }));
		await confirmItem(user, "Delete book", "Delete? Click again");
		const toast = await screen.findByTestId("glossary-undo-toast");
		expect(toast).toHaveTextContent("Deleted Kafka");
		await user.click(within(toast).getByRole("button", { name: "Undo" }));
		await waitFor(() =>
			expect(writes).toContainEqual({
				method: "POST",
				path: `/api/books/${KAFKA.id}/restore`,
				body: undefined,
			}),
		);
	});
});

describe("an entry's books", () => {
	it("book chip × on last book shows This review chip after", async () => {
		const moved = entry(1, "ConsumerGroup", [REVIEW]);
		answer = (method, path) => {
			if (
				method !== "DELETE" ||
				path !== `/api/glossary/${ID(1)}/books/${KAFKA.id}`
			)
				return json({}, 500);
			// The server's composition from now on.
			routes["GET /api/glossary"] = () =>
				json({
					entries: ENTRIES.map((e) => (e.id === ID(1) ? moved : e)),
					books: BOOKS,
					hidden: HIDDEN,
					revision: "r2",
				});
			return json(moved);
		};
		act(() => openGlossary({ kind: "entry", id: ID(1) }));
		const { user } = show();
		await screen.findByTestId("glossary-entry");
		expect(chips()).toEqual([KAFKA.id]);
		await user.click(screen.getByRole("button", { name: "Take out of Kafka" }));
		await waitFor(() => expect(chips()).toEqual(["review"]));
		// This review's chip has no ×: an entry is always somewhere.
		expect(
			screen.queryByRole("button", { name: "Take out of This review" }),
		).toBeNull();
	});

	it("+ Book puts the entry in a book (the server adds a book the review doesn't use)", async () => {
		const POSTGRES = { id: "01jbk000000000000000000003", name: "Postgres" };
		const filed = entry(2, "EnrichmentWorker", [POSTGRES]);
		answer = (_method, path) => {
			if (path !== `/api/glossary/${ID(2)}/books`) return json(null, 204);
			routes["GET /api/glossary"] = () =>
				json({
					entries: ENTRIES.map((e) => (e.id === ID(2) ? filed : e)),
					books: [...BOOKS, used(POSTGRES)],
					hidden: HIDDEN,
					revision: "r2",
				});
			return json(filed);
		};
		act(() => openGlossary({ kind: "entry", id: ID(2) }));
		const { user } = show();
		await screen.findByTestId("glossary-entry");
		await user.click(screen.getByRole("button", { name: "Book" }));
		await screen.findByText("Postgres");
		// This review isn't offered to an entry already there.
		expect(
			screen
				.queryAllByTestId("book-pick")
				.some((b) => b.dataset.book === "review"),
		).toBe(false);
		await user.click(screen.getByText("Postgres"));
		await waitFor(() =>
			expect(writes).toEqual([
				{
					method: "POST",
					path: `/api/glossary/${ID(2)}/books`,
					body: { book: "01jbk000000000000000000003" },
				},
			]),
		);
		await waitFor(() =>
			expect(chips()).toEqual(["01jbk000000000000000000003"]),
		);
	});

	it("the book picker offers This review to an entry in books: back, out of all of them", async () => {
		const back = entry(3, "RoleMap", [REVIEW]);
		answer = (method, path) => {
			if (method !== "POST" || path !== `/api/glossary/${ID(3)}/books`)
				return json({}, 500);
			routes["GET /api/glossary"] = () =>
				json({
					entries: ENTRIES.map((e) => (e.id === ID(3) ? back : e)),
					books: BOOKS,
					hidden: HIDDEN,
					revision: "r2",
				});
			return json(back);
		};
		act(() => openGlossary({ kind: "entry", id: ID(3) }));
		const { user } = show();
		await screen.findByTestId("glossary-entry");
		expect(chips()).toEqual([BILLING.id, KAFKA.id]);
		await user.click(screen.getByRole("button", { name: "Book" }));
		const pick = (await screen.findAllByTestId("book-pick")).find(
			(b) => b.dataset.book === "review",
		) as HTMLElement;
		expect(pick).toHaveTextContent("This review");
		await user.click(pick);
		await waitFor(() =>
			expect(writes).toEqual([
				{
					method: "POST",
					path: `/api/glossary/${ID(3)}/books`,
					body: { book: "review" },
				},
			]),
		);
		await waitFor(() => expect(chips()).toEqual(["review"]));
	});

	it("a book write refused while the books are unreadable shows the server's message", async () => {
		answer = () =>
			json(
				{
					error: "Your books can't be read right now",
					code: "books-unavailable",
				},
				503,
			);
		act(() => openGlossary({ kind: "entry", id: ID(2) }));
		const { user } = show();
		await screen.findByTestId("glossary-entry");
		await user.click(screen.getByRole("button", { name: "Book" }));
		await user.click(await screen.findByText("Postgres"));
		expect(await screen.findByTestId("glossary-write-error")).toHaveTextContent(
			"Your books can't be read right now",
		);
		// The entry stays where it was.
		expect(chips()).toEqual(["review"]);
	});

	it("Delete offers Undo that restores to the same books", async () => {
		answer = (method) =>
			method === "DELETE"
				? json(null, 204)
				: json(entry(3, "RoleMap", [BILLING, KAFKA]));
		act(() => openGlossary({ kind: "entry", id: ID(3) }));
		const { user } = show();
		await screen.findByTestId("glossary-entry");
		await user.click(screen.getByRole("button", { name: "Delete" }));
		const toast = await screen.findByTestId("glossary-undo-toast");
		await user.click(within(toast).getByRole("button", { name: "Undo" }));
		await waitFor(() =>
			expect(writes.at(-1)).toMatchObject({
				method: "POST",
				path: "/api/glossary",
				body: {
					id: ID(3),
					restore: true,
					books: [BILLING.id, KAFKA.id],
				},
			}),
		);
	});

	it("Also in expands the hidden definition; Open pushes its entry", async () => {
		act(() => openGlossary({ kind: "entry", id: ID(4) }));
		const { user } = show();
		await screen.findByTestId("glossary-entry");
		const line = screen.getByTestId("glossary-also-in-line");
		expect(line).toHaveTextContent("Also in Kafka");
		expect(screen.queryByTestId("glossary-also-in-definition")).toBeNull();
		await user.click(line);
		expect(screen.getByTestId("glossary-also-in-definition")).toHaveTextContent(
			"A Kafka consumer process.",
		);
		await user.click(screen.getByRole("button", { name: "Open" }));
		const pane = await screen.findByTestId("glossary-entry");
		await waitFor(() => expect(pane.dataset.entry).toBe(ID(5)));
		expect(chips()).toEqual([KAFKA.id]);
		// Back returns to the winner.
		await user.click(screen.getByRole("button", { name: "Back" }));
		await waitFor(() =>
			expect(screen.getByTestId("glossary-entry").dataset.entry).toBe(ID(4)),
		);
	});

	it("Add puts a new term in the books picked, never in This review too", async () => {
		answer = () => json(entry(9, "Offset", [KAFKA]));
		routes["GET /api/books"] = () =>
			json({ books: [mine(KAFKA, { used: true })] });
		act(() => openGlossary({ kind: "add", text: "Offset" }));
		const { user } = show();
		await screen.findByTestId("glossary-add");
		expect(chips()).toEqual(["review"]);
		await user.click(screen.getByRole("button", { name: "Book" }));
		await user.click(await screen.findByText("Kafka"));
		expect(chips()).toEqual([KAFKA.id]);
		await user.click(screen.getByRole("button", { name: "Add" }));
		await waitFor(() =>
			expect(writes[0]).toMatchObject({
				method: "POST",
				path: "/api/glossary",
				body: { term: "Offset", books: [KAFKA.id] },
			}),
		);
	});

	it("a name clashes only inside its own books", async () => {
		act(() => openGlossary({ kind: "edit", id: ID(1) }));
		const { user } = show();
		const term = await screen.findByRole("textbox", { name: "Term" });
		// RoleMap shares Kafka with ConsumerGroup: refused.
		await user.clear(term);
		await user.type(term, "RoleMap");
		expect(screen.getByTestId("glossary-problem")).toHaveTextContent(
			"Taken by RoleMap",
		);
		// EnrichmentWorker is This review's, another book: allowed.
		await user.clear(term);
		await user.type(term, "EnrichmentWorker");
		expect(screen.queryByTestId("glossary-problem")).toBeNull();
	});
});

describe("pickers", () => {
	it('pickers show skeletons, never "No books", while loading', async () => {
		const held = heldJson();
		routes["GET /api/books"] = () => held.response;
		act(() => openGlossary({ kind: "list" }));
		const { user } = show();
		await screen.findByTestId("glossary-list");
		await user.click(within(strip()).getByRole("button", { name: "Add book" }));
		await expectLoadingThen({
			loading: () =>
				screen.queryByRole("status", { name: "Loading your books" }),
			empty: [() => screen.queryByText(/no books/i)],
			release: () =>
				held.release({ books: [mine(KAFKA, { used: true }), mine(PG)] }),
			result: () =>
				screen
					.queryAllByTestId("book-pick")
					.find((b) => b.dataset.book === PG.id) ?? null,
		});
	});

	it("the review picker's empty answers carry the sugar skull (CAR-405)", async () => {
		routes["GET /api/home"] = () =>
			json({ startedRepos: [], refreshMinutes: 5 } as Partial<HomeView>);
		act(() => openGlossary({ kind: "list" }));
		const { user } = show();
		await screen.findByTestId("glossary-list");
		await user.click(within(strip()).getByRole("button", { name: "Kafka" }));
		await user.click(screen.getByRole("button", { name: "Book actions" }));
		await user.click(
			screen.getByRole("button", { name: "Use in another review…" }),
		);
		const empty = await screen.findByTestId("review-picker-empty");
		expect(empty).toHaveTextContent("No other reviews");
		expect(within(empty).getByTestId("skull-glyph")).toBeInTheDocument();
	});

	it("the review picker shows skeletons until every repo is read, open PRs first", async () => {
		const home = heldJson();
		const repo = heldJson();
		routes["GET /api/home"] = () => home.response;
		routes["GET /api/home/repos/acme/ingest"] = () => repo.response;
		act(() => openGlossary({ kind: "list" }));
		const { user } = show();
		await screen.findByTestId("glossary-list");
		await user.click(within(strip()).getByRole("button", { name: "Kafka" }));
		await user.click(screen.getByRole("button", { name: "Book actions" }));
		await user.click(
			screen.getByRole("button", { name: "Use in another review…" }),
		);
		await expectLoadingThen({
			loading: () =>
				screen.queryByRole("status", { name: "Loading your reviews" }),
			empty: [() => screen.queryByTestId("review-picker-empty")],
			release: () => {
				home.release({
					startedRepos: ["acme/ingest"],
					refreshMinutes: 5,
				} as Partial<HomeView>);
				repo.release({
					repo: "acme/ingest",
					rows: [
						homeRow(1, "CLOSED", "Old cleanup", "rv-old"),
						homeRow(412, "OPEN", "Retry failed enrichments", "rv-412"),
					],
					refreshedAt: new Date().toISOString(),
					error: null,
					complete: true,
				} as Partial<RepoHome>);
			},
			result: () => screen.queryByText("Retry failed enrichments"),
		});
		expect(
			screen.getAllByTestId("review-pick").map((b) => b.dataset.review),
		).toEqual(["rv-412", "rv-old"]);
		answer = () => json(null, 204);
		await user.click(screen.getByText("Retry failed enrichments"));
		await waitFor(() =>
			expect(writes).toContainEqual({
				method: "POST",
				path: "/api/r/rv-412/glossary/books",
				body: { book: KAFKA.id },
			}),
		);
	});

	it("the started reviews leave this review out", () => {
		const rows = [
			homeRow(412, "OPEN", "Retry failed enrichments", "a"),
			homeRow(88, "OPEN", "Prorate upgrades", "b"),
		];
		expect(reviewChoices(rows, "b").map((c) => c.review.id)).toEqual(["a"]);
	});
});
function homeRow(
	number: number,
	state: HomeRow["state"],
	title: string,
	review: string,
): HomeRow {
	return {
		owner: "acme",
		repo: "ingest",
		number,
		state,
		title,
		reviews: [
			{
				id: review,
				label: "head",
				pinnedHead: null,
				coverage: null,
				lastActedAt: new Date(Date.now() - number * 1000).toISOString(),
				headMoved: false,
			},
		],
	} as unknown as HomeRow;
}

describe("book names are text", () => {
	const ODD: BookRef = {
		id: "01jbk000000000000000000007",
		name: "<img src=x onerror=alert(1)>",
	};

	it("book name renders as text", async () => {
		routes["GET /api/glossary"] = () =>
			json({
				entries: [entry(1, "Offset", [ODD])],
				books: [used(ODD)],
				hidden: [],
				revision: "r1",
			});
		routes["GET /api/books"] = () => json({ books: [mine(ODD)] });
		act(() => openGlossary({ kind: "list" }));
		const { user } = show();
		await screen.findByTestId("glossary-list");
		expect(stripBooks()).toContain(ODD.name);
		expect(screen.getByTestId("glossary-row-book")).toHaveTextContent(ODD.name);
		await user.click(within(strip()).getByRole("button", { name: ODD.name }));
		expect(screen.getByTestId("glossary-book-name")).toHaveTextContent(
			ODD.name,
		);
		// The book menu's and the review picker's filigreed titles.
		await user.click(screen.getByRole("button", { name: "Book actions" }));
		const menu = screen.getByRole("dialog", { name: ODD.name });
		expect(within(menu).getByRole("heading")).toHaveTextContent(ODD.name);
		expect(document.querySelector("img")).toBeNull();
		await user.click(
			screen.getByRole("button", { name: "Use in another review…" }),
		);
		const title = `Use ${ODD.name} in…`;
		const picker = screen.getByRole("dialog", { name: title });
		expect(within(picker).getByRole("heading")).toHaveTextContent(title);
		expect(document.querySelector("img")).toBeNull();
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("dialog", { name: title })).toBeNull();
		await user.click(screen.getByTestId("glossary-row"));
		expect(await screen.findByTestId("glossary-book-chip")).toHaveTextContent(
			ODD.name,
		);
		expect(document.querySelector("img")).toBeNull();
	});
});

describe("the card", () => {
	function card(entries: GlossaryEntry[], hidden: HiddenEntry[], id: string) {
		vi.stubGlobal(
			"fetch",
			vi.fn(() => new Promise(() => {})),
		);
		const client = new QueryClient();
		client.setQueryData(overviewQuery.queryKey, { writes: "on" } as PrOverview);
		client.setQueryData(["glossary"], {
			entries,
			books: BOOKS,
			hidden,
			revision: "r1",
		});
		const span = document.createElement("span");
		span.dataset.testid = "term";
		span.dataset.glossary = id;
		span.textContent = "term";
		document.body.append(span);
		render(
			<QueryClientProvider client={client}>
				<GlossaryCardHost />
			</QueryClientProvider>,
		);
		fireEvent.click(screen.getByTestId("term"), { detail: 1 });
	}

	afterEach(() => {
		cleanup();
		document.body.innerHTML = "";
	});

	it("card shows book names under the definition", () => {
		card(ENTRIES, HIDDEN, ID(3));
		expect(screen.getByTestId("glossary-card-books")).toHaveTextContent(
			"Billing · Kafka",
		);
		cleanup();
		document.body.innerHTML = "";
		// This review's: no foot.
		card(ENTRIES, HIDDEN, ID(2));
		expect(screen.queryByTestId("glossary-card-books")).toBeNull();
	});

	it("a book's name in the card opens that book's view and closes the card", () => {
		const filters: (string | null)[] = [];
		function Probe() {
			filters.push(useBookFilter());
			return null;
		}
		render(<Probe />);
		card(ENTRIES, HIDDEN, ID(3));
		const kafka = screen.getByRole("button", { name: "Open book Kafka" });
		expect(kafka).toHaveTextContent(/^Kafka$/);
		fireEvent.click(kafka);
		expect(screen.queryByRole("dialog", { name: "RoleMap" })).toBeNull();
		expect(shownGlossaryPane()).toEqual({ kind: "list", restore: null });
		expect(filters.at(-1)).toBe(KAFKA.id);
		// Closing puts the list's filter back as it was.
		act(() => closeGlossary());
		expect(filters.at(-1)).toBeNull();
	});

	it("the card's Also in expands the other definition in place", () => {
		card(ENTRIES, HIDDEN, ID(4));
		fireEvent.click(screen.getByTestId("glossary-also-in-line"));
		expect(screen.getByTestId("glossary-also-in-definition")).toHaveTextContent(
			"A Kafka consumer process.",
		);
		// No Open in the card.
		expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
	});
});

describe("fix round 1", () => {
	it("Enter in the picker's search never submits the Add form around it", async () => {
		routes["GET /api/books"] = () =>
			json({
				books: Array.from({ length: 9 }, (_, i) =>
					mine({ id: `01jbk0000000000000000001${i}`, name: `Book ${i}` }),
				),
			});
		act(() => openGlossary({ kind: "add", text: "Offset" }));
		const { user } = show();
		await screen.findByTestId("glossary-add");
		await user.click(screen.getByRole("button", { name: "Book" }));
		const search = await screen.findByRole("searchbox", {
			name: "Find a book",
		});
		await user.type(search, "Book 3{Enter}");
		expect(screen.getByTestId("glossary-add")).toBeInTheDocument();
		expect(writes.filter((w) => w.path === "/api/glossary")).toEqual([]);
	});

	it("a filtered book whose read fails shows the error with Retry, never 0 terms or No terms yet", async () => {
		act(() => openGlossary({ kind: "list" }));
		const { client, user } = show();
		await screen.findByTestId("glossary-list");
		await user.click(within(strip()).getByRole("button", { name: "Kafka" }));
		expect(screen.getByTestId("glossary-book-count")).toHaveTextContent(
			"3 terms",
		);
		routes["GET /api/glossary"] = () =>
			json({
				entries: ENTRIES.filter((e) => !e.books.some((b) => b.id === KAFKA.id)),
				books: [used(KAFKA, { state: "error", count: 0 }), used(BILLING)],
				hidden: [],
				revision: "r2",
			});
		await act(() => client.invalidateQueries({ queryKey: ["glossary"] }));
		const failed = await screen.findByTestId("glossary-book-failed");
		expect(failed).toHaveTextContent("Couldn't read Kafka");
		expect(
			within(failed).getByRole("button", { name: "Retry" }),
		).toBeInTheDocument();
		expect(screen.queryByTestId("glossary-empty")).toBeNull();
		expect(screen.queryByTestId("glossary-book-count")).toBeNull();
		// The strip's chip says the same.
		expect(
			within(strip()).getByRole("group", { name: "Couldn't read Kafka" }),
		).toBeInTheDocument();
	});

	it("the review picker shows a failed repo read as an error with Retry, never No other reviews", async () => {
		let repoReads = 0;
		routes["GET /api/home"] = () =>
			json({ startedRepos: ["acme/ingest"], refreshMinutes: 5 });
		routes["GET /api/home/repos/acme/ingest"] = () => {
			repoReads++;
			return json({ error: "boom" }, 500);
		};
		act(() => openGlossary({ kind: "list" }));
		const { user } = show();
		await screen.findByTestId("glossary-list");
		await user.click(within(strip()).getByRole("button", { name: "Kafka" }));
		await user.click(screen.getByRole("button", { name: "Book actions" }));
		await user.click(
			screen.getByRole("button", { name: "Use in another review…" }),
		);
		const failed = await screen.findByTestId("review-picker-failed");
		expect(failed).toHaveTextContent("Couldn't read your reviews");
		expect(screen.queryByTestId("review-picker-empty")).toBeNull();
		const before = repoReads;
		await user.click(within(failed).getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(repoReads).toBeGreaterThan(before));
	});

	it("the page's own rename reads the composition again when the review uses books", async () => {
		let reads = 0;
		const base = routes["GET /api/glossary"] as () => Response;
		routes["GET /api/glossary"] = () => {
			reads++;
			return base();
		};
		answer = () =>
			json(entry(4, "Worker2", [REVIEW], { definition: "Renamed." }));
		act(() => openGlossary({ kind: "edit", id: ID(4) }));
		const { user } = show();
		const term = await screen.findByRole("textbox", { name: "Term" });
		expect(reads).toBe(1);
		await user.clear(term);
		await user.type(term, "Worker2");
		await user.click(screen.getByRole("button", { name: "Save" }));
		// Kafka's Worker may win now: the clash is read again, not guessed.
		await waitFor(() => expect(reads).toBe(2));
	});

	it("a book left out past the limit says so in its chip's name", async () => {
		routes["GET /api/glossary"] = () =>
			json({
				entries: ENTRIES,
				books: [used(KAFKA, { count: 3, dropped: 4 }), used(BILLING)],
				hidden: HIDDEN,
				revision: "r1",
			});
		act(() => openGlossary({ kind: "list" }));
		show();
		await screen.findByTestId("glossary-list");
		expect(
			within(strip()).getByRole("button", { name: /^Kafka.*4 left out/ }),
		).toBeInTheDocument();
	});

	it("+ Add book is off until the review's books are known; a reopened picker shows no old failure", async () => {
		const held = heldJson();
		routes["GET /api/glossary"] = () => held.response;
		act(() => openGlossary({ kind: "list" }));
		const { user } = show();
		const addBook = await within(strip()).findByRole("button", {
			name: "Add book",
		});
		expect(addBook).toBeDisabled();
		held.release({
			entries: ENTRIES,
			books: BOOKS,
			hidden: HIDDEN,
			revision: "r1",
		});
		await waitFor(() => expect(addBook).toBeEnabled());
		answer = () => json({ error: "No such book" }, 400);
		await user.click(addBook);
		await user.click(await screen.findByText("Postgres"));
		expect(await screen.findByTestId("glossary-write-error")).toHaveTextContent(
			"No such book",
		);
		await user.click(addBook);
		expect(screen.queryByTestId("book-picker")).toBeNull();
		await user.click(addBook);
		await screen.findByText("Postgres");
		expect(screen.queryByTestId("glossary-write-error")).toBeNull();
	});

	it("New book… in the Add pane creates the book without using it; Add names it", async () => {
		answer = (method, path) =>
			method === "POST" && path === "/api/books"
				? json(mine({ id: "01jbk000000000000000000009", name: "Streams" }))
				: json(
						entry(9, "Offset", [
							{ id: "01jbk000000000000000000009", name: "Streams" },
						]),
					);
		act(() => openGlossary({ kind: "add", text: "Offset" }));
		const { user } = show();
		await screen.findByTestId("glossary-add");
		await user.click(screen.getByRole("button", { name: "Book" }));
		await user.click(await screen.findByTestId("book-new"));
		await user.type(
			screen.getByRole("textbox", { name: "Book name" }),
			"Streams{Enter}",
		);
		await waitFor(() =>
			expect(chips()).toEqual(["01jbk000000000000000000009"]),
		);
		// Not used by the review yet: a cancelled Add leaves it as it was.
		expect(writes).toEqual([
			{ method: "POST", path: "/api/books", body: { name: "Streams" } },
		]);
		await user.click(screen.getByRole("button", { name: "Add" }));
		await waitFor(() =>
			expect(writes.at(-1)).toMatchObject({
				path: "/api/glossary",
				body: { books: ["01jbk000000000000000000009"] },
			}),
		);
	});
});

describe("the entry pane's order", () => {
	it("Books comes before Used in, after the definition", async () => {
		act(() => openGlossary({ kind: "entry", id: ID(3) }));
		show();
		const entry = await screen.findByTestId("glossary-entry");
		const definition = within(entry).getByTestId("glossary-definition");
		const books = within(entry).getByRole("region", { name: "Books" });
		const usedIn = within(entry).getByTestId("glossary-used-in");
		const follows = (a: Node, b: Node) =>
			!!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
		expect(follows(definition, books)).toBe(true);
		expect(follows(books, usedIn)).toBe(true);
	});
});

describe("an entry's book chips open the book", () => {
	it("Books and Used in share one heading and frame", async () => {
		act(() => openGlossary({ kind: "entry", id: ID(3) }));
		show();
		const entry = await screen.findByTestId("glossary-entry");
		const books = within(entry).getByRole("region", { name: "Books" });
		const usedIn = within(entry).getByTestId("glossary-used-in");
		expect(books.className).toBe(usedIn.className);
		const h = (el: HTMLElement) => within(el).getByRole("heading");
		expect(h(books).className).toBe(h(usedIn).className);
		expect(h(books)).toHaveAccessibleName("Books");
	});

	it("a chip opens the list filtered to its book; Back returns to the entry", async () => {
		act(() => openGlossary({ kind: "entry", id: ID(3) }));
		const { user } = show();
		await screen.findByTestId("glossary-entry");
		await user.click(screen.getByRole("button", { name: "Open book Kafka" }));
		expect(await screen.findByTestId("glossary-book-name")).toHaveTextContent(
			"Kafka",
		);
		expect(
			within(strip()).getByRole("button", { name: "Kafka" }),
		).toHaveAttribute("aria-pressed", "true");
		expect(rows()).toEqual([ID(1), ID(3), ID(5)]);
		await user.click(screen.getByRole("button", { name: "Back" }));
		expect(await screen.findByTestId("glossary-entry")).toHaveAttribute(
			"data-entry",
			ID(3),
		);
	});

	it("Back returns to the list as it was left (its filter)", async () => {
		act(() => openGlossary({ kind: "list" }));
		const { user } = show();
		await screen.findByTestId("glossary-list");
		await user.click(within(strip()).getByRole("button", { name: "Billing" }));
		await user.click(
			screen
				.getAllByTestId("glossary-row")
				.find((r) => r.dataset.entry === ID(3)) as HTMLElement,
		);
		await user.click(
			await screen.findByRole("button", { name: "Open book Kafka" }),
		);
		expect(
			within(strip()).getByRole("button", { name: "Kafka" }),
		).toHaveAttribute("aria-pressed", "true");
		await user.click(screen.getByRole("button", { name: "Back" }));
		await screen.findByRole("button", { name: "Open book Kafka" });
		await user.click(screen.getByRole("button", { name: "Back" }));
		await screen.findByTestId("glossary-list");
		expect(
			within(strip()).getByRole("button", { name: "Billing" }),
		).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByTestId("glossary-book-name")).toHaveTextContent(
			"Billing",
		);
		// The root list: no Back.
		expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
	});

	it("Back to the entry puts focus back on the chip pressed", async () => {
		act(() => openGlossary({ kind: "entry", id: ID(3) }));
		const { user } = show();
		await user.click(
			await screen.findByRole("button", { name: "Open book Kafka" }),
		);
		await screen.findByTestId("glossary-book-name");
		await user.click(screen.getByRole("button", { name: "Back" }));
		const chip = await screen.findByRole("button", { name: "Open book Kafka" });
		await waitFor(() => expect(chip).toHaveFocus());
	});

	it("an entry deleted from the list leaves the list, with no Back to the same list", async () => {
		answer = (method) => json(null, method === "DELETE" ? 204 : 500);
		act(() => openGlossary({ kind: "list" }));
		const { user } = show();
		await screen.findByTestId("glossary-list");
		await user.click(
			screen
				.getAllByTestId("glossary-row")
				.find((r) => r.dataset.entry === ID(2)) as HTMLElement,
		);
		await screen.findByTestId("glossary-entry");
		await user.click(screen.getByRole("button", { name: "Delete" }));
		await screen.findByTestId("glossary-list");
		expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
	});

	it("the chip's × takes the entry out, and doesn't navigate", async () => {
		answer = () => json(entry(3, "RoleMap", [BILLING]));
		act(() => openGlossary({ kind: "entry", id: ID(3) }));
		const { user } = show();
		await screen.findByTestId("glossary-entry");
		await user.click(screen.getByRole("button", { name: "Take out of Kafka" }));
		await waitFor(() =>
			expect(writes.some((w) => w.path.includes(KAFKA.id))).toBe(true),
		);
		expect(screen.getByTestId("glossary-entry")).toHaveAttribute(
			"data-entry",
			ID(3),
		);
		expect(screen.queryByTestId("glossary-list")).toBeNull();
	});

	it("the editor's chips don't open (leaving would drop the edit)", async () => {
		act(() => openGlossary({ kind: "edit", id: ID(3) }));
		show();
		await screen.findByRole("textbox", { name: "Term" });
		expect(screen.queryByRole("button", { name: /^Open book/ })).toBeNull();
		expect(screen.getAllByTestId("glossary-book-chip")).toHaveLength(2);
	});
});

describe("the book menu asks before Remove and Delete", () => {
	async function openMenu() {
		act(() => openGlossary({ kind: "list" }));
		const { user } = show();
		await screen.findByTestId("glossary-list");
		await user.click(within(strip()).getByRole("button", { name: "Kafka" }));
		await user.click(screen.getByRole("button", { name: "Book actions" }));
		answer = (method) => json(null, method === "DELETE" ? 204 : 500);
		return user;
	}
	const deletes = () => writes.filter((w) => w.method === "DELETE");

	for (const [item, question, path] of [
		[
			"Remove from this review",
			"Remove? Click again",
			`/api/glossary/books/${KAFKA.id}`,
		],
		["Delete book", "Delete? Click again", `/api/books/${KAFKA.id}`],
	] as const) {
		it(`${item}: the first click arms, a second click does it`, async () => {
			await openMenu();
			vi.useFakeTimers({
				toFake: ["setTimeout", "clearTimeout", "performance"],
			});
			fireEvent.click(screen.getByRole("button", { name: item }));
			const armed = screen.getByRole("button", { name: question });
			expect(armed).toHaveAttribute("data-armed", "true");
			expect(armed.className).toContain("text-warn");
			// Said aloud.
			expect(
				within(screen.getByTestId("glossary-book-menu")).getByRole("status"),
			).toHaveTextContent(question);
			expect(deletes()).toEqual([]);
			// A double click's second click is ignored.
			fireEvent.click(armed);
			expect(deletes()).toEqual([]);
			act(() => vi.advanceTimersByTime(UNDO_ARM_MS + 1));
			fireEvent.click(armed);
			vi.useRealTimers();
			await waitFor(() =>
				expect(deletes()).toEqual([
					{ method: "DELETE", path, body: undefined },
				]),
			);
			if (item === "Delete book")
				expect(
					await screen.findByTestId("glossary-undo-toast"),
				).toHaveTextContent("Deleted Kafka");
		});

		it(`${item}: disarms after a while, on another item, on leaving it`, async () => {
			await openMenu();
			vi.useFakeTimers({
				toFake: ["setTimeout", "clearTimeout", "performance"],
			});
			fireEvent.click(screen.getByRole("button", { name: item }));
			expect(
				screen.getByRole("button", { name: question }),
			).toBeInTheDocument();
			// The timeout.
			act(() => vi.advanceTimersByTime(CONFIRM_MS + 1));
			expect(screen.queryByRole("button", { name: question })).toBeNull();
			const idle = screen.getByRole("button", { name: item });
			expect(idle).not.toHaveAttribute("data-armed");
			// A click there now arms again, it doesn't act.
			fireEvent.click(idle);
			expect(deletes()).toEqual([]);
			// Another item disarms it (and arms that one).
			const other =
				item === "Delete book" ? "Remove from this review" : "Delete book";
			fireEvent.click(screen.getByRole("button", { name: other }));
			expect(screen.queryByRole("button", { name: question })).toBeNull();
			expect(screen.getByRole("button", { name: item })).not.toHaveAttribute(
				"data-armed",
			);
			// Leaving it (blur) disarms.
			act(() => vi.advanceTimersByTime(CONFIRM_MS + 1));
			fireEvent.click(screen.getByRole("button", { name: item }));
			fireEvent.blur(screen.getByRole("button", { name: question }));
			expect(screen.queryByRole("button", { name: question })).toBeNull();
			expect(deletes()).toEqual([]);
		});
	}

	it("closing the menu forgets the question", async () => {
		const user = await openMenu();
		await user.click(screen.getByRole("button", { name: "Delete book" }));
		expect(
			screen.getByRole("button", { name: "Delete? Click again" }),
		).toBeInTheDocument();
		// One Escape closes the menu, and with it the question.
		await user.keyboard("{Escape}");
		expect(screen.queryByTestId("glossary-book-menu")).toBeNull();
		await user.click(screen.getByRole("button", { name: "Book actions" }));
		expect(
			screen.getByRole("button", { name: "Delete book" }),
		).not.toHaveAttribute("data-armed");
		expect(deletes()).toEqual([]);
	});
});

describe("Use in another review: search", () => {
	const searchPr = (
		number: number,
		title: string,
		repo = "ingest",
	): SearchResult["prs"][number] =>
		({
			owner: "acme",
			repo,
			number,
			title,
			author: { login: "alice", name: null, avatarUrl: null },
			state: "OPEN",
			updatedAt: new Date().toISOString(),
			hidden: null,
		}) as unknown as SearchResult["prs"][number];
	const result = (prs: SearchResult["prs"]): SearchResult => ({
		repos: [{ name: "acme/ingest", inView: true, openCount: 2 }],
		prs,
		scope: null,
		pending: false,
		reposPending: false,
	});

	async function openPicker(session?: {
		owner: string;
		repo: string;
		number: number;
	}) {
		routes["GET /api/home"] ??= () =>
			json({ startedRepos: [], refreshMinutes: 5 });
		act(() => openGlossary({ kind: "list" }));
		const { client, user } = show();
		if (session)
			client.setQueryData(sessionQuery.queryKey, {
				pr: { ...session, title: "This one", url: "" },
			} as SessionInfo);
		await screen.findByTestId("glossary-list");
		await user.click(within(strip()).getByRole("button", { name: "Kafka" }));
		await user.click(screen.getByRole("button", { name: "Book actions" }));
		await user.click(
			screen.getByRole("button", { name: "Use in another review…" }),
		);
		return Object.assign(user, { client });
	}

	it("searching shows a skeleton, never No matching PRs, then PRs only, never repos", async () => {
		const held = heldJson();
		routes["GET /api/home/search"] = () => held.response;
		const user = await openPicker();
		await user.type(
			screen.getByRole("combobox", { name: "Find a PR" }),
			"retry",
		);
		await expectLoadingThen({
			loading: () => screen.queryByRole("status", { name: "Searching" }),
			empty: [
				() => screen.queryByText(/no matching prs/i),
				() => screen.queryByTestId("review-picker-empty"),
			],
			release: () =>
				held.release(
					result([
						searchPr(412, "Retry failed enrichments"),
						searchPr(9, "<img src=x onerror=alert(1)> retry"),
					]),
				),
			result: () => screen.queryAllByRole("option")[0] ?? null,
		});
		const options = screen.getAllByRole("option");
		expect(options).toHaveLength(2);
		expect(options[0]).toHaveTextContent("acme/ingest #412");
		// The typed word highlighted.
		expect(within(options[0] as HTMLElement).getByText("Retry").tagName).toBe(
			"MARK",
		);
		// No Repos group, no repo row.
		expect(screen.queryByRole("group", { name: "Repos" })).toBeNull();
		expect(
			screen
				.getAllByRole("group")
				.map((g) => g.getAttribute("aria-labelledby")),
		).toHaveLength(1);
		// A title is text, never markup.
		expect(options[1]).toHaveTextContent("<img src=x onerror=alert(1)>");
		expect(document.querySelector("img")).toBeNull();
	});

	it("picking a PR with no review starts its review, then adds the book", async () => {
		routes["GET /api/home/search"] = () =>
			json(result([searchPr(500, "Second PR")]));
		answer = (method, path) =>
			method === "POST" && path === "/api/reviews"
				? json({ id: "rv-new", url: "" })
				: method === "POST" && path === "/api/r/rv-new/glossary/books"
					? json(null, 204)
					: json({}, 500);
		const user = await openPicker();
		const box = screen.getByRole("combobox", { name: "Find a PR" });
		await user.type(box, "second");
		await screen.findByRole("option");
		// Keyboard: the first option is highlighted, Enter takes it.
		await user.type(box, "{Enter}");
		await waitFor(() =>
			expect(
				writes.filter((w) => w.method === "POST").map((w) => [w.path, w.body]),
			).toEqual([
				["/api/reviews", { pr: "acme/ingest#500" }],
				["/api/r/rv-new/glossary/books", { book: KAFKA.id }],
			]),
		);
		await waitFor(() =>
			expect(screen.queryByTestId("review-picker")).toBeNull(),
		);
	});

	it("this review's PR is never offered", async () => {
		routes["GET /api/home/search"] = () =>
			json(result([searchPr(412, "Retry this"), searchPr(413, "Retry that")]));
		const user = await openPicker({
			owner: "acme",
			repo: "ingest",
			number: 412,
		});
		await user.type(
			screen.getByRole("combobox", { name: "Find a PR" }),
			"retry",
		);
		await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
		expect(screen.getAllByRole("option")).toHaveLength(1);
		expect(screen.getByRole("option")).toHaveTextContent("#413");
		// Nor as a pasted link.
		const box = screen.getByRole("combobox", { name: "Find a PR" });
		await user.clear(box);
		await user.type(box, "acme/ingest#412");
		await waitFor(() =>
			expect(screen.getByText(/no matching prs/i)).toBeInTheDocument(),
		);
	});

	it("closing the picker while the review opens adds nothing", async () => {
		routes["GET /api/home/search"] = () =>
			json(result([searchPr(500, "Second PR")]));
		const opening = heldJson();
		answer = (method, path) =>
			method === "POST" && path === "/api/reviews"
				? (opening.response as unknown as Response)
				: json(null, 204);
		const user = await openPicker();
		const box = screen.getByRole("combobox", { name: "Find a PR" });
		await user.type(box, "second");
		await screen.findByRole("option");
		await user.type(box, "{Enter}");
		await waitFor(() =>
			expect(screen.getByTestId("review-picker-status")).toHaveTextContent(
				"Opening the review",
			),
		);
		await user.keyboard("{Escape}");
		expect(screen.queryByTestId("review-picker")).toBeNull();
		opening.release({ id: "rv-new", url: "" });
		// Settled: the open's answer is in (its callbacks ran), and nothing
		// followed it.
		await waitFor(() =>
			expect(
				user.client
					.getMutationCache()
					.getAll()
					.map((m) => m.state.status),
			).toContain("success"),
		);
		expect(writes.filter((w) => w.path.endsWith("/glossary/books"))).toEqual(
			[],
		);
	});

	it("with nothing typed, no review of this review's PR is offered", async () => {
		routes["GET /api/home"] = () =>
			json({ startedRepos: ["acme/ingest"], refreshMinutes: 5 });
		const pinned = homeRow(412, "OPEN", "This PR", "rv-pinned");
		routes["GET /api/home/repos/acme/ingest"] = () =>
			json({
				repo: "acme/ingest",
				rows: [pinned, homeRow(88, "OPEN", "Prorate upgrades", "rv-88")],
				refreshedAt: new Date().toISOString(),
				error: null,
				complete: true,
			});
		await openPicker({ owner: "acme", repo: "ingest", number: 412 });
		await screen.findByText("Prorate upgrades");
		expect(
			screen.getAllByTestId("review-pick").map((b) => b.dataset.review),
		).toEqual(["rv-88"]);
	});
});
