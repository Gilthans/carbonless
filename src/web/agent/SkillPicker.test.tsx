// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type KeyboardEvent, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectLoadingThen, heldJson } from "../../../test/loading";
import type {
	AgentSkills,
	AgentSkillsState,
	AgentStatus,
} from "../../shared/agent";
import { agentStatusQuery, SKILLS_MOVED_POLL_MS } from "./api";
import { SkillHint, useSkillPicker } from "./SkillPicker";

const status = (skills?: AgentSkillsState): AgentStatus => ({
	state: "ready",
	configured: true,
	agent: { name: "Claude Code", version: "1" },
	since: "2026-11-29T10:00:00Z",
	waiting: 0,
	connected: true,
	...(skills ? { skills } : {}),
});

const LIST: AgentSkills = {
	state: "listed",
	rev: "r1",
	skills: [
		{ name: "review-security", description: "Injection, auth, secrets" },
		{
			name: "rereview",
			description: "Re-review since my last patch set",
			hint: "what to focus on (optional)",
		},
		{ name: "prerelease", description: "Check the release" },
	],
};
/** What the status says of LIST. */
const LISTED: AgentSkillsState = { state: "listed", rev: "r1", count: 3 };
/** A status naming a list, and that list's own read. */
const listing = (list: AgentSkills & { state: "listed" }) =>
	[
		json(status({ state: "listed", rev: list.rev, count: list.skills.length })),
		json(list),
	] as const;

let sent: string[];
let parentEsc: number;

/** A box as the agent boxes wire the picker. */
function Box() {
	const [text, setText] = useState("");
	const box = useRef<HTMLTextAreaElement>(null);
	const send = () => {
		sent.push(text);
		setText("");
	};
	const skills = useSkillPicker({ text, setText, box });
	const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
		if (skills.onKeyDown(e)) return;
		if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
			e.preventDefault();
			send();
		}
	};
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: a test's stand-in for the drawer's Esc.
		<div
			onKeyDown={(e) => {
				if (e.key === "Escape") parentEsc++;
			}}
		>
			<div className="relative">
				<textarea
					ref={box}
					aria-label="Ask agent"
					placeholder="Ask agent…"
					value={text}
					onChange={(e) => setText(e.target.value)}
					onKeyDown={onKeyDown}
					{...skills.boxProps}
				/>
				<SkillHint text={text} hint={skills.placeholder} className="" />
				{skills.picker}
			</div>
			<output data-testid="placeholder">{skills.placeholder ?? ""}</output>
			<button type="button" onClick={send}>
				Send
			</button>
		</div>
	);
}

let reads: string[];
let client: QueryClient;
/** The box, its status read answered by `answer` and its list read by `list`. */
function renderBox(
	answer: () => Promise<Response>,
	list: () => Promise<Response> = json(LIST),
) {
	reads = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string) => {
			const skills = String(url).includes("/agent/skills");
			reads.push(skills ? "skills" : "status");
			return skills ? list() : answer();
		}),
	);
	client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<Box />
		</QueryClientProvider>,
	);
	return screen.getByRole("textbox", { name: "Ask agent" });
}
function json(body: unknown, code = 200) {
	return async () => new Response(JSON.stringify(body), { status: code });
}

