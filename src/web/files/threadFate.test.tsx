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
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inRouter } from "../../../test/in-router";
import type { Fate } from "../../shared/rereview/placement";
import type { PrOverview, ReviewThread } from "../../shared/types";
import { agentThreadsQuery } from "../agent/api";
import { overviewQuery } from "../api";
import { fullDiffSearch } from "./FullDiffLink";
import { NotInComparison } from "./NotInComparison";
import {
	ChangedSince,
	NotHereNote,
	notHereText,
	PlacementChip,
	type PlacementInfo,
	PlacementProvider,
	UnplacedRow,
	UnplacedThreads,
	WaitingThreads,
} from "./ThreadFate";

vi.mock("./highlight", () => ({
	languageFor: () => null,
	highlightLine: async () => [],
}));

afterEach(cleanup);

const HOSTILE = '<img src=x onerror="window.pwned=1">';

const thread = (extra: Partial<ReviewThread> = {}): ReviewThread => ({
	id: "T1",
	path: `src/${HOSTILE}.ts`,
	line: 3,
	currentLine: null,
	loaded: true,
	excerpt: `Look <b>here</b> ${HOSTILE}`,
	html: "",
	body: "",
	createdAt: "2026-01-01T00:00:00Z",
	lastActivityAt: "2026-01-01T00:00:00Z",
	author: HOSTILE,
	bot: false,
	avatarUrl: "",
	participants: [],
	lastAuthor: { login: "octo", avatarUrl: "", bot: false },
	commentCount: 1,
	hasReply: false,
	outdated: false,
	resolved: false,
	code: {
		anchor: {
			path: `src/${HOSTILE}.ts`,
			commit: "a".repeat(40),
			side: "RIGHT",
			line: 3,
			startSide: "RIGHT",
			startLine: 3,
			at: "2026-01-01T00:00:00Z",
		},
		rows: [1, 2, 3, 4, 5, 6, 7].map((n) => ({
			kind: "context" as const,
			oldNo: n,
			newNo: n,
			text: n === 3 ? HOSTILE : `line ${n}`,
			marked: n === 3,
		})),
		source: "clone",
		snapshot: { same: true },
	},
	anchor: null,
	commit: "a".repeat(40),
	subject: "line",
	attention: [],
	yourTurn: false,
	viewerCan: { reply: false, resolve: false, unresolve: false },
	...extra,
});

const info = (over: Partial<PlacementInfo> = {}): PlacementInfo => ({
	placements: null,
	pending: false,
	error: null,
	retry: () => {},
	readId: "r1",
	to: { patchset: 2 },
	moveTo: null,
	openedOn: () => 1,
	...over,
});

function wrap(value: PlacementInfo, children: ReactNode) {
	return (
		<QueryClientProvider client={new QueryClient()}>
			<PlacementProvider value={value}>{children}</PlacementProvider>
		</QueryClientProvider>
	);
}

describe("Not in this comparison", () => {
	it("lists a thread by its original path, file deleted, its code cut to the commented line ±2; text from GitHub and git stays text", () => {
		const t = thread();
		render(
			wrap(
				info(),
				<NotInComparison
					threads={[
						{
							thread: t,
							placement: { kind: "outside", path: t.path, fate: "file-gone" },
						},
					]}
					readId="r1"
					pending={false}
				/>,
			),
		);
		const group = screen.getByTestId("not-in-comparison");
		expect(group.textContent).toContain("Not in this comparison");
		expect(group.textContent).toContain("1 thread");
		expect(group.textContent).toContain(
			"Commented file has been deleted since the review",
		);
		expect(group.textContent).toContain(`src/${HOSTILE}.ts`);
		expect(group.textContent).toContain(HOSTILE);
		expect(screen.getByTestId("original-code-label").textContent).toBe(
			`PS1 · src/${HOSTILE}.ts · line 3`,
		);
		expect(screen.getAllByTestId("original-code-line")).toHaveLength(5);
		// Nothing of it became markup.
		expect(group.querySelector("img[src='x']")).toBeNull();
		expect(group.querySelector("b")).toBeNull();
		expect((window as { pwned?: number }).pwned).toBeUndefined();
	});

	it("spins while the placements are on their way, never an empty group", () => {
		render(
			wrap(
				info({ pending: true }),
				<NotInComparison threads={[]} readId="r1" pending />,
			),
		);
		expect(
			screen.getByRole("status", { name: "Placing threads" }),
		).toBeTruthy();
		expect(screen.queryByTestId("not-in-comparison")).toBeNull();
	});

	it("is nothing at all once the placements say there is nothing outside", () => {
		const { container } = render(
			wrap(
				info(),
				<NotInComparison threads={[]} readId="r1" pending={false} />,
			),
		);
		expect(container.textContent).toBe("");
	});
});

