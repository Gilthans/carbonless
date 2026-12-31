// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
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
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectLoadingThen, heldJson } from "../../../test/loading";
import {
	byAgent,
	byHand,
	itemId,
	shownAnalysis,
	shownDimension,
	triageView,
} from "../../../test/triage";
import type { AgentStatus } from "../../shared/agent";
import {
	DEFAULT_ANALYSIS_PROMPT,
	DEFAULT_PREP_PROMPT,
	type OverviewSettings,
	type Score,
	type Shown,
	type ShownDimension,
	type TriageRun,
	type TriageView,
} from "../../shared/triage";
import type {
	FileSummary,
	PresetInfo,
	PrOverview,
	ReviewThread,
	ReviewView,
	SessionInfo,
	ThreadsView,
} from "../../shared/types";
import {
	closeReviewDrawer,
	isReviewDrawerOpen,
	takeComposerCaret,
} from "../agent/drawerStore";
import { DRAFT_KEY } from "../agent/ReviewConversationDrawer";
import { closeAgentSetup } from "../agent/setupStore";
import { agentDraftText, resetAgentDrafts } from "../agent/threadAgent";
import { takeTriageAsk } from "../agent/triageAsk";
import { sessionQuery, triageQuery } from "../api";
import { newQueryClient } from "../queryClient";
import { createAppRouter } from "../router";

// The other pages, by name: what they show isn't this page's business.
vi.mock("../overview/OverviewPage", () => ({
	OverviewPage: () => <p>The details</p>,
}));
vi.mock("../files/FilesPage", () => ({ FilesPage: () => <p>The files</p> }));

const REVIEW = "01testreview0000000000000a";
const HEAD = "b".repeat(40);

const info: SessionInfo = {
	pr: {
		owner: "acme",
		repo: "widget",
		number: 12,
		title: "Add widget cache",
		url: "https://github.com/acme/widget/pull/12",
	},
	viewer: "octo",
	snapshotHead: HEAD,
	// GitHub's head moved on: the path goes on the head the review shows.
	currentHead: "c".repeat(40),
	headMoved: true,
	patchset: null,
	asOf: null,
	pinnedHead: null,
	patchsets: [],
	lastSeen: null,
	head: null,
};

const overview: PrOverview = {
	title: "Add widget cache",
	number: 12,
	url: "https://github.com/acme/widget/pull/12",
	author: "bob",
	body: "",
	bodyHtml: "",
	isDraft: false,
	state: "OPEN",
	createdAt: "2026-01-01T09:00:00Z",
	updatedAt: "2026-01-05T09:00:00Z",
	baseBranch: "main",
	headBranch: "cache",
	mergeable: "CONFLICTING",
	requestedReviewers: [],
	reviews: [],
	commenters: [],
	humanStarted: false,
	youAuthor: false,
	checks: [
		{ name: "lint", status: "failing", url: "https://ci.example/lint" },
		{ name: "unit", status: "passing" },
	],
	readId: "read1",
	fetchedAt: "2026-01-05T12:00:00Z",
	servedAt: "2026-01-05T12:00:01Z",
	writes: "on",
	commentLeft: true,
	pendingReview: null,
};

const threads = (...resolved: boolean[]): ThreadsView => ({
	threads: resolved.map(
		(r, i) =>
			({
				id: `t${i}`,
				resolved: r,
				bot: i % 2 === 1,
				lastActivityAt: "2026-01-02T09:00:00Z",
				participants: [],
				attention: [],
			}) as unknown as ReviewThread,
	),
	complete: true,
});

const review: ReviewView = {
	revision: "r1",
	patchset: null,
	files: [
		{ path: "a.ts", additions: 600, deletions: 95, clusters: [] },
		{ path: "b.ts", additions: 12, deletions: 0, clusters: [] },
	] as unknown as FileSummary[],
	progress: {
		clusters: { total: 0, reviewed: 0, crossedOff: 0 },
		lines: { total: 0, reviewed: 0, crossedOff: 0 },
		files: { total: 0, reviewed: 0, crossedOff: 0, done: 0 },
	},
} as ReviewView;

const NEW = triageView();
const settings: OverviewSettings = {
	auto: false,
	analysisPrompt: DEFAULT_ANALYSIS_PROMPT,
	prepPrompt: DEFAULT_PREP_PROMPT,
	own: { analysisPrompt: false, prepPrompt: false },
};
const SIZE = "2 files +612 \u221295";

type Answer = Response | Promise<Response>;
/** The app at the review's Overview; `answers` replace the usual ones. */
function open(
	answers: Record<string, () => Answer> = {},
	client = newQueryClient(),
) {
	const posts: { path: string; body: unknown }[] = [];
	const usual: Record<string, () => Answer> = {
		"/api/session": () => Response.json(info),
		"/api/overview": () => Response.json(overview),
		"/api/threads": () => Response.json(threads(false, false, true)),
		"/api/review": () => Response.json(review),
		"/api/triage": () => Response.json(NEW),
		"/api/triage/path": () => new Response(null, { status: 204 }),
		"/api/overview-settings": () => Response.json(settings),
		...answers,
	};
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const path = new URL(String(input), "http://test").pathname.replace(
				`/api/r/${REVIEW}/`,
				"/api/",
			);
			if (init?.method === "POST" && path.startsWith("/api/triage/")) {
				posts.push({ path, body: JSON.parse(String(init?.body)) });
			}
			return (
				(await usual[path]?.()) ??
				Response.json({ error: "Not here" }, { status: 404 })
			);
		}),
	);
	vi.stubGlobal("scrollTo", vi.fn());
	const router = createAppRouter({ initialPath: `/r/${REVIEW}/overview` });
	render(
		<QueryClientProvider client={client}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
	return { router, client, posts };
}

const page = () => screen.getByRole("region", { name: "Overview" });
const status = () => screen.queryByRole("list", { name: "Status" });
const quick = () => screen.findByRole("link", { name: /^Quick Review/ });
const landing = (client: ReturnType<typeof newQueryClient>) =>
	client.getQueryData(triageQuery.queryKey)?.landing;

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	resetAgentDrafts();
	closeReviewDrawer();
	closeAgentSetup();
	takeComposerCaret();
	vi.unstubAllGlobals();
});

