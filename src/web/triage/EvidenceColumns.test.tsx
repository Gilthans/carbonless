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
	fireEvent,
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
import { type SourceLink, sourceKey } from "../../shared/triage";
import { newQueryClient } from "../queryClient";
import { parseSearch, stringifySearch } from "../search";
import { AnalysisSkeleton } from "./AnalysisSkeleton";
import { EvidenceColumns } from "./EvidenceColumns";
import { fieldEditsFor } from "./fieldEdits";
import type { Fact, SourceFacts } from "./sourceTarget";
import { undoOffer } from "./undoOffer";
import type { Change, Triage } from "./useTriage";

afterEach(() => {
	cleanup();
	undoOffer.clear();
});

const HEAD = "a".repeat(40);
const H2 = "2".repeat(40);
const ready = <T,>(value: T): Fact<T> => ({ state: "ready", value });
const FACTS: SourceFacts = {
	diff: ready({
		paths: new Set(["src/a b/x?y#z&q.test.ts", "a.ts", "src/metrics.ts"]),
		shownPaths: new Set(["a.ts"]),
		patchsets: [
			{ number: 2, head: H2 },
			{ number: 3, head: HEAD },
		],
		currentHead: HEAD,
		shownHead: HEAD,
	}),
	prUrl: ready("https://github.com/acme/widget/pull/7"),
	artifacts: ready({
		revision: "rev1",
		importing: false,
		githubError: null,
		files: [],
	}),
	links: {},
};

