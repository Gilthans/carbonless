// @vitest-environment jsdom
import {
	QueryClient,
	QueryClientProvider,
	useQuery,
} from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectLoadingThen, heldJson } from "../../../test/loading";
import type { LayoutEdit } from "../../shared/layout";
import { unitClusters } from "../../shared/layoutMarks";
import type { ClusterView, FileView, ReviewView } from "../../shared/types";
import { REVIEW_KEY, reviewQuery, sessionQuery } from "../api";
import { LayoutToast } from "./LayoutToast";
import {
	dismissLayoutRefusal,
	rowsPicked,
	type SplitLine,
	splitEdit,
	useLayoutEdit,
} from "./useLayoutEdit";

const cluster = (
	key: string,
	over: Partial<ClusterView> = {},
): ClusterView => ({
	key,
	kind: "lines",
	oldStart: 5,
	oldCount: 2,
	newStart: 5,
	newCount: 2,
	removed: ["old five", "old six"],
	added: ["new five", "new six"],
	lines: 4,
	state: "unreviewed",
	...over,
});

const fileOf = (
	clusters: ClusterView[],
	layout?: FileView["layout"],
): FileView => ({
	index: 0,
	path: "src/a.ts",
	status: "modified",
	binary: false,
	submodule: false,
	additions: 2,
	deletions: 2,
	clusters,
	done: false,
	reviewed: false,
	crossedOff: false,
	...(layout ? { layout } : {}),
});

const view = (f: FileView): ReviewView => ({
	revision: "r1",
	patchset: 1,
	files: [f],
	progress: {
		clusters: { total: 1, reviewed: 0, crossedOff: 0 },
		lines: { total: 4, reviewed: 0, crossedOff: 0 },
		files: { total: 1, reviewed: 0, crossedOff: 0, done: 0 },
	},
});

/** k1: old 5–6 → new 5–6, shown in git order: o5 o6 n5 n6. */
const plain = fileOf([cluster("k1")]);
const split = fileOf([cluster("k1")], {
	cuts: [{ o: 6, n: 5, by: "human" }],
	joins: [],
});

/** The hook beside the review's file, as its clusters count. */
function Probe(props: { edit: LayoutEdit }) {
	const { run, pending } = useLayoutEdit("r1", "src/a.ts");
	const review = useQuery({ ...reviewQuery(), enabled: false }).data;
	const f = review?.files[0];
	return (
		<>
			<button type="button" onClick={() => void run(props.edit)}>
				go
			</button>
			{pending && <span>pending {pending}</span>}
			{f && <span>{`clusters ${unitClusters(f).length}`}</span>}
		</>
	);
}

function setup(answer: () => Promise<Response> | Response) {
	const fetchMock = vi.fn(async () => answer());
	vi.stubGlobal("fetch", fetchMock);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	client.setQueryData(reviewQuery().queryKey, view(plain));
	const invalidate = vi.spyOn(client, "invalidateQueries");
	return { client, fetchMock, invalidate };
}

const show = (client: QueryClient, edit: LayoutEdit) =>
	render(
		<QueryClientProvider client={client}>
			<Probe edit={edit} />
			<LayoutToast />
		</QueryClientProvider>,
	);

const SPLIT: LayoutEdit = { op: "split", from: ["o", 6], to: ["n", 6] };