describe("TriagePage", () => {
	it("shows the header, the status row and Quick Review with the size", async () => {
		open();
		// Once the PR is read: its skeleton has the title too, from the session.
		await waitFor(() => expect(status()).toBeInTheDocument());
		expect(
			screen.getByRole("heading", { level: 2, name: overview.title }),
		).toBeInTheDocument();
		expect(within(page()).getByText("bob")).toBeInTheDocument();
		expect(within(page()).getByText("main ← cache")).toBeInTheDocument();
		expect(
			within(page()).getByRole("link", { name: "View on GitHub" }),
		).toHaveAttribute("href", overview.url);
		await within(page()).findAllByRole("img", { name: SIZE });
		const row = within(status() as HTMLElement);
		// Every unresolved thread, people's and bots', as Details lists them.
		expect(
			await row.findByRole("link", { name: "2 unresolved threads" }),
		).toHaveAttribute("href", `/r/${REVIEW}/details`);
		expect(row.getByText("Conflicts")).toBeInTheDocument();
		expect(row.getByRole("button", { name: "1 passing" })).toBeInTheDocument();
		const size = row.getByRole("img", { name: SIZE });
		expect(size.closest("[aria-describedby]")).toHaveAccessibleDescription(
			"Files and lines changed",
		);
		expect(await quick()).toHaveAccessibleName(`Quick Review ${SIZE}`);
	});

	it("a CI chip opens the checks", async () => {
		open();
		await userEvent.click(
			await screen.findByRole("button", { name: "1 failing" }),
		);
		const list = screen.getByRole("list", { name: "Checks" });
		expect(within(list).getByRole("link", { name: "lint" })).toHaveAttribute(
			"href",
			"https://ci.example/lint",
		);
	});

	it.each([
		["draft", { isDraft: true }, "Draft"],
		["merged", { state: "MERGED" }, "Merged"],
		["closed", { state: "CLOSED" }, "Closed"],
	] as const)("the status row says %s, once", async (_, more, label) => {
		open({ "/api/overview": () => Response.json({ ...overview, ...more }) });
		expect(await screen.findByText(label)).toBeInTheDocument();
		expect(status()).toHaveTextContent(label);
		// Closed or merged: nothing left to conflict.
		expect(screen.queryAllByText("Conflicts")).toHaveLength(
			"state" in more ? 0 : 1,
		);
	});

	it("while the PR is read: skeletons, never a 0 or an empty row", async () => {
		const pr = heldJson();
		open({ "/api/overview": () => pr.response });
		await expectLoadingThen({
			loading: () => screen.queryByText("Loading the PR from GitHub…"),
			empty: [
				status,
				() => screen.queryByText(/0 files|No files/),
				() => screen.queryByText(/unresolved/),
				() => screen.queryByText("No checks"),
			],
			release: () => {
				expect(
					screen
						.getByText("Loading the PR from GitHub…")
						.closest("[aria-busy=true]"),
				).not.toBeNull();
				pr.release(overview);
			},
			result: status,
		});
	});

	it("while the PR is read: what the session knows shows, the rest is bars", async () => {
		const pr = heldJson();
		open({
			"/api/overview": () => pr.response,
			"/api/session": () =>
				Response.json({
					...info,
					pr: { ...info.pr, baseBranch: "main", headBranch: "cache" },
				}),
		});
		expect(
			await screen.findByRole("heading", { level: 2, name: overview.title }),
		).toBeInTheDocument();
		expect(within(page()).getByText("main ← cache")).toBeInTheDocument();
		expect(
			within(page()).getByRole("link", { name: "View on GitHub" }),
		).toHaveAttribute("href", overview.url);
		expect(
			screen
				.getByText("Loading the PR from GitHub…")
				.closest("[aria-busy=true]"),
		).not.toBeNull();
		expect(status()).toBeNull();
		pr.release(overview);
		await waitFor(() => expect(status()).toBeInTheDocument());
	});

	it("while the threads are read: a skeleton, never none", async () => {
		const read = heldJson();
		// Every stage waits on the one answer.
		open({ "/api/threads": async () => (await read.response).clone() });
		await expectLoadingThen({
			loading: () => screen.queryByText("Loading the threads"),
			empty: [() => screen.queryByRole("link", { name: /unresolved/ })],
			release: () => read.release(threads(true)),
			result: () =>
				screen.queryByRole("link", { name: "No unresolved threads" }),
		});
	});

	it("while the files are read: skeletons, never 0 files", async () => {
		const files = heldJson();
		open({ "/api/review": () => files.response });
		await waitFor(() => expect(status()).toBeInTheDocument());
		// Both places: the status row's, then Quick Review's.
		expect(screen.getAllByText("Loading the size")).toHaveLength(2);
		expect(screen.queryByRole("img", { name: /file/ })).toBeNull();
		files.release({ ...review, files: [] });
		expect(
			await screen.findAllByRole("img", { name: "No files changed" }),
		).toHaveLength(2);
		expect(screen.queryByText("Loading the size")).toBeNull();
	});

	it("the PR and its files can't be read: the errors, and Quick Review works", async () => {
		const fail = (error: string) => () =>
			Response.json({ error }, { status: 502 });
		const { router } = open({
			"/api/overview": fail("gh: no such PR"),
			"/api/review": fail("git failed"),
		});
		expect(await screen.findByText("gh: no such PR")).toBeInTheDocument();
		expect(await screen.findByText("git failed")).toBeInTheDocument();
		expect(screen.queryByText("Loading the size")).toBeNull();
		await userEvent.click(await quick());
		expect(await screen.findByText("The files")).toBeInTheDocument();
		expect(router.state.location.pathname).toBe(`/r/${REVIEW}/files`);
	});

	it("the threads can't be read: the error, no count", async () => {
		open({
			"/api/threads": () =>
				Response.json({ error: "gh: threads failed" }, { status: 502 }),
		});
		expect(await screen.findByText("gh: threads failed")).toBeInTheDocument();
		expect(screen.queryByText("Loading the threads")).toBeNull();
		expect(screen.queryByRole("link", { name: /unresolved/ })).toBeNull();
	});
});