describe("when the placements fail", () => {
	it("lists every thread not shown where it was made, says why, and retries; never an empty group", async () => {
		const t = thread();
		const retry = vi.fn();
		render(
			wrap(
				info({ error: new Error("git failed") }),
				<NotInComparison
					threads={[]}
					readId="r1"
					pending={false}
					failed={{ threads: [t], error: new Error("git failed"), retry }}
				/>,
			),
		);
		const group = screen.getByTestId("placements-failed");
		expect(group.textContent).toContain("Thread places couldn't be computed");
		expect(group.textContent).toContain("git failed");
		expect(group.textContent).toContain("1 thread");
		const row = screen.getByTestId("unplaced-thread");
		expect(row.getAttribute("data-fate")).toBe("unknown");
		expect(row.textContent).toContain(
			"Couldn't work out where this thread is now",
		);
		expect(row.textContent).toContain(`src/${HOSTILE}.ts`);
		screen.getByRole("button", { name: "Retry" }).click();
		expect(retry).toHaveBeenCalledOnce();
		expect(screen.queryByTestId("not-in-comparison")).toBeNull();
	});

	it("lists resolved threads too, as quiet lines after the unresolved ones, counted nowhere; one expands", async () => {
		const user = userEvent.setup();
		const open = thread({ id: "T1", author: "octo" });
		const done = thread({
			id: "T2",
			author: "rev1",
			resolved: true,
			html: "<p>Old remark</p>",
		});
		const { rerender } = render(
			wrap(
				info({ error: new Error("git failed") }),
				<NotInComparison
					threads={[]}
					readId="r1"
					pending={false}
					failed={{
						threads: [done, open],
						error: new Error("git failed"),
						retry: () => {},
					}}
				/>,
			),
		);
		const group = screen.getByTestId("placements-failed");
		expect(group.textContent).toContain("1 thread");
		expect(group.textContent).not.toContain("2 threads");
		const rows = screen.getAllByTestId("unplaced-thread");
		expect(rows.map((r) => r.dataset.thread)).toEqual(["T1", "T2"]);
		const quiet = rows[1] as HTMLElement;
		expect(quiet).toHaveAttribute("data-resolved", "true");
		const line = within(quiet).getByTestId("unplaced-collapsed");
		expect(line.className).toContain("text-muted");
		expect(within(quiet).queryByTestId("unplaced-opener")).toBeNull();
		await user.click(line);
		expect(
			within(
				screen.getAllByTestId("unplaced-thread")[1] as HTMLElement,
			).getByText("Old remark"),
		).toBeTruthy();
		// All resolved: listed, and no badge at all.
		rerender(
			wrap(
				info({ error: new Error("git failed") }),
				<NotInComparison
					threads={[]}
					readId="r1"
					pending={false}
					failed={{
						threads: [done],
						error: new Error("git failed"),
						retry: () => {},
					}}
				/>,
			),
		);
		expect(screen.getAllByTestId("unplaced-thread")).toHaveLength(1);
		expect(screen.getByTestId("placements-failed").textContent).not.toMatch(
			/\d thread/,
		);
	});

	it("a card's chip says its place is unknown, not loading and not placed", () => {
		render(
			wrap(
				info({ error: new Error("git failed") }),
				<PlacementChip thread={thread()} />,
			),
		);
		expect(screen.getByTestId("placement-error").textContent).toContain(
			"place unknown",
		);
		expect(screen.queryByRole("status")).toBeNull();
	});

	it("a thread made on the viewed head, shown at its own line, never reads 'place unknown' (CAR-271)", () => {
		const onHead = thread();
		const { rerender } = render(
			wrap(
				info({ error: new Error("git failed"), viewedHead: onHead.commit }),
				<PlacementChip thread={onHead} />,
			),
		);
		expect(screen.queryByTestId("placement-error")).toBeNull();
		expect(screen.queryByRole("status")).toBeNull();
		// One made on another commit still says so: its place is unknown.
		rerender(
			wrap(
				info({ error: new Error("git failed"), viewedHead: "b".repeat(40) }),
				<PlacementChip thread={onHead} />,
			),
		);
		expect(screen.getByTestId("placement-error").textContent).toContain(
			"place unknown",
		);
		// Shown on the head but made on an earlier patch set's (the since
		// view's earlierPending copy): its place is unknown.
		rerender(
			wrap(
				info({ error: new Error("git failed"), viewedHead: onHead.commit }),
				<PlacementChip thread={{ ...onHead, madeOn: "c".repeat(40) }} />,
			),
		);
		expect(screen.getByTestId("placement-error").textContent).toContain(
			"place unknown",
		);
	});
});

