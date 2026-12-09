// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	fireEvent,
	render,
	renderHook,
	screen,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { quietFor } from "../../../../test/sleep";
import type { GlossaryEntry } from "../../../shared/glossary";
import type {
	FileHunks,
	FileView,
	PrOverview,
	ReviewView,
	SessionInfo,
} from "../../../shared/types";
import {
	overviewQuery,
	rereviewQuery,
	resetRereviewRuns,
	reviewQuery,
	sessionQuery,
} from "../../api";
import { GLOSSARY_KEY, type GlossaryAnswer } from "../api";
import { closeGlossary, openGlossary } from "../drawerStore";
import { usePublishUsedInSource, useUsedInSource } from "./source";
import { UsedInCount, UsedInSection, usedInAsked } from "./UsedIn";

const ENTITY: GlossaryEntry = {
	id: "01jgl000000000000000000001",
	term: "Entity",
	synonyms: [],
	definition: "One record.",
	by: "human",
	books: [],
};

const file = (index: number, path: string): FileView => ({
	index,
	path,
	status: "modified",
	binary: false,
	submodule: false,
	additions: 1,
	deletions: 0,
	done: false,
	reviewed: false,
	crossedOff: false,
	clusters: [],
});

const hunks = (text: string): FileHunks => ({
	newLineCount: 3,
	hunks: [
		{
			oldStart: 1,
			oldCount: 0,
			newStart: 1,
			newCount: 1,
			lines: [{ kind: "add", newNo: 1, text }],
		},
	],
});

/** No patch set yet: Files changed opens on the full diff. */
const SESSION = {
	snapshotHead: "h".repeat(40),
	patchsets: [],
} as unknown as SessionInfo;

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	resetRereviewRuns();
});

interface Asked {
	revision: string;
	indexes: number[];
	from: string | null;
	/** Answers with each file's line or hunks (`lines`), or with `status`. */
	answer: (
		lines: Record<number, string | FileHunks>,
		status?: number,
	) => Promise<void>;
}

/** The hunks batches asked, each held until answered. */
function stubHunks() {
	const asked: Asked[] = [];
	const fetch = vi.fn(
		(url: string) =>
			new Promise<Response>((resolve) => {
				if (!url.includes("/files/hunks")) return;
				const params = new URL(url, "http://x").searchParams;
				const indexes = (params.get("indexes") ?? "").split(",").map(Number);
				asked.push({
					revision: params.get("revision") ?? "",
					indexes,
					from: params.get("from"),
					answer: async (lines, status = 200) => {
						await act(async () => {
							resolve(
								status === 200
									? new Response(
											JSON.stringify({
												files: indexes.map((index) => ({
													index,
													hunks: ((l) =>
														typeof l === "object" ? l : hunks(l ?? ""))(
														lines[index],
													),
												})),
											}),
										)
									: new Response("{}", { status }),
							);
						});
					},
				});
			}),
	);
	vi.stubGlobal("fetch", fetch);
	const next = async (n = 1): Promise<Asked> => {
		await vi.waitFor(() => expect(asked.length).toBeGreaterThanOrEqual(n));
		return asked[n - 1] as Asked;
	};
	return { fetch, asked, next };
}

function clientWith(
	files: FileView[],
	opts: { session?: SessionInfo; entries?: GlossaryEntry[] } = {},
) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, retryOnMount: false } },
	});
	client.setQueryData(overviewQuery.queryKey, { writes: "on" } as PrOverview);
	client.setQueryData<GlossaryAnswer>(GLOSSARY_KEY, {
		entries: opts.entries ?? [ENTITY],
		revision: "g1",
	});
	client.setQueryData(sessionQuery.queryKey, opts.session ?? SESSION);
	client.setQueryData(reviewQuery().queryKey, {
		revision: "r1",
		files,
	} as unknown as ReviewView);
	return client;
}

function show(client: QueryClient, ui: ReactNode) {
	return render(
		<QueryClientProvider client={client}>{ui}</QueryClientProvider>,
	);
}

const section = () => <UsedInSection id={ENTITY.id} />;

/** A file's group in Used in. */
const fileBox = (path: string) =>
	screen
		.getAllByTestId("used-in-file")
		.find((f) => f.getAttribute("data-path") === path) as HTMLElement;
