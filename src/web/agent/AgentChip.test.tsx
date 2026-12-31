// @vitest-environment jsdom
import {
	QueryClient,
	QueryClientProvider,
	useQuery,
} from "@tanstack/react-query";
import {
	act,
	cleanup,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectLoadingThen, heldJson } from "../../../test/loading";
import {
	AGENT_POLL_MS,
	type AgentStatus,
	type AgentThread,
} from "../../shared/agent";
import { emptyTriage } from "../../shared/triage";
import type { PrOverview, SessionInfo } from "../../shared/types";
import {
	ApiError,
	overviewQuery,
	REVIEW_KEY,
	reviewQuery,
	sessionQuery,
	triageQuery,
} from "../api";
import { CHAPTERS_KEY } from "../chapters/api";
import { ShortcutsProvider } from "../shortcuts";
import {
	AgentChip,
	agentDot,
	agentInk,
	agentTip,
	CHIP_COLUMN,
	chipOpensDrawer,
} from "./AgentChip";
import {
	AGENT_BUSY_POLL_MS,
	agentPollMs,
	agentStatusQuery,
	agentThreadsQuery,
} from "./api";
import {
	closeReviewDrawer,
	openReviewDrawer,
	useReviewDrawerOpen,
} from "./drawerStore";
import { ReviewConversationDrawer } from "./ReviewConversationDrawer";
import {
	closeAgentSetup,
	resetSetupReturnFocus,
	useAgentSetupOpen,
	useAgentSetupTab,
} from "./setupStore";

const status = (more: Partial<AgentStatus> = {}): AgentStatus => ({
	state: "ready",
	configured: true,
	agent: { name: "Claude Agent", version: "0.100.0" },
	since: "2026-11-07T10:00:00Z",
	waiting: 0,
	connected: true,
	...more,
});

/** A session joined through MCP, as the host's overlay shows it. */
const joined = (more: Partial<AgentStatus> = {}): Partial<AgentStatus> => ({
	state: "ready",
	connected: true,
	via: "mcp",
	agent: {
		name: "carbonless · main",
		version: "Claude Code 2.1",
		via: "mcp",
		machine: "devbox",
	},
	joined: {
		name: "carbonless · main",
		machine: "devbox",
		harness: "Claude Code 2.1",
		since: "2026-11-10T10:00:00Z",
	},
	...more,
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	closeAgentSetup();
	closeReviewDrawer();
	resetSetupReturnFocus();
});

/** What the chip's status read holds, as rendered in the same batch as the chip. */
function SeenRev() {
	const s = useQuery({ ...agentStatusQuery, enabled: false }).data;
	return (
		<p data-testid="seen-rev">{`${s?.chaptersRev ?? ""} ${s?.waiting ?? ""}`}</p>
	);
}

/**
 * The status's threadsRev and the threads' revision as rendered: the
 * query's notifications are batched on a timer, so a step waits for this
 * to show it before the next.
 */
function Revisions() {
	const s = useQuery({ ...agentStatusQuery, enabled: false }).data;
	const t = useQuery({ ...agentThreadsQuery, enabled: false }).data;
	return (
		<p data-testid="revisions">{`${s?.threadsRev ?? "-"}|${t?.revision ?? "-"}|`}</p>
	);
}

/** The status's triageRev and the triage's revision as rendered, as Revisions. */
function TriageRevs() {
	const s = useQuery({ ...agentStatusQuery, enabled: false }).data;
	const t = useQuery({ ...triageQuery, enabled: false }).data;
	return (
		<p data-testid="triage-revs">{`says ${s?.triageRev} ${s?.seen}, read ${t?.rev}.`}</p>
	);
}

function DrawerState() {
	return (
		<p data-testid="drawer">{useReviewDrawerOpen() ? "open" : "closed"}</p>
	);
}

/** Shows the chip over `s` (no polls: the test sets the answers). */
function chipOver(
	s: AgentStatus,
	fetchMock = vi.fn(),
	threads?: AgentThread[],
) {
	vi.stubGlobal("fetch", fetchMock);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, enabled: false } },
	});
	client.setQueryData(agentStatusQuery.queryKey, s);
	client.setQueryData(overviewQuery.queryKey, { writes: "on" } as PrOverview);
	if (threads) client.setQueryData(agentThreadsQuery.queryKey, { threads });
	function SetupState() {
		const open = useAgentSetupOpen();
		const tab = useAgentSetupTab();
		return <p data-testid="setup">{open ? tab : "closed"}</p>;
	}
	render(
		<QueryClientProvider client={client}>
			<AgentChip />
			<SetupState />
			<DrawerState />
		</QueryClientProvider>,
	);
	return { client, user: userEvent.setup() };
}

/** The review conversation, with `n` messages (the last an answer). */
const review = (n: number, more: Partial<AgentThread> = {}): AgentThread => ({
	id: "R1",
	anchor: { subject: "review" },
	openedBy: "human",
	at: "2026-11-15T10:00:00Z",
	messages: Array.from({ length: n }, (_, i) => ({
		id: `m${i + 1}`,
		by: i % 2 === 0 ? ("human" as const) : ("ai" as const),
		at: "2026-11-15T10:00:00Z",
		text: `message ${i + 1}`,
	})),
	resolved: false,
	waiting: false,
	unread: false,
	...more,
});

/** A thread on code, never counted on the chip. */
const spanThread = (): AgentThread => ({
	...review(3),
	id: "S1",
	anchor: {
		subject: "thread",
		thread: "RT1",
		path: "src/calc.ts",
		commit: "c0",
	},
});

const face = () => screen.getByTestId("agent-chip-face");

/** The chip's accessible name: both its jobs, then the agent's status. */
const named = (rest: string) => `Review conversation · Your agent: ${rest}`;

