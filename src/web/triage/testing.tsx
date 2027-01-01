/**
 * The review's Overview in jsdom, for its tests (CAR-604): the app at
 * `/r/<id>/overview` over a fake server. Every name is invented here. The
 * other pages are mocked by each test file (vi.mock can't be shared).
 */
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { act, render } from "@testing-library/react";
import { vi } from "vitest";
import { shownAnalysis, triageView } from "../../../test/triage";
import type { AgentStatus } from "../../shared/agent";
import {
	DEFAULT_ANALYSIS_PROMPT,
	DEFAULT_PREP_PROMPT,
	type OverviewSettings,
	type TriageView,
} from "../../shared/triage";
import type {
	FileSummary,
	PrOverview,
	ReviewThread,
	ReviewView,
	SessionInfo,
	ThreadsView,
} from "../../shared/types";
import { newQueryClient } from "../queryClient";
import { createAppRouter } from "../router";

export const REVIEW = "01testreview0000000000000a";
export const HEAD = "b".repeat(40);

export const info: SessionInfo = {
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

export const overview: PrOverview = {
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

export const threads = (...resolved: boolean[]): ThreadsView => ({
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

export const review: ReviewView = {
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

export const NEW = triageView();
export const settings: OverviewSettings = {
	auto: false,
	agent: true,
	analysisPrompt: DEFAULT_ANALYSIS_PROMPT,
	prepPrompt: DEFAULT_PREP_PROMPT,
	own: { analysisPrompt: false, prepPrompt: false },
};
export const SIZE = "2 files +612 \u221295";

export type Answer = Response | Promise<Response>;
/** The app at the review's Overview; `answers` replace the usual ones. */
export function open(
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

/** An agent's status, as the page polls it. */
export const agent = (more: Partial<AgentStatus> = {}): AgentStatus => ({
	state: "ready",
	configured: true,
	since: "2026-01-05T10:00:00Z",
	waiting: 0,
	connected: true,
	agent: { name: "claude-agent-acp", version: "1.0.0" },
	triageRev: NEW.rev,
	...more,
});
export const analyzed = (more: Partial<TriageView> = {}) =>
	triageView({ analysis: shownAnalysis(HEAD), ...more });
/** The page with an agent; `view` and `says` are what the server says from now on. */
export function withAgent(first: {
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
