// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectLoadingThen } from "../../test/loading";
import { parseFilesSearch } from "./files/landing";
import { createAppRouter } from "./router";

const ID = "01cccccccccccccccccccccccc";

/** The routers rendered by the running test. */
const routers: ReturnType<typeof createAppRouter>[] = [];

afterEach(async () => {
	// A load still in flight (a page's code loading) commits through the
	// unmounted router once it ends, after this file's jsdom may be gone:
	// every test ends with its router settled.
	for (const router of routers.splice(0)) {
		await waitFor(() => expect(router.state.status).toBe("idle"));
	}
	cleanup();
	for (const name of ["crb-not-found", "crb-pr-title"]) {
		document.head.querySelector(`meta[name="${name}"]`)?.remove();
	}
	vi.unstubAllGlobals();
});

function meta(name: string, content: string) {
	const m = document.createElement("meta");
	m.name = name;
	m.content = content;
	document.head.append(m);
}

/** POST /api/reviews answers `open` (held until `release` when asked); the rest 404. */
function serve(open: () => Response, held = false) {
	let release = () => {};
	const gate = held
		? new Promise<void>((done) => {
				release = done;
			})
		: Promise.resolve();
	const fetch = vi.fn(async (input: string, init?: RequestInit) => {
		if (input === "/api/reviews" && init?.method === "POST") {
			await gate;
			return open();
		}
		return new Response("{}", { status: 404 });
	});
	vi.stubGlobal("fetch", fetch);
	return { fetch, release: () => release() };
}

const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

function renderAt(path: string) {
	const router = createAppRouter({ initialPath: path });
	// As main.tsx renders it: StrictMode mounts the page twice.
	render(
		<StrictMode>
			<QueryClientProvider client={new QueryClient()}>
				<RouterProvider router={router} />
			</QueryClientProvider>
		</StrictMode>,
	);
	routers.push(router);
	return router;
}

