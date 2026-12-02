// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultQuestions, seedQuestions } from "../../../test/quickQuestions";
import type { SessionInfo } from "../../shared/types";
import { sessionQuery } from "../api";
import type { CodeSpan } from "../files/selectionActions";
import { AgentComposer } from "./AgentComposer";
import { resetAgentWrites } from "./agentWrites";
import { openAgentComposer, resetAgentComposers } from "./askAgentAction";
import { questionsQuery } from "./questionsApi";

const lineSpan: CodeSpan = {
	path: "src/a.ts",
	commit: "h2",
	subject: "line",
	startSide: "RIGHT",
	startLine: 3,
	side: "RIGHT",
	line: 5,
};
const fileSpan: CodeSpan = { path: "src/a.ts", commit: "h2", subject: "file" };

let posts: string[];

beforeEach(() => {
	posts = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string, init?: RequestInit) => {
			if ((init?.method ?? "GET") !== "GET") posts.push(String(input));
			return new Promise<Response>(() => {});
		}),
	);
	Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
	cleanup();
	resetAgentComposers();
	resetAgentWrites();
	vi.unstubAllGlobals();
});

function show(span: CodeSpan, span_?: string[]) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	client.setQueryData(sessionQuery.queryKey, {
		viewer: "octo",
		snapshotHead: "h2",
		patchsets: [{ number: 1, head: "h2" }],
	} as unknown as SessionInfo);
	seedQuestions(client);
	if (span_) {
		client.setQueryData(questionsQuery.queryKey, {
			...defaultQuestions(),
			lists: { ...defaultQuestions().lists, span: span_ },
		});
	}
	let id = "";
	act(() => {
		id = openAgentComposer(span);
	});
	render(
		<QueryClientProvider client={client}>
			<AgentComposer clientId={id} span={span} quote="const a = 1;" />
		</QueryClientProvider>,
	);
	return userEvent.setup();
}

const box = () =>
	screen.getByRole("textbox", {
		name: "Ask your agent",
	}) as HTMLTextAreaElement;
const chip = (name: string) =>
	within(screen.getByTestId("agent-composer")).getByRole("button", { name });

describe("the Ask agent composer's one-tap questions (CAR-203)", () => {
	it.each([
		["a line range", lineSpan],
		["a file", fileSpan],
	])("show on %s", (_, span) => {
		show(span);
		expect(
			within(screen.getByTestId("agent-quick-questions"))
				.getAllByRole("button")
				.map((b) => b.textContent),
		).toEqual([
			"Explain this code please",
			"Why this change?",
			"What calls this?",
			"Is this tested?",
		]);
	});

	it("a tap fills an empty box, appends to a typed one, keeps focus at the end, and sends nothing", async () => {
		const user = show(lineSpan);
		await user.click(chip("What calls this?"));
		expect(box()).toHaveValue("What calls this?");
		expect(box()).toHaveFocus();
		expect(box().selectionStart).toBe("What calls this?".length);
		expect(screen.getByTestId("agent-composer-ask")).toBeEnabled();
		await user.click(chip("Is this tested?"));
		expect(box()).toHaveValue("What calls this?\nIs this tested?");
		expect(box()).toHaveFocus();
		expect(box().selectionEnd).toBe(box().value.length);
		expect(posts).toEqual([]);
		// Sending stays the reviewer's: Ask sends what the box holds.
		await user.click(screen.getByTestId("agent-composer-ask"));
		expect(posts).toHaveLength(1);
	});

	it("a tap after typing goes on a new line", async () => {
		const user = show(lineSpan);
		await user.type(box(), "Hmm.");
		await user.click(chip("Why this change?"));
		expect(box()).toHaveValue("Hmm.\nWhy this change?");
		expect(posts).toEqual([]);
	});

	it("a chip's mousedown is prevented: the box keeps focus (no phone keyboard bounce)", () => {
		show(lineSpan);
		box().focus();
		const chipEl = chip("Why this change?");
		expect(fireEvent.mouseDown(chipEl)).toBe(false);
		expect(box()).toHaveFocus();
	});
});

describe("the reviewer's one-tap questions (CAR-204)", () => {
	it("shows the reviewer's span list, a pen to Settings at its end", () => {
		show(lineSpan, ["/rereview", "Two\nlines"]);
		expect(
			within(screen.getByTestId("agent-quick-questions"))
				.getAllByRole("button")
				.map((b) => b.textContent),
		).toEqual(["/rereview", "Two lines"]);
		expect(
			screen.getByRole("link", { name: "Edit one-tap questions" }),
		).toHaveAttribute("href", "/settings#one-tap-span");
	});

	it("a multi-line question goes in with its newlines", async () => {
		const user = show(lineSpan, ["Two\nlines"]);
		await user.click(chip("Two lines"));
		expect(box()).toHaveValue("Two\nlines");
	});

	it("a skill goes first, the typed text after it; it replaces a call already there", async () => {
		const user = show(lineSpan, ["/rereview", "/explain"]);
		await user.type(box(), "also check the tests");
		await user.click(chip("/rereview"));
		expect(box()).toHaveValue("/rereview also check the tests");
		await user.click(chip("/explain"));
		expect(box()).toHaveValue("/explain also check the tests");
		expect(posts).toEqual([]);
	});

	it("an emptied list leaves only the pen", () => {
		show(lineSpan, []);
		expect(screen.queryByTestId("agent-quick-question")).toBeNull();
		expect(
			screen.getByRole("link", { name: "Edit one-tap questions" }),
		).toBeInTheDocument();
	});
});