describe("the chip's tap", () => {
	it.each<[string, Partial<AgentStatus>, AgentThread[]]>([
		["a spawned agent, ready", { state: "ready", spawned: true }, []],
		[
			"an agent starting",
			{ state: "starting", spawned: true, connected: false },
			[],
		],
		["an agent busy", { state: "busy", waiting: 1 }, []],
		[
			"an agent whose last turn failed, still connected",
			{ state: "error", spawned: true, error: "Rate limited; retry later" },
			[],
		],
		["an agent reconnecting", { state: "reconnecting", connected: false }, []],
		[
			"another server answering",
			{ state: "elsewhere", elsewhere: 4747, connected: false },
			[],
		],
		[
			"spawned, the runner not up yet",
			{ state: "off", spawned: true, agent: undefined, connected: false },
			[],
		],
		[
			"a joined session, nothing configured",
			{ ...joined(), configured: false },
			[],
		],
		[
			"a joined session reconnecting",
			joined({ state: "reconnecting", configured: false }),
			[],
		],
	])("%s: toggles the drawer, never the setup", async (_n, more, threads) => {
		const { user } = chipOver(status(more), vi.fn(), threads);
		const chip = screen.getByTestId("agent-chip");
		expect(chip).toHaveAttribute("aria-controls", "review-conversation");
		expect(chip).toHaveAttribute("aria-expanded", "false");
		expect(screen.getByTestId("drawer")).toHaveTextContent("closed");
		await user.click(chip);
		expect(screen.getByTestId("drawer")).toHaveTextContent("open");
		expect(chip).toHaveAttribute("aria-expanded", "true");
		expect(screen.getByTestId("setup")).toHaveTextContent("closed");
		await user.click(chip);
		expect(screen.getByTestId("drawer")).toHaveTextContent("closed");
		expect(chip).toHaveAttribute("aria-expanded", "false");
	});

	it.each<[string, Partial<AgentStatus>]>([
		[
			"an agent configured, none spawned or joined",
			{ state: "off", agent: undefined, connected: false },
		],
		[
			"an agent that crashed",
			{
				state: "error",
				spawned: true,
				error: "exited with code 70",
				connected: false,
			},
		],
		[
			"an agent with an error, not connected",
			{ state: "ready", error: "the agent exited", connected: false },
		],
		[
			"spawned, nothing configured",
			{
				state: "off",
				configured: false,
				spawned: true,
				agent: undefined,
				connected: false,
			},
		],
	])(
		"no agent connected, %s: opens the drawer with the agent setup over it; the setup closed, the drawer stays",
		async (_n, more) => {
			const { user } = chipOver(status(more), vi.fn(), [
				review(2, { unread: true }),
			]);
			const chip = screen.getByTestId("agent-chip");
			expect(chip).toHaveAttribute("aria-expanded", "false");
			expect(chip).toHaveAttribute("aria-controls", "review-conversation");
			expect(face().className).not.toContain("bg-agent");
			await user.click(chip);
			expect(screen.getByTestId("setup")).not.toHaveTextContent("closed");
			expect(screen.getByTestId("drawer")).toHaveTextContent("open");
			expect(chip).toHaveAttribute("aria-expanded", "true");
			act(() => closeAgentSetup());
			expect(screen.getByTestId("setup")).toHaveTextContent("closed");
			expect(screen.getByTestId("drawer")).toHaveTextContent("open");
			// Open: the chip closes it, no setup.
			await user.click(chip);
			expect(screen.getByTestId("drawer")).toHaveTextContent("closed");
			expect(screen.getByTestId("setup")).toHaveTextContent("closed");
		},
	);

	const left = {
		name: "old session",
		machine: "devbox",
		why: "detached" as const,
		at: "2026-11-10T09:00:00Z",
	};
	it.each<[string, AgentStatus | undefined, boolean]>([
		["no status", undefined, false],
		["off, configured", status({ state: "off", connected: false }), false],
		[
			"off, configured, spawned",
			status({ state: "off", spawned: true, connected: false }),
			true,
		],
		[
			"off, nothing configured, spawned",
			status({
				state: "off",
				configured: false,
				spawned: true,
				connected: false,
			}),
			false,
		],
		["starting", status({ state: "starting", connected: false }), true],
		["ready, connected", status(), true],
		["ready, not connected", status({ connected: false }), false],
		["busy", status({ state: "busy" }), true],
		["reconnecting", status({ state: "reconnecting", connected: false }), true],
		[
			"elsewhere",
			status({ state: "elsewhere", elsewhere: 4747, connected: false }),
			true,
		],
		[
			"elsewhere with an error",
			status({
				state: "elsewhere",
				elsewhere: 4747,
				error: "boom",
				connected: false,
			}),
			false,
		],
		["error, connected (a failed turn)", status({ state: "error" }), true],
		[
			"error, not connected (crashed)",
			status({ state: "error", connected: false }),
			false,
		],
		[
			"an error, not connected",
			status({ error: "boom", connected: false }),
			false,
		],
		["joined", status(joined({ configured: false })), true],
		// Away (its watcher lost, CAR-495): the setup over it, on Invite's rejoin view.
		["joined, away", status(joined({ state: "away" })), false],
		["joined, a session left before", status(joined({ left })), true],
		[
			"a session left, none joined",
			status({ state: "off", connected: false, left }),
			false,
		],
		[
			"a session asking to join, none joined",
			status({
				state: "off",
				connected: false,
				joinRequest: {
					name: "s",
					machine: "devbox",
					id: "j1",
					at: "2026-11-10T09:00:00Z",
				},
			}),
			false,
		],
	])("chipOpensDrawer, %s: %s", (_n, s, drawer) => {
		expect(chipOpensDrawer(s)).toBe(drawer);
	});

	it.each<[string, AgentThread[]]>([
		["no conversation", [spanThread()]],
		["a review conversation already there", [review(2, { unread: true })]],
	])(
		"nothing set up, %s: opens the drawer and the agent setup over it",
		async (_n, threads) => {
			const { user } = chipOver(
				status({
					state: "off",
					configured: false,
					agent: undefined,
					connected: false,
				}),
				vi.fn(),
				threads,
			);
			const chip = screen.getByTestId("agent-chip");
			expect(chip).toHaveAttribute("aria-expanded", "false");
			await user.click(chip);
			expect(screen.getByTestId("setup")).not.toHaveTextContent("closed");
			expect(screen.getByTestId("drawer")).toHaveTextContent("open");
		},
	);

	it.each<[string, AgentStatus, string]>([
		["an agent ready", status(), "closed"],
		[
			"nothing set up",
			status({
				state: "off",
				configured: false,
				agent: undefined,
				connected: false,
			}),
			"invite",
		],
		[
			"an agent configured, none spawned",
			status({ state: "off", connected: false }),
			"invite",
		],
		[
			"an agent that crashed",
			status({ state: "error", spawned: true, connected: false }),
			"invite",
		],
	])(
		"tapped before the first status read, %s: nothing while it is read, then the drawer, the setup over it with no agent connected",
		async (_n, answer, setup) => {
			const held = heldJson();
			vi.stubGlobal(
				"fetch",
				vi.fn(async (input: string) =>
					String(input).includes("agent/threads")
						? new Response(JSON.stringify({ threads: [] }))
						: held.response,
				),
			);
			const client = new QueryClient({
				defaultOptions: { queries: { retry: false } },
			});
			client.setQueryData(overviewQuery.queryKey, {
				writes: "on",
			} as PrOverview);
			client.setQueryData(agentThreadsQuery.queryKey, { threads: [] });
			function SetupState() {
				const open = useAgentSetupOpen();
				const tab = useAgentSetupTab();
				return <p data-testid="setup">{open ? tab : "closed"}</p>;
			}
			render(
				<QueryClientProvider client={client}>
					<AgentChip />
					<SetupState />
					<DrawerState />
				</QueryClientProvider>,
			);
			const user = userEvent.setup();
			const chip = screen.getByTestId("agent-chip");
			expect(chip).toHaveAttribute("aria-busy", "true");
			// Every state seen: the drawer never shows without the setup it opens with.
			const seen = new Set<string>();
			const watch = new MutationObserver(() =>
				seen.add(
					`${screen.getByTestId("drawer").textContent}|${screen.getByTestId("setup").textContent}`,
				),
			);
			for (const id of ["drawer", "setup"]) {
				watch.observe(screen.getByTestId(id), {
					childList: true,
					characterData: true,
					subtree: true,
				});
			}
			await user.click(chip);
			// Held: neither opens before the status says which.
			expect(screen.getByTestId("setup")).toHaveTextContent("closed");
			expect(screen.getByTestId("drawer")).toHaveTextContent("closed");
			expect(chip).not.toHaveAttribute("aria-expanded");
			await act(async () => held.release(answer));
			await waitFor(() =>
				expect(screen.getByTestId("setup")).toHaveTextContent(setup),
			);
			await waitFor(() =>
				expect(screen.getByTestId("drawer")).toHaveTextContent("open"),
			);
			watch.disconnect();
			if (setup !== "closed") expect(seen.has("open|closed")).toBe(false);
		},
	);

	/** The chip with its first status read held. */
	function heldChip() {
		const held = heldJson();
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: string) =>
				String(input).includes("agent/threads")
					? new Response(JSON.stringify({ threads: [] }))
					: held.response,
			),
		);
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		client.setQueryData(overviewQuery.queryKey, { writes: "on" } as PrOverview);
		client.setQueryData(agentThreadsQuery.queryKey, { threads: [] });
		function SetupState() {
			return (
				<p data-testid="setup">{useAgentSetupOpen() ? "open" : "closed"}</p>
			);
		}
		render(
			<QueryClientProvider client={client}>
				<AgentChip />
				<SetupState />
				<DrawerState />
			</QueryClientProvider>,
		);
		return { held, client, user: userEvent.setup() };
	}

	it.each<[string, AgentStatus]>([
		["an agent ready", status()],
		[
			"nothing set up",
			status({
				state: "off",
				configured: false,
				agent: undefined,
				connected: false,
			}),
		],
		[
			"an agent configured, none spawned",
			status({ state: "off", connected: false }),
		],
		[
			"an agent that crashed",
			status({ state: "error", spawned: true, connected: false }),
		],
	])(
		"tapped twice while the status is read, %s: the second cancels the first, nothing opens",
		async (_n, answer) => {
			const { held, user } = heldChip();
			const chip = screen.getByTestId("agent-chip");
			await user.click(chip);
			await user.click(chip);
			await act(async () => held.release(answer));
			await waitFor(() => expect(chip).not.toHaveAttribute("aria-busy"));
			expect(screen.getByTestId("drawer")).toHaveTextContent("closed");
			expect(screen.getByTestId("setup")).toHaveTextContent("closed");
		},
	);

	it("Shift+A before the first status read, nothing set up: held like a tap, then the drawer and the setup over it", async () => {
		const held = heldJson();
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: string) =>
				String(input).includes("agent/threads")
					? new Response(JSON.stringify({ threads: [review(2)] }))
					: held.response,
			),
		);
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		client.setQueryData(overviewQuery.queryKey, { writes: "on" } as PrOverview);
		client.setQueryData(agentThreadsQuery.queryKey, { threads: [review(2)] });
		function SetupState() {
			return (
				<p data-testid="setup">{useAgentSetupOpen() ? "open" : "closed"}</p>
			);
		}
		render(
			<QueryClientProvider client={client}>
				<ShortcutsProvider>
					<AgentChip />
					<ReviewConversationDrawer />
					<SetupState />
					<DrawerState />
				</ShortcutsProvider>
			</QueryClientProvider>,
		);
		const user = userEvent.setup();
		await user.keyboard("{Shift>}A{/Shift}");
		expect(screen.getByTestId("drawer")).toHaveTextContent("closed");
		expect(screen.getByTestId("setup")).toHaveTextContent("closed");
		await act(async () =>
			held.release(
				status({
					state: "off",
					configured: false,
					agent: undefined,
					connected: false,
				}),
			),
		);
		await waitFor(() =>
			expect(screen.getByTestId("setup")).toHaveTextContent("open"),
		);
		expect(screen.getByTestId("drawer")).toHaveTextContent("open");
	});

	it("open while the joined session leaves: still pressed, the tap closes it, no setup; the next opens both", async () => {
		const { client, user } = chipOver(status(joined({ configured: false })));
		const chip = screen.getByTestId("agent-chip");
		await user.click(chip);
		expect(screen.getByTestId("drawer")).toHaveTextContent("open");
		act(() =>
			client.setQueryData(
				agentStatusQuery.queryKey,
				status({
					state: "off",
					configured: false,
					agent: undefined,
					connected: false,
				}),
			),
		);
		await waitFor(() => expect(chip).toHaveAttribute("data-state", "off"));
		expect(chip).toHaveAttribute("aria-expanded", "true");
		expect(chip).toHaveAttribute("aria-controls", "review-conversation");
		expect(face().className).toContain("bg-agent");
		await user.click(chip);
		expect(screen.getByTestId("drawer")).toHaveTextContent("closed");
		expect(screen.getByTestId("setup")).toHaveTextContent("closed");
		// Closed, with no agent: the next tap opens it with the setup over it.
		expect(chip).toHaveAttribute("aria-expanded", "false");
		await user.click(chip);
		expect(screen.getByTestId("setup")).not.toHaveTextContent("closed");
		expect(screen.getByTestId("drawer")).toHaveTextContent("open");
	});

	it("an early tap is replayed as an open: a drawer opened meanwhile stays open", async () => {
		const { held } = heldChip();
		await userEvent.click(screen.getByTestId("agent-chip"));
		act(() => openReviewDrawer());
		await act(async () => held.release(status()));
		await waitFor(() =>
			expect(screen.getByTestId("agent-chip")).not.toHaveAttribute("aria-busy"),
		);
		expect(screen.getByTestId("drawer")).toHaveTextContent("open");
		expect(screen.getByTestId("setup")).toHaveTextContent("closed");
	});

	it("an early tap, then the chip leaves (another review): nothing opens later", async () => {
		const { held } = heldChip();
		await userEvent.click(screen.getByTestId("agent-chip"));
		cleanup();
		const { held: again } = heldChip();
		held.release(status());
		await act(async () =>
			again.release(
				status({
					state: "off",
					configured: false,
					agent: undefined,
					connected: false,
				}),
			),
		);
		await waitFor(() =>
			expect(screen.getByTestId("agent-chip")).not.toHaveAttribute("aria-busy"),
		);
		expect(screen.getByTestId("setup")).toHaveTextContent("closed");
		expect(screen.getByTestId("drawer")).toHaveTextContent("closed");
	});

	it("an early tap, then a failed status read: a later read opens no setup", async () => {
		const { held, client } = heldChip();
		await userEvent.click(screen.getByTestId("agent-chip"));
		await act(async () => held.release({ error: "down" }, 500));
		await waitFor(() =>
			expect(screen.getByTestId("agent-chip")).not.toHaveAttribute("aria-busy"),
		);
		// A later poll says nothing is set up: the tap is long spent.
		await act(async () =>
			client.setQueryData(
				agentStatusQuery.queryKey,
				status({
					state: "off",
					configured: false,
					agent: undefined,
					connected: false,
				}),
			),
		);
		await waitFor(() =>
			expect(screen.getByTestId("agent-chip")).toHaveAttribute(
				"data-state",
				"off",
			),
		);
		expect(screen.getByTestId("setup")).toHaveTextContent("closed");
	});

	it("pressed while the drawer is open: the agent wash inside agent-edge", async () => {
		const { user } = chipOver(status(), vi.fn(), []);
		expect(face().className).toContain("border-line-strong");
		expect(face().className).toContain("bg-raised");
		expect(face().className).not.toContain("bg-agent");
		await user.click(screen.getByTestId("agent-chip"));
		expect(face().className).toContain("border-agent-edge");
		expect(face().className).toContain("bg-agent");
		expect(face().className).not.toContain("bg-raised");
		// Closed from elsewhere (the drawer's ×): not pressed.
		act(() => closeReviewDrawer());
		expect(face().className).not.toContain("bg-agent");
		expect(screen.getByTestId("agent-chip")).toHaveAttribute(
			"aria-expanded",
			"false",
		);
	});

	it("every face not pressed highlights on hover, a joined session's too", async () => {
		chipOver(status(), vi.fn(), []);
		expect(face().className).toContain("group-hover:bg-overlay");
		cleanup();
		const { user } = chipOver(status(joined()), vi.fn(), []);
		expect(face().className).toContain("border-agent-edge");
		expect(face().className).toContain("group-hover:bg-overlay");
		// Pressed keeps its wash.
		await user.click(screen.getByTestId("agent-chip"));
		expect(face().className).not.toContain("group-hover:bg-overlay");
	});

	it("the face is 32px in a 40px tap target", () => {
		chipOver(status(), vi.fn(), []);
		expect(screen.getByTestId("agent-chip").className).toContain("h-10 w-10");
		expect(face().className).toContain("h-8 w-8");
	});
});