describe("PlacementChip", () => {
	it("a pending one whose answer failed to complete says so, never spinning for good (CAR-8)", () => {
		const t = thread();
		render(
			wrap(
				info({
					placements: new Map([[t.id, { kind: "pending", path: "a.ts" }]]),
					stalled: new Error("git failed"),
				}),
				<PlacementChip thread={t} />,
			),
		);
		expect(screen.getByTestId("placement-error")).toBeTruthy();
		expect(screen.queryByRole("status")).toBeNull();
	});

	it("an old-side thread still waiting for its hunk spins though the answer is in; an unchecked one is flagged (CAR-8)", () => {
		const t = thread();
		const { rerender } = render(
			wrap(
				info({
					pending: false,
					placements: new Map([[t.id, { kind: "pending", path: "a.ts" }]]),
				}),
				<PlacementChip thread={t} />,
			),
		);
		expect(
			screen.getByRole("status", { name: "Placing threads" }),
		).toBeTruthy();
		const anchor = {
			path: "a.ts",
			startSide: "LEFT" as const,
			startLine: 3,
			side: "LEFT" as const,
			line: 3,
		};
		rerender(
			wrap(
				info({
					placements: new Map([
						[t.id, { kind: "placed", anchor, changed: false, unchecked: true }],
					]),
				}),
				<PlacementChip thread={t} />,
			),
		);
		expect(screen.queryByRole("status")).toBeNull();
		expect(screen.getByTestId("placement-unchecked").textContent).toContain(
			"unchecked",
		);
	});

	it("spins in its slot while pending, says changed since, a fate, or nothing", () => {
		const t = thread();
		const { rerender } = render(
			wrap(info({ pending: true }), <PlacementChip thread={t} />),
		);
		expect(
			screen.getByRole("status", { name: "Placing threads" }),
		).toBeTruthy();
		const anchor = {
			path: "a.ts",
			startSide: "RIGHT" as const,
			startLine: 3,
			side: "RIGHT" as const,
			line: 3,
		};
		rerender(
			wrap(
				info({
					placements: new Map([
						[
							t.id,
							{
								kind: "changed",
								anchor,
								old: { side: "RIGHT", startLine: 3, line: 3, text: ["x"] },
								now: ["y"],
							},
						],
					]),
				}),
				<PlacementChip thread={t} />,
			),
		);
		expect(screen.getByTestId("placement-changed").textContent).toContain(
			"changed since",
		);
		// Moved with its block elsewhere in the file (CAR-95 step 3).
		rerender(
			wrap(
				info({
					placements: new Map([
						[
							t.id,
							{
								kind: "changed",
								anchor,
								old: { side: "RIGHT", startLine: 3, line: 3, text: ["x"] },
								now: ["x"],
								inFileMove: true,
							},
						],
					]),
				}),
				<PlacementChip thread={t} />,
			),
		);
		expect(screen.getByTestId("placement-changed").textContent).toContain(
			"moved since",
		);
		rerender(
			wrap(
				info({
					placements: new Map([
						[
							t.id,
							{ kind: "unplaced", fate: "moved", path: "b.ts", nearest: null },
						],
					]),
				}),
				<PlacementChip thread={t} />,
			),
		);
		expect(screen.getByTestId("placement-fate").textContent).toContain(
			"moved?",
		);
		rerender(
			wrap(
				info({
					placements: new Map([
						[t.id, { kind: "placed", anchor, changed: false }],
					]),
				}),
				<PlacementChip thread={t} />,
			),
		);
		expect(screen.queryByTestId("placement-fate")).toBeNull();
		expect(screen.queryByTestId("placement-changed")).toBeNull();
		expect(screen.queryByRole("status")).toBeNull();
		// GitHub's outdated is the card's own badge: no second chip for it.
		const outdated = new Map([
			[
				t.id,
				{
					kind: "unplaced" as const,
					fate: "outdated" as const,
					path: "a.ts",
					nearest: null,
				},
			],
		]);
		rerender(
			wrap(
				info({ placements: outdated }),
				<PlacementChip thread={{ ...t, outdated: true }} />,
			),
		);
		expect(screen.queryByTestId("placement-fate")).toBeNull();
		rerender(
			wrap(
				info({
					placements: new Map([
						[
							t.id,
							{
								kind: "unplaced",
								fate: "untraced",
								path: "a.ts",
								nearest: null,
							},
						],
					]),
				}),
				<PlacementChip thread={t} />,
			),
		);
		expect(screen.getByTestId("placement-fate").textContent).toContain(
			"untraced",
		);
	});
});

/** Each fate's sentence: the open row's title and, resolved, its quiet line. */
const SENTENCES: [Fate | null, string][] = [
	["deleted", "Commented line has been deleted since the review"],
	["rewritten", "Commented line has been rewritten since the review"],
	["outdated", "GitHub marks the commented line outdated"],
	["untraced", "Couldn't trace the commented line here"],
	["reverted", "The commented change has been reverted since the review"],
	[
		"base-changed",
		"The base changed under the commented line since the review",
	],
	["file-gone", "Commented file has been deleted since the review"],
	["base-unknown", "Couldn't find the base the commented old line was on"],
	["check-failed", "Couldn't check the commented old line against GitHub"],
	[null, "Couldn't work out where this thread is now"],
];

