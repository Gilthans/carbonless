// @vitest-environment jsdom
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	Outlet,
	RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, render } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseFilesSearch } from "../files/landing";
import { parseSearch, stringifySearch } from "../search";
import { splitModel, UNPLACED } from "./model";
import { chapter, file, ID, lines, split } from "./modelFixture";
import { pageCards } from "./pageCards";
import type { SinceModel } from "./sinceModel";
import type { ChaptersState } from "./useChapters";
import {
	type PageChoice,
	shownChapter,
	usePage,
	withShownChapter,
} from "./usePage";

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

const A = ID("a");
const A1 = ID("a1");
const A2 = ID("a2");
const B = ID("b");

const FILES = [
	file(0, "src/a.ts", [lines("c1", 10, 2, 10, 3), lines("c2", 30, 0, 31, 2)]),
	file(1, "src/b.ts", [lines("c3", 5, 1, 5, 1)]),
	file(2, "src/c.ts", [lines("c4", 0, 0, 1, 2)]),
];
const chapterA = chapter(A, [], {
	chapters: [
		chapter(A1, [{ path: "src/a.ts", old: [[10, 12]], new: [[10, 13]] }]),
		chapter(A2, [{ path: "src/a.ts", new: [[31, 33]] }]),
	],
});
const chapterB = chapter(B, [
	{ path: "src/b.ts", old: [[5, 6]], new: [[5, 6]] },
]);
const ready = (chapters = [chapterA, chapterB]): ChaptersState => ({
	kind: "ready",
	model: splitModel(split(chapters), FILES),
	splitting: false,
});
const LOADING: ChaptersState = { kind: "loading", splitting: false };

/** What the probe renders with: the chapters state and whether the page shows. */
let props: { chapters: ChaptersState; active: boolean };
const listeners = new Set<() => void>();
const store = {
	subscribe: (l: () => void) => {
		listeners.add(l);
		return () => listeners.delete(l);
	},
	get: () => props,
};
function set(next: Partial<typeof props>) {
	act(() => {
		props = { ...props, ...next };
		for (const l of listeners) l();
	});
}

let choice: PageChoice;
let onRender: (() => void) | null = null;
/** Calls `f` after every render of the probe, until stopped. */
function watch(f: () => void) {
	onRender = f;
	return () => {
		onRender = null;
	};
}
function Probe() {
	const p = useSyncExternalStore(store.subscribe, store.get);
	choice = usePage(p.chapters, p.active);
	onRender?.();
	return null;
}

async function setup(url: string, chapters: ChaptersState, active = true) {
	props = { chapters, active };
	const root = createRootRoute({
		component: () => (
			<>
				<Probe />
				<Outlet />
			</>
		),
	});
	const review = createRoute({
		getParentRoute: () => root,
		path: "/r/$id",
		component: () => <Outlet />,
	});
	const files = createRoute({
		getParentRoute: () => review,
		path: "/files",
		validateSearch: parseFilesSearch,
		component: () => null,
	});
	const router = createRouter({
		routeTree: root.addChildren([review.addChildren([files])]),
		history: createMemoryHistory({ initialEntries: [url] }),
		parseSearch,
		stringifySearch,
	});
	render(<RouterProvider router={router} />);
	await settle();
	return router;
}

/** Lets the router's navigations resolve. */
const settle = () => act(async () => {});

type Router = Awaited<ReturnType<typeof setup>>;
/** The address's search, as the page reads it. */
const searchOf = (router: Router) =>
	parseFilesSearch(router.state.location.search as Record<string, unknown>);
const chapterIn = (router: Router) =>
	(router.state.location.search as Record<string, unknown>).chapter;

const page = () => ({
	page: choice.page,
	section: choice.section,
	gone: choice.gone,
});

