// @vitest-environment jsdom

import { QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HomeRow } from "../../shared/home";
import { newQueryClient } from "../queryClient";
import { pokeExtension } from "../settings/extensionBridge";
import { HomePage } from "./HomePage";
import { HOME_REPOS_KEY, rememberedRepos, rememberRepos } from "./homeApi";
import { HOME_STORAGE_KEY, persistHome } from "./homePersist";
import { Section } from "./Section";
import {
	ago,
	attention,
	fakeApi,
	held,
	holder,
	inOrder,
	person,
	renderWithQuery,
	repoAnswer,
	row,
	shownTooltip,
	view,
} from "./testing";

vi.mock("../settings/extensionBridge", () => ({
	pokeExtension: vi.fn(async () => {}),
}));

afterEach(() => {
	vi.useRealTimers();
	vi.mocked(pokeExtension).mockClear();
	cleanup();
	vi.unstubAllGlobals();
	for (const stop of stops.splice(0)) stop();
	sessionStorage.clear();
});

const stops: (() => void)[] = [];

/**
 * Home in a new page that kept the tab's saved answers, as main.tsx does:
 * restored before it renders, then saved as they change.
 */
async function renderPersisted() {
	const client = newQueryClient();
	stops.push(
		await persistHome(client, { storage: sessionStorage, throttleTime: 0 }),
	);
	return render(
		<QueryClientProvider client={client}>
			<HomePage />
		</QueryClientProvider>,
	);
}

const section = (name: string) =>
	screen.getByRole("region", { name: new RegExp(`^${name}`) });

