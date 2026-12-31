// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import {
	act,
	cleanup,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	byAgent,
	byHand,
	itemId,
	shownAnalysis,
	shownEvidence,
} from "../../../test/triage";
import type {
	ShownAnalysis,
	ShownEvidence,
	TriageView,
} from "../../shared/triage";
import { newQueryClient } from "../queryClient";
import { parseSearch, stringifySearch } from "../search";
import { AnalysisSkeleton } from "./AnalysisSkeleton";
import { EvidenceColumns } from "./EvidenceColumns";
import type { SourceFacts } from "./sourceTarget";
import { undoOffer } from "./undoOffer";
import type { Change, Triage } from "./useTriage";

afterEach(() => {
	cleanup();
	undoOffer.clear();
});

const HEAD = "a".repeat(40);
const NO_FACTS: SourceFacts = {
	checks: undefined,
	threads: undefined,
	artifacts: undefined,
};

function setup(
	analysis: ShownAnalysis,
	opts: { triage?: Partial<Triage> | null; facts?: SourceFacts } = {},
) {
	const edit = vi.fn(async (_: Change) => ({}) as TriageView);
	const decide = vi.fn(async () => ({}) as TriageView);
	const triage = opts.triage === null ? null : { edit, decide, ...opts.triage };
	const client = newQueryClient();
	const root = createRootRoute();
	const view = (a: ShownAnalysis) => (
		<QueryClientProvider client={client}>
			<EvidenceColumns
				analysis={a}
				triage={triage}
				facts={opts.facts ?? NO_FACTS}
			/>
		</QueryClientProvider>
	);
	let set: (next: ShownAnalysis) => void = () => {};
	function Page() {
		const [current, setCurrent] = useState(analysis);
		set = setCurrent;
		return view(current);
	}
	const page = createRoute({
		getParentRoute: () => root,
		path: "/r/$id/overview",
		component: Page,
	});
	const files = createRoute({
		getParentRoute: () => root,
		path: "/r/$id/files",
		component: () => null,
	});
	const details = createRoute({
		getParentRoute: () => root,
		path: "/r/$id/details",
		component: () => null,
	});
	const router = createRouter({
		routeTree: root.addChildren([page, files, details]),
		history: createMemoryHistory({ initialEntries: ["/r/RV1/overview"] }),
		parseSearch,
		stringifySearch,
	});
	render(<RouterProvider router={router} />);
	return {
		edit,
		decide,
		router,
		/** The analysis the server answers after a write. */
		show: async (next: ShownAnalysis) => {
			await act(async () => set(next));
		},
	};
}

const analysis = (
	value: ShownEvidence[],
	safety: ShownEvidence[] = [],
	extra: Partial<ShownAnalysis> = {},
) => shownAnalysis(HEAD, { value, safety, ...extra });

const side = (name: "Valuable" | "Safe") =>
	screen.getByRole("region", { name });
const item = (title: string) => screen.getByRole("listitem", { name: title });

describe("EvidenceColumns", () => {
	it("Valuable and Safe, each item's title one line of plain text with its code in backticks", async () => {
		setup(
			analysis(
				[
					shownEvidence(1, {
						title: byAgent("Drops `2.1%` to <img src=x onerror=alert(1)>"),
					}),
				],
				[shownEvidence(2, { title: byAgent("Safe one") })],
			),
		);
		const valuable = await screen.findByRole("region", { name: "Valuable" });
		expect(within(valuable).getAllByRole("listitem")).toHaveLength(1);
		expect(within(valuable).getByText("2.1%").tagName).toBe("CODE");
		expect(valuable.querySelector("img")).toBeNull();
		expect(valuable).toHaveTextContent("<img src=x onerror=alert(1)>");
		expect(within(side("Safe")).getByText("Safe one")).toBeVisible();
	});

	it("an item with no source carries the yellow flag; one with sources doesn't", async () => {
		setup(
			analysis([
				shownEvidence(1, { title: byAgent("Lonely"), sources: [] }),
				shownEvidence(2, { title: byAgent("Backed") }),
			]),
		);
		await screen.findByText("Lonely");
		expect(within(item("Lonely")).getByText("No source")).toBeVisible();
		expect(within(item("Backed")).queryByText("No source")).toBeNull();
	});

	it("an empty side says Nothing found, the other side still lists", async () => {
		setup(analysis([shownEvidence(1, { title: byAgent("Only") })], []));
		await screen.findByText("Only");
		expect(within(side("Safe")).getByText("Nothing found")).toBeVisible();
		expect(within(side("Valuable")).queryByText("Nothing found")).toBeNull();
	});

	it("details wait behind an expand and are Markdown: no raw HTML, no javascript: link", async () => {
		setup(
			analysis([
				shownEvidence(1, {
					title: byAgent("Item"),
					details: byAgent(
						"Costs **little** <img src=x onerror=alert(1)> [x](javascript:alert(1))",
					),
				}),
			]),
		);
		await screen.findByText("Item");
		expect(screen.queryByText("little")).toBeNull();
		const open = screen.getByRole("button", { name: /^Details of/ });
		expect(open).toHaveAttribute("aria-expanded", "false");
		await userEvent.click(open);
		expect(open).toHaveAttribute("aria-expanded", "true");
		expect(screen.getByText("little").tagName).toBe("STRONG");
		const box = item("Item");
		expect(box.querySelector("img")).toBeNull();
		expect(
			[...box.querySelectorAll("a")].some((a) =>
				a.getAttribute("href")?.startsWith("javascript:"),
			),
		).toBe(false);
	});

	it("an item the page can't edit has no pencil and no Remove", async () => {
		setup(analysis([shownEvidence(1, { title: byAgent("Item") })]), {
			triage: null,
		});
		await screen.findByText("Item");
		expect(screen.queryByRole("button", { name: /^Edit/ })).toBeNull();
		expect(screen.queryByRole("button", { name: /^Remove/ })).toBeNull();
	});
});

