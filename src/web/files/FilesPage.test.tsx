// @vitest-environment jsdom
import {
	QueryClient,
	QueryClientProvider,
	QueryObserver,
} from "@tanstack/react-query";
import {
	type AnyRouter,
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectLoadingThen, heldJson } from "../../../test/loading";
import { quietFor } from "../../../test/sleep";
import type { AgentThread } from "../../shared/agent";
import type { FileView, ReviewView } from "../../shared/types";
import { agentThreadsQuery } from "../agent/api";
import { overviewQuery } from "../api";
import { response as artifactsResponse } from "../artifacts/fixture";
import { parseSearch, stringifySearch } from "../search";
import { ShortcutsProvider } from "../shortcuts";
import { AppHeaderHeight } from "../sticky";
import { LANDED_MS } from "./DiffBody";
import { FilesPage, MISSING_HINT_MS } from "./FilesPage";
import { findState } from "./find/findState";
import { parseFilesSearch } from "./landing";
import { setPicks } from "./linePicks";
import { threadFocus } from "./threadFocus";

/** FileDiff's renders: the floating Files button's flips must not add any. */
const fileDiffRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock("./FileDiff", async (importOriginal) => {
	const real = await importOriginal<typeof import("./FileDiff")>();
	const { createElement } = await import("react");
	return {
		...real,
		FileDiff: (props: Parameters<typeof real.FileDiff>[0]) => {
			fileDiffRenders.count++;
			return createElement(real.FileDiff, props);
		},
	};
});

vi.mock("./highlight", () => ({
	languageFor: () => null,
	highlightLine: async () => [],
}));

const counts = { total: 0, reviewed: 0, crossedOff: 0 };
const emptyReview: ReviewView = {
	revision: "r1",
	patchset: null,
	files: [],
	progress: { clusters: counts, lines: counts, files: { ...counts, done: 0 } },
};

const oneFile: FileView = {
	index: 0,
	path: "a.txt",
	status: "modified",
	binary: false,
	submodule: false,
	additions: 1,
	deletions: 1,
	done: false,
	reviewed: false,
	crossedOff: false,
	clusters: [
		{
			key: "k1",
			kind: "lines",
			oldStart: 2,
			oldCount: 1,
			newStart: 2,
			newCount: 1,
			removed: ["a"],
			added: ["b"],
			lines: 2,
			state: "unreviewed",
		},
	],
};

const session = {
	pr: { owner: "acme", repo: "widget", number: 12, title: "T", url: "" },
	viewer: "octo",
	snapshotHead: "b".repeat(40),
	currentHead: "b".repeat(40),
	headMoved: false,
	patchset: null,
	asOf: null,
	pinnedHead: null,
	patchsets: [],
	lastSeen: null,
	head: null,
};

const otherFile: FileView = { ...oneFile, index: 1, path: "b.txt" };
const noHunks = { newLineCount: 0, hunks: [] };

/** The query client of the page last rendered. */
let lastClient: QueryClient;
/** The router of the page last rendered. */
let lastRouter: AnyRouter;

function renderPage(
	responses: Record<
		string,
		(
			init?: RequestInit,
		) => { status: number; body: unknown } | Promise<Response>
	>,
	/** The app header's compact height, as App provides it. */
	appHeader = 0,
	initialPath = "/files",
	/** Under the app's ShortcutsProvider (pages' keys work). */
	shortcuts = false,
) {
	const fetchMock = vi.fn(
		async (input: RequestInfo | URL, init?: RequestInit) => {
			const path = new URL(String(input), "http://test").pathname;
			const respond = responses[path];
			// The review's artifacts (CAR-438): none unless a test says.
			const result = respond
				? respond(init)
				: path === "/api/artifacts"
					? { status: 200, body: artifactsResponse() }
					: { status: 404, body: {} };
			// Held (test/loading.ts): answered when the test lets it go.
			if (result instanceof Promise) return result;
			return new Response(JSON.stringify(result.body), {
				status: result.status,
			});
		},
	);
	vi.stubGlobal("fetch", fetchMock);
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	lastClient = queryClient;
	// FilesPage reads its search params (thread-link landings): a router
	// with just this page, at a review's /files.
	const root = createRootRoute({ component: Outlet });
	const files = createRoute({
		getParentRoute: () => root,
		path: "/r/$id/files",
		validateSearch: parseFilesSearch,
		component: FilesPage,
	});
	const router = createRouter({
		routeTree: root.addChildren([files]),
		history: createMemoryHistory({
			initialEntries: [`/r/01testreview0000000000000a${initialPath}`],
		}),
		// As in the app (router.tsx): the router never scrolls the window,
		// and search values stay strings.
		scrollRestoration: () => false,
		parseSearch,
		stringifySearch,
	});
	lastRouter = router as unknown as AnyRouter;
	const page = (
		<AppHeaderHeight.Provider value={appHeader}>
			<RouterProvider router={router} />
		</AppHeaderHeight.Provider>
	);
	render(
		<QueryClientProvider client={queryClient}>
			{shortcuts ? <ShortcutsProvider>{page}</ShortcutsProvider> : page}
		</QueryClientProvider>,
	);
	return fetchMock;
}

