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
	splitRows,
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
	cuts: [{ before: ["o", 6], by: "human" }],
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

describe("splitRows (CAR-240)", () => {
	const f = fileOf([cluster("k1")]);

	it("picks out of order give canonical first and last", () => {
		// Display order: o5 o6 n5 n6.
		expect(
			splitRows(
				f,
				[
					{ side: "RIGHT", line: 6 },
					{ side: "LEFT", line: 5 },
					{ side: "RIGHT", line: 5 },
				],
				false,
			),
		).toEqual({ from: ["o", 5], to: ["n", 6] });
		expect(
			splitRows(
				f,
				[
					{ side: "RIGHT", line: 5 },
					{ side: "LEFT", line: 6 },
				],
				false,
			),
		).toEqual({ from: ["o", 6], to: ["n", 5] });
	});

	it("context lines ignored", () => {
		expect(
			splitRows(
				f,
				[
					{ side: "RIGHT", line: 4 },
					{ side: "LEFT", line: 6 },
					{ side: "RIGHT", line: 6 },
					{ side: "RIGHT", line: 7 },
				],
				false,
			),
		).toEqual({ from: ["o", 6], to: ["n", 6] });
	});

	it("since view maps removed lines by base, skips base null", () => {
		expect(
			splitRows(
				f,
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
		).toEqual({ from: ["o", 5], to: ["n", 5] });
		// Its own number never names the row in the since view.
		expect(splitRows(f, [{ side: "LEFT", line: 6, base: null }], true)).toBe(
			null,
		);
	});

	it("nothing changed picked → null", () => {
		expect(splitRows(f, [], false)).toBeNull();
		expect(
			splitRows(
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
