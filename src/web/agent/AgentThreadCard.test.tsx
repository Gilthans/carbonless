// @vitest-environment jsdom
import {
	QueryClient,
	QueryClientProvider,
	useQuery,
} from "@tanstack/react-query";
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
import type {
	AgentActivity,
	AgentStatus,
	AgentThread,
	AgentView,
} from "../../shared/agent";
import type { SessionInfo } from "../../shared/types";
import { sessionQuery } from "../api";
import { useUnsavedGuard } from "../files/useSetStates";
import {
	AgentThreadCard,
	activitySummary,
	floatingTurn,
} from "./AgentThreadCard";
import {
	replyAgent,
	resetAgentWrites,
	resetRepliesTyped,
	useAgentWrites,
} from "./agentWrites";
import { agentThreadsQuery } from "./api";
import { closeAgentSetup, useAgentSetupOpen } from "./setupStore";
import { SEEN_AFTER_MS } from "./threadAgent";
import { stubIntersection } from "./threadAgentFixtures";

const status = (more: Partial<AgentStatus> = {}): AgentStatus => ({
	state: "ready",
	configured: true,
	spawned: true,
	agent: { name: "Claude Agent", version: "0.100.0" },
	since: "2026-11-07T10:00:00Z",
	waiting: 0,
	...more,
});

const thread = (more: Partial<AgentThread> = {}): AgentThread => ({
	id: "T1",
	anchor: {
		subject: "line",
		path: "src/math.js",
		commit: "h",
		side: "RIGHT",
		line: 3,
		startSide: "RIGHT",
		startLine: 3,
	},
	openedBy: "human",
	at: "2026-11-07T10:00:00Z",
	messages: [
		{
			id: "m1",
			by: "human",
			at: "2026-11-07T10:00:00Z",
			text: "Is the loop bound right?",
		},
	],
	resolved: false,
	waiting: true,
	unread: false,
	...more,
});

const answered = (more: Partial<AgentThread> = {}) =>
	thread({
		waiting: false,
		messages: [
			...thread().messages,
			{
				id: "m2",
				by: "ai",
				at: "2026-11-07T10:01:00Z",
				text: "No. It **skips** the first element.",
				agent: { name: "Claude Agent", version: "0.100.0" },
				stop: "end_turn",
				activity: [{ kind: "read", title: "Read src/math.js" }],
			},
		],
		...more,
	});

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
	fetchMock = vi.fn(
		async () =>
			new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
	);
	vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
	cleanup();
	resetAgentWrites();
	resetRepliesTyped();
	closeAgentSetup();
	vi.unstubAllGlobals();
});

function SetupProbe() {
	return useAgentSetupOpen() ? <p data-testid="setup-open" /> : null;
}

function show(
	t: AgentThread,
	s: AgentStatus | undefined,
	session?: Partial<SessionInfo>,
) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, enabled: false } },
	});
	if (session)
		client.setQueryData(sessionQuery.queryKey, session as SessionInfo);
	return render(
		<QueryClientProvider client={client}>
			<AgentThreadCard thread={t} status={s} />
			<SetupProbe />
		</QueryClientProvider>,
	);
}

function Guard() {
	useUnsavedGuard();
	return null;
}

const leave = () => {
	const event = new Event("beforeunload", { cancelable: true });
	window.dispatchEvent(event);
	return event.defaultPrevented;
};

