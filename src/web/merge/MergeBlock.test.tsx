// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	Outlet,
	RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MergeFacts } from "../../shared/merge";
import type { SessionInfo } from "../../shared/types";
import { reviewQuery } from "../api";
import { parseSearch, stringifySearch } from "../search";
import { MergeBlock } from "./MergeBlock";

const A = "a".repeat(40);
const B = "b".repeat(40);

const session = (snapshotHead: string): SessionInfo => ({
	pr: { owner: "acme", repo: "widget", number: 7, title: "T", url: "" },
	viewer: "octo",
	snapshotHead,
	currentHead: B,
	headMoved: snapshotHead !== B,
	patchset: null,
	asOf: null,
	pinnedHead: null,
	patchsets: [],
	lastSeen: null,
	head: null,
});

const facts = (over: Partial<MergeFacts> = {}): MergeFacts => ({
	offer: "merge",
	computing: false,
	headOid: B,
	methods: ["MERGE"],
	method: "MERGE",
	edit: false,
	messages: {},
	queue: null,
	branch: null,
	final: false,
	...over,
});

const json = (body: unknown) =>
	new Response(JSON.stringify(body), {
		status: 200,
		headers: { "content-type": "application/json" },
	});

/**
 * MergeBlock under a router at `path` (an Overview, Files or Verdict
 * address), crb answering the session, the merge facts (`fresh`: the
 * first click's read) and, unless `holdReview`, the review reads.
 */
function setup(opts: {
	path: string;
	snapshotHead: string;
	fresh?: () => MergeFacts | { error: string };
	holdReview?: boolean;
	/** The Files page's read of GitHub's head is in (its diff loaded). */
	seedHeadReview?: boolean;
}) {
	const calls: string[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string) => {
			calls.push(url);
			if (url.startsWith("/api/session"))
				return json(session(opts.snapshotHead));
			if (url === "/api/merge?fresh=1") return json(opts.fresh?.() ?? facts());
			if (url.startsWith("/api/merge")) return json(facts());
			if (url.startsWith("/api/review")) {
				if (opts.holdReview) return new Promise<Response>(() => {});
				return json({ revision: "r", files: [] });
			}
			throw new Error(`unexpected ${url}`);
		}),
	);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	if (opts.seedHeadReview) {
		client.setQueryData(reviewQuery({ kind: "head", oid: B }).queryKey, {
			revision: "r",
			files: [],
		} as never);
	}
	const root = createRootRoute({ component: Outlet });
	const page = (path: string) =>
		createRoute({ getParentRoute: () => root, path, component: Probe });
	function Probe() {
		return <MergeBlock />;
	}
	const router = createRouter({
		routeTree: root.addChildren([
			page("/r/$id"),
			page("/r/$id/files"),
			page("/r/$id/verdict"),
		]),
		history: createMemoryHistory({ initialEntries: [opts.path] }),
		parseSearch,
		stringifySearch,
	});
	render(
		<StrictMode>
			<QueryClientProvider client={client}>
				<RouterProvider router={router} />
			</QueryClientProvider>
		</StrictMode>,
	);
	return { calls };
}

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const R = "/r/01testreview0000000000000a";

describe("MergeBlock", () => {
	it("arms on the first click under StrictMode (its check's answer isn't dropped)", async () => {
		setup({ path: R, snapshotHead: B });
		const button = await screen.findByTestId("merge-button");
		await userEvent.click(button);
		await waitFor(() => expect(button).toHaveAttribute("data-armed", "true"));
	});

	it("a failed check says so in place, keeps the bar and doesn't arm", async () => {
		setup({
			path: R,
			snapshotHead: B,
			fresh: () => ({ ...facts({ offer: null }), error: "GitHub is down" }),
		});
		const button = await screen.findByTestId("merge-button");
		await userEvent.click(button);
		expect(await screen.findByTestId("merge-error")).toHaveTextContent(
			"Couldn't check GitHub",
		);
		expect(screen.getByTestId("merge-button")).not.toHaveAttribute(
			"data-armed",
		);
	});

	it.each([
		["the Overview", `${R}?head=${B}`],
		["the Final Verdict", `${R}/verdict?head=${B}`],
		["Files changed, a prefix", `${R}/files?head=${B.slice(0, 7)}`],
		["Files changed, in capitals", `${R}/files?head=${B.toUpperCase()}`],
	])(
		"a ?head= on %s counts for nothing: the head moved, no Merge",
		async (_, path) => {
			setup({ path, snapshotHead: A });
			expect(await screen.findByTestId("merge-view-head")).toBeVisible();
			expect(screen.queryByTestId("merge-button")).toBeNull();
		},
	);

	it("Files changed showing GitHub's head offers Merge only once its diff has loaded", async () => {
		setup({ path: `${R}/files?head=${B}`, snapshotHead: A, holdReview: true });
		expect(await screen.findByTestId("merge-view-head")).toBeVisible();
		expect(screen.queryByTestId("merge-button")).toBeNull();
		cleanup();
		setup({
			path: `${R}/files?head=${B}`,
			snapshotHead: A,
			seedHeadReview: true,
		});
		expect(await screen.findByTestId("merge-button")).toBeVisible();
	});
});
