// @vitest-environment jsdom
/**
 * DiffBody on a card that shows a chapter's part of the file (CAR-537,
 * partRuns.ts): only the part's lines drawn, a box per run marking its own
 * lines, every other changed line in a row that names its chapter.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	ClusterView,
	DiffLine,
	FileHunks,
	FileView,
	StateChange,
} from "../../shared/types";
import { type FilePart, UNPLACED } from "../chapters/model";
import { fileLevel, lines } from "../chapters/modelFixture";
import { sideBySide } from "../viewSettings";
import { DiffBody } from "./DiffBody";

vi.mock("./highlight", () => ({
	languageFor: () => null,
	highlightLine: async () => [],
}));

const ctx = (o: number, n: number): DiffLine => ({
	kind: "context",
	oldNo: o,
	newNo: n,
	text: `c${n}`,
});
const del = (o: number, key: string): DiffLine => ({
	kind: "del",
	oldNo: o,
	text: `d${o}`,
	clusterKey: key,
});
const add = (n: number, key: string): DiffLine => ({
	kind: "add",
	newNo: n,
	text: `a${n}`,
	clusterKey: key,
});

/*
 * Four hunks. 0: a (old 2-3 → new 2-3) here; b (new 8-10) cut: 8 and 10
 * here, 9 in chapter 2. 1: c (new 31-32) in chapter 2. 2: d (new 46)
 * unplaced (chapterOf knows nothing of it). 3: e (new 67) here.
 */
const HUNKS: FileHunks = {
	newLineCount: 80,
	hunks: [
		{
			oldStart: 1,
			oldCount: 8,
			newStart: 1,
			newCount: 11,
			lines: [
				ctx(1, 1),
				del(2, "a"),
				del(3, "a"),
				add(2, "a"),
				add(3, "a"),
				ctx(4, 4),
				ctx(5, 5),
				ctx(6, 6),
				ctx(7, 7),
				add(8, "b"),
				add(9, "b"),
				add(10, "b"),
				ctx(8, 11),
			],
		},
		{
			oldStart: 27,
			oldCount: 2,
			newStart: 30,
			newCount: 4,
			lines: [ctx(27, 30), add(31, "c"), add(32, "c"), ctx(28, 33)],
		},
		{
			oldStart: 40,
			oldCount: 2,
			newStart: 45,
			newCount: 3,
			lines: [ctx(40, 45), add(46, "d"), ctx(41, 47)],
		},
		{
			oldStart: 60,
			oldCount: 2,
			newStart: 66,
			newCount: 3,
			lines: [ctx(60, 66), add(67, "e"), ctx(61, 68)],
		},
	],
};

const CLUSTERS: ClusterView[] = [
	lines("a", 2, 2, 2, 2),
	lines("b", 8, 0, 8, 3),
	lines("c", 27, 0, 31, 2),
	lines("d", 40, 0, 46, 1),
	lines("e", 60, 0, 67, 1),
];

const PART = {
	chapter: "ch1",
	index: 0,
	pieces: [
		{ key: "a", owns: [[0, 4]] },
		{
			key: "b",
			owns: [
				[0, 1],
				[2, 3],
			],
		},
		{ key: "e", owns: [[0, 1]] },
	],
	whole: [],
	entire: false,
	others: [],
} as unknown as FilePart;

const chapterOf = (side: "old" | "new", n: number) =>
	side === "new" && [9, 31, 32].includes(n)
		? "ch2"
		: side === "new" && n === 46
			? undefined
			: "ch1";
const TITLE = "<b>Storage</b>";
const chapterLabel = (id: string) =>
	id === "ch2"
		? { number: "2", title: TITLE }
		: { number: "1", title: "Routes" };

const fileOf = (
	clusters: ClusterView[],
	extra: Partial<FileView> = {},
): FileView => ({
	index: 0,
	path: "src/a.ts",
	status: "modified",
	binary: false,
	submodule: false,
	additions: 9,
	deletions: 2,
	clusters,
	done: false,
	reviewed: false,
	crossedOff: false,
	...extra,
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	sideBySide.reset();
});

