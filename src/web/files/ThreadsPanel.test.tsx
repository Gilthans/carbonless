// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileView, PrOverview } from "../../shared/types";
import { conversation, reviewThread } from "../agent/threadAgentFixtures";
import { overviewQuery } from "../api";
import { FileTree, type SidebarTab, type ThreadsCount } from "./FileTree";
import {
	readSidebar,
	SIDEBAR_DEFAULT,
	type SidebarState,
	sidebarKey,
	useSidebarState,
	writeSidebar,
} from "./sidebarState";
import { ShowResolvedToggle, ThreadsPanel } from "./ThreadsPanel";
import {
	agentRows,
	githubRows,
	mergeConversations,
	type PanelRow,
} from "./threadRows";

afterEach(cleanup);
beforeEach(() => localStorage.clear());

const people = githubRows(
	[
		reviewThread({
			id: "old",
			path: "src/deep/dir/old.ts",
			line: 3,
			lastActivityAt: "2026-01-01T00:00:00Z",
			lastAuthor: { login: "rev1", avatarUrl: "", bot: false },
		}),
		reviewThread({
			id: "new",
			path: "new.ts",
			line: null,
			lastActivityAt: "2026-01-09T00:00:00Z",
			lastAuthor: { login: "octo-author", avatarUrl: "", bot: false },
			yourTurn: true,
		}),
		reviewThread({
			id: "done",
			path: "done.ts",
			resolved: true,
			lastActivityAt: "2026-01-10T00:00:00Z",
		}),
	],
	new Map(),
);
const ai = agentRows([conversation({ unread: true })], new Map(), new Map());

function Panel(props: {
	people: PanelRow[] | null;
	ai: PanelRow[] | null;
	onJump?: (row: PanelRow) => void;
	peopleError?: boolean;
	current?: string | null;
	/** The page's client (writes off unless a test sets them). */
	client?: QueryClient;
}) {
	const [state, setState] = useState<SidebarState>(SIDEBAR_DEFAULT);
	const [client] = useState(() => props.client ?? new QueryClient());
	return (
		<QueryClientProvider client={client}>
			<ShowResolvedToggle
				on={state.showResolved}
				onChange={(showResolved) => setState((s) => ({ ...s, showResolved }))}
			/>
			<ThreadsPanel
				people={props.people}
				peopleError={props.peopleError ?? false}
				ai={props.ai}
				aiError={false}
				state={state}
				onState={(c) => setState((s) => ({ ...s, ...c }))}
				current={props.current}
				onJump={props.onJump ?? (() => {})}
			/>
		</QueryClientProvider>
	);
}

const region = (name: string) => screen.getByRole("region", { name });
const rowNames = (name: string) =>
	within(region(name))
		.queryAllByTestId("threads-row")
		.map((r) => r.getAttribute("data-key"));

