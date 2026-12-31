// @vitest-environment jsdom
import { onlineManager } from "@tanstack/react-query";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { heldJson } from "../../../test/loading";
import {
	byAgent,
	byHand,
	itemId,
	shownAnalysis,
	shownAsk,
	triageView,
} from "../../../test/triage";
import type { AgentStatus } from "../../shared/agent";
import type { PathAnswer, TriageView } from "../../shared/triage";
import type { PrOverview } from "../../shared/types";
import { sessionQuery, triageQuery } from "../api";
import { homeQuery } from "../home/homeApi";
import { SENT_BACK_MS } from "./PathToast";
import { pathToast, pressProblem } from "./pathNote";
import {
	type Answer,
	agent,
	HEAD,
	info,
	overview,
	REVIEW,
	SIZE,
	withAgent,
} from "./testing";

vi.mock("../overview/OverviewPage", () => ({
	OverviewPage: () => <p>The details</p>,
}));
vi.mock("../files/FilesPage", () => ({ FilesPage: () => <p>The files</p> }));

afterEach(() => {
	cleanup();
	act(() => {
		pathToast.show(null);
		pressProblem.show(null);
	});
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
	onlineManager.setOnline(true);
});

const PATH = "/api/triage/path";
const button = (name: string) =>
	screen.getByRole("button", { name: new RegExp(`^${name}`) });
const sendBack = () => button("Send Back");
const prepare = () => button("Prepare For Review");
const two = [
	shownAsk(1, { text: byAgent("Attach the dashboard") }),
	shownAsk(2, { text: byAgent("Add an alert") }),
];
/** The client id of a press before these tests' own. */
const OLD = `tri.${itemId(700)}`;
const withAsks = (more: Partial<TriageView> = {}) =>
	triageView({ asks: two, analysis: shownAnalysis(HEAD), ...more });
const OFF: AgentStatus = agent({ state: "off", connected: false });

function page(
	first: {
		view?: TriageView;
		says?: AgentStatus;
		pr?: Partial<PrOverview>;
		path?: () => Answer;
	} = {},
) {
	return withAgent({
		view: first.view ?? withAsks(),
		...(first.says ? { says: first.says } : {}),
		answers: {
			"/api/overview": () => Response.json({ ...overview, ...first.pr }),
			...(first.path ? { [PATH]: first.path } : {}),
		},
	});
}
/** The page once everything it says is in. */
const ready = async () => {
	await waitFor(() =>
		expect(screen.queryByRole("list", { name: "Status" })).toBeInTheDocument(),
	);
	await screen.findAllByRole("img", { name: SIZE });
	await waitFor(() =>
		expect(screen.queryByText("Loading the asks")).toBeNull(),
	);
};
const answers = (more: Partial<PathAnswer> = {}) =>
	Response.json({ view: withAsks(), ...more });
const refused = (status: number, body: object) =>
	Response.json({ error: "Said by the server", ...body }, { status });

describe("what the buttons say", () => {
	it("in one order, each with its second line", async () => {
		page();
		await ready();
		const names = [
			"Send Back 2 asks · Request changes",
			"Prepare For Review 2 asks · chapters, glossary",
			`Quick Review ${SIZE}`,
			"Snooze Defer for later",
		];
		const all = names.map((name) =>
			screen.getByRole(name.startsWith("Quick") ? "link" : "button", { name }),
		);
		for (const [i, el] of all.entries()) {
			const next = all[i + 1];
			if (!next) break;
			expect(el.compareDocumentPosition(next)).toBe(
				Node.DOCUMENT_POSITION_FOLLOWING,
			);
		}
	});

	it("no asks: Send Back is off and says what it needs, Prepare isn't", async () => {
		page({ view: triageView() });
		await ready();
		expect(sendBack()).toHaveAccessibleName("Send Back Write asks");
		expect(sendBack()).toHaveAttribute("aria-disabled", "true");
		expect(sendBack()).toHaveAccessibleDescription("Write an ask first");
		await waitFor(() =>
			expect(prepare()).toHaveAccessibleName(
				"Prepare For Review Chapters, glossary",
			),
		);
		expect(prepare()).not.toHaveAttribute("aria-disabled");
	});

	it.each([
		["no agent", { says: OFF }, null, "Connect your agent first"],
		[
			"a merged PR",
			{ pr: { state: "MERGED" } },
			"Merged: a verdict no longer counts",
			"Merged: a verdict no longer counts",
		],
		[
			"a closed PR",
			{ pr: { state: "CLOSED" } },
			"Closed: a verdict no longer counts",
			"Closed: a verdict no longer counts",
		],
		[
			"one's own PR",
			{ pr: { youAuthor: true } },
			"You can't send back your own PR",
			null,
		],
	] as const)("%s: what is off, and why", async (_, given, back, prep) => {
		const { posts } = page(given);
		await ready();
		for (const [el, why] of [
			[sendBack, back],
			[prepare, prep],
		] as const) {
			if (why === null) {
				await waitFor(() => expect(el()).not.toHaveAttribute("aria-disabled"));
				continue;
			}
			await waitFor(() => expect(el()).toHaveAccessibleDescription(why));
			expect(el()).toHaveAttribute("aria-disabled", "true");
			await userEvent.click(el());
		}
		expect(posts).toEqual([]);
		// The other two always work.
		expect(
			screen.getByRole("link", { name: /^Quick Review/ }),
		).toBeInTheDocument();
		expect(button("Snooze")).not.toHaveAttribute("aria-disabled");
	});

	it.each([
		["APPROVED", "replaces your Approve"],
		["CHANGES_REQUESTED", "replaces your Request changes"],
	] as const)(
		"Prepare says when its Comment replaces a standing %s",
		async (opinion, says) => {
			page({
				pr: {
					reviews: [
						{
							author: "octo",
							state: opinion,
							opinion,
							submittedAt: "2026-01-02T09:00:00Z",
							you: true,
							bot: false,
						},
					],
				},
			});
			await ready();
			expect(prepare()).toHaveTextContent(`2 asks · ${says}`);
		},
	);

	it("Suggested is on the agent's button alone, its reason in the tooltip; never of an older push", async () => {
		const { now, client } = page();
		await ready();
		const mark = screen.getByText("Suggested");
		expect(mark).toHaveAccessibleDescription("It is large");
		expect(mark.parentElement).toContainElement(prepare());
		now.view = withAsks({
			rev: "3".repeat(40),
			analysis: shownAnalysis(HEAD, { older: true }),
		});
		await act(async () => {
			await client.refetchQueries({ queryKey: ["triage"], exact: true });
		});
		await waitFor(() => expect(screen.queryByText("Suggested")).toBeNull());
	});

	it.each([
		["as-of", { writes: "as-of" }],
		["another reviewer's view", { writes: "viewer" }],
		["an earlier review", { writes: "old-review" }],
	] as const)("%s: only Quick Review", async (_, pr) => {
		page({
			pr,
			view: { landing: "details", path: null } as unknown as TriageView,
		});
		await ready();
		expect(
			screen.getByRole("link", { name: /^Quick Review/ }),
		).toBeInTheDocument();
		for (const name of [/^Send Back/, /^Prepare/, /^Snooze/]) {
			expect(screen.queryByRole("button", { name })).toBeNull();
		}
		expect(screen.queryByRole("region", { name: "Ask the author" })).toBeNull();
	});
});