function setup(
	analysis: ShownAnalysis,
	opts: { triage?: Partial<Triage> | null; facts?: Partial<SourceFacts> } = {},
) {
	const edit = vi.fn(async (_: Change, __?: unknown) => ({}) as TriageView);
	const decide = vi.fn(async (_: unknown, __?: unknown) => ({}) as TriageView);
	const triage = opts.triage === null ? null : { edit, decide, ...opts.triage };
	const client = newQueryClient();
	const root = createRootRoute();
	let setAnalysis: (next: ShownAnalysis) => void = () => {};
	let setFacts: (next: SourceFacts) => void = () => {};
	function Page() {
		const [current, setCurrent] = useState(analysis);
		const [facts, setCurrentFacts] = useState({ ...FACTS, ...opts.facts });
		setAnalysis = setCurrent;
		setFacts = setCurrentFacts;
		return (
			<QueryClientProvider client={client}>
				<EvidenceColumns analysis={current} triage={triage} facts={facts} />
			</QueryClientProvider>
		);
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
	const mounted = render(<RouterProvider router={router} />);
	return {
		edit,
		decide,
		router,
		unmount: () => mounted.unmount(),
		client,
		/** The page left and come back to (Home, Back): the reviewer's drafts stay in the store. */
		remount: () => {
			mounted.unmount();
			render(<RouterProvider router={router} />);
		},
		/** The analysis the server answers after a write. */
		show: async (next: ShownAnalysis) => {
			await act(async () => setAnalysis(next));
		},
		/** What has been read of the PR since. */
		land: async (next: Partial<SourceFacts>) => {
			await act(async () => setFacts({ ...FACTS, ...opts.facts, ...next }));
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
						"Costs **little** <img src=x onerror=alert(1)> [x](javascript:alert(1)) [ok](https://example.com/ok)",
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
		const hrefs = [...box.querySelectorAll("a[href]")].map((a) =>
			a.getAttribute("href"),
		);
		expect(hrefs).toContain("https://example.com/ok");
		// The web, or a page of the review.
		for (const href of hrefs) expect(href).toMatch(/^(?:https?:\/\/|\/r\/)/);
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
	it("a file's lines: a link to Files changed there naming the comparison, its path encoded, a click navigates", async () => {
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
		const params = new URL(href, "http://x").searchParams;
		expect(params.get("path")).toBe("src/a b/x?y#z&q.test.ts");
		expect(params.get("ps")).toBe("3");
		expect(params.get("from")).toBe("branch");
		await userEvent.click(chip);
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/r/RV1/files"),
		);
		expect(router.state.location.search).toMatchObject({
			path: "src/a b/x?y#z&q.test.ts",
			line: "12",
			end: "58",
			ps: "3",
			from: "branch",
		});
	});

	it("of an earlier push: at its patch set when it is one, else the current head, marked", async () => {
		const sources = [{ file: "a.ts", range: [1, 3] as [number, number] }];
		setup(
			analysis([shownEvidence(1, { title: byAgent("Old"), sources })], [], {
				head: H2,
				older: true,
				patchset: 2,
			}),
		);
		const chip = await screen.findByRole("link", { name: /a\.ts:1–3/ });
		expect(chip.getAttribute("href")).toContain("ps=2");
		expect(within(item("Old")).queryByText("Older push")).toBeNull();
		cleanup();
		setup(
			analysis([shownEvidence(1, { title: byAgent("Old"), sources })], [], {
				head: "1".repeat(40),
				older: true,
				patchset: null,
			}),
		);
		const plain = await screen.findByRole("link", { name: /a\.ts:1–3/ });
		expect(plain.getAttribute("href")).toContain("ps=3");
		expect(within(item("Old")).getByText("Older push")).toBeVisible();
	});

	it("a file the PR doesn't change opens on GitHub at the analyzed head in a new tab, its path encoded", async () => {
		setup(
			analysis([
				shownEvidence(1, {
					title: byAgent("Docs"),
					sources: [{ file: "docs/a b/c?d#e.md", range: [3, 9] }],
				}),
			]),
		);
		const chip = await screen.findByRole("link", { name: /c\?d#e\.md:3–9/ });
		expect(chip).toHaveAttribute(
			"href",
			`https://github.com/acme/widget/blob/${HEAD}/docs/a%20b/c%3Fd%23e.md?plain=1#L3-L9`,
		);
		expect(chip).toHaveAttribute("target", "_blank");
		expect(chip.getAttribute("rel")).toContain("noopener");
		// Focus by the keyboard shows a tooltip at once.
		await userEvent.keyboard("{Shift}");
		act(() => chip.focus());
		expect(
			await screen.findByRole("tooltip", { hidden: true }),
		).toHaveTextContent(/doesn't change/);
	});

	it("a long path keeps its line numbers visible: the name truncates, the lines don't", async () => {
		setup(
			analysis([
				shownEvidence(1, {
					title: byAgent("Long"),
					sources: [
						{ file: `${"d/".repeat(40)}backoff.test.ts`, range: [12, 58] },
					],
				}),
			]),
		);
		const chip = await screen.findByRole("link", {
			name: /backoff\.test\.ts:12–58/,
		});
		expect(within(chip).getByText(":12–58").className).toContain("shrink-0");
		expect(within(chip).getByText("backoff.test.ts").className).toContain(
			"truncate",
		);
	});

	it("an artifact opens in Files changed as an artifact, by its attached path; its image shows as a thumbnail from the artifacts' own bytes", async () => {
		const { router } = setup(
			analysis([
				shownEvidence(1, {
					title: byAgent("Fewer failures"),
					sources: [{ artifact: "perf/failure-rate.png" }],
				}),
			]),
			{
				facts: {
					artifacts: ready({
						revision: "rev1",
						importing: false,
						githubError: null,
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
					}),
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
				path: "perf/failure-rate.png",
				artifact: "true",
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
					links: {
						[sourceKey({ check: "e2e" })]: {
							state: "found",
							check: { status: "passing", url: "https://ci.example/7" },
						},
						[sourceKey({ check: "lint" })]: {
							state: "found",
							check: { status: "failing", url: "javascript:alert(1)" },
						},
						[sourceKey({ check: "gone" })]: { state: "missing" },
					},
				},
			},
		);
		const e2e = await screen.findByRole("link", { name: /e2e/ });
		expect(e2e).toHaveAttribute("href", "https://ci.example/7");
		expect(e2e).toHaveAttribute("target", "_blank");
		expect(e2e.getAttribute("rel")).toContain("noopener");
		const box = item("Checked");
		expect(
			within(box).getByText("lint").closest("a")?.hasAttribute("href"),
		).toBe(false);
		expect(
			within(box).getByText("gone").closest("a")?.hasAttribute("href"),
		).toBe(false);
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
		const ok = await screen.findByRole("link", { name: "example.com/doc" });
		expect(ok).toHaveAttribute("href", "https://example.com/doc");
		expect(ok).toHaveAttribute("target", "_blank");
		const box = item("Linked");
		expect(
			[...box.querySelectorAll("a[href]")].map((a) => a.getAttribute("href")),
		).toEqual(["https://example.com/doc"]);
	});

	it("two links that differ only at the end read differently, their ends never cut by the chip", async () => {
		const at =
			"https://raw.githubusercontent.com/acme/gallery/refs/heads/base/a";
		setup(
			analysis([
				shownEvidence(1, {
					title: byAgent("Seen"),
					sources: [
						{ link: `${at}/holds-before.svg` },
						{ link: `${at}/holds-after.svg` },
					],
				}),
			]),
		);
		for (const end of ["holds-before.svg", "holds-after.svg"]) {
			const text = await screen.findByText(
				`raw.githubusercontent.com/…/${end}`,
			);
			expect(text).not.toHaveClass("truncate");
			expect(text.closest("a")).toHaveAttribute("href", `${at}/${end}`);
		}
	});

	it("an image link loads nothing by itself: its thumbnail is the address GitHub's HTML has, and with none there is only the chip", async () => {
		const link = "https://example.com/shot.png";
		const { land } = setup(
			analysis([
				shownEvidence(1, { title: byAgent("Shot"), sources: [{ link }] }),
			]),
		);
		const box = await screen.findByRole("listitem", { name: "Shot" });
		expect(box.querySelector("img")).toBeNull();
		await land({
			links: { [sourceKey({ link })]: { state: "found" } },
		});
		expect(box.querySelector("img")).toBeNull();
		await land({
			links: {
				[sourceKey({ link })]: {
					state: "found",
					image: "https://camo.githubusercontent.com/a/b",
				},
			},
		});
		const img = await within(box).findByRole("img", { name: /shot\.png/ });
		expect(img).toHaveAttribute(
			"src",
			"https://camo.githubusercontent.com/a/b",
		);
		expect(img).toHaveAttribute("referrerpolicy", "no-referrer");
		expect(document.querySelector(`img[src="${link}"]`)).toBeNull();
	});

	it("a comment opens its thread on Details", async () => {
		const { router } = setup(
			analysis([
				shownEvidence(1, {
					title: byAgent("Asked"),
					sources: [{ comment: "PRRC_1" }],
				}),
			]),
			{
				facts: {
					links: {
						[sourceKey({ comment: "PRRC_1" })]: {
							state: "found",
							thread: "PRRT_one",
						},
					},
				},
			},
		);
		await userEvent.click(await screen.findByRole("link", { name: /comment/ }));
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/r/RV1/details"),
		);
		expect(router.state.location.search).toMatchObject({ thread: "PRRT_one" });
	});

	it("two identical sources are one chip", async () => {
		setup(
			analysis([
				shownEvidence(1, {
					title: byAgent("Twice"),
					sources: [{ file: "a.ts" }, { file: "a.ts" }],
				}),
			]),
		);
		await screen.findByText("Twice");
		expect(within(item("Twice")).getAllByRole("link")).toHaveLength(1);
	});
});

describe("pending, failed and missing sources", () => {
	const check = { check: "e2e" };
	const base = (links: Record<string, SourceLink> | undefined) =>
		setup(
			analysis([
				shownEvidence(1, { title: byAgent("Checked"), sources: [check] }),
			]),
			{ facts: { links } },
		);

	it("pending: a spinner in the icon's place, no link; the chip keeps its element and its focus when the answer lands", async () => {
		const { land } = base({ [sourceKey(check)]: { state: "pending" } });
		const chip = await screen.findByRole("link", { name: /e2e/ });
		expect(chip).toHaveAttribute("aria-busy", "true");
		expect(chip.hasAttribute("href")).toBe(false);
		expect(chip.querySelector("[data-spinner]")).not.toBeNull();
		chip.focus();
		await land({
			links: {
				[sourceKey(check)]: {
					state: "found",
					check: { status: "passing", url: "https://ci.example/7" },
				},
			},
		});
		const after = await screen.findByRole("link", { name: /e2e/ });
		expect(after).toBe(chip);
		expect(after).toHaveFocus();
		expect(after).toHaveAttribute("href", "https://ci.example/7");
		expect(after.hasAttribute("aria-busy")).toBe(false);
		expect(after.querySelector("[data-spinner]")).toBeNull();
	});

	it("failed: its own state, the reason in the tooltip; never the missing one", async () => {
		base({ [sourceKey(check)]: { state: "failed", reason: "GitHub is down" } });
		const chip = await screen.findByRole("link", { name: /e2e/ });
		expect(chip).toHaveAttribute("data-state", "failed");
		// Focus by the keyboard shows a tooltip at once.
		await userEvent.keyboard("{Shift}");
		act(() => chip.focus());
		expect(
			await screen.findByRole("tooltip", { hidden: true }),
		).toHaveTextContent("GitHub is down");
	});

	it("missing only when the answer says so", async () => {
		base({ [sourceKey(check)]: { state: "missing" } });
		const chip = await screen.findByRole("link", { name: /e2e/ });
		expect(chip).toHaveAttribute("data-state", "missing");
		expect(chip.hasAttribute("href")).toBe(false);
	});

	it("a thumbnail's slot has its size from the first render, and the image takes it", async () => {
		const link = "https://example.com/shot.png";
		const { land } = setup(
			analysis([
				shownEvidence(1, { title: byAgent("Shot"), sources: [{ link }] }),
			]),
			{ facts: { links: { [sourceKey({ link })]: { state: "pending" } } } },
		);
		const slot = await screen.findByTestId("thumb-slot");
		const before = slot.className;
		await land({
			links: {
				[sourceKey({ link })]: {
					state: "found",
					image: "https://camo.githubusercontent.com/a",
				},
			},
		});
		expect((await screen.findByTestId("thumb-slot")).className).toBe(before);
		expect(screen.getByTestId("thumb-slot")).toBe(slot);
	});

	it("a file with the files unread claims neither a diff link nor a GitHub one", async () => {
		const { land } = setup(
			analysis([
				shownEvidence(1, {
					title: byAgent("File"),
					sources: [{ file: "docs/x.md" }],
				}),
			]),
			{ facts: { diff: { state: "pending" } } },
		);
		const chip = await screen.findByRole("link", { name: /x\.md/ });
		expect(chip.hasAttribute("href")).toBe(false);
		await land({ diff: FACTS.diff });
		expect(
			(await screen.findByRole("link", { name: /x\.md/ })).getAttribute("href"),
		).toContain("github.com/acme/widget/blob/");
	});

	it("an artifact pressed while GitHub's are imported opens nothing", async () => {
		const { router } = setup(
			analysis([
				shownEvidence(1, {
					title: byAgent("Chart"),
					sources: [{ artifact: "perf/x.png" }],
				}),
			]),
			{
				facts: {
					artifacts: ready({
						revision: "r",
						importing: true,
						githubError: null,
						files: [],
					}),
				},
			},
		);
		const chip = await screen.findByRole("link", { name: /x\.png/ });
		expect(chip.hasAttribute("href")).toBe(false);
		await userEvent.click(chip);
		expect(router.state.location.pathname).toBe("/r/RV1/overview");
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
			// No Undo: it would take the item out and lose the row for good.
			undefined,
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

const storeOf = (client: ReturnType<typeof newQueryClient>) =>
	fieldEditsFor(client);

describe("evidence kept for a draft", () => {
	const two = () =>
		analysis([
			shownEvidence(1, { title: byAgent("First") }),
			shownEvidence(2, { title: byAgent("Second") }),
		]);
	const typeIn = async (title: string, text: string) => {
		await userEvent.click(
			await screen.findByRole("button", {
				name: new RegExp(`^Edit the title of "${title}"`),
			}),
		);
		await userEvent.type(
			screen.getByRole("textbox", { name: /^Edit the title of/ }),
			text,
		);
	};

	it("Remove takes an item that holds an unsaved draft out: no kept copy, no box, leaving asks nothing", async () => {
		const { show, client } = setup(two());
		await typeIn("First", " and more");
		expect(storeOf(client).unsaved()).toBe(true);
		await userEvent.click(
			screen.getByRole("button", { name: /^Remove "First"/ }),
		);
		await show(analysis([shownEvidence(2, { title: byAgent("Second") })]));
		await waitFor(() => expect(storeOf(client).unsaved()).toBe(false));
		expect(screen.queryByText(/First/)).toBeNull();
		expect(screen.queryByRole("textbox")).toBeNull();
		expect(screen.queryByText("Older push")).toBeNull();
		expect(screen.getAllByRole("listitem")).toHaveLength(1);
	});

	it("a removal refused leaves the draft and the item as they were", async () => {
		const { client } = setup(two(), {
			triage: {
				edit: vi.fn().mockRejectedValue(new Error("Not saved: moved on")),
			},
		});
		await typeIn("First", " and more");
		await userEvent.click(
			screen.getByRole("button", { name: /^Remove "First"/ }),
		);
		await waitFor(() =>
			expect(
				screen
					.getAllByRole("alert")
					.some((a) => /moved on/.test(a.textContent ?? "")),
			).toBe(true),
		);
		expect(storeOf(client).unsaved()).toBe(true);
		expect(storeOf(client).removing.size).toBe(0);
	});

	it("a new analysis that drops the item keeps it with its box and an Older push mark, without the earlier suggestion", async () => {
		const { show } = setup(
			analysis([
				shownEvidence(1, { title: byHand("Mine", "Theirs", "A reason") }),
				shownEvidence(2, { title: byAgent("Second") }),
			]),
		);
		await userEvent.click(
			await screen.findByRole("button", { name: /^Edit the title of "Mine"/ }),
		);
		await userEvent.type(screen.getByRole("textbox"), " more");
		expect(
			screen.getByRole("group", { name: /Your agent suggests/ }),
		).toBeVisible();
		await show(analysis([shownEvidence(2, { title: byAgent("Second") })]));
		const kept = await screen.findByRole("listitem", { name: /^Mine/ });
		expect(within(kept).getByText("Older push")).toBeVisible();
		expect(within(kept).getByRole("textbox")).toHaveValue("Mine more");
		// Its decision would be refused by the server: no row for it.
		expect(
			screen.queryByRole("group", { name: /Your agent suggests/ }),
		).toBeNull();
	});

	it("an item that moved to the other side is not kept twice, and keeps its draft", async () => {
		const e = shownEvidence(3, { title: byAgent("Mover") });
		const { show } = setup(analysis([e]));
		await typeIn("Mover", " more");
		await show(analysis([], [e]));
		expect(screen.getAllByRole("listitem", { name: /^Mover/ })).toHaveLength(1);
		expect(
			within(side("Safe")).getByRole("textbox", { name: /^Edit the title of/ }),
		).toHaveValue("Mover more");
		expect(screen.queryByText("Older push")).toBeNull();
	});

	it("Back: the page left and come to again still has the draft, its item and its box", async () => {
		const { remount } = setup(two());
		await typeIn("First", " more");
		remount();
		expect(
			await screen.findByRole("textbox", { name: /^Edit the title of/ }),
		).toHaveValue("First more");
	});

	it("a details draft never sent is open on return, its chevron says it can't fold", async () => {
		const { remount } = setup(
			analysis([
				shownEvidence(1, {
					title: byAgent("First"),
					details: byAgent("Because."),
				}),
			]),
		);
		await userEvent.click(
			await screen.findByRole("button", { name: /^Details of/ }),
		);
		await userEvent.click(
			screen.getByRole("button", { name: /^Edit the details of/ }),
		);
		await userEvent.type(screen.getByRole("textbox"), " more");
		remount();
		const box = await screen.findByRole("textbox", {
			name: /^Edit the details of/,
		});
		expect(box).toHaveValue("Because. more");
		const chevron = screen.getByRole("button", { name: /^Details of/ });
		expect(chevron).toHaveAttribute("aria-expanded", "true");
		expect(chevron).toHaveAttribute("aria-disabled", "true");
		await userEvent.click(chevron);
		expect(chevron).toHaveAttribute("aria-expanded", "true");
		expect(box).toBeVisible();
	});
});

describe("the keyboard after a removal or an add-back", () => {
	it("a later analysis never pulls the focus: it moves once, on the removal's own answer", async () => {
		const three = [
			shownEvidence(1, { title: byAgent("First") }),
			shownEvidence(2, { title: byAgent("Second") }),
			shownEvidence(3, { title: byAgent("Third") }),
		];
		const { show } = setup(analysis(three));
		const remove = await screen.findByRole("button", {
			name: /^Remove "First"/,
		});
		remove.focus();
		await userEvent.keyboard("{Enter}");
		// An unrelated analysis arrives before the answer: the item is still there.
		await show(analysis(three));
		await show(analysis(three.slice(1)));
		await waitFor(() =>
			expect(
				within(item("Second")).getByRole("button", { name: /^Remove/ }),
			).toHaveFocus(),
		);
		// The reviewer goes elsewhere; a later change leaves the focus alone.
		(document.activeElement as HTMLElement).blur();
		await show(analysis(three.slice(2)));
		expect(document.body).toHaveFocus();
	});

	it("dismissing an add-back sends the keyboard to the column, not the page", async () => {
		// The answer comes once the page shows it, as the real one does.
		let answer: () => void = () => {};
		const gate = new Promise<TriageView>((r) => {
			answer = () => r({} as TriageView);
		});
		const { show } = setup(
			analysis([
				shownEvidence(1, {
					title: byAgent("Back"),
					addBack: { why: "CI shows it" },
				}),
			]),
			{ triage: { decide: vi.fn(() => gate) } },
		);
		const dismiss = await screen.findByRole("button", { name: /^Dismiss/ });
		dismiss.focus();
		await userEvent.keyboard("{Enter}");
		await show(analysis([]));
		await act(async () => answer());
		await waitFor(() => expect(side("Valuable")).toHaveFocus());
	});

	it("accepting an add-back offers no Undo", async () => {
		setup(
			analysis([
				shownEvidence(1, { title: byAgent("Back"), addBack: { why: "x" } }),
			]),
		);
		await userEvent.click(
			await screen.findByRole("button", { name: /^Accept/ }),
		);
		expect(undoOffer.get()).toBeNull();
	});
});

describe("round 2", () => {
	const draftIn = async () => {
		await userEvent.click(
			await screen.findByRole("button", { name: /^Details of/ }),
		);
		await userEvent.click(
			screen.getByRole("button", { name: /^Edit the details of/ }),
		);
		await userEvent.type(screen.getByRole("textbox"), " more");
	};
	const withDetails = () =>
		analysis([
			shownEvidence(1, {
				title: byAgent("First"),
				details: byAgent("Because."),
			}),
		]);

	it("a chevron pinned by a draft says so in its own tooltip and is dimmed", async () => {
		const { remount } = setup(withDetails());
		await draftIn();
		remount();
		const chevron = await screen.findByRole("button", { name: /^Details of/ });
		expect(chevron).toHaveAttribute("aria-disabled", "true");
		expect(chevron.querySelector("svg")?.getAttribute("class")).toContain(
			"opacity-40",
		);
		await userEvent.keyboard("{Shift}");
		act(() => chevron.focus());
		const tips = await screen.findAllByRole("tooltip", { hidden: true });
		const text = tips.map((t) => t.textContent ?? "");
		expect(text).toContain("Save or cancel your edit to hide the details");
		expect(text).not.toContain("Hide the details");
	});

	it("saving a draft that was pinned on return doesn't fold the details under the press", async () => {
		const { remount } = setup(withDetails());
		await draftIn();
		remount();
		const box = await screen.findByRole("textbox", {
			name: /^Edit the details of/,
		});
		box.focus();
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await waitFor(() =>
			expect(
				screen.getByRole("button", { name: /^Edit the details of/ }),
			).toBeVisible(),
		);
		expect(screen.getByRole("button", { name: /^Details of/ })).toHaveAttribute(
			"aria-expanded",
			"true",
		);
	});

	describe("Remove on an item kept for a draft", () => {
		const keep = async (triage?: Partial<Triage>) => {
			const two = [
				shownEvidence(1, { title: byAgent("First") }),
				shownEvidence(2, { title: byAgent("Second") }),
			];
			const s = setup(analysis(two), triage ? { triage } : {});
			await userEvent.click(
				await screen.findByRole("button", {
					name: /^Edit the title of "First"/,
				}),
			);
			await userEvent.type(screen.getByRole("textbox"), " more");
			await s.show(analysis(two.slice(1)));
			await screen.findByRole("listitem", { name: /^First/ });
			return s;
		};

		it("stays until the answer is in, then goes and the keyboard moves on", async () => {
			let answer: () => void = () => {};
			const gate = new Promise<TriageView>((r) => {
				answer = () => r({} as TriageView);
			});
			await keep({ edit: vi.fn(() => gate) });
			const remove = within(item("First")).getByRole("button", {
				name: /^Remove/,
			});
			remove.focus();
			await userEvent.keyboard("{Enter}");
			expect(screen.getByRole("listitem", { name: /^First/ })).toBeVisible();
			await act(async () => answer());
			await waitFor(() =>
				expect(screen.queryByRole("listitem", { name: /^First/ })).toBeNull(),
			);
			await waitFor(() =>
				expect(
					within(item("Second")).getByRole("button", { name: /^Remove/ }),
				).toHaveFocus(),
			);
		});

		it("refused: the item is still there and says why", async () => {
			await keep({
				edit: vi.fn().mockRejectedValue(new Error("Not saved: moved on")),
			});
			await userEvent.click(
				within(item("First")).getByRole("button", { name: /^Remove/ }),
			);
			await waitFor(() =>
				expect(
					within(screen.getByRole("listitem", { name: /^First/ }))
						.getAllByRole("alert")
						.some((a) => /moved on/.test(a.textContent ?? "")),
				).toBe(true),
			);
		});
	});

	it("an image's slot tries a new signed address after one that failed to load", async () => {
		const link = "https://example.com/shot.png";
		const at = (image: string) => ({
			links: { [sourceKey({ link })]: { state: "found" as const, image } },
		});
		const { land } = setup(
			analysis([
				shownEvidence(1, { title: byAgent("Shot"), sources: [{ link }] }),
			]),
			{ facts: at("https://camo.githubusercontent.com/a?jwt=1") },
		);
		const img = await screen.findByRole("img", { name: /shot\.png/ });
		fireEvent.error(img);
		expect(screen.queryByRole("img", { name: /shot\.png/ })).toBeNull();
		await land(at("https://camo.githubusercontent.com/a?jwt=2"));
		expect(
			await screen.findByRole("img", { name: /shot\.png/ }),
		).toHaveAttribute("src", "https://camo.githubusercontent.com/a?jwt=2");
	});

	it("pending, failed and missing have names a screen reader hears", async () => {
		const k = (check: string) => sourceKey({ check });
		setup(
			analysis([
				shownEvidence(1, {
					title: byAgent("Checked"),
					sources: [{ check: "p" }, { check: "f" }, { check: "m" }],
				}),
			]),
			{
				facts: {
					links: {
						[k("p")]: { state: "pending" },
						[k("f")]: { state: "failed", reason: "down" },
						[k("m")]: { state: "missing" },
					},
				},
			},
		);
		const box = await screen.findByRole("listitem", { name: "Checked" });
		expect(
			within(box).getByRole("img", { name: "Reading" }),
		).toBeInTheDocument();
		expect(
			within(box).getByRole("img", { name: "Couldn't be read" }),
		).toBeInTheDocument();
		expect(
			within(box).getByRole("img", { name: "Not found" }),
		).toBeInTheDocument();
	});
});

describe("round 3", () => {
	it("a file chip's name carries its state: Reading, Couldn't be read, Not found", async () => {
		const file = (path: string) =>
			analysis([
				shownEvidence(1, { title: byAgent("File"), sources: [{ file: path }] }),
			]);
		const pending = setup(file("docs/x.md"), {
			facts: { diff: { state: "pending" } },
		});
		expect(
			await screen.findByRole("link", { name: "x.md: Reading" }),
		).toBeInTheDocument();
		pending.unmount();
		const failed = setup(file("docs/x.md"), {
			facts: { diff: { state: "failed", reason: "no session" } },
		});
		expect(
			await screen.findByRole("link", { name: "x.md: Couldn't be read" }),
		).toBeInTheDocument();
		failed.unmount();
		setup(file("docs/x.md"), {
			facts: { prUrl: ready("javascript:alert(1)") },
		});
		expect(
			await screen.findByRole("link", { name: "x.md: Not found" }),
		).toBeInTheDocument();
	});

	it("two removals out at once: the first answer doesn't use up the second's focus move", async () => {
		const items = [
			shownEvidence(1, { title: byAgent("First") }),
			shownEvidence(2, { title: byAgent("Second") }),
			shownEvidence(3, { title: byAgent("Third") }),
		];
		const answers = new Map<string, () => void>();
		const edit = vi.fn((change: Change) => {
			// A removal waits for the test; a text's save never answers, so its draft stays held.
			if (!("removed" in change)) return new Promise<TriageView>(() => {});
			return new Promise<TriageView>((r) => {
				const id = "id" in change.target ? change.target.id : "";
				answers.set(id, () => r({} as TriageView));
			});
		});
		const s = setup(analysis(items), { triage: { edit } });
		for (const title of ["First", "Second"]) {
			await userEvent.click(
				await screen.findByRole("button", {
					name: new RegExp(`^Edit the title of "${title}"`),
				}),
			);
			await userEvent.type(screen.getByRole("textbox"), " more");
		}
		await s.show(analysis(items.slice(2)));
		const remove = (title: string) =>
			within(
				screen.getByRole("listitem", { name: new RegExp(`^${title}`) }),
			).getByRole("button", { name: /^Remove/ });
		remove("First").focus();
		await userEvent.keyboard("{Enter}");
		remove("Second").focus();
		await userEvent.keyboard("{Enter}");
		await act(async () => answers.get(itemId(1))?.());
		await waitFor(() =>
			expect(screen.queryByRole("listitem", { name: /^First/ })).toBeNull(),
		);
		expect(remove("Second")).toHaveFocus();
		// The second removal's own answer still moves the keyboard on.
		await act(async () => answers.get(itemId(2))?.());
		await waitFor(() =>
			expect(
				within(screen.getByRole("listitem", { name: /^Third/ })).getByRole(
					"button",
					{ name: /^Remove/ },
				),
			).toHaveFocus(),
		);
	});

	it("a first removal refused doesn't take the second's focus move with it", async () => {
		const items = [
			shownEvidence(1, { title: byAgent("First") }),
			shownEvidence(2, { title: byAgent("Second") }),
			shownEvidence(3, { title: byAgent("Third") }),
		];
		const answers = new Map<string, { ok: () => void; refuse: () => void }>();
		const edit = vi.fn(
			(change: Change) =>
				new Promise<TriageView>((resolve, reject) => {
					const id = "id" in change.target ? change.target.id : "";
					answers.set(id, {
						ok: () => resolve({} as TriageView),
						refuse: () => reject(new Error("Not saved: moved on")),
					});
				}),
		);
		const s = setup(analysis(items), { triage: { edit } });
		const remove = (title: string) =>
			within(
				screen.getByRole("listitem", { name: new RegExp(`^${title}`) }),
			).getByRole("button", { name: /^Remove/ });
		await screen.findByText("Third");
		remove("First").focus();
		await userEvent.keyboard("{Enter}");
		remove("Second").focus();
		await userEvent.keyboard("{Enter}");
		await act(async () => answers.get(itemId(1))?.refuse());
		await act(async () => answers.get(itemId(2))?.ok());
		await s.show(
			analysis([items[0] as ShownEvidence, items[2] as ShownEvidence]),
		);
		await waitFor(() => expect(remove("Third")).toHaveFocus());
	});
});