describe("usePage", () => {
	it("no chapter in the address is All", async () => {
		await setup("/r/RV1/files", ready());
		expect(page()).toEqual({ page: null, section: null, gone: false });
	});

	it("a chapter's id opens its page, a subchapter's its chapter's page at that section, unplaced Unplaced", async () => {
		await setup(`/r/RV1/files?chapter=${A}`, ready());
		expect(page()).toEqual({ page: A, section: null, gone: false });
		await setup(`/r/RV1/files?chapter=${A2}`, ready());
		expect(page()).toEqual({ page: A, section: A2, gone: false });
		await setup(`/r/RV1/files?chapter=${UNPLACED}`, ready());
		expect(page()).toEqual({ page: UNPLACED, section: null, gone: false });
	});

	it("drops what the parse drops: an odd chapter is All, never gone", async () => {
		for (const bad of ["..%2Fx", A.toUpperCase(), "", "7"]) {
			await setup(`/r/RV1/files?chapter=${bad}`, ready());
			expect(page()).toEqual({ page: null, section: null, gone: false });
			cleanup();
		}
	});

	it("while the split is loading, a named chapter is neither All nor gone; then the split decides", async () => {
		const router = await setup(`/r/RV1/files?chapter=${A1}`, LOADING);
		expect(choice.page).not.toBeNull();
		expect(choice.gone).toBe(false);
		expect(chapterIn(router)).toBe(A1);
		set({ chapters: ready() });
		await settle();
		expect(page()).toEqual({ page: A, section: A1, gone: false });
		expect(chapterIn(router)).toBe(A1);
	});

	it("a chapter that is gone opens All with the hint for MISSING_HINT_MS, and the address drops it", async () => {
		const router = await setup(`/r/RV1/files?chapter=${A}&ps=2`, LOADING);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		set({ chapters: ready([chapterB]) });
		await settle();
		expect(page()).toEqual({ page: null, section: null, gone: true });
		expect(chapterIn(router)).toBeUndefined();
		expect(searchOf(router)).toEqual({ ps: 2 });
		act(() => vi.advanceTimersByTime(7_999));
		expect(choice.gone).toBe(true);
		act(() => vi.advanceTimersByTime(1));
		expect(page()).toEqual({ page: null, section: null, gone: false });
	});

	it("Unplaced with nothing unplaced is still Unplaced's page, never gone; the address keeps it", async () => {
		const all = chapter(B, [
			{
				path: "src/a.ts",
				old: [[10, 12]],
				new: [
					[10, 13],
					[31, 33],
				],
			},
			{ path: "src/b.ts", old: [[5, 6]], new: [[5, 6]] },
			{ path: "src/c.ts", new: [[1, 3]] },
		]);
		const router = await setup(
			`/r/RV1/files?chapter=${UNPLACED}`,
			ready([all]),
		);
		const model = splitModel(split([all]), FILES);
		expect(model.unplaced).toBeNull();
		expect(page()).toEqual({ page: UNPLACED, section: null, gone: false });
		expect(chapterIn(router)).toBe(UNPLACED);
		expect(pageCards(model, UNPLACED, FILES).cards).toEqual([]);
	});

	it("a pass through loading keeps a resolved subchapter's page and section (no reset, no second scroll)", async () => {
		const router = await setup(`/r/RV1/files?chapter=${A1}`, ready());
		act(() => choice.go(A, { section: A2 }));
		await settle();
		const seen: {
			page: string | null;
			section: string | null;
			gone: boolean;
		}[] = [];
		const stop = watch(() => seen.push(page()));
		set({ chapters: LOADING });
		await settle();
		set({ chapters: ready() });
		await settle();
		stop();
		expect(chapterIn(router)).toBe(A2);
		expect(seen.length).toBeGreaterThan(0);
		for (const s of seen) {
			expect(s).toEqual({ page: A, section: A2, gone: false });
		}
	});

	it("the gone hint ends once the address names a chapter that is there, and doesn't come back with All", async () => {
		const router = await setup(`/r/RV1/files?chapter=${A}`, LOADING);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		set({ chapters: ready([chapterB]) });
		await settle();
		expect(choice.gone).toBe(true);
		act(() => vi.advanceTimersByTime(1_000));
		await act(() =>
			router.navigate({
				to: "/r/$id/files",
				params: { id: "RV1" },
				search: { chapter: B },
			}),
		);
		expect(page()).toEqual({ page: B, section: null, gone: false });
		await act(() =>
			router.navigate({
				to: "/r/$id/files",
				params: { id: "RV1" },
				search: {},
			}),
		);
		expect(page()).toEqual({ page: null, section: null, gone: false });
	});

	it("going to the page already shown adds no history entry", async () => {
		const router = await setup(`/r/RV1/files?chapter=${A}`, ready());
		const before = router.history.length;
		act(() => choice.go(A));
		await settle();
		expect(router.history.length).toBe(before);
		act(() => choice.go(B));
		await settle();
		expect(router.history.length).toBe(before + 1);
	});

	it("with no split (removed in another tab, CAR-539) a named chapter is gone: All, the hint, and the address drops it; Unplaced too", async () => {
		for (const named of [A, UNPLACED]) {
			const router = await setup(`/r/RV1/files?chapter=${named}&ps=2`, ready());
			expect(choice.page).not.toBeNull();
			set({ chapters: { kind: "none", splitting: false } });
			await settle();
			expect(page()).toEqual({ page: null, section: null, gone: true });
			expect(chapterIn(router)).toBeUndefined();
			expect(searchOf(router)).toEqual({ ps: 2 });
			cleanup();
		}
	});

	it("the tab that removed the split went to All first: no hint", async () => {
		const router = await setup(`/r/RV1/files?chapter=${A}`, ready());
		act(() => choice.go(null, { replace: true }));
		await settle();
		set({ chapters: { kind: "none", splitting: false } });
		await settle();
		expect(page()).toEqual({ page: null, section: null, gone: false });
		expect(chapterIn(router)).toBeUndefined();
	});

	it("with the switch off or a failed read, the address keeps chapter and the page is All", async () => {
		for (const chapters of [
			{ kind: "off" },
			{ kind: "failed", retry: () => {} },
		] satisfies ChaptersState[]) {
			const router = await setup(`/r/RV1/files?chapter=${A}`, chapters);
			expect(page()).toEqual({ page: null, section: null, gone: false });
			expect(chapterIn(router)).toBe(A);
			cleanup();
		}
	});

	it("the since view keeps the address's chapter and shows it (CAR-538, call 6)", async () => {
		const since: ChaptersState = {
			...(ready() as Extract<ChaptersState, { kind: "ready" }>),
			since: {} as SinceModel,
			sinceAt: { from: 1, to: 2 },
		};
		const router = await setup(`/r/RV1/files?chapter=${A}&from=1&ps=2`, since);
		expect(choice.page).toBe(A);
		set({ chapters: ready() });
		await settle();
		expect(choice.page).toBe(A);
		expect(chapterIn(router)).toBe(A);
	});

	it("going to a page is a history entry: Back and Forward move between pages", async () => {
		const router = await setup(
			`/r/RV1/files?chapter=${A}&path=src%2Fa.ts`,
			ready(),
		);
		act(() => choice.go(B));
		await settle();
		expect(page()).toEqual({ page: B, section: null, gone: false });
		// Another page: the file read on the last one isn't named.
		expect(searchOf(router)).toEqual({ chapter: B });
		act(() => choice.go(A, { section: A2 }));
		await settle();
		expect(page()).toEqual({ page: A, section: A2, gone: false });
		expect(chapterIn(router)).toBe(A2);
		act(() => choice.go(null));
		await settle();
		expect(page()).toEqual({ page: null, section: null, gone: false });
		expect(chapterIn(router)).toBeUndefined();
		act(() => router.history.back());
		await settle();
		expect(page()).toEqual({ page: A, section: A2, gone: false });
		act(() => router.history.back());
		await settle();
		expect(choice.page).toBe(B);
		act(() => router.history.forward());
		await settle();
		expect(choice.section).toBe(A2);
	});

	it("go with a landing names the line to land on beside the page", async () => {
		const router = await setup(`/r/RV1/files?ps=2`, ready());
		act(() =>
			choice.go(B, { landing: { path: "src/b.ts", line: 5, side: "RIGHT" } }),
		);
		await settle();
		expect(searchOf(router)).toEqual({
			ps: 2,
			chapter: B,
			path: "src/b.ts",
			line: 5,
			side: "RIGHT",
		});
	});

	it("coming back to the Files tab returns to the chapter left", async () => {
		const router = await setup(`/r/RV1/files?chapter=${A1}&ps=2`, ready());
		set({ active: false });
		await act(() => router.navigate({ to: "/r/$id", params: { id: "RV1" } }));
		expect(chapterIn(router)).toBeUndefined();
		// Kept while away.
		expect(choice.page).toBe(A);
		await act(() =>
			router.navigate({ to: "/r/$id/files", params: { id: "RV1" } }),
		);
		set({ active: true });
		await settle();
		expect(chapterIn(router)).toBe(A1);
		expect(page()).toEqual({ page: A, section: A1, gone: false });
		// Back on All while showing: All stays.
		act(() => choice.go(null));
		await settle();
		expect(choice.page).toBeNull();
		set({ active: false });
		set({ active: true });
		await settle();
		expect(chapterIn(router)).toBeUndefined();
	});

	it("the switch is not a tab: turned on again it shows the address's page, never a chapter a link dropped meanwhile", async () => {
		// FilesPage's call: inactive while the switch is off.
		const router = await setup(`/r/RV1/files?chapter=${A}&ps=2`, ready());
		expect(choice.page).toBe(A);
		set({ chapters: { kind: "off" }, active: false });
		await settle();
		// A link followed with the switch off: it carries no chapter.
		await act(() =>
			router.navigate({
				to: "/r/$id/files",
				params: { id: "RV1" },
				search: { ps: 2 },
			}),
		);
		set({ chapters: ready(), active: true });
		await settle();
		expect(chapterIn(router)).toBeUndefined();
		expect(page()).toEqual({ page: null, section: null, gone: false });
		// The address naming it while off: the switch on shows it.
		set({ chapters: { kind: "off" }, active: false });
		await act(() =>
			router.navigate({
				to: "/r/$id/files",
				params: { id: "RV1" },
				search: { ps: 2, chapter: A },
			}),
		);
		set({ chapters: ready(), active: true });
		await settle();
		expect(page()).toEqual({ page: A, section: null, gone: false });
	});

	it("switching patch sets keeps the chapter (the comparison's write spreads the rest)", async () => {
		const router = await setup(`/r/RV1/files?chapter=${A}&ps=1`, ready());
		await act(() =>
			router.navigate({
				to: "/r/$id/files",
				params: { id: "RV1" },
				search: (prev: Record<string, unknown>) => ({ ...prev, ps: 2 }),
				replace: true,
			}),
		);
		expect(page()).toEqual({ page: A, section: null, gone: false });
		expect(chapterIn(router)).toBe(A);
	});
});

