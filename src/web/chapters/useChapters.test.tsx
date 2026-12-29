// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heldJson } from "../../../test/loading";
import type { AgentStatus } from "../../shared/agent";
import type { ReviewChaptersInfo, SplitPage } from "../../shared/chapters";
import { reviewProgress } from "../../shared/progress";
import type { ReviewView } from "../../shared/types";
import { agentStatusQuery } from "../agent/api";
import type { ReviewTarget } from "../api";
import { chaptersOn } from "../viewSettings";
import { chaptersQuery } from "./api";
import { chapter, file, ID, lines, split } from "./modelFixture";
import { type ChaptersState, useChapters } from "./useChapters";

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
	since: boolean;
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
			since: false,
		});
		expect(result.current).toEqual({ kind: "off" });
		await act(async () => {});
		expect(calls).toHaveLength(0);
	});

	it("a review with no chapters field is off, with no request", async () => {
		const { result } = setup({
			target: current,
			data: review(undefined),
			since: false,
		});
		expect(result.current).toEqual({ kind: "off" });
		await act(async () => {});
		expect(calls).toHaveLength(0);
	});

	it("split: false gives none, with no request", async () => {
		const { result } = setup({
			target: current,
			data: review({ rev: "", split: false }),
			since: false,
		});
		expect(result.current).toEqual({ kind: "none", splitting: false });
		await act(async () => {});
		expect(calls).toHaveLength(0);
	});

	it("before the review arrives it is loading, never none", () => {
		const { result } = setup({
			target: current,
			data: undefined,
			since: false,
		});
		expect(result.current.kind).toBe("loading");
	});

	it("split: true with the read held is loading, never none, then ready", async () => {
		const { result } = setup({
			target: current,
			data: review({ rev: "a", split: true }),
			since: false,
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
			since: false,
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
			since: false,
		});
		await waitFor(() => expect(calls).toHaveLength(1));
		act(() => calls[0]?.release({ error: "boom" }, 500));
		await waitFor(() => expect(result.current.kind).toBe("failed"));
		const failed = result.current as Extract<ChaptersState, { kind: "failed" }>;
		act(() => failed.retry());
		await waitFor(() => expect(calls).toHaveLength(2));
		expect(result.current.kind).not.toBe("none");
		act(() => calls[1]?.release({ split: SPLIT }));
		await waitFor(() => expect(result.current.kind).toBe("ready"));
	});

	it("the reads are addressed as the review's", async () => {
		setup({
			target: { kind: "patchset", number: 2 },
			data: review({ rev: "a", split: true }),
			since: false,
		});
		await waitFor(() => expect(calls).toHaveLength(1));
		expect(calls[0]?.url).toBe("/api/chapters?patchset=2");
		cleanup();
		setup({
			target: { kind: "head", oid: "abc123" },
			data: review({ rev: "a", split: true }),
			since: false,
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
		const { result } = setup({ target: current, data, since: false }, client);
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
		const { result, rerender } = setup({ target: current, data, since: false });
		await waitFor(() => expect(calls).toHaveLength(1));
		act(() => calls[0]?.release({ split: SPLIT }));
		await waitFor(() => expect(result.current.kind).toBe("ready"));
		const before = (result.current as Extract<ChaptersState, { kind: "ready" }>)
			.model;
		// A head that became patch set 2: the same snapshot, a new target.
		rerender({ target: { kind: "patchset", number: 2 }, data, since: false });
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
			since: false,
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
			since: false,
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
			since: false,
		});
		await waitFor(() => expect(calls).toHaveLength(1));
		act(() => calls[0]?.release({ split: SPLIT }));
		await waitFor(() => expect(result.current.kind).toBe("ready"));
		// A start of a patch set: a new snapshot, the chapters ref as it was.
		rerender({
			target: current,
			data: review({ rev: "a", split: true }, "r2"),
			since: false,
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
				since: false,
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
				since: false,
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
				since: false,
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
				since: false,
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

	it("the since view says since when a split exists, none otherwise, with no request", async () => {
		const { result, rerender } = setup({
			target: current,
			data: review({ rev: "a", split: true }),
			since: true,
		});
		expect(result.current).toEqual({ kind: "since" });
		rerender({
			target: current,
			data: review({ rev: "", split: false }),
			since: true,
		});
		expect(result.current).toEqual({ kind: "none", splitting: false });
		await act(async () => {});
		expect(calls).toHaveLength(0);
	});

	it("the model is built once per split and review data", async () => {
		const data = review({ rev: "a", split: true });
		const { result, rerender } = setup({ target: current, data, since: false });
		await waitFor(() => expect(calls).toHaveLength(1));
		act(() => calls[0]?.release({ split: SPLIT }));
		await waitFor(() => expect(result.current.kind).toBe("ready"));
		const model = () =>
			(result.current as Extract<ChaptersState, { kind: "ready" }>).model;
		const first = model();
		rerender({ target: current, data, since: false });
		expect(model()).toBe(first);
		// A pending mark: the overlaid data, a new object of the same revision.
		const marked = { ...data, files: [...data.files] };
		rerender({ target: current, data: marked, since: false });
		expect(model()).not.toBe(first);
		expect(model().split).toBe(first.split);
	});
});
