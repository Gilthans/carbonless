// @vitest-environment jsdom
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
import { inRouter } from "../../../test/in-router";
import { heldJson } from "../../../test/loading";
import { quietFor } from "../../../test/sleep";
import type { AgentThread } from "../../shared/agent";
import type {
	ClusterView,
	DiffLine,
	FileHunks,
	FileView,
	ReviewThread,
	ReviewView,
	SessionInfo,
} from "../../shared/types";
import { agentThreadsQuery } from "../agent/api";
import {
	openAgentComposer,
	resetAgentComposers,
} from "../agent/askAgentAction";
import { AgentPlacingProvider } from "../agent/placeable";
import { hunksQuery, reviewQuery, sessionQuery } from "../api";
import { rangeText } from "../code/Invisibles";
import { openComposer, resetComposers } from "../threads/newThreads";
import { ignoreWhitespace, showInvisibles, sideBySide } from "../viewSettings";
import { contextRanges } from "./contextRanges";
import {
	DiffBody,
	type DiffFind,
	type DiffThreads,
	type FileLead,
	LANDED_MS,
	numberDigits,
} from "./DiffBody";
import { hiddenLines } from "./hiddenLines";
import type { Landing } from "./landing";
import { setPicks, setSplitPreview } from "./linePicks";
import { buildTable } from "./renderers/table/csv";
import { TableContext, type TableState } from "./renderers/table/TableCells";
import type { CodeSpan } from "./selectionActions";
import { ThreadBubble } from "./ThreadBubble";
import type { Placements } from "./threadPlacement";
import {
	CHUNK,
	configureWordWork,
	type MarkJob,
	markJobs,
	type Runner,
	resetWordWork,
	SYNC_BUDGET_MS,
} from "./wordWork";

vi.mock("./hiddenLines", async (original) => {
	const real = await original<typeof import("./hiddenLines")>();
	return { hiddenLines: vi.fn(real.hiddenLines) };
});

vi.mock("./highlight", () => ({
	languageFor: () => null,
	highlightLine: async () => [],
}));

const HEAD = "h".repeat(40);
const PATH = "src/a.ts";

const cluster = (
	key: string,
	over: Partial<ClusterView> = {},
): ClusterView => ({
	key,
	kind: "lines",
	oldStart: 1,
	oldCount: 1,
	newStart: 1,
	newCount: 1,
	removed: [],
	added: [],
	lines: 2,
	state: "unreviewed",
	...over,
});

const file = (clusters: ClusterView[]): FileView => ({
	index: 0,
	path: PATH,
	status: "modified",
	binary: false,
	submodule: false,
	additions: 4,
	deletions: 4,
	clusters,
	done: false,
	reviewed: false,
	crossedOff: false,
});

const ctx = (oldNo: number, newNo: number): DiffLine => ({
	kind: "context",
	oldNo,
	newNo,
	text: `line ${newNo}`,
});
const del = (oldNo: number, text: string, clusterKey: string): DiffLine => ({
	kind: "del",
	oldNo,
	text,
	clusterKey,
});
const add = (newNo: number, text: string, clusterKey: string): DiffLine => ({
	kind: "add",
	newNo,
	text,
	clusterKey,
});

/**
 * Two clusters: lines 2–4 re-indented (whitespace only), line 8 really
 * changed with line 9 re-indented (mixed).
 */
const hunks: FileHunks = {
	newLineCount: 12,
	hunks: [
		{
			oldStart: 1,
			oldCount: 12,
			newStart: 1,
			newCount: 12,
			lines: [
				ctx(1, 1),
				del(2, "\tif (a) {", "ws"),
				del(3, "\t\treturn b;\r", "ws"),
				del(4, "\t}", "ws"),
				add(2, "  if (a) {", "ws"),
				add(3, "    return b;", "ws"),
				add(4, "  }", "ws"),
				ctx(5, 5),
				ctx(6, 6),
				ctx(7, 7),
				del(8, "const x = 1;", "mixed"),
				del(9, "\tconst y = 2;", "mixed"),
				add(8, "const x = 2;", "mixed"),
				add(9, "  const y = 2;", "mixed"),
				ctx(10, 10),
				ctx(11, 11),
				ctx(12, 12),
			],
		},
	],
};

const clusters = [
	// The server flags it (CAR-156): only a flagged cluster collapses.
	cluster("ws", {
		oldStart: 2,
		oldCount: 3,
		newStart: 2,
		newCount: 3,
		lines: 6,
		whitespaceOnly: true,
	}),
	cluster("mixed", {
		oldStart: 8,
		oldCount: 2,
		newStart: 8,
		newCount: 2,
		lines: 4,
	}),
];

let ids = 0;
const thread = (side: "LEFT" | "RIGHT", line: number): ReviewThread => {
	ids += 1;
	return {
		id: `T${ids}`,
		loaded: true,
		path: PATH,
		line,
		currentLine: line,
		excerpt: "a comment",
		html: "<p>a comment</p>",
		body: "a comment",
		createdAt: "2026-01-01T00:00:00Z",
		lastActivityAt: "2026-01-01T00:00:00Z",
		author: "rev",
		avatarUrl: "",
		participants: [],
		lastAuthor: { login: "octo", avatarUrl: "", bot: false },
		bot: false,
		commentCount: 1,
		hasReply: false,
		outdated: false,
		resolved: false,
		code: null,
		anchor: {
			path: PATH,
			commit: HEAD,
			side,
			line,
			startSide: side,
			startLine: line,
			at: "2026-01-01T00:00:00Z",
		},
		commit: HEAD,
		subject: "line",
		attention: [],
		yourTurn: false,
		viewerCan: { reply: false, resolve: false, unresolve: false },
	};
};

function setup(
	opts: {
		threads?: ReviewThread[];
		landing?: Landing;
		clusters?: ClusterView[];
		hunks?: FileHunks;
		lead?: FileLead;
		/** Two files' tables in one tree (the same file twice). */
		twice?: boolean;
		/** The page's query client, kept when a file closes and opens again. */
		queryClient?: QueryClient;
		/** The find's view of the file. */
		find?: DiffFind;
		/** The hunks' answer, when the test holds it. */
		hunksResponse?: Promise<Response>;
		/** The reviewer's agent threads, as FilesPage's read left them. */
		agentThreads?: AgentThread[];
		/** The session's head is known (before GitHub's threads are in). */
		sessionHead?: string;
		/** The tracer's placements of the agent threads (FilesPage's read). */
		agentPlacements?: Placements;
		/** In a router (pieces that link: a changed thread's pane). */
		router?: boolean;
		/** The Table view's state (CAR-437): its rows drawn as cells. */
		table?: TableState;
	} = {},
) {
	const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
		const url = new URL(String(input), "http://test");
		if (
			url.pathname === "/api/files/0/hunks" &&
			opts.hunksResponse !== undefined
		) {
			return opts.hunksResponse;
		}
		const body =
			url.pathname === "/api/files/0/hunks"
				? (opts.hunks ?? hunks)
				: url.pathname === "/api/comments"
					? { threads: [] }
					: url.pathname === "/api/review"
						? { files: [] }
						: url.pathname === "/api/files/0/context"
							? Array.from(
									{
										length:
											Number(url.searchParams.get("newTo")) -
											Number(url.searchParams.get("newFrom")) +
											1,
									},
									(_, i) => {
										const n = Number(url.searchParams.get("newFrom")) + i;
										return ctx(n, n);
									},
								)
							: {};
		return new Response(JSON.stringify(body), { status: 200 });
	});
	vi.stubGlobal("fetch", fetchMock);
	const queryClient =
		opts.queryClient ??
		new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
	if (opts.sessionHead) {
		queryClient.setQueryData(sessionQuery.queryKey, {
			snapshotHead: opts.sessionHead,
		} as SessionInfo);
	}
	if (opts.router) {
		// A code pane reads the review's files (their tab width).
		queryClient.setQueryData(reviewQuery().queryKey, {
			files: [],
		} as unknown as ReviewView);
	}
	if (opts.agentThreads) {
		queryClient.setQueryData(agentThreadsQuery.queryKey, {
			threads: opts.agentThreads,
		});
	}
	const onToggle = vi.fn();
	const onCrossOff = vi.fn();
	const threadsOf = (
		ts: ReviewThread[] | undefined,
	): DiffThreads | undefined =>
		ts ? { readId: "r", snapshotHead: HEAD, threads: ts } : undefined;
	/** The threads shown now: `rethread` brings others in (no remount). */
	const placed = { threads: threadsOf(opts.threads) };
	/** One file view per clusters list: a rerender with another find keeps it. */
	const files = new Map<ClusterView[], FileView>();
	const fileOf = (cs: ClusterView[]) => {
		const view = files.get(cs) ?? file(cs);
		files.set(cs, view);
		return view;
	};
	const bodyOf = (cs: ClusterView[], find: DiffFind | undefined) => (
		<DiffBody
			file={fileOf(cs)}
			revision="r1"
			onToggle={onToggle}
			onCrossOff={onCrossOff}
			threads={placed.threads}
			landing={opts.landing}
			lead={opts.lead}
			find={find}
		/>
	);
	const tree = (cs: ClusterView[], find: DiffFind | undefined) => (
		<QueryClientProvider client={queryClient}>
			<AgentPlacingProvider
				value={{ placements: opts.agentPlacements ?? null, until: null }}
			>
				<TableContext.Provider value={opts.table ?? null}>
					{bodyOf(cs, find)}
					{opts.twice && bodyOf(cs, find)}
				</TableContext.Provider>
			</AgentPlacingProvider>
		</QueryClientProvider>
	);
	/** What the tree shows now: a restate keeps the find, a refind the clusters. */
	const shown = { cs: opts.clusters ?? clusters, find: opts.find };
	const { container, rerender } = render(
		opts.router
			? inRouter(() => tree(shown.cs, shown.find))
			: tree(shown.cs, shown.find),
	);
	/** The same tree with the clusters' new states (no remount). */
	const restate = (cs: ClusterView[]) => {
		shown.cs = cs;
		rerender(tree(cs, shown.find));
	};
	const rows = () =>
		Array.from(
			document.querySelectorAll<HTMLElement>('[data-testid="diff-line"]'),
		).map((row) => ({
			kind: row.dataset.kind,
			old: row.dataset.oldNo ?? "",
			new: row.dataset.newNo ?? "",
			// After the sign (or a bubble's count before it).
			text: (row.querySelector("td:last-child")?.textContent ?? "")
				.replace(/^.*?[+−~ ]/, "")
				.trim(),
		}));
	const collapsed = () =>
		Array.from(
			document.querySelectorAll<HTMLElement>('[data-testid="ws-cluster"]'),
		);
	const calls = () => fetchMock.mock.calls.map(([input]) => String(input));
	return {
		onToggle,
		onCrossOff,
		rows,
		collapsed,
		calls,
		restate,
		user: userEvent.setup(),
		/** DiffBody's own root element. */
		root: container.firstElementChild as HTMLElement,
		/** The same DiffBody with other review threads (they arrived). */
		rethread: (ts: ReviewThread[]) => {
			placed.threads = threadsOf(ts);
			rerender(tree(shown.cs, shown.find));
		},
		/** The same DiffBody with another find. */
		refind: (find: DiffFind | undefined) => {
			shown.find = find;
			rerender(tree(shown.cs, find));
		},
	};
}

describe("DiffBody with Ignore whitespace", () => {
	beforeEach(() => {
		showInvisibles.set(false);
		ignoreWhitespace.set(true);
		window.scrollTo = vi.fn();
	});
	afterEach(() => {
		cleanup();
		contextRanges.reset();
		vi.unstubAllGlobals();
		localStorage.clear();
		showInvisibles.reset();
		ignoreWhitespace.reset();
	});

	it("collapses a whitespace-only cluster to one row with its controls, and pairs lines in a mixed one", async () => {
		const { rows, collapsed, onToggle, calls, user } = setup();
		await screen.findByText("Whitespace only · 6 lines");
		// The whitespace-only cluster is one collapsed row; the mixed one
		// keeps its real change as add/del rows among whitespace-only rows.
		expect(collapsed()).toHaveLength(1);
		expect(rows()).toEqual([
			{ kind: "context", old: "1", new: "1", text: "line 1" },
			{ kind: "context", old: "5", new: "5", text: "line 5" },
			{ kind: "context", old: "6", new: "6", text: "line 6" },
			{ kind: "context", old: "7", new: "7", text: "line 7" },
			{ kind: "del", old: "8", new: "", text: "const x = 1;" },
			{ kind: "add", old: "", new: "8", text: "const x = 2;" },
			{ kind: "ws", old: "9", new: "9", text: "const y = 2;" },
			{ kind: "context", old: "10", new: "10", text: "line 10" },
			{ kind: "context", old: "11", new: "11", text: "line 11" },
			{ kind: "context", old: "12", new: "12", text: "line 12" },
		]);
		expect(
			screen.getAllByRole("img", { name: "Whitespace only" }),
		).toHaveLength(1);
		// Every cluster keeps its checkbox; nothing is toggled without a click.
		const boxes = screen.getAllByRole("checkbox", {
			name: "Mark cluster reviewed",
		});
		expect(boxes).toHaveLength(2);
		expect(onToggle).not.toHaveBeenCalled();
		expect(calls()).toEqual(["/api/files/0/hunks?revision=r1"]);
		const row = collapsed()[0] as HTMLElement;
		await user.click(
			within(row).getByRole("checkbox", { name: "Mark cluster reviewed" }),
		);
		expect(onToggle).toHaveBeenCalledWith(clusters[0]);

		// Expanding shows the pairs below the row: both numbers, the new text.
		// The chevron and the text are one disclosure button, named by its
		// visible text; `aria-expanded` carries the state.
		const expand = within(row).getByRole("button", {
			name: "Whitespace only · 6 lines",
		});
		expect(expand).not.toHaveAttribute("aria-label");
		expect(expand).toHaveAttribute("aria-expanded", "false");
		// Besides the cluster's cross-off control, it's the row's only button.
		expect(
			within(row)
				.getAllByRole("button")
				.map((b) => b.getAttribute("aria-label") ?? b.textContent),
		).toEqual(["Cross off cluster", "Whitespace only · 6 lines"]);
		// It controls the rows' container (the cluster's tbody).
		const controls = expand.getAttribute("aria-controls") ?? "";
		expect(document.getElementById(controls)).toBe(row.closest("tbody"));
		await user.click(expand);
		expect(expand).toHaveAttribute("aria-expanded", "true");
		expect(
			document.getElementById(controls)?.querySelectorAll('[data-kind="ws"]'),
		).toHaveLength(3);
		expect(rows().slice(1, 4)).toEqual([
			{ kind: "ws", old: "2", new: "2", text: "if (a) {" },
			{ kind: "ws", old: "3", new: "3", text: "return b;" },
			{ kind: "ws", old: "4", new: "4", text: "}" },
		]);
		expect(row).toHaveAttribute("data-expanded");
		// The same button, still named by its text, collapses them.
		await user.click(
			within(row).getByRole("button", { name: "Whitespace only · 6 lines" }),
		);
		expect(expand).toHaveAttribute("aria-expanded", "false");
		expect(row).not.toHaveAttribute("data-expanded");
		expect(rows()).toHaveLength(10);

		// Clicking the words themselves (not the chevron) toggles too.
		const text = within(row).getByText("Whitespace only · 6 lines");
		expect(text.tagName).not.toBe("BUTTON");
		expect(text.closest("button")).toBe(expand);
		await user.click(text);
		expect(expand).toHaveAttribute("aria-expanded", "true");
		expect(rows().filter((r) => r.kind === "ws")).toHaveLength(4);
		await user.click(text);
		expect(expand).toHaveAttribute("aria-expanded", "false");
		expect(rows()).toHaveLength(10);

		// Off: every line as it is, re-rendered in place without a fetch.
		act(() => ignoreWhitespace.set(false));
		expect(collapsed()).toHaveLength(0);
		expect(rows().map((r) => r.kind)).toEqual([
			"context",
			"del",
			"del",
			"del",
			"add",
			"add",
			"add",
			"context",
			"context",
			"context",
			"del",
			"del",
			"add",
			"add",
			"context",
			"context",
			"context",
		]);
		expect(screen.queryByRole("img", { name: "Whitespace only" })).toBeNull();
		expect(calls()).toEqual(["/api/files/0/hunks?revision=r1"]);
		// On again: collapsed again.
		act(() => ignoreWhitespace.set(true));
		expect(collapsed()).toHaveLength(1);
		expect(rows()).toHaveLength(10);
	});

	it("shows a whitespace-only pair's invisibles when hidden characters are on", async () => {
		const { rows } = setup();
		await screen.findByText("Whitespace only · 6 lines");
		act(() => showInvisibles.set(true));
		const pair = document.querySelector('[data-kind="ws"]');
		expect(pair?.querySelectorAll('[data-inv="space"]')).toHaveLength(1);
		expect(pair?.querySelector('[data-inv="eol"]')).not.toBeNull();
		expect(rows()).toHaveLength(10);
	});

	it("keeps a whitespace-only cluster open when a thread sits on one of its lines, on either side", async () => {
		const { rows, collapsed } = setup({ threads: [thread("LEFT", 3)] });
		await screen.findByText("Whitespace only · 6 lines");
		expect(collapsed()[0]).toHaveAttribute("data-expanded");
		const pair = rows()[2];
		expect(pair).toEqual({
			kind: "ws",
			old: "3",
			new: "3",
			text: expect.stringContaining("return b;"),
		});
		const row = document.querySelector('[data-kind="ws"][data-old-no="3"]');
		expect(row).toHaveAttribute("data-commented");
		// The thread is on the pair's old side, and says so.
		expect(
			within(row as HTMLElement).getByTestId("thread-bubble"),
		).toHaveAccessibleName("1 comment on old line 3");
		// Nothing can hide the bubble: no collapse, and no chevron, while
		// it's there: the pinned row's text is a plain span, not a button.
		const pinnedRow = collapsed()[0] as HTMLElement;
		expect(
			within(pinnedRow)
				.getAllByRole("button")
				.map((b) => b.getAttribute("aria-label")),
		).toEqual(["Cross off cluster"]);
		expect(
			screen.queryByRole("button", { name: "Whitespace only · 6 lines" }),
		).toBeNull();
		const text = within(pinnedRow).getByText("Whitespace only · 6 lines");
		expect(text.closest("button")).toBeNull();
		expect(pinnedRow.querySelector("svg")).toBeNull();
	});

	it("turning Ignore whitespace on after focusing a number in a whitespace-only cluster keeps one number button in the tab order", async () => {
		ignoreWhitespace.set(false);
		setup();
		const old3 = await screen.findByRole("button", { name: "Old line 3" });
		old3.focus();
		// On: the cluster collapses, and the focused number with it.
		act(() => ignoreWhitespace.set(true));
		await screen.findByText("Whitespace only · 6 lines");
		expect(screen.queryByRole("button", { name: "Old line 3" })).toBeNull();
		const stops = [
			...document.querySelectorAll<HTMLButtonElement>("button[data-pick]"),
		].filter((b) => b.tabIndex === 0);
		expect(stops).toHaveLength(1);
	});

	for (const view of ["unified", "side-by-side"] as const) {
		it(`keeps a whitespace-only cluster open while one of its lines is picked (${view})`, async () => {
			sideBySide.set(view === "side-by-side");
			try {
				const { collapsed } = setup();
				await screen.findByText("Whitespace only · 6 lines");
				expect(collapsed()[0]).not.toHaveAttribute("data-expanded");
				// The pair's old line, picked (by its number, linePicks.ts).
				const line = {
					side: "LEFT" as const,
					line: 3,
					len: 1,
					hunk: "h0",
					order: 2,
					path: PATH,
				};
				act(() =>
					setPicks({ path: PATH, anchor: line, focus: line, lines: [line] }),
				);
				expect(collapsed()[0]).toHaveAttribute("data-expanded");
				// Shown: a `~` row, or a pair row with a `~` cell on each side.
				const row = document.querySelector(
					'[data-testid="diff-line"][data-old-no="3"]',
				);
				expect(row).not.toBeNull();
				expect(row?.querySelector('[data-kind="ws"]') ?? row).toHaveAttribute(
					"data-kind",
					"ws",
				);
				expect(row?.closest("table")).toHaveAttribute("data-view", view);
				// Pinned: no button to collapse it.
				expect(
					screen.queryByRole("button", { name: "Whitespace only · 6 lines" }),
				).toBeNull();
				act(() => setPicks(null));
				// Let go: the rows stay under the reviewer, the button is back.
				expect(collapsed()[0]).toHaveAttribute("data-expanded");
				expect(
					screen.getByRole("button", { name: "Whitespace only · 6 lines" }),
				).toHaveAttribute("aria-expanded", "true");
			} finally {
				setPicks(null);
				sideBySide.reset();
			}
		});
	}

	it("names a thread on a pair's new side by its new number", async () => {
		const { rows } = setup({ threads: [thread("RIGHT", 2)] });
		await screen.findByText("Whitespace only · 6 lines");
		expect(rows()[1]?.kind).toBe("ws");
		const row = document.querySelector('[data-kind="ws"][data-new-no="2"]');
		expect(
			within(row as HTMLElement).getByTestId("thread-bubble"),
		).toHaveAccessibleName("1 comment on line 2");
	});

	it("keeps a whitespace-only cluster open while one of its lines is landed on", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			const { rows, collapsed } = setup({
				landing: { path: PATH, line: 4, side: "RIGHT", index: 0, seq: 1 },
			});
			await screen.findByText("Whitespace only · 6 lines");
			expect(collapsed()[0]).toHaveAttribute("data-expanded");
			expect(rows().filter((r) => r.kind === "ws")).toHaveLength(4);
			expect(
				document.querySelector('[data-kind="ws"][data-new-no="4"]'),
			).toHaveAttribute("data-landed");
			expect(screen.queryByTestId("landing-hint")).toBeNull();
			expect(
				screen.queryByRole("button", { name: "Whitespace only · 6 lines" }),
			).toBeNull();
			// Once the highlight has faded the rows stay where the reviewer
			// landed, and the chevron is back to collapse them.
			act(() => {
				vi.advanceTimersByTime(LANDED_MS + 1100);
			});
			expect(collapsed()[0]).toHaveAttribute("data-expanded");
			expect(rows().filter((r) => r.kind === "ws")).toHaveLength(4);
			expect(
				document.querySelector('[data-kind="ws"][data-new-no="4"]'),
			).not.toHaveAttribute("data-landed");
			const hide = screen.getByRole("button", {
				name: "Whitespace only · 6 lines",
			});
			expect(hide).toHaveAttribute("aria-expanded", "true");
			await userEvent
				.setup({ advanceTimers: vi.advanceTimersByTime })
				.click(hide);
			expect(collapsed()[0]).not.toHaveAttribute("data-expanded");
			expect(rows().filter((r) => r.kind === "ws")).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("a landing that waits for a press keeps its highlight until it has scrolled there (CAR-628)", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const press = (type: string) => {
			const event = new MouseEvent(type, { bubbles: true, clientY: 300 });
			Object.defineProperty(event, "pointerId", { value: 1 });
			Object.defineProperty(event, "pointerType", { value: "mouse" });
			document.body.dispatchEvent(event);
		};
		try {
			press("pointerdown");
			setup({
				landing: { path: PATH, line: 4, side: "RIGHT", index: 0, seq: 1 },
			});
			await screen.findByText("Whitespace only · 6 lines");
			const row = () =>
				document.querySelector('[data-kind="ws"][data-new-no="4"]');
			expect(row()).toHaveAttribute("data-landed");
			act(() => {
				vi.advanceTimersByTime(LANDED_MS + 1100);
			});
			expect(row()).toHaveAttribute("data-landed");
			press("pointerup");
			act(() => {
				vi.advanceTimersByTime(LANDED_MS / 2);
			});
			expect(row()).toHaveAttribute("data-landed");
			act(() => {
				vi.advanceTimersByTime(LANDED_MS / 2 + 1100);
			});
			expect(row()).not.toHaveAttribute("data-landed");
		} finally {
			press("pointerup");
			vi.useRealTimers();
		}
	});

	it("shows a line whose twin is a context line or in another cluster as a one-sided row, open: only a flagged cluster collapses", async () => {
		// Git's shape for a re-indented block whose `}` byte-matched another,
		// cut as the server cuts it (CAR-156): A1 the hunk's whitespace-only
		// pair, A2 and B changes whose lines' twins sit across the context line.
		const split: FileHunks = {
			newLineCount: 12,
			hunks: [
				{
					oldStart: 7,
					oldCount: 6,
					newStart: 7,
					newCount: 6,
					lines: [
						ctx(7, 7),
						del(8, "  if (x) {", "A1"),
						add(8, "    if (x) {", "A1"),
						add(9, "    }", "A2"),
						add(10, "    sum += 1;", "A2"),
						{ kind: "context", oldNo: 9, newNo: 11, text: "  }" },
						del(10, "  sum += 1;", "B"),
						del(11, "}", "B"),
						ctx(12, 12),
					],
				},
			],
		};
		const { rows, collapsed, user } = setup({
			hunks: split,
			clusters: [
				cluster("A1", {
					oldStart: 8,
					oldCount: 1,
					newStart: 8,
					newCount: 1,
					lines: 2,
					whitespaceOnly: true,
				}),
				cluster("A2", {
					oldStart: 8,
					oldCount: 0,
					newStart: 9,
					newCount: 2,
					lines: 2,
				}),
				cluster("B", {
					oldStart: 10,
					oldCount: 2,
					newStart: 12,
					newCount: 0,
					lines: 2,
				}),
			],
		});
		await screen.findByText("Whitespace only · 2 lines");
		expect(collapsed()).toHaveLength(1);
		// A2 and B still count: open, every line a one-sided `~` row.
		expect(rows().map((r) => [r.kind, r.old, r.new])).toEqual([
			["context", "7", "7"],
			["ws", "", "9"],
			["ws", "", "10"],
			["context", "9", "11"],
			["ws", "10", ""],
			["ws", "11", ""],
			["context", "12", "12"],
		]);
		expect(
			screen.getAllByRole("checkbox", { name: "Mark cluster reviewed" }),
		).toHaveLength(3);
		await user.click(
			screen.getByRole("button", { name: "Whitespace only · 2 lines" }),
		);
		const sides = Array.from(
			document.querySelectorAll<HTMLElement>('[data-kind="ws"]'),
		).map((row) => [
			row.dataset.ws,
			row.dataset.oldNo ?? "",
			row.dataset.newNo ?? "",
		]);
		expect(sides).toEqual([
			["pair", "8", "8"],
			["new", "", "9"],
			["new", "", "10"],
			["old", "10", ""],
			["old", "11", ""],
		]);
		expect(rows().filter((r) => r.kind === "add" || r.kind === "del")).toEqual(
			[],
		);
		expect(
			screen.getAllByRole("img", { name: "Whitespace only" }),
		).toHaveLength(5);
	});

	it("renders a crossed-off whitespace-only cluster's note on its row", async () => {
		const { collapsed } = setup({
			clusters: [
				{
					...(clusters[0] as ClusterView),
					state: "crossed-off",
					reason: "gen",
				},
				clusters[1] as ClusterView,
			],
		});
		await screen.findByText("Whitespace only · 6 lines");
		expect(collapsed()[0]).toHaveTextContent("Crossed off: gen");
		expect(
			within(collapsed()[0] as HTMLElement).getByRole("checkbox", {
				name: "Undo cross-off",
			}),
		).toBeInTheDocument();
	});

	it("keeps the controls, the collapsed row's words and a cross-off note out of a text selection", async () => {
		setup({
			clusters: [
				{
					...(clusters[0] as ClusterView),
					state: "crossed-off",
					reason: "gen",
				},
				clusters[1] as ClusterView,
			],
		});
		await screen.findByText("Whitespace only · 6 lines");
		// Every cluster's controls cell (the checkbox and the ⊘), on the
		// collapsed row and on a line row.
		const cells = screen
			.getAllByRole("checkbox")
			.map((box) => box.closest("td") as HTMLElement);
		expect(cells).toHaveLength(2);
		for (const cell of cells) expect(cell).toHaveClass("select-none");
		for (const cell of cells) {
			expect(within(cell).getByText("⊘").closest("td")).toBe(cell);
		}
		expect(
			screen.getByText("Whitespace only · 6 lines").closest("td"),
		).toHaveClass("select-none");
		expect(screen.getByText("Crossed off: gen")).toHaveClass("select-none");
	});
});