describe("shownChapter and withShownChapter", () => {
	const at = (search: Record<string, unknown>, pathname = "/r/RV1/files") => ({
		pathname,
		search,
	});
	const BAD = '"]<img src=x onerror=alert(1)>';

	it("is the chapter shown while the Files page's address names it; nothing elsewhere, for a bad one or none", () => {
		expect(shownChapter(at({ chapter: A2 }), A2)).toBe(A2);
		expect(shownChapter(at({ chapter: A2 }, "/r/RV1/files/"), A2)).toBe(A2);
		expect(shownChapter(at({ chapter: A2 }, "/r/RV1/threads"), A2)).toBe(
			undefined,
		);
		expect(shownChapter(at({ chapter: A2 }, "/r/RV1"), A2)).toBe(undefined);
		expect(shownChapter(at({ chapter: BAD }), BAD)).toBe(undefined);
		expect(shownChapter(at({}), A)).toBe(undefined);
		expect(shownChapter(at({ search: "x" }), null)).toBe(undefined);
		// The address names a chapter the page doesn't show (the switch off).
		expect(shownChapter(at({ chapter: A }), null)).toBe(undefined);
		expect(shownChapter(at({ chapter: A }), B)).toBe(undefined);
	});

	it("withShownChapter adds the shown chapter, and keeps one the search names", () => {
		const here = at({ chapter: A });
		expect(withShownChapter({ path: "src/a.ts" }, here, A)).toEqual({
			path: "src/a.ts",
			chapter: A,
		});
		expect(withShownChapter({ path: "src/a.ts", chapter: B }, here, A)).toEqual(
			{ path: "src/a.ts", chapter: B },
		);
		expect(withShownChapter({ path: "src/a.ts" }, undefined, A)).toEqual({
			path: "src/a.ts",
		});
		expect(withShownChapter({ path: "src/a.ts" }, here, null)).toEqual({
			path: "src/a.ts",
		});
		expect(
			withShownChapter({ path: "src/a.ts" }, at({ chapter: BAD }), BAD),
		).toEqual({ path: "src/a.ts" });
	});

	it("usePage publishes the page shown: a section's id, none on All, with the switch off or while the page doesn't show", async () => {
		const router = await setup(`/r/RV1/files?chapter=${A2}`, ready());
		expect(shownChapter(router.state.location)).toBe(A2);
		set({ active: false });
		expect(shownChapter(router.state.location)).toBe(undefined);
		cleanup();
		// The switch off: the page isn't active for chapters (FilesPage).
		const off = await setup(`/r/RV1/files?chapter=${A}`, ready(), false);
		expect(shownChapter(off.state.location)).toBe(undefined);
		cleanup();
		const all = await setup("/r/RV1/files", ready());
		expect(shownChapter(all.state.location)).toBe(undefined);
	});
});