describe("HomePage", () => {
	it("shows the six sections in order with their labels", async () => {
		fakeApi(view({ mine: [row()] }));
		renderWithQuery(<HomePage />);
		const headings = await screen.findAllByRole("heading", { level: 2 });
		expect(headings.map((h) => h.textContent?.replace(/\d+$/, ""))).toEqual([
			"Your turn",
			"Mine",
			"Reviewing",
			"Up for grabs",
			"Other open",
			"Recently closed",
		]);
	});

	it("folds a section past 20 rows behind 'show N more', never changing its count", async () => {
		const rows = Array.from({ length: 25 }, (_, i) =>
			row({ number: i + 1, title: `PR ${i + 1}` }),
		);
		fakeApi(view({ other: rows }));
		renderWithQuery(<HomePage />);
		await screen.findByText("PR 25");
		const other = section("Other open");
		expect(within(other).getAllByTestId("home-row")).toHaveLength(20);
		expect(within(other).getByRole("heading")).toHaveTextContent("25");
		await userEvent.click(
			within(other).getByRole("button", { name: "show 5 more" }),
		);
		expect(within(other).getAllByTestId("home-row")).toHaveLength(25);
		expect(within(other).getByRole("heading")).toHaveTextContent("25");
	});

	it("keeps hidden rows behind a footer that counts them and reveals them in place", async () => {
		const until = new Date(Date.now() + 2 * 86_400_000).toISOString();
		fakeApi(
			view({
				mine: inOrder([
					row({ number: 1, title: "Visible" }),
					row({
						number: 2,
						title: "Snoozed one",
						hidden: "snoozed",
						annotations: {
							snooze: { until, wakeOnActivity: true, at: ago(10) },
						},
					}),
					row({
						number: 3,
						title: "Snoozed two",
						hidden: "snoozed",
						annotations: {
							snooze: { until, wakeOnActivity: false, at: ago(10) },
						},
					}),
				]),
				reviewing: [
					row({
						number: 5,
						title: "Snoozed alone",
						hidden: "snoozed",
						annotations: {
							snooze: { until, wakeOnActivity: false, at: ago(10) },
						},
					}),
				],
			}),
		);
		renderWithQuery(<HomePage />);
		await screen.findByText("Visible");
		const mine = section("Mine");
		expect(within(mine).getByRole("heading")).toHaveTextContent("1");
		expect(screen.queryByText("Snoozed one")).toBeNull();
		const foot = within(mine).getByRole("button", { name: "2 snoozed" });
		expect(foot).toHaveAttribute("aria-expanded", "false");
		within(section("Reviewing")).getByRole("button", { name: "1 snoozed" });

		await userEvent.click(foot);
		expect(foot).toHaveAttribute("aria-expanded", "true");
		const hidden = within(mine).getAllByTestId("home-row-hidden");
		expect(hidden).toHaveLength(2);
		const [s1, s2] = hidden as [HTMLElement, HTMLElement];
		expect(
			within(s1).getByRole("img", {
				name: /^Snoozed until .*, or sooner on activity$/,
			}),
		).toBeInTheDocument();
		expect(
			within(s2).getByRole("img", {
				name: /^Snoozed until \d{4}(?!.*activity)/,
			}),
		).toBeInTheDocument();
		for (const h of hidden) {
			within(h).getByRole("button", { name: "Wake up" });
		}
	});

	it("shows a row's repo, number, title, pills, status icons, turn and age", async () => {
		fakeApi(
			view({
				reviewing: [
					row({
						number: 4835,
						title: "Rate-limit gh polling",
						draft: true,
						annotations: { note: "awaiting Tomer's decision" },
						checks: "passing",
						decision: "changes-requested",
						unresolvedThreads: 2,
						attention: attention([holder("noa"), holder("dan")]),
						people: { dan: person("dan"), noa: person("noa") },
					}),
				],
			}),
		);
		renderWithQuery(<HomePage />);
		const r = (await screen.findAllByTestId("home-row"))[0] as HTMLElement;
		expect(r).toHaveTextContent("acme/api");
		expect(r).toHaveTextContent("#4835");
		expect(
			within(r).getByRole("link", { name: /Rate-limit gh polling/ }),
		).toHaveAttribute("href", "/pr/acme/api/4835");
		expect(within(r).getByText("Draft")).toBeInTheDocument();
		expect(
			within(r).getByRole("img", { name: "Note: awaiting Tomer's decision" }),
		).toBeInTheDocument();
		for (const name of [
			"Checks passing",
			"Changes requested",
			"2 unresolved threads",
			"Authored by tomer",
		]) {
			expect(within(r).getByRole("img", { name })).toBeInTheDocument();
		}
		const turn = within(r).getByTestId("holders");
		expect(
			within(turn)
				.getAllByRole("img")
				.map((i) => i.getAttribute("aria-label")),
		).toEqual([
			"dan: review requested by tomer",
			"noa: review requested by tomer",
		]);
		expect(within(turn).getByTestId("avatar-dan")).toHaveAttribute(
			"data-me",
			"true",
		);
		expect(within(turn).getByTestId("avatar-noa")).not.toHaveAttribute(
			"data-me",
		);
		expect(r.querySelector("[data-col=updated] time")).toHaveTextContent(
			"1 hour ago",
		);
	});

	it("shows a note on its own line under the title, one line at most, the whole of it in its tooltip", async () => {
		const note = "first line of a long note\nsecond line\nthird";
		fakeApi(
			view({
				other: [row({ title: "Migrate alerts", annotations: { note } })],
			}),
		);
		renderWithQuery(<HomePage />);
		const r = (await screen.findAllByTestId("home-row"))[0] as HTMLElement;
		const shown = within(r).getByTestId("row-note");
		const title = within(r).getByRole("link", { name: /Migrate alerts/ });
		// Not beside the title: on a line of its own, after the title's.
		expect(shown.contains(title)).toBe(false);
		expect(title.parentElement?.contains(shown)).toBe(false);
		expect(
			title.compareDocumentPosition(shown) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
		expect(shown).toHaveClass("truncate");
		expect(within(shown).getByRole("img")).toHaveAccessibleName(
			`Note: ${note}`,
		);
		within(shown).getByRole("img").focus();
		const tip = await shownTooltip();
		expect(tip.textContent).toBe(`Note: ${note}`);
		// Its lines kept, not run together.
		expect(tip.querySelector(".whitespace-pre-line")).not.toBeNull();
	});

	it("shows every title in full, wrapping inside the row, a long word too", async () => {
		const long = `Refactor ${"configurationloader".repeat(6)} and more words after it`;
		fakeApi(view({ other: [row({ number: 7, title: long })] }));
		renderWithQuery(<HomePage />);
		const link = await screen.findByRole("link", { name: new RegExp(long) });
		// jsdom has no layout (the e2e measures): never cut, always wrapping.
		expect(link).toHaveTextContent(long);
		expect(link).not.toHaveClass("truncate");
		expect(link).toHaveClass("[overflow-wrap:anywhere]");
		expect(link.parentElement).not.toHaveClass("truncate");
	});

	it("names the row's columns in one header, aligned with them on wide screens", async () => {
		fakeApi(
			view({
				reviewing: [
					row({
						number: 3,
						attention: attention([holder("noa")]),
						reviews: [
							{
								id: "R1",
								label: "head",
								pinnedHead: null,
								coverage: { done: 1, total: 2, unit: "lines" },
								lastActedAt: ago(5),
								headMoved: false,
							},
						],
					}),
				],
				other: [row({ number: 4 })],
			}),
		);
		renderWithQuery(<HomePage />);
		await screen.findByText("#3");
		const headers = screen.getAllByTestId("home-columns");
		expect(headers).toHaveLength(1);
		const header = headers[0] as HTMLElement;
		// Only where the rows are columns (lg up); a phone's stacked rows have none.
		expect(header).toHaveClass("hidden", "lg:block");
		const cols = [...header.querySelectorAll<HTMLElement>("[data-col]")];
		expect(cols.map((c) => c.textContent)).toEqual([
			"Repo",
			"Pull request",
			"Status",
			"Turn",
			"Reviewed",
			"Created",
			"Updated",
			// Its name is its icon's: the column is an icon wide.
			"",
		]);
		const width = (el: Element) =>
			[...el.classList].filter((c) => /^lg:(w-|flex-1)/.test(c)).join(" ");
		for (const r of screen.getAllByTestId("home-row")) {
			for (const col of cols) {
				const cell = r.querySelector(`[data-col="${col.dataset.col}"]`);
				expect(cell, col.dataset.col).not.toBeNull();
				expect(width(cell as Element), col.dataset.col).toBe(width(col));
				expect(width(col)).not.toBe("");
			}
		}
	});

	it("shows the author on Mine too (before the title, CAR-453); an untaken PR shows its author holding the turn", async () => {
		fakeApi(
			view({
				mine: [row({ title: "Mine", author: person("dan") })],
				grabs: [
					row({
						number: 2,
						title: "Free",
						attention: attention([holder("tomer", "request-review", "", null)]),
					}),
				],
			}),
		);
		renderWithQuery(<HomePage />);
		await screen.findByText("Free");
		within(section("Mine")).getByRole("img", { name: "Authored by dan" });
		expect(
			within(section("Up for grabs")).getByRole("img", {
				name: "tomer: request review",
			}),
		).toBeInTheDocument();
	});

	it("shows a started review's coverage next to the age, and opens that review", async () => {
		fakeApi(
			view({
				reviewing: [
					row({
						reviews: [
							{
								id: "01REV",
								label: "head",
								pinnedHead: null,
								coverage: { done: 37, total: 120, unit: "lines" },
								lastActedAt: ago(5),
								headMoved: false,
							},
						],
					}),
				],
			}),
		);
		renderWithQuery(<HomePage />);
		const r = (await screen.findAllByTestId("home-row"))[0] as HTMLElement;
		expect(
			within(r).getByRole("img", { name: "37 of 120 lines reviewed" }),
		).toHaveTextContent("37 / 120");
		expect(r.querySelector("[data-col=updated] time")).toHaveTextContent(
			"1 hour ago",
		);
		expect(within(r).getByRole("link", { name: /A change/ })).toHaveAttribute(
			"href",
			"/r/01REV",
		);
		expect(within(r).queryAllByTestId("home-subrow")).toHaveLength(0);
	});

	it("shows a started review it couldn't count as not counted: an icon, never 0 / 0 (CAR-336)", async () => {
		fakeApi(
			view({
				reviewing: [
					row({
						reviews: [
							{
								id: "01REV",
								label: "head",
								pinnedHead: null,
								coverage: null,
								lastActedAt: ago(5),
								headMoved: false,
							},
						],
					}),
				],
			}),
		);
		renderWithQuery(<HomePage />);
		const r = (await screen.findAllByTestId("home-row"))[0] as HTMLElement;
		const sign = within(r).getByRole("img", { name: "Coverage not counted" });
		expect(sign).toHaveAttribute("tabindex", "0");
		expect(r).not.toHaveTextContent(/\d+ \/ \d+/);
		expect(within(r).queryByRole("img", { name: /reviewed$/ })).toBeNull();
		expect(within(r).queryByRole("status")).toBeNull();
		expect(r.querySelector("[aria-busy='true']")).toBeNull();
	});

	it("lists several started reviews as sub-rows, newest activity first", async () => {
		fakeApi(
			view({
				mine: [
					row({
						author: person("dan"),
						reviews: [
							{
								id: "OLD",
								label: "abc1234",
								pinnedHead: "abc1234".padEnd(40, "0"),
								coverage: { done: 3, total: 10, unit: "files" },
								lastActedAt: ago(300),
								headMoved: false,
							},
							{
								id: "NEW",
								label: "head",
								pinnedHead: null,
								coverage: { done: 10, total: 10, unit: "files" },
								lastActedAt: ago(2),
								headMoved: false,
							},
						],
					}),
				],
			}),
		);
		renderWithQuery(<HomePage />);
		const subs = await screen.findAllByTestId("home-subrow");
		expect(
			subs.map((s) => within(s).getByRole("link").getAttribute("href")),
		).toEqual(["/r/NEW", "/r/OLD"]);
		expect(subs[0]).toHaveTextContent("head");
		expect(
			within(subs[1] as HTMLElement).getByRole("img", {
				name: "Pinned head abc1234",
			}),
		).toBeInTheDocument();
		expect(
			within(subs[1] as HTMLElement).getByRole("img", {
				name: "3 of 10 files reviewed",
			}),
		).toBeInTheDocument();
		// The PR row opens the plain review.
		const r = screen.getAllByTestId("home-row")[0] as HTMLElement;
		expect(within(r).getAllByRole("link")[0]).toHaveAttribute("href", "/r/NEW");
	});

	it("opens a merged or closed PR's review from its row, never GitHub (CAR-527)", async () => {
		fakeApi(
			view({
				closed: [
					row({ title: "Gone in", state: "MERGED", closedAt: ago(60) }),
					row({
						number: 2,
						title: "Dropped",
						state: "CLOSED",
						closedAt: ago(60),
					}),
				],
			}),
		);
		renderWithQuery(<HomePage />);
		const merged = await screen.findByRole("link", { name: /Gone in/ });
		expect(merged).toHaveAttribute("href", "/pr/acme/api/1");
		expect(merged).not.toHaveAttribute("target");
		expect(screen.getByRole("link", { name: /Dropped/ })).toHaveAttribute(
			"href",
			"/pr/acme/api/2",
		);
		const closed = section("Recently closed");
		within(closed).getByRole("img", { name: "Merged" });
		within(closed).getByRole("img", { name: "Closed" });
	});

	it("marks a row that woke in the last day", async () => {
		fakeApi(view({ mine: [row({ woke: { at: ago(30), by: "activity" } })] }));
		renderWithQuery(<HomePage />);
		expect(
			await screen.findByRole("img", { name: "Woke: activity" }),
		).toBeInTheDocument();
	});

	it("shows the oldest repo read, in warn with the reasons when one failed", async () => {
		fakeApi(
			view(
				{ mine: [row()] },
				{
					repos: {
						"acme/api": { refreshedAt: ago(0.2) },
						"acme/console": {
							refreshedAt: ago(5),
							error: "Rate limited by GitHub",
							failures: 1,
						},
					},
				},
			),
		);
		renderWithQuery(<HomePage />);
		const status = await screen.findByTestId("refresh-status");
		await waitFor(() => expect(status).toHaveClass("text-warn"));
		within(status).getByRole("img", {
			name: "Refresh failed: acme/console: Rate limited by GitHub",
		});
		expect(status.querySelector("time")).toHaveTextContent("5 minutes ago");
		// The rows stay.
		expect(screen.getByText("A change")).toBeInTheDocument();
	});

	it("shows the config's problems", async () => {
		fakeApi(
			view(
				{},
				{ configProblems: ['views[0].repos: "nope" is not owner/repo'] },
			),
		);
		renderWithQuery(<HomePage />);
		expect(await screen.findByRole("alert")).toHaveTextContent(
			'"nope" is not owner/repo',
		);
	});

	it("offers to add repos to an empty view", async () => {
		fakeApi(view({}, { view: { name: "My PRs", repos: [] } }));
		renderWithQuery(<HomePage />);
		await userEvent.click(
			await screen.findByRole("button", { name: "Add repos" }),
		);
		expect(screen.getByRole("dialog", { name: "My PRs" })).toBeInTheDocument();
	});

	it("lets a phone row's second line wrap, even the worst case", async () => {
		const until = new Date(Date.now() + 3 * 86_400_000).toISOString();
		const busy = row({
			number: 4835,
			title: "Rate-limit gh polling per repo",
			checks: "running",
			decision: "changes-requested",
			unresolvedThreads: 12,
			attention: attention([
				holder("dan"),
				holder("noa"),
				holder("ido"),
				holder("someone-with-a-long-login"),
			]),
			people: { dan: person("dan"), noa: person("noa"), ido: person("ido") },
			reviews: [
				{
					id: "R1",
					label: "head",
					pinnedHead: null,
					coverage: { done: 1037, total: 12120, unit: "lines" },
					lastActedAt: ago(5),
					headMoved: false,
				},
			],
		});
		const hidden = row({
			number: 9,
			hidden: "snoozed",
			annotations: { snooze: { until, wakeOnActivity: true, at: ago(9) } },
		});
		fakeApi(view({ reviewing: [busy, hidden] }));
		renderWithQuery(<HomePage />);
		await screen.findByText("Rate-limit gh polling per repo");
		await userEvent.click(screen.getByRole("button", { name: "1 snoozed" }));
		// jsdom has no layout: the 360px check is the e2e's. Here, every row's
		// meta line may wrap until the row is columns (nowrap only from lg up).
		for (const r of [
			screen.getByTestId("home-row"),
			screen.getByTestId("home-row-hidden"),
		]) {
			const meta = within(r).getByTestId("row-meta");
			expect(meta).toHaveClass("flex-wrap", "lg:flex-nowrap");
			expect(meta).not.toHaveClass("flex-nowrap");
		}
	});

	it("counts a hidden row of an unknown kind in the footer, with Wake up", async () => {
		fakeApi(
			view({
				other: inOrder([
					row({ number: 1, title: "Muted", hidden: "muted" as "snoozed" }),
					row({ number: 2, title: "Snoozed, no date", hidden: "snoozed" }),
				]),
			}),
		);
		renderWithQuery(<HomePage />);
		const foot = await screen.findByRole("button", {
			name: "1 snoozed · 1 hidden",
		});
		await userEvent.click(foot);
		const hidden = screen.getAllByTestId("home-row-hidden");
		expect(hidden.map((h) => h.textContent)).toEqual([
			expect.stringContaining("Muted"),
			expect.stringContaining("Snoozed, no date"),
		]);
		for (const h of hidden) within(h).getByRole("button", { name: "Wake up" });
	});

	it("shows the fold and the hidden footer together", async () => {
		const rows = inOrder([
			...Array.from({ length: 22 }, (_, i) =>
				row({ number: i + 1, title: `PR ${i + 1}` }),
			),
			row({ number: 99, title: "Away", hidden: "snoozed" }),
		]);
		fakeApi(view({ other: rows }));
		renderWithQuery(<HomePage />);
		await screen.findByText("PR 1");
		const other = section("Other open");
		expect(within(other).getByRole("heading")).toHaveTextContent("22");
		within(other).getByRole("button", { name: "show 2 more" });
		await userEvent.click(
			within(other).getByRole("button", { name: "1 snoozed" }),
		);
		expect(within(other).getAllByTestId("home-row")).toHaveLength(20);
		within(other).getByText("Away");
	});

	it("opens the reason badge's tooltip on keyboard focus", async () => {
		const until = new Date(Date.now() + 9 * 86_400_000).toISOString();
		fakeApi(
			view({
				mine: [
					row({
						woke: { at: ago(30), by: "time" },
					}),
					row({
						number: 2,
						hidden: "snoozed",
						annotations: {
							snooze: { until, wakeOnActivity: false, at: ago(9) },
						},
					}),
				],
			}),
		);
		renderWithQuery(<HomePage />);
		const woke = await screen.findByRole("img", { name: "Woke: time" });
		expect(woke).toHaveAttribute("tabindex", "0");
		await userEvent.click(screen.getByRole("button", { name: "1 snoozed" }));
		const badge = screen.getByRole("img", { name: /^Snoozed until/ });
		expect(badge).toHaveAttribute("tabindex", "0");
		act(() => badge.focus());
		expect(await shownTooltip()).toHaveTextContent(/^Snoozed until \d{4}/);
	});

	it("the logo link has a Home tooltip", async () => {
		fakeApi(view({ grabs: [row()] }));
		renderWithQuery(<HomePage />);
		const logo = screen.getByRole("link", { name: "Home" });
		await userEvent.hover(logo);
		expect(await shownTooltip()).toHaveTextContent("Home");
	});

	it("flags a review whose PR got new commits, on the row or its sub-row", async () => {
		const review = (id: string, headMoved: boolean, minutes: number) => ({
			id,
			label: id === "P" ? "abc1234" : "head",
			pinnedHead: id === "P" ? "abc1234".padEnd(40, "0") : null,
			coverage: { done: 1, total: 4, unit: "lines" as const },
			lastActedAt: ago(minutes),
			headMoved,
		});
		fakeApi(
			view({
				reviewing: inOrder([
					row({ number: 1, title: "One", reviews: [review("A", true, 5)] }),
					row({
						number: 2,
						title: "Two",
						reviews: [review("B", false, 5), review("P", true, 50)],
					}),
				]),
			}),
		);
		renderWithQuery(<HomePage />);
		await screen.findByText("One");
		const [one, two] = screen.getAllByTestId("home-row") as [
			HTMLElement,
			HTMLElement,
		];
		within(one).getByRole("img", { name: "New commits since your review" });
		expect(
			within(two).queryByRole("img", { name: "New commits since your review" }),
		).toBeNull();
		const [b, p] = screen.getAllByTestId("home-subrow") as [
			HTMLElement,
			HTMLElement,
		];
		expect(
			within(b).queryByRole("img", { name: "New commits since your review" }),
		).toBeNull();
		within(p).getByRole("img", { name: "New commits since your review" });
	});

	it("Your turn lists the viewer's rows first with their author first (CAR-453)", async () => {
		fakeApi(
			view({
				turn: inOrder([
					row({
						number: 1,
						title: "My own",
						author: person("dan"),
						attention: attention([holder("dan", "changes-requested", "noa")], {
							author: "dan",
						}),
					}),
					row({
						number: 2,
						title: "Asked of me",
						attention: attention([holder("dan")]),
					}),
				]),
				mine: [row({ number: 3, title: "Later", author: person("dan") })],
			}),
		);
		renderWithQuery(<HomePage />);
		await screen.findByText("My own");
		const regions = screen.getAllByRole("region");
		expect(regions[0]).toHaveAccessibleName(/^Your turn/);
		const turn = section("Your turn");
		expect(within(turn).getByRole("heading")).toHaveTextContent("2");
		const [own, asked] = within(turn).getAllByTestId("home-row") as [
			HTMLElement,
			HTMLElement,
		];
		// The author before the title, ringed for the viewer, in every
		// section (no "Your PR"/"Reviewing" icon any more).
		const author = within(own).getByRole("img", { name: "Authored by dan" });
		expect(author.querySelector("[data-me]")).not.toBeNull();
		// Focusable: a tap opens its tooltip too.
		expect(author).toHaveAttribute("tabindex", "0");
		await userEvent.hover(author);
		expect(await shownTooltip()).toHaveTextContent("Authored by dan");
		within(asked).getByRole("img", { name: "Authored by tomer" });
		within(section("Mine")).getByRole("img", { name: "Authored by dan" });
		expect(screen.queryByTestId("row-role")).toBeNull();
	});

	it("a row's holders show where the Turn cell was", async () => {
		fakeApi(
			view({
				reviewing: [
					row({
						title: "Busy",
						attention: attention([
							holder("noa", "rerequested", "tomer", 2 * 24 * 60),
							holder("dan"),
							holder("acme/backend", "pending", "", null, true),
							holder("ido"),
							holder("eve"),
						]),
						people: { noa: person("noa"), dan: person("dan") },
					}),
				],
			}),
		);
		renderWithQuery(<HomePage />);
		await screen.findByText("Busy");
		const cell = screen
			.getByTestId("home-row")
			.querySelector('[data-col="turn"]') as HTMLElement;
		const avatars = within(cell).getByTestId("holders");
		// The viewer first and ringed; three, then +N.
		expect(
			within(avatars)
				.getAllByRole("img")
				.map((i) => i.getAttribute("aria-label")),
		).toEqual([
			"dan: review requested by tomer",
			"noa: review re-requested by tomer",
			"acme/backend: review requested",
			"2 more: ido: review requested by tomer, eve: review requested by tomer",
		]);
		expect(within(avatars).getByText("+2")).toBeInTheDocument();
		const noa = within(avatars).getByRole("img", {
			name: "noa: review re-requested by tomer",
		});
		await userEvent.hover(noa);
		expect(await shownTooltip()).toHaveTextContent(
			/^noa · review re-requested by tomer · 2 days ago/,
		);
	});

	it("an open row whose set came empty still names its author, never nobody", async () => {
		fakeApi(
			view({
				other: [
					row({ title: "Odd", attention: attention([]) }),
					row({
						number: 2,
						title: "Gone",
						state: "MERGED",
						attention: attention([], { state: "MERGED" }),
					}),
				],
			}),
		);
		renderWithQuery(<HomePage />);
		await screen.findByText("Odd");
		const rowNamed = (title: string) =>
			screen
				.getAllByTestId("home-row")
				.find((r) => r.textContent?.includes(title)) as HTMLElement;
		const odd = rowNamed("Odd");
		const gone = rowNamed("Gone");
		within(odd).getByRole("img", { name: "tomer: nobody else" });
		expect(within(gone).queryByTestId("holders")).toBeNull();
	});

	it("a login or reason from GitHub reaches the page as text, never as HTML", async () => {
		const evil = '<img src=x onerror="alert(1)">';
		fakeApi(
			view({
				reviewing: [
					row({
						title: "Evil",
						attention: attention([holder(evil, "commented", evil)]),
					}),
				],
			}),
		);
		renderWithQuery(<HomePage />);
		await screen.findByText("Evil");
		const holderImg = screen.getByRole("img", {
			name: `${evil}: ${evil} commented`,
		});
		await userEvent.hover(holderImg);
		const tip = await shownTooltip();
		expect(tip).toHaveTextContent(`${evil} · ${evil} commented`);
		expect(document.querySelector('img[src="x"]')).toBeNull();
		expect(document.querySelector("[onerror]")).toBeNull();
	});

	it("while a repo loads, its rows' holder slots show a spinner, not an empty set", async () => {
		// An answer from before the set (a server not yet updated), shown
		// while the repo is read again: its holders aren't known yet.
		const old = row({ title: "Old shape" }) as Partial<HomeRow>;
		delete old.attention;
		const first = view({ reviewing: [old as HomeRow] });
		const api = fakeApi(first);
		const { client } = renderWithQuery(<HomePage />);
		await screen.findByText("Old shape");
		const slot = screen.getByTestId("holders-loading");
		expect(slot.parentElement).toHaveAttribute("aria-busy", "true");
		expect(slot).toHaveAccessibleName("Loading turn");
		expect(screen.queryByTestId("holders")).toBeNull();
		// The read again, held: still a spinner.
		const gate = held();
		const base = api.fetch.getMockImplementation();
		if (!base) throw new Error("no fetch");
		let asked = 0;
		api.fetch.mockImplementation(async (input: string, init) => {
			if (input.startsWith("/api/home/repos/acme/api")) {
				asked++;
				await gate.gate;
			}
			return base(input, init);
		});
		api.state.home = view({
			reviewing: [
				row({ title: "Old shape", attention: attention([holder("noa")]) }),
			],
		});
		void client.invalidateQueries({ queryKey: ["home", "repo"] });
		await waitFor(() => expect(asked).toBeGreaterThan(0));
		expect(screen.getByTestId("holders-loading")).toBeInTheDocument();
		expect(screen.queryByTestId("holders")).toBeNull();
		gate.release();
		expect(
			await screen.findByRole("img", {
				name: "noa: review requested by tomer",
			}),
		).toBeInTheDocument();
		expect(screen.queryByTestId("holders-loading")).toBeNull();
	});

	it("a snoozed row in Your turn folds and the section's footer counts it", async () => {
		const until = new Date(Date.now() + 86_400_000).toISOString();
		fakeApi(
			view({
				turn: inOrder([
					row({
						number: 1,
						title: "Now",
						attention: attention([holder("dan")]),
					}),
					row({
						number: 2,
						title: "Later",
						hidden: "snoozed",
						attention: attention([holder("dan")]),
						annotations: {
							snooze: { until, wakeOnActivity: true, at: ago(5) },
						},
					}),
				]),
			}),
		);
		renderWithQuery(<HomePage />);
		await screen.findByText("Now");
		const turn = section("Your turn");
		expect(within(turn).getByRole("heading")).toHaveTextContent("1");
		expect(within(turn).queryByText("Later")).toBeNull();
		await userEvent.click(
			within(turn).getByRole("button", { name: "1 snoozed" }),
		);
		within(turn).getByText("Later");
	});

	it("back on Home, the last visit's rows show at once while they're read again; the answer replaces them in place", async () => {
		const first = view({ mine: [row({ title: "Old title" })] });
		fakeApi(first);
		await renderPersisted();
		await screen.findByText("Old title");
		await waitFor(() =>
			expect(screen.queryByRole("status", { name: "Loading" })).toBeNull(),
		);
		// Saved for the tab, as answers come.
		await waitFor(() =>
			expect(sessionStorage.getItem(HOME_STORAGE_KEY)).toContain("Old title"),
		);
		cleanup();

		// A new page: every read held.
		const gate = held();
		const next = view({ mine: [row({ title: "New title" })] });
		const { calls } = fakeApi(next, {
			"GET /api/home": async () => {
				await gate.gate;
				const { sections: _, repos: __, ...rest } = next;
				return rest;
			},
			"GET /api/home/repos/acme/api": async () => {
				await gate.gate;
				return repoAnswer(next, "acme/api");
			},
			"GET /api/home/repos/acme/console": async () => {
				await gate.gate;
				return repoAnswer(next, "acme/console");
			},
		});
		await renderPersisted();
		// At once: the rows, their counts, the busy spinner; no section waits.
		expect(screen.getByText("Old title")).toBeInTheDocument();
		expect(within(section("Mine")).getByRole("heading")).toHaveTextContent("1");
		expect(screen.queryAllByRole("img", { name: "Loading" })).toHaveLength(0);
		expect(screen.getByRole("status", { name: "Loading" })).toBeInTheDocument();
		// Every read asked again, though younger than its stale time.
		await waitFor(() =>
			expect(calls.map((c) => c.url).sort()).toEqual([
				"/api/home",
				// Restored whole lists: only whole answers replace them (CAR-290).
				"/api/home/repos/acme/api?whole=1",
				"/api/home/repos/acme/console?whole=1",
				"/api/home/triage",
			]),
		);
		act(() => gate.release());
		await screen.findByText("New title");
		expect(screen.queryByText("Old title")).toBeNull();
		await waitFor(() =>
			expect(screen.queryByRole("status", { name: "Loading" })).toBeNull(),
		);
	});

	it("a new load asks the repos it saw last alongside the view, not after it; each keeps its skeleton until its rows come (CAR-462)", async () => {
		const home = view({
			mine: [row({ title: "Api row" })],
			reviewing: [row({ repo: "console", number: 2, title: "Console row" })],
		});
		const viewGate = held();
		const apiGate = held();
		const { calls } = fakeApi(home, {
			"GET /api/home": async () => {
				await viewGate.gate;
				const { sections: _, repos: __, ...rest } = home;
				return rest;
			},
			"GET /api/home/repos/acme/api": async () => {
				await apiGate.gate;
				return repoAnswer(home, "acme/api");
			},
		});
		rememberRepos(["acme/api", "acme/console"], 2);
		renderWithQuery(<HomePage />);
		// The view is held: both repos are asked all the same, the view first
		// (in the order sent, unsorted).
		await waitFor(() =>
			expect(calls.map((c) => c.url)).toEqual([
				"/api/home",
				"/api/home/repos/acme/api",
				"/api/home/repos/acme/console",
			]),
		);
		// Skeletons, never an empty section or a 0 count.
		expect(screen.getAllByTestId("row-skeleton").length).toBeGreaterThan(0);
		expect(screen.queryByText("Console row")).toBeNull();
		expect(within(section("Mine")).getByRole("heading")).not.toHaveTextContent(
			"0",
		);
		act(() => viewGate.release());
		// The view in, api's rows still held: still loading, the spinner on.
		expect(
			await screen.findByRole("status", { name: "Loading" }),
		).toBeInTheDocument();
		expect(screen.getAllByTestId("row-skeleton").length).toBeGreaterThan(0);
		expect(screen.queryByText("Api row")).toBeNull();
		act(() => apiGate.release());
		await screen.findByText("Api row");
		await screen.findByText("Console row");
		await waitFor(() =>
			expect(screen.queryAllByTestId("row-skeleton")).toHaveLength(0),
		);
		// Each repo asked once: the queries joined the early asks.
		expect(
			calls.filter((c) => c.url.startsWith("/api/home/repos/")).length,
		).toBe(2);
	});

	it("a repo folded for another login than the view's has the view asked again at once, not on its next minute (CAR-462)", async () => {
		// gh switched from dan to eve: the view answered from the login it
		// knew, the repo's rows were folded for the current one.
		const home = view(
			{ mine: [row({ title: "Api row" })] },
			{ repos: { "acme/api": { viewer: "eve" } } },
		);
		let views = 0;
		const { calls } = fakeApi(home, {
			"GET /api/home": () => {
				views++;
				const { sections: _, repos: __, ...rest } = home;
				return { ...rest, viewer: person(views === 1 ? "dan" : "eve") };
			},
		});
		const { client } = renderWithQuery(<HomePage />);
		await screen.findByText("Api row");
		await waitFor(() =>
			expect(
				client.getQueryData<{ viewer: { login: string } }>(["home", "view"])
					?.viewer.login,
			).toBe("eve"),
		);
		// Asked once more, not again and again.
		await waitFor(() => expect(views).toBe(2));
		expect(calls.filter((c) => c.url === "/api/home")).toHaveLength(2);
	});

	it("asks at most five remembered repos early, after the view (CAR-462)", async () => {
		const viewGate = held();
		const home = view({ mine: [row({ title: "Api row" })] });
		const { calls } = fakeApi(home, {
			"GET /api/home": async () => {
				await viewGate.gate;
				const { sections: _, repos: __, ...rest } = home;
				return rest;
			},
		});
		const many = ["a", "b", "c", "d", "e", "f", "g"].map((r) => `acme/${r}`);
		rememberRepos(many, 2);
		renderWithQuery(<HomePage />);
		await waitFor(() => expect(calls).toHaveLength(6));
		expect(calls.map((c) => c.url)).toEqual([
			"/api/home",
			...many.slice(0, 5).map((r) => `/api/home/repos/${r}`),
		]);
		act(() => viewGate.release());
		await screen.findByText("Api row");
		expect(calls.map((c) => c.url).filter((u) => u.endsWith("/f"))).toEqual([]);
	});

	it("a load with no repos remembered (or a bad entry) waits for the view, then remembers its repos", async () => {
		const viewGate = held();
		const home = view({ mine: [row({ title: "Api row" })] });
		const { calls } = fakeApi(home, {
			"GET /api/home": async () => {
				await viewGate.gate;
				const { sections: _, repos: __, ...rest } = home;
				return rest;
			},
		});
		localStorage.setItem(HOME_REPOS_KEY, '{"repos":["../evil"]}');
		expect(rememberedRepos()).toBe(null);
		for (const dots of ["acme/..", "acme/."]) {
			localStorage.setItem(HOME_REPOS_KEY, JSON.stringify({ repos: [dots] }));
			expect(rememberedRepos()).toBe(null);
		}
		renderWithQuery(<HomePage />);
		await waitFor(() => expect(calls.map((c) => c.url)).toEqual(["/api/home"]));
		act(() => viewGate.release());
		await screen.findByText("Api row");
		expect(rememberedRepos()).toEqual({
			repos: ["acme/api", "acme/console"],
			minutes: 2,
		});
	});

	it("back on Home, a failed re-read keeps the saved rows and warns", async () => {
		fakeApi(view({ mine: [row({ title: "Saved row" })] }));
		await renderPersisted();
		await screen.findByText("Saved row");
		await waitFor(() =>
			expect(sessionStorage.getItem(HOME_STORAGE_KEY)).toContain("Saved row"),
		);
		cleanup();

		fakeApi(view(), {
			"GET /api/home/repos/acme/api": () =>
				new Response(JSON.stringify({ error: "gh is down" }), {
					status: 502,
				}),
		});
		await renderPersisted();
		expect(screen.getByText("Saved row")).toBeInTheDocument();
		const status = screen.getByTestId("refresh-status");
		await waitFor(() =>
			within(status).getByRole("img", {
				name: "Refresh failed: acme/api: gh is down",
			}),
		);
		expect(screen.getByText("Saved row")).toBeInTheDocument();
	});

	it("a first open with nothing saved shows the sections loading, never empty", async () => {
		const gate = held();
		const home = view({ mine: [row({ title: "Only" })] });
		fakeApi(home, {
			"GET /api/home/repos/acme/api": async () => {
				await gate.gate;
				return repoAnswer(home, "acme/api");
			},
		});
		renderWithQuery(<HomePage />);
		// The view is in, a repo's rows aren't.
		await screen.findByRole("heading", { name: "My PRs" });
		const mine = section("Mine");
		expect(within(mine).getByRole("img", { name: "Loading" })).toBeVisible();
		expect(within(mine).queryByTestId("section-none")).toBeNull();
		act(() => gate.release());
		await screen.findByText("Only");
	});
});

describe("Your turn while loading", () => {
	it("keeps the room of its none, so an empty answer moves nothing below it", () => {
		const { rerender } = render(
			<Section section={{ id: "turn", rows: [] }} viewer="dan" loading />,
		);
		const region = screen.getByRole("region", { name: /^Your turn/ });
		// A spinner for the count, never 0; a bar in none's place, never none.
		within(region).getByRole("img", { name: "Loading" });
		expect(within(region).queryByTestId("section-none")).toBeNull();
		const bar = within(region).getByTestId("row-skeleton");
		// The same text box as none: the same height, whatever it renders.
		expect(bar).toHaveClass("px-1", "text-xs", "italic");
		expect(bar.querySelector(".invisible")).toHaveTextContent("none");
		expect(within(region).queryByRole("list")).toBeNull();
		rerender(<Section section={{ id: "turn", rows: [] }} viewer="dan" />);
		expect(within(region).getByTestId("section-none")).toHaveClass(
			"px-1",
			"text-xs",
			"italic",
		);
		expect(within(region).queryByTestId("row-skeleton")).toBeNull();
	});
});

describe("HomePage tells the extension when your turn changes", () => {
	const ANNOTATE = "POST /api/home/prs/acme/api/7/annotations";
	const turnRow = (number: number, repo = "api") =>
		row({ number, repo, title: `PR ${number}` });
	const settle = async (ms = 1000) => {
		await act(async () => {
			await vi.advanceTimersByTimeAsync(ms);
		});
	};

	it("pokes once, 1 s after every repo answered, and not again for the same set", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		fakeApi(view({ turn: [turnRow(1), turnRow(2, "console")] }));
		renderWithQuery(<HomePage />);
		await screen.findByText("PR 2");
		expect(pokeExtension).not.toHaveBeenCalled();
		await settle();
		expect(pokeExtension).toHaveBeenCalledTimes(1);
		await settle(5000);
		expect(pokeExtension).toHaveBeenCalledTimes(1);
	});

	it("does not poke while a repo is still loading, then pokes with the full set", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const gate = held();
		fakeApi(view({ turn: [turnRow(1), turnRow(2, "console")] }), {
			"GET /api/home/repos/acme/console": async () => {
				await gate.gate;
				return repoAnswer(
					view({ turn: [turnRow(1), turnRow(2, "console")] }),
					"acme/console",
				);
			},
		});
		renderWithQuery(<HomePage />);
		await screen.findByText("PR 1");
		await settle(5000);
		expect(pokeExtension).not.toHaveBeenCalled();
		gate.release();
		await screen.findByText("PR 2");
		await settle();
		expect(pokeExtension).toHaveBeenCalledTimes(1);
	});

	it("counts every repo of the view, not the repo filter's subset", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		fakeApi(view({ turn: [turnRow(1), turnRow(2, "console")] }));
		renderWithQuery(<HomePage repo="acme/api" onRepo={() => {}} />);
		await screen.findByText("PR 1");
		await settle();
		expect(pokeExtension).toHaveBeenCalledTimes(1);
	});

	it("pokes again when a snooze takes a row out of your turn", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const r = row({
			number: 7,
			title: "Seven",
			attention: attention([holder("dan")]),
			people: { dan: person("dan") },
		});
		fakeApi(view({ turn: [r] }), {
			[ANNOTATE]: () => ({
				...r,
				hidden: "snoozed",
				annotations: {
					snooze: { until: ago(-60), wakeOnActivity: true, at: ago(0) },
				},
			}),
		});
		renderWithQuery(<HomePage />);
		await screen.findByText("Seven");
		await settle();
		expect(pokeExtension).toHaveBeenCalledTimes(1);
		await userEvent.click(screen.getByRole("button", { name: "Snooze" }));
		await userEvent.click(
			within(screen.getByRole("dialog", { name: "Snooze" })).getByRole(
				"button",
				{ name: /Tomorrow/ },
			),
		);
		await waitFor(() => expect(screen.queryByText("Seven")).toBeNull());
		await settle();
		expect(pokeExtension).toHaveBeenCalledTimes(2);
	});
});