describe("ChangedSince", () => {
	/** Carried from line 3 on PS1 to line 9, rewritten: what replaced it is the head's. */
	const changed = {
		kind: "changed" as const,
		anchor: {
			path: `src/${HOSTILE}.ts`,
			startSide: "RIGHT" as const,
			startLine: 9,
			side: "RIGHT" as const,
			line: 9,
		},
		old: { side: "RIGHT" as const, startLine: 3, line: 3, text: [HOSTILE] },
		now: ["the line placed on now"],
	};

	it("shows the code the thread was written on (its own patch set's lines), never the lines it sits on now", async () => {
		render(
			wrap(
				info(),
				inRouter(() => <ChangedSince thread={thread()} placement={changed} />),
			),
		);
		const box = await screen.findByTestId("original-code");
		expect(within(box).getByTestId("original-code-label").textContent).toBe(
			`PS1 · src/${HOSTILE}.ts · line 3`,
		);
		expect(
			within(box)
				.getAllByTestId("original-code-line")
				.map((l) => l.textContent),
		).toEqual([
			expect.stringContaining("line 1"),
			expect.stringContaining("line 2"),
			expect.stringContaining(HOSTILE),
			expect.stringContaining("line 4"),
			expect.stringContaining("line 5"),
		]);
		expect(document.body.textContent).not.toContain("the line placed on now");
		expect(screen.getByTestId("placement-fate-line").textContent).toContain(
			"Line rewritten since PS1",
		);
		expect(document.querySelector("img[src='x']")).toBeNull();
	});

	it("a thread moved with its block says moved, not rewritten", async () => {
		render(
			wrap(
				info(),
				inRouter(() => (
					<ChangedSince
						thread={thread()}
						placement={{ ...changed, inFileMove: true }}
					/>
				)),
			),
		);
		await screen.findByTestId("original-code");
		expect(screen.getByTestId("placement-fate-line").textContent).toContain(
			"Line moved since PS1",
		);
	});

	it("while its code is on its way: the code's frame, never the lines it sits on now", async () => {
		const t = thread();
		const pending = thread({
			code: t.code && { ...t.code, rows: [], source: "pending" },
		});
		render(
			wrap(
				info(),
				inRouter(() => <ChangedSince thread={pending} placement={changed} />),
			),
		);
		expect(await screen.findByTestId("original-code-loading")).toHaveAttribute(
			"aria-busy",
			"true",
		);
		expect(document.body.textContent).not.toContain("the line placed on now");
		expect(screen.queryByTestId("original-code-line")).toBeNull();
	});

	it("with no code of its own (none, or none marked): the commented lines it was written on from the placement, never the ones it sits on now", async () => {
		const t = thread();
		for (const code of [
			null,
			t.code && {
				...t.code,
				rows: t.code.rows.map((r) => ({ ...r, marked: false })),
			},
		]) {
			const { unmount } = render(
				wrap(
					info(),
					inRouter(() => (
						<ChangedSince thread={thread({ code })} placement={changed} />
					)),
				),
			);
			const box = await screen.findByTestId("original-code");
			expect(within(box).getByTestId("original-code-label").textContent).toBe(
				`PS1 · src/${HOSTILE}.ts · line 3`,
			);
			const rows = within(box).getAllByTestId("original-code-line");
			expect(rows.map((l) => l.textContent)).toEqual([
				expect.stringContaining(HOSTILE),
			]);
			expect(rows[0]).toHaveAttribute("data-marked", "true");
			expect(document.body.textContent).not.toContain("the line placed on now");
			expect(document.querySelector("img[src='x']")).toBeNull();
			unmount();
		}
	});

	it("the Overview's card (lines off) shows only the fate line: the card has its own code", async () => {
		render(
			wrap(
				info(),
				inRouter(() => (
					<ChangedSince thread={thread()} placement={changed} lines={false} />
				)),
			),
		);
		await screen.findByTestId("placement-fate-line");
		expect(screen.queryByTestId("original-code")).toBeNull();
		expect(document.body.textContent).not.toContain("the line placed on now");
	});
});