/** A 2 removed / 3 added cluster between context lines 4 and 8 (side by side). */
const pairHunks = (over: Partial<DiffLine>[] = []): FileHunks => ({
	newLineCount: 12,
	hunks: [
		{
			oldStart: 4,
			oldCount: 4,
			newStart: 4,
			newCount: 5,
			lines: [
				ctx(4, 4),
				{ ...del(5, "old five", "c"), ...over[0] },
				{ ...del(6, "old six", "c"), ...over[1] },
				{ ...add(5, "new five", "c"), ...over[2] },
				{ ...add(6, "new six", "c"), ...over[3] },
				{ ...add(7, "new seven", "c"), ...over[4] },
				ctx(8, 8),
			],
		},
	],
});
const pairCluster = (over: Partial<ClusterView> = {}) =>
	cluster("c", {
		oldStart: 5,
		oldCount: 2,
		newStart: 5,
		newCount: 3,
		lines: 5,
		...over,
	});

describe("DiffBody side by side", () => {
	beforeEach(() => {
		showInvisibles.set(false);
		sideBySide.set(true);
		window.scrollTo = vi.fn();
	});
	afterEach(() => {
		cleanup();
		contextRanges.reset();
		vi.unstubAllGlobals();
		localStorage.clear();
		showInvisibles.reset();
		ignoreWhitespace.reset();
		sideBySide.reset();
		resetComposers();
	});

	const lineRows = () =>
		Array.from(
			document.querySelectorAll<HTMLElement>('[data-testid="diff-line"]'),
		);
	const numbers = (row: HTMLElement) => [
		row.dataset.oldNo ?? "",
		row.dataset.newNo ?? "",
	];
	const code = (row: HTMLElement, side: "LEFT" | "RIGHT") =>
		row.querySelector<HTMLElement>(
			`td[data-testid="code"][data-side="${side}"]`,
		);
	const number = (row: HTMLElement, side: "LEFT" | "RIGHT") =>
		row.querySelector<HTMLElement>(
			`td[data-testid="${side === "LEFT" ? "old" : "new"}"]`,
		);
	const colSpans = (testId: string) =>
		Array.from(
			document.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`),
		).map((row) =>
			Array.from(row.querySelectorAll("td")).map((td) => td.colSpan),
		);
	/**
	 * A thread or composer row's cells: each one's span, which holds the
	 * card and which is the blank over the other side (-1: none).
	 */
	const tail = (row: HTMLElement) => {
		const cells = Array.from(
			row.querySelectorAll<HTMLTableCellElement>(":scope > td"),
		);
		return {
			spans: cells.map((td) => td.colSpan),
			card: cells.findIndex((td) =>
				td.querySelector(
					'[data-testid="files-thread"], [data-testid="new-thread"]',
				),
			),
			blank: cells.findIndex(
				(td) => td.classList.contains("bg-band") && td.childElementCount === 0,
			),
		};
	};
	const span = (side: "LEFT" | "RIGHT", line: number): CodeSpan => ({
		path: PATH,
		commit: HEAD,
		subject: "line",
		startSide: side,
		startLine: line,
		side,
		line,
		startCol: null,
		endCol: null,
	});
	const bubble = (row: HTMLElement, side: "LEFT" | "RIGHT") =>
		within(code(row, side) as HTMLElement).getByRole("button", {
			name: /comment/,
		});

	it("lays a 2/3 cluster out as three pair rows, the third with a blank left side", async () => {
		const { calls } = setup({ hunks: pairHunks(), clusters: [pairCluster()] });
		await screen.findByText("new seven");
		expect(document.querySelector("table")).toHaveAttribute(
			"data-view",
			"side-by-side",
		);
		const rows = lineRows();
		expect(rows.map((r) => r.dataset.kind)).toEqual([
			"context",
			"pair",
			"pair",
			"pair",
			"context",
		]);
		expect(rows.map(numbers)).toEqual([
			["4", "4"],
			["5", "5"],
			["6", "6"],
			["", "7"],
			["8", "8"],
		]);
		const [, first, second, third] = rows as HTMLElement[];
		for (const row of [first, second] as HTMLElement[]) {
			expect(row.querySelectorAll("td[data-blank]")).toHaveLength(0);
			expect(code(row, "LEFT")).toHaveAttribute("data-kind", "del");
			expect(code(row, "RIGHT")).toHaveAttribute("data-kind", "add");
		}
		expect(code(first as HTMLElement, "LEFT")).toHaveTextContent("old five");
		expect(code(first as HTMLElement, "RIGHT")).toHaveTextContent("new five");
		// The blank side: both its cells say so, with no number, sign, text or side.
		const blanks = (third as HTMLElement).querySelectorAll<HTMLElement>(
			"td[data-blank]",
		);
		expect(Array.from(blanks).map((td) => td.dataset.testid)).toEqual([
			"old",
			"code",
		]);
		for (const td of Array.from(blanks)) {
			expect(td.textContent).toBe("");
			expect(td).not.toHaveAttribute("data-side");
			expect(td).toHaveClass("bg-band");
		}
		expect(code(third as HTMLElement, "LEFT")).toBeNull();
		expect(code(third as HTMLElement, "RIGHT")).toHaveTextContent("new seven");
		expect(number(third as HTMLElement, "RIGHT")).toHaveTextContent("7");
		// The cluster's controls sit on its first pair row.
		expect(
			within(first as HTMLElement).getByRole("checkbox", {
				name: "Mark cluster reviewed",
			}),
		).toBeInTheDocument();
		expect(
			screen.getAllByRole("checkbox", { name: "Mark cluster reviewed" }),
		).toHaveLength(1);
		expect(calls()).toEqual(["/api/files/0/hunks?revision=r1"]);
	});

	it("shows a context line on both sides, each cell with its side", async () => {
		setup({ hunks: pairHunks(), clusters: [pairCluster()] });
		await screen.findByText("new seven");
		const row = lineRows()[0] as HTMLElement;
		expect(row.dataset.kind).toBe("context");
		const left = code(row, "LEFT");
		const right = code(row, "RIGHT");
		expect(left).toHaveAttribute("data-kind", "context");
		expect(right).toHaveAttribute("data-kind", "context");
		expect(left?.textContent).toBe(right?.textContent);
		expect(left).toHaveTextContent("line 4");
		expect(number(row, "LEFT")).toHaveAttribute("data-side", "LEFT");
		expect(number(row, "LEFT")).toHaveTextContent("4");
		expect(number(row, "RIGHT")).toHaveAttribute("data-side", "RIGHT");
		expect(number(row, "RIGHT")).toHaveTextContent("4");
		// Six columns: rail, controls, old number, old code, new number, new code.
		expect(
			Array.from(row.querySelectorAll("td")).map((td) => td.dataset.testid),
		).toEqual([undefined, undefined, "old", "code", "new", "code"]);
		// Code wraps in its cell, top-aligned next to its number however tall
		// the other side makes the row; the table never scrolls sideways.
		expect(left).toHaveClass("whitespace-pre-wrap", "align-top");
		expect(right).toHaveClass("align-top");
		expect(document.querySelector("table")).toHaveClass(
			"w-full",
			"table-fixed",
		);
		expect(document.querySelector("table")).not.toHaveClass("min-w-full");
	});

	it("paints each side's cells: the add/del tint, and the reviewed fade", async () => {
		setup({ hunks: pairHunks(), clusters: [pairCluster()] });
		await screen.findByText("new seven");
		const row = lineRows()[1] as HTMLElement;
		expect(code(row, "LEFT")).toHaveClass("bg-del");
		expect(code(row, "RIGHT")).toHaveClass("bg-add");
		expect(number(row, "LEFT")).toHaveClass("bg-del-gutter", "text-del-ink");
		expect(number(row, "RIGHT")).toHaveClass("bg-add-gutter", "text-add-ink");
		expect(row).not.toHaveAttribute("data-reviewed");
		cleanup();
		setup({
			hunks: pairHunks(),
			clusters: [pairCluster({ state: "reviewed" })],
		});
		await screen.findByText("new seven");
		const done = lineRows()[1] as HTMLElement;
		expect(done).toHaveAttribute("data-reviewed");
		expect(code(done, "LEFT")).toHaveClass("bg-del-done");
		expect(code(done, "LEFT")).not.toHaveClass("bg-del");
		expect(code(done, "RIGHT")).toHaveClass("bg-add-done");
		expect(number(done, "LEFT")).toHaveClass("bg-del-done", "text-del-ink");
		expect(number(done, "RIGHT")).toHaveClass("bg-add-done", "text-add-ink");
	});

	it("puts a thread's bubble in the cell of its side and opens its row under the pair, left side first", async () => {
		const { user } = setup({
			hunks: pairHunks(),
			clusters: [pairCluster()],
			threads: [thread("RIGHT", 6), thread("LEFT", 6)],
		});
		await screen.findByText("new seven");
		const row = document.querySelector<HTMLElement>(
			'[data-testid="diff-line"][data-new-no="6"]',
		) as HTMLElement;
		expect(row).toHaveAttribute("data-old-no", "6");
		expect(row).toHaveAttribute("data-commented");
		const left = code(row, "LEFT") as HTMLElement;
		const right = code(row, "RIGHT") as HTMLElement;
		expect(left).toHaveAttribute("data-commented");
		expect(right).toHaveAttribute("data-commented");
		expect(left).toHaveClass("thread-mark-cell");
		expect(number(row, "LEFT")).toHaveClass("thread-mark-cell");
		const leftBubble = within(left).getByRole("button", { name: /comment/ });
		const rightBubble = within(right).getByRole("button", { name: /comment/ });
		expect(leftBubble).toHaveAccessibleName("1 comment on old line 6");
		expect(rightBubble).toHaveAccessibleName("1 comment on line 6");
		expect(screen.getAllByTestId("thread-bubble")).toHaveLength(2);
		expect(screen.queryByTestId("thread-row")).toBeNull();
		// The other pair rows have no bubble and no mark.
		expect(lineRows()[1]).not.toHaveAttribute("data-commented");

		await user.click(leftBubble);
		expect(screen.getAllByTestId("thread-row")).toHaveLength(1);
		const opened = screen.getByTestId("thread-row");
		expect(row.nextElementSibling).toBe(opened);
		expect(tail(opened)).toEqual({ spans: [1, 1, 2, 2], card: 2, blank: 3 });
		expect(leftBubble).toHaveAttribute("aria-expanded", "true");
		expect(rightBubble).toHaveAttribute("aria-expanded", "false");

		await user.click(rightBubble);
		const both = screen.getAllByTestId("thread-row");
		expect(both).toHaveLength(2);
		expect(row.nextElementSibling).toBe(both[0]);
		expect(both[0]?.nextElementSibling).toBe(both[1]);
		expect(leftBubble).toHaveAttribute(
			"aria-controls",
			both[0]?.getAttribute("id"),
		);
		expect(rightBubble).toHaveAttribute(
			"aria-controls",
			both[1]?.getAttribute("id"),
		);

		// Keyed by line, the open rows survive a switch to unified and back.
		act(() => sideBySide.set(false));
		expect(document.querySelector("table")).toHaveAttribute(
			"data-view",
			"unified",
		);
		expect(screen.getAllByTestId("thread-row")).toHaveLength(2);
		act(() => sideBySide.set(true));
		expect(screen.getAllByTestId("thread-row")).toHaveLength(2);
	});

	it("gives a context line its bubble in both cells, for a thread on its old side, and marks both cells", async () => {
		setup({
			hunks: pairHunks(),
			clusters: [pairCluster()],
			threads: [thread("LEFT", 4)],
		});
		await screen.findByText("new seven");
		const row = lineRows()[0] as HTMLElement;
		expect(row.dataset.kind).toBe("context");
		expect(row).toHaveAttribute("data-commented");
		// The same thread from either side, each named by the number beside it.
		expect(screen.getAllByTestId("thread-bubble")).toHaveLength(2);
		expect(bubble(row, "LEFT")).toHaveAccessibleName("1 comment on old line 4");
		expect(bubble(row, "RIGHT")).toHaveAccessibleName("1 comment on line 4");
		const right = code(row, "RIGHT") as HTMLElement;
		expect(code(row, "LEFT")).toHaveAttribute("data-commented");
		expect(right).toHaveAttribute("data-commented");
		expect(code(row, "LEFT")).toHaveClass("thread-mark-cell");
		expect(right).toHaveClass("thread-mark-cell");
	});

	it("opens a thread's row under its side: the card over that side's two columns, a blank over the other's", async () => {
		const { user } = setup({
			hunks: pairHunks(),
			clusters: [pairCluster()],
			threads: [thread("RIGHT", 6), thread("LEFT", 6)],
		});
		await screen.findByText("new seven");
		const row = document.querySelector<HTMLElement>(
			'[data-testid="diff-line"][data-new-no="6"]',
		) as HTMLElement;
		await user.click(bubble(row, "RIGHT"));
		const right = screen.getByTestId("thread-row");
		expect(row.nextElementSibling).toBe(right);
		expect(tail(right)).toEqual({ spans: [1, 1, 2, 2], card: 3, blank: 2 });
		// The card is its side's half: no sticky visible-width trick here.
		expect(right.querySelector(".sticky")).toBeNull();
		// The rail cell carries the cluster's state on beside it.
		expect(within(right).getByTestId("thread-rail")).toHaveClass(
			"bg-unreviewed",
		);

		await user.click(bubble(row, "LEFT"));
		const both = screen.getAllByTestId("thread-row");
		expect(both.map(tail)).toEqual([
			{ spans: [1, 1, 2, 2], card: 2, blank: 3 },
			{ spans: [1, 1, 2, 2], card: 3, blank: 2 },
		]);

		// Unified: across the table, as before.
		act(() => sideBySide.set(false));
		expect(screen.getAllByTestId("thread-row").map(tail)).toEqual([
			{ spans: [5], card: 0, blank: -1 },
			{ spans: [5], card: 0, blank: -1 },
		]);
		expect(
			screen.getAllByTestId("thread-row")[0]?.querySelector(".sticky"),
		).not.toBeNull();
	});

	it("opens a context line's threads under the bubble clicked, whichever side they name; either bubble closes them", async () => {
		const { user } = setup({
			hunks: pairHunks(),
			clusters: [pairCluster()],
			threads: [thread("LEFT", 4), thread("RIGHT", 4)],
		});
		await screen.findByText("new seven");
		const row = lineRows()[0] as HTMLElement;
		expect(row.dataset.kind).toBe("context");
		const left = bubble(row, "LEFT");
		const right = bubble(row, "RIGHT");
		expect(left).toHaveAccessibleName("2 comments on old line 4");
		await user.click(right);
		let opened = screen.getByTestId("thread-row");
		expect(row.nextElementSibling).toBe(opened);
		expect(tail(opened)).toEqual({ spans: [1, 1, 2, 2], card: 3, blank: 2 });
		expect(within(opened).getAllByTestId("files-thread")).toHaveLength(2);
		// Both bubbles stand for the one row of threads.
		for (const b of [left, right]) {
			expect(b).toHaveAttribute("aria-expanded", "true");
			expect(b).toHaveAttribute("aria-controls", opened.id);
		}
		await user.click(left);
		expect(screen.queryByTestId("thread-row")).toBeNull();
		expect(right).toHaveAttribute("aria-expanded", "false");
		await user.click(left);
		expect(screen.getAllByTestId("thread-row")).toHaveLength(1);
		opened = screen.getByTestId("thread-row");
		expect(tail(opened)).toEqual({ spans: [1, 1, 2, 2], card: 2, blank: 3 });
		expect(right).toHaveAttribute("aria-controls", opened.id);
		await user.click(right);
		expect(screen.queryByTestId("thread-row")).toBeNull();
	});

	it("puts a composer under the side its span ends on", async () => {
		setup({ hunks: pairHunks(), clusters: [pairCluster()], threads: [] });
		await screen.findByText("new seven");
		act(() => {
			openComposer(span("RIGHT", 6));
		});
		const right = await screen.findByTestId("new-thread-row");
		expect(right.previousElementSibling).toHaveAttribute("data-new-no", "6");
		expect(tail(right)).toEqual({ spans: [1, 1, 2, 2], card: 3, blank: 2 });
		expect(right.querySelector(".sticky")).toBeNull();
		act(() => {
			openComposer(span("LEFT", 5));
		});
		const rows = screen.getAllByTestId("new-thread-row");
		expect(rows).toHaveLength(2);
		expect(rows[0]?.previousElementSibling).toHaveAttribute("data-old-no", "5");
		expect(rows.map(tail)).toEqual([
			{ spans: [1, 1, 2, 2], card: 2, blank: 3 },
			{ spans: [1, 1, 2, 2], card: 3, blank: 2 },
		]);
		act(() => sideBySide.set(false));
		expect(screen.getAllByTestId("new-thread-row").map(tail)).toEqual([
			{ spans: [5], card: 0, blank: -1 },
			{ spans: [5], card: 0, blank: -1 },
		]);
	});

	it("on a phone keeps a thread's row and a composer across the table", async () => {
		vi.stubGlobal(
			"matchMedia",
			(query: string) =>
				({
					matches: false,
					media: query,
					addEventListener: () => {},
					removeEventListener: () => {},
				}) as unknown as MediaQueryList,
		);
		const { user } = setup({
			hunks: pairHunks(),
			clusters: [pairCluster()],
			threads: [thread("RIGHT", 6)],
		});
		await screen.findByText("new seven");
		const row = document.querySelector<HTMLElement>(
			'[data-testid="diff-line"][data-new-no="6"]',
		) as HTMLElement;
		// On a phone the bubble sits in its own row under the line's.
		await user.click(
			within(row.nextElementSibling as HTMLElement).getByRole("button", {
				name: /comment/,
			}),
		);
		const opened = screen.getByTestId("thread-row");
		expect(tail(opened)).toEqual({ spans: [6], card: 0, blank: -1 });
		expect(within(opened).getByTestId("thread-rail")).toHaveClass(
			"bg-unreviewed",
		);
		act(() => {
			openComposer(span("LEFT", 5));
		});
		const composer = await screen.findByTestId("new-thread-row");
		expect(tail(composer)).toEqual({ spans: [6], card: 0, blank: -1 });
	});

	it("on a phone, composers on both sides of a pair row share one row across the table", async () => {
		vi.stubGlobal(
			"matchMedia",
			(query: string) =>
				({
					matches: false,
					media: query,
					addEventListener: () => {},
					removeEventListener: () => {},
				}) as unknown as MediaQueryList,
		);
		setup({ hunks: pairHunks(), clusters: [pairCluster()], threads: [] });
		await screen.findByText("new seven");
		act(() => {
			openComposer(span("LEFT", 5));
			openComposer(span("RIGHT", 5));
		});
		const rows = await screen.findAllByTestId("new-thread-row");
		expect(rows).toHaveLength(1);
		const row = rows[0] as HTMLElement;
		expect(row.previousElementSibling).toHaveAttribute("data-old-no", "5");
		expect(row.previousElementSibling).toHaveAttribute("data-new-no", "5");
		expect(tail(row)).toEqual({ spans: [6], card: 0, blank: -1 });
		expect(within(row).getAllByTestId("new-thread")).toHaveLength(2);
	});

	it.each([
		["a desktop", false],
		["a phone", true],
	])(
		"on %s, a selection over the table leaves every bubble's count out",
		async (_, onPhone) => {
			if (onPhone)
				vi.stubGlobal(
					"matchMedia",
					(query: string) =>
						({
							matches: false,
							media: query,
							addEventListener: () => {},
							removeEventListener: () => {},
						}) as unknown as MediaQueryList,
				);
			const resolved = {
				...thread("RIGHT", 5),
				resolved: true,
				commentCount: 2,
			};
			const many = { ...thread("RIGHT", 6), commentCount: 3 };
			setup({
				hunks: pairHunks(),
				clusters: [pairCluster()],
				threads: [resolved, many, thread("RIGHT", 6), thread("LEFT", 5)],
				lead: {
					bubble: (
						<ThreadBubble
							file
							threads={[thread("RIGHT", 1)]}
							open={false}
							onToggle={() => {}}
						/>
					),
					row: () => null,
				},
			});
			await screen.findByText("new seven");
			const bubbles = screen.getAllByTestId("thread-bubble");
			expect(bubbles.length).toBeGreaterThanOrEqual(3);
			for (const bubble of bubbles) expect(bubble).toHaveClass("select-none");
			// From the table's start (the gap and the hunk header, with the
			// file's bubble)
			// over the pair rows (and, on a phone, the bubble rows under them).
			const row = (n: number) =>
				document.querySelector(
					`[data-testid="diff-line"][data-new-no="${n}"]`,
				) as HTMLElement;
			const range = document.createRange();
			range.setStartBefore(
				row(5).closest("table")?.firstElementChild ?? row(5),
			);
			range.setEndAfter(row(7).nextElementSibling ?? row(7));
			// No count, line number, sign, gap or header: the code only.
			expect(rangeText(range)).toBe(
				"line 4\tline 4\nold five\tnew five\nold six\tnew six\nnew seven",
			);
		},
	);

	describe("bubbles on a phone", () => {
		const phone = () =>
			vi.stubGlobal(
				"matchMedia",
				(query: string) =>
					({
						matches: false,
						media: query,
						addEventListener: () => {},
						removeEventListener: () => {},
					}) as unknown as MediaQueryList,
			);
		const byNew = (n: number) =>
			document.querySelector<HTMLElement>(
				`[data-testid="diff-line"][data-new-no="${n}"]`,
			) as HTMLElement;
		/** The bubbles of a bubble row's side, by name. */
		const sideBubbles = (row: Element, side: "LEFT" | "RIGHT") =>
			Array.from(
				row.querySelectorAll(
					`[data-bubbles="${side}"] [data-testid="thread-bubble"]`,
				),
			).map((b) => b.getAttribute("aria-label"));
		/** No room kept for bubbles in either code cell. */
		const unpadded = (row: HTMLElement) => {
			for (const side of ["LEFT", "RIGHT"] as const) {
				const cell = code(row, side);
				if (!cell) continue;
				expect(cell).not.toHaveClass("pr-12");
				expect(cell).not.toHaveClass("pr-24");
				expect(cell.querySelector('[data-testid="thread-bubble"]')).toBeNull();
			}
		};

		it("moves a right cell's bubble to a row of its own under the pair row, on the right", async () => {
			phone();
			const { user } = setup({
				hunks: pairHunks(),
				clusters: [pairCluster()],
				threads: [thread("RIGHT", 6)],
			});
			await screen.findByText("new seven");
			const row = byNew(6);
			unpadded(row);
			const bubbles = row.nextElementSibling as HTMLElement;
			expect(bubbles).toHaveAttribute("data-testid", "bubble-row");
			expect(sideBubbles(bubbles, "RIGHT")).toEqual(["1 comment on line 6"]);
			expect(sideBubbles(bubbles, "LEFT")).toEqual([]);
			expect(bubbles.querySelector('[data-bubbles="RIGHT"]')).toHaveClass(
				"justify-end",
			);
			// No line and no thread row: the scroll anchor, the line picks and
			// the floating cluster controls (they stop at thread rows) pass it by.
			expect(
				bubbles.matches(
					'[data-testid="diff-line"], [data-testid="thread-row"], [data-old-no], [data-new-no]',
				),
			).toBe(false);
			expect(
				bubbles.querySelector('[data-testid="code"], button[data-pick]'),
			).toBeNull();
			// The cluster's rail carries on beside it.
			expect(bubbles.querySelector("td")).toHaveClass("bg-unreviewed");
			// It opens its thread right under the bubble row, as before.
			const button = within(bubbles).getByRole("button", {
				name: "1 comment on line 6",
			});
			expect(button).toHaveAttribute("aria-expanded", "false");
			await user.click(button);
			const opened = screen.getByTestId("thread-row");
			expect(bubbles.nextElementSibling).toBe(opened);
			expect(button).toHaveAttribute("aria-expanded", "true");
			expect(button).toHaveAttribute("aria-controls", opened.id);
			await user.click(button);
			expect(screen.queryByTestId("thread-row")).toBeNull();
		});

		it("crossing the breakpoint gives focus back to the bubble that has it, not one another file's table had before", async () => {
			// A media query the test flips, telling every table.
			let wide = true;
			const listeners = new Set<() => void>();
			vi.stubGlobal(
				"matchMedia",
				(query: string) =>
					({
						get matches() {
							return wide;
						},
						media: query,
						addEventListener: (_: string, l: () => void) => listeners.add(l),
						removeEventListener: (_: string, l: () => void) =>
							listeners.delete(l),
					}) as unknown as MediaQueryList,
			);
			const flip = () =>
				act(() => {
					wide = !wide;
					for (const l of listeners) l();
				});
			// Two files' tables, the same thread in each, one commit for both.
			setup({
				hunks: pairHunks(),
				clusters: [pairCluster()],
				threads: [thread("RIGHT", 6)],
				twice: true,
			});
			await waitFor(() =>
				expect(screen.getAllByTestId("thread-bubble")).toHaveLength(2),
			);
			const tables = () => Array.from(document.querySelectorAll("table"));
			const bubbleIn = (t: number) =>
				tables()[t]?.querySelector<HTMLElement>(
					'[data-testid="thread-bubble"]',
				) as HTMLElement;
			act(() => bubbleIn(0).focus());
			act(() => bubbleIn(1).focus());
			flip();
			expect(bubbleIn(1).closest('[data-testid="bubble-row"]')).not.toBeNull();
			expect(bubbleIn(1)).toHaveFocus();
			flip();
			expect(bubbleIn(1)).toHaveFocus();
			// Focus gone with its bubble's table: nothing takes it later.
			// (The blur and the resize are separate tasks.)
			await act(async () => bubbleIn(1).blur());
			flip();
			expect(document.activeElement).toBe(document.body);
		});

		it("gives a context line's threads one bubble, on the right of its bubble row", async () => {
			phone();
			setup({
				hunks: pairHunks(),
				clusters: [pairCluster()],
				threads: [thread("LEFT", 4)],
			});
			await screen.findByText("new seven");
			const row = lineRows()[0] as HTMLElement;
			unpadded(row);
			const bubbles = row.nextElementSibling as HTMLElement;
			expect(sideBubbles(bubbles, "RIGHT")).toEqual(["1 comment on line 4"]);
			expect(sideBubbles(bubbles, "LEFT")).toEqual([]);
			expect(screen.getAllByTestId("thread-bubble")).toHaveLength(1);
		});

		it("puts a left cell's bubble on the left, and both sides' in one row", async () => {
			phone();
			setup({
				hunks: pairHunks(),
				clusters: [pairCluster()],
				threads: [thread("LEFT", 5), thread("LEFT", 6), thread("RIGHT", 6)],
			});
			await screen.findByText("new seven");
			const five = byNew(5);
			unpadded(five);
			const fiveBubbles = five.nextElementSibling as HTMLElement;
			expect(fiveBubbles).toHaveAttribute("data-testid", "bubble-row");
			expect(sideBubbles(fiveBubbles, "LEFT")).toEqual([
				"1 comment on old line 5",
			]);
			expect(sideBubbles(fiveBubbles, "RIGHT")).toEqual([]);
			expect(
				fiveBubbles.querySelector('[data-bubbles="LEFT"]'),
			).not.toHaveClass("justify-end");

			const six = byNew(6);
			unpadded(six);
			const sixBubbles = six.nextElementSibling as HTMLElement;
			expect(sixBubbles).toHaveAttribute("data-testid", "bubble-row");
			expect(sideBubbles(sixBubbles, "LEFT")).toEqual([
				"1 comment on old line 6",
			]);
			expect(sideBubbles(sixBubbles, "RIGHT")).toEqual(["1 comment on line 6"]);
			expect(screen.getAllByTestId("bubble-row")).toHaveLength(2);
		});

		it("moves the file bubble on the first row to its bubble row, the file's threads under it", async () => {
			phone();
			const { user } = setup({
				hunks: pairHunks(),
				clusters: [pairCluster()],
				threads: [thread("RIGHT", 1)],
				lead: {
					bubble: (
						<ThreadBubble
							inline
							file
							threads={[]}
							label="Comment on file"
							open
							onToggle={() => {}}
						/>
					),
					row: (columns) => (
						<tr data-testid="file-threads-row">
							<td colSpan={columns} />
						</tr>
					),
				},
			});
			await screen.findByText("new seven");
			// The first row is the gap's until its lines load: then line 1's.
			const gap = screen.getAllByTestId("gap-row")[0] as HTMLElement;
			await user.click(
				within(gap).getAllByRole("button", { name: /above/ })[0] as HTMLElement,
			);
			await screen.findAllByText("line 1");
			const first = lineRows()[0] as HTMLElement;
			expect(first).toHaveAttribute("data-new-no", "1");
			unpadded(first);
			const bubbles = first.nextElementSibling as HTMLElement;
			expect(bubbles).toHaveAttribute("data-testid", "bubble-row");
			expect(sideBubbles(bubbles, "RIGHT")).toEqual([
				"Comment on file",
				"1 comment on line 1",
			]);
			expect(bubbles.nextElementSibling).toHaveAttribute(
				"data-testid",
				"file-threads-row",
			);
		});

		it("keeps bubbles in their cells on a wide screen and in unified", async () => {
			setup({
				hunks: pairHunks(),
				clusters: [pairCluster()],
				threads: [thread("RIGHT", 6), thread("LEFT", 5)],
			});
			await screen.findByText("new seven");
			expect(screen.queryByTestId("bubble-row")).toBeNull();
			expect(code(byNew(6), "RIGHT")).toHaveClass("pr-12");
			expect(code(byNew(5), "LEFT")).toHaveClass("pr-12");
			cleanup();
			phone();
			sideBySide.set(false);
			setup({
				hunks: pairHunks(),
				clusters: [pairCluster()],
				threads: [thread("RIGHT", 6)],
			});
			await screen.findByText("new seven");
			expect(screen.queryByTestId("bubble-row")).toBeNull();
			expect(screen.getAllByTestId("thread-bubble")).toHaveLength(1);
		});
	});

	it("lands on one cell of a pair row, and on both cells of a context row", async () => {
		setup({
			hunks: pairHunks(),
			clusters: [pairCluster()],
			landing: { path: PATH, line: 6, side: "LEFT", index: 0, seq: 1 },
		});
		await screen.findByText("new seven");
		const row = document.querySelector<HTMLElement>(
			'[data-testid="diff-line"][data-landed]',
		) as HTMLElement;
		expect(row).toHaveAttribute("data-old-no", "6");
		expect(code(row, "LEFT")).toHaveAttribute("data-landed");
		expect(code(row, "LEFT")).toHaveClass("mark-tint-cell");
		expect(number(row, "LEFT")).toHaveClass("mark-tint-cell");
		expect(code(row, "RIGHT")).not.toHaveAttribute("data-landed");
		expect(code(row, "RIGHT")).not.toHaveClass("mark-tint-cell");
		expect(number(row, "RIGHT")).not.toHaveClass("mark-tint-cell");
		// The accent rail is the row's.
		expect(row.className).toMatch(/first-child\]:bg-accent/);
		expect(window.scrollTo).toHaveBeenCalled();
		cleanup();
		setup({
			hunks: pairHunks(),
			clusters: [pairCluster()],
			landing: { path: PATH, line: 4, side: "RIGHT", index: 0, seq: 2 },
		});
		await screen.findByText("new seven");
		const ctxRow = document.querySelector<HTMLElement>(
			'[data-testid="diff-line"][data-landed]',
		) as HTMLElement;
		expect(ctxRow.dataset.kind).toBe("context");
		expect(code(ctxRow, "LEFT")).toHaveAttribute("data-landed");
		expect(code(ctxRow, "RIGHT")).toHaveAttribute("data-landed");
	});

	it("notes a missing final newline under the side that lacks it", async () => {
		setup({
			hunks: pairHunks([{}, { noNewline: true }]),
			clusters: [pairCluster()],
		});
		await screen.findByText("new seven");
		const notes = screen.getAllByText("\\ No newline at end of file");
		expect(notes).toHaveLength(1);
		const note = notes[0]?.closest("tr") as HTMLElement;
		expect(note).toHaveAttribute("data-testid", "no-newline");
		expect(lineRows()[2]?.nextElementSibling).toBe(note);
		// Rail, controls, old number, old code, new number, new code: the note
		// sits in the code cell of its side, and those cells name no side (only
		// code cells do).
		const sideCells = (tr: HTMLElement) => {
			const tds = tr.querySelectorAll("td");
			expect(tds).toHaveLength(6);
			expect(tr.querySelectorAll("[data-side]")).toHaveLength(0);
			return [tds[3]?.textContent, tds[5]?.textContent];
		};
		expect(sideCells(note)).toEqual(["\\ No newline at end of file", ""]);
		cleanup();
		setup({
			hunks: pairHunks([{}, { noNewline: true }, {}, {}, { noNewline: true }]),
			clusters: [pairCluster()],
		});
		await screen.findByText("new seven");
		// Old 6 is in the second pair row, new 7 in the third: a note under each.
		const rows = screen
			.getAllByText("\\ No newline at end of file")
			.map((el) => el.closest("tr") as HTMLElement);
		expect(rows).toHaveLength(2);
		expect(lineRows()[2]?.nextElementSibling).toBe(rows[0]);
		expect(lineRows()[3]?.nextElementSibling).toBe(rows[1]);
		expect(sideCells(rows[0] as HTMLElement)).toEqual([
			"\\ No newline at end of file",
			"",
		]);
		expect(sideCells(rows[1] as HTMLElement)).toEqual([
			"",
			"\\ No newline at end of file",
		]);
		cleanup();
		// A context line lacking it: on both sides.
		const lastLine: FileHunks = {
			newLineCount: 2,
			hunks: [
				{
					oldStart: 1,
					oldCount: 2,
					newStart: 1,
					newCount: 2,
					lines: [
						del(1, "a", "c"),
						add(1, "b", "c"),
						{ ...ctx(2, 2), noNewline: true },
					],
				},
			],
		};
		setup({ hunks: lastLine, clusters: [pairCluster()] });
		await screen.findAllByText("line 2");
		const ctxNotes = screen.getAllByText("\\ No newline at end of file");
		expect(ctxNotes).toHaveLength(2);
		const ctxNote = ctxNotes[0]?.closest("tr") as HTMLElement;
		expect(ctxNotes[1]?.closest("tr")).toBe(ctxNote);
		expect(sideCells(ctxNote)).toEqual([
			"\\ No newline at end of file",
			"\\ No newline at end of file",
		]);
	});

	it("marks only the cell of the thread's side", async () => {
		setup({
			hunks: pairHunks(),
			clusters: [pairCluster()],
			threads: [thread("RIGHT", 6)],
		});
		await screen.findByText("new seven");
		const row = document.querySelector<HTMLElement>(
			'[data-testid="diff-line"][data-new-no="6"]',
		) as HTMLElement;
		expect(row).toHaveAttribute("data-commented");
		expect(code(row, "RIGHT")).toHaveAttribute("data-commented");
		expect(code(row, "RIGHT")).toHaveClass("thread-mark-cell");
		expect(number(row, "RIGHT")).toHaveClass("thread-mark-cell");
		expect(code(row, "LEFT")).not.toHaveAttribute("data-commented");
		expect(code(row, "LEFT")).not.toHaveClass("thread-mark-cell");
		expect(number(row, "LEFT")).not.toHaveClass("thread-mark-cell");
		expect(screen.getAllByTestId("thread-bubble")).toHaveLength(1);
		expect(
			code(row, "LEFT")?.querySelector('[data-testid="thread-bubble"]'),
		).toBeNull();
	});

	it("keeps a thread opened on the old side of a unified ~ pair open after the switch", async () => {
		// Opened in unified under the key its threads end on (LEFT:9, not the
		// row's first key), so the left cell of the side-by-side pair reads it.
		sideBySide.set(false);
		ignoreWhitespace.set(true);
		const { user } = setup({ threads: [thread("LEFT", 9)] });
		await screen.findByText("Whitespace only · 6 lines");
		const bubble = screen.getByRole("button", {
			name: "1 comment on old line 9",
		});
		await user.click(bubble);
		expect(screen.getAllByTestId("thread-row")).toHaveLength(1);
		const unifiedRow = document.querySelector(
			'[data-testid="diff-line"][data-old-no="9"]',
		);
		expect(unifiedRow?.nextElementSibling).toBe(
			screen.getByTestId("thread-row"),
		);
		act(() => sideBySide.set(true));
		expect(screen.getAllByTestId("thread-row")).toHaveLength(1);
		const row = document.querySelector<HTMLElement>(
			'[data-testid="diff-line"][data-old-no="9"]',
		) as HTMLElement;
		expect(row.dataset.kind).toBe("pair");
		expect(row.nextElementSibling).toBe(screen.getByTestId("thread-row"));
		const left = within(code(row, "LEFT") as HTMLElement).getByTestId(
			"thread-bubble",
		);
		expect(left).toHaveAttribute("aria-expanded", "true");
		expect(left).toHaveAttribute(
			"aria-controls",
			screen.getByTestId("thread-row").id,
		);
		// And it closes from there.
		await user.click(left);
		expect(screen.queryByTestId("thread-row")).toBeNull();
		act(() => sideBySide.set(false));
		expect(screen.queryByTestId("thread-row")).toBeNull();
	});

	it("with Ignore whitespace on, keeps a whitespace pair as one row with each side's own text, between positional pairs", async () => {
		ignoreWhitespace.set(true);
		const composed: FileHunks = {
			newLineCount: 5,
			hunks: [
				{
					oldStart: 1,
					oldCount: 5,
					newStart: 1,
					newCount: 5,
					lines: [
						ctx(1, 1),
						del(2, "d1", "m"),
						del(3, "\td2", "m"),
						del(4, "d3", "m"),
						add(2, "a1", "m"),
						add(3, "  d2", "m"),
						add(4, "a3", "m"),
						ctx(5, 5),
					],
				},
			],
		};
		setup({
			hunks: composed,
			clusters: [
				cluster("m", {
					oldStart: 2,
					oldCount: 3,
					newStart: 2,
					newCount: 3,
					lines: 6,
				}),
			],
		});
		await screen.findByText("a3");
		const rows = lineRows();
		expect(rows.map((r) => r.dataset.kind)).toEqual([
			"context",
			"pair",
			"pair",
			"pair",
			"context",
		]);
		expect(rows.map(numbers)).toEqual([
			["1", "1"],
			["2", "2"],
			["3", "3"],
			["4", "4"],
			["5", "5"],
		]);
		const ws = rows[2] as HTMLElement;
		expect(code(ws, "LEFT")).toHaveAttribute("data-kind", "ws");
		expect(code(ws, "RIGHT")).toHaveAttribute("data-kind", "ws");
		// Each side's own text, whitespace and all.
		expect(code(ws, "LEFT")?.textContent).toBe("~\td2");
		expect(code(ws, "RIGHT")?.textContent).toBe("~  d2");
		expect(code(ws, "LEFT")).toHaveClass("bg-band");
		expect(
			screen.getAllByRole("img", { name: "Whitespace only" }),
		).toHaveLength(2);
		expect(code(rows[1] as HTMLElement, "LEFT")).toHaveTextContent("d1");
		expect(code(rows[1] as HTMLElement, "RIGHT")).toHaveTextContent("a1");
		expect(code(rows[3] as HTMLElement, "LEFT")).toHaveTextContent("d3");
		expect(code(rows[3] as HTMLElement, "RIGHT")).toHaveTextContent("a3");
	});

	it("with Ignore whitespace on, a whitespace-only cluster is still one collapsed row over the whole table", async () => {
		ignoreWhitespace.set(true);
		const { collapsed, user } = setup();
		await screen.findByText("Whitespace only · 6 lines");
		expect(collapsed()).toHaveLength(1);
		expect(colSpans("ws-cluster")).toEqual([[1, 1, 4]]);
		expect(lineRows().map((r) => r.dataset.kind)).toEqual([
			"context",
			"context",
			"context",
			"context",
			"pair",
			"pair",
			"context",
			"context",
			"context",
		]);
		const expand = screen.getByRole("button", {
			name: "Whitespace only · 6 lines",
		});
		await user.click(expand);
		const shown = lineRows().slice(1, 4);
		expect(shown.map((r) => r.dataset.kind)).toEqual(["pair", "pair", "pair"]);
		expect(shown.map(numbers)).toEqual([
			["2", "2"],
			["3", "3"],
			["4", "4"],
		]);
		for (const row of shown) {
			expect(code(row, "LEFT")).toHaveAttribute("data-kind", "ws");
			expect(code(row, "RIGHT")).toHaveAttribute("data-kind", "ws");
		}
		// The expanded state survives a switch to unified and back.
		act(() => sideBySide.set(false));
		expect(collapsed()[0]).toHaveAttribute("data-expanded");
		expect(lineRows()).toHaveLength(13);
		act(() => sideBySide.set(true));
		expect(collapsed()[0]).toHaveAttribute("data-expanded");
		expect(lineRows()).toHaveLength(12);
	});

	it("keeps expanded context when the file closes and opens again", async () => {
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const open = () =>
			setup({ hunks: { ...hunks, newLineCount: 20 }, queryClient });
		const first = open();
		const gap = (await screen.findAllByTestId("gap-row"))[0] as HTMLElement;
		await first.user.click(
			within(gap).getAllByRole("button", { name: /below/ })[0] as HTMLElement,
		);
		await waitFor(() =>
			expect(document.querySelector('tr[data-new-no="13"]')).not.toBeNull(),
		);
		const loads = (calls: string[]) =>
			calls.filter((url) => url.includes("/context")).length;
		expect(loads(first.calls())).toBe(1);

		// The file closes (DiffBody unmounts) and opens again.
		cleanup();
		const again = open();
		await waitFor(() =>
			expect(document.querySelector('tr[data-new-no="13"]')).not.toBeNull(),
		);
		expect(loads(again.calls())).toBe(0);
	});

	it("spans every table-wide row over six columns, five in unified", async () => {
		ignoreWhitespace.set(true);
		// A longer file: a gap row below the hunk.
		const { user } = setup({
			hunks: { ...hunks, newLineCount: 20 },
			threads: [thread("RIGHT", 8)],
		});
		await screen.findByText("Whitespace only · 6 lines");
		await user.click(screen.getByRole("button", { name: /comment on line 8/ }));
		const spans = () => ({
			header: Array.from(
				document.querySelectorAll<HTMLTableCellElement>(
					"tbody > tr > td[colspan]",
				),
			)
				.filter((td) => td.parentElement?.textContent?.startsWith("@@"))
				.map((td) => td.colSpan),
			gap: colSpans("gap-row"),
			ws: colSpans("ws-cluster"),
			thread: colSpans("thread-row"),
		});
		// A thread's row takes its side's two columns, under the rail and controls.
		expect(spans()).toEqual({
			header: [6],
			gap: [[2, 4]],
			ws: [[1, 1, 4]],
			thread: [[1, 1, 2, 2]],
		});
		act(() => sideBySide.set(false));
		expect(spans()).toEqual({
			header: [5],
			gap: [[2, 3]],
			ws: [[1, 1, 3]],
			thread: [[5]],
		});
	});

	it("sizes the number columns by the file's largest line number, three digits at least", async () => {
		setup({
			hunks: { ...pairHunks(), newLineCount: 1200 },
			clusters: [pairCluster()],
		});
		await screen.findByText("new seven");
		// The table says how wide (`--num-w`); every number cell, blank ones
		// too, and side by side the number columns themselves, take it.
		const width = () =>
			document.querySelector("table")?.style.getPropertyValue("--num-w");
		const sized = () => {
			const cells = document.querySelectorAll<HTMLElement>(
				'td[data-testid="old"], td[data-testid="new"]',
			);
			return (
				cells.length > 0 &&
				[...cells].every(
					(el) =>
						el.className.includes("w-[var(--num-w,3rem)]") &&
						el.className.includes("min-w-[var(--num-w,3rem)]"),
				)
			);
		};
		expect(width()).toBe("calc(4ch + var(--num-pad, 1rem))");
		expect(document.querySelectorAll("col")).toHaveLength(6);
		expect(
			[...document.querySelectorAll("col")].filter((c) =>
				c.className.includes("--num-w"),
			),
		).toHaveLength(2);
		// Blank number cells (a side with no line) are sized like the rest.
		expect(
			document.querySelectorAll('td[data-blank][data-testid="old"]').length,
		).toBeGreaterThan(0);
		expect(sized()).toBe(true);
		cleanup();
		setup({
			hunks: { ...pairHunks(), newLineCount: 80 },
			clusters: [pairCluster()],
		});
		await screen.findByText("new seven");
		expect(width()).toBe("calc(3ch + var(--num-pad, 1rem))");
		expect(sized()).toBe(true);
		// Unified too.
		act(() => sideBySide.set(false));
		expect(width()).toBe("calc(3ch + var(--num-pad, 1rem))");
		expect(sized()).toBe(true);
		// A deleted tail numbers higher on the old side than the new file is long.
		cleanup();
		setup({
			hunks: {
				newLineCount: 3,
				hunks: [
					{
						oldStart: 1,
						oldCount: 1001,
						newStart: 1,
						newCount: 3,
						lines: [ctx(1, 1), ctx(2, 2), ctx(3, 3), del(1001, "gone", "c")],
					},
				],
			},
			clusters: [pairCluster()],
		});
		await screen.findByText("gone");
		expect(width()).toBe("calc(4ch + var(--num-pad, 1rem))");
	});

	it("keeps unified's markup, its code cell naming its side", async () => {
		act(() => sideBySide.set(false));
		setup({ hunks: pairHunks(), clusters: [pairCluster()] });
		await screen.findByText("new seven");
		expect(document.querySelector("table")).toHaveAttribute(
			"data-view",
			"unified",
		);
		expect(document.querySelector("table")).toHaveClass("min-w-full");
		const sides = lineRows().map((row) => [
			row.dataset.kind,
			row.querySelector('td[data-testid="code"]')?.getAttribute("data-side"),
			row.querySelectorAll("td").length,
		]);
		expect(sides).toEqual([
			["context", "RIGHT", 5],
			["del", "LEFT", 5],
			["del", "LEFT", 5],
			["add", "RIGHT", 5],
			["add", "RIGHT", 5],
			["add", "RIGHT", 5],
			["context", "RIGHT", 5],
		]);
		expect(document.querySelectorAll("td[data-blank]")).toHaveLength(0);
	});

	/** Selects `el`'s contents (or nothing) and tells the document, as a browser would. */
	const select = (el: Element | null) => {
		const selection = window.getSelection();
		selection?.removeAllRanges();
		if (el) {
			const range = document.createRange();
			range.selectNodeContents(el);
			selection?.addRange(range);
		}
		document.dispatchEvent(new Event("selectionchange"));
	};
	const selecting = () =>
		document.querySelector("table")?.getAttribute("data-selecting") ?? null;

	it("marks the table with the side a text selection starts on, and clears it when the selection goes", async () => {
		setup({ hunks: pairHunks(), clusters: [pairCluster()] });
		await screen.findByText("new seven");
		const row = lineRows()[1] as HTMLElement;
		expect(selecting()).toBeNull();
		// The pointer goes down on the new side: the old side is off limits
		// at once, before any selection exists.
		fireEvent.pointerDown(code(row, "RIGHT") as HTMLElement);
		expect(selecting()).toBe("new");
		// The caret the browser places on mouse down is a collapsed selection:
		// while the pointer is down it doesn't clear the mark, or a fast drag
		// could reach the other side before the first move's selection sets
		// the mark again.
		select(null);
		expect(selecting()).toBe("new");
		// A selection on that side keeps the mark once the pointer is up.
		fireEvent.pointerUp(document.body);
		select(code(row, "RIGHT"));
		expect(selecting()).toBe("new");
		// Collapsed with the pointer up: the mark goes, so the next drag can
		// start on either side.
		select(null);
		expect(selecting()).toBeNull();
		// A selection whose anchor is in an old-side cell marks the old side.
		select(code(row, "LEFT"));
		expect(selecting()).toBe("old");
		// Anchored outside this table: not ours.
		const elsewhere = document.createElement("p");
		elsewhere.textContent = "outside";
		document.body.append(elsewhere);
		select(elsewhere);
		expect(selecting()).toBeNull();
		elsewhere.remove();
	});

	it("ignores a pointer down on a number cell: it can't start a selection, so nothing would clear the mark", async () => {
		setup({ hunks: pairHunks(), clusters: [pairCluster()] });
		await screen.findByText("new seven");
		const row = lineRows()[1] as HTMLElement;
		fireEvent.pointerDown(number(row, "RIGHT") as HTMLElement);
		fireEvent.pointerUp(document.body);
		expect(selecting()).toBeNull();
		fireEvent.pointerDown(number(row, "LEFT") as HTMLElement);
		expect(selecting()).toBeNull();
	});

	it("never marks a unified table", async () => {
		act(() => sideBySide.set(false));
		setup({ hunks: pairHunks(), clusters: [pairCluster()] });
		await screen.findByText("new seven");
		const [, delRow, , addRow] = lineRows() as HTMLElement[];
		fireEvent.pointerDown(
			(addRow as HTMLElement).querySelector(
				'td[data-testid="code"]',
			) as HTMLElement,
		);
		expect(selecting()).toBeNull();
		select((delRow as HTMLElement).querySelector('td[data-testid="code"]'));
		expect(selecting()).toBeNull();
	});

	it("drops the mark and its document listener on the switch to unified and on unmount", async () => {
		const added = vi.spyOn(document, "addEventListener");
		const removed = vi.spyOn(document, "removeEventListener");
		setup({ hunks: pairHunks(), clusters: [pairCluster()] });
		await screen.findByText("new seven");
		const ours = ["selectionchange", "pointerup", "pointercancel"];
		const listeners = (spy: typeof added) =>
			spy.mock.calls
				.filter(([type]) => ours.includes(type))
				.map(([type, listener]) => [type, listener]);
		expect(listeners(added).map(([type]) => type)).toEqual(ours);
		const row = lineRows()[1] as HTMLElement;
		select(code(row, "LEFT"));
		expect(selecting()).toBe("old");
		act(() => sideBySide.set(false));
		expect(selecting()).toBeNull();
		expect(listeners(removed)).toEqual(listeners(added));
		act(() => sideBySide.set(true));
		expect(listeners(added)).toHaveLength(ours.length * 2);
		cleanup();
		expect(listeners(removed)).toEqual(listeners(added));
	});
});

describe("number columns: as wide as the file's largest line number needs", () => {
	const hunk = (
		oldStart: number,
		oldCount: number,
		newStart: number,
		newCount: number,
	) => ({ oldStart, oldCount, newStart, newCount, lines: [] });

	it("three digits at least", () => {
		expect(numberDigits(undefined)).toBe(3);
		expect(numberDigits({ hunks: [hunk(1, 1, 1, 2)], newLineCount: 9 })).toBe(
			3,
		);
	});

	it("four or five digits by the longer side, old or new", () => {
		expect(
			numberDigits({ hunks: [hunk(1, 1, 1, 1)], newLineCount: 1200 }),
		).toBe(4);
		// The old file was longer: 900 lines plus the 9,200 a hunk removed.
		expect(
			numberDigits({ hunks: [hunk(10, 9300, 10, 100)], newLineCount: 900 }),
		).toBe(5);
		expect(
			numberDigits({ hunks: [hunk(1, 1, 1, 1)], newLineCount: 12345 }),
		).toBe(5);
	});

	it("sizes the cells from it; touch keeps 48px", async () => {
		const client = new QueryClient();
		client.setQueryData(hunksQuery("r1", 0).queryKey, {
			hunks: [
				{
					oldStart: 1,
					oldCount: 0,
					newStart: 1,
					newCount: 1,
					lines: [{ kind: "add", newNo: 1, text: "x" }],
				},
			],
			newLineCount: 1500,
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("{}", { status: 404 })),
		);
		render(
			<QueryClientProvider client={client}>
				<DiffBody
					file={{
						index: 0,
						path: PATH,
						status: "added",
						binary: false,
						submodule: false,
						additions: 1,
						deletions: 0,
						clusters: [],
						done: false,
						reviewed: false,
						crossedOff: false,
					}}
					revision="r1"
					onToggle={() => {}}
					onCrossOff={() => {}}
				/>
			</QueryClientProvider>,
		);
		const row = await screen.findByTestId("diff-line");
		expect(row.closest("table")?.style.getPropertyValue("--num-w")).toBe(
			"calc(4ch + var(--num-pad, 1rem))",
		);
		const number = within(row).getByTestId("new");
		expect(number.className).toContain("w-[var(--num-w,3rem)]");
		expect(number.className).toContain("min-w-[var(--num-w,3rem)]");
	});
});

const agentThread = (
	line: number,
	more: Partial<AgentThread> = {},
): AgentThread => ({
	id: `A${line}`,
	anchor: {
		subject: "line",
		path: PATH,
		commit: HEAD,
		side: "RIGHT",
		line,
		startSide: "RIGHT",
		startLine: line,
	},
	openedBy: "human",
	at: "2026-11-07T10:00:00Z",
	messages: [
		{ id: "m1", by: "human", at: "2026-11-07T10:00:00Z", text: "why?" },
	],
	resolved: false,
	waiting: true,
	unread: false,
	...more,
});

describe("DiffBody: the agent's threads", () => {
	beforeEach(() => {
		// The describe above leaves its last table mounted.
		cleanup();
		showInvisibles.set(false);
		window.scrollTo = vi.fn();
	});
	afterEach(() => {
		cleanup();
		resetAgentComposers();
		vi.unstubAllGlobals();
		localStorage.clear();
		showInvisibles.reset();
		sideBySide.reset();
	});

	it("puts an agent bubble beside the comment bubble, each with its own count and rows", async () => {
		const { user } = setup({
			threads: [thread("RIGHT", 10)],
			agentThreads: [
				agentThread(10),
				agentThread(10, { id: "A10b", waiting: false }),
			],
		});
		await screen.findByText("line 10");
		const row = document.querySelector<HTMLElement>(
			'[data-testid="diff-line"][data-new-no="10"]',
		) as HTMLElement;
		const cell = within(row).getByTestId("code");
		// Room for both bubbles: never over the code.
		expect(cell).toHaveClass("pr-24");
		const comment = within(row).getByTestId("thread-bubble");
		const agent = within(row).getByTestId("agent-bubble");
		expect(comment).toHaveAccessibleName("1 comment on line 10");
		expect(agent).toHaveAccessibleName("2 agent threads on line 10, 1 waiting");
		expect(within(agent).getByTestId("agent-waiting-dot")).toBeTruthy();
		await user.click(agent);
		const opened = screen.getByTestId("agent-thread-row");
		expect(row.nextElementSibling).toBe(opened);
		expect(within(opened).getAllByTestId("agent-thread")).toHaveLength(2);
		expect(screen.queryByTestId("thread-row")).toBeNull();
		expect(agent).toHaveAttribute("aria-expanded", "true");
		// Both open: the comments first, then the agent's.
		await user.click(comment);
		expect(row.nextElementSibling).toBe(screen.getByTestId("thread-row"));
		expect(screen.getByTestId("thread-row").nextElementSibling).toBe(opened);
		await user.click(agent);
		expect(screen.queryByTestId("agent-thread-row")).toBeNull();
	});

	it("an agent thread asked on an earlier head shows on its traced line, as the agent's", async () => {
		const { user } = setup({
			threads: [],
			agentThreads: [
				agentThread(5, {
					anchor: {
						subject: "line",
						path: PATH,
						commit: "e".repeat(40),
						side: "RIGHT",
						line: 5,
						startSide: "RIGHT",
						startLine: 5,
					},
				}),
			],
			agentPlacements: new Map([
				[
					"A5",
					{
						kind: "placed",
						anchor: {
							path: PATH,
							startSide: "RIGHT",
							startLine: 11,
							side: "RIGHT",
							line: 11,
						},
						changed: false,
					},
				],
			]),
		});
		await screen.findByText("line 11");
		const rowOf = (n: number) =>
			document.querySelector<HTMLElement>(
				`[data-testid="diff-line"][data-new-no="${n}"]`,
			) as HTMLElement;
		expect(within(rowOf(5)).queryByTestId("agent-bubble")).toBeNull();
		const bubble = within(rowOf(11)).getByTestId("agent-bubble");
		expect(bubble).toHaveAccessibleName("1 agent thread on line 11, 1 waiting");
		// Its own bubble in the agent's tint, the sparkle on it.
		expect(bubble.firstElementChild).toHaveClass("bg-agent", "text-agent-ink");
		expect(within(rowOf(11)).queryByTestId("thread-bubble")).toBeNull();
		await user.click(bubble);
		const opened = screen.getByTestId("agent-thread-row");
		expect(rowOf(11).nextElementSibling).toBe(opened);
		const card = within(opened).getByTestId("agent-thread");
		expect(card).toHaveClass("border-agent-edge");
		expect(card).toHaveAttribute("data-thread", "A5");
		// On the viewed head now: not marked as from an earlier version.
		expect(within(card).queryByTestId("agent-outdated")).toBeNull();
	});

	it("an agent thread whose line was rewritten since: on the new line with the changed chip and the code it was asked on, never the lines it sits on now", async () => {
		const { user } = setup({
			router: true,
			threads: [],
			agentThreads: [
				agentThread(5, {
					anchor: {
						subject: "line",
						path: PATH,
						commit: "e".repeat(40),
						side: "RIGHT",
						line: 5,
						startSide: "RIGHT",
						startLine: 5,
					},
					// The code it was asked on (PS1's lines 3–7).
					code: {
						anchor: {
							path: PATH,
							commit: "e".repeat(40),
							side: "RIGHT",
							line: 5,
							startSide: "RIGHT",
							startLine: 5,
							at: "2026-11-07T10:00:00Z",
						},
						rows: [3, 4, 5, 6, 7].map((n) => ({
							kind: "context" as const,
							oldNo: n,
							newNo: n,
							text: n === 5 ? "was five" : `old ${n}`,
							marked: n === 5,
						})),
						source: "clone",
						snapshot: { same: true },
					},
				}),
			],
			agentPlacements: new Map([
				[
					"A5",
					{
						kind: "changed",
						anchor: {
							path: PATH,
							startSide: "RIGHT",
							startLine: 11,
							side: "RIGHT",
							line: 11,
						},
						old: { side: "RIGHT", startLine: 5, line: 5, text: ["was five"] },
						now: ["line 11"],
					},
				],
			]),
		});
		await screen.findByText("line 11");
		const row = document.querySelector<HTMLElement>(
			'[data-testid="diff-line"][data-new-no="11"]',
		) as HTMLElement;
		await user.click(within(row).getByTestId("agent-bubble"));
		const opened = screen.getByTestId("agent-thread-row");
		expect(within(opened).getByTestId("placement-changed")).toHaveTextContent(
			"changed since",
		);
		expect(
			within(opened)
				.getAllByTestId("original-code-line")
				.map((l) => l.textContent),
		).toEqual([
			expect.stringContaining("old 3"),
			expect.stringContaining("old 4"),
			expect.stringContaining("was five"),
			expect.stringContaining("old 6"),
			expect.stringContaining("old 7"),
		]);
		// The line it sits on now is the diff's row, not in the thread.
		expect(within(opened).queryByText(/line 11/)).toBeNull();
		expect(within(opened).getByTestId("placement-fate-line")).toHaveTextContent(
			"Line rewritten",
		);
		expect(within(opened).getByTestId("agent-thread")).toBeTruthy();
	});

	it("shows agent threads before GitHub's threads are in", async () => {
		setup({ agentThreads: [agentThread(10)], sessionHead: HEAD });
		// No DiffThreads: the agent's head comes from the session.
		await screen.findByText("line 10");
		expect(screen.getByTestId("agent-bubble")).toHaveAccessibleName(
			"1 agent thread on line 10, 1 waiting",
		);
		expect(screen.queryByTestId("thread-bubble")).toBeNull();
	});

	it("opens an Ask agent composer under its span's last row, after the comment composers", async () => {
		setup({ threads: [] });
		await screen.findByText("line 10");
		const span: CodeSpan = {
			path: PATH,
			commit: HEAD,
			subject: "line",
			startSide: "RIGHT",
			startLine: 10,
			side: "RIGHT",
			line: 10,
		};
		act(() => {
			openComposer(span);
			openAgentComposer(span);
		});
		const row = document.querySelector<HTMLElement>(
			'[data-testid="diff-line"][data-new-no="10"]',
		) as HTMLElement;
		const comments = row.nextElementSibling as HTMLElement;
		expect(comments).toHaveAttribute("data-testid", "new-thread-row");
		const asking = comments.nextElementSibling as HTMLElement;
		expect(asking).toHaveAttribute("data-testid", "agent-composer-row");
		expect(
			within(asking).getByRole("textbox", { name: "Ask your agent" }),
		).toHaveFocus();
		expect(within(asking).getByTestId("agent-composer-ask")).toBeDisabled();
		resetComposers();
	});

	it("side by side: the agent bubble sits in its side's cell", async () => {
		sideBySide.set(true);
		setup({ threads: [], agentThreads: [agentThread(8)] });
		await screen.findAllByText("line 10");
		const row = document.querySelector<HTMLElement>(
			'[data-testid="diff-line"][data-new-no="8"]',
		) as HTMLElement;
		const right = row.querySelector('[data-testid="code"][data-side="RIGHT"]');
		expect(
			within(right as HTMLElement).getByTestId("agent-bubble"),
		).toBeTruthy();
	});
});

describe("DiffBody find", () => {
	beforeEach(() => {
		// The describe above leaves its last table mounted.
		cleanup();
		showInvisibles.set(false);
		window.scrollTo = vi.fn();
	});
	afterEach(() => {
		cleanup();
		contextRanges.reset();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		localStorage.clear();
		showInvisibles.reset();
		ignoreWhitespace.reset();
		sideBySide.reset();
	});

	/** A find whose current hit is `current`, with no marks. */
	const findAt = (
		current: DiffFind["current"],
		stepSeq = 0,
		marksOf: DiffFind["marksOf"] = () => [],
		shown = true,
	): DiffFind => ({ marksOf, current, stepSeq, shown });

	it("paints the find's marks on each line's cell and the current hit's row", async () => {
		setup({
			find: findAt({ old: false, line: 8 }, 0, (side, line) =>
				side === "RIGHT" && line === 8
					? [{ from: 6, to: 7, current: true }]
					: side === "LEFT" && line === 8
						? [{ from: 6, to: 7, current: false }]
						: [],
			),
		});
		await screen.findByText("line 12");
		const added = document.querySelector('tr[data-new-no="8"]') as HTMLElement;
		expect(added).toHaveAttribute("data-find-current");
		expect(added).toHaveClass("mark-tint");
		expect(added.querySelector("[data-find-current]")?.textContent).toBe("x");
		const deleted = document.querySelector(
			'tr[data-old-no="8"]:not([data-new-no])',
		) as HTMLElement;
		expect(deleted.querySelector("[data-find-mark]")?.textContent).toBe("x");
		expect(deleted).not.toHaveAttribute("data-find-current");
		expect(deleted.querySelector("[data-find-current]")).toBeNull();
		expect(deleted).not.toHaveClass("mark-tint");
		// No other row is current.
		expect(document.querySelectorAll("tr[data-find-current]")).toHaveLength(1);
	});

	it("side by side, the current hit paints its side's cell; a context line both cells", async () => {
		sideBySide.set(true);
		const code = (row: Element, side: "LEFT" | "RIGHT") =>
			row.querySelector(`td[data-testid="code"][data-side="${side}"]`);
		const { refind } = setup({ find: findAt({ old: true, line: 8 }) });
		// A context line shows on both sides.
		await screen.findAllByText("line 12");
		const pair = document.querySelector('tr[data-old-no="8"]') as HTMLElement;
		expect(pair).toHaveAttribute("data-new-no", "8");
		expect(code(pair, "LEFT")).toHaveAttribute("data-find-current");
		expect(code(pair, "LEFT")).toHaveClass("mark-tint-cell");
		expect(code(pair, "RIGHT")).not.toHaveAttribute("data-find-current");
		expect(code(pair, "RIGHT")).not.toHaveClass("mark-tint-cell");
		expect(document.querySelectorAll("td[data-find-current]")).toHaveLength(1);
		refind(findAt({ old: false, line: 5 }));
		const row5 = document.querySelector('tr[data-new-no="5"]') as HTMLElement;
		expect(row5.dataset.kind).toBe("context");
		expect(code(row5, "LEFT")).toHaveAttribute("data-find-current");
		expect(code(row5, "RIGHT")).toHaveAttribute("data-find-current");
		expect(code(row5, "LEFT")).toHaveClass("mark-tint-cell");
		expect(code(row5, "RIGHT")).toHaveClass("mark-tint-cell");
		expect(code(pair, "LEFT")).not.toHaveAttribute("data-find-current");
	});

	it("a step scrolls the current hit's row under the sticky stack once the hunks are in", async () => {
		const held = heldJson();
		const current = { old: false, line: 8 };
		const { root, refind } = setup({
			find: findAt(current, 1),
			hunksResponse: held.response,
		});
		// The sticky stack: the app header and the files bar.
		root.style.setProperty("--app-header", "48px");
		root.style.setProperty("--files-bar", "40px");
		vi.spyOn(
			HTMLTableRowElement.prototype,
			"getBoundingClientRect",
		).mockImplementation(function (this: HTMLTableRowElement) {
			return {
				top: this.dataset.newNo === "8" && !this.dataset.oldNo ? 500 : 0,
			} as DOMRect;
		});
		await waitFor(() =>
			expect(screen.queryByText("line 12")).not.toBeInTheDocument(),
		);
		expect(window.scrollTo).not.toHaveBeenCalled();
		await act(async () => held.release(hunks));
		await screen.findByText("line 12");
		await waitFor(() => expect(window.scrollTo).toHaveBeenCalledTimes(1));
		// A few lines of context above it stay in view (useLanding's 60).
		expect(window.scrollTo).toHaveBeenCalledWith({ top: 500 - 48 - 40 - 60 });
		// The same step again (any re-render) doesn't scroll.
		refind(findAt({ ...current }, 1));
		expect(window.scrollTo).toHaveBeenCalledTimes(1);
		// The next step does.
		refind(findAt(current, 2));
		expect(window.scrollTo).toHaveBeenCalledTimes(2);
	});

	it("a step lands the row below the floating find bar when it reaches lower than the sticky stack", async () => {
		const { root } = setup({ find: findAt({ old: false, line: 8 }, 1) });
		root.style.setProperty("--app-header", "48px");
		root.style.setProperty("--files-bar", "40px");
		const bar = document.createElement("div");
		bar.dataset.testid = "find-bar";
		bar.getBoundingClientRect = () => ({ bottom: 130 }) as DOMRect;
		document.body.append(bar);
		vi.spyOn(
			HTMLTableRowElement.prototype,
			"getBoundingClientRect",
		).mockImplementation(function (this: HTMLTableRowElement) {
			return {
				top: this.dataset.newNo === "8" && !this.dataset.oldNo ? 500 : 0,
			} as DOMRect;
		});
		try {
			await screen.findByText("line 12");
			await waitFor(() => expect(window.scrollTo).toHaveBeenCalledTimes(1));
			// The bar's bottom (130) is below the stack (48 + 40).
			expect(window.scrollTo).toHaveBeenCalledWith({ top: 500 - 130 - 60 });
		} finally {
			bar.remove();
		}
	});

	it("a step it couldn't take never scrolls later, when the current hit moves without a step", async () => {
		const { refind } = setup({ find: findAt(null, 1) });
		await screen.findByText("line 12");
		expect(window.scrollTo).not.toHaveBeenCalled();
		// Typing moves the current hit; the step count stays.
		refind(findAt({ old: false, line: 8 }, 1));
		refind(findAt({ old: false, line: 5 }, 1));
		expect(window.scrollTo).not.toHaveBeenCalled();
		// A line with no row takes its step too.
		refind(findAt({ old: false, line: 99 }, 2));
		refind(findAt({ old: false, line: 8 }, 2));
		expect(window.scrollTo).not.toHaveBeenCalled();
	});

	it("paints a hit on a context line a gap's expansion shows", async () => {
		// Lines 13–20 are a gap after the hunk; 13–14 shown.
		contextRanges.add("r1", 0, 13, 14);
		setup({
			hunks: { ...hunks, newLineCount: 20 },
			find: findAt(null, 0, (side, line) =>
				side === "RIGHT" && line === 13
					? [{ from: 0, to: 4, current: false }]
					: [],
			),
		});
		// Line 13's text is split by its mark.
		await screen.findByText("line 14");
		const row = document.querySelector('tr[data-new-no="13"]') as HTMLElement;
		expect(row.querySelector("[data-find-mark]")?.textContent).toBe("line");
		expect(
			document.querySelector('tr[data-new-no="14"] [data-find-mark]'),
		).toBeNull();
	});

	it("typing never opens a collapsed whitespace-only cluster: only a step onto its hit does", async () => {
		ignoreWhitespace.set(true);
		const { collapsed, refind } = setup({
			find: findAt({ old: false, line: 3 }, 0, () => [], false),
		});
		await screen.findByText("Whitespace only · 6 lines");
		expect(collapsed()[0]).not.toHaveAttribute("data-expanded");
		refind(findAt({ old: false, line: 3 }, 1, () => [], true));
		await waitFor(() =>
			expect(collapsed()[0]).toHaveAttribute("data-expanded"),
		);
	});

	it("a cluster a step opened stays open when typing makes the caret unshown or moves it", async () => {
		ignoreWhitespace.set(true);
		const { collapsed, refind } = setup({
			find: findAt({ old: false, line: 3 }, 1),
		});
		await screen.findByText("Whitespace only · 6 lines");
		expect(collapsed()[0]).toHaveAttribute("data-expanded");
		// Typing another character: the caret starts over, unshown, elsewhere or nowhere.
		refind(findAt({ old: false, line: 3 }, 1, () => [], false));
		refind(findAt({ old: false, line: 99 }, 1, () => [], false));
		refind(findAt(null, 1, () => [], false));
		// Give a collapse that shouldn't come every chance to.
		await act(() => quietFor(20, "a collapse when the caret moves"));
		expect(collapsed()[0]).toHaveAttribute("data-expanded");
	});

	it("a collapsed whitespace-only cluster holding the current hit opens", async () => {
		ignoreWhitespace.set(true);
		const { collapsed } = setup({ find: findAt({ old: false, line: 3 }) });
		await screen.findByText("Whitespace only · 6 lines");
		expect(collapsed()[0]).toHaveAttribute("data-expanded");
		const row = document.querySelector('tr[data-new-no="3"]') as HTMLElement;
		expect(row).not.toBeNull();
		expect(row).toHaveAttribute("data-find-current");
	});
});

describe("DiffBody word marks", () => {
	beforeEach(() => {
		// The describe above leaves its last table mounted.
		cleanup();
		showInvisibles.set(false);
		window.scrollTo = vi.fn();
	});
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
		localStorage.clear();
		showInvisibles.reset();
		ignoreWhitespace.reset();
		sideBySide.reset();
		resetWordWork();
	});

	/** One hunk: context, then `dels` removed and `adds` added lines, then context. */
	const block = (
		dels: string[],
		adds: string[],
		keys: [string, string] = ["c", "c"],
	): FileHunks => ({
		newLineCount: 12,
		hunks: [
			{
				oldStart: 1,
				oldCount: dels.length + 2,
				newStart: 1,
				newCount: adds.length + 2,
				lines: [
					ctx(1, 1),
					...dels.map((t, i) => del(2 + i, t, keys[0])),
					...adds.map((t, i) => add(2 + i, t, keys[1])),
					ctx(2 + dels.length, 2 + adds.length),
				],
			},
		],
	});
	const words = (root: ParentNode = document) =>
		Array.from(root.querySelectorAll<HTMLElement>("[data-word]"));
	const marked = (root: ParentNode = document) =>
		words(root).map((w) => [w.textContent, w.className]);
	const cellOf = (side: "LEFT" | "RIGHT") =>
		document.querySelector<HTMLElement>(
			`[data-kind="pair"] td[data-testid="code"][data-side="${side}"]`,
		) as HTMLElement;
	/** Waits for a line's text in the diff (marks split it into elements). */
	const shown = (text: string) =>
		waitFor(() =>
			expect(
				Array.from(
					document.querySelectorAll('td[data-testid="code"]'),
					(td) => td.textContent ?? "",
				).some((t) => t.includes(text)),
			).toBe(true),
		);
	const rowOf = (kind: string) =>
		document.querySelector<HTMLElement>(
			`[data-testid="diff-line"][data-kind="${kind}"]`,
		) as HTMLElement;
	const RENAME = block(["const userCount = 1;"], ["const memberCount = 1;"]);

	it("marks a renamed word on both lines of a pair, unified", async () => {
		sideBySide.set(false);
		setup({ hunks: RENAME, clusters: [cluster("c")] });
		await shown("memberCount");
		expect(marked(rowOf("del"))).toEqual([["userCount", "bg-del-word"]]);
		expect(marked(rowOf("add"))).toEqual([["memberCount", "bg-add-word"]]);
	});

	it("marks each half of a side-by-side pair row with its own line's marks", async () => {
		sideBySide.set(true);
		setup({ hunks: RENAME, clusters: [cluster("c")] });
		await shown("memberCount");
		expect(marked(cellOf("LEFT"))).toEqual([["userCount", "bg-del-word"]]);
		expect(marked(cellOf("RIGHT"))).toEqual([["memberCount", "bg-add-word"]]);
	});

	/** A word-marks runner whose jobs wait for `release` (or `fail`), keeping what it was sent. */
	const heldMarks = () => {
		const sent: MarkJob[][] = [];
		let open: () => void = () => {};
		let refuse: (error: unknown) => void = () => {};
		const gate = new Promise<void>((resolve, reject) => {
			open = resolve;
			refuse = reject;
		});
		const runner: Runner = async (pairs) => {
			sent.push([...pairs]);
			await gate;
			return markJobs(pairs);
		};
		return {
			runner,
			sent,
			release: () => open(),
			fail: () => refuse(new Error("no")),
		};
	};
	const pendingSigns = () =>
		screen.queryAllByRole("img", { name: "Marking changed words" });
	const failedSigns = () =>
		screen.queryAllByRole("img", { name: "Couldn't mark changed words" });
	const code = (kind: string) =>
		rowOf(kind).querySelector('td[data-testid="code"]') as HTMLElement;

	// CAR-135: a pair too costly to mark in render is marked later.
	it("shows a pair's lines with a spinner in the sign's place while its marks are on their way; a toggle keeps them", async () => {
		const { runner, sent, release } = heldMarks();
		// Nothing marked in render: every pair is later.
		configureWordWork({ budgetMs: 0, runner });
		sideBySide.set(false);
		setup({ hunks: RENAME, clusters: [cluster("c")] });
		await shown("memberCount");
		await waitFor(() => expect(sent).toHaveLength(1));
		expect(words()).toEqual([]);
		expect(pendingSigns()).toHaveLength(2);
		// No live region per line: the cell is busy.
		expect(screen.queryAllByRole("status")).toEqual([]);
		expect(code("del")).toHaveAttribute("aria-busy", "true");
		expect(code("add")).toHaveAttribute("aria-busy", "true");
		release();
		await waitFor(() =>
			expect(marked(rowOf("add"))).toEqual([["memberCount", "bg-add-word"]]),
		);
		expect(marked(rowOf("del"))).toEqual([["userCount", "bg-del-word"]]);
		expect(pendingSigns()).toEqual([]);
		expect(code("add")).not.toHaveAttribute("aria-busy");
		// Side by side, then Ignore whitespace: marked at once, not sent again.
		act(() => sideBySide.set(true));
		expect(marked(cellOf("LEFT"))).toEqual([["userCount", "bg-del-word"]]);
		expect(marked(cellOf("RIGHT"))).toEqual([["memberCount", "bg-add-word"]]);
		expect(pendingSigns()).toEqual([]);
		act(() => ignoreWhitespace.set(true));
		expect(marked(cellOf("RIGHT"))).toEqual([["memberCount", "bg-add-word"]]);
		expect(pendingSigns()).toEqual([]);
		expect(sent).toHaveLength(1);
	});

	it("warns on a pair whose marks failed: no spinner left, no marks", async () => {
		const { runner, sent, fail } = heldMarks();
		configureWordWork({ budgetMs: 0, runner });
		sideBySide.set(false);
		setup({ hunks: RENAME, clusters: [cluster("c")] });
		await shown("memberCount");
		await waitFor(() => expect(sent).toHaveLength(1));
		expect(pendingSigns()).toHaveLength(2);
		fail();
		await waitFor(() => expect(failedSigns()).toHaveLength(2));
		expect(pendingSigns()).toEqual([]);
		expect(words()).toEqual([]);
		expect(code("add")).not.toHaveAttribute("aria-busy");
		// Its line's own: in the sign's place.
		expect(
			within(code("add")).getByRole("img", { name: /^Couldn't/ }),
		).toBeVisible();
		// Side by side too.
		act(() => sideBySide.set(true));
		expect(
			within(cellOf("RIGHT")).getAllByRole("img", { name: /^Couldn't/ }),
		).toHaveLength(1);
		expect(sent).toHaveLength(1);
	});

	it("stops asking once the diff is gone: a queued chunk is never sent", async () => {
		const { runner, sent, release } = heldMarks();
		configureWordWork({ budgetMs: 0, runner });
		sideBySide.set(false);
		// One more pair than a chunk holds: two chunks, the second queued.
		const n = CHUNK + 1;
		setup({
			hunks: block(
				Array.from({ length: n }, (_, i) => `const a${i} = 1;`),
				Array.from({ length: n }, (_, i) => `const a${i} = 2;`),
			),
			clusters: [cluster("c")],
		});
		await shown(`const a${CHUNK} = 2;`);
		await waitFor(() => expect(sent).toHaveLength(1));
		expect(sent[0]).toHaveLength(CHUNK);
		cleanup();
		release();
		await new Promise((resolve) => setTimeout(resolve, 0));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(sent).toHaveLength(1);
	});

	it("marks a cheap pair in render, by the budget's clock: no spinner, nothing sent", async () => {
		const { runner, sent } = heldMarks();
		// The real budget, on a clock where a pair takes 0.05 ms.
		let t = 0;
		let reads = 0;
		const now = () => {
			reads++;
			if (reads % 2 === 0) t += 0.05;
			return t;
		};
		configureWordWork({ budgetMs: SYNC_BUDGET_MS, now, runner });
		sideBySide.set(false);
		setup({ hunks: RENAME, clusters: [cluster("c")] });
		await shown("memberCount");
		expect(marked(rowOf("add"))).toEqual([["memberCount", "bg-add-word"]]);
		expect(pendingSigns()).toEqual([]);
		expect(sent).toEqual([]);
	});

	it("pairs a block whose removed and added lines are in two clusters", async () => {
		sideBySide.set(false);
		setup({
			hunks: block(["a = 1"], ["a = 2"], ["x", "y"]),
			clusters: [cluster("x"), cluster("y")],
		});
		await shown("a = 2");
		expect(marked()).toEqual([
			["1", "bg-del-word"],
			["2", "bg-add-word"],
		]);
	});

	for (const view of ["unified", "side-by-side"] as const) {
		it(`leaves an unequal block of unrelated lines plain (${view})`, async () => {
			sideBySide.set(view === "side-by-side");
			setup({
				hunks: block(
					["sendEmail(user);"],
					["queue.push(job);", "metrics.inc('jobs');"],
				),
				clusters: [cluster("c")],
			});
			await shown("metrics");
			expect(words()).toEqual([]);
		});

		it(`marks the lines of an unequal block that pair by similarity (${view})`, async () => {
			sideBySide.set(view === "side-by-side");
			setup({
				hunks: block(
					["const timeout = 30;"],
					["// seconds", "const timeout = 60;"],
				),
				clusters: [cluster("c")],
			});
			await shown("seconds");
			await waitFor(() => expect(words()).toHaveLength(2));
			expect(marked()).toEqual([
				["30", "bg-del-word"],
				["60", "bg-add-word"],
			]);
		});

		it(`uses the reviewed tints on a reviewed pair, following its state in place (${view})`, async () => {
			sideBySide.set(view === "side-by-side");
			const { restate } = setup({
				hunks: RENAME,
				clusters: [cluster("c", { state: "reviewed" })],
			});
			await shown("memberCount");
			expect(marked()).toEqual([
				["userCount", "bg-del-word-done"],
				["memberCount", "bg-add-word-done"],
			]);
			const before = words();
			restate([cluster("c")]);
			expect(marked()).toEqual([
				["userCount", "bg-del-word"],
				["memberCount", "bg-add-word"],
			]);
			// The same elements: no remount.
			const same = () => {
				const now = words();
				expect(now).toHaveLength(before.length);
				for (const [i, w] of now.entries()) expect(w).toBe(before[i]);
			};
			same();
			restate([cluster("c", { state: "reviewed" })]);
			same();
			expect(marked().map(([, c]) => c)).toEqual([
				"bg-del-word-done",
				"bg-add-word-done",
			]);
		});

		it(`warns on a line whose change doesn't show with hidden characters off; activating it turns them on (${view})`, async () => {
			sideBySide.set(view === "side-by-side");
			setup({
				hunks: block(["let s = 1;"], ["let s = 1;   "]),
				clusters: [cluster("c")],
			});
			await shown("let s = 1;");
			const cell =
				view === "unified"
					? (rowOf("add").querySelector(
							'td[data-testid="code"]',
						) as HTMLElement)
					: cellOf("RIGHT");
			const warning = within(cell).getByRole("button", {
				name: "Hidden characters changed. Turn on Show hidden characters (h)",
			});
			expect(
				screen.getAllByRole("button", { name: /Hidden characters/ }),
			).toHaveLength(1);
			// In the sign's place: before the code, kept out of a copy.
			expect(warning.nextElementSibling).toHaveAttribute("data-code");
			expect(warning).toHaveClass("select-none");
			// Not a tab stop: the keyboard has h.
			expect(warning).toHaveAttribute("tabindex", "-1");
			expect(cell.querySelector("[data-code]")?.textContent).toBe(
				"let s = 1;   ",
			);
			warning.focus();
			fireEvent.click(warning);
			expect(showInvisibles.read()).toBe(true);
			// Focus stays on the line, not lost to the page.
			expect(document.activeElement).not.toBe(document.body);
			expect(cell.closest("tr")?.contains(document.activeElement)).toBe(true);
			expect(
				screen.queryByRole("button", { name: /Hidden characters/ }),
			).toBeNull();
			// The trailing spaces show now, tinted as the change.
			expect(
				words(cell)[0]?.querySelector('[data-inv="space"]'),
			).toHaveAttribute("data-glyph", "···");
		});

		it(`warns on a similarity pair's line whose change doesn't show, on its moved row (${view})`, async () => {
			sideBySide.set(view === "side-by-side");
			setup({
				hunks: block(["let s = 1;"], ["// note", "let s = 1;   "]),
				clusters: [cluster("c")],
			});
			await shown("// note");
			const row = document.querySelector<HTMLElement>(
				`[data-testid="diff-line"][data-new-no="3"]`,
			) as HTMLElement;
			if (view === "unified") {
				// The removed line sits right above its partner.
				expect(
					Array.from(
						document.querySelectorAll<HTMLElement>(
							'[data-testid="diff-line"]:not([data-kind="context"])',
						),
						(r) => r.querySelector("[data-code]")?.textContent,
					),
				).toEqual(["// note", "let s = 1;", "let s = 1;   "]);
			} else {
				// The pair shares a row; the comment has a blank cell opposite.
				const sideText = (r: Element | null, side: string) =>
					r?.querySelector(`td[data-side="${side}"] [data-code]`)?.textContent;
				expect(sideText(row, "LEFT")).toBe("let s = 1;");
				const note = document.querySelector(
					`[data-testid="diff-line"][data-new-no="2"]`,
				);
				expect(sideText(note, "RIGHT")).toBe("// note");
				expect(sideText(note, "LEFT")).toBeUndefined();
			}
			const warnings = screen.getAllByRole("button", {
				name: "Hidden characters changed. Turn on Show hidden characters (h)",
			});
			expect(warnings).toHaveLength(1);
			expect(row.contains(warnings[0] as HTMLElement)).toBe(true);
			const cell = (warnings[0] as HTMLElement).closest("td") as HTMLElement;
			if (view === "side-by-side")
				expect(cell).toHaveAttribute("data-side", "RIGHT");
			expect(cell.querySelector("[data-code]")?.textContent).toBe(
				"let s = 1;   ",
			);
		});

		it(`a touch or pen tap on the warning only explains where the switch is; a mouse click turns it on (${view})`, async () => {
			sideBySide.set(view === "side-by-side");
			setup({
				hunks: block(["let s = 1;"], ["let s = 1;   "]),
				clusters: [cluster("c")],
			});
			await shown("let s = 1;");
			const warning = () =>
				screen.getByRole("button", { name: /^Hidden characters changed/ });
			for (const pointerType of ["touch", "pen"]) {
				fireEvent.pointerDown(warning(), { pointerType });
				fireEvent.click(warning());
				expect(showInvisibles.read()).toBe(false);
				expect(document.activeElement).toBe(warning());
				const tip = () =>
					screen
						.queryAllByRole("tooltip", { hidden: true })
						.filter((t) => t.textContent?.startsWith("Hidden") && !t.hidden);
				expect(tip().map((t) => t.textContent)).toEqual([
					"Hidden characters changed. Turn on Show hidden characters in Settings",
				]);
				act(() => warning().blur());
				expect(tip()).toEqual([]);
			}
			fireEvent.pointerDown(warning(), { pointerType: "mouse" });
			fireEvent.click(warning());
			expect(showInvisibles.read()).toBe(true);
		});

		it(`decides by the click's own input: a touch that went down elsewhere still only explains (${view})`, async () => {
			sideBySide.set(view === "side-by-side");
			setup({
				hunks: block(["\tx = 1;"], ["    x = 1;"]),
				clusters: [cluster("c")],
			});
			await shown("x = 1;");
			const both = () =>
				screen.getAllByRole("button", { name: /^Hidden characters changed/ });
			expect(both()).toHaveLength(2);
			const [a, b] = both() as [HTMLElement, HTMLElement];
			// Down on the line's code (touch adjustment moves the click onto the ⚠).
			const code = a.closest("td") as HTMLElement;
			fireEvent.pointerDown(code, { pointerType: "touch" });
			fireEvent.click(a);
			expect(showInvisibles.read()).toBe(false);
			// Down on one ⚠, the click on its neighbour.
			fireEvent.pointerDown(a, { pointerType: "touch" });
			fireEvent.click(b);
			expect(showInvisibles.read()).toBe(false);
			expect(document.activeElement).toBe(b);
			// A key after the tap: Enter acts as itself (turns them on).
			fireEvent.keyDown(b, { key: "Enter" });
			fireEvent.click(b);
			expect(showInvisibles.read()).toBe(true);
		});

		it(`after a tap, a mouse click turns them on (${view})`, async () => {
			sideBySide.set(view === "side-by-side");
			setup({
				hunks: block(["let s = 1;"], ["let s = 1;   "]),
				clusters: [cluster("c")],
			});
			await shown("let s = 1;");
			const warning = () =>
				screen.getByRole("button", { name: /^Hidden characters changed/ });
			fireEvent.pointerDown(warning(), { pointerType: "touch" });
			fireEvent.click(warning());
			expect(showInvisibles.read()).toBe(false);
			fireEvent.pointerDown(warning(), { pointerType: "mouse" });
			fireEvent.click(warning());
			expect(showInvisibles.read()).toBe(true);
		});

		it(`on a screen without hover its name says where the switch is (${view})`, async () => {
			vi.stubGlobal(
				"matchMedia",
				(query: string) =>
					({
						matches: false,
						media: query,
						addEventListener: () => {},
						removeEventListener: () => {},
					}) as unknown as MediaQueryList,
			);
			sideBySide.set(view === "side-by-side");
			setup({
				hunks: block(["let s = 1;"], ["let s = 1;   "]),
				clusters: [cluster("c")],
			});
			await shown("let s = 1;");
			expect(
				screen.getByRole("button", { name: /^Hidden characters changed/ }),
			).toHaveAccessibleName(
				"Hidden characters changed. Turn on Show hidden characters in Settings",
			);
		});

		it(`doesn't look for hidden changes while hidden characters show (${view})`, async () => {
			sideBySide.set(view === "side-by-side");
			showInvisibles.set(true);
			const spy = vi.mocked(hiddenLines);
			spy.mockClear();
			setup({
				hunks: block(["let s = 1;"], ["let s = 1;   "]),
				clusters: [cluster("c")],
			});
			await shown("let s = 1;");
			expect(spy).not.toHaveBeenCalled();
			act(() => showInvisibles.set(false));
			expect(spy).toHaveBeenCalled();
			expect(
				screen.getAllByRole("button", { name: /Hidden characters/ }),
			).toHaveLength(1);
		});

		it(`warns on both lines of a tab swapped for spaces of the same width, not on a visible change (${view})`, async () => {
			sideBySide.set(view === "side-by-side");
			setup({
				hunks: block(
					["\tx = 1;", "const userCount = 1;"],
					["    x = 1;", "const memberCount = 1;"],
				),
				clusters: [cluster("c")],
			});
			await shown("memberCount");
			const warnings = screen.getAllByRole("button", {
				name: /Hidden characters changed/,
			});
			expect(warnings.map((w) => w.closest("td")?.textContent)).toEqual(
				view === "unified"
					? [
							expect.stringContaining("\tx = 1;"),
							expect.stringContaining("    x = 1;"),
						]
					: [
							expect.stringContaining("\tx = 1;"),
							expect.stringContaining("    x = 1;"),
						],
			);
			// Hidden characters on: no warnings.
			act(() => showInvisibles.set(true));
			expect(
				screen.queryByRole("button", { name: /Hidden characters/ }),
			).toBeNull();
		});

		it(`gives a whitespace-only row no marks with Ignore whitespace on, other pairs keep theirs (${view})`, async () => {
			sideBySide.set(view === "side-by-side");
			ignoreWhitespace.set(true);
			setup();
			await shown("const x = 2;");
			// "mixed": x = 1 → 2 stays a pair; the re-indented y is a ~ row.
			expect(marked()).toEqual([
				["1", "bg-del-word"],
				["2", "bg-add-word"],
			]);
			for (const row of document.querySelectorAll(
				'[data-testid="diff-line"][data-kind="ws"], td[data-kind="ws"]',
			)) {
				expect(words(row)).toEqual([]);
			}
			act(() => ignoreWhitespace.set(false));
			// Off: the re-indented pairs are marked too (tabs vs spaces): the
			// "ws" cluster's three and y, plus line 3's lone trailing \r.
			await waitFor(() => expect(words()).toHaveLength(11));
		});
	}
});