describe("ThreadsPanel", () => {
	it("each People row resolves its thread in one click, without going to it (CAR-525); AI rows have none", async () => {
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
		const may = { reply: true, resolve: true, unresolve: true };
		const rows = githubRows(
			[
				reviewThread({ id: "open", viewerCan: may }),
				reviewThread({ id: "done", resolved: true, viewerCan: may }),
				reviewThread({
					id: "theirs",
					viewerCan: { reply: true, resolve: false, unresolve: false },
				}),
			],
			new Map(),
		);
		const onJump = vi.fn();
		const user = userEvent.setup();
		render(<Panel people={rows} ai={ai} client={client} onJump={onJump} />);
		const row = (key: string) =>
			within(region("People"))
				.getAllByTestId("threads-row")
				.find((r) => r.dataset.key === key) as HTMLElement;
		await user.click(
			within(row("gh:open")).getByRole("button", { name: "Resolve" }),
		);
		expect(calls).toEqual([
			{ path: "/api/threads/open/resolved", body: { resolved: true } },
		]);
		// The press resolves; it never goes to the thread.
		expect(onJump).not.toHaveBeenCalled();
		expect(
			within(row("gh:theirs")).queryByRole("button", { name: "Resolve" }),
		).toBeNull();
		expect(
			within(region("AI")).queryByRole("button", { name: /Resolve/ }),
		).toBeNull();
		await user.click(screen.getByRole("button", { name: "Show resolved" }));
		await user.click(
			within(row("gh:done")).getByRole("button", { name: "Unresolve" }),
		);
		expect(calls.at(-1)).toEqual({
			path: "/api/threads/done/resolved",
			body: { resolved: false },
		});
		vi.unstubAllGlobals();
	});

	it("lists each region's conversations newest first, resolved ones hidden until the toggle", async () => {
		const user = userEvent.setup();
		render(<Panel people={people} ai={ai} />);
		expect(rowNames("People")).toEqual(["gh:new", "gh:old"]);
		expect(rowNames("AI")).toEqual(["ai:A1"]);
		expect(
			within(region("People")).getByTestId("threads-count"),
		).toHaveProperty("textContent", "2");
		const toggle = screen.getByRole("button", { name: "Show resolved" });
		expect(toggle.getAttribute("aria-pressed")).toBe("false");
		await user.click(toggle);
		expect(toggle.getAttribute("aria-pressed")).toBe("true");
		expect(rowNames("People")).toEqual(["gh:done", "gh:new", "gh:old"]);
		expect(
			within(region("People")).getByTestId("threads-count").textContent,
		).toBe("3");
	});

	it("names each row by where it is, who spoke last and its cues", () => {
		render(<Panel people={people} ai={ai} />);
		const rows = within(region("People")).getAllByRole("button", {
			name: /last by/,
		});
		expect(rows[0]?.getAttribute("aria-label")).toBe(
			"new.ts, last by octo-author, your turn",
		);
		expect(rows[1]?.getAttribute("aria-label")).toBe(
			"src/deep/dir/old.ts:3, last by rev1",
		);
		expect(
			within(region("AI"))
				.getByRole("button", { name: /last by/ })
				.getAttribute("aria-label"),
		).toBe("src/cache.ts:4, last by the agent, new agent message");
		// The date beside each row.
		expect(region("People").querySelectorAll("time[datetime]").length).toBe(2);
	});

	it("each row says what it's about beneath; a bar while it's read, never a blank", () => {
		const rows = githubRows(
			[
				reviewThread({ id: "r", excerpt: "Should this expire?" }),
				reviewThread({
					id: "l",
					loaded: false,
					excerpt: "",
					lastActivityAt: "2026-01-01T00:00:00Z",
				}),
			],
			new Map(),
		);
		render(<Panel people={rows} ai={[]} />);
		const [read, loading] = within(region("People")).getAllByTestId(
			"threads-row",
		);
		expect(
			within(read as HTMLElement).getByTestId("threads-row-blurb").textContent,
		).toBe("Should this expire?");
		expect(
			within(loading as HTMLElement).getByTestId("threads-row-blurb-loading"),
		).toBeTruthy();
		expect(
			within(loading as HTMLElement).queryByTestId("threads-row-blurb"),
		).toBeNull();
	});

	it("a row whose text failed to load says so beneath", () => {
		const rows = githubRows(
			[reviewThread({ id: "f", loaded: false, excerpt: "" })],
			new Map(),
			{ contentFailed: true },
		);
		render(<Panel people={rows} ai={[]} />);
		const failed = within(region("People")).getByTestId(
			"threads-row-blurb-failed",
		);
		expect(failed.textContent).toBe("Couldn't load");
		expect(
			within(region("People")).queryByTestId("threads-row-blurb-loading"),
		).toBeNull();
	});

	it("a row goes to its thread", async () => {
		const user = userEvent.setup();
		const onJump = vi.fn();
		render(<Panel people={people} ai={ai} onJump={onJump} />);
		await user.click(
			within(region("People")).getByRole("button", { name: /^src\/deep/ }),
		);
		expect(onJump).toHaveBeenCalledWith(
			expect.objectContaining({
				key: "gh:old",
				focus: { id: "old" },
			}),
		);
	});

	it("folds a region from its header", async () => {
		const user = userEvent.setup();
		render(<Panel people={people} ai={ai} />);
		const header = within(region("AI")).getByRole("button", { name: "AI, 1" });
		expect(header.getAttribute("aria-expanded")).toBe("true");
		await user.click(header);
		expect(header.getAttribute("aria-expanded")).toBe("false");
		expect(
			within(region("AI")).queryByRole("button", { name: /last by/ }),
		).toBeNull();
		// Its count stays.
		expect(within(region("AI")).getByTestId("threads-count").textContent).toBe(
			"1",
		);
	});

	it("while loading, a region spins: never a 0 or an empty list", () => {
		render(<Panel people={null} ai={null} />);
		for (const name of ["People", "AI"]) {
			const r = region(name);
			expect(r.getAttribute("aria-busy")).toBe("true");
			expect(
				within(r).getByRole("button", { name: `${name}, loading` }),
			).toBeTruthy();
			expect(
				within(r).getByRole("status", { name: `Loading ${name}` }),
			).toBeTruthy();
			expect(within(r).queryByTestId("threads-count")).toBeNull();
			expect(within(r).queryAllByTestId("threads-row")).toEqual([]);
		}
	});

	it("an empty region is its header with 0, nothing more", () => {
		render(<Panel people={[]} ai={[]} />);
		expect(
			within(region("People")).getByTestId("threads-count").textContent,
		).toBe("0");
		expect(region("People").textContent).toBe("People0");
		expect(
			within(region("People")).getByRole("button", { name: "People, 0" }),
		).toBeTruthy();
	});

	it("a failed region says so in its count's place", () => {
		render(<Panel people={null} ai={ai} peopleError />);
		expect(
			within(region("People")).getByRole("img", { name: "Couldn't load" }),
		).toBeTruthy();
		expect(region("People").getAttribute("aria-busy")).toBeNull();
		expect(
			within(region("People")).getByRole("button", {
				name: "People, couldn't load",
			}),
		).toBeTruthy();
	});
});