describe("sources as chips", () => {
	it("a file's lines: a link to Files changed there, its path encoded, a click navigates", async () => {
		const { router } = setup(
			analysis([
				shownEvidence(1, {
					title: byAgent("Tested"),
					sources: [{ file: "src/a b/x?y#z&q.test.ts", range: [12, 58] }],
				}),
			]),
		);
		const chip = await screen.findByRole("link", {
			name: /x\?y#z&q\.test\.ts:12–58/,
		});
		const href = chip.getAttribute("href") ?? "";
		expect(href).toContain("/r/RV1/files?");
		expect(href).not.toContain("#z");
		expect(new URL(href, "http://x").searchParams.get("path")).toBe(
			"src/a b/x?y#z&q.test.ts",
		);
		await userEvent.click(chip);
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/r/RV1/files"),
		);
		expect(router.state.location.search).toMatchObject({
			path: "src/a b/x?y#z&q.test.ts",
			line: "12",
			end: "58",
		});
	});

	it("of an earlier push: at its patch set when it is one, else marked", async () => {
		setup(
			analysis(
				[
					shownEvidence(1, {
						title: byAgent("Old"),
						sources: [{ file: "a.ts", range: [1, 3] }],
					}),
				],
				[],
				{ older: true, patchset: 2 },
			),
		);
		const chip = await screen.findByRole("link", { name: /a\.ts:1–3/ });
		expect(chip.getAttribute("href")).toContain("ps=2");
		cleanup();
		setup(
			analysis(
				[
					shownEvidence(1, {
						title: byAgent("Old"),
						sources: [{ file: "a.ts", range: [1, 3] }],
					}),
				],
				[],
				{ older: true, patchset: null },
			),
		);
		const plain = await screen.findByRole("link", { name: /a\.ts:1–3/ });
		expect(plain.getAttribute("href")).not.toContain("ps=");
		expect(within(item("Old")).getByText("Older push")).toBeVisible();
	});

	it("an artifact opens in Files changed under Review Artifacts; an image shows its thumbnail", async () => {
		const { router } = setup(
			analysis([
				shownEvidence(1, {
					title: byAgent("Fewer failures"),
					sources: [{ artifact: "perf/failure-rate.png" }],
				}),
			]),
			{
				facts: {
					...NO_FACTS,
					artifacts: {
						revision: "rev1",
						files: [
							{
								index: 1_000_001,
								path: "Review Artifacts/perf/failure-rate.png",
								artifact: {
									path: "perf/failure-rate.png",
									before: null,
									after: { side: "head" },
								},
							},
						] as never,
					},
				},
			},
		);
		const chip = await screen.findByRole("link", { name: /failure-rate\.png/ });
		const thumb = within(item("Fewer failures")).getByRole("img", {
			name: /failure-rate\.png/,
		});
		expect(thumb.getAttribute("src")).toContain("/blob?");
		await userEvent.click(chip);
		await waitFor(() =>
			expect(router.state.location.search).toMatchObject({
				path: "Review Artifacts/perf/failure-rate.png",
			}),
		);
	});

	it("a quote expands to its text, which stays text", async () => {
		setup(
			analysis([
				shownEvidence(1, {
					title: byAgent("Fixes"),
					sources: [{ description: "Fixes <b>lost</b> events" }],
				}),
			]),
		);
		const chip = await screen.findByRole("button", { name: /description/ });
		expect(chip).toHaveAttribute("aria-expanded", "false");
		await userEvent.click(chip);
		expect(chip).toHaveAttribute("aria-expanded", "true");
		const box = item("Fixes");
		expect(within(box).getByText("Fixes <b>lost</b> events")).toBeVisible();
		expect(box.querySelector("b")).toBeNull();
	});

	it("a check opens its page in a new tab when it has an http(s) one, else is no link", async () => {
		setup(
			analysis([
				shownEvidence(1, {
					title: byAgent("Checked"),
					sources: [{ check: "e2e" }, { check: "lint" }, { check: "gone" }],
				}),
			]),
			{
				facts: {
					...NO_FACTS,
					checks: [
						{ name: "e2e", status: "passing", url: "https://ci.example/7" },
						{ name: "lint", status: "failing", url: "javascript:alert(1)" },
					],
				},
			},
		);
		const e2e = await screen.findByRole("link", { name: /e2e/ });
		expect(e2e).toHaveAttribute("href", "https://ci.example/7");
		expect(e2e).toHaveAttribute("target", "_blank");
		expect(e2e.getAttribute("rel")).toContain("noopener");
		const box = item("Checked");
		expect(within(box).getByText("lint").closest("a")).toBeNull();
		expect(within(box).getByText("gone").closest("a")).toBeNull();
	});

	it("a link opens in a new tab only over http(s); javascript: is text", async () => {
		setup(
			analysis([
				shownEvidence(1, {
					title: byAgent("Linked"),
					sources: [
						{ link: "https://example.com/doc" },
						{ link: "javascript:alert(1)" },
					],
				}),
			]),
		);
		const ok = await screen.findByRole("link", { name: /example\.com/ });
		expect(ok).toHaveAttribute("href", "https://example.com/doc");
		expect(ok).toHaveAttribute("target", "_blank");
		const box = item("Linked");
		expect(
			[...box.querySelectorAll("a")].map((a) => a.getAttribute("href")),
		).toEqual(["https://example.com/doc"]);
	});

	it("an image link loads as the PR's own images do: https, no referrer", async () => {
		setup(
			analysis([
				shownEvidence(1, {
					title: byAgent("Shot"),
					sources: [{ link: "https://example.com/shot.png" }],
				}),
			]),
		);
		const img = await screen.findByRole("img", { name: /shot\.png/ });
		expect(img).toHaveAttribute("src", "https://example.com/shot.png");
		expect(img).toHaveAttribute("referrerpolicy", "no-referrer");
	});

	it("a comment opens its thread on Details", async () => {
		const { router } = setup(
			analysis([
				shownEvidence(1, {
					title: byAgent("Asked"),
					sources: [{ comment: "PRRT_one" }],
				}),
			]),
			{
				facts: {
					...NO_FACTS,
					threads: [{ id: "PRRT_one" }] as never,
				},
			},
		);
		await userEvent.click(await screen.findByRole("link", { name: /comment/ }));
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/r/RV1/details"),
		);
		expect(router.state.location.search).toMatchObject({
			thread: "PRRT_one",
		});
	});
});