describe("DiffBody: hunk headings and the clickable gap row", () => {
	beforeEach(() => {
		window.scrollTo = vi.fn();
	});
	afterEach(() => {
		cleanup();
		// Expanded context is kept for the page (contextRanges): each test starts with none.
		contextRanges.reset();
		vi.unstubAllGlobals();
		localStorage.clear();
	});

	/** Lines 1–70: a change on line 8 and on line 63, 48 unchanged lines between. */
	const hunkAround = (n: number, key: string, heading?: string) => ({
		oldStart: n - 3,
		oldCount: 7,
		newStart: n - 3,
		newCount: 7,
		...(heading === undefined ? {} : { heading }),
		lines: [
			ctx(n - 3, n - 3),
			ctx(n - 2, n - 2),
			ctx(n - 1, n - 1),
			del(n, `old ${n}`, key),
			add(n, `new ${n}`, key),
			ctx(n + 1, n + 1),
			ctx(n + 2, n + 2),
			ctx(n + 3, n + 3),
		],
	});
	const twoHunks = (heading = "def second(self):"): FileHunks => ({
		newLineCount: 70,
		hunks: [hunkAround(8, "a", "class First:"), hunkAround(63, "b", heading)],
	});
	const twoClusters = [
		cluster("a", { oldStart: 8, newStart: 8 }),
		cluster("b", { oldStart: 63, newStart: 63 }),
	];
	const gapRows = () => screen.getAllByTestId("gap-row");
	const contextCalls = (calls: () => string[]) =>
		calls().filter((c) => c.includes("/context"));

	/** Where each heading shows: the row's test id and the text, in page order. */
	const headingRows = () =>
		screen
			.getAllByTestId("hunk-heading")
			.map((h) => [h.closest("tr")?.dataset.testid, h.textContent]);

	it("shows each hunk's heading once: on the hidden-lines row right above it", async () => {
		setup({ hunks: twoHunks(), clusters: twoClusters });
		await screen.findAllByTestId("hunk-header");
		// Gap 0 (lines 1–4) sits above the first hunk; gap 1 between them;
		// the file's tail has no hunk below it.
		expect(headingRows()).toEqual([
			["gap-row", "class First:"],
			["gap-row", "def second(self):"],
		]);
		const headers = screen.getAllByTestId("hunk-header");
		expect(headers[0]).toHaveTextContent(/^@@ -5,7 \+5,7 @@$/);
		expect(headers[1]).toHaveTextContent(/^@@ -60,7 \+60,7 @@$/);
		expect(
			within(gapRows()[2] as HTMLElement).queryByTestId("hunk-heading"),
		).toBeNull();
		expect(screen.getAllByTestId("hunk-heading")[0]).toHaveClass(
			"truncate",
			"font-mono",
			"text-muted",
		);
	});

	it("the heading moves to the @@ row when the hidden lines right above the hunk are shown", async () => {
		setup({ hunks: twoHunks(), clusters: twoClusters });
		await screen.findAllByTestId("hunk-header");
		// The whole of gap 0: its row goes, the first hunk's @@ has it.
		fireEvent.click(screen.getByRole("button", { name: "Load 4 lines above" }));
		await screen.findAllByText("line 1");
		expect(headingRows()).toEqual([
			["hunk-header", "class First:"],
			["gap-row", "def second(self):"],
		]);
		// ↓ under the first hunk: the rest still ends right above the second.
		fireEvent.click(
			screen.getByRole("button", { name: "Load 20 lines below" }),
		);
		await screen.findByText("line 31");
		expect(headingRows()).toEqual([
			["hunk-header", "class First:"],
			["gap-row", "def second(self):"],
		]);
		// ↑ over the second: loaded lines come between, so its @@ has it.
		fireEvent.click(
			screen.getByRole("button", { name: "Load 20 lines above" }),
		);
		await screen.findByText("line 40");
		expect(headingRows()).toEqual([
			["hunk-header", "class First:"],
			["hunk-header", "def second(self):"],
		]);
		// The rest: no gap row left, still once each.
		fireEvent.click(screen.getByRole("button", { name: "Load all 8 lines" }));
		await screen.findByText("line 35");
		expect(screen.queryAllByTestId("gap-row")).toHaveLength(1);
		expect(headingRows()).toEqual([
			["hunk-header", "class First:"],
			["hunk-header", "def second(self):"],
		]);
	});

	it("keeps the heading on its row while that row's lines load", async () => {
		setup({ hunks: twoHunks(), clusters: twoClusters });
		await screen.findAllByTestId("hunk-header");
		vi.stubGlobal(
			"fetch",
			vi.fn(() => new Promise<Response>(() => {})),
		);
		fireEvent.click(screen.getByRole("button", { name: "Load 4 lines above" }));
		const row = gapRows()[0] as HTMLElement;
		await within(row).findByRole("status");
		expect(headingRows()).toEqual([
			["gap-row", "class First:"],
			["gap-row", "def second(self):"],
		]);
	});

	it("a hunk at the top of the file has its heading on its @@ row", async () => {
		const top = hunkAround(4, "a", "class First:");
		setup({
			hunks: {
				newLineCount: 70,
				hunks: [top, hunkAround(63, "b", "def b():")],
			},
			clusters: [
				cluster("a", { oldStart: 4, newStart: 4 }),
				cluster("b", { oldStart: 63, newStart: 63 }),
			],
		});
		await screen.findAllByTestId("hunk-header");
		expect(headingRows()).toEqual([
			["hunk-header", "class First:"],
			["gap-row", "def b():"],
		]);
	});

	it("a hunk without a heading shows its @@ alone", async () => {
		setup();
		await screen.findAllByText(/^line 1$/);
		expect(screen.getByTestId("hunk-header")).toHaveTextContent(
			/^@@ -1,12 \+1,12 @@$/,
		);
		expect(screen.queryByTestId("hunk-heading")).toBeNull();
	});

	it("shows a heading as text, never markup", async () => {
		const evil = '<img src=x onerror="window.pwned=1"><b>bold</b>';
		setup({ hunks: twoHunks(evil), clusters: twoClusters });
		await screen.findAllByTestId("hunk-header");
		expect(screen.getAllByTestId("hunk-heading")[1]?.textContent).toBe(evil);
		expect(document.querySelector("img")).toBeNull();
		expect(document.querySelector("b")).toBeNull();
	});

	it("a click on the row's blank area presses its one arrow", async () => {
		const { calls, user } = setup({ hunks: twoHunks(), clusters: twoClusters });
		await screen.findAllByTestId("hunk-header");
		const tail = gapRows()[2] as HTMLElement;
		expect(tail).toHaveClass("cursor-pointer");
		await user.click(within(tail).getByText("4 hidden lines"));
		await screen.findByText("line 67");
		expect(contextCalls(calls)).toEqual([
			expect.stringContaining("newFrom=67&newTo=70"),
		]);
	});

	it("with two arrows stacked, the top half presses ↓ and the bottom half ↑", async () => {
		const { calls } = setup({ hunks: twoHunks(), clusters: twoClusters });
		await screen.findAllByTestId("hunk-header");
		const between = gapRows()[1] as HTMLElement;
		const [down, up] = within(between).getAllByRole("button");
		expect(down).toHaveAccessibleName("Load 20 lines below");
		expect(up).toHaveAccessibleName("Load 20 lines above");
		expect(down?.parentElement).toHaveClass("flex-col");
		between.getBoundingClientRect = () =>
			({
				top: 100,
				height: 40,
				bottom: 140,
				left: 0,
				right: 300,
				width: 300,
			}) as DOMRect;
		const cell = between.lastElementChild as HTMLElement;
		// Hovering a half lights its arrow.
		fireEvent.pointerMove(cell, { clientY: 110 });
		expect(between.dataset.hot).toBe("down");
		expect(down).toHaveClass("group-data-[hot=down]/gap:bg-pressed");
		fireEvent.pointerMove(cell, { clientY: 130 });
		expect(between.dataset.hot).toBe("up");
		fireEvent.pointerLeave(between);
		expect(between.dataset.hot).toBeUndefined();

		fireEvent.click(cell, { clientY: 110 });
		await screen.findByText("line 31");
		expect(contextCalls(calls)).toEqual([
			expect.stringContaining("newFrom=12&newTo=31"),
		]);
		const rest = gapRows()[1] as HTMLElement;
		rest.getBoundingClientRect = between.getBoundingClientRect;
		fireEvent.click(rest.lastElementChild as HTMLElement, { clientY: 130 });
		await screen.findByText("line 40");
		expect(contextCalls(calls)).toEqual([
			expect.stringContaining("newFrom=12&newTo=31"),
			expect.stringContaining("newFrom=40&newTo=59"),
		]);
	});

	it("when a click turns ↓ ↑ into ↕, the light follows without a pointer move", async () => {
		// Hunks around 8 and 45: lines 12–41 hidden (30: ↓ and ↑).
		setup({
			hunks: {
				newLineCount: 60,
				hunks: [hunkAround(8, "a"), hunkAround(45, "b")],
			},
			clusters: [
				cluster("a", { oldStart: 8, newStart: 8 }),
				cluster("b", { oldStart: 45, newStart: 45 }),
			],
		});
		await screen.findAllByTestId("hunk-header");
		const between = gapRows()[1] as HTMLElement;
		between.getBoundingClientRect = () =>
			({
				top: 100,
				height: 40,
				bottom: 140,
				left: 0,
				right: 300,
				width: 300,
			}) as DOMRect;
		const cell = between.lastElementChild as HTMLElement;
		fireEvent.pointerMove(cell, { clientY: 130 });
		expect(between.dataset.hot).toBe("up");
		// ↑ loads 22–41: 10 left, one ↕, the pointer still on the row.
		fireEvent.click(cell, { clientY: 130 });
		await screen.findByText("line 22");
		const row = gapRows()[1] as HTMLElement;
		expect(row).toBe(between);
		expect(within(row).getAllByRole("button")).toHaveLength(1);
		expect(row.dataset.hot).toBe("all");
		fireEvent.pointerLeave(row);
		expect(row.dataset.hot).toBeUndefined();
	});

	it("an arrow's own click loads once, and the keyboard keeps one stop per arrow", async () => {
		const { calls, user } = setup({ hunks: twoHunks(), clusters: twoClusters });
		await screen.findAllByTestId("hunk-header");
		const between = gapRows()[1] as HTMLElement;
		const buttons = within(between).getAllByRole("button");
		expect(between).not.toHaveAttribute("tabindex");
		expect(buttons).toHaveLength(2);
		await user.click(buttons[1] as HTMLElement);
		await screen.findByText("line 59");
		expect(contextCalls(calls)).toHaveLength(1);
	});

	it("a thread bubble on the row opens its thread under the row and loads nothing", async () => {
		const { calls, user } = setup({
			hunks: twoHunks(),
			clusters: twoClusters,
			threads: [thread("RIGHT", 35)],
		});
		await screen.findAllByTestId("hunk-header");
		const between = gapRows()[1] as HTMLElement;
		const bubble = within(between).getByRole("button", {
			name: /comment on hidden lines/,
		});
		fireEvent.pointerMove(bubble);
		expect(between.dataset.hot).toBe("");
		await user.click(bubble);
		const opened = await screen.findByTestId("thread-row");
		expect(bubble).toHaveAttribute("aria-expanded", "true");
		expect(bubble).toHaveAttribute("aria-controls", opened.id);
		// Right under the hidden row, which stays as it was: nothing loaded.
		expect(between.nextElementSibling).toBe(opened);
		expect(gapRows()[1]).toBe(between);
		expect(screen.queryByText("line 35")).toBeNull();
		expect(contextCalls(calls)).toHaveLength(0);
		// Closing leaves the row as it was.
		await user.click(bubble);
		expect(screen.queryByTestId("thread-row")).toBeNull();
		expect(bubble).toHaveAttribute("aria-expanded", "false");
		expect(contextCalls(calls)).toHaveLength(0);
	});

	it("an agent bubble on the row opens its threads under the row and loads nothing", async () => {
		const { calls, user } = setup({
			hunks: twoHunks(),
			clusters: twoClusters,
			threads: [],
			agentThreads: [agentThread(35)],
		});
		await screen.findAllByTestId("hunk-header");
		const between = gapRows()[1] as HTMLElement;
		const bubble = within(between).getByTestId("agent-bubble");
		await user.click(bubble);
		const opened = await screen.findByTestId("agent-thread-row");
		expect(bubble).toHaveAttribute("aria-expanded", "true");
		expect(between.nextElementSibling).toBe(opened);
		expect(screen.queryByText("line 35")).toBeNull();
		expect(contextCalls(calls)).toHaveLength(0);
		await user.click(bubble);
		expect(screen.queryByTestId("agent-thread-row")).toBeNull();
		expect(contextCalls(calls)).toHaveLength(0);
	});

	it("a row with no arrow (its lines loading) doesn't react", async () => {
		setup({ hunks: twoHunks(), clusters: twoClusters });
		await screen.findAllByTestId("hunk-header");
		// The lines' answer never comes: the row keeps its spinner, no arrow.
		const held = vi.fn(() => new Promise<Response>(() => {}));
		vi.stubGlobal("fetch", held);
		const above = gapRows()[0] as HTMLElement;
		fireEvent.click(
			within(above).getByRole("button", { name: "Load 4 lines above" }),
		);
		const row = gapRows()[0] as HTMLElement;
		await within(row).findByRole("status");
		expect(within(row).queryAllByRole("button")).toHaveLength(0);
		expect(held).toHaveBeenCalledTimes(1);
		expect(row).not.toHaveClass("cursor-pointer");
		fireEvent.pointerMove(row.lastElementChild as HTMLElement);
		expect(row.dataset.hot).toBeUndefined();
		fireEvent.click(row.lastElementChild as HTMLElement);
		expect(held).toHaveBeenCalledTimes(1);
	});
});