describe("the chip's unread count", () => {
	it("no badge without a conversation, an empty one, or one all seen: never the total", () => {
		chipOver(status(), vi.fn(), [{ ...spanThread(), unread: true }]);
		expect(screen.queryByTestId("agent-chip-count")).toBeNull();
		expect(screen.getByTestId("agent-chip")).toHaveAccessibleName(
			named("Claude Agent 0.100.0"),
		);
		cleanup();
		chipOver(status(), vi.fn(), [review(0)]);
		expect(screen.queryByTestId("agent-chip-count")).toBeNull();
		expect(screen.getByTestId("agent-chip")).not.toHaveTextContent("0");
		cleanup();
		// Six messages, all seen: nothing.
		chipOver(status(), vi.fn(), [review(6, { seenUpTo: "m6" })]);
		expect(screen.queryByTestId("agent-chip-count")).toBeNull();
		expect(screen.getByTestId("agent-chip")).toHaveAccessibleName(
			named("Claude Agent 0.100.0"),
		);
		expect(screen.queryByTestId("agent-chip-unread")).toBeNull();
	});

	it("the unseen answers' number on the lower right; code threads aren't counted", () => {
		// m1–m6, answers m2, m4, m6; seen up to m2: two unseen answers.
		chipOver(status(), vi.fn(), [
			{ ...spanThread(), unread: true },
			review(6, { unread: true, seenUpTo: "m2" }),
		]);
		const badge = screen.getByTestId("agent-chip-count");
		expect(badge).toHaveTextContent(/^2$/);
		expect(badge.className).toContain("-bottom-");
		expect(badge.className).toContain("-right-");
		expect(badge.className).toContain("bg-agent");
		expect(badge.className).toContain("text-agent-ink");
		expect(badge.className).toContain("border-agent-edge");
		expect(screen.getByTestId("agent-chip")).toHaveAccessibleName(
			named("Claude Agent 0.100.0 · 2 unread"),
		);
		// No separate dot: the number says unread.
		expect(screen.queryByTestId("agent-chip-unread")).toBeNull();
	});

	it("seen: the number goes", async () => {
		const { client } = chipOver(status(), vi.fn(), [
			review(4, { unread: true }),
		]);
		expect(screen.getByTestId("agent-chip-count")).toHaveTextContent(/^2$/);
		act(() =>
			client.setQueryData(agentThreadsQuery.queryKey, {
				threads: [review(4, { unread: false, seenUpTo: "m4" })],
			}),
		);
		await waitFor(() =>
			expect(screen.queryByTestId("agent-chip-count")).toBeNull(),
		);
		expect(screen.getByTestId("agent-chip")).toHaveAccessibleName(
			named("Claude Agent 0.100.0"),
		);
	});

	it("a joined session: the plug alone with nothing unread, inside the badge before the number with some", () => {
		chipOver(status(joined()), vi.fn(), [review(3)]);
		expect(screen.getByTestId("agent-chip-plug")).toBeInTheDocument();
		expect(screen.queryByTestId("agent-chip-count")).toBeNull();
		cleanup();
		chipOver(status(joined()), vi.fn(), [review(4, { unread: true })]);
		const badge = screen.getByTestId("agent-chip-count");
		expect(badge).toHaveTextContent(/^2$/);
		const plug = within(badge).getByTestId("agent-chip-plug");
		// Before the number.
		expect(badge.firstElementChild).toBe(plug);
		expect(screen.getAllByTestId("agent-chip-plug")).toHaveLength(1);
	});

	it("while the agent threads are read: no badge and no 0; then the unread count", async () => {
		const held = heldJson();
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => {
				if (url.endsWith("/agent/threads")) return held.response;
				throw new Error(`unexpected ${url}`);
			}),
		);
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		client.setQueryData(agentStatusQuery.queryKey, status());
		client.setQueryData(overviewQuery.queryKey, { writes: "on" } as PrOverview);
		render(
			<QueryClientProvider client={client}>
				<AgentChip />
			</QueryClientProvider>,
		);
		const chip = screen.getByTestId("agent-chip");
		await waitFor(() =>
			expect(client.isFetching({ queryKey: agentThreadsQuery.queryKey })).toBe(
				1,
			),
		);
		expect(screen.queryByTestId("agent-chip-count")).toBeNull();
		expect(chip).not.toHaveTextContent("0");
		expect(chip).toHaveAccessibleName(named("Claude Agent 0.100.0"));
		held.release({ threads: [review(2, { unread: true })] });
		await waitFor(() =>
			expect(screen.getByTestId("agent-chip-count")).toHaveTextContent("1"),
		);
	});
});

