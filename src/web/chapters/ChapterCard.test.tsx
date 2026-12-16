// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	Outlet,
	RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PageChapter } from "../../shared/chapters";
import { countedProgress } from "../../shared/progress";
import type { ReviewView } from "../../shared/types";
import { reviewQuery } from "../api";
import { parseFilesSearch } from "../files/landing";
import { parseSearch, stringifySearch } from "../search";
import {
	ChapterCard,
	cardSize,
	firstParagraph,
	startsFolded,
} from "./ChapterCard";
import { pageSections } from "./model";
import { CH1, piecesFiles, piecesModel } from "./piecesFixture";
import { phone } from "./testMedia";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

type Props = ComponentProps<typeof ChapterCard>;

/** The card on a Files changed page (ChapterText needs the router and the review). */
async function show(over: Partial<Props> = {}) {
	const model = piecesModel();
	const top = model.chapters[0];
	if (!top) throw new Error("no chapter");
	const props: Props = {
		chapter: top.chapter,
		size: cardSize(
			top.sections.flatMap((s) => s.parts),
			piecesFiles(),
		),
		progress: top.progress,
		unit: "lines",
		folded: false,
		onFold: () => {},
		commit: undefined,
		...over,
	};
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, enabled: false } },
	});
	client.setQueryData(reviewQuery().queryKey, {
		files: [{ path: "src/api.ts" }],
	} as unknown as ReviewView);
	const root = createRootRoute({
		component: () => (
			<>
				<ChapterCard {...props} />
				<Outlet />
			</>
		),
	});
	const files = createRoute({
		getParentRoute: () => root,
		path: "/r/$id/files",
		validateSearch: parseFilesSearch,
		component: () => null,
	});
	const router = createRouter({
		routeTree: root.addChildren([files]),
		history: createMemoryHistory({ initialEntries: ["/r/RV1/files"] }),
		parseSearch,
		stringifySearch,
	});
	const view = render(
		<QueryClientProvider client={client}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
	await screen.findByTestId("chapter-card");
	return view;
}

describe("cardSize", () => {
	it("counts a part's added and removed lines from its pieces, and its test lines", () => {
		const model = piecesModel();
		const files = piecesFiles();
		const [ch1, ch2] = model.chapters;
		expect(
			cardSize(ch1?.sections.flatMap((s) => s.parts) ?? [], files),
		).toEqual({ added: 14, removed: 0, testLines: 4, lines: 14 });
		expect(
			cardSize(ch2?.sections.flatMap((s) => s.parts) ?? [], files),
		).toEqual({ added: 9, removed: 2, testLines: 0, lines: 11 });
		// The same sizes the model gives a chapter.
		expect(ch2?.added).toBe(9);
		expect(ch2?.removed).toBe(2);
	});
});

