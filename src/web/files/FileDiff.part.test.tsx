// @vitest-environment jsdom
/**
 * A file's card that shows one chapter's part of it (CAR-537, plan Task
 * 8): its header, marks, reset, finish, renderer and threads. In a file of
 * its own: FileDiff.test.tsx's setup renders one card without a part, and
 * stays as it is (without a part nothing changes). Every fixture is
 * invented.
 */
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
import type { LineRanges } from "../../shared/lineRanges";
import type {
	ClusterView,
	DiffLine,
	FileHunks,
	FileView,
	ReviewView,
	StateChange,
} from "../../shared/types";
import { AgentPlacingProvider } from "../agent/placeable";
import { hunksQuery, reviewQuery } from "../api";
import { type FilePart, UNPLACED } from "../chapters/model";
import { resetShowInvisibles, setShowInvisibles } from "../code/Invisibles";
import { UNDO_ARM_MS } from "../confirmArm";
import type { CardId } from "./cards";
import type { DiffThreads } from "./DiffBody";
import { FileDiff } from "./FileDiff";
import { SyncNotices } from "./SyncNotices";
import { stateSyncFor, useReviewView } from "./useSetStates";

vi.mock("./highlight", () => ({
	languageFor: () => null,
	highlightLine: async () => [],
}));

const lines = (
	key: string,
	at: { old: number; removed: number; new: number; added: number },
	over: Partial<ClusterView> = {},
): ClusterView => ({
	key,
	kind: "lines",
	oldStart: at.old,
	oldCount: at.removed,
	newStart: at.new,
	newCount: at.added,
	removed: Array.from({ length: at.removed }, (_, i) => `old ${key} ${i}`),
	added: Array.from({ length: at.added }, (_, i) => `new ${key} ${i}`),
	lines: at.removed + at.added,
	state: "unreviewed",
	...over,
});

const level = (key: string, over: Partial<ClusterView> = {}): ClusterView => ({
	key,
	kind: "file",
	label: "Renamed",
	oldStart: 0,
	oldCount: 0,
	newStart: 0,
	newCount: 0,
	removed: [],
	added: [],
	lines: 0,
	state: "unreviewed",
	...over,
});

const fileOf = (
	clusters: ClusterView[],
	over: Partial<FileView> = {},
): FileView => ({
	index: 0,
	path: "src/a.ts",
	status: "modified",
	binary: false,
	submodule: false,
	additions: 2,
	deletions: 2,
	clusters,
	done: clusters.every((c) => c.state !== "unreviewed"),
	reviewed: clusters.every((c) => c.state === "reviewed"),
	crossedOff: clusters.every((c) => c.state === "crossed-off"),
	...over,
});

const view = (f: FileView): ReviewView => ({
	revision: "r1",
	patchset: 1,
	files: [f],
	progress: {
		clusters: { total: 1, reviewed: 0, crossedOff: 0 },
		lines: { total: 2, reviewed: 0, crossedOff: 0 },
		files: { total: 1, reviewed: 0, crossedOff: 0, done: 0 },
	},
});

const ctx = (oldNo: number, newNo: number): DiffLine => ({
	kind: "context",
	oldNo,
	newNo,
	text: `line ${newNo}`,
});
const del = (n: number, key: string): DiffLine => ({
	kind: "del",
	oldNo: n,
	text: `old ${n}`,
	clusterKey: key,
});
const add = (n: number, key: string): DiffLine => ({
	kind: "add",
	newNo: n,
	text: `new ${n}`,
	clusterKey: key,
});

/** A part of one file; `counted` isn't read by the card (it counts the clusters shown). */
const partOf = (
	chapter: string,
	pieces: { key: string; owns: LineRanges }[],
	whole: string[] = [],
	entire = false,
): FilePart => ({
	chapter,
	index: 0,
	pieces,
	whole,
	counted: fileOf([]),
	lines: 0,
	added: 0,
	removed: 0,
	entire,
	others: [],
});

