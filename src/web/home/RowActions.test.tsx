// @vitest-environment jsdom
import {
	act,
	cleanup,
	fireEvent,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { quietFor } from "../../../test/sleep";
import type { HomeRow, PeopleResult } from "../../shared/home";
import { PersonInput } from "../attention/PersonInput";
import { HomePage } from "./HomePage";
import { repoKey } from "./homeApi";
import { snoozePresets } from "./snooze";
import {
	ago,
	attention,
	type Call,
	fakeApi,
	holder,
	person,
	renderWithQuery,
	repoAnswer,
	row,
	view,
} from "./testing";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const ANNOTATE = "POST /api/home/prs/acme/api/7/annotations";

const base = row({
	number: 7,
	title: "Seven",
	author: person("tomer"),
	attention: attention([holder("noa")]),
	people: { noa: person("noa") },
});

/** Home with one row in Reviewing; annotations answer `answer(op)`. */
function setup(answer: (call: Call) => HomeRow = () => base, r = base) {
	const api = fakeApi(view({ reviewing: [r] }), {
		[ANNOTATE]: (call) => answer(call),
	});
	const { client } = renderWithQuery(<HomePage />);
	return { ...api, client };
}

const posted = (api: ReturnType<typeof setup>) =>
	api.calls
		.filter((c) => `${c.method} ${c.url}` === ANNOTATE)
		.map((c) => c.body);

const gets = (api: ReturnType<typeof setup>) =>
	api.calls.filter((c) => c.method === "GET" && c.url === "/api/home").length;

describe("RowActions", () => {
	it("snoozes to a preset, waking on activity by default, and updates the row in place", async () => {
		const api = setup((call) => ({
			...base,
			hidden: "snoozed",
			annotations: {
				snooze: {
					until: (call.body as { until: string }).until,
					wakeOnActivity: true,
					at: ago(0),
				},
			},
		}));
		await screen.findByText("Seven");
		await userEvent.click(screen.getByRole("button", { name: "Snooze" }));
		const pop = screen.getByRole("dialog", { name: "Snooze" });
		expect(
			within(pop).getByRole("switch", { name: "Wake on activity too" }),
		).toHaveAttribute("aria-checked", "true");
		await userEvent.click(
			within(pop).getByRole("button", { name: /Tomorrow/ }),
		);
		await waitFor(() => expect(posted(api)).toHaveLength(1));
		const tomorrow = snoozePresets(new Date())[0]?.until.toISOString();
		expect(posted(api)[0]).toEqual({
			op: "snooze",
			until: tomorrow,
			wakeOnActivity: true,
		});
		// Moved behind the footer from the answer, without reloading Home.
		await screen.findByRole("button", { name: "1 snoozed" });
		expect(screen.queryByText("Seven")).toBeNull();
		expect(gets(api)).toBe(1);
	});

	it("snoozes without activity when the switch is off", async () => {
		const api = setup();
		await screen.findByText("Seven");
		await userEvent.click(screen.getByRole("button", { name: "Snooze" }));
		const pop = screen.getByRole("dialog", { name: "Snooze" });
		await userEvent.click(within(pop).getByRole("switch"));
		await userEvent.click(
			within(pop).getByRole("button", { name: /In 3 days/ }),
		);
		await waitFor(() => expect(posted(api)).toHaveLength(1));
		expect(posted(api)[0]).toMatchObject({ wakeOnActivity: false });
	});

	it("snoozes to a picked date, at 09:00 local", async () => {
		const api = setup();
		await screen.findByText("Seven");
		await userEvent.click(screen.getByRole("button", { name: "Snooze" }));
		const pop = screen.getByRole("dialog", { name: "Snooze" });
		await userEvent.click(
			within(pop).getByRole("button", { name: /Pick a date/ }),
		);
		const next = new Date();
		next.setDate(next.getDate() + 10);
		const ymd = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, "0")}-${String(next.getDate()).padStart(2, "0")}`;
		await userEvent.type(within(pop).getByLabelText("Snooze until"), ymd);
		await userEvent.click(
			within(pop).getByRole("button", { name: "Snooze to this date" }),
		);
		await waitFor(() => expect(posted(api)).toHaveLength(1));
		const until = new Date(
			next.getFullYear(),
			next.getMonth(),
			next.getDate(),
			9,
		);
		expect(posted(api)[0]).toMatchObject({
			op: "snooze",
			until: until.toISOString(),
		});
	});

	it("saves a note and clears it", async () => {
		const api = setup((call) => ({
			...base,
			annotations: { note: (call.body as { text: string }).text || undefined },
		}));
		await screen.findByText("Seven");
		await userEvent.click(screen.getByRole("button", { name: "Note" }));
		let pop = screen.getByRole("dialog", { name: "Note" });
		await userEvent.type(within(pop).getByRole("textbox"), "needs the QA VM");
		await userEvent.click(within(pop).getByRole("button", { name: "Save" }));
		await screen.findByRole("img", { name: "Note: needs the QA VM" });
		expect(posted(api)[0]).toEqual({ op: "note", text: "needs the QA VM" });

		await userEvent.click(screen.getByRole("button", { name: "Note" }));
		pop = screen.getByRole("dialog", { name: "Note" });
		expect(within(pop).getByRole("textbox")).toHaveValue("needs the QA VM");
		await userEvent.click(within(pop).getByRole("button", { name: "Clear" }));
		await waitFor(() =>
			expect(screen.queryByRole("img", { name: /^Note:/ })).toBeNull(),
		);
		expect(posted(api)[1]).toEqual({ op: "note", text: "" });
	});

	it("wakes a hidden row with Wake up", async () => {
		const snoozed: HomeRow = {
			...base,
			hidden: "snoozed",
			annotations: {
				snooze: {
					until: new Date(Date.now() + 86_400_000).toISOString(),
					wakeOnActivity: true,
					at: ago(10),
				},
			},
		};
		const api = setup(() => base, snoozed);
		await userEvent.click(
			await screen.findByRole("button", { name: "1 snoozed" }),
		);
		await userEvent.click(screen.getByRole("button", { name: "Wake up" }));
		await waitFor(() => expect(posted(api)).toEqual([{ op: "wake" }]));
		expect(await screen.findByTestId("home-row")).toHaveTextContent("Seven");
		expect(screen.queryByRole("button", { name: /snoozed/ })).toBeNull();
	});

	it("on touch, a 40px ⋯ button opens the same three in a bottom sheet", async () => {
		vi.stubGlobal(
			"matchMedia",
			(query: string) =>
				({
					matches:
						!query.includes("hover: hover") && !query.includes("min-width"),
					media: query,
					addEventListener: () => {},
					removeEventListener: () => {},
				}) as unknown as MediaQueryList,
		);
		const api = setup();
		await screen.findByText("Seven");
		expect(screen.queryByRole("button", { name: "Snooze" })).toBeNull();
		const more = screen.getByRole("button", { name: "Actions for #7" });
		expect(more).toHaveClass("h-10", "w-10");
		await userEvent.click(more);
		const sheet = screen.getByRole("dialog", { name: "#7" });
		await userEvent.click(within(sheet).getByRole("button", { name: "Note" }));
		await userEvent.type(within(sheet).getByRole("textbox"), "x");
		await userEvent.click(within(sheet).getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(posted(api)).toEqual([{ op: "note", text: "x" }]),
		);
	});

	it("floats the actions over the row's end, out of its columns, shown on hover and focus", async () => {
		setup();
		await screen.findByText("Seven");
		const r = screen.getByTestId("home-row");
		const bar = within(r)
			.getByRole("button", { name: "Snooze" })
			.closest("[data-row-actions]") as HTMLElement;
		// Takes no room: absolute, not in the row's meta line.
		expect(bar).toHaveClass("absolute");
		expect(within(r).getByTestId("row-meta")).not.toContainElement(bar);
		expect(bar).toHaveClass(
			"opacity-0",
			"pointer-events-none",
			"group-hover:opacity-100",
			"group-focus-within:opacity-100",
		);
		for (const name of ["Snooze", "Note"]) {
			// 40px wherever a finger may press it.
			expect(within(bar).getByRole("button", { name })).toHaveClass(
				"any-pointer-coarse:h-10",
				"any-pointer-coarse:w-10",
			);
		}
		expect(within(bar).queryByRole("button", { name: "Wake up" })).toBeNull();
	});

	it("puts a hidden row's Wake up in the bar, and on touch in the sheet", async () => {
		const snoozed: HomeRow = {
			...base,
			hidden: "snoozed",
			annotations: {
				snooze: {
					until: new Date(Date.now() + 86_400_000).toISOString(),
					wakeOnActivity: true,
					at: ago(10),
				},
			},
		};
		setup(() => base, snoozed);
		await userEvent.click(
			await screen.findByRole("button", { name: "1 snoozed" }),
		);
		const r = screen.getByTestId("home-row-hidden");
		const wake = within(r).getByRole("button", { name: "Wake up" });
		expect(wake.closest("[data-row-actions]")).not.toBeNull();
		expect(within(r).getByTestId("row-meta")).not.toContainElement(wake);
		cleanup();
		vi.stubGlobal(
			"matchMedia",
			(query: string) =>
				({
					matches:
						!query.includes("hover: hover") && !query.includes("min-width"),
					media: query,
					addEventListener: () => {},
					removeEventListener: () => {},
				}) as unknown as MediaQueryList,
		);
		const api = setup(() => base, snoozed);
		await userEvent.click(
			await screen.findByRole("button", { name: "1 snoozed" }),
		);
		const more = screen.getByRole("button", { name: "Actions for #7" });
		expect(more).toHaveClass("absolute", "h-10", "w-10");
		await userEvent.click(more);
		const sheet = screen.getByRole("dialog", { name: "#7" });
		await userEvent.click(
			within(sheet).getByRole("button", { name: "Wake up" }),
		);
		await waitFor(() => expect(posted(api)).toEqual([{ op: "wake" }]));
	});

	it("raises an open popover above the rows after it", async () => {
		setup();
		await screen.findByText("Seven");
		const snooze = screen.getByRole("button", { name: "Snooze" });
		const wrapper = snooze.closest("[data-row-actions]");
		// Closed, over the row above's z-10 icons it overlaps.
		expect(wrapper).toHaveClass("z-20");
		await userEvent.click(snooze);
		// Above every row's z-10 icons, which share its stacking context.
		expect(wrapper).toHaveClass("z-30");
		expect(wrapper).not.toHaveClass("z-20");
	});

	it("Escape closes a popover and focus goes back to its button", async () => {
		setup();
		await screen.findByText("Seven");
		const snooze = screen.getByRole("button", { name: "Snooze" });
		await userEvent.click(snooze);
		await userEvent.keyboard("{Escape}");
		expect(screen.queryByRole("dialog", { name: "Snooze" })).toBeNull();
		expect(snooze).toHaveFocus();
	});

	it("focuses the section's footer when a row moves behind it", async () => {
		setup(() => ({
			...base,
			hidden: "snoozed",
			annotations: {
				snooze: {
					until: new Date(Date.now() + 86_400_000).toISOString(),
					wakeOnActivity: true,
					at: ago(0),
				},
			},
		}));
		await screen.findByText("Seven");
		await userEvent.click(screen.getByRole("button", { name: "Snooze" }));
		const pop = screen.getByRole("dialog", { name: "Snooze" });
		await userEvent.click(within(pop).getAllByRole("button")[0] as HTMLElement);
		await waitFor(() =>
			expect(screen.getByRole("button", { name: "1 snoozed" })).toHaveFocus(),
		);
	});

	it("Pass to replaces Waiting on in the hover actions and the action sheet", async () => {
		setup();
		await screen.findByText("Seven");
		const r = screen.getByTestId("home-row");
		const bar = within(r)
			.getByRole("button", { name: "Snooze" })
			.closest("[data-row-actions]") as HTMLElement;
		expect(
			within(bar)
				.getAllByRole("button")
				.map((b) => b.getAttribute("aria-label")),
		).toEqual(["Pass to…", "Snooze", "Note"]);
		expect(screen.queryByRole("button", { name: "Waiting on" })).toBeNull();
		// It opens the Next line, pre-filled with the set but the viewer.
		await userEvent.click(
			within(bar).getByRole("button", { name: "Pass to…" }),
		);
		const pop = screen.getByRole("dialog", { name: "Pass to…" });
		expect(
			within(pop).getByRole("button", { name: "Remove noa" }),
		).toBeInTheDocument();
		expect(
			within(pop).getByRole("button", { name: "Pass" }),
		).toBeInTheDocument();
		cleanup();
		vi.stubGlobal(
			"matchMedia",
			(query: string) =>
				({
					matches:
						!query.includes("hover: hover") && !query.includes("min-width"),
					media: query,
					addEventListener: () => {},
					removeEventListener: () => {},
				}) as unknown as MediaQueryList,
		);
		setup();
		await screen.findByText("Seven");
		await userEvent.click(
			screen.getByRole("button", { name: "Actions for #7" }),
		);
		const sheet = screen.getByRole("dialog", { name: "#7" });
		expect(
			within(sheet)
				.getAllByRole("button")
				.map((b) => b.textContent),
		).toEqual(["Close", "Pass to…", "Snooze", "Note"]);
		await userEvent.click(
			within(sheet).getByRole("button", { name: "Pass to…" }),
		);
		expect(
			within(sheet).getByRole("group", { name: "Next" }),
		).toBeInTheDocument();
	});

	it("a closed row offers no Pass to…", async () => {
		setup(() => base, {
			...base,
			state: "MERGED",
			attention: attention([], { state: "MERGED" }),
		});
		await screen.findByText("Seven");
		expect(screen.queryByRole("button", { name: "Pass to…" })).toBeNull();
	});

	it("a pass moves the row at once, then the repo is read again", async () => {
		const mine = {
			...base,
			section: "turn" as const,
			attention: attention([holder("dan")]),
		};
		const after = attention([holder("noa", "requested", "dan")]);
		const api = fakeApi(view({ turn: [mine] }), {
			"POST /api/attention/acme/api/7/pass": () => {
				// The server's next read: the row in Reviewing, noa's turn.
				api.state.home = view({
					reviewing: [{ ...mine, attention: after }],
				});
				return { attention: after };
			},
		});
		renderWithQuery(<HomePage />);
		await screen.findByText("Seven");
		const turn = screen.getByRole("region", { name: /^Your turn/ });
		const r = within(turn).getByTestId("home-row");
		const bar = within(r)
			.getByRole("button", { name: "Snooze" })
			.closest("[data-row-actions]") as HTMLElement;
		await userEvent.click(
			within(bar).getByRole("button", { name: "Pass to…" }),
		);
		const pop = screen.getByRole("dialog", { name: "Pass to…" });
		await userEvent.click(
			within(pop).getByRole("button", { name: "Add someone" }),
		);
		await userEvent.type(
			within(pop).getByRole("combobox", { name: "Someone else" }),
			"noa{Enter}",
		);
		await userEvent.click(within(pop).getByRole("button", { name: "Pass" }));
		await waitFor(() =>
			expect(screen.queryByRole("dialog", { name: "Pass to…" })).toBeNull(),
		);
		expect(
			api.calls.find((c) => c.url === "/api/attention/acme/api/7/pass")?.body,
		).toEqual({ next: ["noa"], removed: [], viewer: "dan" });
		// Then the repo, read again, confirms it.
		const at = api.calls.findIndex((c) => c.url.endsWith("/pass"));
		await waitFor(() =>
			expect(
				api.calls
					.slice(at)
					.some((c) => c.url.startsWith("/api/home/repos/acme/api")),
			).toBe(true),
		);
		// Out of Your turn at once: dan no longer holds it.
		expect(
			within(screen.getByRole("region", { name: /^Your turn/ })).queryByTestId(
				"home-row",
			),
		).toBeNull();
		const reviewing = screen.getByRole("region", { name: /^Reviewing/ });
		expect(
			within(reviewing).getByRole("img", {
				name: "noa: review requested by dan",
			}),
		).toBeInTheDocument();
	});

	it("an older read of the row's repo in flight can't undo a write on screen", async () => {
		let release: (v: unknown) => void = () => {};
		const api = setup(() => ({
			...base,
			annotations: { note: "kept" },
		}));
		await screen.findByText("Seven");
		const old = repoAnswer(view({ reviewing: [base] }), "acme/api");
		api.fetch.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					release = () =>
						resolve(
							new Response(JSON.stringify(old), {
								headers: { "content-type": "application/json" },
							}),
						);
				}),
		);
		// A refetch starts (the poll, a focus) and hangs.
		act(() => {
			void api.client.refetchQueries({ queryKey: repoKey("acme/api") });
		});
		await userEvent.click(screen.getByRole("button", { name: "Note" }));
		const pop = screen.getByRole("dialog", { name: "Note" });
		fireEvent.change(within(pop).getByRole("textbox"), {
			target: { value: "kept" },
		});
		await userEvent.click(within(pop).getByRole("button", { name: "Save" }));
		await screen.findByRole("img", { name: "Note: kept" });
		await act(async () => {
			release(undefined);
			await quietFor(20, "the refetch wiping the saved note");
		});
		expect(screen.getByRole("img", { name: "Note: kept" })).toBeInTheDocument();
	});

	describe("PersonInput: suggestions as you type", () => {
		const peopleFor = (q: string): PeopleResult => {
			const text = q.trim().toLowerCase();
			return {
				close: [person("bob"), person("abbott"), person("acme/backend")].filter(
					(p) => p.login.includes(text),
				),
				others:
					text.length >= 2
						? [person("bobcat"), person("boba")].filter((p) =>
								p.login.includes(text),
							)
						: [],
				pending: false,
			};
		};
		/** The input as a form uses it: a pick, or Enter on what was typed. */
		function Harness(props: { onPick: (login: string) => void }) {
			const [value, setValue] = useState("");
			return (
				<form
					onSubmit={(e) => {
						e.preventDefault();
						const login = value.trim().replace(/^@/, "");
						if (login) props.onPick(login);
					}}
				>
					<PersonInput
						value={value}
						onChange={setValue}
						onPick={props.onPick}
					/>
				</form>
			);
		}
		function open(handlers?: Parameters<typeof fakeApi>[1]) {
			const api = fakeApi(
				view(),
				handlers ?? {
					"GET /api/home/people": (call) =>
						peopleFor(
							new URL(call.url, "http://x").searchParams.get("q") ?? "",
						),
				},
			);
			const picks: string[] = [];
			renderWithQuery(<Harness onPick={(l) => picks.push(l)} />);
			return { api, picks };
		}
		const field = () => screen.getByRole("combobox", { name: "Someone else" });

		it("spins while the answer for what's typed is coming; nobody found says no matches", async () => {
			let release: () => void = () => {};
			const gate = new Promise<void>((r) => {
				release = r;
			});
			open({
				"GET /api/home/people": () =>
					gate.then(() => ({ close: [], others: [], pending: false })),
			});
			await userEvent.type(field(), "zz");
			const group = await screen.findByRole("group", { name: "People" });
			expect(group).toHaveAttribute("aria-busy", "true");
			expect(screen.queryByTestId("suggestions-empty")).toBeNull();
			release();
			expect(await screen.findByTestId("suggestions-empty")).toHaveTextContent(
				"No matches",
			);
		});

		it("yours first (orgs, your repos' people), then GitHub's; arrows and Enter pick one", async () => {
			const { api, picks } = open();
			await userEvent.type(field(), "bo");
			const people = await screen.findByRole("group", { name: "People" });
			await waitFor(() =>
				expect(within(people).getAllByRole("option").length).toBeGreaterThan(0),
			);
			expect(
				within(people)
					.getAllByRole("option")
					.map((o) => o.textContent),
			).toEqual(["bob", "abbott"]);
			const github = screen.getByRole("group", { name: "GitHub" });
			expect(
				within(github)
					.getAllByRole("option")
					.map((o) => o.textContent),
			).toEqual(["bobcat", "boba"]);
			expect(
				api.calls.filter((c) => c.url.startsWith("/api/home/people")).at(-1)
					?.url,
			).toBe("/api/home/people?q=bo");
			await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}{Enter}");
			await waitFor(() => expect(picks).toEqual(["bobcat"]));
		});

		it("never offers a team, even if the server sent one", async () => {
			open();
			await userEvent.type(field(), "acme");
			await waitFor(() =>
				expect(
					screen.queryByRole("option", { name: "acme/backend" }),
				).toBeNull(),
			);
		});

		it("a typed login nobody suggests is still taken; Escape closes the list", async () => {
			const { picks } = open();
			await userEvent.type(field(), "b");
			await screen.findByRole("option", { name: "bob" });
			await userEvent.keyboard("{Escape}");
			expect(screen.queryByRole("listbox")).toBeNull();
			await userEvent.clear(field());
			await userEvent.type(field(), "@zoe-unknown{Enter}");
			await waitFor(() => expect(picks).toEqual(["zoe-unknown"]));
		});
	});
});