describe("the diff's scrollbar proxy (useScrollbarProxy)", () => {
	const proxy = () =>
		document.querySelector<HTMLElement>('[data-testid="diff-scrollbar"]');
	/** The bar's scroller: the table's box right before it. */
	const scrollerOf = (bar: HTMLElement) =>
		bar.previousElementSibling as HTMLElement;
	const scroller = () =>
		[...document.querySelectorAll<HTMLElement>("div.overflow-x-auto")].find(
			(el) => el.querySelector("table") !== null,
		) as HTMLElement;
	/** The scroller's table is `scroll` wide in a `client` box; everything else keeps jsdom's 0. */
	const widths = (scroll: number, client: number) => {
		const isScroller = (el: Element) =>
			el.classList.contains("overflow-x-auto") &&
			el.querySelector("table") !== null;
		vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(
			function (this: Element) {
				return isScroller(this) ? scroll : 0;
			},
		);
		vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(
			function (this: Element) {
				return isScroller(this) ? client : 0;
			},
		);
	};
	// An earlier describe's tree may still be in the document: only this one's.
	beforeEach(() => cleanup());
	afterEach(() => {
		cleanup();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("scrolls the table and follows it, writing nothing that is already there", async () => {
		widths(3000, 800);
		setup({ hunks: pairHunks(), clusters: [pairCluster()] });
		await screen.findByText("new seven");
		const bar = proxy();
		expect(bar).not.toBeNull();
		if (!bar) return;
		// Out of the Tab order, with a spacer as wide as the table.
		expect(bar.tabIndex).toBe(-1);
		expect((bar.firstElementChild as HTMLElement).style.width).toBe("3000px");
		const table = scrollerOf(bar);
		expect(table.querySelector("table")).not.toBeNull();
		const set = vi.spyOn(Element.prototype, "scrollLeft", "set");
		table.scrollLeft = 120;
		table.dispatchEvent(new Event("scroll"));
		expect(bar.scrollLeft).toBe(120);
		// The echo (the bar's own scroll event, nothing to change) writes
		// nothing: no loop.
		set.mockClear();
		bar.dispatchEvent(new Event("scroll"));
		expect(set).not.toHaveBeenCalled();
		expect(table.scrollLeft).toBe(120);
		// The other way round: the bar drives the table.
		bar.scrollLeft = 40;
		set.mockClear();
		bar.dispatchEvent(new Event("scroll"));
		expect(set).toHaveBeenCalledTimes(1);
		expect(table.scrollLeft).toBe(40);
		set.mockClear();
		table.dispatchEvent(new Event("scroll"));
		expect(set).not.toHaveBeenCalled();
	});

	it("leaves a smooth scroll to the box being scrolled: a write's late echo sets nothing back", async () => {
		widths(3000, 800);
		setup({ hunks: pairHunks(), clusters: [pairCluster()] });
		await screen.findByText("new seven");
		const bar = proxy();
		if (!bar) throw new Error("no bar");
		const table = scrollerOf(bar);
		// The table's first step: the bar follows.
		table.scrollLeft = 10;
		table.dispatchEvent(new Event("scroll"));
		expect(bar.scrollLeft).toBe(10);
		// The table's next step lands before the bar's echo of the first.
		table.scrollLeft = 20;
		bar.dispatchEvent(new Event("scroll"));
		expect(table.scrollLeft).toBe(20);
		table.dispatchEvent(new Event("scroll"));
		expect(bar.scrollLeft).toBe(20);
		// The same the other way: a click on the bar's track, animated.
		bar.dispatchEvent(new Event("scroll"));
		bar.scrollLeft = 300;
		bar.dispatchEvent(new Event("scroll"));
		expect(table.scrollLeft).toBe(300);
		bar.scrollLeft = 340;
		table.dispatchEvent(new Event("scroll"));
		expect(bar.scrollLeft).toBe(340);
		bar.dispatchEvent(new Event("scroll"));
		expect(table.scrollLeft).toBe(340);
	});

	it("isn't there while the table fits its box", async () => {
		widths(800, 800);
		setup({ hunks: pairHunks(), clusters: [pairCluster()] });
		await screen.findByText("new seven");
		expect(proxy()).toBeNull();
		expect(scroller().scrollLeft).toBe(0);
	});
});

describe("touch controls: a cluster's pair stacks only where its own rows have room (StackControls)", () => {
	beforeEach(() => {
		cleanup();
		showInvisibles.set(false);
		window.scrollTo = vi.fn();
	});
	afterEach(() => {
		cleanup();
		contextRanges.reset();
		resetComposers();
		resetAgentComposers();
		vi.unstubAllGlobals();
		localStorage.clear();
		showInvisibles.reset();
		ignoreWhitespace.reset();
		sideBySide.reset();
	});

	/** One cluster of `n` added lines (new lines 2…n+1) between two context lines. */
	const addedHunks = (
		n: number,
		over: Partial<DiffLine>[] = [],
	): FileHunks => ({
		newLineCount: n + 2,
		hunks: [
			{
				oldStart: 1,
				oldCount: 2,
				newStart: 1,
				newCount: n + 2,
				lines: [
					ctx(1, 1),
					...Array.from({ length: n }, (_, i) => ({
						...add(i + 2, `added ${i + 2}`, "c"),
						...over[i],
					})),
					ctx(2, n + 2),
				],
			},
		],
	});
	const addedCluster = (n: number) =>
		cluster("c", {
			oldStart: 2,
			oldCount: 0,
			newStart: 2,
			newCount: n,
			lines: n,
		});
	const open = (n: number, more: Parameters<typeof setup>[0] = {}) =>
		setup({
			hunks: addedHunks(n),
			clusters: [addedCluster(n)],
			threads: [],
			...more,
		});
	/** Whether the cluster's controls stack (on touch: its slot says so). */
	const stacked = () =>
		document
			.querySelector("[data-sticky-slot]")
			?.hasAttribute("data-stacked") ?? null;
	const lineSpan = (line: number): CodeSpan => ({
		path: PATH,
		commit: HEAD,
		subject: "line",
		startSide: "RIGHT",
		startLine: line,
		side: "RIGHT",
		line,
		startCol: null,
		endCol: null,
	});

	it("stacks in a run of four rows, not of three", async () => {
		open(3);
		await screen.findByText("added 4");
		expect(stacked()).toBe(false);
		cleanup();
		open(4);
		await screen.findByText("added 5");
		expect(stacked()).toBe(true);
	});

	it("not when the first three rows have a thread under one; a thread on the fourth leaves room", async () => {
		// Row 3 is new line 4.
		open(6, { threads: [thread("RIGHT", 4)] });
		await screen.findByText("added 7");
		expect(stacked()).toBe(false);
		cleanup();
		open(6, { threads: [thread("RIGHT", 5)] });
		await screen.findByText("added 7");
		expect(stacked()).toBe(true);
	});

	it("not when a row of the first three has no newline at its end", async () => {
		setup({
			hunks: addedHunks(6, [{}, { noNewline: true }]),
			clusters: [addedCluster(6)],
			threads: [],
		});
		await screen.findByText("added 7");
		expect(stacked()).toBe(false);
	});

	it("not when the agent has a thread on the first row, or a composer is open there", async () => {
		open(6, { agentThreads: [agentThread(2)] });
		await screen.findByText("added 7");
		expect(stacked()).toBe(false);
		cleanup();
		openComposer(lineSpan(2));
		open(6);
		await screen.findByText("added 7");
		expect(stacked()).toBe(false);
		resetComposers();
		cleanup();
		openAgentComposer(lineSpan(3));
		open(6);
		await screen.findByText("added 7");
		expect(stacked()).toBe(false);
	});

	it("keeps its first choice while things open or arrive under its rows; their rows keep clear of the controls", async () => {
		const { rethread } = open(6);
		await screen.findByText("added 7");
		expect(stacked()).toBe(true);
		// A comment box opens on the first row: no flip, the box's row is inset.
		act(() => {
			openComposer(lineSpan(2));
		});
		const box = await screen.findByTestId("new-thread-row");
		expect(stacked()).toBe(true);
		expect(box).toHaveAttribute("data-clear-of-controls");
		// The agent's composer, and a thread arriving, likewise.
		act(() => {
			openAgentComposer(lineSpan(3));
		});
		expect(await screen.findByTestId("agent-composer-row")).toHaveAttribute(
			"data-clear-of-controls",
		);
		rethread([thread("RIGHT", 2)]);
		expect(stacked()).toBe(true);
		act(() => {
			resetComposers();
			resetAgentComposers();
		});
		expect(stacked()).toBe(true);
	});

	it("chooses again on a re-layout the reviewer asks for (a setting)", async () => {
		const { rethread } = open(6);
		await screen.findByText("added 7");
		rethread([thread("RIGHT", 2)]);
		expect(stacked()).toBe(true);
		act(() => ignoreWhitespace.set(true));
		await waitFor(() => expect(stacked()).toBe(false));
	});
});

describe("DiffBody: a custom cluster layout (CAR-240)", () => {
	beforeEach(() => {
		window.scrollTo = vi.fn();
	});
	afterEach(() => {
		cleanup();
		contextRanges.reset();
		vi.unstubAllGlobals();
		localStorage.clear();
	});

	const ADDED = ["a", "b", "c", "d", "e", "f"];
	/** One cluster of six added lines (new 2–7). */
	const sixAdded: FileHunks = {
		newLineCount: 8,
		hunks: [
			{
				oldStart: 1,
				oldCount: 2,
				newStart: 1,
				newCount: 8,
				lines: [
					ctx(1, 1),
					...ADDED.map((t, i) => add(2 + i, `added ${t}`, "A")),
					ctx(2, 8),
				],
			},
		],
	};
	const A = cluster("A", {
		oldStart: 2,
		oldCount: 0,
		newStart: 2,
		newCount: 6,
		added: ADDED.map((t) => `added ${t}`),
		lines: 6,
	});

	function show(
		f: FileView,
		h: FileHunks,
		opts: { onMark?: boolean; from?: number } = {
			onMark: true,
		},
	) {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const url = new URL(String(input), "http://test");
				const body =
					url.pathname === "/api/files/0/hunks"
						? h
						: url.pathname === "/api/comments"
							? { threads: [] }
							: {};
				return new Response(JSON.stringify(body), { status: 200 });
			}),
		);
		const onMark = vi.fn();
		const onToggle = vi.fn();
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		render(
			<QueryClientProvider client={client}>
				<AgentPlacingProvider value={{ placements: null, until: null }}>
					<DiffBody
						file={f}
						revision="r1"
						onToggle={onToggle}
						onCrossOff={vi.fn()}
						onMark={opts.onMark ? onMark : undefined}
						from={opts.from}
					/>
				</AgentPlacingProvider>
			</QueryClientProvider>,
		);
		return { onMark, onToggle };
	}
	const boxes = () =>
		screen.queryAllByRole("checkbox", { name: "Mark cluster reviewed" });
	/** The rows drawing a seam (CAR-235): a hairline where one cluster meets the next. */
	const seams = () =>
		Array.from(document.querySelectorAll<HTMLElement>("tr[data-seam]")).map(
			(tr) => tr.dataset.newNo ?? tr.dataset.oldNo,
		);

	it("a split cluster shows two boxes; ticking the second sends that part's lines only", async () => {
		const { onMark, onToggle } = show(
			{
				...file([A]),
				layout: { cuts: [{ o: null, n: 5, by: "me" }], joins: [] },
			},
			sixAdded,
		);
		await screen.findByText("added f");
		expect(boxes()).toHaveLength(2);
		// Where they meet, the seam two touching default clusters get; no
		// divider of its own.
		expect(seams()).toEqual(["5"]);
		fireEvent.click(boxes()[1] as HTMLElement);
		expect(onMark).toHaveBeenCalledWith([
			{ key: "A", state: "unreviewed", reviewedLines: [[3, 6]] },
		]);
		expect(onToggle).not.toHaveBeenCalled();
	});

	it("side by side, Split cluster's preview is outlined, never picked: Comment's lines stay the pick's (CAR-240)", async () => {
		sideBySide.set(true);
		try {
			show(file([A]), sixAdded);
			await screen.findByText("added f");
			const right = {
				side: "RIGHT" as const,
				line: 3,
				len: 9,
				hunk: "h0",
				path: PATH,
			};
			act(() => {
				setPicks({ path: PATH, anchor: right, focus: right, lines: [right] });
				setSplitPreview({ path: PATH, keys: new Set(["RIGHT:3", "RIGHT:4"]) });
			});
			const code = (n: number) =>
				document.querySelector(
					`tr[data-testid="diff-line"][data-new-no="${n}"] td[data-testid="code"][data-side="RIGHT"]`,
				) as HTMLElement;
			const number = (n: number) =>
				document.querySelector(
					`tr[data-testid="diff-line"][data-new-no="${n}"] td[data-testid="new"]`,
				) as HTMLElement;
			// The picked line: picked, not outlined.
			expect(code(3)).toHaveAttribute("data-picked");
			expect(code(3)).not.toHaveAttribute("data-split-preview");
			// The preview-only line: outlined, not picked, its number neither.
			expect(code(4)).toHaveAttribute("data-split-preview");
			expect(code(4)).not.toHaveAttribute("data-picked");
			expect(code(4).className).toContain("line-split-cell");
			expect(code(4).className).not.toContain("line-picked-cell");
			expect(number(4)).not.toHaveAttribute("data-picked");
			expect(document.querySelector(`tr[data-new-no="4"]`)).not.toHaveAttribute(
				"data-picked",
			);
			// Elsewhere: nothing.
			expect(code(5)).not.toHaveAttribute("data-split-preview");
		} finally {
			act(() => {
				setPicks(null);
				setSplitPreview(null);
			});
			sideBySide.reset();
		}
	});

	it("a split cluster's lines each show their own state", async () => {
		// Lines 3–5 of A reviewed (its second part): the second box ticked.
		show(
			{
				...file([{ ...A, reviewedLines: [[3, 6]] }]),
				layout: { cuts: [{ o: null, n: 5, by: "me" }], joins: [] },
			},
			sixAdded,
		);
		await screen.findByText("added f");
		const all = screen.getAllByRole("checkbox");
		expect(all.map((b) => (b as HTMLInputElement).checked)).toEqual([
			false,
			true,
		]);
		const reviewed = Array.from(
			document.querySelectorAll<HTMLElement>('[data-testid="diff-line"]'),
		).map((r) => r.dataset.reviewed === "true");
		expect(reviewed).toEqual([
			false,
			false,
			false,
			false,
			true,
			true,
			true,
			false,
		]);
	});

	it("a merged cluster across a gap shows one box and its context inside the bar", async () => {
		const X = cluster("X", {
			oldStart: 2,
			oldCount: 0,
			newStart: 2,
			newCount: 1,
			added: ["x"],
			lines: 1,
		});
		const Y = cluster("Y", {
			oldStart: 4,
			oldCount: 0,
			newStart: 5,
			newCount: 1,
			added: ["y"],
			lines: 1,
		});
		const h: FileHunks = {
			newLineCount: 6,
			hunks: [
				{
					oldStart: 1,
					oldCount: 4,
					newStart: 1,
					newCount: 6,
					lines: [
						ctx(1, 1),
						add(2, "x", "X"),
						ctx(2, 3),
						ctx(3, 4),
						add(5, "y", "Y"),
						ctx(4, 6),
					],
				},
			],
		};
		const merged = {
			cuts: [],
			joins: [
				{ after: ["n", 2] as const, before: ["n", 5] as const, by: "me" },
			],
		};
		const { onMark } = show(
			{ ...file([X, Y]), layout: merged as FileView["layout"] },
			h,
		);
		await screen.findByText("y");
		expect(boxes()).toHaveLength(1);
		expect(seams()).toEqual([]);
		const rails = Array.from(
			document.querySelectorAll<HTMLElement>(
				'[data-testid="diff-line"][data-kind="context"]',
			),
		).map((r) => [r.dataset.newNo, r.dataset.rail ?? null]);
		expect(rails).toEqual([
			["1", null],
			["3", "unreviewed"],
			["4", "unreviewed"],
			["6", null],
		]);
		// Its box marks both clusters' lines, each within its own.
		fireEvent.click(boxes()[0] as HTMLElement);
		expect(onMark).toHaveBeenCalledWith([
			{ key: "X", state: "reviewed" },
			{ key: "Y", state: "reviewed" },
		]);
	});

	it("default layout renders as before", async () => {
		const roles = () =>
			Array.from(document.querySelectorAll("tbody")).map((body) =>
				Array.from(body.querySelectorAll("tr")).map(
					(tr) =>
						`${tr.dataset.testid ?? "tr"}:${tr.dataset.kind ?? ""}${
							tr.dataset.rail ? `:${tr.dataset.rail}` : ""
						}${tr.querySelector('input[type="checkbox"]') ? ":box" : ""}`,
				),
			);
		const seen: string[][][] = [];
		for (const [layout, onMark] of [
			// No layout drawn: no way to mark one.
			[{ cuts: [{ o: null, n: 5, by: "me" }], joins: [] }, false],
			// None stored, and one none of whose entries takes effect.
			[undefined, true],
			[
				{
					cuts: [{ o: null, n: 99, by: "me" }],
					joins: [{ after: ["o", -1], before: ["x", 2], by: "me" }],
				},
				true,
			],
		] as const) {
			show({ ...file([A]), layout: layout as FileView["layout"] }, sixAdded, {
				onMark,
			});
			await screen.findByText("added f");
			seen.push(roles());
			cleanup();
		}
		expect(seen[0]).toEqual([
			["hunk-header:"],
			["diff-line:context"],
			[
				"diff-line:add:box",
				"diff-line:add",
				"diff-line:add",
				"diff-line:add",
				"diff-line:add",
				"diff-line:add",
			],
			["diff-line:context"],
		]);
		expect(seen[1]).toEqual(seen[0]);
		expect(seen[2]).toEqual(seen[0]);
	});

	/** A (new 2–4) and B (new 5–7): two default clusters of one hunk, touching. */
	const AB = [
		cluster("A", {
			oldStart: 2,
			oldCount: 0,
			newStart: 2,
			newCount: 3,
			added: ADDED.slice(0, 3).map((t) => `added ${t}`),
			lines: 3,
		}),
		cluster("B", {
			oldStart: 2,
			oldCount: 0,
			newStart: 5,
			newCount: 3,
			added: ADDED.slice(3).map((t) => `added ${t}`),
			lines: 3,
		}),
	];
	const abHunks: FileHunks = {
		newLineCount: 8,
		hunks: [
			{
				...(sixAdded.hunks[0] as FileHunks["hunks"][number]),
				lines: [
					ctx(1, 1),
					...ADDED.map((t, i) => add(2 + i, `added ${t}`, i < 3 ? "A" : "B")),
					ctx(2, 8),
				],
			},
		],
	};
	/**
	 * The diff's markup, ids aside (useId's differ per render) and the
	 * layout cluster each box draws (`data-layout`: a custom layout's
	 * hook, not something drawn).
	 */
	const markup = () =>
		Array.from(document.querySelectorAll("tbody"))
			.map((b) =>
				b.outerHTML.replace(
					/ (id|aria-describedby|aria-labelledby|data-layout)="[^"]*"/g,
					"",
				),
			)
			.join("\n");

	it("a custom boundary renders exactly as a default one (owner, 2026-12-06)", async () => {
		// X (new 2) and Y (new 12, 13): two hunks, a gap between them.
		const gapClusters = [
			cluster("X", {
				oldStart: 2,
				oldCount: 0,
				newStart: 2,
				added: ["added a"],
				lines: 1,
			}),
			cluster("Y", {
				oldStart: 11,
				oldCount: 0,
				newStart: 12,
				newCount: 2,
				added: ["added b", "added c"],
				lines: 2,
			}),
		];
		const gapHunks: FileHunks = {
			newLineCount: 30,
			hunks: [
				{
					oldStart: 1,
					oldCount: 2,
					newStart: 1,
					newCount: 3,
					lines: [ctx(1, 1), add(2, "added a", "X"), ctx(2, 3)],
				},
				{
					oldStart: 10,
					oldCount: 2,
					newStart: 11,
					newCount: 4,
					lines: [
						ctx(10, 11),
						add(12, "added b", "Y"),
						add(13, "added c", "Y"),
						ctx(11, 14),
					],
				},
			],
		};
		const pieceOf = (
			hunk: number,
			line: number,
			key: string,
			layout: string,
			n: number,
			count: number,
		) => ({
			hunk,
			line,
			key,
			owns: [[0, count]] as [number, number][],
			old: [],
			new: [[n, n + count]] as [number, number][],
			layout,
		});
		/**
		 * Each shape's boundary drawn by the default layout and by a custom
		 * one with the same boundaries: touching in an all-added block (A |
		 * B, against one cluster cut before new 5), across a gap (X | Y; a
		 * custom layout of a run's first-row marker only, so it adds no
		 * boundary).
		 */
		const shapes = {
			touching: {
				default: file(AB),
				custom: {
					...file([A]),
					layout: { cuts: [{ o: null, n: 5, by: "me" }], joins: [] },
				} as FileView,
				hunks: abHunks,
				customHunks: sixAdded,
				pieces: [
					pieceOf(0, 1, "A", "n2", 2, 3),
					pieceOf(0, 4, "B", "n5", 5, 3),
				],
				customPieces: [
					pieceOf(0, 1, "A", "n2", 2, 3),
					pieceOf(0, 4, "A", "n5", 5, 3),
				],
				last: "added f",
			},
			gap: {
				default: file(gapClusters),
				custom: {
					...file(gapClusters),
					layout: { cuts: [{ o: null, n: 12, by: "me" }], joins: [] },
				} as FileView,
				hunks: gapHunks,
				customHunks: gapHunks,
				pieces: [
					pieceOf(0, 1, "X", "n2", 2, 1),
					pieceOf(1, 1, "Y", "n12", 12, 2),
				],
				customPieces: [
					pieceOf(0, 1, "X", "n2", 2, 1),
					pieceOf(1, 1, "Y", "n12", 12, 2),
				],
				last: "added c",
			},
		};
		for (const [name, shape] of Object.entries(shapes)) {
			for (const since of [false, true]) {
				const seen: Record<string, string> = {};
				for (const by of ["default", "custom"] as const) {
					const pieces = by === "default" ? shape.pieces : shape.customPieces;
					const hunks = by === "default" ? shape.hunks : shape.customHunks;
					show(shape[by], since ? { ...hunks, pieces } : hunks, {
						onMark: true,
						...(since ? { from: 1 } : {}),
					});
					await screen.findByText(shape.last);
					const where = `${name}, ${since ? "since" : "full"}, ${by}`;
					// The custom one is drawn as a layout (its boxes' tbodies).
					if (by === "custom" && !since) {
						expect(
							document.querySelector("[data-layout]"),
							where,
						).not.toBeNull();
					}
					expect(boxes(), where).toHaveLength(2);
					expect(
						document.querySelector('[data-testid="cluster-divider"]'),
						where,
					).toBeNull();
					seen[by] = markup();
					cleanup();
				}
				// A custom boundary looks exactly like a default one.
				expect(seen.custom, `${name}, ${since ? "since" : "full"}`).toEqual(
					seen.default,
				);
			}
		}
	});
});

