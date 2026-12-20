// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	cleanup,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	ClusterView,
	DiffLine,
	FileHunks,
	FileView,
	PrOverview,
	ReviewThread,
	SessionInfo,
} from "../../shared/types";
import { resetAgentDrafts, setAgentDraft } from "../agent/threadAgent";
import { overlayThreads, useThreadWrites } from "../threads/threadWrites";
import { sideBySide } from "../viewSettings";
import { contextRanges } from "./contextRanges";
import { DiffBody } from "./DiffBody";
import { FileDiff } from "./FileDiff";
import {
	closeResolved,
	forBubble,
	hiddenIn,
	pruneHidden,
	settleWatch,
	unsettled,
} from "./resolveCollapse";

vi.mock("./highlight", () => ({
	languageFor: () => null,
	highlightLine: async () => [],
}));

const HEAD = "h".repeat(40);
const PATH = "src/a.ts";

const thread = (
	id: string,
	line: number,
	over: Partial<ReviewThread> = {},
): ReviewThread => ({
	id,
	loaded: true,
	path: PATH,
	line,
	currentLine: line,
	excerpt: "a comment",
	html: "<p>a comment</p>",
	body: "a comment",
	createdAt: "2026-01-01T00:00:00Z",
	lastActivityAt: "2026-01-01T00:00:00Z",
	author: `rev-${id}`,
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
		side: "RIGHT",
		line,
		startSide: "RIGHT",
		startLine: line,
		at: "2026-01-01T00:00:00Z",
	},
	commit: HEAD,
	subject: "line",
	attention: [],
	yourTurn: false,
	viewerCan: { reply: true, resolve: true, unresolve: true },
	...over,
});

describe("closeResolved", () => {
	const a = thread("A", 1);
	const b = thread("B", 1);
	it("hides the resolved one while others show; closes the bubble on the last", () => {
		const first = closeResolved(new Map(), "k", a, [a, b]);
		expect(first.closeBubble).toBe(false);
		expect([...first.hidden]).toEqual([["A", "k"]]);
		const shown = [b];
		const last = closeResolved(first.hidden, "k", b, shown);
		expect(last.closeBubble).toBe(true);
		// Opened again, the bubble shows all its threads.
		expect(last.hidden.size).toBe(0);
	});

	it("never hides a thread that isn't resolved", () => {
		const hidden = new Map([["A", "k"]]);
		expect(hiddenIn(hidden, a)).toBe(false);
		expect(hiddenIn(hidden, { ...a, resolved: true })).toBe(true);
	});

	it("forgets a toggled bubble's threads only", () => {
		const hidden = new Map([
			["A", "k"],
			["B", "j"],
		]);
		expect([...forBubble(hidden, "k")]).toEqual([["B", "j"]]);
		expect(forBubble(hidden, "x")).toBe(hidden);
	});
});

describe("settleWatch", () => {
	const view = (over: object) => ({
		threadId: "A",
		replies: [],
		edits: [],
		deletes: [],
		action: null,
		resumed: false,
		delayed: false,
		waiting: null,
		stalled: null,
		refused: [],
		...over,
	});
	it("reopens a refused resolve, keeps one on its way, drops one GitHub has", () => {
		const watch = new Map([
			["A", "a"],
			["B", "b"],
			["C", "c"],
		]);
		const threads = new Map([
			[
				"A",
				view({
					resolved: true,
					refused: [
						{
							key: "resolve",
							action: "Resolve",
							error: new Error("no"),
							resolved: true,
							at: "",
						},
					],
				}),
			],
			["B", view({ threadId: "B", resolved: true })],
		]);
		const settled = settleWatch(watch, { threads } as never);
		expect(settled.reopen).toEqual([{ id: "A", key: "a" }]);
		expect([...settled.watch]).toEqual([["B", "b"]]);
	});

	it("reopens on any write of the thread refused, keeps watching one on its way", () => {
		const watch = new Map([
			["A", "a"],
			["B", "b"],
		]);
		const threads = new Map([
			[
				"A",
				view({
					refused: [
						{ key: "reply", action: "Reply", error: new Error("no"), at: "" },
					],
				}),
			],
			[
				"B",
				view({
					threadId: "B",
					replies: [{ text: "x", attemptedAt: "" }],
				}),
			],
		]);
		const settled = settleWatch(watch, { threads } as never);
		expect(settled.reopen).toEqual([{ id: "A", key: "a" }]);
		expect([...settled.watch]).toEqual([["B", "b"]]);
	});

	it("keeps watching a refused resolve that is being retried", () => {
		const watch = new Map([["A", "a"]]);
		const threads = new Map([
			[
				"A",
				view({
					resolved: true,
					refused: [
						{
							key: "resolve",
							action: "Resolve",
							error: new Error("no"),
							resolved: true,
							at: "",
							retrying: true,
						},
					],
				}),
			],
		]);
		const settled = settleWatch(watch, { threads } as never);
		expect(settled.reopen).toEqual([]);
		expect(settled.watch).toBe(watch);
	});
});