describe("the chip without an agent host (as of a cutoff, another reviewer's view)", () => {
	it("as of a cutoff: no chip to tap, the drawer never opens, nothing asked", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false, enabled: false } },
		});
		client.setQueryData(agentStatusQuery.queryKey, status());
		client.setQueryData(overviewQuery.queryKey, { writes: "on" } as PrOverview);
		client.setQueryData(agentThreadsQuery.queryKey, { threads: [review(2)] });
		render(
			<QueryClientProvider client={client}>
				<span data-testid="column" className={CHIP_COLUMN}>
					<AgentChip asOf />
				</span>
				<DrawerState />
			</QueryClientProvider>,
		);
		// The column keeps its 40px, empty.
		expect(screen.getByTestId("column").className).toContain("w-10");
		expect(screen.queryByTestId("agent-chip")).toBeNull();
		await userEvent.setup().click(screen.getByTestId("column"));
		expect(screen.getByTestId("drawer")).toHaveTextContent("closed");
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe("the chip with a joined session", () => {
	it("a session's name with markup shows as text", () => {
		const name = '<img src=x onerror="alert(1)">';
		chipOver(
			status(
				joined({
					agent: { name, version: "", via: "mcp", machine: "m" },
					joined: { name, machine: "m", since: "2026-11-10T10:00:00Z" },
				}),
			),
		);
		const chip = screen.getByTestId("agent-chip");
		expect(chip.querySelector("img")).toBeNull();
		// The name is in the tooltip and the accessible name, as text.
		expect(chip).toHaveAccessibleName(named(`${name} · listening`));
	});
});