describe("DiffBody in the Table view (CAR-437)", () => {
	// Unified unless a test says otherwise, whatever an earlier one left.
	beforeEach(() => {
		localStorage.clear();
		sideBySide.reset();
		showInvisibles.reset();
		ignoreWhitespace.reset();
	});
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
		sideBySide.reset();
	});

	/** A join (CAR-130): three lines joined into one, around unchanged lines. */
	const OLD = [
		"a,b",
		"const total = items",
		"  .map(price)",
		"  .reduce(sum, 0);",
		"x,y",
	];
	const NEW = ["a,b", "const total = items.map(price).reduce(sum, 1);", "x,y"];
	const joinHunks: FileHunks = {
		newLineCount: NEW.length,
		hunks: [
			{
				oldStart: 1,
				oldCount: OLD.length,
				newStart: 1,
				newCount: NEW.length,
				lines: [
					{ kind: "context", oldNo: 1, newNo: 1, text: "a,b" },
					...OLD.slice(1, 4).map(
						(text, i): DiffLine => ({
							kind: "del",
							oldNo: i + 2,
							text,
							clusterKey: "j",
						}),
					),
					{ kind: "add", newNo: 2, text: NEW[1] as string, clusterKey: "j" },
					{ kind: "context", oldNo: 5, newNo: 3, text: "x,y" },
				],
			},
		],
	};
	const joinClusters = [
		cluster("j", {
			oldStart: 2,
			oldCount: 3,
			newStart: 2,
			newCount: 1,
			lines: 4,
		}),
	];
	const ready = (): TableState => {
		const table = buildTable({ old: OLD, new: NEW }, ",");
		if (!table) throw new Error("no table");
		return { status: "ready", table };
	};

	it("draws no split/join bracket, side by side too: its rows are laid out by record", async () => {
		// Side by side, where Text's rows draw the bracket in their cells.
		sideBySide.set(true);
		const text = setup({ hunks: joinHunks, clusters: joinClusters });
		await waitFor(() => expect(text.rows().length).toBeGreaterThan(0));
		// Text draws the join's bracket (the control case).
		await waitFor(() =>
			expect(
				document.querySelectorAll('[data-testid="group-bracket"]').length,
			).toBeGreaterThan(0),
		);
		cleanup();
		const table = setup({
			hunks: joinHunks,
			clusters: joinClusters,
			table: ready(),
		});
		await waitFor(() => expect(table.rows().length).toBeGreaterThan(0));
		expect(document.querySelector("[data-csv-cells]")).not.toBeNull();
		expect(
			document.querySelectorAll('[data-testid="group-bracket"]'),
		).toHaveLength(0);
	});

	it("an unchanged row's thread shows one bubble, not one per side", async () => {
		const t = setup({
			hunks: joinHunks,
			clusters: joinClusters,
			table: ready(),
			threads: [thread("RIGHT", 3)],
		});
		await waitFor(() => expect(t.rows().length).toBeGreaterThan(0));
		const row = document.querySelector<HTMLElement>(
			'[data-testid="diff-line"][data-kind="context"][data-new-no="3"]',
		);
		if (!row) throw new Error("no row");
		await waitFor(() =>
			expect(within(row).getAllByTestId("thread-bubble")).toHaveLength(1),
		);
	});
});
