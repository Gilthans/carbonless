// @vitest-environment jsdom
/**
 * A file's card that shows one chapter's part of it (CAR-537, plan Task
 * 8): its header, marks, reset, finish, renderer and threads. In a file of
 * its own: FileDiff.test.tsx's setup renders one card without a part, and
 * stays as it is (without a part nothing changes). Every fixture is
 * invented.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentThread } from "../../shared/agent";
import type { LineRanges } from "../../shared/lineRanges";
import type { SincePiece } from "../../shared/pieces";
import type {
	ClusterView,
	DiffLine,
	FileHunks,
	FileView,
	ReviewView,
	StateChange,
} from "../../shared/types";
import { agentThreadsQuery } from "../agent/api";
import { AgentPlacingProvider } from "../agent/placeable";
import { hunksQuery, reviewQuery } from "../api";
import { type FilePart, UNPLACED } from "../chapters/model";
import type { SincePart } from "../chapters/sinceModel";
import { resetShowInvisibles, setShowInvisibles } from "../code/Invisibles";
import { UNDO_ARM_MS } from "../confirmArm";
import { ignoreWhitespace } from "../viewSettings";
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
/** The cut cluster's one since piece: A holds its removed half, B its added half. */
const piece: SincePiece = {
	hunk: 0,
	line: 1,
	key: "cut",
	owns: [[0, 4]],
	old: [[5, 7]],
	new: [[5, 7]],
};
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
	/** A since page's card (CAR-538), with `extra.sinceParts`. */
	sincePart?: SincePart;
	/** With `sincePart`: its header's +n −m (FilesPage's sinceCountOf). */
	sinceCount?: { additions: number; deletions: number };
	onFinished?: () => void;
}