describe("a follow-up typed in the reply box", () => {
	it("makes leaving ask while it holds text, the card gone or not: not once cleared or sent; nothing saved", async () => {
		localStorage.clear();
		fetchMock.mockImplementation(() => new Promise<Response>(() => {}));
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false, enabled: false } },
		});
		// The conversation is listed (a kept follow-up counts while it is).
		client.setQueryData(agentThreadsQuery.queryKey, { threads: [answered()] });
		const ui = (card: boolean) => (
			<QueryClientProvider client={client}>
				{card && <AgentThreadCard thread={answered()} status={status()} />}
				<Guard />
			</QueryClientProvider>
		);
		const { rerender } = render(ui(true));
		const box = screen.getByRole("textbox", { name: "Reply to your agent" });
		expect(leave()).toBe(false);
		await userEvent.type(box, "   ");
		expect(leave()).toBe(false);
		await userEvent.type(box, "And the last one?");
		expect(leave()).toBe(true);
		await userEvent.clear(box);
		expect(leave()).toBe(false);
		await userEvent.type(box, "And the last one?");
		expect(leave()).toBe(true);
		// Sent: the box empties, the reply is on its way.
		await userEvent.click(screen.getByTestId("agent-reply-ask"));
		expect(leave()).toBe(false);
		await userEvent.type(box, "One more");
		expect(leave()).toBe(true);
		// The card gone a while (its bubble closed; Comment turning it into
		// the thread it will be): the text is kept by its conversation, so
		// leaving still asks, and the card back has it.
		rerender(ui(false));
		expect(leave()).toBe(true);
		rerender(ui(true));
		expect(
			screen.getByRole("textbox", { name: "Reply to your agent" }),
		).toHaveValue("One more");
		await userEvent.clear(
			screen.getByRole("textbox", { name: "Reply to your agent" }),
		);
		expect(leave()).toBe(false);
		expect(JSON.stringify({ ...localStorage })).not.toContain("One more");
	});
});

describe("a reply that lands", () => {
	it("swaps its pending row for the stored message in one render: the conversation never shrinks by the row between (CAR-301)", async () => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false, enabled: false } },
		});
		client.setQueryData(agentThreadsQuery.queryKey, { threads: [answered()] });
		const stored = answered({
			waiting: true,
			messages: [
				...answered().messages,
				{ id: "m3", by: "human", at: "2026-11-07T10:02:00Z", text: "More?" },
			],
		});
		fetchMock.mockResolvedValue(
			new Response(JSON.stringify(stored), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		// What each render shows: the reply pending, stored, or neither (the
		// box a row shorter for a moment). As in the card: its thread comes
		// from the list as a prop (a parent's useQuery), its pending replies
		// from the writes store.
		const renders: string[] = [];
		function Card(props: { thread: AgentThread | undefined }) {
			const { pending } = useAgentWrites();
			const has = props.thread?.messages.some((m) => m.id === "m3");
			const now = pending.has("r1") ? "pending" : has ? "stored" : "neither";
			// From the first render with the reply on its way.
			if (now === "pending" || renders.length > 0) renders.push(now);
			return null;
		}
		function Probe() {
			const list = useQuery({ ...agentThreadsQuery, enabled: false }).data;
			return <Card thread={list?.threads[0]} />;
		}
		render(
			<QueryClientProvider client={client}>
				<Probe />
			</QueryClientProvider>,
		);
		act(() => replyAgent(client, "T1", "More?", "r1"));
		await waitFor(() => expect(renders.at(-1)).toBe("stored"));
		expect(renders[0]).toBe("pending");
		expect(renders).not.toContain("neither");
	});
});