function setup(
	opts: {
		part?: FilePart | null;
		clusters?: ClusterView[];
		file?: Partial<FileView>;
		/** The since view (from patch set `from`). */
		from?: number;
		/** No `onMark` (the page's toggles only). */
		noMark?: boolean;
	} = {},
) {
	const asked: [number, number][] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL) => {
			const url = new URL(String(input), "http://test");
			if (url.pathname === "/api/files/0/context") {
				const from = Number(url.searchParams.get("newFrom"));
				const to = Number(url.searchParams.get("newTo"));
				asked.push([from, to]);
				const body = Array.from({ length: to - from + 1 }, (_, i) =>
					ctx(from + i - 3, from + i),
				);
				return new Response(JSON.stringify(body), { status: 200 });
			}
			const body =
				url.pathname === "/api/files/0/hunks"
					? opts.from === undefined
						? HUNKS
						: { ...HUNKS, fileLevelShown: true }
					: url.pathname === "/api/comments"
						? { threads: [] }
						: {};
			return new Response(JSON.stringify(body), { status: 200 });
		}),
	);
	const onToggle = vi.fn();
	const onCrossOff = vi.fn();
	const onMark = vi.fn<(changes: StateChange[]) => void>();
	const onChapter = vi.fn();
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const part = opts.part === null ? undefined : (opts.part ?? PART);
	render(
		<QueryClientProvider client={client}>
			<DiffBody
				file={fileOf(opts.clusters ?? CLUSTERS, opts.file)}
				revision="r1"
				onToggle={onToggle}
				onCrossOff={onCrossOff}
				onMark={opts.noMark ? undefined : onMark}
				from={opts.from}
				part={part}
				chapterOf={chapterOf}
				chapterLabel={chapterLabel}
				onChapter={onChapter}
			/>
		</QueryClientProvider>,
	);
	return { onToggle, onCrossOff, onMark, onChapter, asked };
}

const newRows = () =>
	Array.from(
		document.querySelectorAll<HTMLElement>('[data-testid="diff-line"]'),
	)
		.filter((r) => r.dataset.kind !== "context")
		.map((r) => r.dataset.newNo || `-${r.dataset.oldNo}`);
const boxes = () => screen.getAllByRole("checkbox") as HTMLInputElement[];
const ready = () =>
	waitFor(() =>
		expect(
			document.querySelector('[data-testid="hunk-header"]'),
		).not.toBeNull(),
	);