describe("removing, undoing, adding back", () => {
	const two = () =>
		analysis([
			shownEvidence(1, { title: byAgent("First") }),
			shownEvidence(2, { title: byAgent("Second") }),
		]);

	it("Remove sends the removal for the item's id and offers Undo that restores it", async () => {
		const { edit } = setup(two());
		await userEvent.click(
			await screen.findByRole("button", { name: /^Remove "First"/ }),
		);
		expect(edit).toHaveBeenCalledWith(
			{ target: { kind: "value", id: itemId(1) }, removed: true },
			expect.objectContaining({
				change: { target: { kind: "value", id: itemId(1) }, restored: true },
			}),
		);
	});

	it("a refused removal says why and keeps the item", async () => {
		setup(two(), {
			triage: {
				edit: vi.fn().mockRejectedValue(new Error("Not saved: moved on")),
			},
		});
		await userEvent.click(
			await screen.findByRole("button", { name: /^Remove "First"/ }),
		);
		expect(await screen.findByRole("alert")).toHaveTextContent("moved on");
		expect(screen.getByText("First")).toBeVisible();
	});

	it("the keyboard lands on the item that took the removed one's place, else the section", async () => {
		const { show } = setup(two());
		const remove = await screen.findByRole("button", {
			name: /^Remove "First"/,
		});
		remove.focus();
		await userEvent.keyboard("{Enter}");
		await show(analysis([shownEvidence(2, { title: byAgent("Second") })]));
		await waitFor(() =>
			expect(
				within(item("Second")).getByRole("button", { name: /^Remove/ }),
			).toHaveFocus(),
		);
		within(item("Second"))
			.getByRole("button", { name: /^Remove/ })
			.focus();
		await userEvent.keyboard("{Enter}");
		await show(analysis([]));
		await waitFor(() => expect(side("Valuable")).toHaveFocus());
	});

	it("an item the reviewer removed that the agent includes again is a row to add back, not an item", async () => {
		const { decide } = setup(
			analysis([
				shownEvidence(1, {
					title: byAgent("Back again"),
					addBack: { why: "CI now shows it" },
				}),
			]),
		);
		const row = await screen.findByRole("group", {
			name: /Your agent suggests, for/,
		});
		expect(row).toHaveTextContent("Back again");
		expect(row).toHaveTextContent("CI now shows it");
		expect(screen.queryByRole("listitem")).toBeNull();
		expect(within(side("Valuable")).queryByText("Nothing found")).toBeNull();
		await userEvent.click(within(row).getByRole("button", { name: /^Accept/ }));
		expect(decide).toHaveBeenCalledWith(
			{
				target: { kind: "value", id: itemId(1) },
				field: "presence",
				value: true,
				decision: "accepted",
			},
			expect.anything(),
		);
	});

	it("an add-back item is never counted or edited as an item", async () => {
		setup(
			analysis(
				[],
				[
					shownEvidence(3, {
						title: byAgent("Back"),
						addBack: { why: "x" },
						sources: [{ file: "a.ts" }],
					}),
				],
			),
		);
		await screen.findByText("Back");
		expect(screen.queryByRole("button", { name: /^Remove/ })).toBeNull();
		expect(screen.queryByRole("button", { name: /^Edit/ })).toBeNull();
		// No chips either: it is only a suggestion.
		expect(screen.queryByRole("link", { name: /a\.ts/ })).toBeNull();
	});
});

