// @vitest-environment jsdom
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HomeRow } from "../../shared/home";
import { HomePage } from "./HomePage";
import { SORT_STORAGE_KEY } from "./homeSort";
import {
	ago,
	fakeApi,
	held,
	person,
	renderWithQuery,
	repoAnswer,
	row,
	shownTooltip,
	view,
} from "./testing";

// Home's author avatars, Created column, sorting and quick filters
// (CAR-453).

beforeEach(() => {
	try {
		localStorage.clear();
	} catch {
		// none
	}
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const section = (name: string) =>
	screen.getByRole("region", { name: new RegExp(`^${name}`) });
const numbers = (name: string) =>
	within(section(name))
		.queryAllByTestId("home-row")
		.map((r) =>
			Number(
				within(r)
					.getByRole("link")
					.textContent?.match(/^#(\d+)/)?.[1],
			),
		);
const count = (name: string) =>
	within(section(name)).getByRole("heading").textContent?.match(/\d+$/)?.[0];

const rows = (): HomeRow[] => [
	row({
		number: 1,
		title: "Banana",
		author: person("dan"),
		createdAt: ago(60 * 24 * 3),
		updatedAt: ago(30),
	}),
	row({
		number: 2,
		title: "apple",
		author: person("alice"),
		draft: true,
		createdAt: ago(60 * 24),
		updatedAt: ago(10),
	}),
	row({
		number: 3,
		title: "Cherry",
		author: person("bob"),
		createdAt: ago(60 * 24 * 9),
		updatedAt: ago(20),
	}),
];

async function renderHome(
	over: HomeRow[] = rows(),
	shown = over.filter((r) => r.hidden === null).length,
) {
	const api = fakeApi(view({ mine: over }));
	const out = renderWithQuery(<HomePage />);
	await waitFor(() => expect(numbers("Mine")).toHaveLength(shown));
	return { api, ...out };
}

describe("author avatar", () => {
	it("starts every row's title line with the author, ringed for the viewer; the tooltip says who", async () => {
		await renderHome();
		const mine = within(section("Mine"));
		const own = mine.getByRole("img", { name: "Authored by dan" });
		expect(own.querySelector("[data-me]")).not.toBeNull();
		const other = mine.getByRole("img", { name: "Authored by alice" });
		expect(other.querySelector("[data-me]")).toBeNull();
		expect(other).toHaveAttribute("tabindex", "0");
		// Before the title, on its line.
		const line = other.parentElement;
		expect(line?.firstElementChild).toBe(other);
		await userEvent.hover(other);
		expect(await shownTooltip()).toHaveTextContent("Authored by alice");
		// No author sign among the status icons any more, nor a role icon.
		expect(screen.queryByRole("img", { name: /^Author: / })).toBeNull();
		expect(screen.queryByTestId("row-role")).toBeNull();
	});

	it("a login renders as text, never markup", async () => {
		const evil = '<img src="x" onerror="alert(1)">';
		await renderHome([row({ number: 4, author: person(evil) })]);
		expect(
			screen.getByRole("img", { name: `Authored by ${evil}` }),
		).toBeInTheDocument();
		expect(document.querySelector('img[src="x"]')).toBeNull();
	});
});

describe("Created", () => {
	it("shows when the PR was opened; an answer saved without it spins, never empty", async () => {
		const old = row({ number: 5, title: "Old shape" }) as Partial<HomeRow>;
		delete old.createdAt;
		await renderHome([...rows(), old as HomeRow]);
		const r = within(section("Mine"))
			.getAllByTestId("home-row")
			.find((li) => li.textContent?.includes("Old shape"));
		if (!r) throw new Error("no row");
		const cell = r.querySelector('[data-col="created"]') as HTMLElement;
		const spin = within(cell).getByTestId("created-loading");
		expect(spin).toHaveAccessibleName("Loading created date");
		expect(spin.parentElement).toHaveAttribute("aria-busy", "true");
		expect(cell.textContent).not.toMatch(/NaN|Invalid/);
		const fresh = within(section("Mine"))
			.getAllByTestId("home-row")
			.find((li) => li.textContent?.includes("Banana"));
		expect(fresh?.querySelector('[data-col="created"] time')).toHaveTextContent(
			/3 days ago/,
		);
	});
});

describe("sorting", () => {
	it("by Updated with nothing saved; a header click sorts every section, again reverses; kept for the next visit", async () => {
		const { unmount } = await renderHome();
		expect(numbers("Mine")).toEqual([2, 3, 1]);
		const header = screen.getByTestId("home-columns");
		const created = within(header).getByRole("button", {
			name: "Sort by Created",
		});
		expect(
			within(header)
				.getByRole("button", { name: "Sort by Updated" })
				.closest("[role=columnheader]"),
		).toHaveAttribute("aria-sort", "descending");
		await userEvent.click(created);
		// Newest opened first, as GitHub lists.
		expect(numbers("Mine")).toEqual([2, 1, 3]);
		expect(created.closest("[role=columnheader]")).toHaveAttribute(
			"aria-sort",
			"descending",
		);
		await userEvent.click(created);
		expect(numbers("Mine")).toEqual([3, 1, 2]);
		expect(created.closest("[role=columnheader]")).toHaveAttribute(
			"aria-sort",
			"ascending",
		);
		await userEvent.click(
			within(header).getByRole("button", { name: "Sort by Pull request" }),
		);
		expect(numbers("Mine")).toEqual([2, 1, 3]);
		// The whole list, the latest first: the earlier keys break its ties.
		expect(JSON.parse(localStorage.getItem(SORT_STORAGE_KEY) ?? "")).toEqual([
			{ key: "title", reversed: false },
			{ key: "created", reversed: true },
			{ key: "updated", reversed: false },
		]);
		unmount();
		cleanup();
		vi.unstubAllGlobals();
		await renderHome();
		expect(numbers("Mine")).toEqual([2, 1, 3]);
	});

	it("Status, Turn and Reviewed are plain names: no sort, no aria-sort (owner, 2026-12-07)", async () => {
		await renderHome();
		const header = screen.getByTestId("home-columns");
		for (const col of ["status", "turn", "coverage"]) {
			const head = header.querySelector(`[data-col="${col}"]`) as HTMLElement;
			expect(within(head).queryByRole("button")).toBeNull();
			expect(head).not.toHaveAttribute("aria-sort");
		}
		expect(
			within(header)
				.getAllByRole("button")
				.map((b) => b.getAttribute("aria-label")),
		).toEqual([
			"Sort by Repo",
			"Sort by Pull request",
			"Sort by Created",
			"Sort by Updated",
		]);
	});

	it("a corrupt saved sort falls back to Updated", async () => {
		localStorage.setItem(SORT_STORAGE_KEY, "{oops");
		await renderHome();
		expect(numbers("Mine")).toEqual([2, 3, 1]);
	});

	it("the Sort list (below lg) offers the same columns; the sorted one again reverses", async () => {
		await renderHome();
		const sortButton = screen.getByRole("button", {
			name: "Sort by Updated, descending",
		});
		await userEvent.click(sortButton);
		const menu = screen.getByRole("group", { name: "Sort by" });
		expect(
			within(menu)
				.getAllByRole("button")
				.map((i) => i.textContent),
		).toEqual(["Repo", "Pull request", "Created", "Updated"]);
		await userEvent.click(
			within(menu).getByRole("button", { name: "Created" }),
		);
		expect(numbers("Mine")).toEqual([2, 1, 3]);
		expect(screen.queryByRole("group", { name: "Sort by" })).toBeNull();
		await userEvent.click(
			screen.getByRole("button", { name: "Sort by Created, descending" }),
		);
		const again = within(
			screen.getByRole("group", { name: "Sort by" }),
		).getByRole("button", { name: "Created" });
		expect(again).toHaveAttribute("aria-pressed", "true");
		await userEvent.click(again);
		expect(numbers("Mine")).toEqual([3, 1, 2]);
		expect(
			screen.getByRole("button", { name: "Sort by Created, ascending" }),
		).toBeInTheDocument();
		// Stable too: Pull request first, Created (oldest first) after it.
		await userEvent.click(
			screen.getByRole("button", { name: "Sort by Created, ascending" }),
		);
		await userEvent.click(
			within(screen.getByRole("group", { name: "Sort by" })).getByRole(
				"button",
				{ name: "Pull request" },
			),
		);
		expect(JSON.parse(localStorage.getItem(SORT_STORAGE_KEY) ?? "")).toEqual([
			{ key: "title", reversed: false },
			{ key: "created", reversed: true },
			{ key: "updated", reversed: false },
		]);
	});
});

describe("quick filters", () => {
	const pressed = (name: string) =>
		screen.getByRole("button", { name }).getAttribute("aria-pressed");

	it("My PRs, Draft and Non-draft narrow every section and combine; Draft and Non-draft exclude each other", async () => {
		await renderHome();
		await userEvent.click(screen.getByRole("button", { name: "My PRs" }));
		expect(pressed("My PRs")).toBe("true");
		expect(numbers("Mine")).toEqual([1]);
		expect(count("Mine")).toBe("1");
		await userEvent.click(screen.getByRole("button", { name: "Draft" }));
		// Dan's only PR isn't a draft: none match, said so.
		expect(numbers("Mine")).toEqual([]);
		expect(
			within(section("Mine")).getByTestId("section-filtered-none"),
		).toHaveTextContent("None match the filters");
		expect(within(section("Mine")).queryByTestId("section-none")).toBeNull();
		// A section empty anyway still says none.
		within(section("Reviewing")).getByTestId("section-none");
		await userEvent.click(screen.getByRole("button", { name: "My PRs" }));
		expect(numbers("Mine")).toEqual([2]);
		await userEvent.click(screen.getByRole("button", { name: "Non-draft" }));
		expect(pressed("Non-draft")).toBe("true");
		expect(pressed("Draft")).toBe("false");
		expect(numbers("Mine")).toEqual([3, 1]);
		await userEvent.click(screen.getByRole("button", { name: "Non-draft" }));
		expect(numbers("Mine")).toEqual([2, 3, 1]);
	});

	it("PRs by… lists the rows' authors to search; picking one shows theirs, × clears; the viewer lights My PRs", async () => {
		await renderHome();
		await userEvent.click(screen.getByRole("button", { name: "PRs by…" }));
		const picker = screen.getByRole("dialog", { name: "PRs by" });
		const list = within(picker).getByRole("list", { name: "Authors" });
		expect(
			within(list)
				.getAllByRole("button")
				.map((b) => b.textContent),
		).toEqual(["dan", "alice", "bob"]);
		await userEvent.type(
			within(picker).getByRole("searchbox", { name: "Search authors" }),
			"LI",
		);
		expect(
			within(list)
				.getAllByRole("button")
				.map((b) => b.textContent),
		).toEqual(["alice"]);
		await userEvent.click(within(list).getByRole("button", { name: "alice" }));
		expect(screen.queryByRole("dialog", { name: "PRs by" })).toBeNull();
		expect(numbers("Mine")).toEqual([2]);
		expect(
			screen.getByRole("button", { name: "PRs by: alice" }),
		).toBeInTheDocument();
		expect(pressed("My PRs")).toBe("false");
		// My PRs replaces another author.
		await userEvent.click(screen.getByRole("button", { name: "My PRs" }));
		expect(numbers("Mine")).toEqual([1]);
		expect(screen.getByRole("button", { name: "PRs by…" })).toBeInTheDocument();
		// Picking the viewer is My PRs.
		await userEvent.click(screen.getByRole("button", { name: "My PRs" }));
		await userEvent.click(screen.getByRole("button", { name: "PRs by…" }));
		await userEvent.click(
			within(screen.getByRole("dialog", { name: "PRs by" })).getByRole(
				"button",
				{ name: "dan" },
			),
		);
		expect(pressed("My PRs")).toBe("true");
		// × clears another author.
		await userEvent.click(screen.getByRole("button", { name: "PRs by…" }));
		await userEvent.click(screen.getByRole("button", { name: "bob" }));
		await userEvent.click(screen.getByRole("button", { name: "Clear author" }));
		expect(numbers("Mine")).toEqual([2, 3, 1]);
	});

	it("a search that matches nothing says so, as text; the search is plain text", async () => {
		await renderHome();
		await userEvent.click(screen.getByRole("button", { name: "PRs by…" }));
		const picker = screen.getByRole("dialog", { name: "PRs by" });
		await userEvent.type(
			within(picker).getByRole("searchbox", { name: "Search authors" }),
			"(.*",
		);
		expect(within(picker).getByTestId("authors-none")).toHaveTextContent(
			"No match",
		);
		expect(within(picker).queryAllByRole("button")).toHaveLength(0);
	});

	it("while a repo still loads, the author list spins and never says none; a filtered section keeps its spinner", async () => {
		const home = view({ mine: rows() });
		const api = fakeApi(home);
		const gate = held();
		const base = api.fetch.getMockImplementation();
		if (!base) throw new Error("no fetch");
		api.fetch.mockImplementation(async (input: string, init) => {
			if (input.startsWith("/api/home/repos/acme/console")) await gate.gate;
			return base(input, init);
		});
		renderWithQuery(<HomePage />);
		await waitFor(() => expect(numbers("Mine")).toHaveLength(3));
		await userEvent.click(screen.getByRole("button", { name: "Draft" }));
		await userEvent.click(screen.getByRole("button", { name: "My PRs" }));
		// Loading: the section's count spins, no "none" of either kind.
		const mine = within(section("Mine"));
		expect(mine.getByRole("img", { name: "Loading" })).toBeInTheDocument();
		expect(mine.queryByTestId("section-filtered-none")).toBeNull();
		expect(mine.queryByTestId("section-none")).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "PRs by…" }));
		const picker = screen.getByRole("dialog", { name: "PRs by" });
		await userEvent.type(
			within(picker).getByRole("searchbox", { name: "Search authors" }),
			"zzz",
		);
		expect(within(picker).getByTestId("authors-loading")).toBeInTheDocument();
		expect(within(picker).queryByTestId("authors-none")).toBeNull();
		gate.release();
		await waitFor(() =>
			expect(within(picker).queryByTestId("authors-loading")).toBeNull(),
		);
		expect(within(picker).getByTestId("authors-none")).toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		expect(
			within(section("Mine")).getByTestId("section-filtered-none"),
		).toBeInTheDocument();
	});

	it("hidden rows' footer counts only those that pass the filters", async () => {
		const snooze = {
			snooze: { until: ago(-600), wakeOnActivity: false, at: ago(5) },
		};
		await renderHome([
			...rows(),
			row({
				number: 7,
				author: person("dan"),
				hidden: "snoozed",
				annotations: snooze,
			}),
			row({
				number: 8,
				author: person("alice"),
				hidden: "snoozed",
				annotations: snooze,
			}),
		]);
		await waitFor(() =>
			expect(
				within(section("Mine")).getByRole("button", { name: "2 snoozed" }),
			).toBeInTheDocument(),
		);
		await userEvent.click(screen.getByRole("button", { name: "My PRs" }));
		expect(
			within(section("Mine")).getByRole("button", { name: "1 snoozed" }),
		).toBeInTheDocument();
	});
});

