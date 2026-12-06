// @vitest-environment jsdom

import { QueryClientProvider } from "@tanstack/react-query";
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
import { expectLoadingThen, heldJson } from "../../../test/loading";
import { quietFor } from "../../../test/sleep";
import {
	DEFAULT_QUESTIONS,
	type QuestionList,
	type QuestionsAnswer,
} from "../../shared/quickQuestions";
import { newQueryClient } from "../queryClient";
import { OneTapQuestions, QuickQuestionChips } from "./QuickQuestionChips";

const SHORT = "Why this change?";
const LONG =
	"Please confirm all comments I wrote have been addressed and highlight those that haven't";

// jsdom has no layout: a chip's text is 6px a character (plus `rounding`)
// on a line `width` wide, less the chevron's 28px while it shows, and a
// resize tells every observer.
let width = 200;
let rounding = 0;
const chevron = (el: HTMLElement) =>
	el.closest("li")?.querySelector("[data-testid=agent-quick-question-more]")
		? 28
		: 0;
const observers = new Set<() => void>();
function resize(to: number) {
	width = to;
	act(() => {
		for (const cb of observers) cb();
	});
}

beforeEach(() => {
	width = 200;
	rounding = 0;
	vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(
		function (this: HTMLElement) {
			return (this.textContent ?? "").length * 6 + rounding;
		},
	);
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(
		function (this: HTMLElement) {
			return Math.min(
				width - chevron(this),
				(this.textContent ?? "").length * 6,
			);
		},
	);
	vi.stubGlobal(
		"ResizeObserver",
		class {
			cb: () => void;
			constructor(cb: () => void) {
				this.cb = cb;
			}
			observe() {
				observers.add(this.cb);
			}
			disconnect() {
				observers.delete(this.cb);
			}
		},
	);
});

afterEach(() => {
	cleanup();
	observers.clear();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

function show(questions = [SHORT, LONG]) {
	const onPick = vi.fn();
	render(<QuickQuestionChips questions={questions} onPick={onPick} />);
	return { onPick, user: userEvent.setup() };
}
const chip = (q: string) =>
	screen
		.getAllByTestId("agent-quick-question")
		.find((b) => b.textContent === q) as HTMLElement;
const item = (q: string) => chip(q).closest("li") as HTMLElement;
const more = (q: string) =>
	within(item(q)).queryByRole("button", { name: /Show (more|less)/ });

describe("long question chips (CAR-203 follow-up)", () => {
	it("a long chip is one line with an ellipsis and Show more; a short one has neither", () => {
		show();
		const longText = within(chip(LONG)).getByTestId(
			"agent-quick-question-text",
		);
		expect(longText).toHaveClass("truncate");
		const toggle = more(LONG);
		expect(toggle).toHaveAccessibleName("Show more");
		expect(toggle).toHaveAttribute("aria-expanded", "false");
		expect(more(SHORT)).toBeNull();
	});

	it("the chip's name is the whole question, cut or not", () => {
		show();
		expect(more(LONG)).not.toBeNull();
		expect(screen.getByRole("button", { name: LONG })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: SHORT })).toBeInTheDocument();
	});

	it("Show more unfolds without picking, keeps focus where it was, then Show less folds", async () => {
		const { onPick, user } = show();
		const toggle = more(LONG) as HTMLElement;
		const down = fireEvent.mouseDown(toggle);
		// preventDefault: the Ask box keeps focus.
		expect(down).toBe(false);
		await user.click(toggle);
		expect(onPick).not.toHaveBeenCalled();
		expect(toggle).toHaveAccessibleName("Show less");
		expect(toggle).toHaveAttribute("aria-expanded", "true");
		expect(
			within(chip(LONG)).getByTestId("agent-quick-question-text"),
		).not.toHaveClass("truncate");
		await user.click(toggle);
		expect(onPick).not.toHaveBeenCalled();
		expect(more(LONG)).toHaveAccessibleName("Show more");
		expect(
			within(chip(LONG)).getByTestId("agent-quick-question-text"),
		).toHaveClass("truncate");
	});

	it("tapping a cut chip picks the whole question", async () => {
		const { onPick, user } = show();
		expect(more(LONG)).not.toBeNull();
		await user.click(chip(LONG));
		expect(onPick).toHaveBeenCalledExactlyOnceWith(LONG);
	});

	it("is measured again on a resize: cut on a phone, whole on a desktop", () => {
		show();
		expect(more(LONG)).not.toBeNull();
		resize(2000);
		expect(more(LONG)).toBeNull();
		resize(200);
		expect(more(LONG)).not.toBeNull();
	});

	it("a chip that fits once its chevron's room is free is whole again: no cut kept by the chevron itself", () => {
		// 180px of text: cut on a 150px line; whole on a 200px one, though
		// the chevron, while it shows, leaves the text only 172px.
		const MID = "x".repeat(30);
		width = 150;
		show([MID]);
		expect(more(MID)).not.toBeNull();
		resize(200);
		expect(more(MID)).toBeNull();
		expect(
			within(chip(MID)).getByTestId("agent-quick-question-text"),
		).toHaveClass("truncate");
	});

	it("a pixel's rounding is no cut", () => {
		rounding = 1;
		width = 2000;
		show();
		expect(more(LONG)).toBeNull();
	});
});