describe("AgentThreadCard", () => {
	it("waiting: a yellow dot, no reply yet, named by the agent", () => {
		show(thread(), status());
		const card = screen.getByTestId("agent-thread");
		expect(card.getAttribute("aria-label")).toBe("Agent thread, waiting");
		expect(within(card).getByTestId("agent-waiting").textContent).toContain(
			"waiting for an agent",
		);
		expect(within(card).getByText("Is the loop bound right?")).toBeTruthy();
		expect(
			screen.queryByRole("button", { name: "Set up an agent" }),
		).toBeNull();
		expect(screen.queryByTestId("agent-answering")).toBeNull();
		expect(card.textContent).toContain("Claude Agent");
	});

	it("waiting with no agent set up: the row opens the setup", async () => {
		show(
			thread(),
			status({
				state: "off",
				configured: false,
				spawned: false,
				agent: undefined,
			}),
		);
		expect(screen.getByTestId("agent-thread").textContent).toContain("Agent");
		await userEvent.click(
			screen.getByRole("button", { name: "Set up an agent" }),
		);
		expect(screen.getByTestId("setup-open")).toBeTruthy();
	});

	it("waiting with a config but nothing spawned or joined: the row opens the modal", async () => {
		show(
			thread(),
			status({
				state: "off",
				configured: true,
				spawned: false,
				agent: undefined,
			}),
		);
		expect(
			screen.queryByRole("button", { name: "Set up an agent" }),
		).toBeNull();
		await userEvent.click(
			screen.getByRole("button", { name: "Spawn or invite an agent" }),
		);
		expect(screen.getByTestId("setup-open")).toBeTruthy();
	});

	it("waiting with a joined session: no button, just waiting", () => {
		show(
			thread(),
			status({
				state: "ready",
				spawned: false,
				via: "mcp",
				joined: {
					name: "s",
					machine: "m",
					harness: "Claude Code",
					since: "2026-11-07T10:00:00Z",
				},
			}),
		);
		expect(screen.getByTestId("agent-waiting").tagName).toBe("P");
	});

	it("answering: a spinner, the streamed text as Markdown, the activity, Stop", async () => {
		const activity: AgentActivity[] = [
			{ kind: "read", title: "Read src/math.js", decision: "allowed" },
			{ kind: "read", title: "Read README.md" },
			{ kind: "execute", title: "node -e …", decision: "allowed" },
			{ kind: "edit", title: "Edit src/math.js" },
			{ kind: "fetch", title: "Fetch docs" },
			{ kind: "switch_mode", title: "Enter plan mode", decision: "rejected" },
		];
		show(
			thread(),
			status({
				state: "busy",
				answering: { thread: "T1", text: "No. The loop **starts**", activity },
			}),
		);
		const card = screen.getByTestId("agent-thread");
		expect(card.getAttribute("aria-label")).toBe("Agent thread, answering");
		const row = within(card).getByTestId("agent-answering");
		expect(within(row).getByRole("status", { name: "Answering" })).toBeTruthy();
		expect(row.querySelector("strong")?.textContent).toBe("starts");
		expect(screen.queryByTestId("agent-waiting")).toBeNull();
		const line = within(card).getByTestId("agent-activity");
		expect(line.textContent).toContain(
			"read 2 files · ran 1 command · edited 1 file · used 2 tools",
		);
		await userEvent.click(within(line).getByText(/read 2 files/));
		expect(line.textContent).toContain("Enter plan mode");
		expect(within(line).getByText("rejected")).toBeTruthy();
		await userEvent.click(screen.getByTestId("agent-stop"));
		await waitFor(() =>
			expect(fetchMock).toHaveBeenCalledWith(
				"/api/agent/cancel",
				expect.objectContaining({ method: "POST" }),
			),
		);
	});

	it("answering takes no less room than waiting: the box never shrinks as the agent picks the question up (CAR-362)", () => {
		show(thread(), status());
		const waiting = screen.getByTestId("agent-waiting");
		expect(waiting.className.split(" ")).toContain("min-h-10");
		cleanup();
		show(
			thread(),
			status({
				state: "busy",
				answering: { thread: "T1", text: "", activity: [] },
			}),
		);
		const row = screen.getByTestId("agent-answering");
		expect(row.className.split(" ")).toContain("min-h-10");
	});

	it("another thread's answer leaves this one waiting", () => {
		show(
			thread(),
			status({
				state: "busy",
				answering: { thread: "T9", text: "x", activity: [] },
			}),
		);
		expect(screen.getByTestId("agent-waiting")).toBeTruthy();
		expect(screen.queryByTestId("agent-stop")).toBeNull();
	});

	it("answered: the reply as Markdown in the agent's railed box, its activity, a reply box", () => {
		show(answered(), status());
		const card = screen.getByTestId("agent-thread");
		expect(card.getAttribute("aria-label")).toBe("Agent thread, answered");
		const reply = within(card).getByTestId("agent-message-ai");
		expect(reply.className).toContain("border-agent-edge");
		expect(reply.className).toContain("border-l-agent-ink");
		expect(reply.querySelector("strong")?.textContent).toBe("skips");
		expect(within(card).getByTestId("agent-message-human").className).toMatch(
			/bg-person-\d/,
		);
		expect(within(card).getByTestId("agent-activity").textContent).toContain(
			"read 1 file",
		);
		expect(
			within(card).getByRole("textbox", { name: "Reply to your agent" }),
		).toBeTruthy();
		expect(within(card).getByTestId("agent-resolve").textContent).toBe(
			"Resolve",
		);
		expect(screen.queryByTestId("agent-stop-chip")).toBeNull();
	});

	it("the reviewer's messages carry their GitHub avatar; their initial if it fails (CAR-529)", () => {
		show(answered(), status(), {
			viewer: "octo",
			viewerAvatarUrl: "https://avatars.example/octo",
		});
		const human = screen.getByTestId("agent-message-human").parentElement;
		if (!human) throw new Error("no message");
		const img = within(human).getByTestId("avatar");
		expect(img.getAttribute("src")).toBe("https://avatars.example/octo");
		fireEvent.error(img);
		expect(within(human).getByTestId("avatar-fallback").dataset.initial).toBe(
			"O",
		);
	});

	it("a leading /word shows as a pill, then the text (CAR-251)", () => {
		const said = (text: string) =>
			thread({
				messages: [{ id: "m1", by: "human", at: "2026-11-07T10:00:00Z", text }],
			});
		show(said("/rereview focus"), status());
		let human = screen.getByTestId("agent-message-human");
		const pill = within(human).getByTestId("skill-pill");
		expect(pill.textContent).toBe("/rereview");
		expect(pill.className).toContain("text-accent");
		expect(human.textContent).toBe("/rereview focus");
		cleanup();

		show(said("hi /x"), status());
		human = screen.getByTestId("agent-message-human");
		expect(within(human).queryByTestId("skill-pill")).toBeNull();
		expect(human.textContent).toBe("hi /x");
		cleanup();

		show(said("/rereview <b>x</b>"), status());
		human = screen.getByTestId("agent-message-human");
		expect(within(human).getByTestId("skill-pill").textContent).toBe(
			"/rereview",
		);
		expect(human.querySelector("b")).toBeNull();
		expect(human.textContent).toBe("/rereview <b>x</b>");
		cleanup();

		show(said("/<b>x</b>"), status());
		human = screen.getByTestId("agent-message-human");
		expect(within(human).queryByTestId("skill-pill")).toBeNull();
		expect(human.querySelector("b")).toBeNull();
		expect(human.textContent).toBe("/<b>x</b>");
	});

	it("the agent's answers stand apart (CAR-270): a neutral ground, the answer railed, the reviewer's on their filled tint", () => {
		show(answered(), status());
		const card = screen.getByTestId("agent-thread");
		// The open card's ground is neutral, not the agent's wash...
		expect(card.className).toContain("bg-surface");
		expect(card.className).not.toMatch(/\bbg-agent\b/);
		// ...the answer a raised box in the agent's edge with its teal rail...
		const reply = within(card).getByTestId("agent-message-ai");
		expect(reply.className).toContain("bg-raised");
		expect(reply.className).toMatch(/\bborder-l-3\b/);
		expect(reply.className).toContain("border-l-agent-ink");
		expect(reply.className).not.toMatch(/\bbg-person-\d/);
		// ...and the reviewer's a filled person wash, never railed.
		const mine = within(card).getByTestId("agent-message-human");
		expect(mine.className).toMatch(/\bbg-person-\d/);
		expect(mine.className).not.toContain("border-l-");
		expect(mine.className).not.toMatch(/\bbg-agent\b/);
	});

	it("the messages scroll in a capped box; the reply row, header and Stop stay outside it", () => {
		show(
			answered(),
			status({
				state: "busy",
				answering: { thread: "T1", text: "", activity: [] },
			}),
		);
		const card = screen.getByTestId("agent-thread");
		const scroller = within(card).getByTestId("agent-thread-scroll");
		for (const c of [
			"max-h-[min(28rem,60vh)]",
			"overflow-y-auto",
			// No anchoring jumps: the pin to the end is its own (AgentScroll).
			"[overflow-anchor:none]",
		]) {
			expect(scroller.className).toContain(c);
		}
		// A swipe at its end hands on to the page (a phone's diff).
		expect(scroller.className).not.toContain("overscroll-contain");
		// Every message, the turn under way, inside it.
		for (const id of [
			"agent-message-human",
			"agent-message-ai",
			"agent-answering",
		]) {
			expect(scroller.contains(within(card).getByTestId(id))).toBe(true);
		}
		// The reply box, Resolve and Stop outside it, always in sight.
		for (const el of [
			within(card).getByRole("textbox", { name: "Reply to your agent" }),
			within(card).getByTestId("agent-resolve"),
			within(card).getByTestId("agent-stop"),
		]) {
			expect(scroller.contains(el)).toBe(false);
		}
	});

	it("joined to a GitHub thread that couldn't be read (CAR-236): the reply box is off, nothing sent", async () => {
		const unknown = answered({ githubUnknown: true });
		show(
			{
				...unknown,
				joined: {
					thread: "PRRT_9",
					asked: unknown.anchor as NonNullable<AgentThread["joined"]>["asked"],
				},
			},
			status(),
		);
		const card = screen.getByTestId("agent-thread");
		expect(
			within(card).getByRole("textbox", { name: "Reply to your agent" }),
		).toBeDisabled();
		expect(within(card).getByTestId("agent-reply-ask")).toBeDisabled();
	});

	it("a resolved thread starts closed: one agent row that opens to Unresolve", async () => {
		show(answered({ resolved: true }), status());
		const card = screen.getByTestId("agent-thread");
		expect(card.getAttribute("aria-label")).toBe("Agent thread, resolved");
		expect(card).toHaveAttribute("data-closed", "true");
		// Still the agent's: its tint and edge, the sparkle, the check.
		expect(card.className).toContain("bg-agent");
		expect(card.className).toContain("border-agent-edge");
		expect(card.querySelector(".octicon-sparkle-fill")).not.toBeNull();
		expect(within(card).getByRole("img", { name: "Resolved" })).toBeTruthy();
		expect(card).toHaveTextContent("Is the loop bound right?");
		expect(screen.queryByTestId("agent-message-ai")).toBeNull();
		expect(screen.queryByTestId("agent-resolve")).toBeNull();
		const open = within(card).getByRole("button", { name: "Show thread" });
		expect(open).toHaveAttribute("aria-expanded", "false");
		await userEvent.click(open);
		const opened = screen.getByTestId("agent-thread");
		expect(opened).not.toHaveAttribute("data-closed");
		expect(
			within(opened).queryByRole("textbox", { name: "Reply to your agent" }),
		).toBeNull();
		expect(within(opened).getByTestId("agent-message-ai")).toBeTruthy();
		fetchMock.mockResolvedValueOnce(
			new Response(JSON.stringify(answered()), { status: 200 }),
		);
		const unresolve = within(opened).getByTestId("agent-resolve");
		expect(unresolve).toHaveTextContent("Unresolve");
		await userEvent.click(unresolve);
		await waitFor(() =>
			expect(fetchMock).toHaveBeenCalledWith(
				"/api/agent/threads/T1/resolved",
				expect.objectContaining({ body: JSON.stringify({ resolved: false }) }),
			),
		);
		// Unresolved: open, with the reply box back.
		expect(
			within(screen.getByTestId("agent-thread")).getByRole("textbox", {
				name: "Reply to your agent",
			}),
		).toBeTruthy();
	});

	it("Resolve closes the card; Hide and Show close and open it", async () => {
		fetchMock.mockResolvedValueOnce(
			new Response(JSON.stringify(answered({ resolved: true })), {
				status: 200,
			}),
		);
		show(answered(), status());
		await userEvent.click(screen.getByTestId("agent-resolve"));
		const card = screen.getByTestId("agent-thread");
		expect(card).toHaveAttribute("data-closed", "true");
		expect(card.getAttribute("aria-label")).toBe("Agent thread, resolved");
		await userEvent.click(
			within(card).getByRole("button", { name: "Show thread" }),
		);
		const hide = within(screen.getByTestId("agent-thread")).getByRole(
			"button",
			{ name: "Hide thread" },
		);
		expect(hide).toHaveAttribute("aria-expanded", "true");
		await userEvent.click(hide);
		expect(screen.getByTestId("agent-thread")).toHaveAttribute(
			"data-closed",
			"true",
		);
	});

	it("Unresolve is off while its write is out", async () => {
		let release = () => {};
		fetchMock.mockImplementationOnce(
			() =>
				new Promise<Response>((done) => {
					release = () => done(new Response(JSON.stringify(answered())));
				}),
		);
		show(answered({ resolved: true }), status());
		await userEvent.click(screen.getByRole("button", { name: "Show thread" }));
		const button = screen.getByTestId("agent-resolve");
		await userEvent.click(button);
		expect(button).toBeDisabled();
		expect(button).toHaveAttribute("aria-busy", "true");
		release();
		await waitFor(() => expect(button).toBeEnabled());
	});

	it("a failed reply names the agent's reason: in its chip, and in place of an empty text", () => {
		const t = answered();
		const last = t.messages[1];
		if (last) {
			last.text = "";
			last.stop = "error";
			last.error = "Internal error: Rate limited";
		}
		show(t, status());
		const chip = screen.getByTestId("agent-stop-chip");
		expect(chip.textContent).toBe("failed");
		expect(chip).toHaveAccessibleName(
			"The agent stopped with an error: Internal error: Rate limited",
		);
		expect(screen.getByTestId("agent-message-error")).toHaveTextContent(
			"Internal error: Rate limited",
		);
	});

	describe("from the turn's end until its reply is read", () => {
		const turn = {
			thread: "T1",
			text: "No. It **skips**",
			activity: [],
			asked: "m1",
		};
		const busy = status({ state: "busy", answering: turn });
		const ready = status();
		const reply = answered({
			messages: [
				...thread().messages,
				{
					id: "m2",
					by: "ai",
					at: "2026-11-07T10:01:00Z",
					text: "No. It **skips** the first element.",
					agent: { name: "Claude Agent", version: "0.100.0" },
					stop: "end_turn",
					replyTo: "m1",
				},
			],
		});
		function mount() {
			const client = new QueryClient({
				defaultOptions: { queries: { retry: false, enabled: false } },
			});
			const view = (t: AgentThread, s: AgentStatus) => (
				<QueryClientProvider client={client}>
					<AgentThreadCard thread={t} status={s} />
				</QueryClientProvider>
			);
			const r = render(view(thread(), busy));
			return {
				client,
				rerender: (t: AgentThread, s: AgentStatus) => r.rerender(view(t, s)),
			};
		}
		const streamed = () =>
			screen.queryByTestId("agent-answering")?.textContent ?? "";

		it("the streamed text stays and waiting never shows; then the reply, once", () => {
			const { client, rerender } = mount();
			expect(streamed()).toContain("No. It skips");
			// The status has dropped the turn; the threads aren't read yet.
			rerender(thread(), ready);
			expect(streamed()).toContain("No. It skips");
			expect(screen.queryByTestId("agent-waiting")).toBeNull();
			expect(screen.getByTestId("agent-thread")).toHaveAttribute(
				"aria-label",
				"Agent thread, answering",
			);
			// The read lands with the reply: shown once, the stream gone.
			client.setQueryData(agentThreadsQuery.queryKey, { threads: [reply] });
			rerender(reply, ready);
			expect(screen.queryByTestId("agent-answering")).toBeNull();
			expect(screen.getAllByTestId("agent-message-ai")).toHaveLength(1);
			expect(screen.queryByTestId("agent-waiting")).toBeNull();
		});

		it("a status that still has the turn while the thread holds its reply shows it once", () => {
			const { rerender } = mount();
			rerender(reply, busy);
			expect(screen.queryByTestId("agent-answering")).toBeNull();
			expect(screen.getAllByTestId("agent-message-ai")).toHaveLength(1);
		});

		it("a turn that lands nothing lets go at the next threads read, or a restart", () => {
			const { client, rerender } = mount();
			rerender(thread(), ready);
			expect(streamed()).toContain("No. It skips");
			client.setQueryData(agentThreadsQuery.queryKey, { threads: [thread()] });
			rerender(thread(), ready);
			expect(screen.queryByTestId("agent-answering")).toBeNull();
			expect(screen.getByTestId("agent-waiting")).toBeTruthy();

			cleanup();
			const again = mount();
			again.rerender(thread(), status({ state: "starting" }));
			expect(screen.queryByTestId("agent-answering")).toBeNull();
			expect(screen.getByTestId("agent-waiting")).toBeTruthy();
		});
	});

	it("a stopped or truncated reply says so", () => {
		const t = answered();
		const last = t.messages[1];
		if (last) {
			last.stop = "cancelled";
			last.truncated = true;
		}
		show(t, status());
		const chip = screen.getByTestId("agent-stop-chip");
		expect(chip.textContent).toBe("stopped");
		// Its reason is a tooltip and its name, not a bare title.
		expect(chip).not.toHaveAttribute("title");
		expect(chip).toHaveAccessibleName("Stopped before it finished");
		expect(screen.getByTestId("agent-truncated-chip")).toBeTruthy();
	});
});