const files: FileView[] = [
	{
		index: 0,
		path: "src/a.ts",
		status: "modified",
		binary: false,
		submodule: false,
		additions: 1,
		deletions: 1,
		done: false,
		crossedOff: false,
		clusters: [],
	} as unknown as FileView,
];

function Tree(props: { count: ThreadsCount }) {
	const [tab, setTab] = useState<SidebarTab>("files");
	return (
		<FileTree
			files={files}
			unit="lines"
			current={null}
			onSelect={() => {}}
			tabs={{
				tab,
				onTab: setTab,
				count: props.count,
				panel: <p>the panel</p>,
				controls: <button type="button">resolved toggle</button>,
			}}
		/>
	);
}

describe("FileTree's tabs", () => {
	it("switches between Files and Threads, each with its own controls", async () => {
		const user = userEvent.setup();
		render(<Tree count={{ state: "open", n: 3 }} />);
		const tabs = screen.getByRole("tablist", { name: "Sidebar" });
		const filesTab = within(tabs).getByRole("tab", { name: "Files" });
		const threadsTab = within(tabs).getByRole("tab", {
			name: "Threads, 3 open",
		});
		expect(filesTab.getAttribute("aria-selected")).toBe("true");
		expect(screen.getByRole("navigation", { name: "Files" })).toBeTruthy();
		expect(screen.queryByText("resolved toggle")).toBeNull();
		await user.click(threadsTab);
		expect(threadsTab.getAttribute("aria-selected")).toBe("true");
		const panel = screen.getByRole("tabpanel");
		expect(panel.getAttribute("aria-labelledby")).toBe(threadsTab.id);
		expect(within(panel).getByText("the panel")).toBeTruthy();
		expect(screen.queryByRole("navigation", { name: "Files" })).toBeNull();
		expect(screen.getByText("resolved toggle")).toBeTruthy();
		// Arrow keys move between the tabs.
		await user.keyboard("{ArrowLeft}");
		expect(filesTab.getAttribute("aria-selected")).toBe("true");
		expect(document.activeElement).toBe(filesTab);
	});

	it("the Threads tab spins while its count is unknown, never 0", () => {
		render(<Tree count={{ state: "loading" }} />);
		const tab = screen.getByRole("tab", { name: "Threads, loading" });
		expect(within(tab).queryByTestId("threads-open")).toBeNull();
	});

	it("the Threads tab names a region that failed, never a count without it", () => {
		render(<Tree count={{ state: "failed", what: "People" }} />);
		const tab = screen.getByRole("tab", {
			name: "Threads, couldn't load People",
		});
		expect(within(tab).getByTestId("threads-tab-failed")).toBeTruthy();
		expect(within(tab).queryByTestId("threads-open")).toBeNull();
	});
});

