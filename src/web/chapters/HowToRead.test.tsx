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
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileHold, PageChapter, SplitPage } from "../../shared/chapters";
import type { FileView, ReviewView, SessionInfo } from "../../shared/types";
import { reviewQuery, sessionQuery } from "../api";
import { parseFilesSearch } from "../files/landing";
import { GLOSSARY_KEY, type GlossaryAnswer } from "../glossary/api";
import { parseSearch, stringifySearch } from "../search";
import { HowToReadView } from "./HowToRead";
import { splitModel } from "./model";
import { chapter, file, ID, lines, split } from "./modelFixture";
import { phone } from "./testMedia";
import type { ChaptersState } from "./useChapters";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const C1 = ID("c1");
const C2 = ID("c2");
const S1 = ID("s1");
const S2 = ID("s2");
const HK = ID("hk");

/** a.ts: two clusters (lines 1 and 10); b.ts, c.ts, d.ts one each. */
function files(state: { a?: "reviewed"; b?: "reviewed"; all?: true } = {}) {
	const s = (k?: "reviewed") =>
		state.all || k ? ({ state: "reviewed" } as const) : {};
	return [
		file(0, "src/a.ts", [
			lines("a1", 1, 1, 1, 1, s(state.a)),
			lines("a2", 10, 1, 10, 1, s(state.a)),
		]),
		file(1, "src/b.ts", [lines("b1", 1, 1, 1, 1, s(state.b))]),
		file(2, "src/c.ts", [lines("c1", 1, 1, 1, 1, s())]),
		file(3, "src/d.ts", [lines("d1", 1, 1, 1, 1, s())]),
	];
}

const whole = (path: string): FileHold => ({
	path,
	old: [[0, 100]],
	new: [[0, 100]],
});

/** Chapter 1: a.ts; chapter 2 with two subchapters: b.ts and c.ts; Housekeeping: nothing; d.ts unplaced. */
function aSplit(extra: Partial<SplitPage> = {}): SplitPage {
	const chapters: PageChapter[] = [
		chapter(C1, [whole("src/a.ts")], { number: "1", title: "Alpha" }),
		chapter(C2, [], {
			number: "2",
			title: "Beta",
			chapters: [
				chapter(S1, [whole("src/b.ts")], { number: "2.1", title: "Bee" }),
				chapter(S2, [whole("src/c.ts")], { number: "2.2", title: "Sea" }),
			],
		}),
	];
	return {
		...split(chapters),
		at: Date.now() - 2 * 3600_000,
		overview: { text: "Read the **core** first.", by: "ai", patchset: 1 },
		flow: [
			{ step: "a request comes in", chapter: C1 },
			{ step: "the bee answers", chapter: S1 },
			{ step: "nothing holds this" },
		],
		...extra,
	};
}

const ready = (s: SplitPage, fs: FileView[]): ChaptersState => ({
	kind: "ready",
	model: splitModel(s, fs),
	splitting: false,
});

function show(state: ChaptersState, fs: FileView[] = files()) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, enabled: false } },
	});
	client.setQueryData(reviewQuery().queryKey, {
		files: fs,
	} as unknown as ReviewView);
	client.setQueryData(sessionQuery.queryKey, {
		patchsets: [{ number: 1, head: "1".repeat(40) }],
	} as unknown as SessionInfo);
	client.setQueryData(GLOSSARY_KEY, {
		entries: [],
	} as unknown as GlossaryAnswer);
	const root = createRootRoute({ component: () => <Outlet /> });
	const overview = createRoute({
		getParentRoute: () => root,
		path: "/r/$id",
		component: () => (
			<HowToReadView
				state={state}
				files={fs}
				commitOf={() => undefined}
				ignoreWs={false}
			/>
		),
	});
	const filesRoute = createRoute({
		getParentRoute: () => root,
		path: "/r/$id/files",
		validateSearch: parseFilesSearch,
		component: () => null,
	});
	const verdict = createRoute({
		getParentRoute: () => root,
		path: "/r/$id/verdict",
		component: () => null,
	});
	const router = createRouter({
		routeTree: root.addChildren([overview, filesRoute, verdict]),
		history: createMemoryHistory({ initialEntries: ["/r/RV1"] }),
		parseSearch,
		stringifySearch,
	});
	const view = render(
		<QueryClientProvider client={client}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
	return { router, container: view.container };
}

