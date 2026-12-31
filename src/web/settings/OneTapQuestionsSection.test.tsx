// @vitest-environment jsdom

import { QueryClientProvider } from "@tanstack/react-query";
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
import { expectLoadingThen, heldJson } from "../../../test/loading";
import { quietFor } from "../../../test/sleep";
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
		/** A write's own answer instead of the fake's (null: the fake's). */
		refuse?: () => Response | null;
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
				const refused = opts.refuse?.();
				if (refused) return refused;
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

function show(client = newQueryClient()) {
	render(
		<QueryClientProvider client={client}>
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
		const last = entry("newPr", DEFAULT_QUESTIONS.newPr.at(-1) as string);
		expect(
			within(last).getByRole("button", { name: "Move down" }),
		).toBeDisabled();
		const down = within(top).getByRole("button", { name: "Move down" });
		await user.click(down);
		await waitFor(() => expect(writes).toHaveLength(1));
		expect(writes[0]?.questions).toEqual([
			DEFAULT_QUESTIONS.newPr[1],
			DEFAULT_QUESTIONS.newPr[0],
			...DEFAULT_QUESTIONS.newPr.slice(2),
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
		const { writes } = serve();
		show();
		await ready();
		// The page's timers only, moved by hand (no real time leaks in):
		// presses go through fireEvent; the fake crb answers in microtasks,
		// flushed by hand (vi.waitFor would move the fake clock).
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const li = () => entry("span", "Is this tested?");
		const press = (name: string) =>
			fireEvent.click(within(li()).getByRole("button", { name }));
		press("Remove");
		act(() => {
			vi.advanceTimersByTime(CONFIRM_MS - 100);
		});
		expect(within(li()).getByRole("button", { name: "Remove?" })).toBeVisible();
		act(() => {
			vi.advanceTimersByTime(200);
		});
		expect(within(li()).queryByRole("button", { name: "Remove?" })).toBeNull();
		press("Remove");
		press("Remove?");
		for (let i = 0; i < 20 && writes.length === 0; i++) {
			await act(async () => {});
		}
		expect(writes).toHaveLength(1);
		const undo = () =>
			within(block("span")).queryByRole("button", { name: /^Undo/ });
		expect(undo()).toBeVisible();
		act(() => {
			vi.advanceTimersByTime(UNDO_MS - 100);
		});
		expect(undo()).toBeVisible();
		act(() => {
			vi.advanceTimersByTime(200);
		});
		expect(undo()).toBeNull();
	});

	it("by keyboard: Enter on ✕ focuses Remove?, Enter removes and focuses Undo; Escape goes back to ✕ (review S3)", async () => {
		const { writes } = serve();
		const user = show();
		await ready();
		const x = within(entry("span", "What calls this?")).getByRole("button", {
			name: "Remove",
		});
		x.focus();
		await user.keyboard("{Enter}");
		const confirm = within(entry("span", "What calls this?")).getByRole(
			"button",
			{ name: "Remove?" },
		);
		expect(confirm).toHaveFocus();
		await user.keyboard("{Escape}");
		expect(
			within(entry("span", "What calls this?")).getByRole("button", {
				name: "Remove",
			}),
		).toHaveFocus();
		await user.keyboard("{Enter}");
		await user.keyboard("{Enter}");
		await waitFor(() => expect(writes).toHaveLength(1));
		const undo = within(block("span")).getByRole("button", { name: /^Undo/ });
		expect(undo).toHaveFocus();
		await user.keyboard("{Enter}");
		await waitFor(() => expect(writes).toHaveLength(2));
		// Back in its place, its ✕ focused.
		expect(
			within(entry("span", "What calls this?")).getByRole("button", {
				name: "Remove",
			}),
		).toHaveFocus();
	});

	it("by keyboard: Reset? then Undo keep focus on the list's own buttons", async () => {
		const { own } = serve();

		own.span = ["Mine"];
		const user = show();
		await ready();
		within(block("span"))
			.getByRole("button", { name: "Reset Code selection" })
			.focus();
		await user.keyboard("{Enter}");
		expect(
			within(block("span")).getByRole("button", {
				name: "Reset Code selection?",
			}),
		).toHaveFocus();
		await user.keyboard("{Enter}");
		await waitFor(() =>
			expect(
				within(block("span")).getByRole("button", { name: /^Undo/ }),
			).toHaveFocus(),
		);
		await user.keyboard("{Enter}");
		await waitFor(() =>
			expect(
				within(block("span")).getByRole("button", {
					name: "Reset Code selection",
				}),
			).toHaveFocus(),
		);
	});

	it("Undo never makes a list longer than 12 (review N1)", async () => {
		const { writes, own } = serve();
		own.span = Array.from({ length: 12 }, (_, i) => `q${i}`);
		const user = show();
		await ready();
		await user.click(
			within(entry("span", "q3")).getByRole("button", { name: "Remove" }),
		);
		await user.click(
			within(entry("span", "q3")).getByRole("button", { name: "Remove?" }),
		);
		await waitFor(() => expect(writes).toHaveLength(1));
		await user.click(
			within(block("span")).getByRole("button", { name: "Add question" }),
		);
		await user.type(
			screen.getByRole("textbox", { name: "Question" }),
			"new{Enter}",
		);
		await waitFor(() => expect(writes).toHaveLength(2));
		const undo = within(block("span")).getByRole("button", { name: /^Undo/ });
		expect(undo).toHaveAttribute("aria-disabled", "true");
		await user.click(undo);
		expect(writes).toHaveLength(2);
		expect(within(block("span")).queryByTestId("one-tap-save-error")).toBe(
			null,
		);
	});

	it("an open edit saves to its own question, though the list moved under it (review N3)", async () => {
		const { writes, own } = serve();
		own.span = ["A", "B", "C"];
		const client = newQueryClient();
		const user = show(client);
		await ready();
		await user.click(
			within(entry("span", "B")).getByRole("button", { name: "Edit question" }),
		);
		// Another tab saved: B is now first.
		own.span = ["B", "A", "C"];
		await act(() => client.refetchQueries());
		await user.type(
			screen.getByRole("textbox", { name: "Question" }),
			" edited{Enter}",
		);
		await waitFor(() => expect(writes).toHaveLength(1));
		expect(writes[0]?.questions).toEqual(["B edited", "A", "C"]);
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

	it("a config.json that doesn't read: that list says so, apart from other save errors, keeps the edit and offers Retry (CAR-376's rule)", async () => {
		let unreadable = true;
		const { writes } = serve({
			refuse: () =>
				unreadable
					? new Response(
							JSON.stringify({ error: "config.json is not valid JSON" }),
							{ status: 409 },
						)
					: null,
		});
		const user = show();
		await ready();
		await user.click(
			within(entry("span", "Why this change?")).getByRole("button", {
				name: "Move up",
			}),
		);
		const error = await within(block("span")).findByTestId(
			"one-tap-config-error",
		);
		expect(error).toHaveTextContent("config.json is not valid JSON");
		expect(error).toHaveAttribute("role", "alert");
		expect(within(block("span")).queryByTestId("one-tap-save-error")).toBe(
			null,
		);
		// Only the list it tried to save.
		expect(within(block("newPr")).queryByTestId("one-tap-config-error")).toBe(
			null,
		);
		// The reviewer's version stays on screen.
		expect(texts("span")[0]).toBe("Why this change?");
		unreadable = false;
		await user.click(within(error).getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(writes).toHaveLength(1));
		await waitFor(() =>
			expect(within(block("span")).queryByTestId("one-tap-config-error")).toBe(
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

	it("a malformed hash is no hash: the lists still show (review S2)", async () => {
		window.location.hash = "#one-tap-%";
		serve();
		show();
		expect(await ready()).toBeInTheDocument();
		expect(texts("span")).toHaveLength(4);
	});

	it("#one-tap focuses the section's heading, not a list's (review N2)", async () => {
		window.location.hash = "#one-tap";
		serve();
		show();
		await ready();
		await waitFor(() =>
			expect(
				screen.getByRole("heading", { name: "One-tap questions" }),
			).toHaveFocus(),
		);
	});

	it("a refetch that fails keeps the picker's list (review S1)", async () => {
		let failLatest = false;
		serve({
			latest: {
				agent: "claude",
				at: new Date().toISOString(),
				skills: [{ name: "rereview", description: "Again" }],
			},
		});
		const base = globalThis.fetch;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) =>
				url === "/api/skills/latest" && failLatest
					? new Response(JSON.stringify({ error: "x" }), { status: 500 })
					: base(url, init),
			),
		);
		const client = newQueryClient();
		const user = show(client);
		await ready();
		await user.click(
			within(block("span")).getByRole("button", { name: "Add question" }),
		);
		await user.type(screen.getByRole("textbox", { name: "Question" }), "/re");
		expect(await screen.findAllByRole("option")).toHaveLength(1);
		failLatest = true;
		await act(() => client.refetchQueries({ queryKey: ["skills", "latest"] }));
		expect(client.getQueryState(["skills", "latest"])?.status).toBe("error");
		// The query tells its readers a moment later: the window for the
		// error that must not show.
		await act(() => quietFor(50, "the picker's error over its list"));
		expect(screen.queryByTestId("skill-picker-error")).toBeNull();
		expect(screen.getAllByRole("option")).toHaveLength(1);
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
