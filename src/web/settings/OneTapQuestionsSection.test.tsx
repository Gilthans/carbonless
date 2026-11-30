// @vitest-environment jsdom

import { QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectLoadingThen, heldJson } from "../../../test/loading";
import {
	DEFAULT_QUESTIONS,
	type LatestSkills,
	QUESTION_LISTS,
	type QuestionList,
	type QuestionsAnswer,
} from "../../shared/quickQuestions";
import { newQueryClient } from "../queryClient";
import {
	CONFIRM_MS,
	OneTapQuestionsSection,
	UNDO_MS,
} from "./OneTapQuestionsSection";

/** A fake crb: its lists in memory, every write logged; `fail` refuses writes. */
function serve(
	opts: {
		read?: () => Promise<Response>;
		latest?: LatestSkills;
		fail?: () => boolean;
	} = {},
) {
	const own: Partial<Record<QuestionList, string[]>> = {};
	const answer = (): QuestionsAnswer => {
		const lists = {} as QuestionsAnswer["lists"];
		const edited = {} as QuestionsAnswer["edited"];
		for (const l of QUESTION_LISTS) {
			lists[l] = own[l] ?? [...DEFAULT_QUESTIONS[l]];
			edited[l] = own[l] !== undefined;
		}
		return { lists, edited };
	};
	const writes: Array<{ method: string; list: string; questions?: string[] }> =
		[];
	const json = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), { status });
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: RequestInit) => {
			const method = init?.method ?? "GET";
			if (url === "/api/questions") {
				return opts.read ? opts.read() : json(answer());
			}
			if (url === "/api/skills/latest") {
				return json({ latest: opts.latest ?? null });
			}
			const m = /^\/api\/questions\/(\w+)$/.exec(url);
			if (m) {
				const list = m[1] as QuestionList;
				if (opts.fail?.()) return json({ error: "disk full" }, 500);
				if (method === "PUT") {
					const { questions } = JSON.parse(String(init?.body));
					writes.push({ method, list, questions });
					own[list] = questions;
				} else {
					writes.push({ method, list });
					delete own[list];
				}
				return json(answer());
			}
			return json({}, 404);
		}),
	);
	return { writes, own };
}

function show() {
	render(
		<QueryClientProvider client={newQueryClient()}>
			<OneTapQuestionsSection />
		</QueryClientProvider>,
	);
	return userEvent.setup();
}

const block = (list: QuestionList) => screen.getByTestId(`one-tap-${list}`);
const texts = (list: QuestionList) =>
	within(block(list))
		.queryAllByTestId("one-tap-entry-text")
		.map((b) => b.textContent);
const entry = (list: QuestionList, text: string) =>
	within(block(list))
		.getAllByTestId("one-tap-entry")
		.find(
			(li) =>
				within(li).queryByTestId("one-tap-entry-text")?.textContent === text,
		) as HTMLElement;
const ready = () => screen.findByTestId("one-tap-span");