describe("ChapterCard", () => {
	it("a header: fold control, number, title, added and removed, the tests' share and the progress; the intro under it", async () => {
		await show();
		const card = screen.getByTestId("chapter-card");
		expect(
			within(card).getByRole("heading", { name: /Routes/ }),
		).toHaveTextContent("1Routes");
		expect(card).toHaveTextContent("+14");
		expect(card).toHaveTextContent("−0");
		expect(
			within(card).getByRole("img", { name: "29% of these lines are tests" }),
		).toHaveTextContent("29%");
		expect(
			within(card).getByRole("progressbar", { name: "1 Routes progress" }),
		).toHaveTextContent("0 / 14 lines");
		expect(within(card).getByTestId("chapter-card-intro")).toHaveTextContent(
			/First paragraph\.\s*Second paragraph\./,
		);
		// No tick and no cross-off: nothing on a card marks.
		expect(within(card).queryByRole("checkbox")).toBeNull();
		expect(within(card).getAllByRole("button")).toHaveLength(1);
	});

	it("folds: the control says the chapter and its progress; folded, the intro keeps its first paragraph", async () => {
		const onFold = vi.fn();
		await show({ folded: true, onFold });
		const fold = screen.getByRole("button", {
			name: "Unfold 1 Routes, 0% reviewed",
		});
		expect(fold).toHaveAttribute("aria-expanded", "false");
		await userEvent.click(fold);
		expect(onFold).toHaveBeenCalledOnce();
		const intro = screen.getByTestId("chapter-card-intro");
		expect(intro).toHaveTextContent("First paragraph.");
		expect(intro).not.toHaveTextContent("Second");
	});

	it("the closed view carries the looped arrows and starts folded", async () => {
		const model = piecesModel({ ch1: { closed: true } });
		const chapter = model.chapters[0]?.chapter ?? null;
		expect(startsFolded(chapter)).toBe(true);
		expect(startsFolded(model.chapters[1]?.chapter ?? null)).toBe(false);
		await show({ chapter });
		expect(
			screen.getByRole("img", {
				name: "One pattern, checked across every line · its files start closed",
			}),
		).toBeInTheDocument();
	});

	it("a subchapter's card counts its own section", async () => {
		const model = piecesModel();
		const [, sub] = pageSections(model, CH1);
		if (!sub?.chapter) throw new Error("no section");
		await show({
			chapter: sub.chapter,
			sub: true,
			size: cardSize(sub.parts, piecesFiles()),
			progress: sub.progress,
		});
		expect(screen.getByRole("heading", { level: 3 })).toHaveTextContent(
			"1.1Tools",
		);
		expect(screen.getByRole("progressbar")).toHaveTextContent("0 / 4 lines");
		expect(
			screen.getByRole("img", { name: "100% of these lines are tests" }),
		).toBeInTheDocument();
	});

	it("Unplaced's card: in no chapter, the split's patch set after a push, and the agent at work", async () => {
		const model = piecesModel();
		await show({
			chapter: null,
			size: cardSize(model.unplaced?.parts ?? [], piecesFiles()),
			progress: model.unplaced?.progress ?? model.all,
			madeOn: 1,
			splitting: true,
		});
		expect(screen.getByRole("heading")).toHaveTextContent("Unplaced");
		expect(screen.getByTestId("chapter-card-unplaced")).toHaveTextContent(
			"In no chapter · The split is from PS 1 · Your agent hasn't reached these lines yet",
		);
	});

	it("a title holding HTML is text, and an intro's HTML never runs (ChapterText)", async () => {
		const { container } = await show({
			chapter: {
				...(piecesModel().chapters[1]?.chapter as PageChapter),
				title: '<img src=x onerror="alert(1)">Panel',
				intro: {
					text: '<img src=x onerror="alert(1)"><script>alert(2)</script>Hi',
					by: "ai",
					patchset: 1,
				},
			},
		});
		expect(container.querySelector("img[onerror]")).toBeNull();
		expect(container.querySelector("script")).toBeNull();
		expect(screen.getByTestId("chapter-card-title")).toHaveTextContent(
			'<img src=x onerror="alert(1)">Panel',
		);
		expect(screen.getByTestId("chapter-card-intro")).toHaveTextContent("Hi");
	});

	it("on a phone, a long intro is clamped to three lines with a control that shows the rest", async () => {
		phone();
		vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(200);
		vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(60);
		await show();
		const intro = screen.getByTestId("chapter-card-intro");
		expect(intro).toHaveClass("line-clamp-3");
		const more = await screen.findByRole("button", { name: "Show all" });
		await userEvent.click(more);
		expect(intro).not.toHaveClass("line-clamp-3");
		expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute(
			"aria-expanded",
			"true",
		);
	});

	it("on a phone, a short intro has no control; on desktop nothing is clamped", async () => {
		phone();
		await show();
		expect(screen.getByTestId("chapter-card-intro")).toHaveClass(
			"line-clamp-3",
		);
		expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
		cleanup();
		vi.unstubAllGlobals();
		await show();
		expect(screen.getByTestId("chapter-card-intro")).not.toHaveClass(
			"line-clamp-3",
		);
	});

	it("a card holding a rename alone never reads 0 / 0: the bar's sign and words for a change that weighs no lines", async () => {
		const model = piecesModel({ hold: "all" });
		await show({
			chapter: null,
			size: cardSize(model.unplaced?.parts ?? [], piecesFiles()),
			progress: model.unplaced?.progress ?? model.all,
		});
		const bar = screen.getByRole("progressbar");
		expect(bar).not.toHaveTextContent("0 / 0");
		expect(screen.getByTestId("chapter-card-count")).toHaveTextContent(
			/^1 file left$/,
		);
		expect(within(bar).getByTestId("hidden-left")).toHaveAccessibleName(
			"1 file left",
		);
	});

	it("an empty card says nothing to read, with no sign", async () => {
		const model = piecesModel();
		const hk = model.chapters[2];
		if (!hk?.chapter.housekeeping) throw new Error("no Housekeeping");
		await show({
			chapter: hk.chapter,
			size: cardSize([], piecesFiles()),
			progress: hk.progress,
		});
		const bar = screen.getByRole("progressbar");
		expect(bar).not.toHaveTextContent("0 / 0");
		expect(screen.getByTestId("chapter-card-count")).toHaveTextContent(
			/^nothing to read$/,
		);
		expect(within(bar).queryByTestId("hidden-left")).toBeNull();
	});

	it("a whitespace-only chapter with Ignore whitespace on says nothing to read", async () => {
		const model = piecesModel();
		const ch2 = model.chapters[1];
		if (!ch2) throw new Error("no chapter 2");
		const parts = ch2.sections.flatMap((s) => s.parts);
		const { progress } = countedProgress(
			parts.map((p) => ({
				...p.counted,
				clusters: p.counted.clusters.map((c) => ({
					...c,
					whitespaceOnly: true as const,
				})),
			})),
		);
		await show({
			chapter: ch2.chapter,
			size: cardSize(parts, piecesFiles()),
			progress,
		});
		expect(screen.getByRole("progressbar")).not.toHaveTextContent("0 / 0");
		expect(screen.getByTestId("chapter-card-count")).toHaveTextContent(
			/^nothing to read$/,
		);
	});

	it("Unplaced's name is in the warning colour, read or not", async () => {
		const model = piecesModel({ reviewed: ["n1", "x1"] });
		expect(model.unplaced).not.toBeNull();
		await show({
			chapter: null,
			size: cardSize(model.unplaced?.parts ?? [], piecesFiles()),
			progress: model.unplaced?.progress ?? model.all,
		});
		expect(screen.getByRole("heading")).toHaveClass("text-warn");
	});

	it("on a phone, the clamp is measured again when the box's width changes", async () => {
		phone();
		let resized: (() => void) | undefined;
		vi.stubGlobal(
			"ResizeObserver",
			class {
				constructor(callback: () => void) {
					resized = callback;
				}
				observe() {}
				disconnect() {}
			},
		);
		const height = vi
			.spyOn(HTMLElement.prototype, "scrollHeight", "get")
			.mockReturnValue(60);
		vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(60);
		await show();
		expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
		// Turned to portrait: the same text now overflows its three lines.
		height.mockReturnValue(200);
		act(() => resized?.());
		expect(
			screen.getByRole("button", { name: "Show all" }),
		).toBeInTheDocument();
		height.mockReturnValue(60);
		act(() => resized?.());
		expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
	});

	it("firstParagraph keeps the text up to the first blank line", () => {
		expect(firstParagraph("One.\n\nTwo.")).toBe("One.");
		expect(firstParagraph("One.\n  \nTwo.")).toBe("One.");
		expect(firstParagraph("One line.\nSame paragraph.")).toBe(
			"One line.\nSame paragraph.",
		);
	});
});
