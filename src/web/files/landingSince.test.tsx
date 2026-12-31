// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inRouter } from "../../../test/in-router";
import { expectLoadingThen, heldJson } from "../../../test/loading";
import type {
	DiffLine,
	FileHunks,
	FileView,
	SessionInfo,
} from "../../shared/types";
import { sessionQuery } from "../api";
import { contextRanges } from "./contextRanges";
import { DiffBody } from "./DiffBody";
import { earlierRow, type Landing, landingRow } from "./landing";
import { goneFileView } from "./since";
import { sinceEarlier, sinceLeft } from "./threadPlacement";

vi.mock("./highlight", () => ({
	languageFor: () => null,
	highlightLine: async () => [],
}));

/*
 * A thread link's landing on an old line (`?side=LEFT&line=N`) in the
 * since view (CAR-253): N is a base line (GitHub's LEFT), while the since
 * view numbers its old side in the compared patch set. It lands where the
 * line's thread shows (threadPlacement.ts sinceLeft): the head line the
 * full diff keeps it as, else the removed row whose base line it is; with
 * neither, it says so and links to the full diff.
 */

const PATH = "src/a.ts";
/** PS1's head (the compared patch set's). */
const H1 = "a".repeat(40);

const line = (
	kind: DiffLine["kind"],
	oldNo: number | undefined,
	newNo: number | undefined,
	text: string,
	extra: Partial<DiffLine> = {},
): DiffLine => ({
	kind,
	...(oldNo === undefined ? {} : { oldNo }),
	...(newNo === undefined ? {} : { newNo }),
	text,
	...extra,
});

/*
 * The full diff (base → head): base lines 1–2 kept, base lines 3–4
 * removed (cluster k1), new lines 3–4 added. The since view (PS1 → head),
 * PS1 numbering its old side two lines on from the base (the branch added
 * two lines at its top, gone since): its old 5 is base line 3 (baseNo),
 * its old 2 one of the branch's own lines (no baseNo; PS1's line 2,
 * psNo). Base line 4 was gone by PS1 already: no row of the since view is
 * it. The head's lines 5 to 20 are unchanged since PS1: hidden, until a
 * landing on them loads them (CAR-267).
 */
const sinceHunks: FileHunks = {
	newLineCount: 20,
	hunks: [
		{
			oldStart: 1,
			oldCount: 5,
			newStart: 1,
			newCount: 4,
			lines: [
				line("context", 1, 1, "one"),
				line("del", 2, undefined, "branch's own", {
					clusterKey: "k1",
					baseNo: null,
					psNo: 2,
				}),
				line("context", 3, 2, "two"),
				line("del", 5, undefined, "three", { clusterKey: "k1", baseNo: 3 }),
				line("add", undefined, 3, "new three", { clusterKey: "k1" }),
				line("add", undefined, 4, "new four", { clusterKey: "k1" }),
			],
		},
	],
	pieces: [],
};

const file: FileView = {
	index: 0,
	path: PATH,
	status: "modified",
	binary: false,
	submodule: false,
	additions: 2,
	deletions: 2,
	done: false,
	reviewed: false,
	crossedOff: false,
	clusters: [
		{
			key: "k1",
			kind: "lines",
			oldStart: 3,
			oldCount: 2,
			newStart: 3,
			newCount: 2,
			removed: ["three", "four"],
			added: ["new three", "new four"],
			lines: 4,
			state: "unreviewed",
		},
	],
};

describe("landingRow: a link's line on the view's rows", () => {
	const left = sinceLeft(file.clusters, sinceHunks.hunks);

	it("a base line only the removed row shows: that row, by its own number", () => {
		expect(landingRow("LEFT", 3, left)).toEqual({ old: true, line: 5 });
	});

	it("a base line the full diff keeps: the head line it became (where its thread shows)", () => {
		expect(landingRow("LEFT", 2, left)).toEqual({ old: false, line: 2 });
		expect(landingRow("LEFT", 1, left)).toEqual({ old: false, line: 1 });
	});

	it("a base line no row of the view is: none", () => {
		expect(landingRow("LEFT", 4, left)).toBeNull();
	});

	it("a RIGHT line, and any line of the full diff, as given", () => {
		expect(landingRow("RIGHT", 3, left)).toEqual({ old: false, line: 3 });
		expect(landingRow("LEFT", 3, undefined)).toEqual({ old: true, line: 3 });
		expect(landingRow("RIGHT", 3, undefined)).toEqual({ old: false, line: 3 });
	});
});