describe("/pr/<owner>/<repo>/<n>", () => {
	it("shows the PR loading at once, opens its review, and goes on to it in place", async () => {
		meta("crb-pr-title", "Add widget cache");
		const api = serve(
			() => json(200, { id: ID, url: `http://x/r/${ID}` }),
			true,
		);
		const router = renderAt("/pr/acme/widget/7?head=abc1234");
		const loading = await screen.findByTestId("opening");
		expect(loading).toHaveTextContent("Add widget cache");
		expect(loading).toHaveTextContent("acme/widget");
		expect(loading).toHaveTextContent("#7");
		expect(screen.getByRole("status")).toHaveTextContent("Opening");
		expect(screen.getByRole("link", { name: "Home" })).toHaveAttribute(
			"href",
			"/",
		);
		api.release();
		// Arrived: the review's page loaded, not just the address changed.
		await waitFor(() =>
			expect(router.state.resolvedLocation?.pathname).toBe(`/r/${ID}`),
		);
		// In place: Back skips the loading page.
		expect(router.history.length).toBe(1);
		const posts = api.fetch.mock.calls.filter(
			([url]) => url === "/api/reviews",
		);
		// Asked once, even though React mounts the page twice in dev.
		expect(posts).toHaveLength(1);
		expect(JSON.parse(String(posts[0]?.[1]?.body))).toEqual({
			pr: "acme/widget#7",
			head: "abc1234",
		});
	});

	it("has the first-clone notice's live region, empty, from the start, outside the busy region; fills it while the repo clones (CAR-291)", async () => {
		let answerClone = () => {};
		const cloneAsked = new Promise<void>((done) => {
			answerClone = done;
		});
		const fetch = vi.fn(async (input: string, init?: RequestInit) => {
			if (input === "/api/reviews" && init?.method === "POST") {
				return new Promise<Response>(() => {});
			}
			if (input === "/api/clones/acme/widget") {
				await cloneAsked;
				return json(200, { cloning: true });
			}
			return new Response("{}", { status: 404 });
		});
		vi.stubGlobal("fetch", fetch);
		renderAt("/pr/acme/widget/7");
		const notice = await screen.findByTestId("first-clone");
		// Before the answer: there, empty, polite, and not held back by a busy
		// ancestor; the spinner's region is the busy one.
		expect(notice).toHaveTextContent("");
		expect(notice).toHaveAttribute("aria-live", "polite");
		expect(notice).not.toHaveClass("empty:hidden");
		expect(notice.closest('[aria-busy="true"]')).toBeNull();
		const busy = screen.getByTestId("opening-busy");
		expect(busy).toHaveAttribute("aria-busy", "true");
		expect(busy).toContainElement(screen.getByRole("status"));
		answerClone();
		await waitFor(() =>
			expect(notice).toHaveTextContent(
				"Cloning acme/widget for the first time, this might take a while",
			),
		);
		// The poll passes the query's signal (stopped with the page).
		const poll = fetch.mock.calls.find(
			([u]) => u === "/api/clones/acme/widget",
		);
		expect(poll?.[1]?.signal).toBeInstanceOf(AbortSignal);
	});

	it("pins an all-digit head as typed (not read as a number)", async () => {
		const api = serve(() => json(200, { id: ID }));
		const router = renderAt("/pr/acme/widget/7?head=1234567");
		await waitFor(() =>
			expect(router.state.resolvedLocation?.pathname).toBe(`/r/${ID}`),
		);
		const post = api.fetch.mock.calls.find(([url]) => url === "/api/reviews");
		expect(JSON.parse(String(post?.[1]?.body))).toEqual({
			pr: "acme/widget#7",
			head: "1234567",
		});
	});

	it("shows a title with markup in it as its text", async () => {
		const evil = '"><script>alert(1)</script>&amp; <b>bold</b>';
		meta("crb-pr-title", evil);
		serve(() => json(200, { id: ID }), true);
		renderAt("/pr/acme/widget/7");
		const loading = await screen.findByTestId("opening");
		expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(evil);
		expect(loading.querySelector("script, b")).toBeNull();
	});

	it("without a known title, names the PR by repo and number", async () => {
		serve(() => json(200, { id: ID }), true);
		renderAt("/pr/acme/widget/7");
		const loading = await screen.findByTestId("opening");
		expect(loading).toHaveTextContent("acme/widget");
		expect(loading).toHaveTextContent("#7");
	});

	it("a failed open (GitHub never sent the PR) says why with Retry; Retry is loading again, then opens it (CAR-432)", async () => {
		let answers = 0;
		let release = () => {};
		const held = new Promise<void>((done) => {
			release = done;
		});
		const fetch = vi.fn(async (input: string, init?: RequestInit) => {
			if (input === "/api/reviews" && init?.method === "POST") {
				answers++;
				if (answers === 1) {
					return json(502, {
						error:
							"GitHub stopped sending the PR (nothing for 30 s, twice); try again",
					});
				}
				await held;
				return json(200, { id: ID });
			}
			// The review's page, once there: loading for as long as the test.
			if (input === "/api/session") return new Promise<Response>(() => {});
			return new Response("{}", { status: 404 });
		});
		vi.stubGlobal("fetch", fetch);
		const router = renderAt("/pr/acme/widget/7");
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"GitHub stopped sending the PR (nothing for 30 s, twice); try again",
		);
		expect(screen.queryByTestId("opening-busy")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Retry" }));
		// Asked again: loading, not the old error; then the review's page.
		await expectLoadingThen({
			loading: () => screen.queryByRole("status", { name: "Opening the PR" }),
			empty: [
				() => screen.queryByRole("alert"),
				() => screen.queryByRole("button", { name: "Retry" }),
			],
			release,
			result: () => screen.queryByTestId("header-loading"),
		});
		await waitFor(() =>
			expect(router.state.resolvedLocation?.pathname).toBe(`/r/${ID}`),
		);
		expect(
			fetch.mock.calls.filter(([url]) => url === "/api/reviews"),
		).toHaveLength(2);
	});

	it("a PR that can't be opened says why on the same page, and links Home", async () => {
		serve(() =>
			json(409, {
				error: "PR acme/widget#99 not found",
				code: "refused",
			}),
		);
		renderAt("/pr/acme/widget/99");
		expect(await screen.findByTestId("not-found")).toHaveTextContent(
			"PR acme/widget#99 not found",
		);
		expect(
			screen.getAllByRole("link", { name: "Home" }).length,
		).toBeGreaterThan(0);
	});

	it("an address the server already refused asks nothing", async () => {
		meta("crb-not-found", "Not a PR: acme/widget#0");
		const api = serve(() => json(200, { id: ID }));
		renderAt("/pr/acme/widget/0");
		expect(await screen.findByTestId("not-found")).toHaveTextContent(
			"Not a PR: acme/widget#0",
		);
		// Nothing about the PR (every page asks about crb's updates).
		expect(
			api.fetch.mock.calls.filter(([url]) => url !== "/api/update"),
		).toEqual([]);
	});

	const C = "a1b2".repeat(10);
	const B = "0f".repeat(20);

	it("a code link's lands on its lines at its commit, in the PR's own review (CAR-267)", async () => {
		const api = serve(() => json(200, { id: ID }));
		const router = renderAt(
			`/pr/acme/api/87?commit=${C}&path=src%2Fa.ts&line=3&end=5&side=LEFT&base=${B}`,
		);
		await waitFor(() =>
			expect(router.state.resolvedLocation?.pathname).toBe(`/r/${ID}/files`),
		);
		expect(parseFilesSearch(router.state.location.search)).toEqual({
			head: C,
			path: "src/a.ts",
			line: 3,
			end: 5,
			side: "LEFT",
			base: B,
			from: "branch",
		});
		expect(router.history.length).toBe(1);
		const post = api.fetch.mock.calls.find(([url]) => url === "/api/reviews");
		// Never a review pinned to the commit: that has marks of its own.
		expect(JSON.parse(String(post?.[1]?.body))).toEqual({ pr: "acme/api#87" });
	});

	it("removed code lands on the patch set that counts it, of two at one commit (CAR-267)", async () => {
		const api = serve(() => json(200, { id: ID }));
		const posts = api.fetch.getMockImplementation();
		api.fetch.mockImplementation(async (input: string, init?: RequestInit) =>
			input === `/api/r/${ID}/session`
				? json(200, {
						patchsets: [
							{ number: 1, head: C, mergeBase: "1".repeat(40) },
							{ number: 2, head: C, mergeBase: B },
						],
					})
				: (posts?.(input, init) ?? json(404, {})),
		);
		const router = renderAt(
			`/pr/acme/api/87?commit=${C}&path=src%2Fa.ts&line=3&side=LEFT&base=${B}`,
		);
		await waitFor(() =>
			expect(router.state.resolvedLocation?.pathname).toBe(`/r/${ID}/files`),
		);
		const landed = parseFilesSearch(router.state.location.search);
		expect(landed.ps).toBe(2);
		expect(landed.head).toBeUndefined();
	});

	it("a code link's odd parts are dropped: the review opens as any", async () => {
		serve(() => json(200, { id: ID }));
		const router = renderAt(
			"/pr/acme/api/87?commit=javascript:alert(1)&path=src%2Fa.ts&line=3",
		);
		await waitFor(() =>
			expect(router.state.resolvedLocation?.pathname).toBe(`/r/${ID}`),
		);
		expect(router.state.location.search).toEqual({});
	});

	it("another failure shows the error and stays", async () => {
		serve(() => json(500, { error: "git fetch failed" }));
		renderAt("/pr/acme/widget/7");
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"git fetch failed",
		);
	});
});
