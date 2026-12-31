// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { heldJson } from "../../../test/loading";
import {
	byAgent,
	itemId,
	shownAnalysis,
	shownAsk,
	triageView,
} from "../../../test/triage";
import type { AgentStatus } from "../../shared/agent";
import type { PathAnswer, TriageView } from "../../shared/triage";
import type { PrOverview } from "../../shared/types";
import { homeQuery } from "../home/homeApi";
import { SENT_BACK_MS } from "./PathToast";
import { pathToast } from "./pathNote";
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
	act(() => pathToast.show(null));
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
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
				post: { state: "posting" },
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
				post: { state: "posted", url: "https://github.com/r/1" },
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
					post: { state: "failed", error: "It never reached GitHub" },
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
					post: { state: "failed", error: "It never reached GitHub" },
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
			"Not posted: the PR moved on. Refresh, then press again.",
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
		[500, {}, "Not posted: Said by the server"],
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

describe("what is typed goes with the press", () => {
	const EDIT = "/api/triage/edit";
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
	const box = () =>
		screen.getByRole("textbox", { name: "Ask bob for something else" });

	it("an ask only typed in the box is added first, then sent", async () => {
		const { posts } = typing(
			() => Response.json(triageView({ asks: [own] })),
			triageView(),
		);
		await ready();
		await userEvent.type(box(), "  One more ");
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
		["an ask that can't be added", () => userEvent.type(box(), "One more")],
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
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Said by the server",
		);
		await waitFor(() => expect(sendBack()).not.toHaveTextContent("Posting"));
		expect(posts.map((p) => p.path)).toEqual([EDIT]);
		// The keyboard, and so the page, is on it.
		await waitFor(() =>
			expect(screen.getByRole("alert").closest("[data-ask]")).toContainElement(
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