describe("UnplacedRow", () => {
	afterEach(() => vi.unstubAllGlobals());

	it.each(SENTENCES)(
		"its top row says the fate %s in a sentence",
		(fate, sentence) => {
			render(
				wrap(info(), <UnplacedRow thread={thread()} readId="r1" fate={fate} />),
			);
			const top = screen.getByTestId("unplaced-fate");
			expect(top.textContent).toBe(sentence);
			// One line on a phone: truncated, never wrapped.
			expect(top.className).toContain("truncate");
		},
	);

	it.each(SENTENCES)(
		"resolved, its quiet line keeps the fate %s's sentence (CAR-158)",
		(fate, sentence) => {
			render(
				wrap(
					info(),
					<UnplacedRow
						thread={thread({ resolved: true, author: "rev1" })}
						readId="r1"
						fate={fate}
					/>,
				),
			);
			const line = screen.getByTestId("unplaced-collapsed");
			expect(line.textContent).toBe(`${sentence} · rev1`);
			expect(line).toHaveAccessibleName(
				`Resolved thread by rev1: ${sentence}. Expand`,
			);
			// One line on a phone: truncated, never wrapped.
			expect(line.querySelector(".truncate")).toBeTruthy();
		},
	);

	it("its agent handle sits in the row's bottom line, no width kept for it; none without an agent", () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(() => new Promise(() => {})),
		);
		const client = new QueryClient();
		client.setQueryData(overviewQuery.queryKey, {
			writes: "on",
		} as PrOverview);
		client.setQueryData(agentThreadsQuery.queryKey, { threads: [] });
		render(
			<QueryClientProvider client={client}>
				<PlacementProvider value={info()}>
					<UnplacedRow thread={thread()} readId="r1" fate="deleted" />
				</PlacementProvider>
			</QueryClientProvider>,
		);
		const row = screen.getByTestId("unplaced-thread");
		const tab = screen.getByRole("button", { name: "Ask agent" });
		// In the row's last line, never its top line.
		expect(row.lastElementChild?.contains(tab)).toBe(true);
		expect(
			screen
				.getByTestId("unplaced-fate")
				.parentElement?.parentElement?.contains(tab),
		).toBe(false);
		// The row as without an agent: its own padding, no gutter.
		expect(row.className).toContain("p-2");
		expect(row.className).not.toMatch(/\bpr-\d/);
		cleanup();
		// No agent (no writes): no handle.
		render(
			wrap(
				info(),
				<UnplacedRow thread={thread()} readId="r1" fate="deleted" />,
			),
		);
		expect(screen.queryByRole("button", { name: "Ask agent" })).toBeNull();
	});

	it("moved? names where the line may have gone, as text", () => {
		render(
			wrap(
				info(),
				<UnplacedRow
					thread={thread()}
					readId="r1"
					fate="moved"
					movedTo={`lib/${HOSTILE}.ts`}
				/>,
			),
		);
		const top = screen.getByTestId("unplaced-fate");
		expect(top.textContent).toBe(
			`Commented line may have moved to lib/${HOSTILE}.ts`,
		);
		expect(top.querySelector("img")).toBeNull();
	});

	it("resolved, moved? still names where the line may have gone (CAR-158)", () => {
		render(
			wrap(
				info(),
				<UnplacedRow
					thread={thread({ resolved: true, author: "rev1" })}
					readId="r1"
					fate="moved"
					movedTo={`lib/${HOSTILE}.ts`}
				/>,
			),
		);
		const line = screen.getByTestId("unplaced-collapsed");
		expect(line.textContent).toBe(
			`Commented line may have moved to lib/${HOSTILE}.ts · rev1`,
		);
		expect(line).toHaveAccessibleName(
			`Resolved thread by rev1: Commented line may have moved to lib/${HOSTILE}.ts. Expand`,
		);
		expect(line.querySelector("img")).toBeNull();
	});

	it("resolved, its quiet line's whole sentence shows in a tooltip, as the open row's (CAR-158)", async () => {
		const user = userEvent.setup();
		render(
			wrap(
				info(),
				<UnplacedRow
					thread={thread({ resolved: true, author: "rev1" })}
					readId="r1"
					fate="deleted"
				/>,
			),
		);
		await user.tab();
		expect(screen.getByTestId("unplaced-collapsed")).toHaveFocus();
		// Not a description: the button's name already says it.
		expect(screen.getByRole("tooltip", { hidden: true })).toHaveTextContent(
			"Commented line has been deleted since the review",
		);
	});

	it("the original code sits in a titled box: Original Reviewed Change, then where it was", () => {
		render(
			wrap(
				info(),
				<UnplacedRow thread={thread()} readId="r1" fate="deleted" />,
			),
		);
		const box = screen.getByTestId("original-code");
		expect(within(box).getByTestId("original-code-title").textContent).toBe(
			"Original Reviewed Change",
		);
		expect(within(box).getByTestId("original-code-label").textContent).toBe(
			`PS1 · src/${HOSTILE}.ts · line 3`,
		);
		expect(box.className).toContain("border");
	});

	it("the first comment shows at once, sanitized; Show more reveals the replies", async () => {
		const user = userEvent.setup();
		const comment = (id: string, author: string, html: string) => ({
			id,
			author,
			bot: false,
			avatarUrl: "",
			publishedAt: "2026-01-01T00:00:00Z",
			pending: false,
			html,
			body: "",
			text: "",
			editedAt: null,
			viewerCan: { update: false, delete: false },
			deleted: false,
		});
		const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
			const url = new URL(String(input), "http://test");
			const body =
				url.pathname === "/api/comments"
					? {
							threads: [
								{
									threadId: "T1",
									comments: [
										comment("c1", "octo", "<p>Look here</p>"),
										comment("c2", "rev1", "<p>A reply</p>"),
									],
								},
							],
						}
					: null;
			return new Response(JSON.stringify(body ?? {}), {
				status: body ? 200 : 404,
			});
		});
		vi.stubGlobal("fetch", fetchMock);
		render(
			wrap(
				info(),
				<UnplacedRow
					thread={thread({
						author: "octo",
						html: `<p>Look <b>here</b></p>${HOSTILE}`,
						commentCount: 2,
						hasReply: true,
					})}
					readId="r1"
					fate="deleted"
				/>,
			),
		);
		const first = screen.getByTestId("unplaced-opener");
		expect(first.textContent).toContain("octo");
		expect(first.querySelector("time")).not.toBeNull();
		expect(within(first).getByText("here").tagName).toBe("B");
		// GitHub's HTML is sanitized: the handler is gone.
		expect(first.querySelector("img[onerror]")).toBeNull();
		expect((window as { pwned?: number }).pwned).toBeUndefined();
		// The replies wait behind Show more.
		expect(screen.queryByText("A reply")).toBeNull();
		const more = screen.getByRole("button", { name: /^Show more/ });
		expect(more).toHaveAttribute("aria-expanded", "false");
		expect(more.textContent).toContain("1 reply");
		await user.click(more);
		await waitFor(() => expect(screen.getByText("A reply")).toBeTruthy());
		// The opener isn't repeated among them.
		expect(screen.getAllByText("Look")).toHaveLength(1);
		expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute(
			"aria-expanded",
			"true",
		);
	});
});