/*
 * A gone file (CAR-515): PS1 rewrote line 3, the head puts the base back,
 * so the full diff hasn't the file (no clusters) and the since view shows
 * PS1's line 3 removed (PS1's own: psNo) and the base's back; the lines
 * around it PS1 left alone (psKept).
 */
const goneHunks: FileHunks = {
	newLineCount: 6,
	hunks: [
		{
			oldStart: 1,
			oldCount: 6,
			newStart: 1,
			newCount: 6,
			lines: [
				line("context", 2, 2, "g one", { psKept: 2 }),
				line("del", 3, undefined, "ps1's three", { baseNo: null, psNo: 3 }),
				line("add", undefined, 3, "g three"),
				line("context", 4, 4, "g four", { psKept: 4 }),
			],
		},
	],
	pieces: [],
};
const gone = goneFileView({ index: 0, path: PATH });

describe("a gone file's rows for a landing (CAR-515)", () => {
	const left = sinceLeft(gone.clusters, goneHunks.hunks);
	const early = sinceEarlier(H1, goneHunks.hunks);

	it("a head (RIGHT) line: its row; a base line: the same line (the file is the base's)", () => {
		expect(landingRow("RIGHT", 4, left)).toEqual({ old: false, line: 4 });
		expect(landingRow("LEFT", 4, left)).toEqual({ old: false, line: 4 });
	});

	it("a line only PS1 had, on its commit: its removed row", () => {
		expect(earlierRow({ side: "RIGHT", line: 3, commit: H1 }, early)).toEqual({
			old: true,
			line: 3,
		});
	});
});

/** The file's unchanged lines `from..to`, as the server answers them. */
const hidden = (from: number, to: number) =>
	Array.from({ length: to - from + 1 }, (_, i) =>
		line("context", from + i + 1, from + i, `line ${from + i}`),
	);

function renderSince(
	landing: Landing,
	of: { file: FileView; hunks: FileHunks } = { file, hunks: sinceHunks },
	/** The hidden lines' answer, when not at once. */
	context?: () => Promise<Response> | Response | null,
) {
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL) => {
			const url = new URL(String(input), "http://test");
			if (url.pathname === "/api/files/0/context") {
				return (
					(await context?.()) ??
					new Response(
						JSON.stringify(
							hidden(
								Number(url.searchParams.get("newFrom")),
								Number(url.searchParams.get("newTo")),
							),
						),
					)
				);
			}
			const body =
				url.pathname === "/api/files/0/hunks"
					? of.hunks
					: url.pathname === "/api/comments"
						? { threads: [] }
						: {};
			return new Response(JSON.stringify(body), { status: 200 });
		}),
	);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	client.setQueryData(sessionQuery.queryKey, {
		patchsets: [{ number: 1, head: H1 }],
	} as unknown as SessionInfo);
	render(
		<QueryClientProvider client={client}>
			{inRouter(() => (
				<section data-path={PATH}>
					<DiffBody
						file={of.file}
						revision="r2"
						onToggle={vi.fn()}
						onCrossOff={vi.fn()}
						from={1}
						kinds={new Map()}
						landing={landing}
					/>
				</section>
			))}
		</QueryClientProvider>,
	);
}

const landedRow = () =>
	document.querySelector<HTMLElement>(
		'tr[data-testid="diff-line"][data-landed]',
	);