beforeEach(() => {
	window.location.hash = "";
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("One-tap questions on Global settings (CAR-204)", () => {
	it("loading: skeleton rows, never an empty or a default list; then the three lists", async () => {
		const held = heldJson();
		serve({ read: () => held.response });
		show();
		await expectLoadingThen({
			loading: () => screen.queryByTestId("one-tap-loading"),
			empty: [
				() => screen.queryByTestId("one-tap-entry"),
				() => screen.queryByText("Explain this code please"),
			],
			release: () =>
				held.release({
					lists: {
						span: ["Mine"],
						newPr: [...DEFAULT_QUESTIONS.newPr],
						rereview: [],
					},
					edited: { span: true, newPr: false, rereview: true },
				}),
			result: () => screen.queryByTestId("one-tap-span"),
		});
		expect(screen.getByTestId("settings-one-tap")).not.toHaveAttribute(
			"aria-busy",
		);
		expect(texts("span")).toEqual(["Mine"]);
		expect(texts("newPr")).toEqual([...DEFAULT_QUESTIONS.newPr]);
		expect(texts("rereview")).toEqual([]);
		// Reset only on an edited list.
		expect(
			within(block("span")).getByRole("button", {
				name: "Reset Code selection",
			}),
		).toBeInTheDocument();
		expect(
			within(block("newPr")).queryByRole("button", { name: /^Reset/ }),
		).toBeNull();
	});

	it("a failed read is an error with Retry", async () => {
		let fail = true;
		serve({
			read: async () =>
				fail
					? new Response(JSON.stringify({ error: "no config" }), {
							status: 500,
						})
					: new Response(
							JSON.stringify({
								lists: { ...DEFAULT_QUESTIONS },
								edited: { span: false, newPr: false, rereview: false },
							}),
						),
		});
		const user = show();
		const error = await screen.findByTestId("one-tap-read-error");
		expect(error).toHaveTextContent("no config");
		expect(screen.queryByTestId("one-tap-loading")).toBeNull();
		fail = false;
		await user.click(within(error).getByRole("button", { name: "Retry" }));
		await ready();
	});

	it("edit in place: Enter saves, Shift+Enter is a newline, Escape cancels", async () => {
		const { writes } = serve();
		const user = show();
		await ready();
		const first = within(entry("span", "Why this change?")).getByRole(
			"button",
			{ name: "Edit question" },
		);
		await user.click(first);
		const box = screen.getByRole("textbox", { name: "Question" });
		expect(box).toHaveFocus();
		await user.clear(box);
		await user.type(box, "Why?{Shift>}{Enter}{/Shift}Link the commit{Enter}");
		await waitFor(() => expect(writes).toHaveLength(1));
		expect(writes[0]).toEqual({
			method: "PUT",
			list: "span",
			questions: [
				"Explain this code please",
				"Why?\nLink the commit",
				"What calls this?",
				"Is this tested?",
			],
		});
		// Settings shows it with its newline.
		await waitFor(() => expect(texts("span")[1]).toBe("Why?\nLink the commit"));
		// Escape: nothing saved.
		await user.click(
			within(entry("span", "Is this tested?")).getByRole("button", {
				name: "Edit question",
			}),
		);
		await user.type(screen.getByRole("textbox", { name: "Question" }), " x");
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("textbox", { name: "Question" })).toBeNull();
		expect(texts("span")[3]).toBe("Is this tested?");
		expect(writes).toHaveLength(1);
	});

	it("leaving the field saves; the same text twice is refused inline; too long too", async () => {
		const { writes } = serve();
		const user = show();
		await ready();
		await user.click(
			within(entry("span", "What calls this?")).getByRole("button", {
				name: "Edit question",
			}),
		);
		const box = screen.getByRole("textbox", { name: "Question" });
		await user.clear(box);
		await user.type(box, " Why this change? {Enter}");
		expect(screen.getByTestId("one-tap-note")).toHaveTextContent(
			"Already in the list",
		);
		expect(box).toHaveAttribute("aria-invalid", "true");
		await user.clear(box);
		await user.click(box);
		await user.paste("y".repeat(2001));
		await user.keyboard("{Enter}");
		expect(screen.getByTestId("one-tap-note")).toHaveTextContent("Too long");
		expect(writes).toHaveLength(0);
		await user.clear(box);
		await user.type(box, "Who calls this?");
		await user.click(document.body);
		await waitFor(() => expect(writes).toHaveLength(1));
		expect(writes[0]?.questions?.[2]).toBe("Who calls this?");
	});

	it("Add opens a field at the end; an entry left empty is dropped", async () => {
		const { writes } = serve();
		const user = show();
		await ready();
		const add = within(block("rereview")).getByRole("button", {
			name: "Add question",
		});
		await user.click(add);
		await user.keyboard("{Enter}");
		expect(screen.queryByRole("textbox", { name: "Question" })).toBeNull();
		expect(writes).toHaveLength(0);
		await user.click(
			within(block("rereview")).getByRole("button", { name: "Add question" }),
		);
		await user.type(
			screen.getByRole("textbox", { name: "Question" }),
			"/rereview{Enter}",
		);
		await waitFor(() => expect(writes).toHaveLength(1));
		expect(writes[0]?.questions).toEqual([
			...DEFAULT_QUESTIONS.rereview,
			"/rereview",
		]);
		// The skill as its pill.
		const pill = within(entry("rereview", "/rereview")).getByTestId(
			"skill-pill",
		);
		expect(pill).toHaveTextContent("/rereview");
	});

	it("reorders with the arrows, disabled at the ends", async () => {
		const { writes } = serve();
		const user = show();
		await ready();
		const top = entry("newPr", DEFAULT_QUESTIONS.newPr[0] as string);
		expect(within(top).getByRole("button", { name: "Move up" })).toBeDisabled();
		const last = entry("newPr", DEFAULT_QUESTIONS.newPr[2] as string);
		expect(
			within(last).getByRole("button", { name: "Move down" }),
		).toBeDisabled();
		const down = within(top).getByRole("button", { name: "Move down" });
		await user.click(down);
		await waitFor(() => expect(writes).toHaveLength(1));
		expect(writes[0]?.questions).toEqual([
			DEFAULT_QUESTIONS.newPr[1],
			DEFAULT_QUESTIONS.newPr[0],
			DEFAULT_QUESTIONS.newPr[2],
		]);
		// The moved entry's arrow keeps focus.
		expect(
			within(entry("newPr", DEFAULT_QUESTIONS.newPr[0] as string)).getByRole(
				"button",
				{ name: "Move down" },
			),
		).toHaveFocus();
	});

	it("Remove asks first; Escape cancels; a second press removes, then Undo puts it back", async () => {
		const { writes } = serve();
		const user = show();
		await ready();
		const li = () => entry("span", "What calls this?");
		await user.click(within(li()).getByRole("button", { name: "Remove" }));
		expect(within(li()).getByRole("button", { name: "Remove?" })).toBeVisible();
		await user.keyboard("{Escape}");
		expect(within(li()).queryByRole("button", { name: "Remove?" })).toBeNull();
		await user.click(within(li()).getByRole("button", { name: "Remove" }));
		// A press elsewhere cancels too.
		await user.click(screen.getByText("Code selection"));
		expect(within(li()).queryByRole("button", { name: "Remove?" })).toBeNull();
		expect(writes).toHaveLength(0);
		await user.click(within(li()).getByRole("button", { name: "Remove" }));
		await user.click(within(li()).getByRole("button", { name: "Remove?" }));
		await waitFor(() => expect(writes).toHaveLength(1));
		expect(texts("span")).not.toContain("What calls this?");
		await user.click(
			within(block("span")).getByRole("button", { name: /^Undo/ }),
		);
		await waitFor(() => expect(writes).toHaveLength(2));
		expect(writes[1]?.questions).toEqual([...DEFAULT_QUESTIONS.span]);
		expect(within(block("span")).queryByRole("button", { name: /^Undo/ })).toBe(
			null,
		);
	});

	it("the confirmation and the Undo each end after a few seconds", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const { writes } = serve();
		const user = userEvent.setup({
			advanceTimers: vi.advanceTimersByTime.bind(vi),
		});
		render(
			<QueryClientProvider client={newQueryClient()}>
				<OneTapQuestionsSection />
			</QueryClientProvider>,
		);
		await ready();
		const li = () => entry("span", "Is this tested?");
		await user.click(within(li()).getByRole("button", { name: "Remove" }));
		act(() => {
			vi.advanceTimersByTime(CONFIRM_MS + 10);
		});
		expect(within(li()).queryByRole("button", { name: "Remove?" })).toBeNull();
		await user.click(within(li()).getByRole("button", { name: "Remove" }));
		await user.click(within(li()).getByRole("button", { name: "Remove?" }));
		await waitFor(() => expect(writes).toHaveLength(1));
		expect(
			within(block("span")).getByRole("button", { name: /^Undo/ }),
		).toBeVisible();
		act(() => {
			vi.advanceTimersByTime(UNDO_MS + 10);
		});
		expect(within(block("span")).queryByRole("button", { name: /^Undo/ })).toBe(
			null,
		);
	});

	it("Reset asks first, returns the defaults, then Undo restores the edited list", async () => {
		const { writes, own } = serve();
		own.span = ["Mine", "/rereview"];
		const user = show();
		await ready();
		expect(texts("span")).toEqual(["Mine", "/rereview"]);
		await user.click(
			within(block("span")).getByRole("button", {
				name: "Reset Code selection",
			}),
		);
		const confirm = within(block("span")).getByRole("button", {
			name: "Reset Code selection?",
		});
		expect(confirm).toHaveTextContent("Reset?");
		expect(writes).toHaveLength(0);
		await user.click(confirm);
		await waitFor(() =>
			expect(writes).toEqual([{ method: "DELETE", list: "span" }]),
		);
		await waitFor(() =>
			expect(texts("span")).toEqual([...DEFAULT_QUESTIONS.span]),
		);
		await user.click(
			within(block("span")).getByRole("button", { name: /^Undo/ }),
		);
		await waitFor(() => expect(writes).toHaveLength(2));
		expect(writes[1]).toEqual({
			method: "PUT",
			list: "span",
			questions: ["Mine", "/rereview"],
		});
	});

	it("a failed save keeps the reviewer's version on screen, with Retry", async () => {
		let fail = true;
		const { writes } = serve({ fail: () => fail });
		const user = show();
		await ready();
		await user.click(
			within(entry("span", "Why this change?")).getByRole("button", {
				name: "Move up",
			}),
		);
		const error = await within(block("span")).findByTestId(
			"one-tap-save-error",
		);
		expect(error).toHaveTextContent("disk full");
		expect(texts("span")[0]).toBe("Why this change?");
		fail = false;
		await user.click(within(error).getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(writes).toHaveLength(1));
		await waitFor(() =>
			expect(within(block("span")).queryByTestId("one-tap-save-error")).toBe(
				null,
			),
		);
		expect(texts("span")[0]).toBe("Why this change?");
	});

	it("a saving list shows a spinner by its name", async () => {
		serve();
		const held = heldJson();
		const fetchNow = globalThis.fetch;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) =>
				init?.method === "PUT" ? held.response : fetchNow(url, init),
			),
		);
		const user = show();
		await ready();
		await user.click(
			within(entry("span", "Why this change?")).getByRole("button", {
				name: "Move up",
			}),
		);
		expect(
			within(block("span")).getByRole("status", {
				name: "Saving Code selection",
			}),
		).toBeInTheDocument();
		held.release({
			lists: { ...DEFAULT_QUESTIONS },
			edited: { span: true, newPr: false, rereview: false },
		});
		await waitFor(() =>
			expect(
				within(block("span")).queryByRole("status", {
					name: "Saving Code selection",
				}),
			).toBeNull(),
		);
	});

	it("#one-tap-<list> focuses that list's name once the lists are on screen", async () => {
		window.location.hash = "#one-tap-rereview";
		serve();
		show();
		await ready();
		await waitFor(() => expect(screen.getByText("Re-review")).toHaveFocus());
	});

	it("/ in an entry lists the latest skill list, naming whose; a pick inserts it", async () => {
		serve({
			latest: {
				agent: "claude",
				at: new Date(Date.now() - 2 * 3600_000).toISOString(),
				skills: [
					{ name: "rereview", description: "Again" },
					{ name: "explain-deep", description: "Deeper" },
				],
			},
		});
		const user = show();
		await ready();
		await user.click(
			within(block("span")).getByRole("button", { name: "Add question" }),
		);
		const box = screen.getByRole("textbox", { name: "Question" });
		await user.type(box, "/re");
		const picker = await screen.findByTestId("skill-picker");
		expect(within(picker).getByTestId("skill-picker-from")).toHaveTextContent(
			/^claude·2 hours ago$/,
		);
		await waitFor(() =>
			expect(within(picker).getAllByRole("option")).toHaveLength(1),
		);
		// No "sends as typed": nothing is sent from here.
		expect(picker).not.toHaveTextContent(/sends/);
		await user.keyboard("{Enter}");
		expect(box).toHaveValue("/rereview ");
	});

	it("with no list yet, the picker says so and any /name can be typed", async () => {
		const { writes } = serve();
		const user = show();
		await ready();
		await user.click(
			within(block("span")).getByRole("button", { name: "Add question" }),
		);
		const box = screen.getByRole("textbox", { name: "Question" });
		await user.type(box, "/mine");
		expect(
			await screen.findByTestId("skill-picker-nolatest"),
		).toHaveTextContent("No skill list yet: connect an agent in a review");
		await user.keyboard("{Enter}");
		await waitFor(() => expect(writes).toHaveLength(1));
		expect(writes[0]?.questions?.at(-1)).toBe("/mine");
	});
});