describe("a resolved unplaced thread", () => {
	it("is one quiet line, after the unresolved ones; a click expands the full row, and Collapse folds it", async () => {
		const user = userEvent.setup();
		const open = thread({ id: "T1", author: "octo" });
		const done = thread({
			id: "T2",
			author: "rev1",
			resolved: true,
			html: "<p>Old remark</p>",
		});
		render(
			wrap(
				info(),
				<NotInComparison
					threads={[
						{
							thread: done,
							placement: { kind: "outside", path: "a.ts", fate: "file-gone" },
						},
						{
							thread: open,
							placement: { kind: "outside", path: "b.ts", fate: "file-gone" },
						},
					]}
					readId="r1"
					pending={false}
				/>,
			),
		);
		const group = screen.getByTestId("not-in-comparison");
		// Counted nowhere: the badge says the unresolved one only.
		expect(group.textContent).toContain("1 thread");
		const rows = screen.getAllByTestId("unplaced-thread");
		expect(rows.map((r) => r.dataset.thread)).toEqual(["T1", "T2"]);
		const quiet = rows[1] as HTMLElement;
		expect(quiet).toHaveAttribute("data-resolved", "true");
		const line = within(quiet).getByTestId("unplaced-collapsed");
		// As the open row: the sentence truncates on its own; who wrote it
		// never shrinks; the path has a line of its own, outside the
		// sentence's truncation, so a phone still shows both (CAR-158).
		const fate = within(line).getByTestId("unplaced-collapsed-fate");
		expect(fate.textContent).toBe(
			"Commented file has been deleted since the review",
		);
		expect(fate.className).toContain("truncate");
		const who = within(line).getByTestId("unplaced-collapsed-who");
		expect(who.textContent).toBe(" · rev1");
		expect(who.className).toContain("shrink-0");
		const path = within(line).getByTestId("unplaced-collapsed-path");
		expect(path.textContent).toBe("a.ts");
		expect(fate.contains(path)).toBe(false);
		expect(path.parentElement?.className).toContain("flex-col");
		// Its name says what it shows, the path too.
		expect(line).toHaveAccessibleName(
			"Resolved thread by rev1: Commented file has been deleted since the review · a.ts. Expand",
		);
		expect(line).toHaveAttribute("aria-expanded", "false");
		expect(line.className).toContain("text-muted");
		// No code, no comment while collapsed.
		expect(within(quiet).queryByTestId("original-code")).toBeNull();
		expect(within(quiet).queryByTestId("unplaced-opener")).toBeNull();
		await user.click(line);
		const full = screen.getAllByTestId("unplaced-thread")[1] as HTMLElement;
		expect(within(full).getByTestId("original-code")).toBeTruthy();
		expect(within(full).getByText("Old remark")).toBeTruthy();
		await user.click(within(full).getByRole("button", { name: "Collapse" }));
		expect(
			within(
				screen.getAllByTestId("unplaced-thread")[1] as HTMLElement,
			).getByTestId("unplaced-collapsed"),
		).toBeTruthy();
	});

	/** Writes on, every thread write recorded (and left on its way). */
	function writing(node: ReactNode) {
		const calls: { path: string; body: unknown }[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn((input: string, init?: RequestInit) => {
				const url = new URL(String(input), "http://crb");
				if (url.pathname.startsWith("/api/threads/")) {
					calls.push({
						path: url.pathname,
						body: JSON.parse(String(init?.body ?? "null")),
					});
				}
				return new Promise(() => {});
			}),
		);
		const client = new QueryClient();
		client.setQueryData(overviewQuery.queryKey, {
			readId: "r1",
			writes: "on",
			pendingReview: null,
		} as unknown as PrOverview);
		render(
			<QueryClientProvider client={client}>
				<PlacementProvider value={info()}>{node}</PlacementProvider>
			</QueryClientProvider>,
		);
		return { calls, user: userEvent.setup() };
	}
	const may = { reply: true, resolve: true, unresolve: true };

	it("unresolves from its quiet line in one click, never expanding it (CAR-525)", async () => {
		const { calls, user } = writing(
			<UnplacedRow
				thread={thread({ id: "T4", resolved: true, viewerCan: may })}
				readId="r1"
				fate="deleted"
			/>,
		);
		const quiet = screen.getByTestId("unplaced-thread");
		await user.click(within(quiet).getByRole("button", { name: "Unresolve" }));
		expect(calls).toEqual([
			{ path: "/api/threads/T4/resolved", body: { resolved: false } },
		]);
		vi.unstubAllGlobals();
	});

	it("an open one resolves from its closed row in one click, before Show more (CAR-525)", async () => {
		const { calls, user } = writing(
			<UnplacedRow
				thread={thread({ id: "T5", viewerCan: may })}
				readId="r1"
				fate="deleted"
			/>,
		);
		// The row is closed: no reply box yet.
		expect(screen.queryByRole("textbox", { name: "Reply" })).toBeNull();
		await user.click(screen.getByRole("button", { name: "Resolve" }));
		expect(calls).toEqual([
			{ path: "/api/threads/T5/resolved", body: { resolved: true } },
		]);
		vi.unstubAllGlobals();
	});

	it("under Not in this comparison: resolves and unresolves in one click each (CAR-525)", async () => {
		const { calls, user } = writing(
			<NotInComparison
				threads={[
					{
						thread: thread({ id: "T7", viewerCan: may }),
						placement: { kind: "outside", path: "a.ts", fate: "file-gone" },
					},
					{
						thread: thread({ id: "T8", resolved: true, viewerCan: may }),
						placement: { kind: "outside", path: "b.ts", fate: "file-gone" },
					},
				]}
				readId="r1"
				pending={false}
			/>,
		);
		const group = screen.getByTestId("not-in-comparison");
		await user.click(within(group).getByRole("button", { name: "Resolve" }));
		await user.click(within(group).getByRole("button", { name: "Unresolve" }));
		expect(calls).toEqual([
			{ path: "/api/threads/T7/resolved", body: { resolved: true } },
			{ path: "/api/threads/T8/resolved", body: { resolved: false } },
		]);
		vi.unstubAllGlobals();
	});

	it("has no Resolve where GitHub says the viewer can't", () => {
		writing(
			<UnplacedRow
				thread={thread({ id: "T6", resolved: true })}
				readId="r1"
				fate="deleted"
			/>,
		);
		expect(screen.queryByRole("button", { name: "Unresolve" })).toBeNull();
		vi.unstubAllGlobals();
	});

	it("unresolving restores the full row at once; resolving collapses it", () => {
		const t = thread({ id: "T3" });
		const { rerender } = render(
			wrap(info(), <UnplacedRow thread={t} readId="r1" fate="deleted" />),
		);
		expect(screen.getByTestId("original-code")).toBeTruthy();
		rerender(
			wrap(
				info(),
				<UnplacedRow
					thread={{ ...t, resolved: true }}
					readId="r1"
					fate="deleted"
				/>,
			),
		);
		expect(screen.getByTestId("unplaced-collapsed").textContent).toContain(
			"Commented line has been deleted since the review",
		);
		expect(screen.queryByTestId("original-code")).toBeNull();
		rerender(
			wrap(info(), <UnplacedRow thread={t} readId="r1" fate="deleted" />),
		);
		expect(screen.queryByTestId("unplaced-collapsed")).toBeNull();
		expect(screen.getByTestId("unplaced-fate").textContent).toBe(
			"Commented line has been deleted since the review",
		);
	});
});