describe("the sidebar's state", () => {
	const key = sidebarKey({ owner: "o", repo: "r", number: 7 });

	it("is kept per PR, each field checked", () => {
		expect(readSidebar(key)).toEqual(SIDEBAR_DEFAULT);
		writeSidebar(key, { ...SIDEBAR_DEFAULT, tab: "threads", aiFolded: true });
		expect(readSidebar(key)).toMatchObject({ tab: "threads", aiFolded: true });
		expect(
			readSidebar(sidebarKey({ owner: "o", repo: "r", number: 8 })),
		).toEqual(SIDEBAR_DEFAULT);
		localStorage.setItem(key, '{"tab":"bogus","showResolved":"yes"}');
		expect(readSidebar(key)).toEqual(SIDEBAR_DEFAULT);
		localStorage.setItem(key, "not json");
		expect(readSidebar(key)).toEqual(SIDEBAR_DEFAULT);
	});

	it("the hook stores each change", async () => {
		const user = userEvent.setup();
		function Probe() {
			const [s, set] = useSidebarState(key);
			return (
				<button type="button" onClick={() => set({ tab: "threads" })}>
					{s.tab}
				</button>
			);
		}
		render(<Probe />);
		await user.click(screen.getByRole("button", { name: "files" }));
		expect(screen.getByRole("button", { name: "threads" })).toBeTruthy();
		expect(readSidebar(key).tab).toBe("threads");
	});
});

describe("the current row (j/k)", () => {
	it("is marked current, and no other", () => {
		const { rerender } = render(<Panel people={people} ai={ai} />);
		expect(document.querySelectorAll("[aria-current]")).toHaveLength(0);
		rerender(<Panel people={people} ai={ai} current="gh:old" />);
		const marked = document.querySelectorAll('[aria-current="true"]');
		expect(marked).toHaveLength(1);
		expect(marked[0]?.getAttribute("aria-label")).toMatch(
			/^src\/deep\/dir\/old\.ts:3/,
		);
		rerender(<Panel people={people} ai={ai} current="gh:gone" />);
		expect(document.querySelectorAll("[aria-current]")).toHaveLength(0);
	});
});