describe("unsettled", () => {
	const drafts = { text: () => "", get: () => [] };
	const view = (over: object) => ({
		threads: new Map([
			["A", { replies: [], edits: [], deletes: [], refused: [], ...over }],
		]),
	});
	it("holds a thread with a refusal still listed open (no close then reopen)", () => {
		expect(unsettled("A", drafts, view({}) as never)).toBe(false);
		expect(
			unsettled(
				"A",
				drafts,
				view({
					refused: [
						{ key: "reply", action: "Reply", error: new Error("no"), at: "" },
					],
				}) as never,
			),
		).toBe(true);
	});

	it("unsent agent text keeps the thread open", () => {
		expect(unsettled("A", drafts, view({}) as never)).toBe(false);
		setAgentDraft("A", "Was this fixed everywhere?");
		try {
			expect(unsettled("A", drafts, view({}) as never)).toBe(true);
			// Only its own thread's.
			expect(unsettled("B", drafts, view({}) as never)).toBe(false);
		} finally {
			resetAgentDrafts();
		}
		expect(unsettled("A", drafts, view({}) as never)).toBe(false);
	});
});

describe("pruneHidden", () => {
	it("drops a thread once seen unresolved, so a later resolve hides nothing", () => {
		const hidden = new Map([
			["A", "k"],
			["B", "k"],
		]);
		const kept = pruneHidden(hidden, [
			thread("A", 1),
			thread("B", 1, { resolved: true }),
		]);
		expect([...kept]).toEqual([["B", "k"]]);
		expect(hiddenIn(kept, thread("A", 1, { resolved: true }))).toBe(false);
		expect(pruneHidden(kept, [thread("B", 1, { resolved: true })])).toBe(kept);
	});
});

const ctx = (oldNo: number, newNo: number): DiffLine => ({
	kind: "context",
	oldNo,
	newNo,
	text: `line ${newNo}`,
});

const hunks: FileHunks = {
	newLineCount: 6,
	hunks: [
		{
			oldStart: 1,
			oldCount: 5,
			newStart: 1,
			newCount: 6,
			lines: [
				ctx(1, 1),
				ctx(2, 2),
				{ kind: "add", newNo: 3, text: "added", clusterKey: "c" },
				ctx(3, 4),
				ctx(4, 5),
				ctx(5, 6),
			],
		},
	],
};

const file: FileView = {
	index: 0,
	path: PATH,
	status: "modified",
	binary: false,
	submodule: false,
	additions: 1,
	deletions: 0,
	clusters: [
		{
			key: "c",
			kind: "lines",
			oldStart: 3,
			oldCount: 0,
			newStart: 3,
			newCount: 1,
			removed: [],
			added: [],
			lines: 1,
			state: "unreviewed",
		} as ClusterView,
	],
	done: false,
	reviewed: false,
	crossedOff: false,
};

