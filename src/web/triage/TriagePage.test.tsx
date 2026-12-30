// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import {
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
import { DEFAULT_ANALYSIS_PROMPT, emptyTriage } from "../../shared/triage";
import type {
	FileSummary,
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
import { agentDraftText, resetAgentDrafts } from "../agent/threadAgent";
import { takeTriageAsk } from "../agent/triageAsk";
import { triageQuery } from "../api";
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

const NEW = emptyTriage("overview");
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
		...answers,
	};
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const path = new URL(String(input), "http://test").pathname.replace(
				`/api/r/${REVIEW}/`,
				"/api/",
			);
			if (path === "/api/triage/path") {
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
	resetAgentDrafts();
	closeReviewDrawer();
	takeComposerCaret();
	vi.unstubAllGlobals();
});

describe("TriagePage", () => {
	it("shows the header, the status row and Quick Review with the size", async () => {
		open();
		expect(
			await screen.findByRole("heading", { level: 2, name: overview.title }),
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
		expect(isReviewDrawerOpen()).toBe(true);
		expect(agentDraftText(DRAFT_KEY)).toBe(DEFAULT_ANALYSIS_PROMPT);
		// Its send says which head it is about: the one the review shows.
		expect(takeTriageAsk(agentDraftText(DRAFT_KEY))).toEqual({ head: HEAD });
		expect(posts).toEqual([]);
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
		expect(await quick()).toBeInTheDocument();
		expect(heading()).toBeNull();
		expect(button()).toBeNull();
		expect(screen.queryByText("Loading the triage")).toBeNull();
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