const section = () => screen.findByRole("region", { name: "How to read it" });
const chapterHref = (id: string) => `/r/RV1/files?chapter=${id}`;

describe("HowToReadView", () => {
	it("with a split: whose it is and how old, the overview, the flow, the rows and Start with chapter 1", async () => {
		show(ready(aSplit(), files()));
		const s = await section();
		const by = within(s).getByTestId("how-to-read-by");
		expect(by.textContent).toMatch(/^your agent · PS1 · 2 hours ago$/);
		expect(by.querySelector("time")).not.toBeNull();
		const overview = within(s).getByTestId("how-to-read-overview");
		// The agent's mark follows the text's `by`: once, on the overview.
		expect(
			within(s).getAllByRole("img", { name: "Written by your agent" }),
		).toHaveLength(1);
		expect(
			within(overview).getByRole("img", { name: "Written by your agent" }),
		).toBeTruthy();
		expect(overview.querySelector("strong")?.textContent).toBe("core");
		// The flow: in order, each with its chapter's number, opening it.
		const steps = within(s).getAllByTestId("how-to-read-step");
		expect(steps.map((e) => e.textContent)).toEqual([
			"a request comes in1",
			"the bee answers2.1",
			"nothing holds this",
		]);
		expect(
			within(s)
				.getByRole("link", { name: /a request comes in/ })
				.getAttribute("href"),
		).toBe(chapterHref(C1));
		expect(
			within(s)
				.getByRole("link", { name: /the bee answers/ })
				.getAttribute("href"),
		).toBe(chapterHref(S1));
		expect(
			within(s).queryByRole("link", { name: /nothing holds this/ }),
		).toBeNull();
		// The rows: chapters, subchapters and Unplaced (d.ts), each a link.
		const rows = within(s).getAllByTestId("how-to-read-row");
		expect(rows.map((r) => r.getAttribute("href"))).toEqual([
			chapterHref(C1),
			chapterHref(C2),
			chapterHref(S1),
			chapterHref(S2),
			chapterHref("unplaced"),
		]);
		expect(rows[0]?.textContent).toMatch(/^1Alpha/);
		expect(rows[2]?.textContent).toMatch(/^2\.1Bee/);
		const unplaced = rows[4] as HTMLElement;
		expect(unplaced.textContent).toMatch(/Unplaced/);
		expect(unplaced.textContent).toMatch(/2 lines/);
		expect(unplaced.className).toMatch(/text-warn/);
		const go = within(s).getByTestId("how-to-read-next");
		expect(go.textContent).toBe("Start with chapter 1");
		expect(go.getAttribute("href")).toBe(chapterHref(C1));
	});

	it("rows show their lines and progress in lines", async () => {
		show(ready(aSplit(), files({ a: "reviewed" })));
		const rows = await screen.findAllByTestId("how-to-read-row");
		expect(
			within(rows[0] as HTMLElement)
				.getByRole("progressbar")
				.getAttribute("aria-valuetext"),
		).toBe("100%");
		expect(
			within(rows[1] as HTMLElement)
				.getByRole("progressbar")
				.getAttribute("aria-valuetext"),
		).toBe("0%");
		expect(rows[0]?.textContent).toMatch(/\+2.*−2/);
	});

	it("a reviewer's split and text carry no agent mark", async () => {
		show(
			ready(
				aSplit({
					by: "human",
					overview: { text: "Mine.", by: "human", patchset: 1 },
				}),
				files(),
			),
		);
		const s = await section();
		expect(within(s).getByTestId("how-to-read-by").textContent).toMatch(
			/^you · PS1 · /,
		);
		expect(
			within(s).queryByRole("img", { name: "Written by your agent" }),
		).toBeNull();
	});

	it("later the button continues with the next chapter with something unread, by its number", async () => {
		show(ready(aSplit(), files({ a: "reviewed" })));
		const go = await screen.findByTestId("how-to-read-next");
		expect(go.textContent).toBe("Continue with 2");
		expect(go.getAttribute("href")).toBe(chapterHref(C2));
	});

	it("Housekeeping and Unplaced by name", async () => {
		const s = aSplit();
		s.chapters.push(
			chapter(HK, [whole("src/d.ts")], { title: "Tidy", housekeeping: true }),
		);
		show(
			ready(
				s,
				files({ a: "reviewed", b: "reviewed" }).map((f) =>
					f.path === "src/c.ts"
						? file(2, f.path, [lines("c1", 1, 1, 1, 1, { state: "reviewed" })])
						: f,
				),
			),
		);
		const go = await screen.findByTestId("how-to-read-next");
		expect(go.textContent).toBe("Continue with Tidy");
		expect(go.getAttribute("href")).toBe(chapterHref(HK));
		// No Unplaced row: every line is in a chapter.
		expect(screen.queryByText("Unplaced")).toBeNull();
	});

	it("with nothing left to read, it points to Final Verdict", async () => {
		show(ready(aSplit(), files({ all: true })));
		const go = await screen.findByTestId("how-to-read-next");
		expect(go.textContent).toBe("Final Verdict");
		expect(go.getAttribute("href")).toBe("/r/RV1/verdict");
	});

	it("HTML in the overview, a title and a step renders as text", async () => {
		const s = aSplit({
			overview: {
				text: "<img src=x onerror=alert(1)><b>bold</b>",
				by: "ai",
				patchset: 1,
			},
			flow: [{ step: "<script>alert(1)</script>", chapter: C1 }],
		});
		(s.chapters[0] as PageChapter).title = '<img src=x onerror="alert(1)">';
		const { container } = show(ready(s, files()));
		await section();
		expect(container.querySelector("img")).toBeNull();
		expect(container.querySelector("script")).toBeNull();
		expect(screen.getByText("<script>alert(1)</script>")).toBeTruthy();
		expect(screen.getByText('<img src=x onerror="alert(1)">')).toBeTruthy();
	});

	it("a long step and title wrap inside the section", async () => {
		const long = "x".repeat(200);
		show(ready(aSplit({ flow: [{ step: long, chapter: C1 }] }), files()));
		const step = await screen.findByTestId("how-to-read-step");
		expect(step.className).toMatch(/break-words|\[overflow-wrap:anywhere\]/);
	});

	it("on a phone the subchapters fold behind their chapter's row", async () => {
		phone();
		show(ready(aSplit(), files()));
		await section();
		expect(screen.getAllByTestId("how-to-read-row")).toHaveLength(3);
		const fold = screen.getByRole("button", {
			name: "Show 2 Beta's subchapters",
		});
		expect(fold.className).toMatch(/\bh-10\b/);
		expect(fold.getAttribute("aria-expanded")).toBe("false");
		await userEvent.click(fold);
		expect(screen.getAllByTestId("how-to-read-row")).toHaveLength(5);
		expect(fold.getAttribute("aria-expanded")).toBe("true");
	});

	it("while the split is on its way: the frame with skeletons, never no chapters, a 0 or a button", async () => {
		show({ kind: "loading", splitting: false });
		const s = await section();
		const busy = within(s).getByTestId("how-to-read-loading");
		expect(busy.getAttribute("aria-busy")).toBe("true");
		expect(busy.getAttribute("aria-label")).toBe("Loading chapters");
		expect(s.textContent).not.toMatch(/\b0\b|no chapters/i);
		expect(within(s).queryByRole("link")).toBeNull();
	});

	it("while the agent is splitting and nothing is stored: a spinner and a few words", async () => {
		show({ kind: "none", splitting: true });
		const s = await section();
		expect(
			within(s).getByRole("status", { name: "Your agent is splitting the PR" }),
		).toBeTruthy();
		expect(s.textContent).toMatch(/Your agent is splitting the PR/);
		expect(within(s).queryByRole("link")).toBeNull();
	});

	it("a failed read says so, with Retry", async () => {
		const retry = vi.fn();
		show({ kind: "failed", retry });
		const s = await section();
		expect(within(s).getByRole("alert").textContent).toMatch(
			/Couldn't read the chapters/,
		);
		expect(within(s).queryByTestId("how-to-read-loading")).toBeNull();
		await userEvent.click(within(s).getByRole("button", { name: "Retry" }));
		expect(retry).toHaveBeenCalledOnce();
	});

	it.each([
		["the switch off", { kind: "off" }],
		["no split", { kind: "none", splitting: false }],
		["the since view", { kind: "since" }],
	] as [string, ChaptersState][])("no section with %s", async (_, state) => {
		const { router, container } = show(state);
		await router.load();
		expect(container.querySelector("section")).toBeNull();
	});
});