describe("Not yet triaged", () => {
	const heading = () =>
		screen.queryByRole("heading", { name: "PR not yet triaged" });
	const button = () => screen.queryByRole("button", { name: "Triage" });

	it("Triage opens the agent conversation with the request in its box, and records nothing", async () => {
		// No agent to wait for: the press opens the conversation at once.
		const { posts } = open({
			"/api/overview": () => Response.json({ ...overview, writes: "off" }),
		});
		await waitFor(() => expect(status()).toBeInTheDocument());
		expect(await screen.findByRole("button", { name: "Triage" })).toBeVisible();
		expect(heading()).toBeInTheDocument();
		await userEvent.click(button() as HTMLElement);
		await waitFor(() => expect(isReviewDrawerOpen()).toBe(true));
		expect(agentDraftText(DRAFT_KEY)).toBe(DEFAULT_ANALYSIS_PROMPT);
		// Its send says which head it is about: the one the review shows.
		expect(takeTriageAsk(agentDraftText(DRAFT_KEY))).toEqual({ head: HEAD });
		expect(posts).toEqual([]);
	});

	it("Triage sends the reviewer's own prompt: read at the press, never an old one while the settings load", async () => {
		const read = heldJson();
		open({
			"/api/overview": () => Response.json({ ...overview, writes: "off" }),
			"/api/overview-settings": () => read.response,
		});
		await waitFor(() => expect(status()).toBeInTheDocument());
		await userEvent.click(
			await screen.findByRole("button", { name: "Triage" }),
		);
		expect(
			await screen.findByRole("status", { name: "Loading your prompt" }),
		).toBeInTheDocument();
		expect(isReviewDrawerOpen()).toBe(false);
		expect(agentDraftText(DRAFT_KEY)).toBe("");
		const mine = "/triage-strictly this PR";
		read.release({ ...settings, analysisPrompt: mine });
		await waitFor(() => expect(isReviewDrawerOpen()).toBe(true));
		expect(agentDraftText(DRAFT_KEY)).toBe(mine);
		expect(takeTriageAsk(mine)).toEqual({ head: HEAD });
	});

	it("the settings can't be read: Triage says so, fills nothing, and can be pressed again", async () => {
		let fail = true;
		open({
			"/api/overview": () => Response.json({ ...overview, writes: "off" }),
			"/api/overview-settings": () =>
				fail
					? Response.json({ error: "config.json: bad" }, { status: 500 })
					: Response.json(settings),
		});
		await waitFor(() => expect(status()).toBeInTheDocument());
		await userEvent.click(
			await screen.findByRole("button", { name: "Triage" }),
		);
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"config.json: bad",
		);
		expect(isReviewDrawerOpen()).toBe(false);
		fail = false;
		await userEvent.click(button() as HTMLElement);
		await waitFor(() => expect(isReviewDrawerOpen()).toBe(true));
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("a review pinned on a head can't be written: it says so without a Triage button", async () => {
		open({
			"/api/triage": () => Response.json(triageView({ writable: false })),
		});
		await waitFor(() => expect(heading()).toBeInTheDocument());
		expect(button()).toBeNull();
	});

	it("while the triage is read: a skeleton, never not yet triaged", async () => {
		const triage = heldJson();
		open({ "/api/triage": () => triage.response });
		await expectLoadingThen({
			loading: () => screen.queryByText("Loading the triage"),
			empty: [heading, button],
			release: () => triage.release(NEW),
			result: heading,
		});
	});

	it("a preset applied by Try again: the skeleton from the press until its triage is in, never not yet triaged", async () => {
		const preset: PresetInfo = {
			name: "case",
			state: "error",
			commit: null,
			appliedAt: null,
			patchsets: null,
			changed: false,
			updated: null,
			dropped: [],
			error: "fetch failed",
			otherReviewers: false,
			actions: true,
			replacedBy: null,
		};
		const retried = heldJson();
		const triage = heldJson();
		const reads: Answer[] = [Response.json(NEW), triage.response];
		open({
			"/api/session": () => Response.json({ ...info, preset }),
			"/api/preset/retry": () => retried.response,
			"/api/triage": () => reads.shift() ?? Response.json(NEW),
		});
		await waitFor(() => expect(heading()).toBeInTheDocument());
		await userEvent.click(
			await screen.findByRole("button", { name: "Try again" }),
		);
		const loading = () => screen.queryByText("Loading the triage");
		await waitFor(() => expect(loading()).toBeInTheDocument());
		expect(heading()).toBeNull();
		retried.release({
			...info,
			preset: { ...preset, state: "applied", error: null, updated: false },
		});
		// Applied, and the triage it brought still being read.
		await waitFor(() => expect(reads).toHaveLength(0));
		await expectLoadingThen({
			loading,
			empty: [heading, button],
			release: () =>
				triage.release(
					triageView({
						analysis: shownAnalysis("a".repeat(40), {
							summary: byAgent("The preset's own"),
						}),
					}),
				),
			result: () => screen.queryByText("The preset's own"),
		});
	});

	it("the triage can't be read: the error with Retry, never not yet triaged", async () => {
		let fail = true;
		open({
			"/api/triage": () =>
				fail
					? Response.json({ error: "git failed" }, { status: 500 })
					: Response.json(NEW),
		});
		expect(await screen.findByText("git failed")).toBeInTheDocument();
		expect(heading()).toBeNull();
		fail = false;
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(heading()).toBeInTheDocument());
		expect(screen.queryByText("git failed")).toBeNull();
	});

	/** Quick Review in a new tab: this page stays. */
	const middleClick = async () =>
		fireEvent(
			await quick(),
			new MouseEvent("auxclick", { bubbles: true, button: 1 }),
		);

	it("a path recorded with the triage unread leaves its error and Retry, and the next page reads it: never not yet triaged", async () => {
		const failed = () =>
			Response.json({ error: "git failed" }, { status: 500 });
		const { client, posts } = open({ "/api/triage": failed });
		expect(await screen.findByText("git failed")).toBeInTheDocument();
		await middleClick();
		await waitFor(() => expect(posts).toHaveLength(1));
		await waitFor(() => expect(client.isMutating()).toBe(0));
		expect(await screen.findByText("git failed")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
		expect(heading()).toBeNull();

		// The page anew, on the same cache.
		cleanup();
		const triage = heldJson();
		open({ "/api/triage": () => triage.response }, client);
		await expectLoadingThen({
			loading: () => screen.queryByText("Loading the triage"),
			empty: [heading, button],
			release: () => triage.release(NEW),
			result: heading,
		});
	});

	it("a Retry still out as the path is recorded is read again, not left loading", async () => {
		const record = heldJson();
		let reads = 0;
		const { client, posts } = open({
			"/api/triage": () => {
				reads++;
				if (reads <= 2) {
					return Response.json({ error: "git failed" }, { status: 500 });
				}
				// The Retry's: never answered, so only a new read can fill the page.
				return reads === 3 ? heldJson().response : Response.json(NEW);
			},
			"/api/triage/path": () => record.response,
		});
		expect(await screen.findByText("git failed")).toBeInTheDocument();
		await middleClick();
		await waitFor(() => expect(posts).toHaveLength(1));
		await userEvent.click(await screen.findByRole("button", { name: "Retry" }));
		await waitFor(() => expect(reads).toBe(3));
		record.release(null, 200);
		await waitFor(() => expect(client.isMutating()).toBe(0));
		await waitFor(() => expect(heading()).toBeInTheDocument());
		expect(reads).toBe(4);
	});

	it("a review with no triage (as of a cutoff, another viewer): no panel", async () => {
		const { client } = open({
			"/api/triage": () => Response.json({ landing: "details", path: null }),
		});
		await waitFor(() => expect(landing(client)).toBe("details"));
		await waitFor(() => expect(status()).toBeInTheDocument());
		expect(await quick()).toBeInTheDocument();
		expect(heading()).toBeNull();
		expect(button()).toBeNull();
		expect(screen.queryByText("Loading the triage")).toBeNull();
	});
});

/** An agent's status, as the page polls it. */
const agent = (more: Partial<AgentStatus> = {}): AgentStatus => ({
	state: "ready",
	configured: true,
	since: "2026-01-05T10:00:00Z",
	waiting: 0,
	connected: true,
	agent: { name: "claude-agent-acp", version: "1.0.0" },
	triageRev: NEW.rev,
	...more,
});
const analyzed = (more: Partial<TriageView> = {}) =>
	triageView({ analysis: shownAnalysis(HEAD), ...more });
/** The page with an agent; `view` and `says` are what the server says from now on. */
function withAgent(first: {
	view?: TriageView;
	says?: AgentStatus;
	answers?: Record<string, () => Answer>;
}) {
	const now = { view: first.view ?? NEW, says: first.says ?? agent() };
	const stopped = vi.fn();
	const opened = open({
		"/api/triage": () => Response.json(now.view),
		"/api/agent": () => Response.json(now.says),
		"/api/agent/threads": () => Response.json({ threads: [], revision: "t1" }),
		"/api/agent/cancel": () => {
			stopped();
			return Response.json({ ok: true });
		},
		...first.answers,
	});
	const poll = () =>
		act(async () => {
			await opened.client.refetchQueries({ queryKey: ["agent"], exact: true });
		});
	return { ...opened, now, poll, stopped };
}
const line = () => screen.queryByRole("group", { name: "Analysis" });
const waitingFor = () => screen.queryByText("Waiting for your agent");
const analyzing = () => screen.queryByText("Claude Code is analyzing");
const summary = () => screen.queryByRole("region", { name: "Summary" });
const NOT_YET = () => screen.queryByText("PR not yet triaged");
const run = (r: TriageRun) => ({ run: r });

describe("a run, with nothing stored", () => {
	it("waiting: the panel says it waits for the agent, with a link to the conversation; no skeletons", async () => {
		withAgent({
			view: triageView(run({ state: "waiting" })),
			says: agent({ state: "off", connected: false }),
		});
		await waitFor(() => expect(waitingFor()).toBeInTheDocument());
		expect(NOT_YET()).toBeNull();
		expect(analyzing()).toBeNull();
		expect(screen.queryByTestId("analysis-skeleton")).toBeNull();
		expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Ask" }));
		expect(isReviewDrawerOpen()).toBe(true);
	});

	it("running: the line with the spinner and Stop over skeletons, then the analysis with no reload", async () => {
		const { now, poll, stopped } = withAgent({
			view: triageView(run({ state: "running" })),
			says: agent({ state: "busy", triaging: true }),
		});
		await waitFor(() => expect(analyzing()).toBeInTheDocument());
		expect(NOT_YET()).toBeNull();
		expect(summary()).toBeNull();
		expect(
			screen.getByTestId("analysis-skeleton").closest("[aria-busy=true]"),
		).not.toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Stop" }));
		expect(stopped).toHaveBeenCalledTimes(1);
		now.view = analyzed({ rev: "2".repeat(40) });
		now.says = agent({ triageRev: "2".repeat(40) });
		await poll();
		await waitFor(() => expect(summary()).toHaveTextContent("Adds a thing."));
		expect(screen.queryByTestId("analysis-skeleton")).toBeNull();
		expect(analyzing()).toBeNull();
	});

	it("triaging with no request counts as running", async () => {
		withAgent({ says: agent({ state: "busy", triaging: true }) });
		await waitFor(() => expect(analyzing()).toBeInTheDocument());
		expect(NOT_YET()).toBeNull();
	});

	it("a preparation's turn (busy, not triaging) is no run", async () => {
		withAgent({ says: agent({ state: "busy", splitting: true }) });
		await waitFor(() => expect(NOT_YET()).toBeInTheDocument());
		expect(analyzing()).toBeNull();
	});

	it("the agent took a question that isn't the triage: no Stop, which would stop another turn", async () => {
		withAgent({
			view: triageView(run({ state: "running" })),
			says: agent({
				state: "busy",
				answering: { thread: "other", text: "", activity: [] },
			}),
		});
		await waitFor(() => expect(analyzing()).toBeInTheDocument());
		expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
	});

	it("failed: the reason, as text, with Analyze again, which fills the box", async () => {
		withAgent({
			view: triageView(run({ state: "failed", error: "<b>Out</b> of tokens" })),
		});
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"<b>Out</b> of tokens",
		);
		expect(NOT_YET()).toBeNull();
		await userEvent.click(
			screen.getByRole("button", { name: "Analyze again" }),
		);
		await waitFor(() =>
			expect(agentDraftText(DRAFT_KEY)).toBe(DEFAULT_ANALYSIS_PROMPT),
		);
	});

	it("unfinished: the agent finished without an analysis, with the way to the conversation", async () => {
		withAgent({ view: triageView(run({ state: "unfinished" })) });
		expect(
			await screen.findByText("Claude Code finished without an analysis"),
		).toBeInTheDocument();
		expect(NOT_YET()).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Ask" }));
		await waitFor(() => expect(isReviewDrawerOpen()).toBe(true));
	});

	it("the run ends with no new revision: the page hears of it from the agent's state", async () => {
		const { now, poll } = withAgent({
			view: triageView(run({ state: "running" })),
			says: agent({ state: "busy" }),
		});
		await waitFor(() => expect(analyzing()).toBeInTheDocument());
		now.view = triageView(run({ state: "unfinished" }));
		now.says = agent();
		await poll();
		expect(
			await screen.findByText("Claude Code finished without an analysis"),
		).toBeInTheDocument();
	});
});