const toggleOf = (path: string) =>
	fileBox(path).querySelector(
		'[data-testid="used-in-file-toggle"]',
	) as HTMLElement;
const headerOf = (path: string) =>
	fileBox(path).querySelector(
		'[data-testid="used-in-file-header"]',
	) as HTMLElement;
const openFile = (path: string) => fireEvent.click(toggleOf(path));
const rowsIn = (path: string) =>
	fileBox(path).querySelectorAll('[data-testid="used-in-row"]');
const count = () => <UsedInCount id={ENTITY.id} onOpen={() => {}} />;

describe("UsedInSection", () => {
	it("while the hunks load: Searching…, busy, never a count or 'Not in this diff'; then the places", async () => {
		const gh = stubHunks();
		show(clientWith([file(0, "a.ts")]), section());
		const box = screen.getByTestId("glossary-used-in");
		expect(box).toHaveAttribute("aria-busy", "true");
		expect(screen.getByTestId("used-in-searching")).toHaveTextContent(
			"Searching…",
		);
		expect(screen.queryByTestId("used-in-none")).toBeNull();
		expect(screen.queryByTestId("used-in-summary")).toBeNull();
		await (await gh.next()).answer({ 0: "const e = new Entity()" });
		await vi.waitFor(() =>
			expect(screen.getByTestId("used-in-summary")).toHaveTextContent(
				"1 place · 1 file",
			),
		);
		expect(box).not.toHaveAttribute("aria-busy");
		expect(screen.queryByTestId("used-in-searching")).toBeNull();
		openFile("a.ts");
		expect(screen.getByTestId("used-in-row")).toHaveTextContent(
			"1+addedconst e = new Entity()",
		);
	});

	it("files start closed: a header with its path and count, no rows; opening one shows its rows, closing hides them", async () => {
		const gh = stubHunks();
		show(clientWith([file(0, "a.ts"), file(1, "b.ts")]), section());
		await (await gh.next()).answer({ 0: "an Entity", 1: "the Entity" });
		await vi.waitFor(() => screen.getByTestId("used-in-summary"));
		for (const path of ["a.ts", "b.ts"]) {
			expect(toggleOf(path)).toHaveAttribute("aria-expanded", "false");
			expect(toggleOf(path)).toHaveAccessibleName(`${path} 1 place`);
			expect(headerOf(path)).toHaveTextContent(`${path}1`);
			expect(rowsIn(path)).toHaveLength(0);
		}
		expect(screen.getByTestId("used-in-summary")).toHaveTextContent(
			"2 places · 2 files",
		);
		openFile("a.ts");
		expect(toggleOf("a.ts")).toHaveAttribute("aria-expanded", "true");
		expect(rowsIn("a.ts")).toHaveLength(1);
		expect(rowsIn("b.ts")).toHaveLength(0);
		// The open file's toggle names its list.
		const list = toggleOf("a.ts").getAttribute("aria-controls");
		expect(list && document.getElementById(list)).toContainElement(
			rowsIn("a.ts")[0] as HTMLElement,
		);
		openFile("a.ts");
		expect(toggleOf("a.ts")).toHaveAttribute("aria-expanded", "false");
		expect(rowsIn("a.ts")).toHaveLength(0);
	});

	it("a file's header toggles on a click anywhere on it (its path too); its chevron toggles once", async () => {
		const gh = stubHunks();
		show(clientWith([file(0, "src/deep/a.ts")]), section());
		await (await gh.next()).answer({ 0: "an Entity" });
		await vi.waitFor(() => screen.getByTestId("used-in-summary"));
		const path = "src/deep/a.ts";
		const scroller = fileBox(path).querySelector(
			'[data-testid="used-in-file-path"]',
		) as HTMLElement;
		expect(scroller).toHaveTextContent(path);
		expect(scroller).toHaveAccessibleName(`Path: ${path}`);
		fireEvent.click(scroller);
		expect(toggleOf(path)).toHaveAttribute("aria-expanded", "true");
		fireEvent.click(headerOf(path));
		expect(toggleOf(path)).toHaveAttribute("aria-expanded", "false");
		// The chevron's click doesn't reach the header too (no double flip).
		fireEvent.click(toggleOf(path));
		expect(toggleOf(path)).toHaveAttribute("aria-expanded", "true");
		expect(rowsIn(path)).toHaveLength(1);
	});

	it("a mouse drag that selects the path, or a mouse that moved, doesn't toggle the file; a touch's tap always does", async () => {
		const gh = stubHunks();
		show(clientWith([file(0, "src/deep/a.ts")]), section());
		await (await gh.next()).answer({ 0: "an Entity" });
		await vi.waitFor(() => screen.getByTestId("used-in-summary"));
		const path = "src/deep/a.ts";
		const scroller = fileBox(path).querySelector(
			'[data-testid="used-in-file-path"]',
		) as HTMLElement;
		const down = (pointerType: string, clientX = 10, clientY = 10) =>
			fireEvent.pointerDown(scroller, { pointerType, clientX, clientY });
		const selection = window.getSelection() as Selection;
		const select = () => {
			const range = document.createRange();
			range.selectNodeContents(scroller);
			selection.removeAllRanges();
			selection.addRange(range);
		};
		const expanded = (open: boolean) =>
			expect(toggleOf(path)).toHaveAttribute("aria-expanded", String(open));
		// A mouse selecting the path to copy it: the mouseup's click toggles nothing.
		select();
		down("mouse");
		fireEvent.click(scroller, { clientX: 10, clientY: 10 });
		expanded(false);
		selection.removeAllRanges();
		// A mouse that moved past the slop: no toggle; one that stayed: toggles.
		down("mouse");
		fireEvent.click(scroller, { clientX: 30, clientY: 10 });
		expanded(false);
		down("mouse");
		fireEvent.click(scroller, { clientX: 12, clientY: 11 });
		expanded(true);
		// A touch's click is a tap (the platform drops a pan's): it toggles even
		// with its point moved (touch adjustment) or a long press's selection.
		select();
		down("touch");
		fireEvent.click(scroller, { clientX: 30, clientY: 10 });
		expanded(false);
		selection.removeAllRanges();
		// A mouse down that a touch pan's cancel follows: forgotten, not stale.
		down("mouse");
		fireEvent.pointerCancel(scroller);
		fireEvent.click(scroller, { clientX: 30, clientY: 10 });
		expanded(true);
	});

	it("Open all opens every file and turns to Close all; Close all closes them; one file closed again: Open all", async () => {
		const gh = stubHunks();
		show(clientWith([file(0, "a.ts"), file(1, "b.ts")]), section());
		await (await gh.next()).answer({ 0: "an Entity", 1: "the Entity" });
		await vi.waitFor(() => screen.getByTestId("used-in-summary"));
		fireEvent.click(screen.getByRole("button", { name: "Open all" }));
		expect(rowsIn("a.ts")).toHaveLength(1);
		expect(rowsIn("b.ts")).toHaveLength(1);
		const close = screen.getByRole("button", { name: "Close all" });
		expect(close).toBe(screen.getByTestId("used-in-open-all"));
		fireEvent.click(close);
		expect(rowsIn("a.ts")).toHaveLength(0);
		expect(rowsIn("b.ts")).toHaveLength(0);
		// Each open by hand: all open, so Close all.
		openFile("a.ts");
		expect(screen.getByTestId("used-in-open-all")).toHaveAccessibleName(
			"Open all",
		);
		openFile("b.ts");
		expect(screen.getByTestId("used-in-open-all")).toHaveAccessibleName(
			"Close all",
		);
		openFile("b.ts");
		expect(screen.getByTestId("used-in-open-all")).toHaveAccessibleName(
			"Open all",
		);
	});

	it("no files with places: no Open all", async () => {
		const gh = stubHunks();
		show(clientWith([file(0, "a.ts")]), section());
		expect(screen.queryByTestId("used-in-open-all")).toBeNull();
		await (await gh.next()).answer({ 0: "nothing" });
		await screen.findByTestId("used-in-none");
		expect(screen.queryByTestId("used-in-open-all")).toBeNull();
	});

	it("another entry's pane starts with every file closed", async () => {
		const other: GlossaryEntry = {
			...ENTITY,
			id: "01jgl000000000000000000009",
			term: "Thing",
		};
		const gh = stubHunks();
		const client = clientWith([file(0, "a.ts")], {
			entries: [ENTITY, other],
		});
		const view = show(client, section());
		await (await gh.next()).answer({ 0: "an Entity and a Thing" });
		await vi.waitFor(() => screen.getByTestId("used-in-summary"));
		fireEvent.click(screen.getByRole("button", { name: "Open all" }));
		expect(rowsIn("a.ts")).toHaveLength(1);
		view.rerender(
			<QueryClientProvider client={client}>
				<UsedInSection id={other.id} />
			</QueryClientProvider>,
		);
		await vi.waitFor(() => screen.getByTestId("used-in-summary"));
		expect(toggleOf("a.ts")).toHaveAttribute("aria-expanded", "false");
		expect(rowsIn("a.ts")).toHaveLength(0);
	});

	it("a file's count reads as places", async () => {
		const gh = stubHunks();
		show(clientWith([file(0, "a.ts")]), section());
		await (await gh.next()).answer({
			0: {
				newLineCount: 2,
				hunks: [
					{
						oldStart: 1,
						oldCount: 0,
						newStart: 1,
						newCount: 2,
						lines: [
							{ kind: "add", newNo: 1, text: "an Entity" },
							{ kind: "add", newNo: 2, text: "the Entity" },
						],
					},
				],
			},
		});
		await vi.waitFor(() => screen.getByTestId("used-in-summary"));
		expect(toggleOf("a.ts")).toHaveAccessibleName("a.ts 2 places");
	});

	it("another entry's file at the same place never comes expanded past +N more", async () => {
		const other: GlossaryEntry = {
			...ENTITY,
			id: "01jgl000000000000000000009",
			term: "Thing",
		};
		const many = (n: number): FileHunks => ({
			newLineCount: n,
			hunks: [
				{
					oldStart: 1,
					oldCount: 0,
					newStart: 1,
					newCount: n,
					lines: Array.from({ length: n }, (_, i) => ({
						kind: "add" as const,
						newNo: i + 1,
						text: `an Entity and a Thing ${i}`,
					})),
				},
			],
		});
		const gh = stubHunks();
		const client = clientWith([file(0, "a.ts")], {
			entries: [ENTITY, other],
		});
		const view = show(client, section());
		await (await gh.next()).answer({ 0: many(7) });
		await vi.waitFor(() => screen.getByTestId("used-in-summary"));
		openFile("a.ts");
		fireEvent.click(screen.getByTestId("used-in-more"));
		expect(rowsIn("a.ts")).toHaveLength(7);
		view.rerender(
			<QueryClientProvider client={client}>
				<UsedInSection id={other.id} />
			</QueryClientProvider>,
		);
		await vi.waitFor(() => screen.getByTestId("used-in-summary"));
		openFile("a.ts");
		expect(rowsIn("a.ts")).toHaveLength(5);
		expect(screen.getByTestId("used-in-more")).toHaveTextContent("+2 more");
	});

	it("after a refresh, another file at an open file's index comes closed", async () => {
		const gh = stubHunks();
		const client = clientWith([file(0, "a.ts")]);
		show(client, section());
		await (await gh.next()).answer({ 0: "an Entity" });
		await vi.waitFor(() => screen.getByTestId("used-in-summary"));
		openFile("a.ts");
		expect(rowsIn("a.ts")).toHaveLength(1);
		// A new head: index 0 is now another file.
		act(() => {
			client.setQueryData(reviewQuery().queryKey, {
				revision: "r2",
				files: [file(0, "c.ts")],
			} as unknown as ReviewView);
		});
		await (await gh.next(2)).answer({ 0: "the Entity" });
		await vi.waitFor(() => expect(fileBox("c.ts")).toBeTruthy());
		expect(toggleOf("c.ts")).toHaveAttribute("aria-expanded", "false");
		expect(rowsIn("c.ts")).toHaveLength(0);
	});

	it("each row says its line's kind: added, removed, context", async () => {
		const gh = stubHunks();
		show(clientWith([file(0, "a.ts")]), section());
		await (await gh.next()).answer({
			0: {
				newLineCount: 3,
				hunks: [
					{
						oldStart: 1,
						oldCount: 2,
						newStart: 1,
						newCount: 2,
						lines: [
							{ kind: "context", oldNo: 1, newNo: 1, text: "kept Entity" },
							{ kind: "del", oldNo: 2, text: "old Entity" },
							{ kind: "add", newNo: 2, text: "new Entity" },
						],
					},
				],
			},
		});
		await vi.waitFor(() =>
			expect(screen.getByTestId("used-in-summary")).toHaveTextContent(
				"3 places",
			),
		);
		openFile("a.ts");
		const rows = [...rowsIn("a.ts")] as HTMLElement[];
		expect(rows.map((r) => r.getAttribute("data-kind"))).toEqual([
			"context",
			"del",
			"add",
		]);
		expect(rows[0]).toHaveClass("bg-code");
		expect(rows[1]).toHaveClass("bg-del");
		expect(rows[2]).toHaveClass("bg-add");
		expect(rows[1]).toHaveTextContent("removed");
		expect(rows[2]).toHaveTextContent("added");
	});

	it("the heading is Used in between two hidden flourishes, while loading and once answered", async () => {
		const gh = stubHunks();
		show(clientWith([file(0, "a.ts")]), section());
		const heading = () => screen.getByRole("heading", { name: "Used in" });
		const flourishes = () =>
			heading().querySelectorAll('[data-testid="flourish"]');
		// The loading frame carries the same heading: nothing moves on the answer.
		expect(screen.getByTestId("glossary-used-in")).toHaveAttribute(
			"aria-busy",
			"true",
		);
		expect(flourishes()).toHaveLength(2);
		for (const f of flourishes())
			expect(f).toHaveAttribute("aria-hidden", "true");
		expect(screen.getByTestId("glossary-used-in")).toHaveAccessibleName(
			"Used in",
		);
		await (await gh.next()).answer({ 0: "const e = new Entity()" });
		await vi.waitFor(() => screen.getByTestId("used-in-summary"));
		expect(flourishes()).toHaveLength(2);
		expect(heading()).toHaveTextContent(/^Used in$/);
	});

	it("once every file is searched with none: Not in this diff", async () => {
		const gh = stubHunks();
		show(clientWith([file(0, "a.ts")]), section());
		expect(screen.queryByTestId("used-in-none")).toBeNull();
		await (await gh.next()).answer({ 0: "nothing here" });
		await vi.waitFor(() =>
			expect(screen.getByTestId("used-in-none")).toHaveTextContent(
				"Not in this diff",
			),
		);
	});

	it("a line or path with markup is text, never HTML", async () => {
		const gh = stubHunks();
		show(clientWith([file(0, '<img src=x onerror="alert(1)">.ts')]), section());
		await (await gh.next()).answer({ 0: '<b onclick="x">Entity</b>' });
		await vi.waitFor(() => screen.getByTestId("used-in-file-toggle"));
		fireEvent.click(screen.getByTestId("used-in-file-toggle"));
		expect(document.querySelector("img")).toBeNull();
		expect(document.querySelector("b")).toBeNull();
		expect(screen.getByTestId("used-in-row")).toHaveTextContent(
			'<b onclick="x">Entity</b>',
		);
		expect(screen.getByTestId("used-in-file")).toHaveAttribute(
			"data-path",
			'<img src=x onerror="alert(1)">.ts',
		);
	});

	it("a file that couldn't be searched: its error and Retry, never 'Not in this diff' or a count; Retry asks again", async () => {
		const gh = stubHunks();
		show(clientWith([file(0, "a.ts")]), section());
		await (await gh.next()).answer({}, 500);
		const failed = await screen.findByTestId("used-in-failed");
		expect(failed).toHaveTextContent("1 file couldn't be searched · Retry");
		expect(screen.queryByTestId("used-in-none")).toBeNull();
		expect(screen.queryByTestId("used-in-summary")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: /Retry/ }));
		await (await gh.next(2)).answer({ 0: "an Entity" });
		await vi.waitFor(() =>
			expect(screen.getByTestId("used-in-summary")).toHaveTextContent(
				"1 place · 1 file",
			),
		);
		expect(screen.queryByTestId("used-in-failed")).toBeNull();
	});

	it("live: a synonym added, a longer entry taking the words, a new revision searched afresh (never its old count)", async () => {
		const gh = stubHunks();
		const client = clientWith([file(0, "a.ts"), file(1, "b.ts")]);
		show(client, section());
		await (await gh.next()).answer({ 0: "an Entity", 1: "the record" });
		await vi.waitFor(() =>
			expect(screen.getByTestId("used-in-summary")).toHaveTextContent(
				"1 place · 1 file",
			),
		);
		// A synonym: b.ts's line counts too.
		act(() => {
			client.setQueryData<GlossaryAnswer>(GLOSSARY_KEY, {
				entries: [{ ...ENTITY, synonyms: ["record"] }],
				revision: "g2",
			});
		});
		await vi.waitFor(() =>
			expect(screen.getByTestId("used-in-summary")).toHaveTextContent(
				"2 places · 2 files",
			),
		);
		// A longer entry takes the words: "the record" is its, not Entity's.
		act(() => {
			client.setQueryData<GlossaryAnswer>(GLOSSARY_KEY, {
				entries: [
					{ ...ENTITY, synonyms: ["record"] },
					{
						id: "01jgl000000000000000000002",
						term: "the record",
						synonyms: [],
						definition: "",
						by: "human",
						books: [],
					},
				],
				revision: "g3",
			});
		});
		await vi.waitFor(() =>
			expect(screen.getByTestId("used-in-summary")).toHaveTextContent(
				"1 place · 1 file",
			),
		);
		// A new head: searched again, its batch held: Searching…, not the old count.
		act(() => {
			client.setQueryData(reviewQuery().queryKey, {
				revision: "r2",
				files: [file(0, "a.ts"), file(1, "b.ts")],
			} as unknown as ReviewView);
		});
		await vi.waitFor(() =>
			expect(screen.getByTestId("used-in-searching")).toBeInTheDocument(),
		);
		expect(screen.queryByTestId("used-in-summary")).toBeNull();
		const again = await gh.next(2);
		expect(again.revision).toBe("r2");
		await again.answer({ 0: "Entity and Entity", 1: "an Entity" });
		await vi.waitFor(() =>
			expect(screen.getByTestId("used-in-summary")).toHaveTextContent(
				"2 places · 2 files",
			),
		);
	});

	it("before Files changed was opened: the comparison it opens on, the since view of the previous patch set", async () => {
		const gh = stubHunks();
		const session = {
			snapshotHead: "b".repeat(40),
			patchsets: [
				{ number: 1, head: "a".repeat(40), revision: "p1" },
				{ number: 2, head: "b".repeat(40), revision: "r1" },
			],
		} as unknown as SessionInfo;
		const client = clientWith([file(0, "a.ts")], { session });
		client.setQueryData(rereviewQuery(1, { patchset: 2 }).queryKey, {
			files: [],
		} as never);
		show(client, section());
		const asked = await gh.next();
		expect(asked.revision).toBe("r1");
		expect(asked.from).toBe("1");
	});

	it("before the session is in, nothing is searched: the comparison is its to say", async () => {
		const gh = stubHunks();
		const client = clientWith([file(0, "a.ts")]);
		client.removeQueries({ queryKey: sessionQuery.queryKey });
		client.setQueryData(["hunks", "r1", 0, null], hunks("an Entity"));
		show(client, section());
		expect(screen.getByTestId("used-in-searching")).toBeInTheDocument();
		expect(screen.queryByTestId("used-in-summary")).toBeNull();
		expect(gh.asked).toHaveLength(0);
		// The session: one patch set, the full diff: searched (cached, at once).
		act(() => {
			client.setQueryData(sessionQuery.queryKey, SESSION);
		});
		await vi.waitFor(() =>
			expect(screen.getByTestId("used-in-summary")).toHaveTextContent(
				"1 place · 1 file",
			),
		);
	});

	it("the since view: nothing final until its answer says which files are gone, then those too", async () => {
		const gh = stubHunks();
		const session = {
			snapshotHead: "b".repeat(40),
			patchsets: [
				{ number: 1, head: "a".repeat(40), revision: "p1" },
				{ number: 2, head: "b".repeat(40), revision: "r1" },
			],
		} as unknown as SessionInfo;
		const client = clientWith([file(0, "a.ts")], { session });
		// The since view's hunks are in already: only the answer is held.
		client.setQueryData(["hunks", "r1", 0, 1], hunks("nothing"));
		show(client, section());
		await act(() => quietFor(20, "a search done before the since answer"));
		expect(screen.getByTestId("used-in-searching")).toBeInTheDocument();
		expect(screen.queryByTestId("used-in-none")).toBeNull();
		expect(gh.asked).toHaveLength(0);
		// The answer: file 4 is gone, with the term.
		act(() => {
			client.setQueryData(rereviewQuery(1, { patchset: 2 }).queryKey, {
				files: [
					{
						index: 4,
						path: "gone.ts",
						clusters: [{ kind: "gone" }],
						pieces: [],
					},
				],
			} as never);
		});
		const asked = await gh.next();
		expect(asked.indexes).toEqual([4]);
		await asked.answer({ 4: "an Entity" });
		await vi.waitFor(() =>
			expect(screen.getByTestId("used-in-summary")).toHaveTextContent(
				"1 place · 1 file",
			),
		);
		expect(screen.getByTestId("used-in-file")).toHaveAttribute(
			"data-gone",
			"true",
		);
	});

	it("the since view whose answer failed stays searched while it is asked again, never back to Searching… (CAR-504)", async () => {
		const gh = stubHunks();
		const hunksFetch = gh.fetch;
		let rereviewAsks = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn((url: string) => {
				if (!url.includes("/rereview")) return hunksFetch(url);
				rereviewAsks++;
				// The first ask fails (no data yet); the next one is held.
				return rereviewAsks === 1
					? Promise.resolve(
							new Response(JSON.stringify({ error: "down" }), {
								status: 500,
							}),
						)
					: new Promise<Response>(() => {});
			}),
		);
		const session = {
			snapshotHead: "b".repeat(40),
			patchsets: [
				{ number: 1, head: "a".repeat(40), revision: "p1" },
				{ number: 2, head: "b".repeat(40), revision: "r1" },
			],
		} as unknown as SessionInfo;
		const client = clientWith([file(0, "a.ts")], { session });
		client.setQueryData(["hunks", "r1", 0, 1], hunks("an Entity"));
		show(client, section());
		await vi.waitFor(() =>
			expect(screen.getByTestId("used-in-summary")).toHaveTextContent(
				"1 place · 1 file",
			),
		);
		// Asked again, the ask out: still searched, the failure standing.
		act(() => {
			void client.refetchQueries({
				queryKey: rereviewQuery(1, { patchset: 2 }).queryKey,
			});
		});
		await vi.waitFor(() => expect(rereviewAsks).toBe(2));
		await act(() => quietFor(20, "the source going back to pending"));
		expect(screen.queryByTestId("used-in-searching")).toBeNull();
		expect(screen.getByTestId("used-in-summary")).toHaveTextContent(
			"1 place · 1 file",
		);
	});

	it("while Files changed has no answer for its comparison: Searching…, never the full diff's count", async () => {
		const gh = stubHunks();
		const client = clientWith([file(0, "a.ts")]);
		// The full diff's hunks are in: the fallback would be done at once.
		client.setQueryData(["hunks", "r1", 0, null], hunks("an Entity"));
		function Page() {
			usePublishUsedInSource({
				revision: undefined,
				files: undefined,
				gone: [],
				from: undefined,
				onStale: async () => undefined,
			});
			return null;
		}
		show(
			client,
			<>
				<Page />
				{section()}
			</>,
		);
		expect(screen.getByTestId("used-in-searching")).toBeInTheDocument();
		expect(screen.queryByTestId("used-in-summary")).toBeNull();
		expect(gh.asked).toHaveLength(0);
	});

	it("the review can't be read: an error, not Searching… forever", async () => {
		stubHunks();
		const client = clientWith([file(0, "a.ts")]);
		client.removeQueries({ queryKey: reviewQuery().queryKey });
		await client
			.fetchQuery({
				...reviewQuery(),
				queryFn: () => Promise.reject(new Error("gone")),
			})
			.catch(() => {});
		show(client, section());
		expect(await screen.findByTestId("used-in-error")).toHaveTextContent(
			"Couldn't read the review",
		);
		expect(screen.queryByTestId("used-in-searching")).toBeNull();
	});

	it("the card and the pane share one prefetch: each file asked once", async () => {
		const gh = stubHunks();
		show(
			clientWith([file(0, "a.ts")]),
			<>
				{count()}
				{section()}
			</>,
		);
		await (await gh.next()).answer({ 0: "Entity" });
		await screen.findByTestId("glossary-card-uses");
		expect(gh.asked).toHaveLength(1);
	});
});