describe("useLayoutEdit (CAR-240)", () => {
	afterEach(() => {
		cleanup();
		dismissLayoutRefusal();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("split posts from/to and swaps in the answer", async () => {
		const { client, fetchMock, invalidate } = setup(
			() => new Response(JSON.stringify(view(split))),
		);
		show(client, SPLIT);
		expect(screen.getByText("clusters 1")).toBeInTheDocument();
		await act(async () => screen.getByText("go").click());
		await screen.findByText("clusters 2");
		const [url, init] = fetchMock.mock.calls[0] as unknown as [
			string,
			RequestInit,
		];
		expect(url).toBe("/api/review/layout");
		expect(JSON.parse(String(init.body))).toEqual({
			revision: "r1",
			path: "src/a.ts",
			edit: SPLIT,
		});
		expect(client.getQueryData(reviewQuery().queryKey)).toEqual(view(split));
		// The review isn't read again (the answer is it), but what hangs on
		// the layout is: the patch-set list (an edit on an unstarted head
		// starts one), the engine's answers, the since view's hunks.
		expect(invalidate).not.toHaveBeenCalledWith({ queryKey: REVIEW_KEY });
		expect(invalidate).toHaveBeenCalledWith({
			queryKey: sessionQuery.queryKey,
		});
		expect(invalidate).toHaveBeenCalledWith({ queryKey: ["rereview"] });
		const hunks = invalidate.mock.calls.find(([f]) => f?.predicate)?.[0];
		const q = (key: unknown[]) => ({ queryKey: key }) as never;
		expect(hunks?.predicate?.(q(["hunks", "r1", 0, 1]))).toBe(true);
		expect(hunks?.predicate?.(q(["hunks", "r1", 0, null]))).toBe(false);
	});

	it("pending shows until the answer (held fetch), then the new clusters", async () => {
		const held = heldJson();
		const { client } = setup(() => held.response);
		show(client, SPLIT);
		await act(async () => screen.getByText("go").click());
		await expectLoadingThen({
			loading: () => screen.queryByText("pending split"),
			// The old clusters stay: never none.
			empty: [() => screen.queryByText("clusters 0")],
			release: () => held.release(view(split)),
			result: () => screen.queryByText("clusters 2"),
		});
		expect(screen.queryByText("clusters 1")).toBeNull();
	});

	it("409 stale reloads the review", async () => {
		const { client, invalidate } = setup(
			() => new Response(JSON.stringify({ error: "stale" }), { status: 409 }),
		);
		show(client, SPLIT);
		await act(async () => screen.getByText("go").click());
		await waitFor(() =>
			expect(invalidate).toHaveBeenCalledWith({ queryKey: REVIEW_KEY }),
		);
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.getByText("clusters 1")).toBeInTheDocument();
	});

	it("a refusal shows the server's reason; the clusters stay", async () => {
		const { client } = setup(
			() =>
				new Response(
					JSON.stringify({
						error: "refused",
						reason: "Not adjacent clusters",
						ids: ["o5"],
					}),
					{ status: 400 },
				),
		);
		show(client, { op: "merge", ids: ["o5", "n9"] });
		await act(async () => screen.getByText("go").click());
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Not adjacent clusters",
		);
		expect(screen.getByText("clusters 1")).toBeInTheDocument();
		expect(screen.queryByText(/^pending/)).toBeNull();
	});
});