describe("Analyzed", () => {
	it("the line: who, when, the push it read; Analyze again fills the box with the prompt", async () => {
		withAgent({
			view: analyzed({
				analysis: shownAnalysis(HEAD, { patchset: 2 }),
			}),
		});
		await waitFor(() => expect(line()).toBeInTheDocument());
		const l = within(line() as HTMLElement);
		expect(l.getByText("Claude Code")).toBeInTheDocument();
		expect(l.getByText("PS2")).toBeInTheDocument();
		expect(l.getByText(HEAD.slice(0, 7))).toBeInTheDocument();
		expect(line()?.querySelector("time")).toHaveAttribute(
			"datetime",
			"2026-01-05T11:00:00Z",
		);
		expect(l.queryByText("Older push")).toBeNull();
		expect(l.queryByRole("button", { name: /suggestion/ })).toBeNull();
		await userEvent.click(l.getByRole("button", { name: "Analyze again" }));
		await waitFor(() => expect(isReviewDrawerOpen()).toBe(true));
		expect(agentDraftText(DRAFT_KEY)).toBe(DEFAULT_ANALYSIS_PROMPT);
	});

	it("an analysis of an older push says so", async () => {
		withAgent({
			view: analyzed({ analysis: shownAnalysis(HEAD, { older: true }) }),
		});
		expect(await screen.findByText("Older push")).toBeInTheDocument();
	});

	it("the review's head moved: the triage is read again, with no new revision of its own", async () => {
		const { client, now } = withAgent({ view: analyzed() });
		await waitFor(() => expect(line()).toBeInTheDocument());
		expect(screen.queryByText("Older push")).toBeNull();
		now.view = analyzed({ analysis: shownAnalysis(HEAD, { older: true }) });
		act(() => {
			client.setQueryData(sessionQuery.queryKey, {
				...info,
				snapshotHead: "d".repeat(40),
			});
		});
		expect(await screen.findByText("Older push")).toBeInTheDocument();
	});

	it("a run over an analysis: it stays readable, the line has the spinner and Stop, no skeletons", async () => {
		withAgent({
			view: analyzed(run({ state: "running" })),
			says: agent({ state: "busy", triaging: true }),
		});
		await waitFor(() => expect(summary()).toBeInTheDocument());
		const l = within(line() as HTMLElement);
		await waitFor(() =>
			expect(
				l.getByRole("status", { name: "Claude Code is analyzing" }),
			).toBeInTheDocument(),
		);
		expect(l.getByRole("button", { name: "Stop" })).toBeInTheDocument();
		expect(l.queryByRole("button", { name: "Analyze again" })).toBeNull();
		expect(screen.queryByTestId("analysis-skeleton")).toBeNull();
	});

	it("a run that waits over an analysis: the line says it waits", async () => {
		withAgent({
			view: analyzed(run({ state: "waiting" })),
			says: agent({ state: "off", connected: false }),
		});
		await waitFor(() => expect(summary()).toBeInTheDocument());
		expect(
			within(line() as HTMLElement).getByRole("status", {
				name: "Waiting for your agent",
			}),
		).toBeInTheDocument();
	});

	it("a run that failed over an analysis: the error, and the analysis under it", async () => {
		withAgent({
			view: analyzed(run({ state: "failed", error: "It crashed" })),
		});
		expect(await screen.findByRole("alert")).toHaveTextContent("It crashed");
		expect(summary()).toBeInTheDocument();
		expect(
			screen.getAllByRole("button", { name: "Analyze again" }),
		).toHaveLength(1);
	});

	it("the suggestions chip counts them and opens the first one's tile", async () => {
		withAgent({
			view: analyzed({
				analysis: shownAnalysis(HEAD, {
					dimensions: [
						shownDimension("a", 1, { name: "Alpha" }),
						shownDimension("b", 2, {
							name: "Beta",
							score: byHand(2, 4, "It grew"),
							headline: byHand("Mine", "Theirs", "Reworded"),
						}),
					],
				}),
			}),
		});
		await userEvent.click(
			await screen.findByRole("button", { name: "2 suggestions" }),
		);
		const open = await screen.findByRole("region", { name: "Beta: details" });
		expect(open).toHaveTextContent("It grew");
		expect(open).toHaveTextContent("Theirs");
		await waitFor(() =>
			expect(within(open).getAllByRole("group")[0]).toHaveFocus(),
		);
	});

	it("an edit posts the head and the analysis on screen, and its Undo gives the field back to the agent", async () => {
		let view = analyzed();
		const { posts } = withAgent({
			answers: {
				"/api/triage": () => Response.json(view),
				"/api/triage/edit": () => {
					const s = view.analysis?.summary.value === "Mine";
					view = analyzed({
						rev: (s ? "3" : "2").repeat(40),
						analysis: shownAnalysis(HEAD, {
							summary: s
								? { value: "Adds a thing.", by: "ai" }
								: byHand("Mine", "Adds a thing."),
						}),
					});
					return Response.json(view);
				},
			},
		});
		await userEvent.click(
			await screen.findByRole("button", { name: "Edit the summary" }),
		);
		const box = screen.getByRole("textbox", { name: "Edit the summary" });
		await userEvent.clear(box);
		await userEvent.type(box, "Mine");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		const at = { head: HEAD, analysis: view.analysis?.id };
		const what = { target: { kind: "summary" }, field: "text" };
		await userEvent.click(
			await screen.findByRole("button", { name: "Undo: the summary" }),
		);
		await waitFor(() =>
			expect(posts).toEqual([
				{ path: "/api/triage/edit", body: { ...at, ...what, value: "Mine" } },
				{ path: "/api/triage/edit", body: { ...at, ...what, cleared: true } },
			]),
		);
		await waitFor(() => expect(summary()).toHaveTextContent("Adds a thing."));
		expect(screen.queryByRole("button", { name: /^Undo/ })).toBeNull();
	});

	it("an Undo the server refuses says so", async () => {
		let view = analyzed();
		let refuse = false;
		withAgent({
			answers: {
				"/api/triage": () => Response.json(view),
				"/api/triage/edit": () => {
					if (refuse) {
						return Response.json({ error: "Not saved: no" }, { status: 400 });
					}
					refuse = true;
					view = analyzed({
						analysis: shownAnalysis(HEAD, {
							dimensions: [
								shownDimension("blast-radius", 1, { score: byHand(1, 4) }),
							],
						}),
					});
					return Response.json(view);
				},
			},
		});
		await userEvent.click(
			await screen.findByRole("button", { name: /4 of 5/ }),
		);
		await userEvent.click(screen.getByRole("radio", { name: "1" }));
		await userEvent.click(await screen.findByRole("button", { name: /^Undo/ }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Not saved: no");
	});

	it("a review with no writes shows the analysis alone", async () => {
		withAgent({ view: analyzed({ writable: false }) });
		await waitFor(() => expect(summary()).toBeInTheDocument());
		expect(screen.queryByRole("button", { name: /^Edit/ })).toBeNull();
		expect(screen.queryByRole("button", { name: "Analyze again" })).toBeNull();
	});
});

/** Whether closing or reloading the page would ask first. */
const asksToLeave = () => {
	const event = new Event("beforeunload", { cancelable: true });
	window.dispatchEvent(event);
	return event.defaultPrevented;
};
const TWO = [
	shownDimension("a", 1, { name: "Alpha" }),
	shownDimension("b", 2, { name: "Beta" }),
];
const two = (more: Partial<TriageView> = {}) =>
	analyzed({ analysis: shownAnalysis(HEAD, { dimensions: TWO }), ...more });
const tileOf = (name: string) =>
	screen.findByRole("button", { name: new RegExp(`^${name}: `) });
const detailsOf = (name: string) =>
	screen.queryByRole("region", { name: `${name}: details` });
const headlineBox = (name: string) =>
	screen.queryByRole("textbox", { name: `Edit the headline of ${name}` });
/** Opens a tile's headline in its box, `text` in place of what it held. */
async function typeHeadline(name: string, text: string) {
	if (!detailsOf(name)) await userEvent.click(await tileOf(name));
	await userEvent.click(
		screen.getByRole("button", { name: `Edit the headline of ${name}` }),
	);
	const box = headlineBox(name) as HTMLElement;
	await userEvent.clear(box);
	await userEvent.click(box);
	await userEvent.paste(text);
	return box;
}
type Router = ReturnType<typeof createAppRouter>;
const goHome = (router: Router) => act(() => router.navigate({ to: "/" }));
const goTo = (router: Router, tab: "overview" | "files") =>
	act(() =>
		router.navigate({ to: `/r/$id/${tab}`, params: { id: REVIEW } } as never),
	);

describe("text not saved yet", () => {
	it("a new analysis that drops the dimension being edited: its tile and box stay, and save", async () => {
		const { now, poll, posts } = withAgent({ view: two() });
		await typeHeadline("Alpha", "Mine");
		now.view = analyzed({
			rev: "2".repeat(40),
			analysis: shownAnalysis(HEAD, {
				id: itemId(901),
				summary: byAgent("A second look."),
				dimensions: TWO.slice(1),
			}),
		});
		now.says = agent({ triageRev: "2".repeat(40) });
		await poll();
		await waitFor(() => expect(summary()).toHaveTextContent("A second look."));
		expect(headlineBox("Alpha")).toHaveValue("Mine");
		expect(detailsOf("Alpha")).toHaveTextContent("Older push");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(posts.at(-1)?.body).toEqual({
				head: HEAD,
				analysis: itemId(901),
				target: { kind: "dimension", id: "a" },
				field: "headline",
				value: "Mine",
			}),
		);
	});

	it("leaving the page asks while a box holds text, and no more once it is dropped", async () => {
		vi.spyOn(window, "confirm").mockReturnValue(true);
		withAgent({ view: two() });
		await typeHeadline("Alpha", "Mine");
		expect(asksToLeave()).toBe(true);
		await userEvent.keyboard("{Escape}");
		expect(headlineBox("Alpha")).toBeNull();
		expect(asksToLeave()).toBe(false);
	});

	it("a save refused once the reviewer is on Home: leaving asks, and back on the page the text and why are there", async () => {
		const answer = heldJson();
		const { router, posts } = withAgent({
			view: two(),
			answers: { "/api/triage/edit": () => answer.response },
		});
		await typeHeadline("Alpha", "Mine");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(posts).toHaveLength(1));
		await goHome(router);
		expect(line()).toBeNull();
		await act(async () => answer.release({ error: "Not saved: no" }, 400));
		expect(asksToLeave()).toBe(true);
		await goTo(router, "overview");
		await waitFor(() => expect(headlineBox("Alpha")).toHaveValue("Mine"));
		expect(detailsOf("Alpha")).toBeVisible();
		expect(
			within(detailsOf("Alpha") as HTMLElement).getByRole("alert"),
		).toHaveTextContent("Not saved: no");
	});

	it("Back with a box open: the text is in its box when the reviewer returns", async () => {
		const { router, posts } = withAgent({ view: two() });
		await typeHeadline("Alpha", "Mine");
		await goHome(router);
		expect(asksToLeave()).toBe(true);
		await goTo(router, "overview");
		await waitFor(() => expect(headlineBox("Alpha")).toHaveValue("Mine"));
		expect(posts).toEqual([]);
	});

	it("typed back to the original in a dimension the analysis dropped: its box stays while it is open", async () => {
		const { now, poll } = withAgent({ view: two() });
		const box = await typeHeadline("Alpha", "Mine");
		now.view = analyzed({
			rev: "2".repeat(40),
			analysis: shownAnalysis(HEAD, {
				summary: byAgent("A second look."),
				dimensions: TWO.slice(1),
			}),
		});
		now.says = agent({ triageRev: "2".repeat(40) });
		await poll();
		await waitFor(() => expect(summary()).toHaveTextContent("A second look."));
		await userEvent.clear(box);
		await userEvent.type(box, "Headline of a");
		expect(headlineBox("Alpha")).toHaveValue("Headline of a");
		expect(headlineBox("Alpha")).toHaveFocus();
		await userEvent.keyboard("{Escape}");
		expect(screen.queryByRole("button", { name: /^Alpha: / })).toBeNull();
	});

	it("a score moved by the arrows, then Back: leaving asks, and on return its tile is open on it, or marked", async () => {
		const { router, posts } = withAgent({ view: two() });
		await userEvent.click(await tileOf("Alpha"));
		screen.getByRole("radio", { name: "1" }).focus();
		await userEvent.keyboard("{ArrowRight}");
		await goHome(router);
		expect(asksToLeave()).toBe(true);
		await goTo(router, "overview");
		await waitFor(() => expect(detailsOf("Alpha")).toBeInTheDocument());
		expect(screen.getByRole("radio", { name: "2" })).toBeChecked();
		await userEvent.click(await tileOf("Beta"));
		expect(
			await screen.findByRole("img", { name: "Not saved" }),
		).toBeInTheDocument();
		expect(posts).toEqual([]);
	});

	it("a headline too long, then a press on another tile: its own tile comes back with the text and why", async () => {
		const { posts } = withAgent({ view: two() });
		await typeHeadline("Alpha", "x".repeat(141));
		await userEvent.click(await tileOf("Beta"));
		await waitFor(() => expect(detailsOf("Alpha")).toBeInTheDocument());
		expect(headlineBox("Alpha")).toHaveValue("x".repeat(141));
		expect(
			within(detailsOf("Alpha") as HTMLElement).getByRole("alert"),
		).toHaveTextContent("a headline of 141 characters");
		expect(posts).toEqual([]);
	});

	it("a save refused while another tile's box is typed in: that one stays, the refused tile is marked", async () => {
		const answer = heldJson();
		let sent = 0;
		withAgent({
			view: two(),
			answers: {
				"/api/triage/edit": () =>
					++sent === 1 ? answer.response : Response.json(two()),
			},
		});
		await typeHeadline("Alpha", "Mine");
		await userEvent.click(await tileOf("Beta"));
		await waitFor(() => expect(detailsOf("Beta")).toBeInTheDocument());
		const box = await typeHeadline("Beta", "Typing");
		await act(async () => answer.release({ error: "Not saved: no" }, 400));
		const mark = await screen.findByRole("img", { name: "Not saved" });
		expect(mark.closest("[data-testid=dimension-tile]")).toHaveTextContent(
			"Alpha",
		);
		expect(box).toHaveFocus();
		expect(detailsOf("Alpha")).toBeNull();
		await userEvent.click(await tileOf("Alpha"));
		expect(headlineBox("Alpha")).toHaveValue("Mine");
	});

	it("a first save refused behind a second: Undo goes back to what the server had, not to the text it refused", async () => {
		const first = heldJson();
		let sent = 0;
		const { posts } = withAgent({
			view: two(),
			answers: {
				"/api/triage/edit": () =>
					++sent === 1 ? first.response : Response.json(two()),
			},
		});
		await typeHeadline("Alpha", "First");
		await userEvent.keyboard("{Enter}");
		await typeHeadline("Alpha", "Second");
		await userEvent.keyboard("{Enter}");
		await act(async () => first.release({ error: "Not saved: no" }, 400));
		await userEvent.click(await screen.findByRole("button", { name: /^Undo/ }));
		await waitFor(() => expect(posts).toHaveLength(3));
		expect(posts.map((p) => p.body)).toMatchObject([
			{ value: "First" },
			{ value: "Second" },
			{ field: "headline", cleared: true },
		]);
	});

	it("a save that lands on Home offers no Undo, then or on the next visit", async () => {
		const answer = heldJson();
		const { router, posts } = withAgent({
			view: two(),
			answers: { "/api/triage/edit": () => answer.response },
		});
		await typeHeadline("Alpha", "Mine");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(posts).toHaveLength(1));
		await goHome(router);
		await act(async () => answer.release(two()));
		await waitFor(() => expect(asksToLeave()).toBe(false));
		await goTo(router, "overview");
		await waitFor(() => expect(line()).toBeInTheDocument());
		expect(screen.queryByRole("button", { name: /^Undo/ })).toBeNull();
	});
});