describe("DiffBody with a part", () => {
	it("draws the part's lines only, and names where the rest is", async () => {
		const { onChapter } = setup();
		await ready();
		expect(newRows().sort()).toEqual(
			["-2", "-3", "10", "2", "3", "67", "8"].sort(),
		);
		// No row of a line elsewhere.
		for (const n of ["9", "31", "32", "46"]) {
			expect(
				document.querySelector(`[data-testid="diff-line"][data-new-no="${n}"]`),
			).toBeNull();
		}
		const row = screen.getByRole("button", {
			name: `1 line in chapter 2, ${TITLE}`,
		});
		expect(row.textContent).toBe("1 line in 2›");
		// The title is text: no element from it.
		expect(document.querySelector("b")).toBeNull();
		fireEvent.click(row);
		expect(onChapter).toHaveBeenCalledWith("ch2", { side: "RIGHT", line: 9 });
	});

	it("a stretch of hunks with nothing here is one row that adds them up by chapter", async () => {
		const { onChapter } = setup();
		await ready();
		// Hunks 0 and 3 are drawn; 1 and 2 are the stretch.
		expect(
			document.querySelectorAll('[data-testid="hunk-header"]'),
		).toHaveLength(2);
		const stretch = screen
			.getByRole("button", { name: `2 lines in chapter 2, ${TITLE}` })
			.closest("tbody") as HTMLElement;
		const unplaced = within(stretch).getByRole("button", {
			name: "1 line unplaced",
		});
		expect(unplaced.className).toContain("text-warn");
		fireEvent.click(unplaced);
		expect(onChapter).toHaveBeenCalledWith(UNPLACED, {
			side: "RIGHT",
			line: 46,
		});
	});

	it("each run has its own box, and marks its own lines alone", async () => {
		const { onMark, onToggle } = setup();
		await ready();
		// a, b's line 8, b's line 10, e.
		expect(boxes()).toHaveLength(4);
		fireEvent.click(boxes()[1] as HTMLInputElement);
		expect(onMark).toHaveBeenLastCalledWith([
			{ key: "b", state: "unreviewed", reviewedLines: [[0, 1]] },
		]);
		fireEvent.click(boxes()[2] as HTMLInputElement);
		expect(onMark).toHaveBeenLastCalledWith([
			{ key: "b", state: "unreviewed", reviewedLines: [[2, 3]] },
		]);
		expect(onToggle).not.toHaveBeenCalled();
	});

	it("a box shows its own lines' state, never the cluster's", async () => {
		// b's line 9 (chapter 2's) is unreviewed; 8 and 10 are reviewed.
		setup({
			clusters: CLUSTERS.map((c) =>
				c.key === "b"
					? {
							...c,
							reviewedLines: [
								[0, 1],
								[2, 3],
							],
						}
					: c,
			),
		});
		await ready();
		expect(boxes()[1]?.checked).toBe(true);
		expect(boxes()[2]?.checked).toBe(true);
	});

	it("a ticked box holding a crossed line unticks, and leaves the line crossed", async () => {
		const { onMark } = setup({
			clusters: CLUSTERS.map((c) =>
				c.key === "a"
					? { ...c, reviewedLines: [[0, 3]], crossedLines: [[3, 4]] }
					: c,
			),
		});
		await ready();
		expect(boxes()[0]?.checked).toBe(true);
		fireEvent.click(boxes()[0] as HTMLInputElement);
		expect(onMark).toHaveBeenLastCalledWith([
			{ key: "a", state: "unreviewed", crossedLines: [[3, 4]] },
		]);
	});

	it("the hidden-lines rows between a stretch's hunks aren't drawn; the one before expands up to it", async () => {
		const { asked } = setup();
		await ready();
		const gaps = Array.from(
			document.querySelectorAll('[data-testid="gap-row"]'),
		).map((r) => r.textContent);
		// Before the stretch (12-29), after it (48-65), the tail (69-80): never 34-44.
		expect(gaps.join("|")).not.toMatch(/11 hidden lines/);
		// 12-29 and 48-65 both hide 18 lines: the first is the one before the stretch.
		const before = screen.getAllByRole("button", {
			name: "Load all 18 lines",
		})[0] as HTMLElement;
		fireEvent.click(before);
		await waitFor(() => expect(asked.length).toBeGreaterThan(0));
		expect(asked.every(([, to]) => to <= 29)).toBe(true);
		await waitFor(() =>
			expect(
				document.querySelector('[data-testid="diff-line"][data-new-no="29"]'),
			).not.toBeNull(),
		);
		expect(
			document.querySelector('[data-testid="diff-line"][data-new-no="34"]'),
		).toBeNull();
	});

	it("side by side: the rows span the columns", async () => {
		sideBySide.set(true);
		setup();
		await ready();
		const header = document.querySelector(
			'[data-testid="hunk-header"] td',
		) as HTMLTableCellElement;
		for (const tb of document.querySelectorAll(
			'[data-testid="part-elsewhere"]',
		)) {
			for (const td of tb.querySelectorAll("td"))
				expect(td.colSpan).toBe(header.colSpan);
		}
		expect(document.querySelector('[data-new-no="9"]')).toBeNull();
		expect(
			screen.getByRole("button", { name: `1 line in chapter 2, ${TITLE}` }),
		).toBeTruthy();
	});

	it("a file-level change is drawn only on the card whose part holds it", async () => {
		const withRename = [fileLevel("f1"), ...CLUSTERS];
		setup({ clusters: withRename });
		await ready();
		expect(screen.queryByText("Renamed")).toBeNull();
		cleanup();
		setup({
			clusters: withRename,
			part: { ...PART, whole: ["f1"] } as FilePart,
		});
		await ready();
		expect(screen.getByText("Renamed")).toBeTruthy();
	});

	it("doesn't draw a custom cluster layout", async () => {
		const layout = {
			cuts: [{ o: null, n: 9, by: "human" }],
			joins: [],
		} as unknown as FileView["layout"];
		setup({ part: null, file: { layout } });
		await ready();
		expect(document.querySelector("tbody[data-layout]")).not.toBeNull();
		cleanup();
		setup({ file: { layout } });
		await ready();
		expect(document.querySelector("tbody[data-layout]")).toBeNull();
		expect(boxes()).toHaveLength(4);
	});

	it("the since view never reads a part: part and from draw what from draws", async () => {
		const withRename = [fileLevel("f1"), ...CLUSTERS];
		const drawn = () => ({
			rows: Array.from(
				document.querySelectorAll<HTMLElement>('[data-testid="diff-line"]'),
			).map((r) => `${r.dataset.kind}:${r.dataset.oldNo}:${r.dataset.newNo}`),
			renamed: screen.queryAllByText("Renamed").length,
			boxes: screen.queryAllByRole("checkbox").length,
			elsewhere: document.querySelectorAll('[data-testid="part-elsewhere"]')
				.length,
		});
		setup({ clusters: withRename, part: null, from: 1 });
		await ready();
		await waitFor(() => expect(screen.getByText("Renamed")).toBeTruthy());
		const alone = drawn();
		expect(alone.rows.length).toBeGreaterThan(0);
		cleanup();
		setup({ clusters: withRename, from: 1 });
		await ready();
		await waitFor(() => expect(drawn().rows).toEqual(alone.rows));
		expect(drawn()).toEqual(alone);
		expect(alone.elsewhere).toBe(0);
		expect(alone.renamed).toBe(1);
	});

	it("with a part and no onMark, a run has no box and nothing is called", async () => {
		// Unified (the side-by-side test before this one leaves its rows paired).
		sideBySide.set(false);
		const { onToggle, onCrossOff } = setup({ noMark: true });
		await ready();
		expect(newRows().sort()).toEqual(
			["-2", "-3", "10", "2", "3", "67", "8"].sort(),
		);
		expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
		expect(onToggle).not.toHaveBeenCalled();
		expect(onCrossOff).not.toHaveBeenCalled();
	});

	it("without a part, every line is drawn and nothing names a chapter", async () => {
		setup({ part: null });
		await ready();
		expect(newRows()).toEqual(expect.arrayContaining(["9", "31", "32", "46"]));
		expect(document.querySelector('[data-testid="part-elsewhere"]')).toBeNull();
	});
});