describe("a resolved thread's placement chip", () => {
	it("is muted, never red or yellow: placed so it never vanishes, not to ask for attention", () => {
		const anchor = {
			path: "a.ts",
			startSide: "RIGHT" as const,
			startLine: 3,
			side: "RIGHT" as const,
			line: 3,
		};
		const t = thread({ resolved: true });
		const { rerender } = render(
			wrap(
				info({
					placements: new Map([
						[
							t.id,
							{
								kind: "changed",
								anchor,
								old: { side: "RIGHT", startLine: 3, line: 3, text: ["x"] },
								now: ["y"],
							},
						],
					]),
				}),
				<PlacementChip thread={t} />,
			),
		);
		const tone = (id: string) =>
			(screen.getByTestId(id).querySelector("span") as HTMLElement).className;
		expect(tone("placement-changed")).toContain("text-ink-soft");
		expect(tone("placement-changed")).not.toMatch(/text-(warn|bad)/);
		rerender(
			wrap(
				info({
					placements: new Map([
						[
							t.id,
							{
								kind: "unplaced",
								fate: "deleted",
								path: "a.ts",
								nearest: null,
							},
						],
					]),
				}),
				<PlacementChip thread={t} />,
			),
		);
		expect(tone("placement-fate")).toContain("text-ink-soft");
		expect(tone("placement-fate")).not.toMatch(/text-(warn|bad)/);
	});
});