describe("editing", () => {
	it("the title saves for the item's id on the side it is on, and a hand edit shows its mark", async () => {
		const { edit } = setup(
			analysis([], [shownEvidence(4, { title: byHand("Mine", "Theirs") })]),
		);
		const box = await screen.findByRole("listitem", { name: "Mine" });
		expect(
			within(box).getByRole("img", { name: "Edited by you" }),
		).toBeVisible();
		await userEvent.click(
			within(box).getByRole("button", { name: /^Edit the title of/ }),
		);
		const field = screen.getByRole("textbox", { name: /^Edit the title of/ });
		await userEvent.clear(field);
		await userEvent.type(field, "Changed{Enter}");
		await waitFor(() => expect(edit).toHaveBeenCalled());
		expect(edit.mock.calls[0]?.[0]).toMatchObject({
			target: { kind: "safety", id: itemId(4) },
			field: "title",
			value: "Changed",
		});
	});

	it("the agent's suggestion for a title is Accepted or Dismissed", async () => {
		const { decide } = setup(
			analysis([
				shownEvidence(5, {
					title: byHand("Mine", "Theirs", "The numbers changed"),
				}),
			]),
		);
		const row = await screen.findByRole("group", {
			name: /Your agent suggests, for/,
		});
		expect(row).toHaveTextContent("Theirs");
		await userEvent.click(
			within(row).getByRole("button", { name: /^Dismiss/ }),
		);
		expect(decide).toHaveBeenCalledWith(
			{
				target: { kind: "value", id: itemId(5) },
				field: "title",
				value: "Theirs",
				decision: "dismissed",
			},
			undefined,
		);
	});

	it("an item that moves to the other side keeps its details open", async () => {
		const e = shownEvidence(6, {
			title: byAgent("Mover"),
			details: byAgent("Because."),
		});
		const { show } = setup(analysis([e]));
		await userEvent.click(
			await screen.findByRole("button", { name: /^Details of/ }),
		);
		expect(screen.getByText("Because.")).toBeVisible();
		await show(analysis([], [e]));
		await waitFor(() =>
			expect(within(side("Safe")).getByText("Because.")).toBeVisible(),
		);
	});
});

describe("AnalysisSkeleton", () => {
	it("holds the place of Valuable and Safe, never Nothing found", () => {
		render(<AnalysisSkeleton />);
		const skeleton = screen.getByTestId("analysis-skeleton");
		expect(within(skeleton).getByText("Valuable")).toBeInTheDocument();
		expect(within(skeleton).getByText("Safe")).toBeInTheDocument();
		expect(within(skeleton).queryByText("Nothing found")).toBeNull();
	});
});