/** The threads as FilesPage gives them: a resolve on its way shows at once. */
function Overlaid(props: {
	threads: ReviewThread[];
	whole?: boolean;
	/** The since view, from this patch set. */
	from?: number;
}) {
	const writes = useThreadWrites();
	const threads = {
		readId: "r",
		snapshotHead: HEAD,
		threads: overlayThreads(props.threads, writes),
	};
	if (props.whole) {
		return (
			<FileDiff
				file={file}
				revision="r1"
				unit="lines"
				expanded
				threads={threads}
				headSure
			/>
		);
	}
	return (
		<DiffBody
			file={file}
			revision="r1"
			from={props.from}
			onToggle={() => {}}
			onCrossOff={() => {}}
			threads={{
				readId: "r",
				snapshotHead: HEAD,
				threads: overlayThreads(props.threads, writes),
			}}
		/>
	);
}

/** The file's hunks as the server answers them (a test with a gap sets its own). */
let currentHunks: FileHunks = hunks;
let resolveAnswer: () => Promise<Response>;
let resolveCalls: unknown[];
let replyAnswer: () => Promise<Response> = () => new Promise(() => {});
/** Renders the threads anew, as a refresh does. */
let reread: (threads: ReviewThread[]) => void = () => {};

function setup(
	threads: ReviewThread[],
	whole = false,
	from?: number,
	writes: PrOverview["writes"] = "on",
) {
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string, init?: RequestInit) => {
			const url = new URL(String(input), "http://test");
			if (url.pathname.endsWith("/resolved")) {
				resolveCalls.push(JSON.parse(String(init?.body)));
				return resolveAnswer();
			}
			if (url.pathname.endsWith("/replies")) return replyAnswer();
			const from = Number(url.searchParams.get("newFrom"));
			const body =
				url.pathname === "/api/files/0/hunks"
					? currentHunks
					: url.pathname === "/api/files/0/context"
						? Array.from(
								{ length: Number(url.searchParams.get("newTo")) - from + 1 },
								(_, i) => ctx(from + i - 1, from + i),
							)
						: url.pathname === "/api/comments"
							? {
									threads: (url.searchParams.get("ids") ?? "")
										.split(",")
										.map((threadId) => ({
											threadId,
											comments: [
												{
													id: `${threadId}-1`,
													author: `rev-${threadId}`,
													bot: false,
													avatarUrl: "",
													publishedAt: "2026-01-01T00:00:00Z",
													pending: false,
													html: "<p>a comment</p>",
													body: "a comment",
													text: "a comment",
													editedAt: null,
													viewerCan: { update: false, delete: false },
													deleted: false,
												},
											],
										})),
								}
							: {};
			return new Response(JSON.stringify(body), { status: 200 });
		}),
	);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	client.setQueryData(["overview"], {
		readId: "r",
		writes,
		pendingReview: null,
	} as unknown as PrOverview);
	client.setQueryData(["session"], {
		viewer: "octo",
		snapshotHead: HEAD,
		// The since view's compared patch set, by its own head.
		patchsets:
			from === undefined ? [] : [{ number: from, head: "e".repeat(40) }],
	} as unknown as SessionInfo);
	const tree = (t: ReviewThread[]) => (
		<QueryClientProvider client={client}>
			<Overlaid threads={t} whole={whole} from={from} />
		</QueryClientProvider>
	);
	const { rerender } = render(tree(threads));
	reread = (t) => rerender(tree(t));
	return userEvent.setup();
}

const bubbleOn = (line: number) => {
	const row = document.querySelector<HTMLElement>(
		`[data-testid="diff-line"][data-new-no="${line}"]`,
	) as HTMLElement;
	// Side by side, a context line's bubble is in both cells: the right one.
	const all = within(row).getAllByTestId("thread-bubble");
	return all[all.length - 1] as HTMLElement;
};
/** The inline Resolve buttons in a line's row (beside its bubbles). */
const inlineResolves = (line: number) => {
	const row = document.querySelector<HTMLElement>(
		`[data-testid="diff-line"][data-new-no="${line}"]`,
	) as HTMLElement;
	return [...row.querySelectorAll<HTMLElement>("[data-inline]")];
};
/** The invisible boxes kept for a line's hidden Resolve. */
const roomsOn = (line: number) => {
	const row = document.querySelector<HTMLElement>(
		`[data-testid="diff-line"][data-new-no="${line}"]`,
	) as HTMLElement;
	return [...row.querySelectorAll<HTMLElement>('[data-testid="resolve-room"]')];
};
/** A line's Resolve beside its bubble, by name (the right cell's, side by side). */
const resolveBeside = (line: number, name = "Resolve") => {
	const row = document.querySelector<HTMLElement>(
		`[data-testid="diff-line"][data-new-no="${line}"]`,
	) as HTMLElement;
	const all = within(row).getAllByRole("button", { name });
	return all[all.length - 1] as HTMLElement;
};
const opened = () =>
	screen
		.queryAllByTestId("files-thread")
		.map((t) => t.getAttribute("aria-label"));