// The cut file: cluster "cut" (old 5-6 removed, new 5-6 added: lines 0-1
// removed, 2-3 added), and two file-level changes "f" and "g".
const cut = (over: Partial<ClusterView> = {}) =>
	lines("cut", { old: 5, removed: 2, new: 5, added: 2 }, over);
const cutHunks: FileHunks = {
	newLineCount: 20,
	hunks: [
		{
			oldStart: 4,
			oldCount: 4,
			newStart: 4,
			newCount: 4,
			lines: [
				ctx(4, 4),
				del(5, "cut"),
				del(6, "cut"),
				add(5, "cut"),
				add(6, "cut"),
				ctx(7, 7),
			],
		},
	],
};
/** A holds the removed half and "f"; B the added half and "g". */
const A = partOf("A", [{ key: "cut", owns: [[0, 2]] }], ["f"]);
const B = partOf("B", [{ key: "cut", owns: [[2, 4]] }], ["g"]);
const cutChapterOf = (side: "old" | "new", line: number) =>
	side === "old" && (line === 5 || line === 6) ? "A" : "B";
const label = (chapter: string) => ({ title: `Chapter ${chapter}` });

interface Card {
	card: string;
	part?: FilePart;
	onFinished?: () => void;
}

interface Extra {
	threads?: DiffThreads;
	since?: number;
	chapterOf?: (side: "old" | "new", line: number) => string | undefined;
}

function Cards({ cards, extra }: { cards: Card[]; extra: Extra }) {
	const { data } = useReviewView();
	const shown = data?.files[0];
	return (
		<AgentPlacingProvider value={{ placements: null, until: null }}>
			{shown &&
				cards.map((c) => (
					<FileDiff
						key={c.card}
						file={shown}
						card={c.card as CardId}
						part={c.part}
						chapterOf={extra.chapterOf ?? cutChapterOf}
						chapterLabel={label}
						onChapter={() => {}}
						revision="r1"
						unit="lines"
						onFinished={c.onFinished}
						threads={extra.threads}
						since={extra.since}
						sinceInterdiff={
							extra.since === undefined ? undefined : "unavailable"
						}
					/>
				))}
			<SyncNotices />
		</AgentPlacingProvider>
	);
}

/** Applies a POST's changes to the file, as the server would. */
function apply(f: FileView, changes: StateChange[]): FileView {
	const next = new Map(changes.map((c) => [c.key, c]));
	const clusters = f.clusters.map((c) => {
		const ch = next.get(c.key);
		if (!ch) return c;
		const { reviewedLines: _, crossedLines: __, ...rest } = c;
		return {
			...rest,
			state: ch.state,
			...(ch.reviewedLines ? { reviewedLines: ch.reviewedLines } : {}),
			...(ch.crossedLines ? { crossedLines: ch.crossedLines } : {}),
		};
	});
	return fileOf(clusters, { path: f.path });
}

function setup(
	f: FileView,
	cards: Card[],
	extra: Extra = {},
	opts: {
		hunks?: FileHunks;
		/** Each POST waits for this before it is answered. */
		hold?: Promise<void>;
	} = {},
) {
	let current = f;
	const fetchMock = vi.fn(
		async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input), "http://test");
			if (url.pathname === "/api/files/0/hunks") {
				return new Response(JSON.stringify(opts.hunks ?? cutHunks));
			}
			if (url.pathname === "/api/review/states" && init?.method === "POST") {
				await opts.hold;
				current = apply(current, JSON.parse(String(init.body)).changes);
				return new Response(JSON.stringify(view(current)));
			}
			if (url.pathname === "/api/review") {
				return new Response(JSON.stringify(view(current)));
			}
			return new Response("{}", { status: 404 });
		},
	);
	vi.stubGlobal("fetch", fetchMock);
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	queryClient.setQueryDefaults(reviewQuery().queryKey, {
		staleTime: Number.POSITIVE_INFINITY,
	});
	queryClient.setQueryData(reviewQuery().queryKey, view(f));
	render(
		<QueryClientProvider client={queryClient}>
			<Cards cards={cards} extra={extra} />
		</QueryClientProvider>,
	);
	const posts = () =>
		fetchMock.mock.calls
			.filter(([, init]) => init?.method === "POST")
			.map(([, init]) => JSON.parse(String(init?.body)).changes);
	return {
		queryClient,
		posts,
		sync: () => stateSyncFor(queryClient).getState(),
		user: userEvent.setup(),
	};
}