describe("where the keyboard is", () => {
	const suggested = (score = byHand(2, 4, "It grew") as Shown<Score>) =>
		analyzed({
			analysis: shownAnalysis(HEAD, {
				dimensions: [
					shownDimension("a", 1, { name: "Alpha" }),
					shownDimension("b", 2, { name: "Beta", score }),
				],
			}),
		});

	it.each([
		["Accept", { value: 4, by: "ai" }, "4"],
		["Dismiss", byHand(2, 4), "2"],
	] as const)("%s: on the score it decided", async (press, after, checked) => {
		let view = suggested();
		withAgent({
			answers: {
				"/api/triage": () => Response.json(view),
				"/api/triage/suggestion": () => {
					view = suggested(after as Shown<Score>);
					return Response.json(view);
				},
			},
		});
		await userEvent.click(await tileOf("Beta"));
		const button = screen.getByRole("button", {
			name: new RegExp(`^${press}`),
		});
		button.focus();
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(button).not.toBeInTheDocument());
		await waitFor(() =>
			expect(screen.getByRole("radio", { name: checked })).toHaveFocus(),
		);
	});

	it("Undo: on the field it changed, or its tile once that is closed", async () => {
		let view = two();
		withAgent({
			answers: {
				"/api/triage": () => Response.json(view),
				"/api/triage/edit": () => {
					const { value } = view.analysis?.dimensions[0]?.score ?? {};
					view = analyzed({
						analysis: shownAnalysis(HEAD, {
							dimensions: [
								shownDimension("a", 1, {
									name: "Alpha",
									...(value === 1 ? { score: byHand(3, 1) } : {}),
								}),
								TWO[1] as ShownDimension,
							],
						}),
					});
					return Response.json(view);
				},
			},
		});
		const set3 = async () =>
			userEvent.click(screen.getByRole("radio", { name: "3" }));
		await userEvent.click(await tileOf("Alpha"));
		await set3();
		(await screen.findByRole("button", { name: /^Undo/ })).focus();
		await userEvent.keyboard("{Enter}");
		await waitFor(() =>
			expect(screen.getByRole("radio", { name: "1" })).toHaveFocus(),
		);
		await set3();
		const undo = await screen.findByRole("button", { name: /^Undo/ });
		await userEvent.click(await tileOf("Alpha"));
		undo.focus();
		await userEvent.keyboard("{Enter}");
		await waitFor(async () => expect(await tileOf("Alpha")).toHaveFocus());
	});
});

