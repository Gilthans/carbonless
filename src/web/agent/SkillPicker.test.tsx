// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type KeyboardEvent, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectLoadingThen, heldJson } from "../../../test/loading";
import type { AgentSkills, AgentStatus } from "../../shared/agent";
import { SkillHint, useSkillPicker } from "./SkillPicker";

const status = (skills?: AgentSkills): AgentStatus => ({
	state: "ready",
	configured: true,
	agent: { name: "Claude Code", version: "1" },
	since: "2026-11-29T10:00:00Z",
	waiting: 0,
	connected: true,
	...(skills ? { skills } : {}),
});

const LISTED: AgentSkills = {
	state: "listed",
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
	const skills = useSkillPicker({ text, setText, box, send });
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

function renderBox(answer: () => Promise<Response>) {
	vi.stubGlobal("fetch", vi.fn(answer));
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<Box />
		</QueryClientProvider>,
	);
	return screen.getByRole("textbox", { name: "Ask agent" });
}
const json = (body: unknown) => async () =>
	new Response(JSON.stringify(body), { status: 200 });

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

	it("pending: loading with aria-busy, and the line under it", async () => {
		const box = renderBox(json(status({ state: "pending" })));
		const user = userEvent.setup();
		await user.type(box, "/re");
		await screen.findByRole("status", { name: "Loading skills" });
		expect(screen.getByTestId("skill-picker-loading")).toHaveAttribute(
			"aria-busy",
			"true",
		);
		expect(screen.getByText("Enter sends /re as typed")).toBeInTheDocument();
		expect(screen.queryByText(/reports no skills/)).toBeNull();
	});

	it("the three non-list states", async () => {
		const user = userEvent.setup();
		let box = renderBox(json(status({ state: "listed", skills: [] })));
		await user.type(box, "/re");
		expect(
			await screen.findByText("Claude Code reports no skills"),
		).toBeInTheDocument();
		expect(screen.getByText("Enter sends /re as typed")).toBeInTheDocument();
		cleanup();

		box = renderBox(json(status({ state: "unreported" })));
		await user.type(box, "/rerevue");
		expect(
			await screen.findByText("/rerevue isn't in the list"),
		).toBeInTheDocument();
		expect(screen.getByText("Enter sends it as typed")).toBeInTheDocument();
		cleanup();

		box = renderBox(json(status(LISTED)));
		await user.type(box, "/zz");
		expect(
			await screen.findByText("/zz isn't in the list"),
		).toBeInTheDocument();
		expect(screen.getByText("Enter sends it as typed")).toBeInTheDocument();
		// As it says: Enter sends what's typed.
		await user.keyboard("{Enter}");
		expect(sent).toEqual(["/zz"]);
	});

	it("agent text is plain text", async () => {
		const box = renderBox(
			json(
				status({
					state: "listed",
					skills: [
						{
							name: "evil",
							description: "<img src=x onerror=alert(1)>",
							hint: "<b>hint</b>",
						},
					],
				}),
			),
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
