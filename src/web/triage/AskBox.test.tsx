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
import { afterEach, describe, expect, it, vi } from "vitest";
import { heldJson } from "../../../test/loading";
import {
	byAgent,
	byHand,
	itemId,
	shownAnalysis,
	shownAsk,
	shownDimension,
	triageView,
} from "../../../test/triage";
import { asksBody } from "../../shared/asksBody";
import type { ShownAsk, TriageView } from "../../shared/triage";
import { fieldEditsFor } from "./fieldEdits";
import {
	type Answer,
	agent,
	HEAD,
	info,
	open,
	overview,
	withAgent,
} from "./testing";
import { undoOffer } from "./undoOffer";

vi.mock("../overview/OverviewPage", () => ({
	OverviewPage: () => <p>The details</p>,
}));
vi.mock("../files/FilesPage", () => ({ FilesPage: () => <p>The files</p> }));

afterEach(() => {
	cleanup();
	undoOffer.clear();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

const box = () => screen.queryByRole("region", { name: "Ask the author" });
const inBox = () => within(box() as HTMLElement);
const bubbles = () =>
	inBox()
		.queryAllByRole("listitem")
		.map((li) => li.getAttribute("aria-label"));
const composer = () =>
	screen.getByRole("textbox", { name: "Ask bob for something else" });
const add = () => screen.getByRole("button", { name: "Add to the list" });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const sendBack = () => button(/^Send Back/);
const EDIT = "/api/triage/edit";

const three = (): ShownAsk[] => [
	shownAsk(1, {
		text: byAgent("Attach the dashboard"),
		why: "Shows the claim",
	}),
	shownAsk(2, {
		text: byAgent("Add an alert to `deliver`"),
		dimension: "monitoring",
	}),
	shownAsk(3, { text: byAgent("Test the cutoff") }),
];
const ANALYSIS = shownAnalysis(HEAD, {
	dimensions: [
		shownDimension("monitoring", 3, {
			name: "Monitoring",
			score: byHand(5, 3),
		}),
	],
});

/** A server that keeps the asks: each edit answers the triage with it. */
function serve(
	asks: ShownAsk[],
	more: Partial<TriageView> = {},
	answers: Record<string, () => Answer> = {},
) {
	const view = (now: ShownAsk[]) =>
		triageView({ analysis: ANALYSIS, asks: now, ...more });
	const state = { asks, next: 50, edits: 0 };
	const held: (() => Response | Promise<Response>)[] = [];
	const removed = new Map<string, ShownAsk>();
	const opened = withAgent({
		view: view(asks),
		answers: {
			...answers,
			[EDIT]: () => {
				const body = opened.posts.at(-1)?.body as Record<string, unknown> & {
					target: { id: string };
				};
				const apply = () => {
					const { id } = body.target;
					if (body.added) {
						const ask: ShownAsk = {
							id: itemId(state.next++),
							text: { value: String(body.value), by: "human" },
							added: true,
						};
						state.asks = [...state.asks, ask];
					} else if (body.removed) {
						const gone = state.asks.find((k) => k.id === id);
						if (gone) removed.set(id, gone);
						state.asks = state.asks.filter((k) => k.id !== id);
					} else if (body.restored) {
						state.asks = [...state.asks, removed.get(id) as ShownAsk];
					} else {
						state.asks = state.asks.map((k) =>
							k.id === id
								? {
										...k,
										text: body.cleared
											? byAgent(k.text.agent ?? "")
											: byHand(String(body.value), k.text.value),
									}
								: k,
						);
					}
					return Response.json(view(state.asks));
				};
				const answer = held.shift();
				return answer
					? Promise.resolve(answer()).then((r) => (r.ok ? apply() : r))
					: apply();
			},
		},
	});
	return {
		...opened,
		state,
		hold: (a: () => Response | Promise<Response>) => held.push(a),
	};
}
const refuse = (error: string) => () =>
	Response.json({ error }, { status: 409 });

describe("Ask the author", () => {
	it("each ask is a bubble with the agent's reason and the dimension it would lower, with the score shown", async () => {
		serve([...three(), shownAsk(4, { addBack: { why: "Still untested" } })]);
		await waitFor(() => expect(box()).toBeInTheDocument());
		expect(bubbles()).toEqual([
			"Attach the dashboard",
			"Add an alert to `deliver`",
			"Test the cutoff",
		]);
		const [first, second, third] = inBox().getAllByRole("listitem");
		expect(first).toHaveTextContent("Shows the claim");
		// The reviewer's score, not the agent's.
		expect(second).toHaveTextContent("Monitoring5");
		expect(within(second as HTMLElement).getByText("deliver").tagName).toBe(
			"CODE",
		);
		const reason = "Your agent's reason, not sent";
		expect(
			within(first as HTMLElement).getByRole("img", { name: reason }),
		).toBeInTheDocument();
		expect(
			within(third as HTMLElement).queryByRole("img", { name: reason }),
		).toBeNull();
		await waitFor(() =>
			expect(box()).toHaveTextContent(/Will be sent to\s*bob\s*as comments/),
		);
		// The one to add back is a suggestion: never counted.
		expect(sendBack()).toHaveTextContent("3 asks · Request changes");
		expect(
			inBox().getByRole("group", {
				name: 'Your agent suggests, for adding back "Please add 4"',
			}),
		).toHaveTextContent("Still untested");
	});

	it("a press on a bubble edits it in place; Enter saves, with Undo, and an emptied one is refused with why", async () => {
		const { posts } = serve(three());
		await userEvent.click(await screen.findByText("Test the cutoff"));
		const edit = screen.getByRole("textbox", {
			name: "Edit the ask “Test the cutoff”",
		});
		expect(edit).toHaveFocus();
		await userEvent.clear(edit);
		await userEvent.keyboard("{Enter}");
		expect(inBox().getByRole("alert")).toHaveTextContent(/^Not saved: /);
		expect(posts).toEqual([]);
		await userEvent.type(edit, "Test <b>503</b>{Enter}");
		await waitFor(() => expect(posts).toHaveLength(1));
		expect(posts[0]?.body).toMatchObject({
			target: { kind: "ask", id: itemId(3) },
			field: "text",
			value: "Test <b>503</b>",
		});
		expect(await inBox().findByText("Test <b>503</b>")).toBeInTheDocument();
		await userEvent.click(await screen.findByTestId("triage-undo"));
		expect(await inBox().findByText("Test the cutoff")).toBeInTheDocument();
	});

	it("text typed while a save is out stays", async () => {
		const { posts, hold } = serve(three());
		const out = heldJson();
		hold(() => out.response);
		await userEvent.click(await screen.findByText("Test the cutoff"));
		await userEvent.keyboard(" now{Enter}");
		await waitFor(() => expect(posts).toHaveLength(1));
		await userEvent.click(screen.getByText("Test the cutoff now"));
		await userEvent.keyboard(" and then");
		out.release({});
		await waitFor(() =>
			expect(screen.queryByRole("status", { name: /^Saving/ })).toBeNull(),
		);
		expect(
			screen.getByDisplayValue("Test the cutoff now and then"),
		).toHaveFocus();
	});

	it("Remove: there until the server agrees, then the keyboard on the next one's, and Undo brings it back", async () => {
		const { hold } = serve(three());
		const out = heldJson();
		hold(() => out.response);
		await waitFor(() => expect(box()).toBeInTheDocument());
		await userEvent.click(button("Remove the ask “Attach the dashboard”"));
		expect(
			await screen.findByRole("status", { name: "Removing" }),
		).toBeInTheDocument();
		expect(bubbles()).toHaveLength(3);
		out.release({});
		await waitFor(() => expect(bubbles()).toHaveLength(2));
		await waitFor(() =>
			expect(
				button("Remove the ask “Add an alert to `deliver`”"),
			).toHaveFocus(),
		);
		await userEvent.click(await screen.findByTestId("triage-undo"));
		await waitFor(() => expect(bubbles()).toHaveLength(3));
	});

	it("one on its way out is there to see, but isn't counted nor in Preview: it won't be posted", async () => {
		const { hold } = serve(three());
		const out = heldJson();
		hold(() => out.response);
		await waitFor(() => expect(box()).toBeInTheDocument());
		await userEvent.click(button("Remove the ask “Attach the dashboard”"));
		expect(bubbles()).toHaveLength(3);
		expect(sendBack()).toHaveTextContent("2 asks");
		await userEvent.click(button("Preview"));
		expect(
			within(screen.getByTestId("asks-preview")).getAllByRole("listitem"),
		).toHaveLength(2);
		await act(async () => out.release({}));
	});

	it("the PR couldn't be read: the asks go to the author, unnamed, with no skeleton", async () => {
		open({
			"/api/overview": () =>
				Response.json({ error: "gh failed" }, { status: 502 }),
			"/api/triage": () => Response.json(triageView({ asks: three() })),
		});
		await waitFor(() =>
			expect(box()).toHaveTextContent(/Will be sent to\s*the author/),
		);
		await waitFor(() =>
			expect(box()?.querySelector("[aria-busy=true]")).toBeNull(),
		);
		expect(screen.queryByText("the author, loading")).toBeNull();
	});

	it("the last one removed: the keyboard goes to the box that adds one; a refused removal stays, with why", async () => {
		const { hold } = serve([three()[2] as ShownAsk]);
		hold(refuse("The review moved"));
		await waitFor(() => expect(box()).toBeInTheDocument());
		const remove = "Remove the ask “Test the cutoff”";
		await userEvent.click(button(remove));
		expect(await inBox().findByRole("alert")).toHaveTextContent(
			"The review moved",
		);
		expect(bubbles()).toEqual(["Test the cutoff"]);
		await userEvent.click(button(remove));
		await waitFor(() => expect(bubbles()).toEqual([]));
		await waitFor(() => expect(composer()).toHaveFocus());
	});

	it("the box adds asks one after the other, each a bubble at once and one bubble in the end", async () => {
		const { posts, hold } = serve([]);
		const first = heldJson();
		const second = heldJson();
		hold(() => first.response);
		hold(() => second.response);
		await waitFor(() => expect(sendBack()).toHaveTextContent("Write asks"));
		await userEvent.type(composer(), "Same{Enter}");
		await userEvent.type(composer(), "Same");
		await userEvent.click(add());
		expect(composer()).toHaveValue("");
		expect(composer()).toHaveFocus();
		await userEvent.type(composer(), "Third");
		expect(bubbles()).toEqual(["Same", "Same"]);
		// What is typed counts: a press would send it.
		expect(sendBack()).toHaveTextContent("3 asks");
		first.release({});
		await waitFor(() => expect(posts).toHaveLength(2));
		// The first is in, the second isn't: still two, though they read the same.
		expect(bubbles()).toEqual(["Same", "Same"]);
		expect(sendBack()).toHaveTextContent("3 asks");
		second.release({});
		await waitFor(() =>
			expect(screen.queryByRole("status", { name: /^Adding/ })).toBeNull(),
		);
		expect(bubbles()).toEqual(["Same", "Same"]);
		expect(composer()).toHaveValue("Third");
		expect(posts[0]?.body).toEqual({
			head: HEAD,
			analysis: ANALYSIS.id,
			target: { kind: "ask" },
			added: true,
			value: "Same",
		});
	});

	it("an ask the server refuses stays with why, to be sent again or taken out", async () => {
		const { hold, posts } = serve([]);
		hold(refuse("The review moved"));
		hold(refuse("The review moved"));
		await waitFor(() => expect(composer()).toBeInTheDocument());
		await userEvent.type(composer(), "One{Enter}");
		expect(await inBox().findByRole("alert")).toHaveTextContent(
			"The review moved",
		);
		await userEvent.click(button("Add the ask “One” again"));
		await waitFor(() => expect(posts).toHaveLength(2));
		await inBox().findByRole("alert");
		await userEvent.click(button("Add the ask “One” again"));
		await waitFor(() => expect(inBox().queryByRole("alert")).toBeNull());
		await waitFor(() =>
			expect(button("Remove the ask “One”")).toHaveAttribute("data-ask-remove"),
		);
		expect(bubbles()).toEqual(["One"]);
	});

	it("one too long stays in the box, with the limit", async () => {
		const { posts } = serve([]);
		await waitFor(() => expect(composer()).toBeInTheDocument());
		fireEvent.change(composer(), { target: { value: "x".repeat(501) } });
		await userEvent.click(add());
		expect(inBox().getByRole("alert")).toHaveTextContent(/500/);
		expect(composer()).toHaveValue("x".repeat(501));
		expect(posts).toEqual([]);
	});

	it("a new analysis that drops the ask being edited: its bubble and its text stay", async () => {
		const { now, poll } = serve(three());
		await userEvent.click(await screen.findByText("Attach the dashboard"));
		await userEvent.keyboard(" as an artifact");
		now.view = triageView({
			rev: "2".repeat(40),
			analysis: { ...ANALYSIS, id: itemId(901) },
			asks: [
				shownAsk(7),
				shownAsk(8, { added: true, text: { value: "Own", by: "human" } }),
			],
		});
		now.says = agent({ triageRev: "2".repeat(40) });
		await poll();
		await waitFor(() =>
			expect(bubbles()).toEqual([
				"Please add 7",
				"Attach the dashboard",
				"Own",
			]),
		);
		expect(
			screen.getByDisplayValue("Attach the dashboard as an artifact"),
		).toBeInTheDocument();
		expect(inBox().getByText("Older push")).toBeInTheDocument();
	});

	it("Preview is the very body that posts, typed text too, and never runs or hides what an ask holds", async () => {
		const hostile = [
			'<img src=x onerror="alert(1)"> and <script>x()</script>',
			"[go](javascript:alert(1)) <!-- hidden --> seen",
			"`List<String>` **now**",
		];
		serve([
			...hostile.map((value, i) => shownAsk(i + 1, { text: byAgent(value) })),
			shownAsk(9, { addBack: { why: "Again" } }),
		]);
		await waitFor(() => expect(composer()).toBeInTheDocument());
		await userEvent.type(composer(), "Typed only");
		await userEvent.click(button("Preview"));
		const preview = screen.getByTestId("asks-preview");
		expect(within(preview).getAllByRole("listitem")).toHaveLength(4);
		expect(preview).toHaveTextContent("<script>x()</script>");
		expect(preview).toHaveTextContent("<!-- hidden --> seen");
		expect(preview).toHaveTextContent("Typed only");
		expect(preview).not.toHaveTextContent("Please add 9");
		expect(preview.innerHTML).not.toMatch(/onerror|javascript:|<script/);
		expect(within(preview).getByText("now").tagName).toBe("STRONG");
		// Escaped once: no backslash of asksBody's own shows.
		expect(asksBody([{ text: "<!-- x" }], null)).toContain("\\<!--");
		expect(preview.textContent).not.toContain("\\");
		expect(screen.queryByRole("textbox", { name: /^Ask bob/ })).toBeNull();
		await userEvent.click(button("Write"));
		expect(composer()).toHaveValue("Typed only");
	});

	it("Preview shows a link to path:line as it posts: GitHub's on the head, or its words; loading and a failed read are neither", async () => {
		const reads = [heldJson(), heldJson()];
		let asked = 0;
		const text = "Test [the handler](src/a.ts:10) and [it](gone.ts:2)";
		const root = "Keep <Makefile:3>";
		serve(
			[
				shownAsk(1, { text: byAgent(text) }),
				shownAsk(2, { text: byAgent(root) }),
			],
			{},
			{
				"/api/triage/files": () => reads[asked++]?.response as Answer,
			},
		);
		await waitFor(() => expect(box()).toBeInTheDocument());
		// Nothing to know before it is asked for.
		expect(asked).toBe(0);
		await userEvent.click(button("Preview"));
		const preview = screen.getByTestId("asks-preview");
		expect(preview).toHaveAttribute("aria-busy", "true");
		expect(preview).toHaveTextContent("Loading the preview");
		expect(preview).not.toHaveTextContent("handler");
		reads[0]?.release({ error: "Try later" }, 409);
		expect(await within(preview).findByRole("alert")).toHaveTextContent(
			"Try later",
		);
		expect(preview).not.toHaveAttribute("aria-busy");
		await userEvent.click(
			within(preview).getByRole("button", { name: "Retry" }),
		);
		expect(preview).toHaveAttribute("aria-busy", "true");
		reads[1]?.release({ head: HEAD, files: ["src/a.ts", "Makefile"] });
		const link = await within(preview).findByRole("link", {
			name: "the handler",
		});
		const { owner, repo } = info.pr;
		expect(link).toHaveAttribute(
			"href",
			`https://github.com/${owner}/${repo}/blob/${HEAD}/src/a.ts#L10`,
		);
		expect(preview).toHaveTextContent("it (gone.ts:2)");
		expect(
			within(preview).getByRole("link", { name: "Makefile:3" }),
		).toHaveAttribute(
			"href",
			`https://github.com/${owner}/${repo}/blob/${HEAD}/Makefile#L3`,
		);
		expect(within(preview).getAllByRole("link")).toHaveLength(2);
	});

	it("Preview asks for the PR's files for a link to a root file in angle brackets alone, never for a bare path:line", async () => {
		for (const [text, asks] of [
			["Keep <Makefile:3>", 1],
			["Keep src/a.ts:10 as it is", 0],
		] as const) {
			let asked = 0;
			const files = () => {
				asked++;
				return Response.json({ head: HEAD, files: ["Makefile"] });
			};
			serve(
				[shownAsk(1, { text: byAgent(text) })],
				{},
				{ "/api/triage/files": files },
			);
			await waitFor(() => expect(box()).toBeInTheDocument());
			await userEvent.click(button("Preview"));
			const preview = screen.getByTestId("asks-preview");
			await waitFor(() => expect(preview).toHaveTextContent("Keep"));
			expect(within(preview).queryAllByRole("link")).toHaveLength(asks);
			expect(asked).toBe(asks);
			cleanup();
		}
	});

	it("an ask open as Preview is pressed is saved, and shows there as typed", async () => {
		const { posts } = serve(three());
		await userEvent.click(await screen.findByText("Test the cutoff"));
		await userEvent.keyboard(" too");
		await userEvent.click(button("Preview"));
		expect(screen.getByTestId("asks-preview")).toHaveTextContent(
			"Test the cutoff too",
		);
		await waitFor(() => expect(posts).toHaveLength(1));
	});

	it("the suggestions chip leads to an ask's, out of Preview", async () => {
		serve([shownAsk(1, { text: byHand("Mine", "Theirs", "It reads better") })]);
		await waitFor(() => expect(box()).toBeInTheDocument());
		await userEvent.click(button("Preview"));
		await userEvent.click(button("1 suggestion"));
		await waitFor(() =>
			expect(
				inBox().getByRole("group", { name: /^Your agent suggests/ }),
			).toHaveFocus(),
		);
	});

	it("typed text and an ask on its way are unsaved: leaving would lose them", async () => {
		const { client, hold } = serve([]);
		const store = fieldEditsFor(client);
		await waitFor(() => expect(composer()).toBeInTheDocument());
		expect(store.unsaved()).toBe(false);
		await userEvent.type(composer(), "One");
		expect(store.unsaved()).toBe(true);
		const out = heldJson();
		hold(() => out.response);
		await userEvent.keyboard("{Enter}");
		expect(store.unsaved()).toBe(true);
		await act(async () => out.release({}));
		await waitFor(() => expect(store.unsaved()).toBe(false));
	});

	it("while the triage is read: a skeleton, never an empty box or a count", async () => {
		const read = heldJson();
		open({ "/api/triage": () => read.response });
		expect(
			await screen.findByText("Loading the asks", { selector: "p" }),
		).toBeInTheDocument();
		expect(box()).toBeNull();
		expect(sendBack()).not.toHaveTextContent(/Write asks|0 asks/);
		expect(sendBack()).toHaveAttribute("aria-disabled", "true");
		read.release(triageView({ asks: three() }));
		await waitFor(() => expect(box()).toBeInTheDocument());
		expect(sendBack()).toHaveTextContent("3 asks");
	});

	it("pinned on a head: the asks to read, nothing to write", async () => {
		open({
			"/api/session": () => Response.json({ ...info, pinnedHead: HEAD }),
			"/api/overview": () => Response.json(overview),
			"/api/triage": () =>
				Response.json(triageView({ writable: false, asks: three() })),
		});
		await waitFor(() => expect(bubbles()).toHaveLength(3));
		expect(inBox().queryByRole("textbox")).toBeNull();
		expect(
			inBox().queryByRole("button", { name: /^(Edit|Remove)/ }),
		).toBeNull();
		expect(sendBack()).toHaveAccessibleDescription(
			"Pinned on one version: nothing is posted",
		);
	});
});