interface Extra {
	threads?: DiffThreads;
	since?: number;
	/** Every since part of the file, and its since pieces (the answer's). */
	sinceParts?: SincePart[];
	sincePieces?: SincePiece[];
	/** The since answer has the interdiff (default: unavailable). */
	interdiff?: boolean;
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
							extra.since === undefined
								? undefined
								: extra.interdiff
									? "available"
									: "unavailable"
						}
						sincePart={c.sincePart}
						sinceCount={c.sinceCount}
						sinceParts={extra.sinceParts}
						sinceAfter={extra.sinceParts && (() => extra.sinceParts ?? [])}
						sincePieces={extra.sincePieces}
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
		ignoreWhitespace.reset();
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
		// The other half reviewed (the cluster is mixed), this half one line left.
		setup(
			fileOf([
				cut({ reviewedLines: [[1, 4]] }),
				level("f", { state: "reviewed" }),
				level("g", { state: "reviewed" }),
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
		// The other half reviewed (the cluster is mixed), this half one line
		// left; the box marks A's file-level change "f", leaving that line.
		const { posts, user } = setup(
			fileOf([
				cut({ reviewedLines: [[1, 4]] }),
				level("f"),
				level("g", { state: "reviewed" }),
			]),
			[{ card: "A", part: A, onFinished }],
		);
		await user.click(inCard("A").getByRole("button", { name: "Expand file" }));
		await inCard("A").findAllByRole("checkbox");
		const box = inCard("A")
			.getAllByRole("checkbox", { name: "Mark cluster reviewed" })
			.find((b) => {
				// The file-level row's box: its nearest row naming "Renamed", no line.
				let e = b.parentElement;
				while (e && !e.textContent?.includes("Renamed")) e = e.parentElement;
				return e !== null && !e.textContent?.includes("new 5");
			});
		expect(box).toBeDefined();
		tick();
		await user.click(box as HTMLElement);
		await waitFor(() =>
			expect(posts()).toEqual([[{ key: "f", state: "reviewed" }]]),
		);
		expect(onFinished).not.toHaveBeenCalled();
	});

	it("forged pieces: Mark remaining writes nothing to another part's file-level change, nor past the cluster's lines", async () => {
		const forged = partOf(
			"A",
			[
				{ key: "cut", owns: [[2, 10]] },
				{ key: "g", owns: [[0, 1]] },
			],
			["f"],
		);
		const { posts, user } = setup(fileOf([cut(), level("f"), level("g")]), [
			{ card: "A", part: forged },
		]);
		await user.click(
			inCard("A").getByRole("button", { name: "Mark remaining reviewed" }),
		);
		await waitFor(() =>
			expect(posts()[0]).toEqual([
				{ key: "cut", state: "unreviewed", reviewedLines: [[2, 4]] },
				{ key: "f", state: "reviewed" },
			]),
		);
	});

	it("forged pieces: cross off the rest stays on the part's own lines", async () => {
		const forged = partOf("A", [
			{ key: "cut", owns: [[0, 9]] },
			{ key: "g", owns: [[0, 1]] },
		]);
		const { posts, user } = setup(
			fileOf([cut({ reviewedLines: [[0, 1]] }), level("g")]),
			[{ card: "A", part: forged }],
		);
		await user.click(inCard("A").getByRole("button", { name: /^Cross off/ }));
		await waitFor(() =>
			expect(posts()[0]).toEqual([
				{
					key: "cut",
					state: "unreviewed",
					reviewedLines: [[0, 1]],
					crossedLines: [[1, 4]],
				},
			]),
		);
	});

	it("forged pieces: a range past the cluster, an empty piece and a piece of no cluster leave a finished part finished, its reset on its own lines", async () => {
		const z = lines("z", { old: 30, removed: 0, new: 30, added: 1 });
		const forged = partOf("A", [
			{ key: "cut", owns: [[2, 10]] },
			{ key: "z", owns: [] },
			{ key: "nope", owns: [[0, 3]] },
		]);
		const { posts, user } = setup(
			fileOf([cut({ reviewedLines: [[2, 4]] }), z]),
			[{ card: "A", part: forged }],
		);
		expect(meter("A")).toHaveTextContent("2 / 2 lines");
		expect(
			cardEl("A").querySelector("header[data-finished]"),
		).toBeInTheDocument();
		expect(
			inCard("A").queryByRole("button", { name: "Mark remaining reviewed" }),
		).toBeNull();
		const undo = inCard("A").getByRole("button", { name: "Unmark reviewed" });
		await user.click(undo);
		tick();
		await user.click(undo);
		await waitFor(() =>
			expect(posts()[0]).toEqual([{ key: "cut", state: "unreviewed" }]),
		);
	});

	it("a forged piece past the cluster's lines: the last box finishes the header with the card", async () => {
		const onFinished = vi.fn();
		const forged = partOf("A", [{ key: "cut", owns: [[0, 9]] }]);
		const { posts, user } = setup(fileOf([cut({ reviewedLines: [[1, 4]] })]), [
			{ card: "A", part: forged, onFinished },
		]);
		await user.click(inCard("A").getByRole("button", { name: "Expand file" }));
		const box = await inCard("A").findByRole("checkbox", {
			name: /cluster reviewed/,
		});
		tick();
		await user.click(box);
		expect(onFinished).toHaveBeenCalledTimes(1);
		await waitFor(() => expect(posts()).toHaveLength(1));
		expect(JSON.stringify(posts()[0])).not.toMatch(/9/);
		await waitFor(() =>
			expect(
				cardEl("A").querySelector("header[data-finished]"),
			).toBeInTheDocument(),
		);
	});

	it("the header's +X -Y counts the part's lines, as its hover says", () => {
		const mine = {
			...partOf("A", [{ key: "cut", owns: [[0, 2]] }]),
			added: 0,
			removed: 2,
		};
		setup(fileOf([cut()], { additions: 40, deletions: 10 }), [
			{ card: "A", part: mine },
		]);
		const count = inCard("A").getByTestId("change-count");
		expect(count).toHaveTextContent("+0");
		expect(count).toHaveTextContent("2");
		expect(count).not.toHaveTextContent("40");
		expect(count).not.toHaveTextContent("10");
	});

	it("with Ignore whitespace on, the card closes by what its header counts", async () => {
		const ws = lines(
			"ws",
			{ old: 10, removed: 1, new: 10, added: 1 },
			{ whitespaceOnly: true },
		);
		const wsHunks: FileHunks = {
			newLineCount: 20,
			hunks: [
				...cutHunks.hunks,
				{
					oldStart: 9,
					oldCount: 3,
					newStart: 9,
					newCount: 3,
					lines: [ctx(9, 9), del(10, "ws"), add(10, "ws"), ctx(11, 11)],
				},
			],
		};
		const mine = partOf("A", [
			{ key: "cut", owns: [[0, 2]] },
			{ key: "ws", owns: [[0, 2]] },
		]);
		const run = async (ignore: boolean) => {
			ignoreWhitespace.set(ignore);
			const onFinished = vi.fn();
			const { posts, user } = setup(
				fileOf([cut(), ws]),
				[{ card: "A", part: mine, onFinished }],
				{},
				{ hunks: wsHunks },
			);
			await user.click(
				inCard("A").getByRole("button", { name: "Expand file" }),
			);
			const boxes = await inCard("A").findAllByRole("checkbox", {
				name: "Mark cluster reviewed",
			});
			tick();
			await user.click(boxes[0] as HTMLElement);
			await waitFor(() =>
				expect(posts()[0]).toEqual([
					{ key: "cut", state: "unreviewed", reviewedLines: [[0, 2]] },
				]),
			);
			const closed = onFinished.mock.calls.length;
			cleanup();
			vi.unstubAllGlobals();
			return closed;
		};
		expect(await run(true)).toBe(1);
		expect(await run(false)).toBe(0);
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
			const { posts, user } = setup(f, [{ card: "S", part }], {
				since: 1,
				interdiff: true,
				sincePieces: [piece],
			});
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
		expect(alone.sent).toEqual([{ key: "cut", state: "reviewed" }]);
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
		ignoreWhitespace.reset();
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

	it("open, a thread shows on the card whose part owns its line; a context line's and the gap's on each card that draws them; a file thread on all; each card's closed count is what it shows open", async () => {
		const { queryClient, user } = show();
		await act(async () => {
			queryClient.setQueryData(hunksQuery("r1", 0).queryKey, threeHunks);
		});
		await waitFor(() => expect(headerCount("U")).toBe(3));
		const closed = Object.fromEntries(
			["A", "B", "U"].map((card) => [card, headerCount(card)]),
		);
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
		// The gap between the hunks: every card draws it, so on each.
		const inGap = (card: string) =>
			inCard(card).queryByRole("button", {
				name: /^1 comment on hidden lines? /,
			}) !== null;
		for (const card of ["A", "B", "U"]) {
			expect(inGap(card)).toBe(true);
		}
		// The file thread: on every card.
		const fileThread = (card: string) =>
			inCard(card).queryByRole("button", {
				name: /^1 comment on this file/,
			}) !== null;
		for (const card of ["A", "B", "U"]) {
			expect(fileThread(card)).toBe(true);
		}
		// Each card's closed count equals the threads it shows open.
		for (const card of ["A", "B", "U"]) {
			const shown =
				(fileThread(card) ? 1 : 0) +
				(inGap(card) ? 1 : 0) +
				[4, 5, 21].filter((n) => onLine(card, n)).length;
			expect(shown).toBe(closed[card]);
		}
	});

	it("a since page's cards (CAR-538): a thread shows on the card that draws its line, never behind another's fold row; each closed count is what it shows open; the header counts the part's lines", async () => {
		const withBase = (l: DiffLine): DiffLine =>
			l.kind === "del" && l.oldNo !== undefined ? { ...l, baseNo: l.oldNo } : l;
		const sincePieces: SincePiece[] = [
			{
				hunk: 0,
				line: 1,
				key: "c1",
				owns: [[0, 2]],
				old: [[3, 4]],
				new: [[3, 4]],
			},
			{
				hunk: 0,
				line: 4,
				key: "c2",
				owns: [[0, 2]],
				old: [[5, 6]],
				new: [[5, 6]],
			},
			{ hunk: 1, line: 1, key: "c3", owns: [[0, 1]], old: [], new: [[21, 22]] },
		];
		const sinceHunks: FileHunks = {
			...threeHunks,
			hunks: threeHunks.hunks.map((h) => ({
				...h,
				lines: h.lines.map(withBase),
			})),
			pieces: sincePieces,
		};
		const sincePart = (
			chapter: string,
			key: string,
			owns: LineRanges,
		): SincePart => ({
			chapter,
			index: 0,
			path: "src/a.ts",
			pieces: [{ key, owns }],
			whole: [],
			rests: [],
			units: [
				{
					index: 0,
					path: "src/a.ts",
					kind: "reworked",
					lines: 2,
					state: "unreviewed",
					open: 2,
					cluster: key,
				},
			],
		});
		const SA = sincePart("A", "c1", [[0, 2]]);
		const SB = sincePart("B", "c2", [[0, 2]]);
		const SU = sincePart(UNPLACED, "c3", [[0, 1]]);
		const sinceThreads: DiffThreads = {
			...threads,
			threads: [thread("TA", 3), thread("TB", 5), thread("TU", 21)],
		};
		const { queryClient, user } = setup(
			fileOf([c1, c2, c3], { additions: 9, deletions: 9 }),
			[
				{
					card: "A",
					sincePart: SA,
					sinceCount: { additions: 3, deletions: 4 },
				},
				{ card: "B", sincePart: SB },
				{ card: "U", sincePart: SU },
			],
			{
				threads: sinceThreads,
				since: 1,
				interdiff: true,
				sinceParts: [SA, SB, SU],
				sincePieces,
			},
			{ hunks: sinceHunks },
		);
		await act(async () => {
			queryClient.setQueryData(hunksQuery("r1", 0, 1).queryKey, sinceHunks);
		});
		// A's header counts its part's lines, not the file's.
		const count = inCard("A").getByTestId("change-count");
		expect(count).toHaveTextContent("+3");
		expect(count).toHaveTextContent("4");
		expect(count).not.toHaveTextContent("9");
		// Closed, once the hunks are in: each card counts its own thread.
		await waitFor(() => expect(headerCount("U")).toBe(1));
		expect(headerCount("A")).toBe(1);
		expect(headerCount("B")).toBe(1);
		for (const card of ["A", "B", "U"]) {
			await user.click(
				inCard(card).getByRole("button", { name: "Expand file" }),
			);
		}
		await waitFor(() => expect(onLine("A", 3)).toBe(true));
		await waitFor(() => expect(onLine("B", 5)).toBe(true));
		await waitFor(() => expect(onLine("U", 21)).toBe(true));
		expect(onLine("A", 5)).toBe(false);
		expect(onLine("A", 21)).toBe(false);
		expect(onLine("B", 3)).toBe(false);
		expect(onLine("U", 3)).toBe(false);
		expect(onLine("U", 5)).toBe(false);
	});

	it("a since page's cards before their hunks are in (CAR-539): a thread counts on one card of the file, a since-only line's on the part that holds it, one no part places on the first card; the counts add up to the file's threads", () => {
		const sincePieces: SincePiece[] = [
			{
				hunk: 0,
				line: 1,
				key: "c1",
				owns: [[0, 2]],
				old: [[3, 4]],
				new: [[3, 4]],
			},
			{
				hunk: 0,
				line: 4,
				key: "c2",
				owns: [[0, 2]],
				old: [[5, 6]],
				new: [[5, 6]],
			},
			// Since-only: head lines 10 and 11, no cluster's.
			{ hunk: 1, line: 1, owns: null, old: [], new: [[10, 12]] },
		];
		const part = (
			chapter: string,
			key: string,
			whole: number[],
		): SincePart => ({
			chapter,
			index: 0,
			path: "src/a.ts",
			pieces: [{ key, owns: [[0, 2]] }],
			whole,
			rests: [],
			units: [
				{
					index: 0,
					path: "src/a.ts",
					kind: "reworked",
					lines: 2,
					state: "unreviewed",
					open: 2,
					cluster: key,
				},
			],
		});
		const SA = part("A", "c1", []);
		const SB = part("B", "c2", [2]);
		const all = [
			thread("TA", 3),
			thread("TB", 5),
			// The since-only lines: B's.
			thread("TS", 10),
			thread("TS2", 11),
			// A context line and a gap's: no part places them.
			thread("TC", 4),
			thread("TG", 15),
		];
		setup(
			fileOf([c1, c2, c3]),
			[
				{ card: "A", sincePart: SA },
				{ card: "B", sincePart: SB },
			],
			{
				threads: { ...threads, threads: all },
				since: 1,
				interdiff: true,
				sinceParts: [SA, SB],
				sincePieces,
			},
			{ hunks: threeHunks },
		);
		// No hunks in the cache: both cards closed, nothing read.
		// A: TA, TC, TG (the first card). B: TB, TS, TS2.
		expect(headerCount("A")).toBe(3);
		expect(headerCount("B")).toBe(3);
		expect(headerCount("A") + headerCount("B")).toBe(all.length);
	});

	it("before the hunks are in, a thread anchored on another commit counts on every card", async () => {
		const earlier = "e".repeat(40);
		const outdated = {
			...thread("TO", 5),
			outdated: true,
			commit: earlier,
		} as DiffThreads["threads"][number];
		const conversation: AgentThread = {
			id: "AO",
			anchor: {
				subject: "line",
				path: "src/a.ts",
				commit: earlier,
				side: "RIGHT",
				line: 5,
				startSide: "RIGHT",
				startLine: 5,
			},
			openedBy: "human",
			at: "2026-01-01T00:00:00Z",
			messages: [
				{ id: "m1", by: "human", at: "2026-01-01T00:00:00Z", text: "Why?" },
			],
			resolved: false,
			waiting: false,
			unread: false,
		};
		const { queryClient } = setup(
			fileOf([c1, c2, c3]),
			[
				{ card: "A", part: PA },
				{ card: "B", part: PB },
				{ card: "U", part: PU },
			],
			{
				threads: { ...threads, threads: [...threads.threads, outdated] },
				chapterOf,
			},
			{ hunks: threeHunks },
		);
		await act(async () => {
			queryClient.setQueryData(agentThreadsQuery.queryKey, {
				threads: [conversation],
			});
		});
		// Line 5 is B's on the viewed head, not where these were made.
		for (const card of ["A", "B", "U"]) {
			await waitFor(() =>
				expect(inCard(card).getByTestId("agent-bubble")).toHaveAccessibleName(
					"1 agent thread in this file",
				),
			);
		}
		// The review thread counts as it does without a part (one more than the head's).
		expect(headerCount("A")).toBe(3 + (headerCount("B") - 4));
		expect(headerCount("U")).toBe(headerCount("B"));
	});
});

describe("FileDiff on a since page: the card's own share (CAR-538)", () => {
	beforeEach(() => {
		setShowInvisibles(false);
		clock = 1000;
		vi.spyOn(performance, "now").mockImplementation(() => clock);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		localStorage.clear();
		ignoreWhitespace.reset();
		resetShowInvisibles();
		cleanup();
		vi.unstubAllGlobals();
	});
	const sincePart = (chapter: string, owns: LineRanges): SincePart => ({
		chapter,
		index: 0,
		path: "src/a.ts",
		pieces: [{ key: "cut", owns }],
		whole: [],
		rests: [],
		units: [
			{
				index: 0,
				path: "src/a.ts",
				kind: "reworked",
				lines: 4,
				state: "unreviewed",
				open: 0,
				cluster: "cut",
			},
		],
	});
	const SA = sincePart("A", [[0, 2]]);
	const SB = sincePart("B", [[2, 4]]);
	const cards = [
		{ card: "A", sincePart: SA },
		{ card: "B", sincePart: SB },
	];
	const button = (card: string, name: string) =>
		inCard(card).getByRole("button", { name });

	it("without an interdiff the card draws no line: its bulk marks are off", () => {
		setup(fileOf([cut()]), cards, { since: 1, sinceParts: [SA, SB] });
		for (const card of ["A", "B"]) {
			expect(button(card, "Mark remaining reviewed")).toBeDisabled();
			expect(button(card, "Cross off file")).toBeDisabled();
			// Its lines are unread: never "nothing to read" (review T5, 3).
			for (const name of ["Mark remaining reviewed", "Cross off file"])
				expect(button(card, name)).not.toHaveAccessibleDescription(
					"Nothing to read since PS1",
				);
		}
	});

	it("without an interdiff a card that shows the file-level change alone marks it, though the file has lines on another card (CAR-608)", async () => {
		const only = sincePart("A", []);
		const rename: SincePart = {
			...only,
			pieces: [],
			units: only.units.map((u) => ({ ...u, cluster: "f", lines: 0 })),
		};
		const f = fileOf([cut(), level("f")]);
		const { posts, user } = setup(
			f,
			[
				{ card: "A", sincePart: rename },
				{ card: "B", sincePart: SB },
			],
			{ since: 1, sinceParts: [rename, SB] },
		);
		expect(button("B", "Mark remaining reviewed")).toBeDisabled();
		await user.click(button("A", "Mark remaining reviewed"));
		await waitFor(() =>
			expect(posts()).toEqual([[{ key: "f", state: "reviewed" }]]),
		);
	});

	it("without an interdiff a card's marked share offers no reset either, mixed or finished", () => {
		setup(
			fileOf([cut({ crossedLines: [[0, 2]], reviewedLines: [[2, 4]] })]),
			cards,
			{ since: 1, sinceParts: [SA, SB] },
		);
		const off = () => {
			for (const card of ["A", "B"]) {
				expect(
					inCard(card).queryByRole("button", { name: "Undo cross-off" }),
				).toBeNull();
				expect(
					inCard(card).queryByRole("button", { name: "Unmark reviewed" }),
				).toBeNull();
				expect(button(card, "Mark remaining reviewed")).toBeDisabled();
				expect(button(card, "Cross off file")).toBeDisabled();
			}
		};
		off();
		cleanup();
		setup(fileOf([cut({ state: "reviewed" })]), cards, {
			since: 1,
			sinceParts: [SA, SB],
		});
		off();
	});

	it("a Markdown file cut over two chapters shows the card's part as code", () => {
		const md = fileOf([cut()], { path: "doc/a.md", markdownBlocks: true });
		setup(md, cards, { since: 1, interdiff: true, sinceParts: [SA, SB] });
		expect(cardEl("A")).toHaveAttribute("data-renderer", "text");
		cleanup();
		setup(md, [{ card: "A", sincePart: SA }], {
			since: 1,
			interdiff: true,
			sinceParts: [SA],
		});
		expect(cardEl("A")).toHaveAttribute("data-renderer", "markdown");
	});

	it("with an interdiff the same card's bulk marks are on", () => {
		setup(fileOf([cut()]), cards, {
			since: 1,
			interdiff: true,
			sinceParts: [SA, SB],
			sincePieces: [piece],
		});
		expect(button("A", "Mark remaining reviewed")).toBeEnabled();
	});

	it("a piece left mixed (A crossed off, B reviewed): each card can mark its share to agree, or undo it", async () => {
		const { posts, user } = setup(
			fileOf([cut({ crossedLines: [[0, 2]], reviewedLines: [[2, 4]] })]),
			cards,
			{ since: 1, interdiff: true, sinceParts: [SA, SB], sincePieces: [piece] },
		);
		// A: its cross-off is done, so it undoes; its review marks its share.
		expect(button("A", "Undo cross-off")).toBeEnabled();
		expect(button("A", "Mark remaining reviewed")).toBeEnabled();
		// B: the reverse.
		expect(button("B", "Unmark reviewed")).toBeEnabled();
		expect(button("B", "Cross off file")).toBeEnabled();
		tick();
		await user.click(button("A", "Mark remaining reviewed"));
		await waitFor(() => expect(posts()).toHaveLength(1));
		// A's lines to reviewed; B's stay reviewed: the whole cluster agrees.
		// Exactly that: no line range of B's sent under another state.
		expect(posts()).toHaveLength(1);
		expect(posts()[0]).toEqual([{ key: "cut", state: "reviewed" }]);
	});
});