describe("the run and the commits it goes by", () => {
	it("one asked for in the reviewer's own words, just over: analyzing until the read after it answers, never not yet triaged", async () => {
		const read = heldJson();
		let held = false;
		let view: TriageView = NEW;
		const { now, poll } = withAgent({
			says: agent({ state: "busy", triaging: true }),
			answers: {
				"/api/triage": () =>
					held ? read.response.then((r) => r.clone()) : Response.json(view),
			},
		});
		await waitFor(() => expect(analyzing()).toBeInTheDocument());
		held = true;
		view = analyzed({ rev: "2".repeat(40) });
		now.says = agent({ triageRev: "2".repeat(40) });
		await poll();
		await waitFor(() =>
			expect(screen.getByTestId("agent-chip").getAttribute("data-state")).toBe(
				"ready",
			),
		);
		expect(analyzing()).toBeInTheDocument();
		expect(NOT_YET()).toBeNull();
		read.release(view);
		await waitFor(() => expect(summary()).toBeInTheDocument());
	});

	it("over with nothing stored, or its read failed: no longer analyzing", async () => {
		let later: () => Answer = () => Response.json(NEW);
		const { client, now, poll } = withAgent({
			says: agent({ state: "busy", triaging: true }),
			answers: { "/api/triage": () => later() },
		});
		await waitFor(() => expect(analyzing()).toBeInTheDocument());
		// The two revisions never become equal.
		now.says = agent({ triageRev: "9".repeat(40) });
		await poll();
		await waitFor(() => expect(NOT_YET()).toBeInTheDocument());
		// Nor again while a later read is out, which is about something else.
		const again = heldJson();
		later = () => again.response.then((r) => r.clone());
		now.says = agent({ triageRev: "8".repeat(40) });
		await poll();
		await waitFor(() =>
			expect(client.isFetching({ queryKey: triageQuery.queryKey })).toBe(1),
		);
		expect(NOT_YET()).toBeInTheDocument();
		expect(analyzing()).toBeNull();
		again.release(NEW);
		cleanup();

		let fail = false;
		const failing = withAgent({
			says: agent({ state: "busy", triaging: true }),
			answers: {
				"/api/triage": () =>
					fail
						? Response.json({ error: "git failed" }, { status: 500 })
						: Response.json(NEW),
			},
		});
		await waitFor(() => expect(analyzing()).toBeInTheDocument());
		fail = true;
		failing.now.says = agent({ triageRev: "2".repeat(40) });
		await failing.poll();
		expect(await screen.findByText("git failed")).toBeInTheDocument();
		await waitFor(() => expect(analyzing()).toBeNull());
	});

	it("a push seen on another tab of the review: the Overview opened again says older push", async () => {
		const { router, client, now } = withAgent({ view: analyzed() });
		await waitFor(() => expect(line()).toBeInTheDocument());
		await goHome(router);
		await goTo(router, "files");
		expect(await screen.findByText("The files")).toBeInTheDocument();
		now.view = analyzed({ analysis: shownAnalysis(HEAD, { older: true }) });
		act(() => {
			client.setQueryData(sessionQuery.queryKey, {
				...info,
				snapshotHead: "d".repeat(40),
			});
		});
		await goTo(router, "overview");
		expect(await screen.findByText("Older push")).toBeInTheDocument();
	});

	it("Stop only while the turn answers the triage's question, not one asked before it in the same conversation", async () => {
		const conversation = {
			id: itemId(50),
			anchor: { subject: "review" },
			openedBy: "human",
			at: "2026-01-05T10:00:00Z",
			messages: [],
			resolved: false,
			waiting: true,
			unread: false,
		};
		const answering = (asked: string) =>
			agent({
				state: "busy",
				answering: { thread: itemId(50), text: "", activity: [], asked },
			});
		const { now, poll } = withAgent({
			view: triageView(run({ state: "running", message: itemId(7) })),
			says: answering(itemId(6)),
			answers: {
				"/api/agent/threads": () =>
					Response.json({ threads: [conversation], revision: "t1" }),
			},
		});
		await waitFor(() => expect(analyzing()).toBeInTheDocument());
		const stop = () => screen.queryByRole("button", { name: "Stop" });
		expect(stop()).toBeNull();
		now.says = answering(itemId(8));
		await poll();
		await waitFor(() => expect(stop()).toBeInTheDocument());
		now.says = answering(itemId(7));
		await poll();
		await waitFor(() => expect(stop()).toBeInTheDocument());
	});
});

