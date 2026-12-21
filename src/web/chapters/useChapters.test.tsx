// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	render,
	renderHook,
	screen,
	waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectLoadingThen, heldJson } from "../../../test/loading";
import type { AgentStatus } from "../../shared/agent";
import type { ReviewChaptersInfo, SplitPage } from "../../shared/chapters";
import { reviewProgress } from "../../shared/progress";
import type { RereviewAnswer, ReviewView } from "../../shared/types";
import { agentStatusQuery } from "../agent/api";
import type { ReviewTarget } from "../api";
import { chaptersOn } from "../viewSettings";
import { chaptersQuery } from "./api";
import { UNPLACED } from "./model";
import { chapter, file, ID, lines, split } from "./modelFixture";
import { Strip } from "./Strip";
import {
	type ChaptersSince,
	type ChaptersState,
	chaptersSince,
	useChapters,
} from "./useChapters";

const FILES = [file(0, "src/a.ts", [lines("c1", 1, 2, 1, 2)])];

function review(
	chapters: ReviewChaptersInfo | undefined,
	revision = "r1",
): ReviewView {
	return {
		revision,
		patchset: 1,
		files: FILES,
		progress: reviewProgress(FILES),
		...(chapters ? { chapters } : {}),
	} as ReviewView;
}

const SPLIT = split([
	chapter(ID("ch"), [{ path: "src/a.ts", old: [[1, 3]], new: [[1, 3]] }]),
]);

const withRevision = (s: SplitPage, revision: string): SplitPage => ({
	...s,
	revision,
});

/** Every state the hook answered, render by render. */
let seen: ChaptersState["kind"][];
let calls: { url: string; release: (body: unknown, status?: number) => void }[];

beforeEach(() => {
	calls = [];
	seen = [];
	vi.stubGlobal(
		"fetch",
		vi.fn((url: string) => {
			const held = heldJson();
			calls.push({ url, release: held.release });
			return held.response;
		}),
	);
	chaptersOn.set(true);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	chaptersOn.set(false);
	chaptersOn.reset();
	localStorage.clear();
});

interface Props {
	target: ReviewTarget;
	data: ReviewView | undefined;
	since: ChaptersSince | null;
}

function setup(first: Props, client = new QueryClient()) {
	const wrapper = (p: { children: ReactNode }) => (
		<QueryClientProvider client={client}>{p.children}</QueryClientProvider>
	);
	const hook = renderHook(
		(props: Props) => {
			const state = useChapters(props);
			seen.push(state.kind);
			return state;
		},
		{
			initialProps: first,
			wrapper,
		},
	);
	return { ...hook, client };
}

const current: ReviewTarget = { kind: "current" };
const kind = (s: ChaptersState) => s.kind;