/**
 * All with a split (CAR-537): a cut file's run chips. `chapterOf` comes,
 * changes and goes as a split lands, is replaced or is removed.
 */
describe("DiffBody's run chips on All", () => {
	type ChapterOf = (side: "old" | "new", n: number) => string | undefined;
	function renderAll(of: ChapterOf | undefined, label = chapterLabel) {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const url = new URL(String(input), "http://test");
				if (url.pathname === "/api/files/0/context") {
					const from = Number(url.searchParams.get("newFrom"));
					const to = Number(url.searchParams.get("newTo"));
					const ctxs = Array.from({ length: to - from + 1 }, (_, k) =>
						ctx(from + k - 3, from + k),
					);
					return new Response(JSON.stringify(ctxs), { status: 200 });
				}
				const body =
					url.pathname === "/api/files/0/hunks"
						? HUNKS
						: url.pathname === "/api/comments"
							? { threads: [] }
							: {};
				return new Response(JSON.stringify(body), { status: 200 });
			}),
		);
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const ui = (o: ChapterOf | undefined) => (
			<QueryClientProvider client={client}>
				<DiffBody
					file={fileOf(CLUSTERS)}
					revision="r1"
					onToggle={vi.fn()}
					onCrossOff={vi.fn()}
					onMark={vi.fn()}
					chapterOf={o}
					chapterLabel={label}
					onChapter={vi.fn()}
				/>
			</QueryClientProvider>
		);
		const r = render(ui(of));
		return { rerender: (o: ChapterOf | undefined) => r.rerender(ui(o)) };
	}
	const tbodyOf = (n: number) =>
		document
			.querySelector(`[data-testid="diff-line"][data-new-no="${n}"]`)
			?.closest("tbody") ?? null;
	/** The run chips right above line `n`'s tbody, by name. */
	const chipsAbove = (n: number) => {
		const prev = tbodyOf(n)?.previousElementSibling;
		return prev?.getAttribute("data-testid") === "chapter-run-chips"
			? Array.from(prev.querySelectorAll("button")).map(
					(b) => b.getAttribute("aria-label") ?? "",
				)
			: [];
	};
	// Cluster c (new 31-32) is in chapter 2 under `chapterOf`; under this
	// one, everything but d is in chapter 1: c's chip goes.
	const oneChapter: ChapterOf = (side, n) =>
		side === "new" && n === 46 ? undefined : "ch1";

	it("a cluster's rows stay the same nodes while its chips come, change and go", async () => {
		sideBySide.set(false);
		const { rerender } = renderAll(undefined);
		await ready();
		const c = tbodyOf(31);
		const a = tbodyOf(2);
		expect(c).not.toBeNull();
		expect(chipsAbove(31)).toEqual([]);
		rerender(chapterOf);
		await waitFor(() =>
			expect(chipsAbove(31)).toEqual(["Chapter 2, <b>Storage</b>"]),
		);
		expect(tbodyOf(31)).toBe(c);
		expect(tbodyOf(2)).toBe(a);
		rerender(oneChapter);
		await waitFor(() => expect(chipsAbove(31)).toEqual([]));
		expect(chipsAbove(2)).toEqual(["Chapter 1, Routes"]);
		expect(tbodyOf(31)).toBe(c);
		expect(tbodyOf(2)).toBe(a);
		rerender(undefined);
		await waitFor(() =>
			expect(
				document.querySelector('[data-testid="chapter-run-chips"]'),
			).toBeNull(),
		);
		expect(tbodyOf(31)).toBe(c);
		expect(tbodyOf(2)).toBe(a);
	});

	it("a chapter's title is text in a run's chip: no element from it, its characters in the name", async () => {
		const IMG = "<img src=x onerror=alert(1)>";
		renderAll(chapterOf, (id) =>
			id === "ch2"
				? { number: "2", title: TITLE }
				: { number: "1", title: IMG },
		);
		await waitFor(() =>
			expect(screen.getAllByTestId("chapter-run-chip").length).toBeGreaterThan(
				1,
			),
		);
		const chips = document.querySelectorAll(
			'[data-testid="chapter-run-chips"]',
		);
		for (const el of chips) {
			expect(el.querySelector("b, img")).toBeNull();
		}
		const names = screen
			.getAllByTestId("chapter-run-chip")
			.map((b) => b.getAttribute("aria-label"));
		expect(names).toContain(`Chapter 2, ${TITLE}`);
		expect(names).toContain(`Chapter 1, ${IMG}`);
		expect(
			screen.getAllByRole("button", { name: `Chapter 2, ${TITLE}` }),
		).not.toHaveLength(0);
		expect(screen.getAllByText(TITLE).length).toBeGreaterThan(0);
		expect(screen.getAllByText(IMG).length).toBeGreaterThan(0);
	});
});