describe("a post in doubt", () => {
	const doubt = (path: "send-back" | "prepare"): TriageView =>
		withAsks({
			path: {
				path,
				head: HEAD,
				at: "2026-01-05T11:00:00Z",
				post: { state: "posting", clientId: OLD },
			},
		});

	it("shows Posting on its button, and nothing that posts can be pressed, until GitHub says", async () => {
		const { now, posts, poll } = page({ view: doubt("send-back") });
		await ready();
		expect(sendBack()).toHaveAccessibleName("Send Back Posting…");
		expect(sendBack()).toHaveAttribute("aria-busy", "true");
		for (const el of [sendBack(), prepare()]) {
			expect(el).toHaveAccessibleDescription(
				"crb is checking whether GitHub has the last one",
			);
			await userEvent.click(el);
		}
		expect(posts).toEqual([]);
		now.view = withAsks({
			rev: "4".repeat(40),
			path: {
				path: "send-back",
				head: HEAD,
				at: "2026-01-05T11:00:00Z",
				post: { state: "posted", clientId: OLD, url: "https://github.com/r/1" },
			},
		});
		now.says = agent({ triageRev: "4".repeat(40) });
		await poll();
		const line = await screen.findByTestId("sent-back");
		expect(line).toHaveTextContent(/^Sent back/);
		expect(within(line).getByRole("link")).toHaveAttribute(
			"href",
			"https://github.com/r/1",
		);
		expect(sendBack()).not.toHaveAttribute("aria-disabled");
	});

	it("one that failed says why; one on an older push says nothing", async () => {
		const failed = (head: string) =>
			withAsks({
				path: {
					path: "send-back",
					head,
					at: "2026-01-05T11:00:00Z",
					post: {
						state: "failed",
						clientId: OLD,
						error: "It never reached GitHub",
					},
				},
			});
		page({ view: failed(HEAD) });
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Not posted: It never reached GitHub",
		);
		cleanup();
		page({ view: failed("d".repeat(40)) });
		await ready();
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("a Prepare without its last steps: press again to keep the turn, though a Send Back failed since and no agent is there", async () => {
		const { posts } = page({
			says: OFF,
			view: withAsks({
				asks: [],
				unfinished: true,
				path: {
					path: "send-back",
					head: HEAD,
					at: "2026-01-05T11:00:00Z",
					post: {
						state: "failed",
						clientId: OLD,
						error: "It never reached GitHub",
					},
				},
			}),
			path: () => answers(),
		});
		await ready();
		const says = screen.getByText(
			"Press Prepare For Review again to keep your turn",
		);
		expect(says).toHaveAccessibleDescription(/your turn isn't kept/);
		await userEvent.click(prepare());
		await waitFor(() => expect(posts).toHaveLength(1));
	});
});

describe("a press", () => {
	const url = "https://github.com/acme/widget/pull/12#pullrequestreview-1";

	it("Send Back posts the asks as shown, once, then Home with the toast and its link", async () => {
		const out = heldJson();
		const { posts, router, client } = page({ path: () => out.response });
		await ready();
		const reads = vi.spyOn(client, "invalidateQueries");
		await userEvent.click(sendBack());
		await waitFor(() => expect(posts).toHaveLength(1));
		expect(sendBack()).toHaveTextContent("Posting");
		expect(sendBack()).toHaveFocus();
		await userEvent.click(sendBack());
		await userEvent.click(prepare());
		expect(posts).toHaveLength(1);
		expect(posts[0]).toEqual({
			path: PATH,
			body: {
				head: HEAD,
				path: "send-back",
				asks: [
					{ id: itemId(1), text: "Attach the dashboard" },
					{ id: itemId(2), text: "Add an alert" },
				],
				clientId: expect.stringMatching(/^tri\.[0-9a-hjkmnp-tv-z]{26}$/),
			},
		});
		out.release({ view: withAsks(), review: { url } });
		await waitFor(() => expect(router.state.location.pathname).toBe("/"));
		const toast = await screen.findByTestId("sent-back-toast");
		expect(toast).toHaveTextContent("Sent back #12 to bob");
		expect(within(toast).getByRole("link")).toHaveAttribute("href", url);
		// All a verdict changes, and whose turn it is.
		const keys = reads.mock.calls.map(([f]) => String(f?.queryKey?.[0]));
		for (const key of ["session", "overview", "verdict", "attention"]) {
			expect(keys).toContain(key);
		}
	});

	it("the toast goes by itself, not while the pointer is on it", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		page({ path: () => answers({ review: { url } }) });
		await ready();
		const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
		await user.click(sendBack());
		const toast = await screen.findByTestId("sent-back-toast");
		await user.hover(toast);
		await act(() => vi.advanceTimersByTimeAsync(SENT_BACK_MS * 2));
		expect(toast).toBeInTheDocument();
		await user.unhover(toast);
		await act(() => vi.advanceTimersByTimeAsync(SENT_BACK_MS + 10));
		expect(screen.queryByTestId("sent-back-toast")).toBeNull();
	});

	it("two presses before the page redraws are one", async () => {
		const { posts, router } = page({ path: () => answers() });
		await ready();
		act(() => {
			sendBack().click();
			prepare().click();
			sendBack().click();
		});
		await waitFor(() => expect(router.state.location.pathname).toBe("/"));
		expect(posts).toHaveLength(1);
	});

	it("each press has a client id of its own", async () => {
		const { posts } = page({ path: () => refused(500, {}) });
		await ready();
		for (const n of [1, 2]) {
			await userEvent.click(sendBack());
			await waitFor(() => expect(posts).toHaveLength(n));
			await screen.findByRole("alert");
		}
		const [a, b] = posts.map((p) => (p.body as { clientId: string }).clientId);
		expect(a).not.toBe(b);
	});

	it("Prepare with no asks posts none, asks the agent, and opens Files changed", async () => {
		const { posts, router } = page({
			view: triageView(),
			path: () => answers({ asked: true }),
		});
		await ready();
		await waitFor(() => expect(prepare()).not.toHaveAttribute("aria-disabled"));
		await userEvent.click(prepare());
		expect(await screen.findByText("The files")).toBeInTheDocument();
		expect(router.state.location.pathname).toBe(`/r/${REVIEW}/files`);
		expect(posts[0]?.body).toEqual({
			head: HEAD,
			path: "prepare",
			clientId: expect.any(String),
		});
		expect(screen.queryByTestId("path-problem")).toBeNull();
	});

	it("a Prepare that posted without all its steps says which, over Files changed", async () => {
		page({
			path: () =>
				answers({
					review: { url },
					stillStands: "Resource not accessible",
					handoffFailed: "No access",
					askFailed: "The question couldn't be stored",
				}),
		});
		await ready();
		await userEvent.click(prepare());
		expect(await screen.findByText("The files")).toBeInTheDocument();
		expect(await screen.findByTestId("path-problem")).toHaveTextContent(
			"Your earlier verdict still stands: Resource not accessible. Your turn isn't kept: No access. Your agent wasn't asked: The question couldn't be stored. Press Prepare For Review again.",
		);
	});

	it.each([
		[
			"alone",
			{},
			"Your agent wasn't asked: Patch set 1 is read-only, as patch set 2 is the latest.",
		],
		[
			"with a step that pressing again finishes",
			{ review: { url }, handoffFailed: "No access" },
			"Your turn isn't kept: No access. Press Prepare For Review again. Your agent wasn't asked: Patch set 1 is read-only, as patch set 2 is the latest.",
		],
	])(
		"a Prepare on a read-only patch set never says to press again for that: %s",
		async (_, more, says) => {
			page({
				path: () =>
					answers({
						...more,
						askFailed: "Patch set 1 is read-only, as patch set 2 is the latest",
						askOver: true,
					}),
			});
			await ready();
			await userEvent.click(prepare());
			expect(await screen.findByText("The files")).toBeInTheDocument();
			const said = await screen.findByTestId("path-problem");
			expect(said.textContent).toContain(says);
			expect(said.textContent?.match(/Press Prepare/g) ?? []).toHaveLength(
				"handoffFailed" in more ? 1 : 0,
			);
		},
	);

	it.each([
		[400, {}, "Not posted: Said by the server"],
		[
			400,
			{ error: "Not sent: ask 2 is no longer on the page" },
			"Not sent: ask 2 is no longer on the page",
		],
		[
			400,
			{ code: "invalid" },
			"Not posted, GitHub refused it: Said by the server",
		],
		[
			403,
			{ code: "forbidden" },
			"Not posted, GitHub refused it: Said by the server",
		],
		[
			404,
			{ code: "gone" },
			"Not posted: GitHub doesn't show you this PR any more.",
		],
		[
			409,
			{ code: "stale" },
			"Not posted: the PR moved on. Refresh, then press again.",
		],
		[
			403,
			{ code: "writes-off" },
			"Not posted: nothing is written to GitHub from this review.",
		],
		[
			409,
			{ code: "triage-head", head: "e".repeat(40) },
			"Not posted: the PR moved on. Look at what changed, then press again.",
		],
		[
			409,
			{ code: "triage-pinned" },
			"Not posted: this review is pinned on one version, so it only reads.",
		],
		[409, { code: "no-triage" }, "Not posted: this review has no triage."],
		[409, { code: "pr-over" }, "Not posted: the PR is merged or closed."],
		[
			409,
			{ code: "triage-posting" },
			"Not posted: an earlier one may be on GitHub already. crb is checking; try again in a minute.",
		],
		[
			409,
			{ code: "triage-not-sent" },
			"Not posted: it took too long to start. Press again to send it.",
		],
		[
			502,
			{ code: "triage-in-doubt" },
			"GitHub didn't answer, so it may be posted. crb is checking.",
		],
		[
			500,
			{},
			"crb didn't answer, so it may be posted. Press again: it is never posted twice.",
		],
	])(
		"refused (%i %j): why, on the same page with the box as it was",
		async (status, body, says) => {
			const { router } = page({ path: () => refused(status, body) });
			await ready();
			await userEvent.click(sendBack());
			expect(await screen.findByRole("alert")).toHaveTextContent(says);
			expect(router.state.location.pathname).toBe(`/r/${REVIEW}/overview`);
			expect(
				screen.getAllByRole("listitem", { name: /dashboard|alert/ }),
			).toHaveLength(2);
			expect(sendBack()).toHaveFocus();
			expect(screen.queryByTestId("sent-back-toast")).toBeNull();
		},
	);

	it("a review started on GitHub: says so, with the way there", async () => {
		page({
			path: () =>
				refused(409, {
					code: "pending-review",
					url: "https://github.com/acme/widget/pull/12/files",
				}),
		});
		await ready();
		await userEvent.click(sendBack());
		const alert = await screen.findByRole("alert");
		expect(alert).toHaveTextContent(
			"Not posted: you have a review started on GitHub. Submit or discard it first.",
		);
		expect(within(alert).getByRole("link")).toHaveAttribute(
			"href",
			"https://github.com/acme/widget/pull/12/files",
		);
	});

	it("no answer from crb: it may be posted, and the box stays", async () => {
		page({ path: () => Promise.reject(new TypeError("Failed to fetch")) });
		await ready();
		await userEvent.click(sendBack());
		expect(await screen.findByRole("alert")).toHaveTextContent(
			/may be posted. Press again: it is never posted twice/,
		);
	});

	it("gone to another page before the answer: they stay there, told of it", async () => {
		const out = heldJson();
		const { router, posts } = page({ path: () => out.response });
		await ready();
		await userEvent.click(sendBack());
		await waitFor(() => expect(posts).toHaveLength(1));
		await act(() =>
			router.navigate({ to: "/r/$id/files", params: { id: REVIEW } }),
		);
		out.release({ view: withAsks(), review: { url } });
		expect(await screen.findByTestId("sent-back-toast")).toBeInTheDocument();
		expect(router.state.location.pathname).toBe(`/r/${REVIEW}/files`);
	});
});

/** On another page of the app, with the review's pages unmounted ("/") or only hidden. */
const leave = (
	router: ReturnType<typeof page>["router"],
	to: "/" | "/r/$id/files" | "/r/$id/overview",
) =>
	act(() =>
		router.navigate(to === "/" ? { to } : { to, params: { id: REVIEW } }),
	);
const EDIT = "/api/triage/edit";
const SUGGESTION = "/api/triage/suggestion";
const NO_ANSWER =
	"crb didn't answer, so it may be posted. Press again: it is never posted twice.";
/** The client id of the last press. */
const pressId = (posts: { path: string; body: unknown }[]): string =>
	String(
		(posts.findLast((p) => p.path === PATH)?.body as { clientId?: string })
			?.clientId,
	);
const landingOf = (client: ReturnType<typeof page>["client"]) =>
	client.getQueryData(triageQuery.queryKey)?.landing;
const composer = () =>
	screen.getByRole("textbox", { name: "Ask bob for something else" });

describe("a press that comes to nothing is always told", () => {
	const MOVED = { error: "Moved", code: "triage-posting" };
	const SAYS = /Not posted: an earlier one may be on GitHub already/;

	it.each(["/", "/r/$id/files"] as const)(
		"on %s by then: a toast that names the PR and leads back to its Overview, which says it too",
		async (to) => {
			const out = heldJson();
			const { router, posts } = page({ path: () => out.response });
			await ready();
			await userEvent.click(sendBack());
			await waitFor(() => expect(posts).toHaveLength(1));
			await leave(router, to);
			out.release(MOVED, 409);
			const toast = await screen.findByTestId("path-problem");
			expect(toast).toHaveTextContent(/#12/);
			expect(toast).toHaveTextContent(SAYS);
			await userEvent.click(
				within(toast).getByRole("link", { name: "Open the Overview" }),
			);
			expect(router.state.location.pathname).toBe(`/r/${REVIEW}/overview`);
			// Said there now, and once.
			await waitFor(() =>
				expect(screen.getByRole("alert")).toHaveTextContent(SAYS),
			);
			expect(screen.queryByTestId("path-problem")).toBeNull();
		},
	);

	it("told elsewhere that it may be posted, and it was: back on the Overview the toast is gone, which says Sent back", async () => {
		const out = heldJson();
		const { now, router, posts } = page({ path: () => out.response });
		await ready();
		await userEvent.click(sendBack());
		await waitFor(() => expect(posts).toHaveLength(1));
		await leave(router, "/r/$id/files");
		now.view = withAsks({
			path: {
				path: "send-back",
				head: HEAD,
				at: "2026-01-05T11:00:00Z",
				post: { state: "posted", clientId: pressId(posts) },
			},
		});
		out.release({ error: "Lost", code: "triage-in-doubt" }, 502);
		expect(await screen.findByTestId("path-problem")).toHaveTextContent(
			"it may be posted",
		);
		await leave(router, "/r/$id/overview");
		expect(await screen.findByTestId("sent-back")).toBeInTheDocument();
		await waitFor(() =>
			expect(screen.queryByTestId("path-problem")).toBeNull(),
		);
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("gone Home and back before the answer: the Overview shown now says it", async () => {
		const out = heldJson();
		const { router, posts } = page({ path: () => out.response });
		await ready();
		await userEvent.click(sendBack());
		await waitFor(() => expect(posts).toHaveLength(1));
		await leave(router, "/");
		await leave(router, "/r/$id/overview");
		await ready();
		expect(sendBack()).toHaveTextContent("Posting");
		out.release(MOVED, 409);
		expect(await screen.findByRole("alert")).toHaveTextContent(SAYS);
		// The next press takes it away.
		await userEvent.click(prepare());
		await waitFor(() => expect(posts).toHaveLength(2));
	});

	it.each(["/", "/r/$id/files"] as const)(
		"on %s when an ask typed is refused: nothing is posted, and a toast says so",
		async (to) => {
			const out = heldJson();
			const { router, posts } = withAgent({
				view: withAsks(),
				answers: { [EDIT]: () => out.response, [PATH]: () => answers() },
			});
			await ready();
			await userEvent.type(composer(), "One more");
			await userEvent.click(sendBack());
			await waitFor(() => expect(posts).toHaveLength(1));
			await leave(router, to);
			out.release({ error: "Said by the server" }, 409);
			const toast = await screen.findByTestId("path-problem");
			expect(toast).toHaveTextContent(
				/#12.*Not posted: a change to the asks wasn't saved/,
			);
			expect(posts.map((p) => p.path)).toEqual([EDIT]);
			await userEvent.click(within(toast).getByRole("link"));
			await waitFor(() =>
				expect(
					screen
						.getAllByRole("alert")
						.map((a) => a.textContent)
						.join(),
				).toMatch(/Said by the server.*a change to the asks wasn't saved/),
			);
		},
	);

	it.each([
		[
			"a gateway's page",
			() => new Response("<h1>Bad gateway</h1>", { status: 502 }),
		],
		["a gateway's 504", () => new Response("", { status: 504 })],
		["crb's own error, unnamed", () => refused(502, {})],
	])("%s: it may be posted, never that it isn't", async (_, path) => {
		page({ path });
		await ready();
		await userEvent.click(sendBack());
		expect(await screen.findByRole("alert")).toHaveTextContent(NO_ANSWER);
	});

	it("no answer, but the ref says it failed: that is said instead", async () => {
		const { now, posts } = page({
			path: () => {
				now.view = withAsks({
					path: {
						path: "send-back",
						head: HEAD,
						at: "2026-01-05T11:00:00Z",
						post: {
							state: "failed",
							clientId: pressId(posts),
							error: "No room on the disk",
						},
					},
				});
				return refused(500, {});
			},
		});
		await ready();
		await userEvent.click(sendBack());
		await waitFor(() =>
			expect(screen.getByRole("alert")).toHaveTextContent(
				"Not posted: No room on the disk",
			),
		);
	});

	it("Refresh, then press again: gone once the page shows the new version", async () => {
		const { client } = page({ path: () => refused(409, { code: "stale" }) });
		await ready();
		await userEvent.click(sendBack());
		expect(await screen.findByRole("alert")).toHaveTextContent("Refresh");
		act(() => {
			client.setQueryData(sessionQuery.queryKey, {
				...info,
				snapshotHead: "d".repeat(40),
			});
		});
		await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
	});

	it("the review itself moved on: still said once the page shows the new version by itself, with nothing to refresh", async () => {
		const head = "e".repeat(40);
		let moved = false;
		withAgent({
			view: withAsks(),
			answers: {
				"/api/session": () =>
					Response.json({ ...info, snapshotHead: moved ? head : HEAD }),
				[PATH]: () => {
					moved = true;
					return refused(409, { code: "triage-head", head });
				},
			},
		});
		await ready();
		await userEvent.click(sendBack());
		const says =
			"Not posted: the PR moved on. Look at what changed, then press again.";
		expect(await screen.findByRole("alert")).toHaveTextContent(says);
		await waitFor(() =>
			expect(
				vi
					.mocked(fetch)
					.mock.calls.filter(([u]) => String(u).endsWith("/session")).length,
			).toBeGreaterThan(1),
		);
		await act(async () => {});
		expect(screen.getByRole("alert")).toHaveTextContent(says);
	});
});

describe("one sentence for a press, the ref's word first", () => {
	const at = "2026-01-05T11:00:00Z";
	const DOUBT = "Not posted: an earlier one may be on GitHub already";
	const AGENT =
		"crb didn't answer, so your agent may not have been asked. Press Prepare For Review again.";
	/** The latest path and its post, an earlier press's unless `id` says. */
	const path = (
		state: "posting" | "posted" | "failed",
		{ id = OLD, to = "send-back" as "send-back" | "prepare" } = {},
	): TriageView["path"] => ({
		path: to,
		head: HEAD,
		at,
		post: {
			state,
			clientId: id,
			...(state === "failed" ? { error: "It never reached GitHub" } : {}),
		},
	});
	/** What the reviewer said on GitHub since that path. */
	const approvedSince: Partial<PrOverview> = {
		reviews: [
			{
				author: "octo",
				state: "APPROVED",
				opinion: "APPROVED",
				submittedAt: "2026-01-05T11:30:00Z",
				you: true,
				bot: false,
			},
		],
	};
	const alert = () => screen.queryByRole("alert");
	const sentBack = () => screen.findByTestId("sent-back");
	const lost = () => new Response("", { status: 504 });
	const over = () => refused(409, { code: "pr-over" });

	it("refused over an earlier one in doubt, which posted while they were away: this one isn't", async () => {
		const { now, client, router } = page({
			path: () => refused(409, { code: "triage-posting" }),
		});
		await ready();
		now.view = withAsks({ path: path("posting") });
		await userEvent.click(sendBack());
		expect(await screen.findByRole("alert")).toHaveTextContent(DOUBT);
		await leave(router, "/");
		client.removeQueries({ queryKey: triageQuery.queryKey });
		now.view = withAsks({ path: path("posted") });
		await leave(router, "/r/$id/overview");
		expect(await sentBack()).toBeInTheDocument();
		await ready();
		expect(alert()).toHaveTextContent(
			"Not posted: an earlier one was on its way. Press again to send this one.",
		);
	});

	it.each([
		[
			"the answer lost",
			lost,
			"crb didn't answer, so this one may not be posted. Press again: it is never posted twice.",
		],
		["refused", over, "Not posted: the PR is merged or closed."],
	])(
		"Send Back again over one that stands, %s: told, beside Sent back",
		async (_, answer, says) => {
			page({ view: withAsks({ path: path("posted") }), path: answer });
			await ready();
			await userEvent.click(sendBack());
			expect(await screen.findByRole("alert")).toHaveTextContent(says);
			expect(await sentBack()).toBeInTheDocument();
		},
	);

	it.each([
		[
			"the answer lost",
			lost,
			"crb didn't answer, so this one may not be posted, nor your agent asked. Press again: it is never posted twice.",
		],
		["refused", over, "Not posted: the PR is merged or closed."],
	])("Prepare again after it posted, %s: told", async (_, answer, says) => {
		page({
			view: withAsks({ path: path("posted", { to: "prepare" }) }),
			path: answer,
		});
		await ready();
		await userEvent.click(prepare());
		expect(await screen.findByRole("alert")).toHaveTextContent(says);
	});

	it.each([
		["it stands", { ...overview }, 200, true],
		[
			"an approval took its place",
			{ ...overview, ...approvedSince },
			200,
			false,
		],
		["the PR can't be read", { error: "gh failed" }, 502, true],
	] as const)(
		"Sent back waits for the PR's first read, then: %s",
		async (_, answer, status, shows) => {
			const read = heldJson();
			withAgent({
				view: withAsks({ path: path("posted") }),
				answers: { "/api/overview": () => read.response },
			});
			const loading = () => screen.queryByText("Loading what you sent back");
			await waitFor(() => expect(loading()).toBeInTheDocument());
			expect(loading()?.closest("[aria-busy=true]")).not.toBeNull();
			expect(screen.queryByTestId("sent-back")).toBeNull();
			read.release(answer, status);
			await waitFor(() => expect(loading()).toBeNull());
			if (shows) expect(await sentBack()).toBeInTheDocument();
			else expect(screen.queryByTestId("sent-back")).toBeNull();
		},
	);

	it("never sent back: nothing holds its place while the PR is read", async () => {
		withAgent({
			view: withAsks(),
			answers: { "/api/overview": () => heldJson().response },
		});
		await screen.findByRole("region", { name: "Ask the author" });
		expect(screen.queryByText("Loading what you sent back")).toBeNull();
	});

	it("a Send Back that an Approve took the place of: no Sent back, and the next one refused is not posted", async () => {
		page({
			view: withAsks({ path: path("posted") }),
			pr: approvedSince,
			path: over,
		});
		await ready();
		expect(screen.queryByTestId("sent-back")).toBeNull();
		await userEvent.click(sendBack());
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Not posted: the PR is merged or closed.",
		);
	});

	it("pressed again after a failure, the answer lost: may be posted, not the old failure's word", async () => {
		page({ view: withAsks({ path: path("failed") }), path: lost });
		await ready();
		expect(alert()).toHaveTextContent("It never reached GitHub");
		await userEvent.click(sendBack());
		await waitFor(() => expect(alert()).toHaveTextContent(NO_ANSWER));
	});

	it.each(["posted", "failed"] as const)(
		"in doubt, then %s by the ref, then Quick Review: back on the Overview the doubt stays gone",
		async (state) => {
			const { now, poll, posts, router } = page({
				path: () => {
					const body = posts.at(-1)?.body as { path: string };
					if (body.path === "quick") return answers();
					now.view = withAsks({
						path: path("posting", { id: pressId(posts) }),
					});
					return refused(502, { code: "triage-in-doubt" });
				},
			});
			await ready();
			await userEvent.click(sendBack());
			await waitFor(() =>
				expect(alert()).toHaveTextContent(
					/it may be posted.{1,2}crb is checking/i,
				),
			);
			now.view = withAsks({
				rev: "6".repeat(40),
				path: path(state, { id: pressId(posts) }),
			});
			now.says = agent({ triageRev: "6".repeat(40) });
			await poll();
			if (state === "posted") {
				await waitFor(() => expect(alert()).toBeNull());
			} else {
				await waitFor(() =>
					expect(alert()).toHaveTextContent(
						"Not posted: It never reached GitHub",
					),
				);
			}
			await userEvent.click(
				screen.getByRole("link", { name: /^Quick Review/ }),
			);
			expect(await screen.findByText("The files")).toBeInTheDocument();
			await waitFor(() =>
				expect(posts.at(-1)?.body).toMatchObject({ path: "quick" }),
			);
			await leave(router, "/r/$id/overview");
			await act(async () => {});
			expect(alert()).toBeNull();
		},
	);

	it("in doubt, then failed by the ref, then another tab's Quick Review: the doubt doesn't come back", async () => {
		const { now, poll, posts } = page({
			path: () => refused(502, { code: "triage-in-doubt" }),
		});
		await ready();
		await userEvent.click(sendBack());
		await waitFor(() => expect(alert()).toHaveTextContent(/may be posted/));
		const reads = async (rev: string, latest: TriageView["path"]) => {
			now.view = withAsks({ rev: rev.repeat(40), path: latest });
			now.says = agent({ triageRev: rev.repeat(40) });
			await poll();
		};
		await reads("6", path("failed", { id: pressId(posts) }));
		await waitFor(() =>
			expect(alert()).toHaveTextContent("It never reached GitHub"),
		);
		await reads("7", { path: "quick", head: HEAD, at });
		await waitFor(() => expect(alert()).toBeNull());
	});

	it.each(["Quick Review", "Snooze"])(
		"a refusal is dropped as %s starts",
		async (what) => {
			const { router } = page({ path: over });
			await ready();
			await userEvent.click(sendBack());
			await screen.findByRole("alert");
			if (what === "Snooze") {
				await userEvent.click(button("Snooze"));
				await userEvent.click(
					screen.getByRole("button", { name: /^Tomorrow/ }),
				);
				await screen.findByText(/^Not snoozed/);
			} else {
				await userEvent.click(
					screen.getByRole("link", { name: /^Quick Review/ }),
				);
				await leave(router, "/r/$id/overview");
			}
			expect(
				screen.queryByText("Not posted: the PR is merged or closed."),
			).toBeNull();
		},
	);

	it("a Prepare that posted, its answer lost: the agent may not have been asked, until the next press", async () => {
		const { now, posts } = page({
			path: () => {
				now.view = withAsks({
					path: path("posted", { id: pressId(posts), to: "prepare" }),
				});
				return posts.length === 1 ? lost() : answers({ asked: true });
			},
		});
		await ready();
		await userEvent.click(prepare());
		await waitFor(() =>
			expect(alert()).toHaveTextContent(
				"Your asks are on GitHub, but your agent may not have been asked. Press Prepare For Review again.",
			),
		);
		await act(async () => {});
		expect(alert()).not.toBeNull();
		await userEvent.click(prepare());
		expect(await screen.findByText("The files")).toBeInTheDocument();
		expect(alert()).toBeNull();
	});

	it("a Prepare with no asks, the answer lost: never a word of posting, and still so once the ref has the path, which is read again at once", async () => {
		const opened = page({
			view: triageView(),
			path: () => {
				opened.now.view = triageView({
					landing: "files",
					path: { path: "prepare", head: HEAD, at },
				});
				return lost();
			},
		});
		await ready();
		await waitFor(() => expect(prepare()).not.toHaveAttribute("aria-disabled"));
		await userEvent.click(prepare());
		await waitFor(() => expect(landingOf(opened.client)).toBe("files"));
		await act(async () => {});
		expect(alert()).toHaveTextContent(AGENT);
		expect(alert()).not.toHaveTextContent(/post/i);
	});

	it("a Prepare with no asks that is refused isn't said to be not posted", async () => {
		page({
			view: triageView(),
			path: () => refused(409, { code: "triage-head", head: "e".repeat(40) }),
		});
		await ready();
		await waitFor(() => expect(prepare()).not.toHaveAttribute("aria-disabled"));
		await userEvent.click(prepare());
		expect(await screen.findByRole("alert")).toHaveTextContent(
			/^Not prepared: the PR moved on\. Look at what changed, then press again\.$/,
		);
	});
});

describe("offline", () => {
	it("a press fails at once and is told; nothing goes out later by itself", async () => {
		const { posts } = page({
			path: () => Promise.reject(new TypeError("Failed to fetch")),
		});
		await ready();
		act(() => onlineManager.setOnline(false));
		await userEvent.click(sendBack());
		expect(await screen.findByRole("alert")).toHaveTextContent(NO_ANSWER);
		expect(posts).toHaveLength(1);
		await userEvent.type(composer(), "Typed after");
		act(() => onlineManager.setOnline(true));
		await act(async () => {});
		expect(posts).toHaveLength(1);
		expect(sendBack()).not.toHaveTextContent("Posting");
	});
});

describe("what is typed goes with the press", () => {
	/** Edits answer with `next`, then a path with an answer. */
	const typing = (next: () => Answer, view = withAsks()) => {
		const opened = withAgent({
			view,
			answers: {
				[EDIT]: next,
				[PATH]: () => answers(),
			},
		});
		return opened;
	};
	const own = shownAsk(30, {
		added: true,
		text: { value: "One more", by: "human" },
	});
	it("an ask only typed in the box is added first, then sent", async () => {
		const { posts } = typing(
			() => Response.json(triageView({ asks: [own] })),
			triageView(),
		);
		await ready();
		await userEvent.type(composer(), "  One more ");
		expect(sendBack()).toHaveTextContent("1 ask · Request changes");
		await userEvent.click(sendBack());
		await waitFor(() => expect(posts).toHaveLength(2));
		expect(posts.map((p) => p.path)).toEqual([EDIT, PATH]);
		expect(posts[1]?.body).toMatchObject({
			asks: [{ id: own.id, text: "One more" }],
		});
	});

	it("a bubble still open is saved first, and its new text sent", async () => {
		const saved = withAsks({
			asks: [
				shownAsk(1, { text: { value: "Attach both", by: "human" } }),
				two[1] as (typeof two)[number],
			],
		});
		const { posts } = typing(() => Response.json(saved));
		await ready();
		await userEvent.click(screen.getByText("Attach the dashboard"));
		await userEvent.clear(screen.getByDisplayValue("Attach the dashboard"));
		await userEvent.keyboard("Attach both");
		await userEvent.click(sendBack());
		await waitFor(() => expect(posts).toHaveLength(2));
		expect(posts[1]?.body).toMatchObject({
			asks: [
				{ id: itemId(1), text: "Attach both" },
				{ id: itemId(2), text: "Add an alert" },
			],
		});
	});

	it.each([
		[
			"an ask that can't be added",
			() => userEvent.type(composer(), "One more"),
		],
		[
			"a bubble whose new text is refused",
			async () => {
				await userEvent.click(screen.getByText("Attach the dashboard"));
				await userEvent.keyboard(" now");
			},
		],
		[
			"a removal that is refused",
			() =>
				userEvent.click(
					screen.getByRole("button", { name: /^Remove the ask “Add an alert/ }),
				),
		],
	])("%s: nothing is posted, and its place says why", async (_, change) => {
		const out = heldJson();
		const { posts, router } = typing(() => out.response);
		await ready();
		await change();
		await userEvent.click(sendBack());
		await waitFor(() => expect(posts).toHaveLength(1));
		out.release({ error: "Said by the server" }, 409);
		const why = await screen.findByText("Said by the server");
		expect(
			await screen.findByText("Not posted: a change to the asks wasn't saved."),
		).toBeInTheDocument();
		await waitFor(() => expect(sendBack()).not.toHaveTextContent("Posting"));
		expect(posts.map((p) => p.path)).toEqual([EDIT]);
		// The keyboard, and so the page, is on it.
		await waitFor(() =>
			expect(why.closest("[data-ask]")).toContainElement(
				document.activeElement as HTMLElement,
			),
		);
		expect(router.state.location.pathname).toBe(`/r/${REVIEW}/overview`);
	});

	it("an ask on its way out isn't sent", async () => {
		const out = heldJson();
		const { posts } = typing(() => out.response);
		await ready();
		await userEvent.click(
			screen.getByRole("button", { name: /^Remove the ask “Add an alert/ }),
		);
		await userEvent.click(sendBack());
		expect(posts.map((p) => p.path)).toEqual([EDIT]);
		out.release(withAsks({ asks: two.slice(0, 1) }));
		await waitFor(() => expect(posts).toHaveLength(2));
		expect(posts[1]?.body).toMatchObject({ asks: [{ id: itemId(1) }] });
	});
});

describe("what was pressed before the press goes with it", () => {
	const mine = withAsks({
		asks: [
			shownAsk(1, { text: byHand("Mine", "Theirs", "It reads better") }),
			shownAsk(2, { text: byAgent("Add an alert") }),
			shownAsk(3, { addBack: { why: "Still untested" } }),
			shownAsk(4, { text: byAgent("Last") }),
		],
	});
	const theirs = shownAsk(1, { text: byAgent("Theirs") });
	const setup = (view: TriageView, over: Record<string, () => Answer>) =>
		withAgent({ view, answers: { [PATH]: () => answers(), ...over } });
	const sent = (posts: { path: string; body: unknown }[]) =>
		(
			posts.find((p) => p.path === PATH)?.body as
				| { asks: { id: string; text: string }[] }
				| undefined
		)?.asks;
	const accept = (what: string) =>
		userEvent.click(
			screen.getByRole("button", {
				name: `Accept the suggestion for ${what}`,
			}),
		);

	it("an Accept still out: the agent's text is posted", async () => {
		const out = heldJson();
		const { posts } = setup(mine, { [SUGGESTION]: () => out.response });
		await ready();
		await accept("the ask “Mine”");
		await userEvent.click(sendBack());
		expect(sent(posts)).toBeUndefined();
		out.release({ ...mine, asks: [theirs, ...mine.asks.slice(1)] });
		await waitFor(() =>
			expect(sent(posts)).toEqual([
				{ id: itemId(1), text: "Theirs" },
				{ id: itemId(2), text: "Add an alert" },
				{ id: itemId(4), text: "Last" },
			]),
		);
	});

	it("an Add back still out: the ask is posted, in its place", async () => {
		const out = heldJson();
		const { posts } = setup(mine, { [SUGGESTION]: () => out.response });
		await ready();
		await accept('adding back "Please add 3"');
		await userEvent.click(sendBack());
		out.release({
			...mine,
			asks: mine.asks.map((k) => (k.id === itemId(3) ? shownAsk(3) : k)),
		});
		await waitFor(() =>
			expect(sent(posts)?.map((k) => k.text)).toEqual([
				"Mine",
				"Add an alert",
				"Please add 3",
				"Last",
			]),
		);
	});

	it("an Undo of a removal still out: the ask is posted, first as it was", async () => {
		const back = heldJson();
		const edits: Answer[] = [
			Response.json(withAsks({ asks: two.slice(1) })),
			back.response,
		];
		const { posts } = setup(withAsks(), {
			[EDIT]: () => edits.shift() as Answer,
		});
		await ready();
		await userEvent.click(
			screen.getByRole("button", { name: /^Remove the ask “Attach/ }),
		);
		await userEvent.click(await screen.findByTestId("triage-undo"));
		await userEvent.click(sendBack());
		expect(sent(posts)).toBeUndefined();
		back.release(withAsks());
		await waitFor(() =>
			expect(sent(posts)?.map((k) => k.text)).toEqual([
				"Attach the dashboard",
				"Add an alert",
			]),
		);
	});

	it.each([
		["an Accept", "the ask “Mine”"],
		["an Add back", 'adding back "Please add 3"'],
	])(
		"%s that is refused: nothing is posted, and it says so",
		async (_, what) => {
			const out = heldJson();
			const { posts } = setup(mine, { [SUGGESTION]: () => out.response });
			await ready();
			await accept(what);
			await userEvent.click(sendBack());
			out.release({ error: "Said by the server" }, 409);
			expect(
				await screen.findByText(
					"Not posted: a change to the asks wasn't saved.",
				),
			).toBeInTheDocument();
			const row = screen
				.getByText("Said by the server")
				.closest("[data-triage-suggestion]");
			await waitFor(() =>
				expect(row).toContainElement(document.activeElement as HTMLElement),
			);
			expect(sent(posts)).toBeUndefined();
		},
	);

	/** The writes of the triage answered in turn, by address; a function is called as its turn comes. */
	const inTurn = (all: Record<string, (() => Answer)[]>) =>
		Object.fromEntries(
			Object.entries(all).map(([path, list]) => [
				path,
				() => (list.shift() as () => Answer)(),
			]),
		);
	/** `mine`, its first ask reading `text`, the agent's suggestion still there or not. */
	const first = (text: string, by: "ai" | "human" = "human") => ({
		...mine,
		asks: [
			shownAsk(1, {
				text:
					by === "ai"
						? byAgent(text)
						: byHand(text, "Theirs", "It reads better"),
			}),
			...mine.asks.slice(1),
		],
	});
	const typeOver = async (text: string, more: string) => {
		await userEvent.click(screen.getByText(text));
		await userEvent.keyboard(more);
	};

	it("typed, its save out, then an Accept: the agent's text is posted, as the page ends", async () => {
		const save = heldJson();
		const { posts } = setup(
			mine,
			inTurn({
				[EDIT]: [() => save.response],
				[SUGGESTION]: [() => Response.json(first("Theirs", "ai"))],
			}),
		);
		await ready();
		await typeOver("Mine", " typed");
		await accept("the ask “Mine”");
		await userEvent.click(sendBack());
		save.release(first("Mine typed"));
		await waitFor(() => expect(sent(posts)?.[0]?.text).toBe("Theirs"));
	});

	it("a second edit out, then an Undo of the first: the text the Undo brings back is posted", async () => {
		const save = heldJson();
		const reads = (text: string) =>
			withAsks({
				asks: [
					shownAsk(1, { text: byHand(text, "Attach the dashboard") }),
					...two.slice(1),
				],
			});
		const { posts } = setup(
			withAsks(),
			inTurn({
				[EDIT]: [
					() => Response.json(reads("Attach the dashboard 1")),
					() => save.response,
					() => Response.json(withAsks()),
				],
			}),
		);
		await ready();
		await typeOver("Attach the dashboard", " 1{Enter}");
		const undo = await screen.findByTestId("triage-undo");
		await typeOver("Attach the dashboard 1", " 2{Enter}");
		await userEvent.click(undo);
		await userEvent.click(sendBack());
		save.release(reads("Attach the dashboard 1 2"));
		await waitFor(() =>
			expect(sent(posts)?.[0]?.text).toBe("Attach the dashboard"),
		);
	});

	it("an Undo back to the agent's text, an analysis landing with it: the text it brought back is posted, not the new one", async () => {
		const out = heldJson();
		const edited = withAsks({
			asks: [
				shownAsk(1, { text: byHand("Edited", "Attach the dashboard") }),
				...two.slice(1),
			],
		});
		const { posts } = setup(
			withAsks(),
			inTurn({
				[EDIT]: [() => Response.json(edited), () => out.response],
			}),
		);
		await ready();
		await userEvent.click(screen.getByText("Attach the dashboard"));
		await userEvent.clear(screen.getByDisplayValue("Attach the dashboard"));
		await userEvent.keyboard("Edited{Enter}");
		await userEvent.click(await screen.findByTestId("triage-undo"));
		await userEvent.click(sendBack());
		out.release(
			withAsks({
				asks: [
					shownAsk(1, { text: byAgent("Reworded since") }),
					...two.slice(1),
				],
			}),
		);
		await waitFor(() =>
			expect(sent(posts)?.[0]?.text).toBe("Attach the dashboard"),
		);
	});

	it("a refused edit isn't hidden by a Dismiss after it: nothing is posted", async () => {
		const save = heldJson();
		const { posts } = setup(
			mine,
			inTurn({
				[EDIT]: [() => save.response],
				[SUGGESTION]: [() => Response.json(mine)],
			}),
		);
		await ready();
		await typeOver("Mine", " typed");
		await userEvent.click(
			screen.getByRole("button", {
				name: "Dismiss the suggestion for the ask “Mine”",
			}),
		);
		await userEvent.click(sendBack());
		save.release({ error: "Said by the server" }, 409);
		expect(
			await screen.findByText("Not posted: a change to the asks wasn't saved."),
		).toBeInTheDocument();
		expect(sent(posts)).toBeUndefined();
	});

	it("a refused edit that an Accept replaced stops nothing: the Accept's text is posted", async () => {
		const save = heldJson();
		const { posts } = setup(
			mine,
			inTurn({
				[EDIT]: [() => save.response],
				[SUGGESTION]: [() => Response.json(first("Theirs", "ai"))],
			}),
		);
		await ready();
		await typeOver("Mine", " typed");
		await accept("the ask “Mine”");
		await userEvent.click(sendBack());
		save.release({ error: "Said by the server" }, 409);
		await waitFor(() => expect(sent(posts)?.[0]?.text).toBe("Theirs"));
	});

	it("the other way round, an Accept out and then typed over: what was typed is posted", async () => {
		const out = heldJson();
		const { posts } = setup(
			mine,
			inTurn({
				[SUGGESTION]: [() => out.response],
				[EDIT]: [() => Response.json(first("Mine again"))],
			}),
		);
		await ready();
		await accept("the ask “Mine”");
		await typeOver("Mine", " again");
		await userEvent.click(sendBack());
		out.release(first("Theirs", "ai"));
		await waitFor(() => expect(sent(posts)?.[0]?.text).toBe("Mine again"));
	});

	it("an Undo out and then typed over: what was typed is posted", async () => {
		const out = heldJson();
		const edited = withAsks({
			asks: [
				shownAsk(1, { text: byHand("Edited", "Attach the dashboard") }),
				...two.slice(1),
			],
		});
		const { posts } = setup(
			withAsks(),
			inTurn({
				[EDIT]: [
					() => Response.json(edited),
					() => out.response,
					() => Response.json(edited),
				],
			}),
		);
		await ready();
		await userEvent.click(screen.getByText("Attach the dashboard"));
		await userEvent.clear(screen.getByDisplayValue("Attach the dashboard"));
		await userEvent.keyboard("Edited{Enter}");
		await userEvent.click(await screen.findByTestId("triage-undo"));
		await typeOver("Edited", " again");
		await userEvent.click(sendBack());
		out.release(withAsks());
		await waitFor(() => expect(sent(posts)?.[0]?.text).toBe("Edited again"));
	});

	it("a refused edit of an ask then removed stops nothing: the rest is posted", async () => {
		const save = heldJson();
		const { posts } = setup(
			withAsks(),
			inTurn({
				[EDIT]: [
					() => save.response,
					() => Response.json(withAsks({ asks: two.slice(1) })),
				],
			}),
		);
		await ready();
		await typeOver("Attach the dashboard", " now{Enter}");
		await userEvent.click(
			screen.getByRole("button", { name: /^Remove the ask “Attach/ }),
		);
		await userEvent.click(sendBack());
		save.release({ error: "Said by the server" }, 409);
		await waitFor(() =>
			expect(sent(posts)?.map((k) => k.text)).toEqual(["Add an alert"]),
		);
	});

	it("an ask the page has already, its own answer still out: posted once", async () => {
		const out = heldJson();
		const added = withAsks({
			asks: [
				...two,
				shownAsk(9, { added: true, text: { value: "Own", by: "human" } }),
			],
		});
		const { posts, client } = setup(withAsks(), {
			[EDIT]: () => out.response,
		});
		await ready();
		await userEvent.type(composer(), "Own{Enter}");
		// A read of the triage got there before the answer.
		act(() => {
			client.setQueryData(triageQuery.queryKey, added);
		});
		await userEvent.click(sendBack());
		out.release(added);
		await waitFor(() =>
			expect(sent(posts)?.map((k) => k.id)).toEqual([
				itemId(1),
				itemId(2),
				itemId(9),
			]),
		);
	});

	it("an analysis and a push that arrive during the press change nothing of it", async () => {
		const out = heldJson();
		const { posts, client } = setup(withAsks(), {
			[EDIT]: () => out.response,
		});
		await ready();
		await userEvent.click(screen.getByText("Attach the dashboard"));
		await userEvent.keyboard(" now");
		await userEvent.click(sendBack());
		act(() => {
			client.setQueryData(sessionQuery.queryKey, {
				...info,
				snapshotHead: "d".repeat(40),
			});
			client.setQueryData(
				triageQuery.queryKey,
				withAsks({ asks: [shownAsk(7)] }),
			);
		});
		out.release(withAsks({ asks: [shownAsk(7)] }));
		await waitFor(() => expect(sent(posts)).toBeDefined());
		expect(posts.at(-1)?.body).toMatchObject({
			head: HEAD,
			asks: [
				{ id: itemId(1), text: "Attach the dashboard now" },
				{ id: itemId(2), text: "Add an alert" },
			],
		});
	});
});

describe("a Prepare that posted while they were elsewhere", () => {
	it.each([
		[
			"with asks",
			withAsks(),
			"https://github.com/r/1",
			"Sent your asks on #12 to bob",
		],
		["with none", triageView(), null, "Your agent is preparing #12"],
	])("%s: a toast, and they stay", async (_, view, link, says) => {
		const out = heldJson();
		const { router, posts } = page({ view, path: () => out.response });
		await ready();
		await waitFor(() => expect(prepare()).not.toHaveAttribute("aria-disabled"));
		await userEvent.click(prepare());
		await waitFor(() => expect(posts).toHaveLength(1));
		await act(() =>
			router.navigate({ to: "/r/$id/details", params: { id: REVIEW } }),
		);
		out.release({
			view,
			asked: true,
			...(link ? { review: { url: link } } : {}),
		});
		const toast = await screen.findByTestId("prepared-toast");
		expect(toast).toHaveTextContent(says);
		if (link) {
			expect(within(toast).getByRole("link")).toHaveAttribute("href", link);
		}
		expect(router.state.location.pathname).toBe(`/r/${REVIEW}/details`);
	});
});

it("what a Prepare couldn't do stays told on the Overview, which doesn't say it", async () => {
	const out = heldJson();
	const { router, posts } = page({ path: () => out.response });
	await ready();
	await userEvent.click(prepare());
	await waitFor(() => expect(posts).toHaveLength(1));
	await leave(router, "/r/$id/files");
	out.release({
		view: withAsks(),
		review: {},
		askFailed: "The question couldn't be stored",
	});
	await screen.findByTestId("path-problem");
	await leave(router, "/r/$id/overview");
	await act(async () => {});
	expect(screen.getByTestId("path-problem")).toHaveTextContent(
		"Your agent wasn't asked",
	);
});

describe("Snooze", () => {
	const ANNOTATE = `/api/home/prs/${info.pr.owner}/${info.pr.repo}/${info.pr.number}/annotations`;
	const row = {
		owner: info.pr.owner,
		repo: info.pr.repo,
		number: info.pr.number,
	};
	const home = (repos: string[]) => () =>
		Response.json({
			view: { name: "My PRs", repos },
			refreshMinutes: 2,
			viewer: { login: "octo", avatarUrl: "" },
			viewerError: null,
			configProblems: [],
			startedRepos: [],
		});

	/** Home lists `repos`; `asked`: the calls, in order. */
	const setup = (repos: string[]) => {
		const asked: string[] = [];
		const opened = withAgent({
			answers: {
				"/api/home": home(repos),
				"/api/home/repos/acme/widget": () => {
					asked.push("repo");
					return Response.json({ rows: [], error: null, refreshedAt: null });
				},
				[ANNOTATE]: () => {
					asked.push("snooze");
					return Response.json(row);
				},
			},
		});
		return { ...opened, asked };
	};

	it("opens Home's choices; one snoozes the PR, its repo read first, and goes Home", async () => {
		const { router, asked, client } = setup(["acme/widget"]);
		await ready();
		// What the tab kept of an answer cut off as Home was left.
		client.setQueryData(homeQuery.queryKey, null as never);
		await userEvent.click(button("Snooze"));
		for (const name of [
			/^Tomorrow/,
			/^In 3 days/,
			/^Next Monday/,
			/^Pick a date/,
		]) {
			expect(screen.getByRole("button", { name })).toBeInTheDocument();
		}
		expect(screen.getByRole("switch")).toBeChecked();
		await userEvent.click(screen.getByRole("button", { name: /^Tomorrow/ }));
		await waitFor(() => expect(router.state.location.pathname).toBe("/"));
		expect(asked.slice(0, 2)).toEqual(["repo", "snooze"]);
	});

	it.each(["the page left", "its panel closed", "offline"])(
		"a failed one is told with %s",
		async (when) => {
			const out = heldJson();
			const { router } = withAgent({
				answers: {
					"/api/home": () => out.response,
				},
			});
			await ready();
			if (when === "offline") act(() => onlineManager.setOnline(false));
			await userEvent.click(button("Snooze"));
			await userEvent.click(screen.getByRole("button", { name: /^Tomorrow/ }));
			if (when === "the page left") await leave(router, "/r/$id/files");
			if (when === "its panel closed") await userEvent.keyboard("{Escape}");
			out.release({ error: "Home can't be read" }, 500);
			const says = "Not snoozed: Home can't be read";
			if (when === "offline") {
				expect(await screen.findByText(says)).toBeInTheDocument();
				return;
			}
			const toast = await screen.findByTestId("path-problem");
			expect(toast).toHaveTextContent(/#12/);
			expect(toast).toHaveTextContent(says);
		},
	);

	it("a failure told in a toast: still there on the Overview, which doesn't say it, and gone as a new Snooze starts", async () => {
		const reads: Answer[] = [
			Response.json({ error: "boom" }, { status: 500 }),
			home(["acme/widget"])(),
		];
		const out = heldJson();
		let first = true;
		const { router } = withAgent({
			answers: {
				"/api/home": async () => {
					if (first) {
						first = false;
						await out.response;
					}
					return reads.shift() ?? home(["acme/widget"])();
				},
				"/api/home/repos/acme/widget": () =>
					Response.json({ rows: [], error: null, refreshedAt: null }),
				[ANNOTATE]: () => Response.json(row),
				[PATH]: () => refused(409, { code: "pr-over" }),
			},
		});
		await ready();
		// What the Overview does say is of a press, not of this.
		await waitFor(() => expect(prepare()).not.toHaveAttribute("aria-disabled"));
		await userEvent.click(prepare());
		await screen.findByRole("alert");
		await userEvent.click(button("Snooze"));
		await userEvent.click(screen.getByRole("button", { name: /^Tomorrow/ }));
		await leave(router, "/r/$id/files");
		out.release({});
		const toast = await screen.findByTestId("path-problem");
		expect(toast).toHaveTextContent("Not snoozed: boom");
		await userEvent.keyboard("{Escape}");
		await leave(router, "/r/$id/overview");
		await act(async () => {});
		expect(screen.getByTestId("path-problem")).toHaveTextContent("boom");
		if (!screen.queryByRole("button", { name: /^Tomorrow/ })) {
			await userEvent.click(button("Snooze"));
		}
		await userEvent.click(screen.getByRole("button", { name: /^Tomorrow/ }));
		await waitFor(() => expect(router.state.location.pathname).toBe("/"));
		expect(screen.queryByTestId("path-problem")).toBeNull();
	});

	it("a PR that isn't on Home: says so, and stays", async () => {
		const { router, asked } = setup(["acme/other"]);
		await ready();
		await userEvent.click(button("Snooze"));
		await userEvent.click(screen.getByRole("button", { name: /^Tomorrow/ }));
		expect(
			await screen.findByText("Not snoozed: acme/widget isn't on your Home"),
		).toBeInTheDocument();
		expect(asked).toEqual([]);
		expect(router.state.location.pathname).toBe(`/r/${REVIEW}/overview`);
	});
});