describe("multi-line questions and skills (CAR-204)", () => {
	it("a chip shows newlines as spaces; a tap picks the question with its newlines", async () => {
		const q = "Line one\nline two";
		const { onPick, user } = show([q]);
		const b = chip("Line one line two");
		expect(b).toHaveAccessibleName("Line one line two");
		await user.click(b);
		expect(onPick).toHaveBeenCalledExactlyOnceWith(q);
	});

	it("a leading /name shows as the skill pill; anything else is plain text", () => {
		show(["/rereview focus", "<b>not html</b>", "/not a/skill"]);
		const pills = screen.getAllByTestId("skill-pill");
		expect(pills.map((p) => p.textContent)).toEqual(["/rereview", "/not"]);
		expect(chip("/rereview focus")).toBeInTheDocument();
		// Reviewer text is text, never markup.
		expect(chip("<b>not html</b>").querySelector("b")).toBeNull();
	});

	it("an empty list shows no chips", () => {
		show([]);
		expect(screen.queryByTestId("agent-quick-questions")).toBeNull();
	});
});

describe("OneTapQuestions: the reviewer's lists (CAR-204)", () => {
	const ANSWER: QuestionsAnswer = {
		lists: {
			span: ["/explain-deep", "Mine"],
			newPr: [...DEFAULT_QUESTIONS.newPr],
			rereview: [],
		},
		edited: { span: true, newPr: false, rereview: true },
	};
	function mount(list: QuestionList | null, answer: () => Promise<Response>) {
		const fetch = vi.fn(async () => answer());
		vi.stubGlobal("fetch", fetch);
		const onPick = vi.fn();
		const client = newQueryClient();
		const result = render(
			<QueryClientProvider client={client}>
				<OneTapQuestions list={list} onPick={onPick} />
			</QueryClientProvider>,
		);
		return { fetch, onPick, client, ...result };
	}
	const pen = () =>
		screen.getByRole("link", { name: "Edit one-tap questions" });

	it("holds the skeleton (never the defaults, never empty) until the lists arrive; the pen at once", async () => {
		const held = heldJson();
		mount("span", () => held.response);
		expect(pen()).toHaveAttribute("href", "/settings#one-tap-span");
		await expectLoadingThen({
			loading: () => screen.queryByTestId("agent-quick-questions-loading"),
			empty: [
				() => screen.queryByTestId("agent-quick-questions"),
				() => screen.queryByText(DEFAULT_QUESTIONS.span[0] as string),
			],
			release: () => held.release(ANSWER),
			result: () => screen.queryByTestId("agent-quick-questions"),
		});
		expect(
			screen.getAllByTestId("agent-quick-question").map((b) => b.textContent),
		).toEqual(["/explain-deep", "Mine"]);
	});

	it("an emptied list leaves only the pen", async () => {
		mount("rereview", async () => new Response(JSON.stringify(ANSWER)));
		await waitForGone();
		expect(screen.queryByTestId("agent-quick-question")).toBeNull();
		expect(pen()).toHaveAttribute("href", "/settings#one-tap-rereview");
	});

	it("loading while which list applies isn't known; the pen goes to the section", async () => {
		mount(null, async () => new Response(JSON.stringify(ANSWER)));
		expect(pen()).toHaveAttribute("href", "/settings#one-tap");
		expect(
			screen.getByTestId("agent-quick-questions-loading"),
		).toBeInTheDocument();
	});

	it("a failed read is an error with Retry, distinct from empty; Retry reads again", async () => {
		let fail = true;
		const { fetch } = mount("span", async () =>
			fail
				? new Response(JSON.stringify({ error: "no" }), { status: 500 })
				: new Response(JSON.stringify(ANSWER)),
		);
		const error = await screen.findByTestId("agent-quick-questions-error");
		expect(error).toHaveTextContent("Questions didn't load");
		expect(screen.queryByTestId("agent-quick-questions-loading")).toBeNull();
		expect(pen()).toBeInTheDocument();
		fail = false;
		await userEvent
			.setup()
			.click(within(error).getByRole("button", { name: "Retry" }));
		expect(await screen.findAllByTestId("agent-quick-question")).toHaveLength(
			2,
		);
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it("a failed refetch keeps the chips already shown (no error over them)", async () => {
		let fail = false;
		const { client } = mount("span", async () =>
			fail
				? new Response(JSON.stringify({ error: "restarting" }), { status: 500 })
				: new Response(JSON.stringify(ANSWER)),
		);
		expect(await screen.findAllByTestId("agent-quick-question")).toHaveLength(
			2,
		);
		fail = true;
		await act(() => client.refetchQueries());
		expect(client.getQueryState(["questions"])?.status).toBe("error");
		// The query tells its readers a moment later: give the error that
		// must not show the window to show in.
		await act(() => quietFor(50, "the read error over the chips"));
		expect(screen.queryByTestId("agent-quick-questions-error")).toBeNull();
		expect(screen.getAllByTestId("agent-quick-question")).toHaveLength(2);
	});

	async function waitForGone() {
		const { waitFor } = await import("@testing-library/react");
		await waitFor(() =>
			expect(screen.queryByTestId("agent-quick-questions-loading")).toBeNull(),
		);
	}
});