beforeEach(() => {
	sent = [];
	parentEsc = 0;
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("useSkillPicker", () => {
	it("opens on a leading slash and filters", async () => {
		const box = renderBox(json(status(LISTED)));
		const user = userEvent.setup();
		await user.type(box, "/re");
		const list = await screen.findByRole("listbox", { name: "Skills" });
		const rows = Array.from(list.querySelectorAll('[role="option"]'));
		expect(rows.map((r) => r.querySelector("span")?.textContent)).toEqual([
			"/review-security",
			"/rereview",
			"/prerelease",
		]);
		expect(rows[0]?.querySelector("b")?.textContent).toBe("re");
		expect(rows[0]?.textContent).toContain("Injection, auth, secrets");
		expect(box.getAttribute("aria-activedescendant")).toBe(rows[0]?.id);
		await user.type(box, "l");
		await waitFor(() =>
			expect(screen.getAllByRole("option").map((r) => r.textContent)).toEqual([
				"/prereleaseCheck the release",
			]),
		);
	});

	it("doesn't open for a slash past the start, nor once a space follows", async () => {
		const box = renderBox(json(status(LISTED)));
		const user = userEvent.setup();
		await user.type(box, "a /re");
		expect(screen.queryByTestId("skill-picker")).toBeNull();
		await user.clear(box);
		await user.type(box, "/re x");
		expect(screen.queryByTestId("skill-picker")).toBeNull();
	});

	it("Enter and Tab insert, never send", async () => {
		const box = renderBox(json(status(LISTED)));
		const user = userEvent.setup();
		await user.type(box, "/rer");
		await screen.findByRole("listbox");
		await user.keyboard("{Enter}");
		expect(box).toHaveValue("/rereview ");
		await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
		expect(sent).toEqual([]);
		await user.clear(box);
		await user.type(box, "/pre");
		await screen.findByRole("listbox");
		await user.keyboard("{Tab}");
		expect(box).toHaveValue("/prerelease ");
		expect(sent).toEqual([]);
	});

	it("arrows move the highlight", async () => {
		const box = renderBox(json(status(LISTED)));
		const user = userEvent.setup();
		await user.type(box, "/re");
		await screen.findByRole("listbox");
		await user.keyboard("{ArrowDown}{Enter}");
		expect(box).toHaveValue("/rereview ");
	});

	it("a tap inserts", async () => {
		const box = renderBox(json(status(LISTED)));
		const user = userEvent.setup();
		await user.type(box, "/re");
		await user.click(await screen.findByRole("option", { name: /\/rereview/ }));
		await waitFor(() => expect(box).toHaveValue("/rereview "));
		expect(sent).toEqual([]);
	});

	it("Esc closes the picker only", async () => {
		const box = renderBox(json(status(LISTED)));
		const user = userEvent.setup();
		await user.type(box, "/re");
		await screen.findByRole("listbox");
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("listbox")).toBeNull();
		expect(box).toHaveValue("/re");
		expect(parentEsc).toBe(0);
		// Closed: the next Esc is the box's again.
		await user.keyboard("{Escape}");
		expect(parentEsc).toBe(1);
		// Typing opens it again.
		await user.type(box, "r");
		await screen.findByRole("listbox");
	});

	it("Ctrl+Enter still sends with the picker open", async () => {
		const box = renderBox(json(status(LISTED)));
		const user = userEvent.setup();
		await user.type(box, "/re");
		await screen.findByRole("listbox");
		await user.keyboard("{Control>}{Enter}{/Control}");
		expect(sent).toEqual(["/re"]);
	});

	it("loading shows a spinner, never an empty list", async () => {
		const held = heldJson();
		const box = renderBox(() => held.response);
		const user = userEvent.setup();
		await user.type(box, "/re");
		await expectLoadingThen({
			loading: () => screen.queryByRole("status", { name: "Loading skills" }),
			empty: [
				() => screen.queryByText(/reports no skills/),
				() => screen.queryByText(/isn't in the list/),
				() => screen.queryByRole("listbox"),
			],
			release: () => held.release(status(LISTED)),
			result: () => screen.queryByRole("listbox"),
		});
	});

	it("loading while the list's own read is out, never an empty list; read once, not on every status", async () => {
		const held = heldJson();
		const box = renderBox(json(status(LISTED)), () => held.response);
		const user = userEvent.setup();
		// Nothing is read until a message starts with /.
		await user.type(box, "x");
		expect(reads).toEqual([]);
		await user.clear(box);
		await user.type(box, "/re");
		await expectLoadingThen({
			loading: () => screen.queryByRole("status", { name: "Loading skills" }),
			empty: [
				() => screen.queryByText(/reports no skills/),
				() => screen.queryByText(/isn't in the list/),
				() => screen.queryByRole("listbox"),
			],
			release: () => held.release(LIST),
			result: () => screen.queryByRole("listbox"),
		});
		await user.type(box, "r");
		await screen.findByRole("listbox");
		expect(reads.filter((r) => r === "skills")).toEqual(["skills"]);
	});

	it("a list read that found another state never sticks under the revision: it ends on the list", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			// The status (read before) says listed r1; the first list read
			// finds the agent gone (a respawn), the next finds r1 again.
			const first = heldJson();
			const second = heldJson();
			const answers = [first, second];
			const box = renderBox(json(status(LISTED)), () => {
				const next = answers.shift();
				if (!next) throw new Error("a third list read");
				return next.response;
			});
			const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
			await user.type(box, "/re");
			await screen.findByRole("status", { name: "Loading skills" });
			first.release({ state: "unreported" });
			await waitFor(() => expect(answers).toHaveLength(1));
			// Still loading: never "isn't in the list", never the error.
			expect(
				screen.getByRole("status", { name: "Loading skills" }),
			).toBeInTheDocument();
			expect(screen.queryByText(/isn't in the list/)).toBeNull();
			expect(screen.queryByText("Couldn't read the skills")).toBeNull();
			// Read again while the picker is open.
			await vi.advanceTimersByTimeAsync(SKILLS_MOVED_POLL_MS);
			await waitFor(() => expect(answers).toHaveLength(0));
			second.release(LIST);
			await screen.findByRole("listbox", { name: "Skills" });
		} finally {
			vi.useRealTimers();
		}
	});

	it("a new revision shows loading, never the last one's rows", async () => {
		let said: AgentSkillsState = LISTED;
		const r2 = heldJson();
		const box = renderBox(
			async () => json(status(said))(),
			async () => (said === LISTED ? json(LIST)() : r2.response),
		);
		const user = userEvent.setup();
		await user.type(box, "/re");
		await screen.findByRole("option", { name: /\/rereview/ });
		// A new agent with other skills: the status names r2.
		said = { state: "listed", rev: "r2", count: 1 };
		await act(() =>
			client.refetchQueries({ queryKey: agentStatusQuery.queryKey }),
		);
		await screen.findByRole("status", { name: "Loading skills" });
		expect(screen.queryByRole("option")).toBeNull();
		r2.release({
			state: "listed",
			rev: "r2",
			skills: [{ name: "release", description: "d" }],
		});
		expect(
			await screen.findByRole("option", { name: /\/release/ }),
		).toBeInTheDocument();
		expect(screen.queryByRole("option", { name: /\/rereview/ })).toBeNull();
	});

	it("pending: loading with aria-busy, and the line under it; the list isn't read", async () => {
		const box = renderBox(json(status({ state: "pending" })));
		const user = userEvent.setup();
		await user.type(box, "/re");
		await screen.findByRole("status", { name: "Loading skills" });
		expect(screen.getByTestId("skill-picker-loading")).toHaveAttribute(
			"aria-busy",
			"true",
		);
		expect(
			screen.getByText("Ctrl+Enter sends /re as typed"),
		).toBeInTheDocument();
		expect(screen.queryByText(/reports no skills/)).toBeNull();
		expect(reads).not.toContain("skills");
	});

	it("the three non-list states; plain Enter never sends in them", async () => {
		const user = userEvent.setup();
		let box = renderBox(json(status({ state: "listed", rev: "r0", count: 0 })));
		await user.type(box, "/re");
		expect(
			await screen.findByText("Claude Code reports no skills"),
		).toBeInTheDocument();
		expect(
			screen.getByText("Ctrl+Enter sends /re as typed"),
		).toBeInTheDocument();
		await user.keyboard("{Enter}");
		expect(sent).toEqual([]);
		cleanup();

		box = renderBox(json(status({ state: "unreported" })));
		await user.type(box, "/rerevue");
		expect(
			await screen.findByText("/rerevue isn't in the list"),
		).toBeInTheDocument();
		expect(
			screen.getByText("Ctrl+Enter sends it as typed"),
		).toBeInTheDocument();
		cleanup();

		box = renderBox(json(status(LISTED)));
		await user.type(box, "/zz");
		expect(
			await screen.findByText("/zz isn't in the list"),
		).toBeInTheDocument();
		expect(
			screen.getByText("Ctrl+Enter sends it as typed"),
		).toBeInTheDocument();
		// Enter is the box's own: a new line, nothing sent.
		await user.keyboard("{Enter}");
		expect(sent).toEqual([]);
		expect(box).toHaveValue("/zz\n");
		// Ctrl+Enter sends what's typed, as the line says.
		await user.keyboard("{Control>}{Enter}{/Control}");
		expect(sent).toEqual(["/zz\n"]);
	});

	it("plain Enter while loading never sends", async () => {
		const held = heldJson();
		const box = renderBox(() => held.response);
		const user = userEvent.setup();
		await user.type(box, "/rer");
		await screen.findByRole("status", { name: "Loading skills" });
		await user.keyboard("{Enter}");
		expect(sent).toEqual([]);
		held.release(status(LISTED));
	});

	it("a failed read is an error: not the spinner, not empty", async () => {
		const user = userEvent.setup();
		let box = renderBox(json({ error: "boom" }, 500));
		await user.type(box, "/re");
		expect(
			await screen.findByText("Couldn't read the skills"),
		).toBeInTheDocument();
		expect(screen.queryByRole("status", { name: "Loading skills" })).toBeNull();
		expect(
			screen.queryByText(/reports no skills|isn't in the list/),
		).toBeNull();
		expect(
			screen.getByText("Ctrl+Enter sends /re as typed"),
		).toBeInTheDocument();
		cleanup();

		box = renderBox(json(status(LISTED)), json({ error: "boom" }, 500));
		await user.type(box, "/re");
		expect(
			await screen.findByText("Couldn't read the skills"),
		).toBeInTheDocument();
		expect(screen.queryByRole("status", { name: "Loading skills" })).toBeNull();
	});

	it("the box is a combobox over the picker, in every state", async () => {
		const held = heldJson();
		const box = renderBox(() => held.response);
		const user = userEvent.setup();
		expect(box).toHaveAttribute("aria-expanded", "false");
		expect(box).toHaveAttribute("aria-autocomplete", "list");
		await user.type(box, "/re");
		await screen.findByRole("status", { name: "Loading skills" });
		expect(box).toHaveAttribute("aria-expanded", "true");
		const controls = box.getAttribute("aria-controls");
		expect(controls && document.getElementById(controls)).toBe(
			screen.getByTestId("skill-picker"),
		);
		expect(box).not.toHaveAttribute("aria-activedescendant");
		held.release(status(LISTED));
		const row = (await screen.findAllByRole("option"))[0];
		expect(box.getAttribute("aria-activedescendant")).toBe(row?.id);
	});

	it("an IME's Enter (keyCode 229) never picks", async () => {
		const box = renderBox(json(status(LISTED)));
		const user = userEvent.setup();
		await user.type(box, "/rer");
		await screen.findByRole("listbox");
		fireEvent.keyDown(box, { key: "Enter", keyCode: 229 });
		expect(box).toHaveValue("/rer");
		expect(screen.getByRole("listbox")).toBeInTheDocument();
	});

	it("agent text is plain text", async () => {
		const box = renderBox(
			...listing({
				state: "listed",
				rev: "evil",
				skills: [
					{
						name: "evil",
						description: "<img src=x onerror=alert(1)>",
						hint: "<b>hint</b>",
					},
				],
			}),
		);
		const user = userEvent.setup();
		await user.type(box, "/ev");
		const row = await screen.findByRole("option");
		expect(row.textContent).toContain("<img src=x onerror=alert(1)>");
		expect(document.querySelector("img")).toBeNull();
		await user.keyboard("{Enter}");
		expect(screen.getByTestId("skill-hint").textContent).toContain(
			"<b>hint</b>",
		);
		expect(screen.getByTestId("skill-hint").querySelector("b")).toBeNull();
	});

	it("the hint shows once a name is picked", async () => {
		const box = renderBox(json(status(LISTED)));
		const user = userEvent.setup();
		await user.type(box, "/rer");
		await screen.findByRole("listbox");
		await user.keyboard("{Enter}");
		expect(screen.getByTestId("placeholder")).toHaveTextContent(
			"what to focus on (optional)",
		);
		expect(screen.getByTestId("skill-hint")).toHaveTextContent(
			"/rereview what to focus on (optional)",
		);
		await user.type(box, "x");
		expect(screen.getByTestId("placeholder")).toHaveTextContent("");
		expect(screen.queryByTestId("skill-hint")).toBeNull();
	});
});