describe("LayoutToast (CAR-240)", () => {
	afterEach(() => {
		cleanup();
		dismissLayoutRefusal();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("a reason with markup shows as text, never as elements", async () => {
		const reason = '<img src=x onerror="alert(1)"><b>bold</b>';
		const { client } = setup(
			() =>
				new Response(JSON.stringify({ error: reason, reason }), {
					status: 400,
				}),
		);
		show(client, SPLIT);
		await act(async () => screen.getByText("go").click());
		const toast = await screen.findByRole("alert");
		expect(toast).toHaveTextContent(reason);
		expect(toast.querySelector("img, b")).toBeNull();
		expect(document.querySelector("img")).toBeNull();
	});
});

describe("splitEdit (CAR-240)", () => {
	const f = fileOf([cluster("k1")]);
	const rowsOf = (lines: SplitLine[], since = false) => {
		const r = splitEdit(f, lines, since);
		return r && "rows" in r.edit ? r.edit.rows : null;
	};

	it("the picked changed lines, exactly", () => {
		expect(
			rowsOf([
				{ side: "RIGHT", line: 6 },
				{ side: "LEFT", line: 5 },
				{ side: "RIGHT", line: 5 },
			]),
		).toEqual([
			["n", 6],
			["o", 5],
			["n", 5],
		]);
	});

	it("context lines ignored", () => {
		expect(
			rowsOf([
				{ side: "RIGHT", line: 4 },
				{ side: "LEFT", line: 6 },
				{ side: "RIGHT", line: 6 },
				{ side: "RIGHT", line: 7 },
			]),
		).toEqual([
			["o", 6],
			["n", 6],
		]);
	});

	it("since view maps removed lines by base, skips base null", () => {
		expect(
			rowsOf(
				[
					// The compared patch set's line 9 is base line 5.
					{ side: "LEFT", line: 9, base: 5 },
					// A line only the compared patch set had: no row here.
					{ side: "LEFT", line: 10, base: null },
					{ side: "LEFT", line: 11, base: "unknown" },
					{ side: "RIGHT", line: 5 },
				],
				true,
			),
		).toEqual([
			["o", 5],
			["n", 5],
		]);
		// Its own number never names the row in the since view.
		expect(splitEdit(f, [{ side: "LEFT", line: 6, base: null }], true)).toBe(
			null,
		);
	});

	it("nothing changed picked → null", () => {
		expect(splitEdit(f, [], false)).toBeNull();
		expect(
			splitEdit(
				f,
				[
					{ side: "RIGHT", line: 2 },
					{ side: "LEFT", line: 3 },
				],
				false,
			),
		).toBeNull();
	});
});

describe("side by side: a pick splits by the rows it covers (CAR-240, owner 2026-12-06)", () => {
	const L = (line: number): SplitLine => ({ side: "LEFT", line });
	const R = (line: number): SplitLine => ({ side: "RIGHT", line });
	const name = (l: SplitLine) => `${l.side === "LEFT" ? "o" : "n"}${l.line}`;

	it("every changed line on the rows from the first picked to the last, both columns", () => {
		// Scratch #15's shape: o12|n19, o13–o16 alone, o17|n20, |n21,
		// o18|n22, o19|n23; context above.
		const rows: SplitLine[][] = [
			[R(11)],
			[L(12), R(19)],
			[L(13)],
			[L(14)],
			[L(15)],
			[L(16)],
			[L(17), R(20)],
			[R(21)],
			[L(18), R(22)],
			[L(19), R(23)],
		];
		// Old 16–18 on the left numbers: their rows, n20–22 included.
		expect(rowsPicked(rows, [L(16), L(17), L(18)]).map(name)).toEqual([
			"o16",
			"o17",
			"n20",
			"n21",
			"o18",
			"n22",
		]);
		// A text selection's cells name the same rows.
		expect(rowsPicked(rows, [R(20), L(18)]).map(name)).toEqual([
			"o17",
			"n20",
			"n21",
			"o18",
			"n22",
		]);
		// splitEdit on that table: exactly those rows' lines, and the rows
		// around them for where unpicked lines showed. (The model makes
		// exactly this cluster: layoutEdit.test.ts, "scratch #15".)
		const f15 = fileOf([
			cluster("s", {
				oldStart: 12,
				oldCount: 8,
				newStart: 19,
				newCount: 5,
				removed: [12, 13, 14, 15, 16, 17, 18, 19].map((n) => `old ${n}`),
				added: [19, 20, 21, 22, 23].map((n) => `new ${n}`),
				lines: 13,
			}),
		]);
		expect(
			splitEdit(f15, [L(16), L(17), L(18)], false, {
				rows,
				sideBySide: true,
			})?.edit,
		).toEqual({
			op: "split",
			rows: [
				["o", 16],
				["o", 17],
				["n", 20],
				["n", 21],
				["o", 18],
				["n", 22],
			],
			before: [
				["o", 15],
				["n", 19],
			],
			after: [
				["o", 19],
				["n", 23],
			],
		});
		// Lines on no drawn row stay as picked.
		expect(rowsPicked(rows, [R(99)]).map(name)).toEqual(["n99"]);
	});

	it("the cluster is exactly the rows' lines (owner, 2026-12-07); `has` is what the highlight shows", () => {
		// Five rewritten pairs.
		const five = fileOf([
			cluster("k", {
				oldStart: 12,
				oldCount: 5,
				newStart: 12,
				newCount: 5,
				removed: [12, 13, 14, 15, 16].map((n) => `core ${n}`),
				added: [12, 13, 14, 15, 16].map((n) => `core ${n} v1`),
				lines: 10,
			}),
		]);
		const rows = [12, 13, 14, 15, 16].map((n) => [L(n), R(n)]);
		const r = splitEdit(five, [L(13), L(14), L(15)], false, {
			rows,
			sideBySide: true,
		});
		expect(r?.edit).toEqual({
			op: "split",
			rows: [
				["o", 13],
				["n", 13],
				["o", 14],
				["n", 14],
				["o", 15],
				["n", 15],
			],
			// The view's last line of each side above the pick, first below.
			before: [
				["o", 12],
				["n", 12],
			],
			after: [
				["o", 16],
				["n", 16],
			],
		});
		expect(
			rows
				.flat()
				.filter((l) => r?.has(l))
				.map(name)
				.sort(),
		).toEqual(["o13", "o14", "o15", "n13", "n14", "n15"].sort());
		// Unified as drawn with Ignore whitespace on (a `~` order put new 12
		// above old 13): the picked lines alone, and where new 12 showed.
		const unified = [
			[L(12)],
			[R(12)],
			[L(13)],
			[L(14)],
			[L(15)],
			[L(16)],
			[R(13)],
			[R(14)],
			[R(15)],
			[R(16)],
		];
		expect(
			splitEdit(five, [L(13), L(14), L(15)], false, {
				rows: unified,
				sideBySide: false,
			})?.edit,
		).toEqual({
			op: "split",
			rows: [
				["o", 13],
				["o", 14],
				["o", 15],
			],
			before: [
				["o", 12],
				["n", 12],
			],
			after: [
				["o", 16],
				["n", 13],
			],
		});
		// No drawn rows: the picked lines alone, no hint.
		expect(splitEdit(five, [L(13), L(14), L(15)], false)?.edit).toEqual({
			op: "split",
			rows: [
				["o", 13],
				["o", 14],
				["o", 15],
			],
		});
	});
});