describe.each([
	["unified", false],
	["side by side", true],
])("Resolve in Files changed (%s)", (_, sbs) => {
	beforeEach(() => {
		sideBySide.set(sbs);
		window.scrollTo = vi.fn();
		window.scrollBy = vi.fn();
		resolveCalls = [];
		// On its way until the test says.
		resolveAnswer = () => new Promise(() => {});
		replyAnswer = () => new Promise(() => {});
	});
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
		localStorage.clear();
		sideBySide.reset();
	});

	it("closes the resolved thread only, then the bubble on the last; opened again, both show resolved", async () => {
		const user = setup([thread("A", 4), thread("B", 4)]);
		await screen.findByText("added");
		await user.click(bubbleOn(4));
		expect(opened()).toEqual([
			"Unresolved thread by rev-A",
			"Unresolved thread by rev-B",
		]);
		const [first] = screen.getAllByRole("button", { name: "Resolve" });
		await user.click(first as HTMLElement);
		expect(resolveCalls).toEqual([{ resolved: true }]);
		// The other stays open and takes the focus (where the reader is).
		expect(opened()).toEqual(["Unresolved thread by rev-B"]);
		await waitFor(() =>
			expect(
				screen.getByTestId("files-thread").contains(document.activeElement),
			).toBe(true),
		);
		await user.click(screen.getByRole("button", { name: "Resolve" }));
		expect(screen.queryByTestId("thread-row")).toBeNull();
		const bubble = bubbleOn(4);
		expect(bubble).toHaveAttribute("aria-expanded", "false");
		expect(bubble).toHaveAccessibleName("2 comments on line 4, resolved");
		await waitFor(() => expect(bubble).toHaveFocus());
		await user.click(bubble);
		expect(opened()).toEqual([
			"Resolved thread by rev-A",
			"Resolved thread by rev-B",
		]);
	});

	it("shows a thread hidden by Resolve again once it reads unresolved, and keeps it when resolved again elsewhere", async () => {
		const a = thread("A", 4);
		const b = thread("B", 4);
		// GitHub has it once the test says: nothing intended is left over
		// the threads read.
		let confirm: (() => void) | null = null;
		resolveAnswer = () =>
			new Promise((done) => {
				confirm = () =>
					done(
						new Response(
							JSON.stringify({
								threadId: "A",
								resolved: true,
								commentCount: 1,
								lastActivityAt: a.lastActivityAt,
								lastAuthor: a.lastAuthor,
								attention: [],
								yourTurn: false,
								viewerCan: a.viewerCan,
								comments: { threadId: "A", comments: [] },
							}),
							{ status: 200 },
						),
					);
			});
		const user = setup([a, b]);
		await screen.findByText("added");
		await user.click(bubbleOn(4));
		const [first] = screen.getAllByRole("button", { name: "Resolve" });
		await user.click(first as HTMLElement);
		expect(opened()).toEqual(["Unresolved thread by rev-B"]);
		// The page's read has it resolved, as GitHub's answer says.
		reread([{ ...a, resolved: true }, b]);
		await waitFor(() => expect(confirm).not.toBeNull());
		(confirm as unknown as () => void)();
		await waitFor(() => expect(resolveCalls).toHaveLength(1));
		expect(opened()).toEqual(["Unresolved thread by rev-B"]);
		// Someone unresolves it on GitHub (a refresh), then resolves it again.
		reread([{ ...a, resolved: false }, b]);
		await waitFor(() =>
			expect(opened()).toEqual([
				"Unresolved thread by rev-A",
				"Unresolved thread by rev-B",
			]),
		);
		reread([{ ...a, resolved: true }, b]);
		expect(opened()).toEqual([
			"Resolved thread by rev-A",
			"Unresolved thread by rev-B",
		]);
	});

	it("keeps a thread open while its reply is on its way, and a refused reply in sight", async () => {
		let refuse: (() => void) | null = null;
		replyAnswer = () =>
			new Promise((done) => {
				refuse = () =>
					done(
						new Response(JSON.stringify({ error: "Not allowed" }), {
							status: 403,
						}),
					);
			});
		const user = setup([thread("A", 4)]);
		await screen.findByText("added");
		await user.click(bubbleOn(4));
		const box = screen.getByRole("textbox", { name: "Reply" });
		await user.type(box, "Done");
		await user.click(
			within(screen.getByTestId("reply-box")).getByRole("button", {
				name: "Reply",
			}),
		);
		await waitFor(() => expect(box).toHaveValue(""));
		await user.click(screen.getByRole("button", { name: "Resolve" }));
		expect(opened()).toEqual(["Resolved thread by rev-A"]);
		await waitFor(() => expect(refuse).not.toBeNull());
		(refuse as unknown as () => void)();
		// Back in its box, in sight.
		await waitFor(() =>
			expect(screen.getByRole("textbox", { name: "Reply" })).toHaveValue(
				"Done",
			),
		);
		expect(opened()).toEqual(["Resolved thread by rev-A"]);
	});

	it("leaves a thread open on Unresolve", async () => {
		const user = setup([thread("A", 4, { resolved: true })]);
		await screen.findByText("added");
		await user.click(bubbleOn(4));
		await user.click(screen.getByRole("button", { name: "Unresolve" }));
		expect(resolveCalls).toEqual([{ resolved: false }]);
		expect(opened()).toEqual(["Unresolved thread by rev-A"]);
	});

	it("opens the thread again when GitHub refuses the resolve", async () => {
		let refuse: () => void = () => {};
		resolveAnswer = () =>
			new Promise((done) => {
				refuse = () =>
					done(
						new Response(JSON.stringify({ error: "Not allowed" }), {
							status: 403,
						}),
					);
			});
		const user = setup([thread("A", 4)]);
		await screen.findByText("added");
		await user.click(bubbleOn(4));
		await user.click(screen.getByRole("button", { name: "Resolve" }));
		expect(screen.queryByTestId("thread-row")).toBeNull();
		await waitFor(() => expect(resolveCalls).toHaveLength(1));
		refuse();
		// Open again, as the reviewer intended it (the notice lists why).
		await waitFor(() => expect(opened()).toEqual(["Resolved thread by rev-A"]));
		expect(bubbleOn(4)).toHaveAttribute("aria-expanded", "true");
	});

	it("resolves a closed bubble's one thread in one click, never opening it; Unresolve once resolved (CAR-525)", async () => {
		const user = setup([thread("A", 4)]);
		await screen.findByText("added");
		const resolve = resolveBeside(4);
		expect(resolve).toHaveAccessibleName("Resolve");
		await user.click(resolve);
		expect(resolveCalls).toEqual([{ resolved: true }]);
		expect(opened()).toEqual([]);
		expect(bubbleOn(4)).toHaveAttribute("aria-expanded", "false");
		expect(bubbleOn(4)).toHaveAccessibleName("1 comment on line 4, resolved");
		// Unresolve from the same place (it goes once the resolve is answered).
		await user.click(resolveBeside(4, "Unresolve"));
		expect(resolveBeside(4)).toHaveAccessibleName("Resolve");
		expect(bubbleOn(4)).toHaveAccessibleName("1 comment on line 4");
		expect(opened()).toEqual([]);
	});

	it("has no Resolve beside a bubble of two threads, nor beside an opened one", async () => {
		const user = setup([thread("A", 4), thread("B", 4), thread("C", 6)]);
		await screen.findByText("added");
		expect(inlineResolves(4)).toEqual([]);
		expect(inlineResolves(6)).not.toEqual([]);
		await user.click(bubbleOn(6));
		expect(inlineResolves(6)).toEqual([]);
		// Its box stays, invisible and out of reach: the bubbles' float keeps
		// its width, so the line never rewraps.
		const room = roomsOn(6);
		expect(room).not.toEqual([]);
		for (const r of room) {
			expect(r).toHaveAttribute("aria-hidden", "true");
			expect(r.className).toContain("invisible");
			expect(r.className).toContain("min-w-10");
		}
		// None for a bubble of two (no slot is kept for it).
		expect(roomsOn(4)).toEqual([]);
		// The opened thread's own Resolve stands in for it.
		expect(screen.getAllByRole("button", { name: "Resolve" })).toHaveLength(1);
	});

	it("the commented code cell keeps room for the bubble and its Resolve (two slots)", async () => {
		setup([thread("A", 3), thread("B", 4), thread("C", 4)]);
		await screen.findByText("added");
		const cellOf = (line: number) => {
			const row = document.querySelector<HTMLElement>(
				`[data-testid="diff-line"][data-new-no="${line}"]`,
			) as HTMLElement;
			const cells = row.querySelectorAll<HTMLElement>('[data-testid="code"]');
			return cells[cells.length - 1] as HTMLElement;
		};
		// One thread on the added line: its bubble and Resolve, two slots
		// (side by side too, where the added line's cell is its own).
		expect(cellOf(3).className).toMatch(/\bpr-24\b/);
		// Two threads: the bubble alone.
		expect(cellOf(4).className).toMatch(/\bpr-12\b/);
	});

	it("in the since view too: a closed bubble's one thread resolves in one click (CAR-525)", async () => {
		const user = setup([thread("A", 4)], false, 1);
		await screen.findByText("added");
		await user.click(resolveBeside(4));
		expect(resolveCalls).toEqual([{ resolved: true }]);
		expect(opened()).toEqual([]);
		expect(bubbleOn(4)).toHaveAccessibleName("1 comment on line 4, resolved");
	});

	it("keeps the Resolve's box while the page doesn't write: nothing moves when writes come on", async () => {
		setup([thread("A", 4)], false, undefined, "as-of");
		await screen.findByText("added");
		expect(inlineResolves(4)).toEqual([]);
		expect(roomsOn(4)).not.toEqual([]);
	});

	it("shows no Resolve beside the bubble where the viewer can't resolve", async () => {
		setup([
			thread("A", 4, {
				viewerCan: { reply: true, resolve: false, unresolve: false },
			}),
		]);
		await screen.findByText("added");
		expect(inlineResolves(4)).toEqual([]);
	});

	it("keeps a thread open when its reply box holds a draft", async () => {
		const user = setup([thread("A", 4)]);
		await screen.findByText("added");
		await user.click(bubbleOn(4));
		await user.type(screen.getByRole("textbox", { name: "Reply" }), "wip");
		await user.click(screen.getByRole("button", { name: "Resolve" }));
		expect(resolveCalls).toEqual([{ resolved: true }]);
		expect(opened()).toEqual(["Resolved thread by rev-A"]);
		expect(screen.getByRole("textbox", { name: "Reply" })).toHaveValue("wip");
	});
});