describe("useChapters", () => {
	it("off makes no request", async () => {
		chaptersOn.set(false);
		const { result } = setup({
			target: current,
			data: review({ rev: "a", split: true }),
			since: null,
		});
		expect(result.current).toEqual({ kind: "off" });
		await act(async () => {});
		expect(calls).toHaveLength(0);
	});

	it("a review with no chapters field is off, with no request", async () => {
		const { result } = setup({
			target: current,
			data: review(undefined),
			since: null,
		});
		expect(result.current).toEqual({ kind: "off" });
		await act(async () => {});
		expect(calls).toHaveLength(0);
	});

	it("split: false gives none, with no request", async () => {
		const { result } = setup({
			target: current,
			data: review({ rev: "", split: false }),
			since: null,
		});
		expect(result.current).toEqual({ kind: "none", splitting: false });
		await act(async () => {});
		expect(calls).toHaveLength(0);
	});

	it("before the review arrives it is loading, never none", () => {
		const { result } = setup({
			target: current,
			data: undefined,
			since: null,
		});
		expect(result.current.kind).toBe("loading");
	});

	it("split: true with the read held is loading, never none, then ready", async () => {
		const { result } = setup({
			target: current,
			data: review({ rev: "a", split: true }),
			since: null,
		});
		await waitFor(() => expect(calls).toHaveLength(1));
		expect(calls[0]?.url).toBe("/api/chapters");
		expect(result.current).toEqual({ kind: "loading", splitting: false });
		expect(kind(result.current)).not.toBe("none");
		act(() => calls[0]?.release({ split: SPLIT }));
		await waitFor(() => expect(result.current.kind).toBe("ready"));
		const ready = result.current as Extract<ChaptersState, { kind: "ready" }>;
		expect(ready.model.split).toEqual(SPLIT);
		expect(ready.model.chapters).toHaveLength(1);
		expect(ready.splitting).toBe(false);
	});

	it("a read that answers no split gives none", async () => {
		const { result } = setup({
			target: current,
			data: review({ rev: "a", split: true }),
			since: null,
		});
		await waitFor(() => expect(calls).toHaveLength(1));
		act(() => calls[0]?.release({ split: null }));
		await waitFor(() =>
			expect(result.current).toEqual({ kind: "none", splitting: false }),
		);
	});

	it("a failed read gives failed, and retry asks again", async () => {
		const { result } = setup({
			target: current,
			data: review({ rev: "a", split: true }),
			since: null,
		});
		await waitFor(() => expect(calls).toHaveLength(1));
		act(() => calls[0]?.release({ error: "boom" }, 500));
		await waitFor(() => expect(result.current.kind).toBe("failed"));
		const failed = result.current as Extract<ChaptersState, { kind: "failed" }>;
		act(() => failed.retry?.());
		await waitFor(() => expect(calls).toHaveLength(2));
		expect(result.current.kind).not.toBe("none");
		act(() => calls[1]?.release({ split: SPLIT }));
		await waitFor(() => expect(result.current.kind).toBe("ready"));
	});

	it("the reads are addressed as the review's", async () => {
		setup({
			target: { kind: "patchset", number: 2 },
			data: review({ rev: "a", split: true }),
			since: null,
		});
		await waitFor(() => expect(calls).toHaveLength(1));
		expect(calls[0]?.url).toBe("/api/chapters?patchset=2");
		cleanup();
		setup({
			target: { kind: "head", oid: "abc123" },
			data: review({ rev: "a", split: true }),
			since: null,
		});
		await waitFor(() => expect(calls).toHaveLength(2));
		expect(calls[1]?.url).toBe("/api/chapters?head=abc123");
	});

	it("a chaptersRev move asks again and keeps the old model until the new one lands", async () => {
		const client = new QueryClient();
		client.setQueryData(agentStatusQuery.queryKey, {
			chaptersRev: "a",
		} as AgentStatus);
		const data = review({ rev: "a", split: true });
		const { result } = setup({ target: current, data, since: null }, client);
		await waitFor(() => expect(calls).toHaveLength(1));
		act(() => calls[0]?.release({ split: SPLIT }));
		await waitFor(() => expect(result.current.kind).toBe("ready"));
		const before = (result.current as Extract<ChaptersState, { kind: "ready" }>)
			.model;
		act(() => {
			client.setQueryData(agentStatusQuery.queryKey, {
				chaptersRev: "b",
				splitting: true,
			} as AgentStatus);
		});
		await waitFor(() => expect(calls).toHaveLength(2));
		expect(result.current).toEqual({
			kind: "ready",
			model: before,
			splitting: true,
		});
		const grown = split([
			...SPLIT.chapters,
			chapter(ID("ch2"), [{ path: "src/a.ts", old: [[2, 3]] }]),
		]);
		act(() => calls[1]?.release({ split: grown }));
		await waitFor(() =>
			expect(
				(result.current as Extract<ChaptersState, { kind: "ready" }>).model
					.split,
			).toEqual(grown),
		);
		expect(calls).toHaveLength(2);
	});

	it("a new target of the same revision keeps the model; another revision is loading", async () => {
		const data = review({ rev: "a", split: true });
		const { result, rerender } = setup({ target: current, data, since: null });
		await waitFor(() => expect(calls).toHaveLength(1));
		act(() => calls[0]?.release({ split: SPLIT }));
		await waitFor(() => expect(result.current.kind).toBe("ready"));
		const before = (result.current as Extract<ChaptersState, { kind: "ready" }>)
			.model;
		// A head that became patch set 2: the same snapshot, a new target.
		rerender({ target: { kind: "patchset", number: 2 }, data, since: null });
		await waitFor(() => expect(calls).toHaveLength(2));
		expect(result.current).toEqual({
			kind: "ready",
			model: before,
			splitting: false,
		});
		// Another snapshot: the old split is never drawn over its files.
		const other = review({ rev: "a", split: true }, "r2");
		rerender({
			target: { kind: "patchset", number: 3 },
			data: other,
			since: null,
		});
		await waitFor(() => expect(calls).toHaveLength(3));
		expect(result.current).toEqual({ kind: "loading", splitting: false });
		act(() => calls[2]?.release({ split: withRevision(SPLIT, "r2") }));
		await waitFor(() => expect(result.current.kind).toBe("ready"));
	});

	it("a split of another revision than the review's is loading", async () => {
		const { result, client } = setup({
			target: current,
			data: review({ rev: "a", split: true }),
			since: null,
		});
		await waitFor(() => expect(calls).toHaveLength(1));
		act(() => calls[0]?.release({ split: withRevision(SPLIT, "r0") }));
		// The answer has landed: the split is in hand, and still not drawn.
		await waitFor(() =>
			expect(
				client.getQueryData(chaptersQuery(current, "a", "r1").queryKey),
			).toBeDefined(),
		);
		await act(async () => {});
		expect(result.current).toEqual({ kind: "loading", splitting: false });
		expect(seen).not.toContain("ready");
	});

	it("a review whose revision moves under the same target and tip asks again, and ends ready", async () => {
		const { result, rerender } = setup({
			target: current,
			data: review({ rev: "a", split: true }),
			since: null,
		});
		await waitFor(() => expect(calls).toHaveLength(1));
		act(() => calls[0]?.release({ split: SPLIT }));
		await waitFor(() => expect(result.current.kind).toBe("ready"));
		// A start of a patch set: a new snapshot, the chapters ref as it was.
		rerender({
			target: current,
			data: review({ rev: "a", split: true }, "r2"),
			since: null,
		});
		await waitFor(() => expect(calls).toHaveLength(2));
		expect(result.current).toEqual({ kind: "loading", splitting: false });
		act(() => calls[1]?.release({ split: withRevision(SPLIT, "r2") }));
		await waitFor(() => expect(result.current.kind).toBe("ready"));
		expect(
			(result.current as Extract<ChaptersState, { kind: "ready" }>).model.split
				.revision,
		).toBe("r2");
	});

	it("a no-split answer kept while the next read is out is loading, not none", async () => {
		const client = new QueryClient();
		client.setQueryData(agentStatusQuery.queryKey, {
			chaptersRev: "a",
		} as AgentStatus);
		const { result } = setup(
			{
				target: current,
				data: review({ rev: "a", split: true }),
				since: null,
			},
			client,
		);
		await waitFor(() => expect(calls).toHaveLength(1));
		act(() => calls[0]?.release({ split: null }));
		await waitFor(() =>
			expect(result.current).toEqual({ kind: "none", splitting: false }),
		);
		// The agent splits: the old answer said none, the new one is on its way.
		act(() => {
			client.setQueryData(agentStatusQuery.queryKey, {
				chaptersRev: "b",
			} as AgentStatus);
		});
		await waitFor(() => expect(calls).toHaveLength(2));
		expect(result.current).toEqual({ kind: "loading", splitting: false });
		act(() => calls[1]?.release({ split: SPLIT }));
		await waitFor(() => expect(result.current.kind).toBe("ready"));
	});

	it("a review that said no split at an older tip than the status's asks, loading while held, never none", async () => {
		const client = new QueryClient();
		client.setQueryData(agentStatusQuery.queryKey, {
			chaptersRev: "a",
		} as AgentStatus);
		const { result } = setup(
			{
				target: current,
				data: review({ rev: "", split: false }),
				since: null,
			},
			client,
		);
		await waitFor(() => expect(calls).toHaveLength(1));
		expect(result.current).toEqual({ kind: "loading", splitting: false });
		expect(seen).not.toContain("none");
		act(() => calls[0]?.release({ split: SPLIT }));
		await waitFor(() => expect(result.current.kind).toBe("ready"));
		expect(calls).toHaveLength(1);
		// The split is removed: the next answer says none.
		act(() => {
			client.setQueryData(agentStatusQuery.queryKey, {
				chaptersRev: "b",
			} as AgentStatus);
		});
		await waitFor(() => expect(calls).toHaveLength(2));
		act(() => calls[1]?.release({ split: null }));
		await waitFor(() =>
			expect(result.current).toEqual({ kind: "none", splitting: false }),
		);
	});

	it("the status's splitting wins over the review's", async () => {
		const client = new QueryClient();
		const { result } = setup(
			{
				target: current,
				data: review({ rev: "", split: false, splitting: true }),
				since: null,
			},
			client,
		);
		expect(result.current).toEqual({ kind: "none", splitting: true });
		act(() => {
			client.setQueryData(agentStatusQuery.queryKey, {
				chaptersRev: "",
			} as AgentStatus);
		});
		await waitFor(() =>
			expect(result.current).toEqual({ kind: "none", splitting: false }),
		);
		act(() => {
			client.setQueryData(agentStatusQuery.queryKey, {
				chaptersRev: "",
				splitting: true,
			} as AgentStatus);
		});
		await waitFor(() =>
			expect(result.current).toEqual({ kind: "none", splitting: true }),
		);
	});

	it("a split the agent writes after the review was read is asked for", async () => {
		const client = new QueryClient();
		const { result } = setup(
			{
				target: current,
				data: review({ rev: "", split: false }),
				since: null,
			},
			client,
		);
		expect(result.current.kind).toBe("none");
		act(() => {
			client.setQueryData(agentStatusQuery.queryKey, {
				chaptersRev: "a",
			} as AgentStatus);
		});
		await waitFor(() => expect(calls).toHaveLength(1));
		expect(result.current.kind).toBe("loading");
		act(() => calls[0]?.release({ split: SPLIT }));
		await waitFor(() => expect(result.current.kind).toBe("ready"));
	});

	describe("the since view (CAR-538)", () => {
		type Cluster = RereviewAnswer["files"][number]["clusters"][number];
		const answer = (clusters: Cluster[]): RereviewAnswer =>
			({
				from: 1,
				toHead: "h2",
				toRevision: "r1",
				shape: {},
				interdiff: "available",
				files: [
					{
						index: 0,
						path: "src/a.ts",
						conflict: false,
						clusters,
						// The taken-back change: a since-only piece of the gone cluster.
						pieces: clusters.some((c) => c.kind === "gone")
							? [
									{
										hunk: 0,
										line: 0,
										key: "g1",
										owns: null,
										old: [[1, 2]],
										new: [],
										kind: "removed",
									},
								]
							: [],
					},
				],
			}) as unknown as RereviewAnswer;
		const NEW = answer([{ key: "c1", kind: "new" }]);
		const GONE = answer([
			{ key: "c1", kind: "new" },
			{
				key: "g1",
				kind: "gone",
				from: 1,
				was: { path: "src/a.ts", old: [1, 2], new: [1, 2] },
			},
		]);
		const since = (
			a: RereviewAnswer | null,
			failed = false,
		): ChaptersSince => ({ from: 1, to: 2, answer: a, failed });
		const data = review({ rev: "a", split: true });
		type Ready = Extract<ChaptersState, { kind: "ready" }>;

		it("reads the viewed split; held answer and split are loading, never none; nothing gone asks no compared split", async () => {
			const { result, rerender } = setup({
				target: current,
				data,
				since: since(null),
			});
			await waitFor(() => expect(calls).toHaveLength(1));
			expect(calls[0]?.url).toBe("/api/chapters");
			expect(result.current.kind).toBe("loading");
			act(() => calls[0]?.release({ split: SPLIT }));
			await act(async () => {});
			// The answer still on its way.
			expect(result.current.kind).toBe("loading");
			rerender({ target: current, data, since: since(NEW) });
			await waitFor(() => expect(result.current.kind).toBe("ready"));
			const ready = result.current as Ready;
			expect(ready.since).toBeDefined();
			expect(ready.sinceAt).toEqual({ from: 1, to: 2 });
			expect(ready.comparedFailed).toBeUndefined();
			await act(async () => {});
			expect(calls).toHaveLength(1);
			expect(seen).not.toContain("none");
		});

		it("a gone cluster asks for the compared split, loading while it is held, then ready", async () => {
			const { result } = setup({ target: current, data, since: since(GONE) });
			await waitFor(() => expect(calls).toHaveLength(1));
			act(() => calls[0]?.release({ split: SPLIT }));
			await waitFor(() => expect(calls).toHaveLength(2));
			expect(calls[1]?.url).toBe("/api/chapters?patchset=1");
			expect(result.current.kind).toBe("loading");
			act(() => calls[1]?.release({ split: SPLIT }));
			await waitFor(() => expect(result.current.kind).toBe("ready"));
			expect((result.current as Ready).since?.state(ID("ch"))).toBeDefined();
			expect(seen).not.toContain("none");
		});

		it("an answer over another snapshot than the viewed one is loading, never counted", async () => {
			const stale = { ...NEW, toRevision: "r0" };
			const { result, rerender } = setup({
				target: current,
				data,
				since: since(stale),
			});
			await waitFor(() => expect(calls).toHaveLength(1));
			act(() => calls[0]?.release({ split: SPLIT }));
			await act(async () => {});
			expect(result.current.kind).toBe("loading");
			rerender({ target: current, data, since: since(NEW) });
			await waitFor(() => expect(result.current.kind).toBe("ready"));
		});

		it("the compared split is read once per patch set: another viewed snapshot doesn't read it again", async () => {
			const { result, rerender } = setup({
				target: current,
				data,
				since: since(GONE),
			});
			await waitFor(() => expect(calls).toHaveLength(1));
			act(() => calls[0]?.release({ split: SPLIT }));
			await waitFor(() => expect(calls).toHaveLength(2));
			act(() => calls[1]?.release({ split: SPLIT }));
			await waitFor(() => expect(result.current.kind).toBe("ready"));
			// A push: the same tip, another viewed snapshot.
			const pushed = review({ rev: "a", split: true }, "r2");
			rerender({
				target: current,
				data: pushed,
				since: since({ ...GONE, toRevision: "r2" }),
			});
			await waitFor(() => expect(calls).toHaveLength(3));
			expect(calls[2]?.url).toBe("/api/chapters");
			act(() => calls[2]?.release({ split: withRevision(SPLIT, "r2") }));
			await waitFor(() => expect(result.current.kind).toBe("ready"));
			await act(async () => {});
			expect(calls.filter((c) => c.url.includes("patchset="))).toHaveLength(1);
		});

		it("chaptersSince: a since view the engine is never asked for is the full diff's (null)", () => {
			const at = { answer: null, error: null };
			expect(chaptersSince({ since: null, asked: true, ...at }, 2)).toBeNull();
			expect(chaptersSince({ since: 2, asked: false, ...at }, 2)).toBeNull();
			expect(chaptersSince({ since: 1, asked: true, ...at }, 2)).toEqual({
				from: 1,
				to: 2,
				answer: null,
				failed: false,
			});
			expect(
				chaptersSince(
					{ since: 1, asked: true, answer: null, error: new Error("x") },
					2,
				)?.failed,
			).toBe(true);
		});

		it("a failed compared split is ready with the pieces Unplaced, and retry asks again", async () => {
			const { result } = setup({ target: current, data, since: since(GONE) });
			await waitFor(() => expect(calls).toHaveLength(1));
			act(() => calls[0]?.release({ split: SPLIT }));
			await waitFor(() => expect(calls).toHaveLength(2));
			act(() => calls[1]?.release({ error: "boom" }, 500));
			await waitFor(() =>
				expect((result.current as Ready).comparedFailed).toBeDefined(),
			);
			const ready = result.current as Ready;
			expect(ready.since?.parts(UNPLACED).length).toBeGreaterThan(0);
			act(() => ready.comparedFailed?.());
			await waitFor(() => expect(calls).toHaveLength(3));
			expect(calls[2]?.url).toBe("/api/chapters?patchset=1");
		});

		it("the strip: skeletons while the answer and then the compared split are held, never a count or nothing new; then the chapters", async () => {
			const client = new QueryClient();
			function Harness(props: { since: ChaptersSince }) {
				const state = useChapters({
					target: current,
					data,
					since: props.since,
				});
				return (
					<Strip
						state={state}
						page={null}
						unit="lines"
						onPage={() => {}}
						onList={() => {}}
					/>
				);
			}
			const view = render(
				<QueryClientProvider client={client}>
					<Harness since={since(null)} />
				</QueryClientProvider>,
			);
			await waitFor(() => expect(calls).toHaveLength(1));
			act(() => calls[0]?.release({ split: SPLIT }));
			const skeleton = () =>
				screen.queryAllByTestId("chapter-strip-skeleton")[0] ?? null;
			const empty = [
				() => screen.queryByText(/nothing new/),
				() => screen.queryByTestId("chapter-strip-count"),
			];
			const item = () =>
				screen.queryAllByTestId("chapter-strip-item")[0] ?? null;
			// The answer held (on its way: null).
			await act(async () => {});
			expect(skeleton()).toBeInTheDocument();
			for (const e of empty) expect(e()).toBeNull();
			expect(item()).toBeNull();
			// The answer lands, naming a gone cluster.
			view.rerender(
				<QueryClientProvider client={client}>
					<Harness since={since(GONE)} />
				</QueryClientProvider>,
			);
			// The compared split held.
			await waitFor(() => expect(calls).toHaveLength(2));
			await expectLoadingThen({
				loading: skeleton,
				empty,
				release: () => act(() => calls[1]?.release({ split: SPLIT })),
				result: item,
			});
			expect(screen.getByTestId("chapter-strip")).toHaveAttribute(
				"data-state",
				"ready",
			);
		});

		it("a failed answer is failed, with no retry of its own", async () => {
			const { result } = setup({
				target: current,
				data,
				since: since(null, true),
			});
			await waitFor(() => expect(calls).toHaveLength(1));
			act(() => calls[0]?.release({ split: SPLIT }));
			await waitFor(() => expect(result.current).toEqual({ kind: "failed" }));
		});

		it("with the switch off: off, with no request", async () => {
			chaptersOn.set(false);
			const { result } = setup({ target: current, data, since: since(GONE) });
			expect(result.current).toEqual({ kind: "off" });
			await act(async () => {});
			expect(calls).toHaveLength(0);
		});

		it("the since model is built once per split, answer, view and compared split", async () => {
			const { result, rerender } = setup({
				target: current,
				data,
				since: since(NEW),
			});
			await waitFor(() => expect(calls).toHaveLength(1));
			act(() => calls[0]?.release({ split: SPLIT }));
			await waitFor(() => expect(result.current.kind).toBe("ready"));
			const first = (result.current as Ready).since;
			rerender({ target: current, data, since: since(NEW) });
			expect((result.current as Ready).since).toBe(first);
			rerender({ target: current, data, since: since(GONE) });
			expect(result.current.kind).toBe("loading");
		});
	});

	it("the model is built once per split and review data", async () => {
		const data = review({ rev: "a", split: true });
		const { result, rerender } = setup({ target: current, data, since: null });
		await waitFor(() => expect(calls).toHaveLength(1));
		act(() => calls[0]?.release({ split: SPLIT }));
		await waitFor(() => expect(result.current.kind).toBe("ready"));
		const model = () =>
			(result.current as Extract<ChaptersState, { kind: "ready" }>).model;
		const first = model();
		rerender({ target: current, data, since: null });
		expect(model()).toBe(first);
		// A pending mark: the overlaid data, a new object of the same revision.
		const marked = { ...data, files: [...data.files] };
		rerender({ target: current, data: marked, since: null });
		expect(model()).not.toBe(first);
		expect(model().split).toBe(first.split);
	});
});
