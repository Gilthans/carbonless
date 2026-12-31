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
import {
	act,
	cleanup,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	MERGE_CONFIRM_MIN_MS,
	type MergeFacts,
	type MergePage,
} from "../../shared/merge";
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
	fresh?: () => MergeFacts | Promise<MergeFacts>;
	/** The page's own read of the facts. */
	first?: MergeFacts;
	holdReview?: boolean;
	/** The viewer isn't the PR's author. */
	notYours?: boolean;
	/** The Files page's read of GitHub's head is in (its diff loaded). */
	seedHeadReview?: boolean;
}) {
	const calls: string[] = [];
	/** The merge writes sent. */
	const posts: unknown[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: RequestInit) => {
			calls.push(url);
			if (url === "/api/merge" && init?.method === "POST") {
				posts.push(JSON.parse(String(init.body)));
				return json(facts({ offer: null, merged: true, final: true }));
			}
			if (url.startsWith("/api/session"))
				return json(session(opts.snapshotHead));
			if (url === "/api/merge?fresh=1") {
				return json((await opts.fresh?.()) ?? facts({ yours: !opts.notYours }));
			}
			if (url.startsWith("/api/merge")) {
				return json(opts.first ?? facts({ yours: !opts.notYours }));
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
	return { calls, posts, client };
}

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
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

	/** The first click's read of GitHub, held until `answer`. */
	function heldCheck() {
		let answer = (_: MergeFacts) => {};
		const fresh = () =>
			new Promise<MergeFacts>((resolve) => {
				answer = resolve;
			});
		return { fresh, answer: (f: MergeFacts) => answer(f) };
	}

	it("asks to confirm at once, but takes no confirm until its check of GitHub is in (CAR-571)", async () => {
		const check = heldCheck();
		const { posts } = setup({ path: R, snapshotHead: B, fresh: check.fresh });
		const button = await screen.findByTestId("merge-button");
		await userEvent.click(button);
		expect(button).toHaveAccessibleName("Confirm merge");
		expect(screen.getByRole("status", { name: "Checking" })).toBeVisible();
		expect(button).toHaveAttribute("aria-disabled", "true");
		expect(button).not.toHaveAttribute("data-armed");
		expect(button).toHaveFocus();
		// Past the double-click guard: only the held check stops this one.
		const now = Date.now();
		vi.spyOn(Date, "now").mockReturnValue(now + MERGE_CONFIRM_MIN_MS);
		await userEvent.click(button);
		expect(posts).toEqual([]);
		check.answer(facts());
		await waitFor(() => expect(button).toHaveAttribute("data-armed", "true"));
		expect(screen.queryByRole("status", { name: "Checking" })).toBeNull();
		expect(button).not.toHaveAttribute("aria-disabled");
		expect(button).toHaveFocus();
		// The click made while it checked isn't kept for later.
		expect(posts).toEqual([]);
		vi.mocked(Date.now).mockReturnValue(now + 2 * MERGE_CONFIRM_MIN_MS);
		await userEvent.click(button);
		await waitFor(() =>
			expect(posts).toEqual([{ action: "merge", headOid: B, method: "MERGE" }]),
		);
	});

	/** The page's clock, still until moved. */
	function stillClock() {
		const start = Date.now();
		const now = vi.spyOn(Date, "now").mockReturnValue(start);
		return (ms: number) => now.mockReturnValue(start + ms);
	}
	const armed = (button: HTMLElement) =>
		waitFor(() => expect(button).toHaveAttribute("data-armed", "true"));

	it("a burst of clicks never merges, however long: each restarts the guard, ignored while it checks or as too soon", async () => {
		const check = heldCheck();
		const { posts } = setup({ path: R, snapshotHead: B, fresh: check.fresh });
		const button = await screen.findByTestId("merge-button");
		const at = stillClock();
		for (const ms of [0, 250]) {
			at(ms);
			await userEvent.click(button);
		}
		at(480);
		check.answer(facts());
		await armed(button);
		// 500: past the first click's 500 ms; 750 and 1000: past the last
		// one's while it checked, so only the ignored clicks hold these.
		for (const ms of [500, 750, 1000, 1250]) {
			at(ms);
			await userEvent.click(button);
			await act(async () => {});
			expect(posts).toEqual([]);
		}
		at(1250 + MERGE_CONFIRM_MIN_MS);
		await userEvent.click(button);
		await waitFor(() => expect(posts).toHaveLength(1));
	});

	it("one click, then a wait: confirms as soon as a slow answer is in", async () => {
		const check = heldCheck();
		const { posts } = setup({ path: R, snapshotHead: B, fresh: check.fresh });
		const button = await screen.findByTestId("merge-button");
		const at = stillClock();
		await userEvent.click(button);
		at(MERGE_CONFIRM_MIN_MS);
		check.answer(facts());
		await armed(button);
		await userEvent.click(button);
		await waitFor(() => expect(posts).toHaveLength(1));
	});

	it.each([
		["the mouse", "[MouseLeft>]", "[/MouseLeft]"],
		["a touch", "[TouchA>]", "[/TouchA]"],
	])(
		"a press of %s begun while it checks doesn't merge when released after the answer",
		async (_, down, up) => {
			const check = heldCheck();
			const { posts } = setup({ path: R, snapshotHead: B, fresh: check.fresh });
			const button = await screen.findByTestId("merge-button");
			const at = stillClock();
			const user = userEvent.setup();
			await user.click(button);
			at(600);
			await user.pointer({ keys: down, target: button });
			at(1200);
			check.answer(facts());
			await armed(button);
			await user.pointer({ keys: up, target: button });
			await act(async () => {});
			expect(posts).toEqual([]);
			// The release restarts the guard.
			at(1200 + MERGE_CONFIRM_MIN_MS - 1);
			await user.click(button);
			await act(async () => {});
			expect(posts).toEqual([]);
		},
	);

	const MESSAGE = { title: "Cache widgets", body: "" };
	it.each([
		[
			"the method",
			facts(),
			facts({ methods: ["REBASE"], method: "REBASE" }),
			"Rebase",
		],
		[
			"the message in the open box",
			facts({ edit: true, messages: { MERGE: MESSAGE } }),
			facts({
				edit: true,
				messages: { MERGE: { ...MESSAGE, title: "Renamed" } },
			}),
			"Renamed",
		],
	])(
		"an answer that changes %s takes the confirmation away: Merge asks anew",
		async (_, before, after, shows) => {
			const check = heldCheck();
			const { posts } = setup({
				path: R,
				snapshotHead: B,
				first: before,
				fresh: check.fresh,
			});
			const button = await screen.findByTestId("merge-button");
			const at = stillClock();
			await userEvent.click(button);
			at(2000);
			check.answer(after);
			const block = screen.getByTestId("merge-block");
			await waitFor(() =>
				expect(
					within(block).queryByText(shows) ??
						within(block).queryByDisplayValue(shows),
				).toBeVisible(),
			);
			expect(button).toHaveAccessibleName("Merge");
			expect(button).not.toHaveAttribute("data-armed");
			// A click already on its way only asks about the new one.
			await userEvent.click(button);
			expect(button).toHaveAccessibleName("Confirm merge");
			expect(posts).toEqual([]);
		},
	);

	it("a later read that changes the method while armed takes the confirmation away too", async () => {
		const { posts, client } = setup({ path: R, snapshotHead: B });
		const button = await screen.findByTestId("merge-button");
		await userEvent.click(button);
		await armed(button);
		act(() =>
			client.setQueryData(
				["merge"],
				facts({ methods: ["REBASE"], method: "REBASE" }),
			),
		);
		await waitFor(() => expect(button).toHaveAccessibleName("Merge"));
		expect(button).not.toHaveAttribute("data-armed");
		expect(posts).toEqual([]);
	});

	it("a message GitHub changed under a closed box isn't sent: it arms", async () => {
		const check = heldCheck();
		setup({ path: R, snapshotHead: B, fresh: check.fresh });
		const button = await screen.findByTestId("merge-button");
		await userEvent.click(button);
		check.answer(facts({ messages: { MERGE: MESSAGE } }));
		await armed(button);
	});

	it.each([
		["Escape", () => userEvent.keyboard("{Escape}")],
		["a click elsewhere", () => userEvent.click(document.body)],
	])(
		"%s while it checks takes the confirmation back; the late answer doesn't arm it",
		async (_, dismiss) => {
			const check = heldCheck();
			const { calls } = setup({ path: R, snapshotHead: B, fresh: check.fresh });
			const button = await screen.findByTestId("merge-button");
			await userEvent.click(button);
			expect(button).toHaveAccessibleName("Confirm merge");
			const reads = () => calls.filter((c) => c === "/api/merge").length;
			const before = reads();
			await dismiss();
			expect(button).toHaveAccessibleName("Merge");
			expect(screen.queryByRole("status", { name: "Checking" })).toBeNull();
			// The page's own read, which the check cancelled, is asked again.
			await waitFor(() => expect(reads()).toBe(before + 1));
			await act(async () => check.answer(facts()));
			expect(button).toHaveAccessibleName("Merge");
			expect(button).not.toHaveAttribute("data-armed");
		},
	);

	it.each([
		["no longer ready", facts({ offer: null }), "github-status"],
		["on another head", facts({ headOid: A }), "merge-view-head"],
	])(
		"a check that finds the PR %s takes the confirmation away",
		async (_, answer, shows) => {
			const check = heldCheck();
			const { posts } = setup({ path: R, snapshotHead: B, fresh: check.fresh });
			const button = await screen.findByTestId("merge-button");
			await userEvent.click(button);
			expect(button).toHaveAccessibleName("Confirm merge");
			check.answer(answer);
			expect(await screen.findByTestId(shows)).toBeVisible();
			expect(screen.queryByTestId("merge-button")).toBeNull();
			expect(posts).toEqual([]);
		},
	);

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
		expect(screen.getByTestId("merge-button")).toHaveAccessibleName("Merge");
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