beforeEach(() => {
	contextRanges.reset();
	vi.stubGlobal("scrollTo", vi.fn());
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("the since view lands a LEFT link on the base line's row", () => {
	const at = (
		n: number,
		side: "LEFT" | "RIGHT" = "LEFT",
		more: Partial<Landing> = {},
	): Landing => ({
		path: PATH,
		line: n,
		side,
		index: 0,
		seq: 1,
		...more,
	});

	it("on the removed row whose base line it is, not the row numbered N", async () => {
		renderSince(at(3));
		await screen.findByText("new four");
		const row = await vi.waitFor(() => landedRow() ?? Promise.reject());
		expect(row).toHaveAttribute("data-old-no", "5");
		expect(row).toHaveTextContent("three");
		expect(screen.queryByTestId("landing-hint")).toBeNull();
	});

	it("on the head line a kept base line became", async () => {
		renderSince(at(2));
		await screen.findByText("new four");
		const row = await vi.waitFor(() => landedRow() ?? Promise.reject());
		expect(row).toHaveAttribute("data-new-no", "2");
		expect(row).toHaveTextContent("two");
	});

	it("a RIGHT line as it is", async () => {
		renderSince(at(3, "RIGHT"));
		await screen.findByText("new four");
		const row = await vi.waitFor(() => landedRow() ?? Promise.reject());
		expect(row).toHaveAttribute("data-new-no", "3");
	});

	it("says why a base line no row is isn't in this view, as its thread's card does (CAR-255), with the way to the full diff", async () => {
		renderSince(at(4));
		await screen.findByText("new four");
		const hint = await screen.findByTestId("landing-hint");
		// Gone by PS1 already (notHereText): never "unchanged since".
		expect(hint).toHaveTextContent("Old line 4: deleted before PS1");
		// The status is the text alone; the link is beside it, not in it.
		const status = screen.getByRole("status");
		expect(status).toHaveTextContent("Old line 4: deleted before PS1");
		expect(status).not.toHaveTextContent("full diff");
		expect(screen.getByRole("link", { name: "Open in the full diff" })).toBe(
			screen.getByTestId("landing-full-diff"),
		);
		expect(landedRow()).toBeNull();
		const link = screen.getByTestId("landing-full-diff");
		const href = new URL(link.getAttribute("href") ?? "", "http://test");
		expect(href.pathname).toBe("/r/01testreview0000000000000a/files");
		expect(Object.fromEntries(href.searchParams)).toMatchObject({
			path: PATH,
			line: "4",
			side: "LEFT",
			from: "branch",
		});
	});

	it("loads a hidden line (unchanged since), then lands on it (CAR-267)", async () => {
		renderSince(at(10, "RIGHT"));
		const row = await vi.waitFor(() => landedRow() ?? Promise.reject());
		expect(row).toHaveAttribute("data-new-no", "10");
		expect(row).toHaveTextContent("line 10");
		expect(screen.queryByTestId("landing-hint")).toBeNull();
		// Its own lines and a little around them: not the whole gap.
		expect(screen.getByText("line 7")).toBeInTheDocument();
		expect(screen.queryByText("line 18")).toBeNull();
	});

	it("a hidden line on its way spins, never says it isn't here; one that didn't load says that", async () => {
		const held = heldJson();
		renderSince(at(10, "RIGHT"), undefined, () => held.response);
		await expectLoadingThen({
			loading: () => screen.queryByRole("status", { name: "Loading lines" }),
			empty: [() => screen.queryByTestId("landing-hint")],
			release: () => held.release(hidden(7, 13)),
			result: landedRow,
		});
		cleanup();
		contextRanges.reset();
		let failing = true;
		renderSince(at(10, "RIGHT"), undefined, () =>
			failing ? new Response('{"error":"no"}', { status: 500 }) : null,
		);
		expect(await screen.findByTestId("landing-hint")).toHaveTextContent(
			"Line 10 didn't load",
		);
		// Retry has them now: the link lands after all.
		failing = false;
		fireEvent.click(screen.getByRole("button", { name: "Retry" }));
		const row = await vi.waitFor(() => landedRow() ?? Promise.reject());
		expect(row).toHaveAttribute("data-new-no", "10");
		expect(screen.queryByTestId("landing-hint")).toBeNull();
	});

	it("says a RIGHT line past the file isn't in this view, with the way to the full diff", async () => {
		renderSince(at(40, "RIGHT"));
		await screen.findByText("new four");
		const hint = await screen.findByTestId("landing-hint");
		expect(hint).toHaveTextContent("Line 40 isn't in this view");
		const link = screen.getByTestId("landing-full-diff");
		const href = new URL(link.getAttribute("href") ?? "", "http://test");
		expect(Object.fromEntries(href.searchParams)).toMatchObject({
			path: PATH,
			line: "40",
			side: "RIGHT",
			from: "branch",
		});
	});

	it("a moved line's tip says commented only of a comment's line, not a code link's (CAR-267)", async () => {
		const tipOf = async (more: Partial<Landing>) => {
			renderSince(at(2, "LEFT", { moved: true, commit: H1, ...more }));
			fireEvent.focus(
				(await screen.findByTestId("landing-hint")).querySelector(
					"p",
				) as HTMLElement,
			);
			const tip = (await screen.findByRole("tooltip")).textContent;
			cleanup();
			return tip;
		};
		expect(await tipOf({})).toMatch(/^Commented on another commit/);
		expect(await tipOf({ base: H1 })).toMatch(/^Counted on another commit/);
	});

	it("a link to a line only the compared patch set had (on its commit) lands on the removed row showing it", async () => {
		renderSince(at(2, "RIGHT", { moved: true, commit: H1 }));
		await screen.findByText("new four");
		const row = await vi.waitFor(() => landedRow() ?? Promise.reject());
		expect(row).toHaveAttribute("data-old-no", "2");
		expect(row).toHaveTextContent("branch's own");
		expect(screen.queryByTestId("landing-hint")).toBeNull();
		// Picked, as any landing's line (CAR-515).
		await vi.waitFor(() => expect(row).toHaveAttribute("data-picked", "true"));
	});

	it("a moved link on another commit still says so", async () => {
		renderSince(at(2, "RIGHT", { moved: true, commit: "c".repeat(40) }));
		await screen.findByText("new four");
		expect(await screen.findByTestId("landing-hint")).toHaveTextContent(
			"Line 2 is from another commit",
		);
		expect(landedRow()).toBeNull();
	});
});

describe("a gone file lands a link on its line (CAR-515)", () => {
	const at = (n: number, more: Partial<Landing> = {}): Landing => ({
		path: PATH,
		line: n,
		side: "RIGHT",
		index: 0,
		seq: 1,
		...more,
	});
	const of = { file: gone, hunks: goneHunks };

	it("a head line: its row, picked", async () => {
		renderSince(at(4), of);
		await screen.findByText("g four");
		const row = await vi.waitFor(() => landedRow() ?? Promise.reject());
		expect(row).toHaveAttribute("data-new-no", "4");
		await vi.waitFor(() => expect(row).toHaveAttribute("data-picked", "true"));
		expect(screen.queryByTestId("landing-hint")).toBeNull();
	});

	it("a line only the compared patch set had: its removed row, picked", async () => {
		renderSince(at(3, { moved: true, commit: H1 }), of);
		await screen.findByText("g four");
		const row = await vi.waitFor(() => landedRow() ?? Promise.reject());
		expect(row).toHaveAttribute("data-old-no", "3");
		expect(row).toHaveTextContent("ps1's three");
		await vi.waitFor(() => expect(row).toHaveAttribute("data-picked", "true"));
	});

	it("a line the file doesn't show: the hint", async () => {
		renderSince(at(40), of);
		await screen.findByText("g four");
		expect(await screen.findByTestId("landing-hint")).toHaveTextContent(
			"Line 40 isn't in this view",
		);
		expect(landedRow()).toBeNull();
	});
});

/** Every landed row, as `n3` (its new line) or `o5` (a removed row's old line). */
const landedRows = () =>
	[
		...document.querySelectorAll<HTMLElement>(
			'tr[data-testid="diff-line"][data-landed]',
		),
	].map((r) =>
		r.dataset.newNo === undefined
			? `o${r.dataset.oldNo}`
			: `n${r.dataset.newNo}`,
	);

describe("a range's landing highlights every row of it (CAR-126)", () => {
	const at = (
		line: number,
		end: number,
		side: "LEFT" | "RIGHT" = "RIGHT",
	): Landing => ({ path: PATH, line, end, side, index: 0, seq: 1 });

	it("RIGHT 2–4: its rows and the removed row between, nothing outside", async () => {
		renderSince(at(2, 4));
		await screen.findByText("new four");
		await vi.waitFor(() =>
			expect(landedRows()).toEqual(["n2", "o5", "n3", "n4"]),
		);
		expect(screen.queryByTestId("landing-hint")).toBeNull();
	});

	it("a LEFT (base) range lands from the row its first line shows on", async () => {
		renderSince(at(2, 3, "LEFT"));
		await screen.findByText("new four");
		// Base 2 is head line 2, base 3 the removed row old 5.
		await vi.waitFor(() => expect(landedRows()).toEqual(["n2", "o5"]));
	});

	it("past the view: its hidden lines are loaded, and every row of it lands (CAR-267)", async () => {
		renderSince(at(3, 9));
		await vi.waitFor(() =>
			expect(landedRows()).toEqual(["n3", "n4", "n5", "n6", "n7", "n8", "n9"]),
		);
		expect(screen.queryByTestId("landing-hint")).toBeNull();
	});

	it("partly past the file: what there is of it, no hint", async () => {
		renderSince(at(19, 30));
		await vi.waitFor(() => expect(landedRows()).toEqual(["n19", "n20"]));
		expect(screen.queryByTestId("landing-hint")).toBeNull();
	});

	it("its first line hidden above the hunk: from it all the same", async () => {
		const later: FileHunks = {
			newLineCount: 9,
			hunks: [
				{
					oldStart: 7,
					oldCount: 2,
					newStart: 7,
					newCount: 3,
					lines: [
						line("context", 7, 7, "seven"),
						line("add", undefined, 8, "eight", { clusterKey: "k1" }),
						line("context", 8, 9, "nine"),
					],
				},
			],
			pieces: [],
		};
		renderSince(at(5, 8), { file, hunks: later });
		await screen.findByText("eight");
		await vi.waitFor(() =>
			expect(landedRows()).toEqual(["n5", "n6", "n7", "n8"]),
		);
		expect(screen.queryByTestId("landing-hint")).toBeNull();
	});

	it("wholly past the file: the hint, as for its first line", async () => {
		renderSince(at(30, 32));
		await screen.findByText("new four");
		expect(await screen.findByTestId("landing-hint")).toHaveTextContent(
			"Line 30 isn't in this view",
		);
		expect(landedRows()).toEqual([]);
	});

	/** How many row searches (`tr[data-…-no=…]`) the DOM is asked for. */
	function countRowSearches() {
		const real = Element.prototype.querySelector;
		const calls = { n: 0 };
		vi.spyOn(Element.prototype, "querySelector").mockImplementation(function (
			this: Element,
			sel: string,
		) {
			if (sel.startsWith("tr[data-")) calls.n++;
			return real.call(this, sel);
		});
		return calls;
	}

	it("a long range looks its lines up in the view's rows, never searches the DOM line by line", async () => {
		const searches = countRowSearches();
		renderSince(at(30, 100_030));
		await screen.findByText("new four");
		expect(await screen.findByTestId("landing-hint")).toHaveTextContent(
			"Line 30 isn't in this view",
		);
		expect(landedRows()).toEqual([]);
		cleanup();
		renderSince({ ...at(3, 100_000), seq: 2 });
		await screen.findByText("new four");
		await vi.waitFor(() => expect(landedRows()).toHaveLength(18));
		// A few per landing, however long the range (a search per line was
		// 100,000 of them).
		expect(searches.n).toBeLessThan(100);
		vi.restoreAllMocks();
	});
});