describe("a GitHub thread's agent conversations (CAR-641)", () => {
	const on = (
		thread: Parameters<typeof reviewThread>[0],
		...threads: ReturnType<typeof conversation>[]
	) =>
		mergeConversations(
			githubRows([reviewThread(thread)], new Map()),
			agentRows(threads, new Map(), new Map()),
			false,
		);
	const lines = () => screen.getAllByTestId("threads-row-agent");

	it("are lines on its row, named, each opening the thread with it; the rest of the row opens the thread", async () => {
		const user = userEvent.setup();
		const onJump = vi.fn();
		const m = on(
			{},
			conversation({ unread: true }),
			conversation({
				id: "A2",
				at: "2026-11-12T00:00:00Z",
				waiting: true,
				messages: [
					{
						id: "x",
						by: "human",
						at: "2026-11-12T00:00:00Z",
						text: "<img src=x onerror=alert(1)> And `this`?",
					},
				],
			}),
		);
		render(<Panel people={m.people} ai={m.ai} onJump={onJump} />);
		expect(rowNames("People")).toEqual(["gh:RT1"]);
		expect(rowNames("AI")).toEqual([]);
		expect(lines().map((l) => l.getAttribute("aria-label"))).toEqual([
			"Agent conversation: Fixed?, new agent message",
			"Agent conversation: And this?, waiting for the agent",
		]);
		expect(region("People").querySelector("img, button button")).toBeNull();
		const row = screen.getByRole("button", {
			name: "src/cache.ts:4, last by you, waiting for the agent, new agent message",
		});
		await user.click(lines()[1] as HTMLElement);
		expect(onJump).toHaveBeenLastCalledWith(
			expect.objectContaining({
				key: "gh:RT1",
				focus: { id: "RT1", conversation: "A2" },
			}),
		);
		await user.click(row);
		expect(onJump).toHaveBeenLastCalledWith(
			expect.objectContaining({ key: "gh:RT1", focus: { id: "RT1" } }),
		);
	});

	it("on a thread just unresolved its line isn't resolved; a resolved thread with an unread one stays listed, that one's line never dimmed", () => {
		const m = on({}, conversation({ resolved: true }));
		const { rerender } = render(<Panel people={m.people} ai={m.ai} />);
		expect(lines()[0]?.getAttribute("aria-label")).toBe(
			"Agent conversation: Fixed?",
		);
		expect(lines()[0]?.closest('[class*="opacity-60"]')).toBeNull();
		const done = on(
			{ resolved: true },
			conversation({ resolved: true, unread: true }),
			conversation({ id: "A2", at: "2026-11-12T00:00:00Z", resolved: true }),
		);
		rerender(<Panel people={done.people} ai={done.ai} />);
		const dimmed = (l?: HTMLElement) =>
			l?.closest('[class*="opacity-60"]') !== null;
		expect(lines().map(dimmed)).toEqual([false, true]);
		expect(dimmed(screen.getByTestId("threads-row-name"))).toBe(true);
		expect(
			screen.getByRole("button", {
				name: "src/cache.ts:4, last by the agent, new agent message, resolved",
			}),
		).toBeTruthy();
	});

	it("a row current as its AI row stays current on the thread's", () => {
		const m = on({}, conversation());
		render(<Panel people={m.people} ai={m.ai} current="ai:A1" />);
		expect(
			document.querySelector('[aria-current="true"]')?.closest("li")?.dataset
				.key,
		).toBe("gh:RT1");
	});

	it("while they load: the rows show, each saying so, the count a spinner; no 'none'", () => {
		const m = mergeConversations(people, null, true);
		const { rerender } = render(<Panel people={m.people} ai={m.ai} />);
		expect(rowNames("People")).toEqual(["gh:new", "gh:old"]);
		expect(region("People").getAttribute("aria-busy")).toBe("true");
		expect(
			within(region("People")).getByRole("button", { name: "People, loading" }),
		).toBeTruthy();
		expect(within(region("People")).queryByTestId("threads-count")).toBeNull();
		for (const row of within(region("People")).getAllByTestId("threads-row")) {
			expect(row.getAttribute("aria-busy")).toBe("true");
			expect(row.querySelector("[data-spinner]")).toBeTruthy();
			expect(
				within(row).getByRole("button", {
					name: /loading agent conversations$/,
				}),
			).toBeTruthy();
		}
		rerender(<Panel people={people} ai={[]} />);
		expect(region("People").getAttribute("aria-busy")).toBeNull();
		expect(region("People").querySelector("[data-spinner]")).toBeNull();
	});

	it("their arrival keeps the focused row where it is, scrolling the panel by as much as it moved", () => {
		const pending = mergeConversations(people, null, true);
		const { rerender, container } = render(
			<div data-testid="scroller" style={{ overflowY: "auto" }}>
				<Panel people={pending.people} ai={null} />
			</div>,
		);
		const scroller = within(container).getByTestId("scroller");
		Object.defineProperty(scroller, "clientHeight", { value: 100 });
		const row = container.querySelector<HTMLElement>('[data-key="gh:old"]');
		if (!row) throw new Error("no row");
		within(row)
			.getByRole("button", { name: /^src\/deep/ })
			.focus();
		// Each row 20px, each agent line 20px more.
		row.getBoundingClientRect = () => {
			const all = [
				...container.querySelectorAll(
					'[data-testid="threads-row"], [data-testid="threads-row-agent"]',
				),
			];
			return { top: all.indexOf(row) * 20 - scroller.scrollTop } as DOMRect;
		};
		const m = mergeConversations(
			people,
			agentRows(
				[
					conversation({
						anchor: {
							subject: "thread",
							thread: "new",
							path: "new.ts",
							commit: "c0",
						},
					}),
				],
				new Map(),
				new Map(),
			),
			false,
		);
		rerender(
			<div data-testid="scroller" style={{ overflowY: "auto" }}>
				<Panel people={m.people} ai={m.ai} />
			</div>,
		);
		expect(lines()).toHaveLength(1);
		expect(scroller.scrollTop).toBe(20);
	});
});