describe("activitySummary", () => {
	it("counts files read, commands run, files edited and tools used", () => {
		expect(activitySummary([])).toBe("");
		expect(
			activitySummary([
				{ kind: "read", title: "a" },
				{ kind: "search", title: "b" },
				{ kind: "delete", title: "c" },
				{ kind: "move", title: "d" },
				{ kind: "execute", title: "e" },
				{ kind: "execute", title: "f" },
			]),
		).toBe("read 1 file · ran 2 commands · edited 2 files · used 1 tool");
	});

	it("a span agent card shows the unread dot and writes seen when viewed", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		stubIntersection(true);
		try {
			const unread = answered({ unread: true, seenUpTo: "m1" });
			show(unread, status());
			expect(screen.getByTestId("agent-unread-dot").className).toContain(
				"bg-accent",
			);
			await act(async () => {
				vi.advanceTimersByTime(SEEN_AFTER_MS);
			});
			const seen = fetchMock.mock.calls.filter(([u]) =>
				String(u).endsWith("/threads/T1/seen"),
			);
			expect(seen).toHaveLength(1);
			expect(JSON.parse(String(seen[0]?.[1]?.body))).toEqual({ upTo: "m2" });
			cleanup();
			fetchMock.mockClear();
			// Nothing unseen: no dot, no write.
			show(answered(), status());
			expect(screen.queryByTestId("agent-unread-dot")).toBeNull();
			await act(async () => {
				vi.advanceTimersByTime(SEEN_AFTER_MS * 3);
			});
			expect(
				fetchMock.mock.calls.filter(([u]) => String(u).endsWith("/seen")),
			).toHaveLength(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("the view chip shows PS 3 on a human message", () => {
		const view = (target: AgentView["target"]): AgentView => ({
			target,
			from: { branch: true },
			left: "l".repeat(40),
			right: "r".repeat(40),
		});
		show(
			thread({
				messages: [
					{
						id: "m1",
						by: "human",
						at: "2026-11-07T10:00:00Z",
						text: "Q1",
						view: view({ patchset: 3 }),
					},
					{
						id: "m2",
						by: "human",
						at: "2026-11-07T10:01:00Z",
						text: "Q2",
						view: view({ head: `abcdef1${"0".repeat(33)}` }),
					},
				],
			}),
			status(),
		);
		const chips = screen.getAllByTestId("agent-view-chip");
		expect(chips.map((c) => c.textContent)).toEqual(["PS 3", "abcdef1"]);
		// Read out as its tip: a name on a span with no role would be ignored.
		expect(screen.getByRole("img", { name: "Asked viewing patch set 3" })).toBe(
			chips[0],
		);
		expect(
			screen.getByRole("img", { name: "Asked viewing commit abcdef1" }),
		).toBe(chips[1]);
		// The label isn't read a second time.
		for (const label of ["PS 3", "abcdef1"])
			expect(screen.getByText(label).getAttribute("aria-hidden")).toBe("true");
	});
});

describe("floatingTurn", () => {
	// Questions at 0, 500 and 1200 in the box's content; a 40px bar.
	const tops = [0, 500, 1200];
	it("none at the very top, or while no question is above the box's top", () => {
		expect(floatingTurn(tops, 0)).toBe(-1);
		expect(floatingTurn([100, 500], 50)).toBe(-1);
	});
	it("the last question above the box's top, partly or wholly", () => {
		expect(floatingTurn(tops, 10)).toBe(0);
		expect(floatingTurn(tops, 499 - 40)).toBe(0);
		expect(floatingTurn(tops, 600)).toBe(1);
		expect(floatingTurn(tops, 5000)).toBe(2);
	});
	it("none while a question is reaching the top, under where the bar would be", () => {
		expect(floatingTurn(tops, 470)).toBe(-1);
		expect(floatingTurn(tops, 500)).toBe(-1);
		// Jumped to (its top one bar below the box's top): the one before.
		expect(floatingTurn(tops, 500 - 40)).toBe(0);
	});
});