describe("the per-file unplaced list", () => {
	it("its badge counts unresolved threads only, and is gone when all are resolved", () => {
		const fate = (t: ReviewThread) => ({
			thread: t,
			placement: {
				kind: "unplaced" as const,
				fate: "deleted" as const,
				path: "a.ts",
				nearest: null,
			},
		});
		const open = thread({ id: "U1" });
		const done = thread({ id: "U2", resolved: true });
		const { rerender } = render(
			wrap(
				info(),
				<UnplacedThreads
					fates={[fate(done), fate(open)]}
					readId="r1"
					path="a.ts"
					fileIndex={0}
				/>,
			),
		);
		const list = screen.getByTestId("unplaced-threads");
		expect(list.textContent).toContain("1 unplaced");
		rerender(
			wrap(
				info(),
				<UnplacedThreads
					fates={[fate(done)]}
					readId="r1"
					path="a.ts"
					fileIndex={0}
				/>,
			),
		);
		expect(screen.getByTestId("unplaced-threads").textContent).not.toMatch(
			/unplaced/,
		);
		expect(screen.getByTestId("unplaced-collapsed")).toBeTruthy();
	});
});

describe("NotHereNote (the since view, CAR-255)", () => {
	it("says why the line has no row, apart from the tracer's fates, by the compared patch set", () => {
		expect(notHereText("deleted-before", 2).label).toBe("deleted before PS2");
		// The file unchanged since is a stronger proof of the same: the line
		// was deleted before; only the tooltip adds the file's fact.
		expect(notHereText("unchanged", 2).label).toBe("deleted before PS2");
		expect(notHereText("unchanged", 2).tip).toContain("unchanged since PS2");
		expect(notHereText("unknown", 2).label).toBe("not in this comparison");
		// Never a tracer fate's word.
		for (const why of ["deleted-before", "unchanged", "unknown"] as const) {
			const { label } = notHereText(why, 2);
			expect(label).not.toBe("deleted");
			expect(label).not.toBe("rewritten");
		}
	});

	it("links to the full diff on its base line, the path kept as text", async () => {
		const path = `src/${HOSTILE}.ts`;
		render(
			wrap(
				info(),
				inRouter(() => (
					<NotHereNote
						notHere={{ why: "deleted-before", side: "LEFT", line: 30 }}
						path={path}
						since={1}
						open={{ thread: "PRRT_kwDOtest" }}
					/>
				)),
			),
		);
		const why = await screen.findByTestId("not-here-why");
		expect(why.textContent).toBe("deleted before PS1");
		const link = screen.getByRole("link", { name: "Open in the full diff" });
		const url = new URL(link.getAttribute("href") ?? "", "http://x");
		expect(url.pathname).toBe("/r/01testreview0000000000000a/files");
		expect(url.searchParams.get("from")).toBe("branch");
		expect(url.searchParams.get("side")).toBe("LEFT");
		expect(url.searchParams.get("line")).toBe("30");
		expect(url.searchParams.get("path")).toContain(path);
		// Its card opens there.
		expect(url.searchParams.get("thread")).toBe("PRRT_kwDOtest");
		expect(document.querySelector("img[src='x']")).toBeNull();
	});
});

describe("fullDiffSearch", () => {
	it("keeps the viewed dot only, the base on the branch, and adds the landing", () => {
		expect(
			fullDiffSearch(
				{ ps: 3, from: 2, path: "old.ts", conversation: "x" } as never,
				{ path: "a.ts", line: 30, side: "LEFT", open: { thread: "T" } },
			),
		).toEqual({
			ps: 3,
			from: "branch",
			path: "a.ts",
			line: 30,
			side: "LEFT",
			thread: "T",
		});
		expect(
			fullDiffSearch(
				{ head: "a".repeat(40) },
				{ path: "a.ts", line: 4, side: "RIGHT" },
			),
		).toEqual({
			head: "a".repeat(40),
			from: "branch",
			path: "a.ts",
			line: 4,
			side: "RIGHT",
		});
	});
});

describe("WaitingThreads (CAR-8)", () => {
	it("a spinner each, laid over (no height of its own); an error mark instead once asking again failed", () => {
		const t = thread({ excerpt: "Why line 20?" });
		const { container, rerender } = render(
			wrap(info(), <WaitingThreads waiting={[t]} />),
		);
		expect(screen.getByRole("status", { name: "Placing thread" })).toBeTruthy();
		// In flow it takes no room: showing or hiding it moves nothing.
		expect((container.firstElementChild as HTMLElement).className).toContain(
			"h-0",
		);
		expect(screen.getByTestId("placing-threads").className).toContain(
			"absolute",
		);
		rerender(
			wrap(
				info({ stalled: new Error("git failed") }),
				<WaitingThreads waiting={[t]} />,
			),
		);
		expect(screen.queryByRole("status")).toBeNull();
		expect(screen.getByTestId("placing-thread-error")).toBeTruthy();
	});
});