describe("useUsedInSource", () => {
	it("a mark (new files array, same files) keeps the files searched", () => {
		const client = clientWith([]);
		const a = [file(0, "a.ts"), file(1, "b.ts")];
		const { result, rerender } = renderHook(
			({ files }: { files: FileView[] }) => {
				usePublishUsedInSource({
					revision: "r1",
					files,
					gone: [],
					from: undefined,
					onStale: ON_STALE,
				});
				return useUsedInSource();
			},
			{
				initialProps: { files: a },
				wrapper: ({ children }) => (
					<QueryClientProvider client={client}>{children}</QueryClientProvider>
				),
			},
		);
		const before = result.current;
		expect(before.status).toBe("ready");
		rerender({ files: a.map((f) => ({ ...f, done: true })) });
		const after = result.current;
		expect(after.status === "ready" && before.status === "ready").toBe(true);
		if (after.status === "ready" && before.status === "ready")
			expect(after.files).toBe(before.files);
	});
});
const ON_STALE = async () => undefined;

describe("UsedInCount", () => {
	it("its request to show Used in waits for the pane, however late it mounts, and goes when the panel shows another pane", async () => {
		const gh = stubHunks();
		const client = clientWith([file(0, "a.ts")]);
		const open = () => openGlossary({ kind: "entry", id: ENTITY.id });
		const view = show(client, <UsedInCount id={ENTITY.id} onOpen={open} />);
		await (await gh.next()).answer({ 0: "Entity" });
		fireEvent.click(await screen.findByTestId("glossary-card-uses"));
		// A later turn: still asked.
		await act(() => quietFor(20, "the request dropped after the click"));
		expect(usedInAsked()).toBe(ENTITY.id);
		view.rerender(
			<QueryClientProvider client={client}>{section()}</QueryClientProvider>,
		);
		expect(usedInAsked()).toBeNull();
		// Asked again, then the panel closes before any pane shows it.
		view.rerender(
			<QueryClientProvider client={client}>
				<UsedInCount id={ENTITY.id} onOpen={open} />
			</QueryClientProvider>,
		);
		fireEvent.click(await screen.findByTestId("glossary-card-uses"));
		expect(usedInAsked()).toBe(ENTITY.id);
		act(() => closeGlossary());
		expect(usedInAsked()).toBeNull();
	});

	it("a spinner holds its slot until the count is known, then says it", async () => {
		const gh = stubHunks();
		show(clientWith([file(0, "a.ts"), file(1, "b.ts")]), count());
		expect(screen.getByTestId("glossary-card-uses-loading")).toBeVisible();
		expect(screen.queryByTestId("glossary-card-uses")).toBeNull();
		await (await gh.next()).answer({ 0: "Entity", 1: "an Entity and Entity" });
		await vi.waitFor(() =>
			expect(screen.getByTestId("glossary-card-uses")).toHaveTextContent(
				"2 uses",
			),
		);
		expect(screen.queryByTestId("glossary-card-uses-loading")).toBeNull();
	});

	it("files that couldn't be searched: an alert, never a count or the spinner", async () => {
		const gh = stubHunks();
		show(clientWith([file(0, "a.ts")]), count());
		await (await gh.next()).answer({}, 500);
		expect(
			await screen.findByTestId("glossary-card-uses-failed"),
		).toHaveAccessibleName("Couldn't count the uses");
		expect(screen.queryByTestId("glossary-card-uses")).toBeNull();
		expect(screen.queryByTestId("glossary-card-uses-loading")).toBeNull();
	});
});