const cardEl = (card: string) => {
	const el = document.querySelector<HTMLElement>(`[data-card="${card}"]`);
	if (!el) throw new Error(`no card ${card}`);
	return el;
};
const inCard = (card: string) => within(cardEl(card));
const meter = (card: string) =>
	inCard(card).getByRole("progressbar", { name: "File progress" });

let clock = 1000;
const tick = (ms = UNDO_ARM_MS) => {
	clock += ms;
};

describe("FileDiff with a part (CAR-537)", () => {
	beforeEach(() => {
		setShowInvisibles(false);
		clock = 1000;
		vi.spyOn(performance, "now").mockImplementation(() => clock);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		localStorage.clear();
		resetShowInvisibles();
		cleanup();
		vi.unstubAllGlobals();
	});

	it("the meter counts the part: its own lines, from their own marks", () => {
		// The other half reviewed: this card is still 0 of its 2 lines.
		setup(fileOf([cut({ reviewedLines: [[2, 4]] }), level("f"), level("g")]), [
			{ card: "A", part: A },
			{ card: "B", part: B },
		]);
		expect(meter("A")).toHaveTextContent("0 / 2 lines");
		expect(meter("B")).toHaveTextContent("2 / 2 lines");
		// B's file-level change "g" is left: B isn't finished.
		expect(cardEl("B")).not.toHaveAttribute("data-finished");
		expect(
			cardEl("B").querySelector("header[data-finished]"),
		).not.toBeInTheDocument();
	});

	it("a part with no cluster reads Nothing to read", () => {
		setup(fileOf([cut(), level("f")]), [{ card: "E", part: partOf("E", []) }]);
		expect(meter("E")).toHaveTextContent("Nothing to read");
	});

	it("Mark remaining marks the part's own lines and the file-level changes it names, nothing else", async () => {
		const { posts, user } = setup(fileOf([cut(), level("f"), level("g")]), [
			{ card: "A", part: A },
		]);
		await user.click(
			inCard("A").getByRole("button", { name: "Mark remaining reviewed" }),
		);
		await waitFor(() =>
			expect(posts()[0]).toEqual([
				{ key: "cut", state: "unreviewed", reviewedLines: [[0, 2]] },
				{ key: "f", state: "reviewed" },
			]),
		);
	});

	it("cross off the rest crosses off the part's open lines only, keeping what is marked", async () => {
		const { posts, user } = setup(
			fileOf([
				cut({ reviewedLines: [[0, 1]] }),
				level("f", { state: "reviewed" }),
			]),
			[{ card: "A", part: A }],
		);
		await user.click(inCard("A").getByRole("button", { name: /^Cross off/ }));
		await waitFor(() =>
			expect(posts()[0]).toEqual([
				{
					key: "cut",
					state: "unreviewed",
					reviewedLines: [[0, 1]],
					crossedLines: [[1, 2]],
				},
			]),
		);
	});

	it("the reset asks first, and leaves the other half and the other part's file-level change", async () => {
		const { posts, user } = setup(
			fileOf([
				cut({ state: "reviewed" }),
				level("f", { state: "reviewed" }),
				level("g", { state: "reviewed" }),
			]),
			[{ card: "A", part: A }],
		);
		const undo = inCard("A").getByRole("button", { name: "Unmark reviewed" });
		await user.click(undo);
		expect(undo).toHaveAccessibleName(
			/^Remove all .* markings from this file\?$/,
		);
		expect(posts()).toEqual([]);
		tick();
		await user.click(undo);
		await waitFor(() =>
			expect(posts()[0]).toEqual([
				{ key: "cut", state: "unreviewed", reviewedLines: [[2, 4]] },
				{ key: "f", state: "unreviewed" },
			]),
		);
	});

	it("no reset while a line of the part is left, though the rest of the file is marked", () => {
		setup(
			fileOf([
				cut({ reviewedLines: [[1, 4]] }),
				level("f", { state: "reviewed" }),
			]),
			[{ card: "A", part: A }],
		);
		expect(
			inCard("A").queryByRole("button", { name: "Unmark reviewed" }),
		).toBeNull();
		expect(
			inCard("A").getByRole("button", { name: "Mark remaining reviewed" }),
		).toBeInTheDocument();
	});

	it("the last box closes the card while the file still has unreviewed lines elsewhere", async () => {
		const onFinished = vi.fn();
		const mine = partOf("A", [{ key: "cut", owns: [[0, 2]] }]);
		const { posts, user } = setup(fileOf([cut(), level("f")]), [
			{ card: "A", part: mine, onFinished },
		]);
		await user.click(inCard("A").getByRole("button", { name: "Expand file" }));
		const box = await inCard("A").findByRole("checkbox", {
			name: "Mark cluster reviewed",
		});
		// The card draws only its run's box: the file-level row is another part's.
		expect(inCard("A").getAllByRole("checkbox")).toHaveLength(1);
		tick();
		await user.click(box);
		expect(onFinished).toHaveBeenCalledTimes(1);
		await waitFor(() =>
			expect(posts()[0]).toEqual([
				{ key: "cut", state: "unreviewed", reviewedLines: [[0, 2]] },
			]),
		);
	});

	it("a mark that leaves a line of the part unreviewed doesn't close it", async () => {
		const onFinished = vi.fn();
		// A holds the removed half and "f": the box leaves "f".
		const { posts, user } = setup(fileOf([cut(), level("f"), level("g")]), [
			{ card: "A", part: A, onFinished },
		]);
		await user.click(inCard("A").getByRole("button", { name: "Expand file" }));
		await inCard("A").findAllByRole("checkbox");
		const box = inCard("A")
			.getAllByRole("checkbox", { name: "Mark cluster reviewed" })
			.find((b) => b.closest("[data-file-level]") === null);
		expect(box).toBeDefined();
		tick();
		await user.click(box as HTMLElement);
		await waitFor(() => expect(posts()).toHaveLength(1));
		expect(onFinished).not.toHaveBeenCalled();
	});

	it("two quick marks on the two halves of one cluster store both", async () => {
		let release = () => {};
		const hold = new Promise<void>((r) => {
			release = r;
		});
		const A1 = partOf("A", [{ key: "cut", owns: [[0, 2]] }]);
		const B1 = partOf("B", [{ key: "cut", owns: [[2, 4]] }]);
		const { posts, sync, user } = setup(
			fileOf([cut()]),
			[
				{ card: "A", part: A1 },
				{ card: "B", part: B1 },
			],
			{},
			{ hold },
		);
		await user.click(inCard("A").getByRole("button", { name: "Expand file" }));
		await user.click(inCard("B").getByRole("button", { name: "Expand file" }));
		const boxA = await inCard("A").findByRole("checkbox", {
			name: "Mark cluster reviewed",
		});
		const boxB = await inCard("B").findByRole("checkbox", {
			name: "Mark cluster reviewed",
		});
		tick();
		await user.click(boxA);
		// A's mark is still on its way: B's is built on it.
		expect(sync().pending.size).toBeGreaterThan(0);
		tick();
		await user.click(boxB);
		await act(async () => release());
		await waitFor(() => expect(sync().pending.size).toBe(0));
		expect(posts().at(-1)).toEqual([{ key: "cut", state: "reviewed" }]);
		expect(meter("A")).toHaveTextContent("2 / 2 lines");
		expect(meter("B")).toHaveTextContent("2 / 2 lines");
	});

	it("a cut Markdown file shows as text; one whole in its part keeps Rendered", () => {
		const md = (part: FilePart) =>
			setup(fileOf([cut()], { path: "doc/a.md", markdownBlocks: true }), [
				{ card: part.chapter, part },
			]);
		md(partOf("A", [{ key: "cut", owns: [[0, 2]] }]));
		expect(cardEl("A")).toHaveAttribute("data-renderer", "text");
		cleanup();
		md(partOf("W", [{ key: "cut", owns: [[0, 4]] }], [], true));
		expect(cardEl("W")).toHaveAttribute("data-renderer", "markdown");
	});

	it("with `since`, a part is ignored: the card counts, marks and resets the whole file as since alone does", async () => {
		const f = fileOf([cut(), level("f"), level("g")]);
		const run = async (part?: FilePart) => {
			const { posts, user } = setup(f, [{ card: "S", part }], { since: 1 });
			const read = meter("S").textContent;
			await user.click(
				inCard("S").getByRole("button", { name: "Mark remaining reviewed" }),
			);
			await waitFor(() => expect(posts()).toHaveLength(1));
			const sent = posts()[0];
			cleanup();
			vi.unstubAllGlobals();
			return { read, sent };
		};
		const alone = await run();
		const withPart = await run(A);
		expect(withPart).toEqual(alone);
		expect(alone.read).toContain("0 / 4 lines");
		expect(alone.sent).toEqual([
			{ key: "cut", state: "reviewed" },
			{ key: "f", state: "reviewed" },
			{ key: "g", state: "reviewed" },
		]);
	});
});

