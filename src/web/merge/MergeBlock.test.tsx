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
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MergeFacts, MergePage } from "../../shared/merge";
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
	merged: false,
	yours: true,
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
	/** The viewer isn't the PR's author. */
	notYours?: boolean;
	/** The Files page's read of GitHub's head is in (its diff loaded). */
	seedHeadReview?: boolean;
	/** crb's answer to the merge read (not the first click's). */
	merge?: () => Promise<Response>;
	/** The overview's guess at the block (PrOverview.mergeHint), seeded. */
	hint?: { offer: MergeFacts["offer"]; yours: boolean };
}) {
	const calls: string[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string) => {
			calls.push(url);
			if (url.startsWith("/api/session"))
				return json(session(opts.snapshotHead));
			if (url === "/api/merge?fresh=1") {
				return json(opts.fresh?.() ?? facts({ yours: !opts.notYours }));
			}
			if (url.startsWith("/api/merge")) {
				if (opts.merge) return opts.merge();
				return json(facts({ yours: !opts.notYours }));
			}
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
	if (opts.hint) {
		client.setQueryData(["overview"], {
			writes: "on",
			mergeHint: opts.hint,
		} as never);
	}
	if (opts.seedHeadReview) {
		client.setQueryData(reviewQuery({ kind: "head", oid: B }).queryKey, {
			revision: "r",
			files: [],
		} as never);
	}
	const root = createRootRoute({ component: Outlet });
	const page = (path: string, on: MergePage) =>
		createRoute({
			getParentRoute: () => root,
			path,
			component: () => (
				<MergeBlock
					page={on}
					replaces={<p data-testid="github-status">GitHub line</p>}
				/>
			),
		});
	const router = createRouter({
		routeTree: root.addChildren([
			page("/r/$id", "overview"),
			page("/r/$id/files", "files"),
			page("/r/$id/verdict", "verdict"),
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
	return { calls, client, router };
}

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const R = "/r/01testreview0000000000000a";

describe("MergeBlock", () => {
	it.each([
		["the Overview", R, false],
		["Files changed", `${R}/files`, false],
		["the Final Verdict", `${R}/verdict`, true],
	])("for someone else's PR, on %s: shown %s", async (_, path, shown) => {
		const { client } = setup({ path, snapshotHead: B, notYours: true });
		// The facts are in: what shows now is the answer.
		await waitFor(() =>
			expect(client.getQueryState(["merge"])?.status).toBe("success"),
		);
		await waitFor(() =>
			expect(client.getQueryState(["session"])?.status).toBe("success"),
		);
		if (shown) {
			expect(await screen.findByTestId("merge-button")).toBeVisible();
			expect(screen.queryByTestId("github-status")).toBeNull();
		} else {
			expect(await screen.findByTestId("github-status")).toBeVisible();
			expect(screen.queryByTestId("merge-button")).toBeNull();
		}
	});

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

/** A response the test sends when it chooses. */
function held() {
	let send: (r: Response) => void = () => {};
	const response = new Promise<Response>((r) => {
		send = r;
	});
	return { response, send };
}

const frame = () => screen.queryByTestId("merge-block-loading");

describe("MergeBlock's frame while the merge read is out (CAR-594)", () => {
	it("keeps the place the overview's guess says, until the answer", async () => {
		const answer = held();
		setup({
			path: R,
			snapshotHead: B,
			merge: () => answer.response,
			hint: { offer: "merge", yours: true },
		});
		expect(await screen.findByTestId("merge-block-loading")).toHaveAttribute(
			"aria-busy",
			"true",
		);
		answer.send(json(facts()));
		expect(await screen.findByTestId("merge-button")).toBeVisible();
		expect(frame()).toBeNull();
	});

	it("keeps no place when the guess is no block, or someone else's on the Overview", async () => {
		const answer = held();
		setup({
			path: R,
			snapshotHead: B,
			merge: () => answer.response,
			hint: { offer: "merge", yours: false },
		});
		await waitFor(() =>
			expect(screen.queryByTestId("github-status")).toBeVisible(),
		);
		expect(frame()).toBeNull();
	});

	it("keeps the place while GitHub still computes and the page asks again; not past its tries", async () => {
		const { client } = setup({
			path: R,
			snapshotHead: B,
			merge: async () => json(facts({ offer: null, computing: true })),
			hint: { offer: "merge", yours: true },
		});
		await waitFor(() =>
			expect(client.getQueryState(["merge"])?.status).toBe("success"),
		);
		expect(await screen.findByTestId("merge-block-loading")).toBeVisible();
		// Past the tries the page asks only at its slow pace: no frame.
		act(() => {
			client.setQueryData(["merge"], {
				...facts({ offer: null, computing: true }),
				computingTries: 7,
			});
		});
		await waitFor(() => expect(frame()).toBeNull());
	});

	it("a computing answer, then asks that fail over HTTP: the frame goes, never spinning for good", async () => {
		let fail = false;
		const { client } = setup({
			path: R,
			snapshotHead: B,
			merge: async () =>
				fail
					? new Response("{}", { status: 502 })
					: json(facts({ offer: null, computing: true })),
			hint: { offer: "merge", yours: true },
		});
		expect(await screen.findByTestId("merge-block-loading")).toBeVisible();
		fail = true;
		act(() => {
			void client.refetchQueries({ queryKey: ["merge"] });
		});
		await waitFor(() =>
			expect(client.getQueryState(["merge"])?.status).toBe("error"),
		);
		await waitFor(() => expect(frame()).toBeNull());
	});

	it("a page opened after a failed read asks it again, once; the failure's own page doesn't keep asking", async () => {
		let fail = true;
		const { calls, client, router } = setup({
			path: R,
			snapshotHead: B,
			merge: async () =>
				fail ? new Response("{}", { status: 502 }) : json(facts()),
		});
		await waitFor(() =>
			expect(client.getQueryState(["session"])?.status).toBe("success"),
		);
		await waitFor(() =>
			expect(client.getQueryState(["merge"])?.status).toBe("error"),
		);
		const asks = () => calls.filter((u) => u === "/api/merge").length;
		const before = asks();
		fail = false;
		await act(() =>
			router.navigate({
				to: "/r/$id/files",
				params: { id: "01testreview0000000000000a" },
			}),
		);
		expect(await screen.findByTestId("merge-button")).toBeVisible();
		expect(asks()).toBe(before + 1);
	});

	it("an answer of no block drops the place", async () => {
		setup({
			path: R,
			snapshotHead: B,
			merge: async () => json(facts({ offer: null })),
			hint: { offer: "merge", yours: true },
		});
		expect(await screen.findByTestId("github-status")).toBeVisible();
		expect(frame()).toBeNull();
	});

	it("after a failed read, no frame: not for good, nor while it is asked again", async () => {
		let answer = held();
		const { client } = setup({
			path: R,
			snapshotHead: B,
			merge: () => answer.response,
			hint: { offer: "merge", yours: true },
		});
		expect(await screen.findByTestId("merge-block-loading")).toBeVisible();
		answer.send(new Response("{}", { status: 502 }));
		await waitFor(() => expect(frame()).toBeNull());
		// Asked again (a focus, its slow pace): pending again, no data.
		answer = held();
		act(() => {
			void client.refetchQueries({ queryKey: ["merge"] });
		});
		await waitFor(() =>
			expect(client.getQueryState(["merge"])?.fetchStatus).toBe("fetching"),
		);
		expect(frame()).toBeNull();
		answer.send(json(facts()));
		expect(await screen.findByTestId("merge-button")).toBeVisible();
	});
});