describe("the agent chip", () => {
	it.each<[string, Partial<AgentStatus>, string, string]>([
		[
			"off",
			{ state: "off", configured: false, agent: undefined, connected: false },
			"bg-unreviewed",
			"No agent · set one up",
		],
		[
			"starting",
			{ state: "starting" },
			"bg-warn",
			"Claude Agent 0.100.0 · starting",
		],
		["ready", {}, "bg-ok", "Claude Agent 0.100.0"],
		[
			"busy",
			{ state: "busy", waiting: 1 },
			"bg-warn",
			"Claude Agent 0.100.0 · answering 1 thread",
		],
		[
			"error",
			{ state: "error", error: "exited with code 70: boom" },
			"bg-bad",
			"exited with code 70: boom",
		],
		[
			"spawned, the runner not up yet",
			{ state: "off", spawned: true, agent: undefined },
			"bg-warn",
			"Starting",
		],
		[
			"spawned with no agent configured",
			{ state: "off", spawned: true, configured: false, agent: undefined },
			"bg-bad",
			"No agent configured",
		],
		[
			"a bad config",
			{ state: "off", configured: false, error: "agent.command: not a string" },
			"bg-bad",
			"agent.command: not a string",
		],
		[
			"reconnecting (an ACP name)",
			{ state: "reconnecting" },
			"bg-warn",
			"Claude Agent 0.100.0 · reconnecting",
		],
		[
			"a joined session listening",
			joined(),
			"bg-ok",
			"carbonless · main · listening",
		],
		[
			"a joined session answering",
			joined({ state: "busy" }),
			"bg-warn",
			"carbonless · main · answering",
		],
		[
			"a joined session reconnecting",
			joined({ state: "reconnecting" }),
			"bg-warn",
			"carbonless · main · reconnecting",
		],
		[
			"a joined session away, no last contact known",
			joined({ state: "away" }),
			"bg-warn",
			"carbonless · main · away",
		],
		[
			"off, with a config",
			{ state: "off", agent: undefined },
			"bg-unreviewed",
			"No agent · spawn or invite",
		],
		[
			"elsewhere",
			{ state: "elsewhere", elsewhere: 4748 },
			"bg-unreviewed",
			"answered by the server on :4748",
		],
	])("%s", (_name, more, dot, tip) => {
		expect(agentDot(status(more))).toBe(dot);
		// The chip's icon takes the dot's colour, as text.
		expect(agentInk(status(more))).toBe(dot.replace("bg-", "text-"));
		expect(agentTip(status(more))).toBe(tip);
	});

	it("a joined session away says since when, relative", () => {
		const now = Date.parse("2026-12-07T12:00:00Z");
		const s = status(joined({ state: "away", seen: "2026-12-07T11:48:00Z" }));
		expect(agentTip(s, now)).toBe("carbonless · main · away · 12 minutes ago");
		expect(agentDot(s)).toBe("bg-warn");
	});

	it("is not there without an agent (--viewer, --as-of), and asks nothing", () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const client = new QueryClient();
		client.setQueryData(overviewQuery.queryKey, {
			writes: "viewer",
		} as PrOverview);
		render(
			<QueryClientProvider client={client}>
				<AgentChip />
			</QueryClientProvider>,
		);
		expect(screen.queryByTestId("agent-chip")).toBeNull();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("its first read shows a spinner in the icon's place, never the icon; then the icon in the status's colour", async () => {
		const held = heldJson();
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => {
				if (url.endsWith("/agent")) return held.response;
				throw new Error(`unexpected ${url}`);
			}),
		);
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		client.setQueryData(overviewQuery.queryKey, {
			writes: "on",
		} as PrOverview);
		render(
			<QueryClientProvider client={client}>
				<AgentChip />
			</QueryClientProvider>,
		);
		await expectLoadingThen({
			loading: () => screen.queryByTestId("agent-chip-loading"),
			empty: [() => screen.queryByTestId("agent-chip-icon")],
			release: () => held.release(status()),
			result: () => screen.queryByTestId("agent-chip-icon"),
		});
		expect(screen.getByTestId("agent-chip-icon").className).toContain(
			"text-ok",
		);
		// The icon alone: the name only in the tooltip and the name.
		expect(screen.getByTestId("agent-chip")).not.toHaveTextContent(
			"Claude Agent",
		);
		expect(screen.getByTestId("agent-chip")).not.toHaveAttribute("aria-busy");
	});

	it("keeps its place, spinning, until the overview says whether there is an agent; none as of a cutoff", () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const client = new QueryClient();
		const view = render(
			<QueryClientProvider client={client}>
				<AgentChip />
			</QueryClientProvider>,
		);
		const pending = screen.getByTestId("agent-chip-pending");
		expect(pending).toHaveAttribute("aria-hidden", "true");
		expect(pending).toHaveAttribute("data-chip-space");
		expect(screen.queryByTestId("agent-chip")).toBeNull();
		expect(fetchMock).not.toHaveBeenCalled();
		view.rerender(
			<QueryClientProvider client={client}>
				<AgentChip asOf />
			</QueryClientProvider>,
		);
		expect(screen.queryByTestId("agent-chip-pending")).toBeNull();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("reads the threads again when the status moves, not on a routine poll", async () => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false, enabled: false } },
		});
		client.setQueryData(agentStatusQuery.queryKey, status());
		client.setQueryData(overviewQuery.queryKey, {
			writes: "on",
		} as PrOverview);
		const invalidate = vi.spyOn(client, "invalidateQueries");
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(JSON.stringify(status()))),
		);
		render(
			<QueryClientProvider client={client}>
				<AgentChip />
			</QueryClientProvider>,
		);
		const chip = screen.getByTestId("agent-chip");
		expect(chip).toHaveAccessibleName(named("Claude Agent 0.100.0"));
		expect(chip).not.toHaveAttribute("aria-busy");
		// The same answer again: nothing.
		await act(async () =>
			client.setQueryData(agentStatusQuery.queryKey, status()),
		);
		expect(invalidate).not.toHaveBeenCalled();
		// The query's notifications are batched on a timer: each step waits
		// for the chip to show it.
		const set = async (s: AgentStatus) => {
			await act(async () => client.setQueryData(agentStatusQuery.queryKey, s));
			await waitFor(() => expect(chip).toHaveAttribute("data-state", s.state));
		};
		await set(
			status({
				state: "busy",
				answering: { thread: "T1", text: "a", activity: [] },
			}),
		);
		await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(1));
		// More text on the same turn: nothing more.
		await set(
			status({
				state: "busy",
				answering: { thread: "T1", text: "ab", activity: [] },
			}),
		);
		await set(status());
		await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(2));
		// A whole turn between two polls: ready again, but since it moved.
		await set(status({ since: "2026-11-07T10:05:00Z" }));
		await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(3));
		expect(invalidate).toHaveBeenCalledWith({
			queryKey: agentThreadsQuery.queryKey,
			exact: true,
		});
	});

	it("a new layoutRev invalidates the review query", async () => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false, enabled: false } },
		});
		client.setQueryData(agentStatusQuery.queryKey, status());
		client.setQueryData(overviewQuery.queryKey, {
			writes: "on",
		} as PrOverview);
		const invalidate = vi.spyOn(client, "invalidateQueries");
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(JSON.stringify(status()))),
		);
		render(
			<QueryClientProvider client={client}>
				<AgentChip />
			</QueryClientProvider>,
		);
		const chip = screen.getByTestId("agent-chip");
		const reviewRead = () =>
			invalidate.mock.calls.filter(
				([f]) => JSON.stringify(f?.queryKey) === JSON.stringify(REVIEW_KEY),
			).length;
		// The routine poll, no edit yet: nothing.
		await act(async () =>
			client.setQueryData(agentStatusQuery.queryKey, status()),
		);
		expect(reviewRead()).toBe(0);
		// The agent's first edit: the review, the answers and the since
		// view's hunks are read again, the full diff's hunks kept.
		await act(async () =>
			client.setQueryData(
				agentStatusQuery.queryKey,
				status({ layoutRev: "1", since: "2026-11-07T10:01:00Z" }),
			),
		);
		await waitFor(() => expect(reviewRead()).toBe(1));
		expect(REVIEW_KEY).toEqual(reviewQuery().queryKey);
		expect(invalidate).toHaveBeenCalledWith({ queryKey: ["rereview"] });
		// An edit on an unstarted head starts its patch set: the session's
		// patch-set list is read again too.
		expect(invalidate).toHaveBeenCalledWith({
			queryKey: sessionQuery.queryKey,
		});
		const hunks = invalidate.mock.calls.find(([f]) => f?.predicate)?.[0];
		const q = (key: unknown[]) => ({ queryKey: key }) as never;
		expect(hunks?.predicate?.(q(["hunks", "r1", 0, 1]))).toBe(true);
		expect(hunks?.predicate?.(q(["hunks", "r1", 0, null]))).toBe(false);
		// The same rev again: nothing more; a new one: again.
		await act(async () =>
			client.setQueryData(
				agentStatusQuery.queryKey,
				status({ layoutRev: "1", since: "2026-11-07T10:01:00Z" }),
			),
		);
		expect(reviewRead()).toBe(1);
		await act(async () =>
			client.setQueryData(
				agentStatusQuery.queryKey,
				status({ layoutRev: "2", since: "2026-11-07T10:01:00Z" }),
			),
		);
		await waitFor(() => expect(reviewRead()).toBe(2));
		expect(chip).toBeInTheDocument();
	});

	it("a new chaptersRev reads the split again, its first value not (CAR-537)", async () => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false, enabled: false } },
		});
		// No chapters ref readable yet.
		client.setQueryData(agentStatusQuery.queryKey, status());
		client.setQueryData(overviewQuery.queryKey, {
			writes: "on",
		} as PrOverview);
		const invalidate = vi.spyOn(client, "invalidateQueries");
		// The chip's own poll never answers: only the test's answers land
		// (an answer without chaptersRev would hide the first value).
		vi.stubGlobal(
			"fetch",
			vi.fn(() => new Promise<Response>(() => {})),
		);
		render(
			<QueryClientProvider client={client}>
				<AgentChip />
				<SeenRev />
			</QueryClientProvider>,
		);
		const chaptersRead = () =>
			invalidate.mock.calls.filter(
				([f]) => JSON.stringify(f?.queryKey) === JSON.stringify(CHAPTERS_KEY),
			);
		// The first value, then the same one again: nothing.
		// Each answer is waited for: the query's notices are batched, so
		// two quick answers could reach the chip as one.
		for (let i = 0; i < 2; i++) {
			await act(async () =>
				client.setQueryData(
					agentStatusQuery.queryKey,
					status({ chaptersRev: "a", waiting: i }),
				),
			);
			await waitFor(() =>
				expect(screen.getByTestId("seen-rev")).toHaveTextContent(`a ${i}`),
			);
		}
		expect(chaptersRead()).toHaveLength(0);
		// A move: once, keeping a read already on its way.
		await act(async () =>
			client.setQueryData(
				agentStatusQuery.queryKey,
				status({ chaptersRev: "b" }),
			),
		);
		await waitFor(() => expect(chaptersRead()).toHaveLength(1));
		expect(chaptersRead()[0]).toEqual([
			{ queryKey: CHAPTERS_KEY },
			{ cancelRefetch: false },
		]);
	});

	it("reads the triage again while the status names another revision than the one read, once for each (CAR-604)", async () => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false, enabled: false } },
		});
		client.setQueryData(overviewQuery.queryKey, {
			writes: "on",
		} as PrOverview);
		vi.stubGlobal(
			"fetch",
			vi.fn(() => new Promise<Response>(() => {})),
		);
		const invalidate = vi.spyOn(client, "invalidateQueries");
		const reads = () =>
			invalidate.mock.calls.filter(
				([f]) =>
					JSON.stringify(f?.queryKey) === JSON.stringify(triageQuery.queryKey),
			);
		// Each answer is waited for until it shows: two could reach the chip
		// as one (Revisions).
		const shows = (text: string) =>
			waitFor(() =>
				expect(screen.getByTestId("triage-revs")).toHaveTextContent(text),
			);
		const says = async (triageRev: string, seen = "") => {
			await act(async () =>
				client.setQueryData(
					agentStatusQuery.queryKey,
					status({ triageRev, seen }),
				),
			);
			await shows(`says ${triageRev} ${seen},`);
		};
		const read = async (rev: string) => {
			await act(async () =>
				client.setQueryData(triageQuery.queryKey, {
					...emptyTriage("overview"),
					rev,
				}),
			);
			await shows(`read ${rev}.`);
		};
		client.setQueryData(agentStatusQuery.queryKey, status({ triageRev: "a" }));
		render(
			<QueryClientProvider client={client}>
				<AgentChip />
				<TriageRevs />
			</QueryClientProvider>,
		);
		// Nothing read yet: nothing to read again.
		await says("b");
		expect(reads()).toHaveLength(0);
		// Read at the revision the status names.
		await read("b");
		expect(reads()).toHaveLength(0);
		// The agent stored: once, however many polls say so.
		await says("c");
		await waitFor(() => expect(reads()).toHaveLength(1));
		expect(reads()[0]).toEqual([
			{ queryKey: triageQuery.queryKey, exact: true },
		]);
		await says("c", "2026-11-07T10:05:00Z");
		expect(reads()).toHaveLength(1);
		await read("c");
		// An older answer took its place: read again, with no new revision.
		await read("b");
		await waitFor(() => expect(reads()).toHaveLength(2));
	});

	it("reads the triage again as the agent's state or the stored threads move: its run changes with no new revision (CAR-604)", async () => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false, enabled: false } },
		});
		client.setQueryData(overviewQuery.queryKey, { writes: "on" } as PrOverview);
		vi.stubGlobal(
			"fetch",
			vi.fn(() => new Promise<Response>(() => {})),
		);
		const invalidate = vi.spyOn(client, "invalidateQueries");
		const reads = () =>
			invalidate.mock.calls.filter(
				([f]) =>
					JSON.stringify(f?.queryKey) === JSON.stringify(triageQuery.queryKey),
			).length;
		// The same revision throughout: only what is around it moves.
		const at = (more: Partial<AgentStatus>) =>
			status({ triageRev: "a", threadsRev: "t1", ...more });
		const says = async (more: Partial<AgentStatus>) => {
			await act(async () =>
				client.setQueryData(agentStatusQuery.queryKey, at(more)),
			);
		};
		const view = { ...emptyTriage("overview"), rev: "a" };
		client.setQueryData(triageQuery.queryKey, view);
		client.setQueryData(agentStatusQuery.queryKey, at({}));
		render(
			<QueryClientProvider client={client}>
				<AgentChip />
			</QueryClientProvider>,
		);
		// The first status is no change, and nothing was out.
		await says({});
		expect(reads()).toBe(0);
		await says({ threadsRev: "t2" });
		await waitFor(() => expect(reads()).toBe(1));
		await says({ threadsRev: "t2", connected: false });
		await waitFor(() => expect(reads()).toBe(2));
		await says({ threadsRev: "t2", connected: false, state: "busy" });
		await waitFor(() => expect(reads()).toBe(3));
		// A poll that says the same of them reads nothing.
		await says({
			threadsRev: "t2",
			connected: false,
			state: "busy",
			seen: "2026-11-07T10:05:00Z",
		});
		expect(reads()).toBe(3);
	});

	it("reads the triage again at the first status when a run was out: it may have ended in between (CAR-604)", async () => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false, enabled: false } },
		});
		client.setQueryData(overviewQuery.queryKey, { writes: "on" } as PrOverview);
		vi.stubGlobal(
			"fetch",
			vi.fn(() => new Promise<Response>(() => {})),
		);
		const invalidate = vi.spyOn(client, "invalidateQueries");
		client.setQueryData(triageQuery.queryKey, {
			...emptyTriage("overview"),
			rev: "a",
			run: { state: "running" },
		});
		client.setQueryData(agentStatusQuery.queryKey, status({ triageRev: "a" }));
		render(
			<QueryClientProvider client={client}>
				<AgentChip />
			</QueryClientProvider>,
		);
		await waitFor(() =>
			expect(invalidate).toHaveBeenCalledWith({
				queryKey: triageQuery.queryKey,
				exact: true,
			}),
		);
	});

	it("reads the triage again once per push heard of, the first one the page hears of too (CAR-604)", async () => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false, enabled: false } },
		});
		client.setQueryData(overviewQuery.queryKey, { writes: "on" } as PrOverview);
		client.setQueryData(agentStatusQuery.queryKey, status({ triageRev: "a" }));
		const fetching = vi.fn((_: string) => new Promise<Response>(() => {}));
		vi.stubGlobal("fetch", fetching);
		const reads = () =>
			fetching.mock.calls.filter(([url]) => url.endsWith("/triage")).length;
		const [h1, h2, h3] = ["1", "2", "3"].map((c) => c.repeat(40));
		const hears = async (oid = "") => {
			await act(async () =>
				client.setQueryData(sessionQuery.queryKey, {
					snapshotHead: h1,
					head: { oid, mergeBase: "0".repeat(40), baseBranch: "main" },
				} as SessionInfo),
			);
			await waitFor(() =>
				expect(screen.getByTestId("heads")).toHaveTextContent(`hears ${oid}`),
			);
		};
		const read = async (head = "") => {
			await act(async () =>
				client.setQueryData(triageQuery.queryKey, {
					...emptyTriage("overview"),
					rev: "a",
					head,
				}),
			);
			await waitFor(() =>
				expect(screen.getByTestId("heads")).toHaveTextContent(`read ${head}`),
			);
		};
		function Heads() {
			const s = useQuery({ ...sessionQuery, enabled: false }).data;
			// The page's own read: what is asked for again goes out.
			const t = useQuery({ ...triageQuery, enabled: true }).data;
			return (
				<p data-testid="heads">{`hears ${s?.head?.oid}, read ${t?.head}`}</p>
			);
		}
		client.setQueryData(triageQuery.queryKey, {
			...emptyTriage("overview"),
			rev: "a",
			head: h1 as string,
		});
		render(
			<QueryClientProvider client={client}>
				<AgentChip />
				<Heads />
			</QueryClientProvider>,
		);
		// Pushed as the page loaded: its triage is of the head before.
		await hears(h2);
		expect(reads()).toBe(1);
		await read(h2);
		// Pushed while it shows.
		await hears(h3);
		expect(reads()).toBe(2);
		// A server without the push's diff yet answers of the head it has.
		await read(h2);
		await read(h3);
		expect(reads()).toBe(2);
	});

	it("on a server showing elsewhere, reads the threads again when the stored threads move, though nothing else does (CAR-187)", async () => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false, enabled: false } },
		});
		// The holder took the question and answered it between two polls:
		// state, since and waiting read as before; only the threads moved.
		const there = (threadsRev: string) =>
			status({
				state: "elsewhere",
				elsewhere: 4748,
				agent: undefined,
				threadsRev,
			});
		client.setQueryData(agentStatusQuery.queryKey, there("3.a"));
		client.setQueryData(overviewQuery.queryKey, {
			writes: "on",
		} as PrOverview);
		const invalidate = vi.spyOn(client, "invalidateQueries");
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(JSON.stringify(there("3.a")))),
		);
		render(
			<QueryClientProvider client={client}>
				<AgentChip />
			</QueryClientProvider>,
		);
		expect(screen.getByTestId("agent-chip")).toHaveAttribute(
			"data-state",
			"elsewhere",
		);
		await act(async () =>
			client.setQueryData(agentStatusQuery.queryKey, there("3.a")),
		);
		expect(invalidate).not.toHaveBeenCalled();
		await act(async () =>
			client.setQueryData(agentStatusQuery.queryKey, there("4.b")),
		);
		await waitFor(() =>
			expect(invalidate).toHaveBeenCalledWith({
				queryKey: agentThreadsQuery.queryKey,
				exact: true,
			}),
		);
		expect(invalidate).toHaveBeenCalledTimes(1);
	});

	it("threads read before a reply the first status already counts: read again, once (CAR-552)", async () => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false, enabled: false } },
		});
		const threadsRead = () =>
			invalidate.mock.calls.filter(
				([f]) =>
					JSON.stringify(f?.queryKey) ===
					JSON.stringify(agentThreadsQuery.queryKey),
			).length;
		// The page read the threads (the question waiting), then the agent
		// replied, then the first status came: nothing in it moves later.
		client.setQueryData(agentThreadsQuery.queryKey, {
			threads: [],
			revision: "1.question",
		});
		client.setQueryData(
			agentStatusQuery.queryKey,
			status({ threadsRev: "2.reply" }),
		);
		client.setQueryData(overviewQuery.queryKey, {
			writes: "on",
		} as PrOverview);
		const invalidate = vi.spyOn(client, "invalidateQueries");
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(JSON.stringify(status({ threadsRev: "2.reply" }))),
			),
		);
		render(
			<QueryClientProvider client={client}>
				<AgentChip />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(threadsRead()).toBe(1));
		expect(invalidate).toHaveBeenCalledWith({
			queryKey: agentThreadsQuery.queryKey,
			exact: true,
		});
		// The routine poll before the read lands: not again.
		await act(async () =>
			client.setQueryData(
				agentStatusQuery.queryKey,
				status({ threadsRev: "2.reply" }),
			),
		);
		// The read at the status's revision: in step, nothing more.
		await act(async () =>
			client.setQueryData(agentThreadsQuery.queryKey, {
				threads: [],
				revision: "2.reply",
			}),
		);
		// Threads the page wrote itself (no revision): nothing either.
		await act(async () =>
			client.setQueryData(agentThreadsQuery.queryKey, { threads: [] }),
		);
		expect(threadsRead()).toBe(1);
	});

	/**
	 * The chip over a status at `rev`, its own threads reads out (never
	 * answering: the test lands the threads), the threads reads it asks
	 * counted, and steps that wait for each answer to render (the query's
	 * notifications are batched on a timer).
	 */
	function syncAt(rev: string, threads?: string) {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false, enabled: false } },
		});
		client.setQueryData(agentStatusQuery.queryKey, status({ threadsRev: rev }));
		if (threads !== undefined) {
			client.setQueryData(agentThreadsQuery.queryKey, {
				threads: [],
				revision: threads,
			});
		}
		client.setQueryData(overviewQuery.queryKey, {
			writes: "on",
		} as PrOverview);
		const invalidate = vi.spyOn(client, "invalidateQueries");
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) =>
				String(input).includes("agent/threads")
					? new Promise<Response>(() => {})
					: new Response(JSON.stringify(status({ threadsRev: rev }))),
			),
		);
		render(
			<QueryClientProvider client={client}>
				<AgentChip />
				<Revisions />
			</QueryClientProvider>,
		);
		const shown = (text: RegExp) =>
			waitFor(() =>
				expect(screen.getByTestId("revisions")).toHaveTextContent(text),
			);
		return {
			threadsRead: () =>
				invalidate.mock.calls.filter(
					([f]) =>
						JSON.stringify(f?.queryKey) ===
						JSON.stringify(agentThreadsQuery.queryKey),
				).length,
			threadsAt: async (revision: string) => {
				await act(async () =>
					client.setQueryData(agentThreadsQuery.queryKey, {
						threads: [],
						revision,
					}),
				);
				await shown(new RegExp(`^[^|]*\\|${revision}\\|$`));
			},
			statusAt: async (threadsRev: string) => {
				await act(async () =>
					client.setQueryData(
						agentStatusQuery.queryKey,
						status({ threadsRev }),
					),
				);
				await shown(new RegExp(`^${threadsRev}\\|`));
			},
		};
	}

	it("status first, then threads at an older revision: read again; once in step, a mismatch that comes back reads again (CAR-552)", async () => {
		const { threadsRead, threadsAt } = syncAt("2");
		expect(threadsRead()).toBe(0);
		// The threads land after the status, at an older revision.
		await threadsAt("1");
		await waitFor(() => expect(threadsRead()).toBe(1));
		await threadsAt("2");
		expect(threadsRead()).toBe(1);
		// The same mismatch again (a ref put back): read again.
		await threadsAt("1");
		await waitFor(() => expect(threadsRead()).toBe(2));
	});

	it("threads read newer than the status: no second read when the status catches up; a revision they lack reads (CAR-552)", async () => {
		const { threadsRead, threadsAt, statusAt } = syncAt("2", "2");
		expect(threadsRead()).toBe(0);
		// A write landed before the threads read: newer than the status.
		await threadsAt("3");
		await waitFor(() => expect(threadsRead()).toBe(1));
		// The status catches up: the threads already are there.
		await statusAt("3");
		expect(threadsRead()).toBe(1);
		// A revision the threads don't have: read.
		await statusAt("4");
		await waitFor(() => expect(threadsRead()).toBe(2));
	});

	it("threads read at the first status's revision: not read again", async () => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false, enabled: false } },
		});
		client.setQueryData(agentThreadsQuery.queryKey, {
			threads: [],
			revision: "1.a",
		});
		client.setQueryData(
			agentStatusQuery.queryKey,
			status({ threadsRev: "1.a" }),
		);
		client.setQueryData(overviewQuery.queryKey, {
			writes: "on",
		} as PrOverview);
		const invalidate = vi.spyOn(client, "invalidateQueries");
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () => new Response(JSON.stringify(status({ threadsRev: "1.a" }))),
			),
		);
		render(
			<QueryClientProvider client={client}>
				<AgentChip />
			</QueryClientProvider>,
		);
		await act(async () =>
			client.setQueryData(
				agentStatusQuery.queryKey,
				status({ threadsRev: "1.a" }),
			),
		);
		expect(screen.getByTestId("agent-chip")).toBeInTheDocument();
		expect(invalidate).not.toHaveBeenCalledWith({
			queryKey: agentThreadsQuery.queryKey,
			exact: true,
		});
	});
});

describe("the status poll", () => {
	it("is every 5 s, every second while starting or answering, never without an agent", () => {
		const s = (state: AgentStatus["state"]) => status({ state });
		expect(agentPollMs(s("ready"), null)).toBe(AGENT_POLL_MS);
		expect(agentPollMs(s("off"), null)).toBe(AGENT_POLL_MS);
		expect(agentPollMs(undefined, null)).toBe(AGENT_POLL_MS);
		expect(agentPollMs(s("busy"), null)).toBe(AGENT_BUSY_POLL_MS);
		expect(agentPollMs(s("starting"), null)).toBe(AGENT_BUSY_POLL_MS);
		expect(agentPollMs(undefined, new ApiError(404, "no agent"))).toBe(false);
		// Another failure (the server restarting) keeps polling.
		expect(agentPollMs(undefined, new ApiError(0, "gone"))).toBe(AGENT_POLL_MS);
		// A joined session's answer doesn't stream: no fast poll.
		expect(agentPollMs(status({ state: "busy", via: "mcp" }), null)).toBe(
			AGENT_POLL_MS,
		);
	});
});