describe("FileDiff with a part: which threads a card shows (CAR-537)", () => {
	beforeEach(() => {
		setShowInvisibles(false);
		vi.spyOn(performance, "now").mockImplementation(() => clock);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		localStorage.clear();
		resetShowInvisibles();
		cleanup();
		vi.unstubAllGlobals();
	});
	// One file cut over chapters A and B and Unplaced: hunk 0 holds c1
	// (A's, old/new 3) and c2 (B's, old/new 5) with context between;
	// hunk 1 holds c3 (unplaced, new 21). Lines 8-19 are a gap.
	const c1 = lines("c1", { old: 3, removed: 1, new: 3, added: 1 });
	const c2 = lines("c2", { old: 5, removed: 1, new: 5, added: 1 });
	const c3 = lines("c3", { old: 20, removed: 0, new: 21, added: 1 });
	const threeHunks: FileHunks = {
		newLineCount: 30,
		hunks: [
			{
				oldStart: 2,
				oldCount: 5,
				newStart: 2,
				newCount: 5,
				lines: [
					ctx(2, 2),
					del(3, "c1"),
					add(3, "c1"),
					ctx(4, 4),
					del(5, "c2"),
					add(5, "c2"),
					ctx(6, 6),
				],
			},
			{
				oldStart: 20,
				oldCount: 2,
				newStart: 20,
				newCount: 3,
				lines: [ctx(20, 20), add(21, "c3"), ctx(21, 22)],
			},
		],
	};
	const PA = partOf("A", [{ key: "c1", owns: [[0, 2]] }]);
	const PB = partOf("B", [{ key: "c2", owns: [[0, 2]] }]);
	const PU = partOf(UNPLACED, [{ key: "c3", owns: [[0, 1]] }]);
	const chapterOf = (_: "old" | "new", n: number) =>
		n === 3 ? "A" : n === 5 ? "B" : undefined;
	const head = "h".repeat(40);
	const thread = (id: string, line: number | null) =>
		({
			id,
			loaded: true,
			path: "src/a.ts",
			line,
			currentLine: line,
			excerpt: id,
			html: `<p>${id}</p>`,
			body: id,
			createdAt: "2026-01-01T00:00:00Z",
			lastActivityAt: "2026-01-01T00:00:00Z",
			author: "rev",
			avatarUrl: "",
			participants: [],
			bot: false,
			commentCount: 1,
			hasReply: false,
			outdated: false,
			resolved: false,
			code: null,
			anchor:
				line === null
					? null
					: {
							path: "src/a.ts",
							commit: head,
							side: "RIGHT",
							line,
							startSide: "RIGHT",
							startLine: line,
							at: "2026-01-01T00:00:00Z",
						},
			commit: head,
			subject: line === null ? "file" : "line",
			attention: [],
			yourTurn: false,
			viewerCan: { reply: false, resolve: false, unresolve: false },
		}) as unknown as DiffThreads["threads"][number];
	// On B's line, on the unplaced line, on the file, on a context line
	// of hunk 0 (drawn on A's card and B's), and in the gap.
	const threads: DiffThreads = {
		readId: "r",
		snapshotHead: head,
		threads: [
			thread("TB", 5),
			thread("TU", 21),
			thread("TF", null),
			thread("TC", 4),
			thread("TG", 12),
		],
	};
	const show = () =>
		setup(
			fileOf([c1, c2, c3]),
			[
				{ card: "A", part: PA },
				{ card: "B", part: PB },
				{ card: "U", part: PU },
			],
			{ threads, chapterOf },
			{ hunks: threeHunks },
		);
	/** The closed header's count of threads (each has one comment). */
	const headerCount = (card: string) => {
		const b = inCard(card).queryByRole("button", {
			name: /comments? in this file/,
		});
		return b
			? Number(/^(\d+)/.exec(b.getAttribute("aria-label") ?? "")?.[1])
			: 0;
	};
	const onLine = (card: string, n: number) =>
		inCard(card).queryByRole("button", {
			name: new RegExp(`comments? on line ${n}\\b`),
		}) !== null;

	it("before the hunks are in: file threads, lines the part owns and lines no cluster changes; never a line another part owns", () => {
		show();
		// A: TF, TC, TG. B: TF, TB, TC, TG. U: TF, TU, TC, TG.
		expect(headerCount("A")).toBe(3);
		expect(headerCount("B")).toBe(4);
		expect(headerCount("U")).toBe(4);
	});

	it("once the hunks are in, each card counts what it shows, and every thread is on at least one card", async () => {
		const { queryClient } = show();
		// The hunks in the cache (as after an earlier open): the closed card reads them.
		await act(async () => {
			queryClient.setQueryData(hunksQuery("r1", 0).queryKey, threeHunks);
		});
		// A: TF, TC, TG. B: TF, TB, TC, TG. U: TF, TU, TG (hunk 0 is a stretch there).
		await waitFor(() => expect(headerCount("U")).toBe(3));
		expect(headerCount("A")).toBe(3);
		expect(headerCount("B")).toBe(4);
	});

	it("open, a thread shows on the card whose part owns its line; a context line's on both cards that draw it; a file thread on all", async () => {
		const { user } = show();
		for (const card of ["A", "B", "U"]) {
			await user.click(
				inCard(card).getByRole("button", { name: "Expand file" }),
			);
		}
		await waitFor(() => expect(onLine("B", 5)).toBe(true));
		await waitFor(() => expect(onLine("U", 21)).toBe(true));
		// B's line: B only. The unplaced line: Unplaced only.
		expect(onLine("A", 5)).toBe(false);
		expect(onLine("U", 5)).toBe(false);
		expect(onLine("A", 21)).toBe(false);
		expect(onLine("B", 21)).toBe(false);
		// A context line of hunk 0: on A and B, not on Unplaced (a stretch there).
		expect(onLine("A", 4)).toBe(true);
		expect(onLine("B", 4)).toBe(true);
		expect(onLine("U", 4)).toBe(false);
		// The file thread: on every card.
		for (const card of ["A", "B", "U"]) {
			expect(
				inCard(card).getByRole("button", { name: /^1 comment on this file/ }),
			).toBeInTheDocument();
		}
	});
});