describe("a review with no triage", () => {
	const none = { landing: "details", path: null };
	it.each([
		["as of a cutoff", "as-of", "No analysis for an earlier moment"],
		["an earlier review", "old-review", "No analysis for an earlier moment"],
		[
			"another reviewer's view",
			"viewer",
			"No analysis for another reviewer's view",
		],
	] as const)("%s says why, in the panel's place", async (_, writes, says) => {
		const pr = heldJson();
		open({
			"/api/overview": () => pr.response,
			"/api/triage": () => Response.json(none),
		});
		await expectLoadingThen({
			loading: () => screen.queryByText("Loading the triage"),
			empty: [() => screen.queryByText(/^No analysis/), NOT_YET],
			release: () => pr.release({ ...overview, writes }),
			result: () => screen.queryByText(says),
		});
		expect(NOT_YET()).toBeNull();
		expect(screen.queryByRole("button", { name: "Triage" })).toBeNull();
	});
});

describe("Quick Review", () => {
	it("Quick Review records quick at the review's head, then opens Files changed", async () => {
		const { router, client, posts } = open();
		await userEvent.click(await quick());
		expect(await screen.findByText("The files")).toBeInTheDocument();
		expect(router.state.location.pathname).toBe(`/r/${REVIEW}/files`);
		await waitFor(() =>
			expect(posts).toEqual([
				{ path: "/api/triage/path", body: { head: HEAD, path: "quick" } },
			]),
		);
		await waitFor(() => expect(landing(client)).toBe("files"));
	});

	it("Files changed doesn't wait on the record, and meanwhile the review lands there", async () => {
		const record = heldJson();
		const { client, posts } = open({
			"/api/triage/path": () => record.response,
		});
		await userEvent.click(await quick());
		expect(await screen.findByText("The files")).toBeInTheDocument();
		await waitFor(() => expect(posts).toHaveLength(1));
		expect(landing(client)).toBe("files");
		record.release({ error: "That is not the review's head" }, 409);
		// Refused: said on Files changed, and the landing is the server's again.
		const toast = await screen.findByRole("alert");
		expect(toast).toHaveTextContent("That is not the review's head");
		await waitFor(() => expect(landing(client)).toBe("overview"));
		await userEvent.click(
			within(toast).getByRole("button", { name: "Dismiss" }),
		);
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("before the landing is read: it opens Files changed, and records once the read says it may", async () => {
		const triage = heldJson();
		const { client, posts } = open({ "/api/triage": () => triage.response });
		await userEvent.click(await quick());
		expect(await screen.findByText("The files")).toBeInTheDocument();
		expect(posts).toEqual([]);
		triage.release(NEW);
		await waitFor(() => expect(posts).toHaveLength(1));
		await waitFor(() => expect(landing(client)).toBe("files"));
	});

	it("a middle click records as a click does; a right click doesn't", async () => {
		const { posts } = open();
		const link = await quick();
		await userEvent.pointer({ keys: "[MouseRight]", target: link });
		fireEvent(link, new MouseEvent("auxclick", { bubbles: true, button: 2 }));
		expect(posts).toEqual([]);
		fireEvent(link, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
		await waitFor(() => expect(posts).toHaveLength(1));
	});

	it("as of a cutoff, its landing unread: records nothing, says nothing", async () => {
		const { client, posts } = open({
			"/api/session": () =>
				Response.json({ ...info, asOf: "2026-01-03T00:00:00Z" }),
			"/api/triage": () =>
				Response.json({ error: "git failed" }, { status: 500 }),
		});
		await userEvent.click(await quick());
		expect(await screen.findByText("The files")).toBeInTheDocument();
		await waitFor(() => expect(client.isMutating()).toBe(0));
		expect(posts).toEqual([]);
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("as another viewer, its landing unread: the server's refusal is silent, and the landing is read again", async () => {
		let reads = 0;
		const { client, posts } = open({
			"/api/triage": () =>
				++reads < 3
					? Response.json({ error: "git failed" }, { status: 500 })
					: Response.json({ landing: "details", path: null }),
			"/api/triage/path": () =>
				Response.json(
					{ error: "This review has no triage", code: "no-triage" },
					{ status: 409 },
				),
		});
		await waitFor(() => expect(reads).toBe(1));
		await userEvent.click(await quick());
		expect(await screen.findByText("The files")).toBeInTheDocument();
		await waitFor(() => expect(posts).toHaveLength(1));
		await waitFor(() => expect(client.isMutating()).toBe(0));
		expect(screen.queryByRole("alert")).toBeNull();
		await waitFor(() => expect(landing(client)).toBe("details"));
	});

	it.each([
		["as of a cutoff", info, { landing: "details", path: null }],
		["a pinned head", { ...info, pinnedHead: HEAD }, NEW],
	] as const)(
		"%s: Quick Review opens Files changed and records nothing",
		async (_, session, view) => {
			const { client, posts } = open({
				"/api/session": () => Response.json(session),
				"/api/triage": () => Response.json(view),
			});
			await waitFor(() => expect(landing(client)).toBe(view.landing));
			await userEvent.click(await quick());
			expect(await screen.findByText("The files")).toBeInTheDocument();
			// The record settles on answers already in: nothing is on its way.
			await waitFor(() => expect(client.isMutating()).toBe(0));
			expect(posts).toEqual([]);
			expect(landing(client)).toBe(view.landing);
			expect(screen.queryByRole("alert")).toBeNull();
		},
	);
});