describe("sorting: every section, hidden rows and the fold (fix round 1)", () => {
	it("sorts every section, not just one", async () => {
		fakeApi(
			view({
				mine: [
					row({ number: 1, title: "b mine", author: person("dan") }),
					row({ number: 2, title: "a mine", author: person("dan") }),
				],
				other: [
					row({ number: 3, title: "z other", updatedAt: ago(1) }),
					row({ number: 4, title: "c other", updatedAt: ago(2) }),
				],
			}),
		);
		renderWithQuery(<HomePage />);
		await waitFor(() => expect(numbers("Other open")).toEqual([3, 4]));
		await userEvent.click(
			screen.getByRole("button", { name: "Sort by Pull request" }),
		);
		expect(numbers("Mine")).toEqual([2, 1]);
		expect(numbers("Other open")).toEqual([4, 3]);
	});

	it("the 20-row fold comes after the sort; hidden rows keep the sort's order behind their footer", async () => {
		// 21 rows: #1 opened 1 hour ago … #21 opened 21 hours ago, the
		// newest activity on the newest opened (so Updated order is 1..21).
		const many = Array.from({ length: 21 }, (_, i) =>
			row({
				number: i + 1,
				createdAt: ago(60 * (i + 1)),
				updatedAt: ago(i + 1),
			}),
		);
		const snooze = {
			snooze: { until: ago(-600), wakeOnActivity: false, at: ago(5) },
		};
		const hidden = [
			row({
				number: 31,
				createdAt: ago(10),
				updatedAt: ago(100),
				hidden: "snoozed",
				annotations: snooze,
			}),
			row({
				number: 32,
				createdAt: ago(60 * 99),
				updatedAt: ago(50),
				hidden: "snoozed",
				annotations: snooze,
			}),
		];
		fakeApi(view({ mine: [...many, ...hidden] }));
		renderWithQuery(<HomePage />);
		await waitFor(() => expect(numbers("Mine")).toHaveLength(20));
		expect(numbers("Mine")[0]).toBe(1);
		const created = screen.getByRole("button", { name: "Sort by Created" });
		await userEvent.click(created);
		await userEvent.click(created);
		// Oldest opened first: the first 20 are #21…#2; #1 (newest) is folded.
		expect(numbers("Mine")).toEqual(
			Array.from({ length: 20 }, (_, i) => 21 - i),
		);
		const mine = within(section("Mine"));
		await userEvent.click(mine.getByRole("button", { name: "show 1 more" }));
		expect(numbers("Mine").at(-1)).toBe(1);
		await userEvent.click(mine.getByRole("button", { name: "2 snoozed" }));
		const hiddenOrder = mine.getAllByTestId("home-row-hidden").map((r) =>
			Number(
				within(r)
					.getByRole("link")
					.textContent?.match(/^#(\d+)/)?.[1],
			),
		);
		// By Created, oldest first (not their Updated order, 32 then 31… nor
		// 31 then 32 by chance: #32 was opened long before #31).
		expect(hiddenOrder).toEqual([32, 31]);
		await userEvent.click(created);
		expect(
			mine.getAllByTestId("home-row-hidden").map((r) =>
				Number(
					within(r)
						.getByRole("link")
						.textContent?.match(/^#(\d+)/)?.[1],
				),
			),
		).toEqual([31, 32]);
	});
});

describe("quick filters: edge cases (fix round 1)", () => {
	it("with no viewer login (logged out), My PRs is off and can't hide every row", async () => {
		fakeApi(
			view(
				{ mine: rows() },
				{ viewer: { login: "", avatarUrl: "" }, viewerError: "logged out" },
			),
		);
		renderWithQuery(<HomePage />);
		await waitFor(() => expect(numbers("Mine")).toHaveLength(3));
		const mine = screen.getByRole("button", { name: "My PRs" });
		expect(mine).toBeDisabled();
		await userEvent.click(mine);
		expect(numbers("Mine")).toHaveLength(3);
		expect(screen.queryByTestId("section-filtered-none")).toBeNull();
	});

	it("while a save still adds a repo, the author list spins, never says none", async () => {
		const put = held();
		const read = held();
		const api = fakeApi(view({}), {
			"GET /api/home/repos/acme/web": async () => {
				await read.gate;
				return repoAnswer(api.state.home, "acme/web");
			},
			"PUT /api/home/view": async (call) => {
				await put.gate;
				return {
					...api.state.home,
					view: {
						name: "My PRs",
						repos: (call.body as { repos: string[] }).repos,
					},
				};
			},
		});
		renderWithQuery(<HomePage />);
		await waitFor(() => within(section("Mine")).getByTestId("section-none"));
		await userEvent.click(
			await screen.findByRole("button", { name: "Edit repos" }),
		);
		const dialog = screen.getByRole("dialog", { name: "My PRs" });
		await userEvent.type(
			within(dialog).getByRole("combobox", { name: "Add a repo" }),
			"acme/web{Enter}",
		);
		await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(
				screen
					.getAllByTestId("view-repo")
					.find((c) => c.textContent === "acme/web"),
			).toHaveAttribute("data-state", "saving"),
		);
		await userEvent.click(screen.getByRole("button", { name: "PRs by…" }));
		const picker = screen.getByRole("dialog", { name: "PRs by" });
		expect(within(picker).getByTestId("authors-loading")).toBeInTheDocument();
		expect(within(picker).queryByTestId("authors-none")).toBeNull();
		put.release();
		read.release();
		await waitFor(() =>
			expect(within(picker).queryByTestId("authors-loading")).toBeNull(),
		);
		expect(within(picker).getByTestId("authors-none")).toHaveTextContent(
			"No authors",
		);
	});
});