describe("FilesPage", () => {
	beforeEach(() => {
		findState.reset();
		// jsdom has no layout: every element is 40px tall.
		vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(40);
	});
	afterEach(() => {
		cleanup();
		setPicks(null);
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("while the diff loads: its frame and a spinner, never no files or 0%", async () => {
		const review = heldJson();
		renderPage({ "/api/review": () => review.response });
		await expectLoadingThen({
			loading: () => screen.queryByRole("status", { name: "Loading the diff" }),
			empty: [
				() => screen.queryByText("This PR changes no files."),
				() => screen.queryByRole("progressbar", { name: "Review progress" }),
				() => screen.queryByText("Loading the diff…"),
			],
			release: () => review.release({ ...emptyReview, files: [oneFile] }),
			result: () => screen.queryByRole("region", { name: "a.txt" }),
		});
		expect(screen.queryByTestId("files-loading")).toBeNull();
	});

	it("no overview, no threads: says they couldn't be read, no spinner", async () => {
		renderPage({
			"/api/review": () => ({
				status: 200,
				body: { ...emptyReview, files: [oneFile] },
			}),
			"/api/session": () => ({ status: 200, body: session }),
			"/api/overview": () => ({ status: 502, body: { error: "gh is down" } }),
		});
		expect(await screen.findByTestId("threads-failed")).toBeInTheDocument();
		expect(
			screen.queryAllByRole("status", { name: "Loading comments" }),
		).toHaveLength(0);
	});

	it("an overview refetch failing while the threads load keeps them loading", async () => {
		let overviewReads = 0;
		const threads = heldJson();
		renderPage({
			"/api/review": () => ({
				status: 200,
				body: { ...emptyReview, files: [oneFile] },
			}),
			"/api/session": () => ({ status: 200, body: session }),
			"/api/overview": () =>
				overviewReads++ === 0
					? // The verdict card after the files reads its reviews.
						{ status: 200, body: { readId: "read1", reviews: [] } }
					: { status: 502, body: { error: "gh is down" } },
			"/api/threads": () => threads.response,
		});
		const bar = await within(
			await screen
				.findByRole("progressbar", { name: "Review progress" })
				.then((p) => p.closest("[data-page-bar]") as HTMLElement),
		).findByRole("status", { name: "Loading comments" });
		// The query cache notifies its observers on a timeout: one subscribed
		// after the page's hears the failure after them.
		const observer = new QueryObserver(lastClient, {
			queryKey: overviewQuery.queryKey,
			enabled: false,
		});
		const notified = new Promise<void>((done) => {
			const unsubscribe = observer.subscribe((result) => {
				if (result.status !== "error") return;
				unsubscribe();
				done();
			});
		});
		await act(async () => {
			await lastClient
				.refetchQueries({ queryKey: overviewQuery.queryKey })
				.catch(() => {});
			await notified;
		});
		expect(overviewReads).toBe(2);
		expect(lastClient.getQueryState(overviewQuery.queryKey)?.status).toBe(
			"error",
		);
		// The old overview is kept: its threads are still on their way.
		expect(screen.queryByTestId("threads-failed")).toBeNull();
		expect(bar).toBeInTheDocument();
		threads.release({ threads: [], complete: true });
		await waitFor(() =>
			expect(
				screen.queryAllByRole("status", { name: "Loading comments" }),
			).toHaveLength(0),
		);
		expect(screen.queryByTestId("threads-failed")).toBeNull();
	});

	it("never asks /agent/placements about the review conversation (no code to place); a thread on code is asked", async () => {
		const asked: AgentThread = {
			id: "S1",
			anchor: { subject: "file", path: "a.txt", commit: "e".repeat(40) },
			openedBy: "human",
			at: "2026-11-15T10:00:00Z",
			messages: [],
			resolved: false,
			waiting: false,
			unread: false,
		};
		const whole: AgentThread = {
			...asked,
			id: "R1",
			anchor: { subject: "review" },
		};
		const placementReads = async (threads: AgentThread[]) => {
			const fetchMock = renderPage({
				"/api/review": () => ({
					status: 200,
					body: { ...emptyReview, files: [oneFile] },
				}),
				"/api/session": () => ({ status: 200, body: session }),
				"/api/overview": () => ({
					status: 200,
					body: { readId: "read1", reviews: [], writes: "on" },
				}),
				"/api/threads": () => ({
					status: 200,
					body: { threads: [], complete: true },
				}),
				"/api/agent/threads": () => ({ status: 200, body: { threads } }),
				"/api/agent/placements": () => ({
					status: 200,
					body: { revision: "r1", threads: [] },
				}),
			});
			await screen.findByRole("region", { name: "a.txt" });
			await waitFor(() =>
				expect(
					lastClient.getQueryData(agentThreadsQuery.queryKey),
				).toBeDefined(),
			);
			// Let the page render with the threads (placements enable then).
			await act(async () => {
				await quietFor(20, "an unwanted placements read");
			});
			const reads = () =>
				fetchMock.mock.calls.filter(([input]) =>
					String(input).includes("/agent/placements"),
				).length;
			return reads;
		};
		// The control: a thread on code asked on another head is placed.
		const withSpan = await placementReads([asked, whole]);
		await waitFor(() => expect(withSpan()).toBeGreaterThan(0));
		cleanup();
		const onlyReview = await placementReads([whole]);
		expect(onlyReview()).toBe(0);
	});

	it("says when the PR changes no files", async () => {
		renderPage({ "/api/review": () => ({ status: 200, body: emptyReview }) });
		const none = await screen.findByText("This PR changes no files.");
		expect(none.textContent).toBe("This PR changes no files.");
		expect(within(none).getByTestId("skull-glyph")).toHaveAttribute(
			"aria-hidden",
			"true",
		);
		expect(
			screen.getByRole("progressbar", { name: "Review progress" }),
		).toHaveAttribute("aria-valuenow", "100");
	});

	it("reloads and says so when the snapshot moved, until a write is stored", async () => {
		let reads = 0;
		let writes = 0;
		const fetchMock = renderPage({
			"/api/review": () => {
				reads++;
				return { status: 200, body: { ...emptyReview, files: [oneFile] } };
			},
			"/api/files/0/hunks": () => ({
				status: 200,
				body: {
					newLineCount: 3,
					hunks: [
						{
							oldStart: 1,
							oldCount: 3,
							newStart: 1,
							newCount: 3,
							lines: [
								{ kind: "context", oldNo: 1, newNo: 1, text: "x" },
								{ kind: "del", oldNo: 2, text: "a", clusterKey: "k1" },
								{ kind: "add", newNo: 2, text: "b", clusterKey: "k1" },
								{ kind: "context", oldNo: 3, newNo: 3, text: "y" },
							],
						},
					],
				},
			}),
			"/api/review/states": () =>
				writes++ === 0
					? { status: 409, body: { error: "stale" } }
					: { status: 200, body: { ...emptyReview, files: [oneFile] } },
		});
		const user = userEvent.setup();
		await user.click(
			await screen.findByRole("button", { name: "Expand file" }),
		);
		await user.click(
			await screen.findByRole("checkbox", { name: "Mark cluster reviewed" }),
		);
		// The change made on the old snapshot is dropped, and that's said.
		expect(
			await screen.findByText(
				"The review moved to a new snapshot; reloaded. Unsaved changes dropped.",
			),
		).toBeInTheDocument();
		await vi.waitFor(() => expect(reads).toBe(2));
		expect(fetchMock).toHaveBeenCalled();
		// The next stored write clears the notice. Marking the file's one
		// cluster finished it, so it closed: open it again.
		await user.click(screen.getByRole("button", { name: "Expand file" }));
		const box = await screen.findByRole("checkbox", {
			name: "Mark cluster reviewed",
		});
		await vi.waitFor(() => expect(box).toBeEnabled());
		await user.click(box);
		await vi.waitFor(() =>
			expect(
				screen.queryByText(/The review moved to a new snapshot/),
			).toBeNull(),
		);
	});

	it("remembers the unit and shows the tree's progress in it", async () => {
		renderPage({
			"/api/review": () => ({
				status: 200,
				body: { ...emptyReview, files: [oneFile] },
			}),
		});
		const user = userEvent.setup();
		const tree = await screen.findByTestId("file-tree");
		const bar = () => within(tree).getByRole("button", { name: /a\.txt/ });
		const picker = () =>
			screen.getByRole("combobox", { name: "Count progress in" });
		expect(picker()).toHaveValue("lines");
		expect(bar()).toHaveAccessibleName(/0 of 2 lines reviewed$/);
		expect(tree).toHaveTextContent("+1 −1");
		const region = screen.getByRole("region", { name: "a.txt" });
		const header = () => region.querySelector("header") as HTMLElement;
		const fileBar = () =>
			within(region).getByRole("progressbar", { name: "File progress" });
		const counts = header().querySelector(
			"[data-testid=change-count]",
		)?.textContent;
		// Lines only: no cluster count (CAR-532).
		expect(counts).toBe("+1 −1");
		expect(fileBar()).toHaveTextContent("0 / 2 lines");
		expect(screen.queryByRole("option", { name: "Clusters" })).toBeNull();
		await user.selectOptions(picker(), "Files");
		expect(
			header().querySelector("[data-testid=change-count]")?.textContent,
		).toBe(counts);
		expect(bar()).toHaveAccessibleName(/0 of 1 file reviewed$/);
		// Only progress follows the unit: the change counts stay.
		expect(tree).toHaveTextContent("+1 −1");
		expect(localStorage.getItem("crb.files.unit")).toBe("files");
		cleanup();
		renderPage({
			"/api/review": () => ({
				status: 200,
				body: { ...emptyReview, files: [oneFile] },
			}),
		});
		expect(
			await screen.findByRole("combobox", { name: "Count progress in" }),
		).toHaveValue("files");
		localStorage.clear();
	});

	it("opens one file at a time", async () => {
		const scrolled = vi.fn();
		vi.stubGlobal("scrollTo", scrolled);
		renderPage({
			"/api/review": () => ({
				status: 200,
				body: { ...emptyReview, files: [oneFile, otherFile] },
			}),
			"/api/files/0/hunks": () => ({ status: 200, body: noHunks }),
			"/api/files/1/hunks": () => ({ status: 200, body: noHunks }),
		});
		const user = userEvent.setup();
		const a = await screen.findByRole("region", { name: "a.txt" });
		const b = screen.getByRole("region", { name: "b.txt" });
		await user.click(within(a).getByRole("button", { name: "Expand file" }));
		expect(
			within(a).getByRole("button", { name: "Collapse file" }),
		).toBeInTheDocument();
		await user.click(within(b).getByRole("button", { name: "Expand file" }));
		expect(
			within(b).getByRole("button", { name: "Collapse file" }),
		).toBeInTheDocument();
		expect(
			within(a).getByRole("button", { name: "Expand file" }),
		).toBeInTheDocument();
		// Opening by its header doesn't jump to it.
		expect(scrolled).not.toHaveBeenCalled();
		// Focus scrolling clears the sticky bar and the open file's header
		// (the page's scroll-padding-top adds the app header to this).
		const pageSticky = () =>
			document.documentElement.style.getPropertyValue("--page-sticky");
		expect(pageSticky()).toBe("80px");
		await user.click(within(b).getByRole("button", { name: "Collapse file" }));
		expect(
			within(b).getByRole("button", { name: "Expand file" }),
		).toBeInTheDocument();
		expect(pageSticky()).toBe("40px");
		expect(
			within(a).getByRole("button", { name: "Expand file" }),
		).toBeInTheDocument();
	});

	it("picking a file in the tree opens it, closes the others and scrolls to it", async () => {
		const scrolled = vi.fn();
		vi.stubGlobal("scrollTo", scrolled);
		renderPage(
			{
				"/api/review": () => ({
					status: 200,
					body: { ...emptyReview, files: [oneFile, otherFile] },
				}),
				"/api/files/0/hunks": () => ({ status: 200, body: noHunks }),
				"/api/files/1/hunks": () => ({ status: 200, body: noHunks }),
			},
			48,
		);
		const user = userEvent.setup();
		const a = await screen.findByRole("region", { name: "a.txt" });
		const b = screen.getByRole("region", { name: "b.txt" });
		b.getBoundingClientRect = () => ({ top: 500 }) as DOMRect;
		await user.click(within(a).getByRole("button", { name: "Expand file" }));
		const tree = screen.getByTestId("file-tree");
		await user.click(within(tree).getByRole("button", { name: /b\.txt/ }));
		expect(
			within(b).getByRole("button", { name: "Collapse file" }),
		).toBeInTheDocument();
		expect(
			within(a).getByRole("button", { name: "Expand file" }),
		).toBeInTheDocument();
		await vi.waitFor(() => expect(scrolled).toHaveBeenCalled());
		// Its header lands right below the app header (48px) and the sticky
		// bar (40px, mocked).
		expect(scrolled.mock.calls.at(-1)?.[0]).toEqual({
			top: 500 - 48 - 40 + 1,
		});
		// Picking the open file keeps it open.
		await user.click(within(tree).getByRole("button", { name: /b\.txt/ }));
		expect(
			within(b).getByRole("button", { name: "Collapse file" }),
		).toBeInTheDocument();
	});

	describe("finishing the open file", () => {
		/** Files a, b, c in that order, each with one cluster; b is reviewed. */
		/** `held`: file 2's first read of its lines answers when released. */
		function threeFiles(held?: Promise<Response>) {
			const file = (
				index: number,
				path: string,
				state: "unreviewed" | "reviewed",
			): FileView => ({
				...oneFile,
				index,
				path,
				clusters: oneFile.clusters.map((c) => ({
					...c,
					key: `k${index}`,
					state,
				})),
			});
			let files = [
				file(0, "a.txt", "unreviewed"),
				file(1, "b.txt", "reviewed"),
				file(2, "c.txt", "unreviewed"),
			];
			const hunks = (index: number) => () => ({
				status: 200,
				body: {
					newLineCount: 1,
					hunks: [
						{
							oldStart: 1,
							oldCount: 1,
							newStart: 1,
							newCount: 1,
							lines: [
								{ kind: "del", oldNo: 1, text: "a", clusterKey: `k${index}` },
								{ kind: "add", newNo: 1, text: "b", clusterKey: `k${index}` },
							],
						},
					],
				},
			});
			renderPage({
				"/api/review": () => ({ status: 200, body: { ...emptyReview, files } }),
				"/api/files/0/hunks": hunks(0),
				"/api/files/1/hunks": hunks(1),
				"/api/files/2/hunks": () => {
					const first = held;
					held = undefined;
					return first ?? hunks(2)();
				},
				"/api/review/states": (init) => {
					const { changes } = JSON.parse(String(init?.body)) as {
						changes: { key: string; state: "reviewed" }[];
					};
					files = files.map((f) => ({
						...f,
						clusters: f.clusters.map((c) => ({
							...c,
							state: changes.find((x) => x.key === c.key)?.state ?? c.state,
						})),
					}));
					return { status: 200, body: { ...emptyReview, files } };
				},
			});
		}
		const region = (name: string) => screen.getByRole("region", { name });
		/** jsdom has no Web Animations: a stand-in that finishes at once. */
		const stubAnimate = () => {
			const animate = vi.fn(
				() => ({ finished: Promise.resolve() }) as unknown as Animation,
			);
			Object.defineProperty(Element.prototype, "animate", {
				value: animate,
				configurable: true,
				writable: true,
			});
			return animate;
		};
		afterEach(() => {
			Reflect.deleteProperty(Element.prototype, "animate");
		});
		// The guard on a file a move-on opened reads `performance.now()`:
		// stepped by hand, so a stalled machine can't flip it.
		let clock = 1000;
		beforeEach(() => {
			clock = 1000;
			vi.spyOn(performance, "now").mockImplementation(() => clock);
		});
		const markLast = async (name: string) => {
			const box = await within(region(name)).findByRole("checkbox", {
				name: "Mark cluster reviewed",
			});
			await vi.waitFor(() => expect(box).toBeEnabled());
			await userEvent.setup().click(box);
			return box;
		};

		it("opens the next file with something unreviewed, wrapping; then the verdict", async () => {
			const scrolled = vi.fn();
			vi.stubGlobal("scrollTo", scrolled);
			const animate = stubAnimate();
			threeFiles();
			const user = userEvent.setup();
			await user.click(
				await within(
					await screen.findByRole("region", { name: "c.txt" }),
				).findByRole("button", { name: "Expand file" }),
			);
			// c is last, b is reviewed: it wraps round to a.
			await markLast("c.txt");
			await vi.waitFor(() =>
				expect(
					within(region("a.txt")).getByRole("button", {
						name: "Collapse file",
					}),
				).toHaveFocus(),
			);
			expect(
				within(region("c.txt")).getByRole("button", { name: "Expand file" }),
			).toBeInTheDocument();
			// It rose into place.
			await vi.waitFor(() =>
				expect(animate.mock.contexts.at(-1)).toBe(
					document.getElementById("file-0"),
				),
			);
			// Nothing left anywhere else: a closes and the verdict comes into view.
			const verdict = document.getElementById("files-verdict");
			if (!verdict) throw new Error("no verdict");
			verdict.getBoundingClientRect = () => ({ top: 900 }) as DOMRect;
			// Right after it opened under the pointer, a's box takes no mark
			// (a double click's second click); a moment later it does.
			const early = await markLast("a.txt");
			expect(early).not.toBeChecked();
			expect(
				within(region("a.txt")).getByRole("button", { name: "Collapse file" }),
			).toBeInTheDocument();
			clock += 10_001;
			await markLast("a.txt");
			await vi.waitFor(() =>
				expect(
					within(region("a.txt")).getByRole("button", { name: "Expand file" }),
				).toBeInTheDocument(),
			);
			for (const name of ["a.txt", "b.txt", "c.txt"]) {
				expect(
					within(region(name)).getByRole("button", { name: "Expand file" }),
				).toBeInTheDocument();
			}
			// Below the sticky bar (40px, mocked), a gap above it.
			await vi.waitFor(() =>
				expect(scrolled.mock.calls.at(-1)?.[0]).toEqual({
					top: 900 - 40 - 12,
				}),
			);
			await vi.waitFor(() =>
				expect(animate.mock.contexts.at(-1)).toBe(verdict),
			);
		});

		it("a file a move-on opened, closed and opened again later takes marks at once", async () => {
			vi.stubGlobal("scrollTo", vi.fn());
			stubAnimate();
			const lines = heldJson();
			threeFiles(lines.response);
			const user = userEvent.setup();
			await user.click(
				await within(
					await screen.findByRole("region", { name: "a.txt" }),
				).findByRole("button", { name: "Expand file" }),
			);
			// a finishes: c opens (b is reviewed), its lines still on the way.
			await markLast("a.txt");
			const toggle = () =>
				within(region("c.txt")).getByRole("button", {
					name: /^(Collapse|Expand) file$/,
				});
			await vi.waitFor(() => expect(toggle()).toHaveFocus());
			// Right away its toggle doesn't close it (a double click's second
			// click); a moment later the reviewer closes it before the lines came.
			await user.click(toggle());
			expect(toggle()).toHaveAccessibleName("Collapse file");
			clock += 10_001;
			await user.click(toggle());
			expect(toggle()).toHaveAccessibleName("Expand file");
			lines.release({
				newLineCount: 1,
				hunks: [
					{
						oldStart: 1,
						oldCount: 1,
						newStart: 1,
						newCount: 1,
						lines: [
							{ kind: "del", oldNo: 1, text: "a", clusterKey: "k2" },
							{ kind: "add", newNo: 1, text: "b", clusterKey: "k2" },
						],
					},
				],
			});
			clock += 60_000;
			// Opened again by the reviewer: its box marks at once.
			await user.click(toggle());
			const box = await within(region("c.txt")).findByRole("checkbox", {
				name: "Mark cluster reviewed",
			});
			await user.click(box);
			await vi.waitFor(() =>
				expect(
					within(region("c.txt")).getByRole("button", {
						name: "Expand file",
					}),
				).toBeInTheDocument(),
			);
		});

		it("doesn't animate with reduced motion", async () => {
			vi.stubGlobal("scrollTo", vi.fn());
			vi.stubGlobal(
				"matchMedia",
				(query: string) =>
					({
						matches: query.includes("reduce") || query.includes("min-width"),
						media: query,
						addEventListener: () => {},
						removeEventListener: () => {},
					}) as unknown as MediaQueryList,
			);
			const animate = stubAnimate();
			threeFiles();
			const user = userEvent.setup();
			await user.click(
				await within(
					await screen.findByRole("region", { name: "a.txt" }),
				).findByRole("button", { name: "Expand file" }),
			);
			// b is reviewed: a skips it for c.
			await markLast("a.txt");
			await vi.waitFor(() =>
				expect(
					within(region("c.txt")).getByRole("button", {
						name: "Collapse file",
					}),
				).toHaveFocus(),
			);
			expect(
				within(region("b.txt")).getByRole("button", { name: "Expand file" }),
			).toBeInTheDocument();
			expect(animate).not.toHaveBeenCalled();
		});
	});

	it("expanding a file from its header opens it in the tree: its folders unfold and it's marked opened", async () => {
		const a = { ...oneFile, path: "d/a.txt" };
		const b = { ...otherFile, path: "e/b.txt" };
		renderPage({
			"/api/review": () => ({
				status: 200,
				body: { ...emptyReview, files: [a, b] },
			}),
			"/api/files/0/hunks": () => ({ status: 200, body: noHunks }),
			"/api/files/1/hunks": () => ({ status: 200, body: noHunks }),
		});
		const user = userEvent.setup();
		const section = await screen.findByRole("region", { name: "e/b.txt" });
		const tree = screen.getByTestId("file-tree");
		const folder = () => tree.querySelector('[data-folder="e"]') as HTMLElement;
		await user.click(folder());
		expect(folder()).toHaveAttribute("aria-expanded", "false");
		await user.click(
			within(section).getByRole("button", { name: "Expand file" }),
		);
		expect(folder()).toHaveAttribute("aria-expanded", "true");
		expect(folder()).toHaveAttribute("data-holds-opened");
		const row = within(tree).getByRole("button", { name: /b\.txt/ });
		expect(
			row.querySelector('[data-testid="tree-dot"]')?.getAttribute("data-mark"),
		).toBe("opened");
		// Collapsing it again keeps the mark: it was the last one opened.
		await user.click(
			within(section).getByRole("button", { name: "Collapse file" }),
		);
		expect(folder()).toHaveAttribute("data-holds-opened");
	});

	it("on a narrow screen, opens the file tree from a floating button", async () => {
		vi.stubGlobal(
			"matchMedia",
			(query: string) =>
				({
					matches: false,
					media: query,
					addEventListener: () => {},
					removeEventListener: () => {},
				}) as unknown as MediaQueryList,
		);
		const scrolled = vi.fn();
		vi.stubGlobal("scrollTo", scrolled);
		renderPage({
			"/api/review": () => ({
				status: 200,
				body: { ...emptyReview, files: [oneFile] },
			}),
		});
		const user = userEvent.setup();
		const button = await screen.findByRole("button", { name: "Files" });
		expect(screen.queryByRole("dialog")).toBeNull();
		await user.click(button);
		const sheet = screen.getByRole("dialog", { name: "Files" });
		await user.click(within(sheet).getByRole("button", { name: /a\.txt/ }));
		await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		await vi.waitFor(() => expect(scrolled).toHaveBeenCalled());
	});

	it("on a narrow screen, the floating button hiding and showing re-renders no file", async () => {
		vi.stubGlobal(
			"matchMedia",
			(query: string) =>
				({
					matches: false,
					media: query,
					addEventListener: () => {},
					removeEventListener: () => {},
				}) as unknown as MediaQueryList,
		);
		renderPage({
			"/api/review": () => ({
				status: 200,
				body: { ...emptyReview, files: [oneFile] },
			}),
		});
		const button = await screen.findByRole("button", { name: "Files" });
		await screen.findByRole("region", { name: "a.txt" });
		// Settled: no render pending.
		await act(async () => {});
		const before = fileDiffRenders.count;
		expect(before).toBeGreaterThan(0);
		// A box takes focus: the button makes way (the same flip as a
		// card's control under it), and back.
		const box = document.createElement("textarea");
		document.body.append(box);
		act(() => box.focus());
		await vi.waitFor(() =>
			expect(button).toHaveAttribute("data-fab-hidden", "writing"),
		);
		act(() => box.blur());
		await vi.waitFor(() =>
			expect(button).not.toHaveAttribute("data-fab-hidden"),
		);
		expect(fileDiffRenders.count).toBe(before);
		box.remove();
	});

	describe("a commit viewed that is no patch set (a code link's, CAR-267)", () => {
		const OLD = "9".repeat(40);
		const HEAD = "b".repeat(40);
		const PS1 = {
			number: 1,
			head: HEAD,
			mergeBase: "0".repeat(40),
			revision: "p1",
			baseBranch: "main",
			startedAt: 0,
			since: null,
			shape: null,
			commits: 1,
		};
		const at = (commit: unknown, over = {}, later?: () => unknown) =>
			renderPage(
				{
					"/api/session": () => ({
						status: 200,
						body: { ...session, patchsets: [PS1], patchset: 1, ...over },
					}),
					"/api/review": () => ({
						status: 200,
						body: { ...emptyReview, files: [oneFile], commit },
					}),
					"/api/commit": () => ({ status: 200, body: later?.() ?? commit }),
				},
				0,
				`/files?head=${OLD}&from=branch`,
			);
		const older = { oid: OLD, of: true, older: true };

		it.each([
			["", {}],
			[
				" with a preset",
				{
					preset: {
						name: "x",
						state: "applied",
						commit: "abc1234",
						appliedAt: 1,
						patchsets: { applied: 1, of: 1 },
						changed: false,
						updated: false,
						dropped: [],
						error: null,
						otherReviewers: false,
						actions: true,
						replacedBy: null,
					},
				},
			],
			[" merged", { ended: { state: "MERGED", at: null, by: null } }],
		])("says a newer push exists, on any review%s", async (_, over) => {
			at(older, over);
			expect(await screen.findByTestId("ps-newer")).toHaveTextContent(
				"newer push",
			);
			expect(screen.queryByTestId("commit-notice")).toBeNull();
		});

		it("while crb checks says only that; the PR's own clears the doubt in place", async () => {
			let answer: unknown = { oid: OLD, of: null, older: false, pending: true };
			at(answer, {}, () => answer);
			const notice = await screen.findByTestId("commit-notice");
			expect(notice).toHaveAttribute("data-state", "checking");
			expect(notice).toHaveAttribute("role", "status");
			expect(notice).not.toHaveTextContent(/isn't|couldn't/i);
			answer = older;
			await vi.waitFor(
				() => expect(notice).toHaveAttribute("data-state", "known"),
				{ timeout: 5_000 },
			);
			expect(notice).toHaveTextContent("is a commit of #12");
			expect(screen.getByTestId("ps-newer")).toBeInTheDocument();
		});

		it("asks again after it couldn't tell, and takes the later answer", async () => {
			at({ oid: OLD, of: null, older: false }, {}, () => older);
			await vi.waitFor(() =>
				expect(screen.getByTestId("commit-notice")).toHaveAttribute(
					"data-state",
					"known",
				),
			);
		});
	});

	describe("landing from a thread link", () => {
		const hunks = {
			newLineCount: 3,
			hunks: [
				{
					oldStart: 1,
					oldCount: 3,
					newStart: 1,
					newCount: 3,
					lines: [
						{ kind: "context", oldNo: 1, newNo: 1, text: "x" },
						{ kind: "del", oldNo: 2, text: "a", clusterKey: "k1" },
						{ kind: "add", newNo: 2, text: "b", clusterKey: "k1" },
						{ kind: "context", oldNo: 3, newNo: 3, text: "y" },
					],
				},
			],
		};
		const land = (query: string) => {
			const scrolled = vi.fn();
			vi.stubGlobal("scrollTo", scrolled);
			renderPage(
				{
					"/api/review": () => ({
						status: 200,
						body: { ...emptyReview, files: [oneFile, otherFile] },
					}),
					"/api/files/0/hunks": () => ({ status: 200, body: hunks }),
					"/api/files/1/hunks": () => ({ status: 200, body: hunks }),
				},
				0,
				`/files?${query}`,
			);
			return scrolled;
		};
		const section = (path: string) =>
			screen.findByRole("region", { name: path });
		const row = async (path: string, attr: string) => {
			const s = await section(path);
			await vi.waitFor(() =>
				expect(s.querySelector(`tr[${attr}]`)).not.toBeNull(),
			);
			return s.querySelector(`tr[${attr}]`) as HTMLElement;
		};

		it("opens the file and highlights the line on its side, scrolled to", async () => {
			const scrolled = land("path=b.txt&line=2&side=RIGHT");
			const s = await section("b.txt");
			expect(
				await within(s).findByRole("button", { name: "Collapse file" }),
			).toBeInTheDocument();
			expect(
				within(await section("a.txt")).getByRole("button", {
					name: "Expand file",
				}),
			).toBeInTheDocument();
			const landed = await row("b.txt", "data-landed");
			expect(landed.dataset.newNo).toBe("2");
			expect(landed).toHaveClass("mark-tint");
			// On at once (the transition only fades it out), with an accent rail.
			expect(landed.className).not.toMatch(/transition/);
			expect(landed.className).toMatch(/first-child\]:bg-accent/);
			expect(scrolled).toHaveBeenCalled();
			expect(screen.queryByTestId("landing-hint")).toBeNull();
		});

		it("fades the highlight out after a moment (React renders it, no DOM edits)", async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			try {
				land("path=b.txt&line=2&side=RIGHT");
				const landed = await row("b.txt", "data-landed");
				act(() => vi.advanceTimersByTime(LANDED_MS));
				expect(landed).not.toHaveAttribute("data-landed");
				expect(landed).not.toHaveClass("mark-tint");
				expect(landed.className).toMatch(
					/transition-property:box-shadow,--wash/,
				);
				act(() => vi.advanceTimersByTime(1000));
				expect(landed.className).not.toMatch(/transition-property/);
			} finally {
				vi.useRealTimers();
			}
		});

		it("takes an old line number on the left side", async () => {
			land("path=a.txt&line=2&side=LEFT");
			const landed = await row("a.txt", "data-landed");
			expect(landed.dataset.oldNo).toBe("2");
			expect(landed).toHaveTextContent("a");
		});

		it("says when the line isn't in the diff, or was numbered on another commit", async () => {
			land("path=a.txt&line=40&side=RIGHT");
			expect(await screen.findByTestId("landing-hint")).toHaveTextContent(
				"Line 40 isn't in this diff",
			);
			expect(document.querySelector("tr[data-landed]")).toBeNull();
			cleanup();
			land("path=a.txt&line=2&side=LEFT&moved=true");
			expect(await screen.findByTestId("landing-hint")).toHaveTextContent(
				"Old line 2 is from another commit",
			);
			expect(document.querySelector("tr[data-landed]")).toBeNull();
		});

		it("a line-less link to a path not in the since view waits for its answer quietly: a thread's card isn't asked yet (CAR-382)", async () => {
			const asked = vi.spyOn(threadFocus, "request");
			const ps = (number: number, head: string, revision: string) => ({
				number,
				head: head.repeat(40),
				mergeBase: "c".repeat(40),
				revision,
			});
			renderPage(
				{
					"/api/session": () => ({
						status: 200,
						body: {
							...session,
							patchsets: [ps(1, "a", "p1"), ps(2, "b", "r1")],
						},
					}),
					"/api/review": () => ({
						status: 200,
						body: { ...emptyReview, files: [oneFile] },
					}),
					"/api/files/0/hunks": () => ({ status: 200, body: hunks }),
					// The since answer (which files are gone) is held.
					"/api/rereview": () => new Promise<Response>(() => {}),
				},
				0,
				"/files?path=elsewhere.txt&thread=PRRT_one",
			);
			await screen.findByRole("region", { name: "a.txt" });
			await act(() => quietFor(30, "a landing that should wait"));
			expect(asked).not.toHaveBeenCalled();
			expect(screen.queryByTestId("landing-hint")).toBeNull();
		});

		it("the page's own address writes re-render no file's diff (CAR-449)", async () => {
			land("path=b.txt&line=2&side=RIGHT");
			await row("b.txt", "data-landed");
			const id = "01testreview0000000000000a";
			// Let the landing's own write and its resolution settle.
			await vi.waitFor(() =>
				expect(lastRouter.state.resolvedLocation?.href).toBe(
					lastRouter.latestLocation.href,
				),
			);
			// Settled: no render pending.
			await act(async () => {});
			const before = fileDiffRenders.count;
			for (const path of ["a.txt", "b.txt", "a.txt"]) {
				await act(() =>
					lastRouter.navigate({
						to: "/r/$id/files",
						params: { id },
						search: { path },
						replace: true,
						state: { crbOwn: true } as never,
					}),
				);
			}
			await quietFor(50, "a diff re-rendered by the writes");
			expect(fileDiffRenders.count).toBe(before);
		});

		it("a link followed while the reader picks a line elsewhere lands; the pick's write never overwrites it before it resolves (CAR-449)", async () => {
			land("");
			await section("a.txt");
			const id = "01testreview0000000000000a";
			const link = { path: "b.txt", line: 2, side: "RIGHT" as const };
			// The link, not yet resolved, and a pick in a.txt at once.
			const going = lastRouter.navigate({
				to: "/r/$id/files",
				params: { id },
				search: link,
			});
			act(() =>
				setPicks({
					path: "a.txt",
					anchor: { side: "RIGHT", line: 2, len: 1, hunk: "h0", path: "a.txt" },
					focus: { side: "RIGHT", line: 2, len: 1, hunk: "h0", path: "a.txt" },
					lines: [
						{ side: "RIGHT", line: 2, len: 1, hunk: "h0", path: "a.txt" },
					],
				}),
			);
			await act(() => going);
			const landed = await row("b.txt", "data-landed");
			expect(landed.dataset.newNo).toBe("2");
			await vi.waitFor(() =>
				expect(
					parseFilesSearch(
						lastRouter.state.location.search as Record<string, unknown>,
					),
				).toMatchObject(link),
			);
		});

		it("a link that comes while another comparison's files load lands once they're in, whatever the page writes meanwhile (CAR-449)", async () => {
			vi.stubGlobal("scrollTo", vi.fn());
			const ps = (number: number) => ({
				number,
				head: String(number).repeat(40),
				mergeBase: "0".repeat(40),
				revision: `r${number}`,
				baseBranch: "main",
				startedAt: 1,
				since: number === 1 ? null : number - 1,
				shape: null,
				commits: 1,
			});
			const earlier = heldJson();
			let reads = 0;
			renderPage({
				"/api/session": () => ({
					status: 200,
					body: {
						...session,
						snapshotHead: "2".repeat(40),
						currentHead: "2".repeat(40),
						patchset: 2,
						patchsets: [ps(1), ps(2)],
					},
				}),
				"/api/review": () =>
					reads++ === 0
						? {
								status: 200,
								body: {
									...emptyReview,
									revision: "r2",
									patchset: 2,
									files: [oneFile, otherFile],
								},
							}
						: earlier.response,
				"/api/files/0/hunks": () => ({ status: 200, body: hunks }),
				"/api/files/1/hunks": () => ({ status: 200, body: hunks }),
			});
			await section("a.txt");
			// The link: patch set 1, whose files are held.
			const id = "01testreview0000000000000a";
			const link = { ps: 1, path: "b.txt", line: 2, side: "RIGHT" as const };
			await act(() =>
				lastRouter.navigate({
					to: "/r/$id/files",
					params: { id },
					search: link,
				}),
			);
			await waitFor(() => expect(reads).toBe(2));
			// The page's own write meanwhile (a comparison's rewrite, say).
			await act(() =>
				lastRouter.navigate({
					to: "/r/$id/files",
					params: { id },
					search: link,
					replace: true,
					state: { crbOwn: true } as never,
				}),
			);
			earlier.release({
				...emptyReview,
				revision: "r1",
				patchset: 1,
				files: [oneFile, otherFile],
			});
			const landed = await row("b.txt", "data-landed");
			expect(landed.dataset.newNo).toBe("2");
		});

		it("says when the file isn't in the diff, for a while", async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			try {
				land("path=gone.txt&line=2");
				expect(await screen.findByTestId("landing-hint")).toHaveTextContent(
					"gone.txt isn't in this diff",
				);
				act(() => vi.advanceTimersByTime(MISSING_HINT_MS));
				expect(screen.queryByTestId("landing-hint")).toBeNull();
			} finally {
				vi.useRealTimers();
			}
		});
	});
	describe("Find in PR", () => {
		/** A file whose one cluster adds `added` (removing "old"), its hunk with context lines x and y. */
		const findFile = (
			index: number,
			path: string,
			added: string,
		): FileView => ({
			...oneFile,
			index,
			path,
			clusters: [
				{
					...(oneFile.clusters[0] as FileView["clusters"][number]),
					key: `k${index}`,
					removed: ["old"],
					added: [added],
				},
			],
		});
		const hunksFor = (f: FileView) => ({
			newLineCount: 3,
			hunks: [
				{
					oldStart: 1,
					oldCount: 3,
					newStart: 1,
					newCount: 3,
					lines: [
						{ kind: "context", oldNo: 1, newNo: 1, text: "x" },
						{ kind: "del", oldNo: 2, text: "old", clusterKey: `k${f.index}` },
						{
							kind: "add",
							newNo: 2,
							text: f.clusters[0]?.added[0],
							clusterKey: `k${f.index}`,
						},
						{ kind: "context", oldNo: 3, newNo: 3, text: "y" },
					],
				},
			],
		});
		const findPage = (files: FileView[]) => {
			const scrolled = vi.fn();
			vi.stubGlobal("scrollTo", scrolled);
			const routes: Parameters<typeof renderPage>[0] = {
				"/api/review": () => ({
					status: 200,
					body: { ...emptyReview, files },
				}),
				"/api/files/hunks": () => ({
					status: 200,
					body: {
						files: files.map((f) => ({ index: f.index, hunks: hunksFor(f) })),
					},
				}),
			};
			for (const f of files) {
				routes[`/api/files/${f.index}/hunks`] = () => ({
					status: 200,
					body: hunksFor(f),
				});
			}
			renderPage(routes, 0, "/files", true);
			return scrolled;
		};
		const twoFiles = () => [
			findFile(0, "a.txt", "save one"),
			findFile(1, "b.txt", "to save"),
		];
		const region = (name: string) => screen.getByRole("region", { name });
		const expanded = (name: string) =>
			within(region(name)).queryByRole("button", { name: "Collapse file" }) !==
			null;
		/** The region holding the current hit's characters, by name. */
		const currentIn = () =>
			document
				.querySelector("span[data-find-current]")
				?.closest("section")
				?.getAttribute("aria-label") ?? null;
		const count = () => screen.getByTestId("find-count");

		it("a hunks 409 (another device refreshed) reads the review again and searches the new revision, keeping the term", async () => {
			const files = twoFiles();
			let reads = 0;
			const asked: string[] = [];
			renderPage(
				{
					"/api/review": () => {
						reads++;
						return {
							status: 200,
							body: { ...emptyReview, revision: `r${reads}`, files },
						};
					},
					"/api/files/hunks": () => {
						asked.push(String(reads));
						return reads === 1
							? { status: 409, body: { error: "stale" } }
							: {
									status: 200,
									body: {
										files: files.map((f) => ({
											index: f.index,
											hunks: hunksFor(f),
										})),
									},
								};
					},
				},
				0,
				"/files",
				true,
			);
			const user = userEvent.setup();
			await screen.findByRole("region", { name: "a.txt" });
			await user.keyboard("{Control>}f{/Control}");
			// "x" is in both paths and on both files' context lines: the
			// lines count only once the hunks came.
			await user.type(await screen.findByTestId("find-box"), "x");
			await vi.waitFor(() => expect(reads).toBe(2));
			await waitFor(() => expect(count()).toHaveTextContent("1 of 4"));
			// The new revision keeps the bar and its term (the same page).
			expect(screen.getByTestId("find-box")).toHaveValue("x");
			expect(findState.get()).toMatchObject({ open: true, term: "x" });
			expect(
				within(screen.getByTestId("find-bar")).queryByRole("status", {
					name: "Searching files…",
				}),
			).toBeNull();
			expect(asked).toEqual(["1", "2"]);
		});

		it("Mod+f opens the find bar focused; typing marks and counts without opening another file", async () => {
			const scrolled = findPage(twoFiles());
			const user = userEvent.setup();
			await screen.findByRole("region", { name: "a.txt" });
			expect(screen.queryByTestId("find-bar")).toBeNull();
			await user.keyboard("{Control>}f{/Control}");
			const box = await screen.findByTestId("find-box");
			expect(box).toHaveFocus();
			await user.type(box, "save");
			await waitFor(() => expect(count()).toHaveTextContent("1 of 2"));
			expect(scrolled).not.toHaveBeenCalled();
			expect(expanded("a.txt")).toBe(false);
			expect(expanded("b.txt")).toBe(false);
			// Mod+f again from outside the box asks it to take focus again.
			box.blur();
			await user.keyboard("{Control>}f{/Control}");
			expect(box).toHaveFocus();
		});

		it("Enter shows the caret, then steps into the other file, which opens; Shift+Enter goes back; the end wraps", async () => {
			findPage(twoFiles());
			const user = userEvent.setup();
			await screen.findByRole("region", { name: "a.txt" });
			await user.keyboard("{Control>}f{/Control}");
			await user.type(await screen.findByTestId("find-box"), "save");
			await waitFor(() => expect(count()).toHaveTextContent("1 of 2"));
			await user.keyboard("{Enter}");
			await waitFor(() => expect(currentIn()).toBe("a.txt"));
			expect(expanded("a.txt")).toBe(true);
			expect(expanded("b.txt")).toBe(false);
			expect(
				document.querySelector("span[data-find-current]"),
			).toHaveTextContent("save");
			expect(count()).toHaveTextContent("1 of 2");
			await user.keyboard("{Enter}");
			await waitFor(() => expect(currentIn()).toBe("b.txt"));
			expect(expanded("b.txt")).toBe(true);
			expect(expanded("a.txt")).toBe(false);
			expect(count()).toHaveTextContent("2 of 2");
			await user.keyboard("{Shift>}{Enter}{/Shift}");
			await waitFor(() => expect(currentIn()).toBe("a.txt"));
			expect(expanded("a.txt")).toBe(true);
			expect(expanded("b.txt")).toBe(false);
			expect(count()).toHaveTextContent("1 of 2");
			// Back past the first: the last.
			await user.keyboard("{Shift>}{Enter}{/Shift}");
			await waitFor(() => expect(currentIn()).toBe("b.txt"));
			// On past the last: the first.
			await user.keyboard("{Enter}");
			await waitFor(() => expect(currentIn()).toBe("a.txt"));
			expect(count()).toHaveTextContent("1 of 2");
			// Mod+g from outside the box steps too.
			(screen.getByTestId("find-box") as HTMLInputElement).blur();
			await user.keyboard("{Control>}g{/Control}");
			await waitFor(() => expect(currentIn()).toBe("b.txt"));
			await user.keyboard("{Shift>}{Control>}g{/Control}{/Shift}");
			await waitFor(() => expect(currentIn()).toBe("a.txt"));
		});

		it("a step scrolls to its line once; reopening the file by its header doesn't scroll again", async () => {
			const scrolled = findPage(twoFiles());
			const user = userEvent.setup();
			await screen.findByRole("region", { name: "a.txt" });
			await user.keyboard("{Control>}f{/Control}");
			await user.type(await screen.findByTestId("find-box"), "save");
			await user.keyboard("{Enter}");
			await waitFor(() => expect(currentIn()).toBe("a.txt"));
			await vi.waitFor(() => expect(scrolled).toHaveBeenCalledTimes(1));
			const a = region("a.txt");
			await user.click(
				within(a).getByRole("button", { name: "Collapse file" }),
			);
			await user.click(within(a).getByRole("button", { name: "Expand file" }));
			await waitFor(() => expect(currentIn()).toBe("a.txt"));
			// Give a scroll that shouldn't come every chance to.
			await act(() => quietFor(50, "a second scroll to the hit"));
			expect(scrolled).toHaveBeenCalledTimes(1);
		});

		it("Escape closes, clears the marks and the term; reopening starts empty", async () => {
			findPage(twoFiles());
			const user = userEvent.setup();
			await screen.findByRole("region", { name: "a.txt" });
			await user.keyboard("{Control>}f{/Control}");
			await user.type(await screen.findByTestId("find-box"), "save");
			await user.keyboard("{Enter}");
			await waitFor(() => expect(currentIn()).toBe("a.txt"));
			expect(
				document.querySelector("[data-find-mark], [data-find-current]"),
			).not.toBeNull();
			await user.keyboard("{Escape}");
			expect(screen.queryByTestId("find-bar")).toBeNull();
			expect(
				document.querySelector("[data-find-mark], [data-find-current]"),
			).toBeNull();
			expect(findState.get().term).toBe("");
			act(() => findState.open());
			expect(await screen.findByTestId("find-box")).toHaveValue("");
			expect(count()).toBeEmptyDOMElement();
			expect(
				document.querySelector("[data-find-mark], [data-find-current]"),
			).toBeNull();
		});

		it("the bar is out of the progress bar's sticky stack, a strip of its own: opening it leaves the stack as it was", async () => {
			findPage(twoFiles());
			const user = userEvent.setup();
			await screen.findByRole("region", { name: "a.txt" });
			const stack = document.querySelector("[data-page-bar]") as HTMLElement;
			const before = stack.innerHTML;
			await user.keyboard("{Control>}f{/Control}");
			const bar = await screen.findByTestId("find-bar");
			expect(bar.closest("[data-page-bar]")).toBeNull();
			// Without App's slot it renders in place, a strip across the page.
			expect(bar.closest("[data-find-float]")).not.toBeNull();
			expect(stack.innerHTML).toBe(before);
		});

		it("a path hit opens the file at its header with the path marked", async () => {
			const scrolled = findPage([
				findFile(0, "a.txt", "nothing"),
				findFile(1, "src/saver.ts", "nor here"),
			]);
			const user = userEvent.setup();
			const b = await screen.findByRole("region", { name: "src/saver.ts" });
			b.getBoundingClientRect = () => ({ top: 300 }) as DOMRect;
			await user.keyboard("{Control>}f{/Control}");
			await user.type(await screen.findByTestId("find-box"), "save");
			await waitFor(() => expect(count()).toHaveTextContent("1 of 1"));
			expect(expanded("src/saver.ts")).toBe(false);
			await user.keyboard("{Enter}");
			await waitFor(() => expect(expanded("src/saver.ts")).toBe(true));
			await vi.waitFor(() => expect(scrolled).toHaveBeenCalled());
			// The header comes to the top, under the sticky bar.
			expect(scrolled.mock.calls.at(-1)?.[0]).toEqual({ top: 300 - 40 + 1 });
			const header = b.querySelector("header") as HTMLElement;
			const mark = header.querySelector("[data-find-current]");
			expect(mark).toHaveTextContent("save");
			// The tree marks the name too.
			const tree = screen.getByTestId("file-tree");
			expect(tree.querySelector("[data-find-current]")).toHaveTextContent(
				"save",
			);
		});

		it("the tree shows counts per file and folder while the bar has a term", async () => {
			findPage([
				findFile(0, "d/a.txt", "save, save"),
				findFile(1, "d/b.txt", "save"),
				findFile(2, "c.txt", "nothing"),
			]);
			const user = userEvent.setup();
			const tree = await screen.findByTestId("file-tree");
			await user.keyboard("{Control>}f{/Control}");
			const box = await screen.findByTestId("find-box");
			expect(within(tree).queryAllByTestId("tree-find")).toHaveLength(0);
			await user.type(box, "save");
			await waitFor(() =>
				expect(
					within(tree).getByRole("img", { name: "2 matches" }),
				).toBeInTheDocument(),
			);
			expect(
				within(tree).getByRole("img", { name: "1 match" }),
			).toBeInTheDocument();
			// The folder sums its files'; c.txt has none and no chip.
			expect(
				within(tree).getByRole("img", { name: "3 matches" }),
			).toBeInTheDocument();
			expect(within(tree).queryAllByTestId("tree-find")).toHaveLength(3);
			// Folded, it still does.
			await user.click(tree.querySelector('[data-folder="d"]') as HTMLElement);
			expect(
				within(tree).getByRole("img", { name: "3 matches" }),
			).toBeInTheDocument();
			expect(within(tree).queryAllByTestId("tree-find")).toHaveLength(1);
			// Closed: no counts.
			await user.click(screen.getByRole("button", { name: "Close (Esc)" }));
			expect(within(tree).queryAllByTestId("tree-find")).toHaveLength(0);
		});
	});
});