describe("Resolve under a hidden-lines row", () => {
	beforeEach(() => {
		window.scrollTo = vi.fn();
		window.scrollBy = vi.fn();
		resolveCalls = [];
		resolveAnswer = () => new Promise(() => {});
		replyAnswer = () => new Promise(() => {});
		// One added line at 3, then new 4–20 hidden: a gap with only ↓.
		currentHunks = {
			newLineCount: 20,
			hunks: [
				{
					oldStart: 1,
					oldCount: 2,
					newStart: 1,
					newCount: 3,
					lines: [
						ctx(1, 1),
						ctx(2, 2),
						{ kind: "add", newNo: 3, text: "added", clusterKey: "c" },
					],
				},
			],
		};
	});
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
		localStorage.clear();
		currentHunks = hunks;
	});

	it("a thread resolved there is hidden under its own line: shown again by that line's bubble once loaded", async () => {
		// B first: the run's bubble goes by B's line.
		const user = setup([thread("B", 10), thread("A", 15)]);
		await screen.findByText("added");
		await user.click(
			screen.getByRole("button", { name: /^2 comments on hidden lines/ }),
		);
		expect(opened()).toEqual([
			"Unresolved thread by rev-B",
			"Unresolved thread by rev-A",
		]);
		const resolve = screen.getAllByRole("button", { name: "Resolve" });
		await user.click(resolve[1] as HTMLElement);
		expect(opened()).toEqual(["Unresolved thread by rev-B"]);
		// The row's own button shows the lines: B open on 10, A's line closed.
		await user.click(screen.getByRole("button", { name: /^Load 17 lines/ }));
		await screen.findByText("line 15");
		expect(bubbleOn(10)).toHaveAttribute("aria-expanded", "true");
		expect(bubbleOn(15)).toHaveAttribute("aria-expanded", "false");
		// Its own bubble brings it back.
		await user.click(bubbleOn(15));
		expect(opened()).toEqual([
			"Unresolved thread by rev-B",
			expect.stringMatching(/rev-A$/),
		]);
	});
});

describe("Resolve beside a hidden-lines row's bubble", () => {
	beforeEach(() => {
		// The lines an earlier test loaded stay hidden here.
		contextRanges.reset();
		window.scrollTo = vi.fn();
		window.scrollBy = vi.fn();
		resolveCalls = [];
		resolveAnswer = () => new Promise(() => {});
		currentHunks = {
			newLineCount: 20,
			hunks: [
				{
					oldStart: 1,
					oldCount: 2,
					newStart: 1,
					newCount: 3,
					lines: [
						ctx(1, 1),
						ctx(2, 2),
						{ kind: "add", newNo: 3, text: "added", clusterKey: "c" },
					],
				},
			],
		};
	});
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
		localStorage.clear();
		currentHunks = hunks;
	});

	it("resolves the run's one thread in one click (CAR-525)", async () => {
		const user = setup([thread("A", 15)]);
		await screen.findByText("added");
		await user.click(screen.getByRole("button", { name: "Resolve" }));
		expect(resolveCalls).toEqual([{ resolved: true }]);
		expect(opened()).toEqual([]);
		expect(
			screen.getByRole("button", { name: /^1 comment on hidden lines/ }),
		).toHaveAccessibleName(/resolved/);
	});
});

describe("Resolve on a file comment", () => {
	beforeEach(() => {
		window.scrollTo = vi.fn();
		window.scrollBy = vi.fn();
		resolveCalls = [];
		resolveAnswer = () => new Promise(() => {});
	});
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
		localStorage.clear();
	});

	it("closes the file bubble's thread to it, focused", async () => {
		const fileThread = thread("F", 0, {
			subject: "file",
			line: null,
			currentLine: null,
			anchor: null,
		} as unknown as Partial<ReviewThread>);
		const user = setup([fileThread], true);
		await screen.findByText("added");
		const bubble = screen.getByRole("button", { name: /on this file/ });
		await user.click(bubble);
		expect(opened()).toEqual(["Unresolved thread by rev-F"]);
		await user.click(screen.getByRole("button", { name: "Resolve" }));
		expect(resolveCalls).toEqual([{ resolved: true }]);
		expect(opened()).toEqual([]);
		expect(bubble).toHaveAccessibleName(/resolved/);
		await waitFor(() => expect(bubble).toHaveFocus());
		await user.click(bubble);
		expect(opened()).toEqual(["Resolved thread by rev-F"]);
	});

	it("resolves a lone file comment from beside its closed bubble (CAR-525)", async () => {
		const fileThread = thread("F", 0, {
			subject: "file",
			line: null,
			currentLine: null,
			anchor: null,
		} as unknown as Partial<ReviewThread>);
		const user = setup([fileThread], true);
		await screen.findByText("added");
		await user.click(screen.getByRole("button", { name: "Resolve" }));
		expect(resolveCalls).toEqual([{ resolved: true }]);
		expect(opened()).toEqual([]);
		expect(
			screen.getByRole("button", { name: /on this file/ }),
		).toHaveAccessibleName(/resolved/);
	});
});
