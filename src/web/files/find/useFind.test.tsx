// @vitest-environment jsdom
import type { QueryClient } from "@tanstack/react-query";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { type ReactNode, useEffect, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heldJson } from "../../../../test/loading";
import { quietFor } from "../../../../test/sleep";
import { ARTIFACT_INDEX_BASE } from "../../../shared/artifacts";
import type { DiffLine, FileHunks, FileView } from "../../../shared/types";
import { hunksQuery } from "../../api";
import { newQueryClient } from "../../queryClient";
import { ignoreWhitespace, sideBySide } from "../../viewSettings";
import { contextRanges } from "../contextRanges";
import type { Hit, HitPos } from "./findInPr";
import { findState } from "./findState";
import { acquirePrefetcher } from "./hunksPrefetch";
import { useFind } from "./useFind";

const file = (
	index: number,
	removed: string[],
	added: string[],
	path = `${String.fromCharCode(97 + (index % 26))}${index}.txt`,
): FileView => ({
	index,
	path,
	status: "modified",
	binary: false,
	submodule: false,
	additions: added.length,
	deletions: removed.length,
	done: false,
	reviewed: false,
	crossedOff: false,
	clusters: [
		{
			key: `k${index}`,
			kind: "lines",
			oldStart: 2,
			oldCount: removed.length,
			newStart: 2,
			newCount: added.length,
			removed,
			added,
			lines: removed.length + added.length,
			state: "unreviewed",
		},
	],
});

/** The file's hunk: `before` as a context line 1, then its changed lines at 2. */
const hunksOf = (f: FileView, before: string): FileHunks => {
	const c = f.clusters[0] as FileView["clusters"][number];
	const lines: DiffLine[] = [
		{ kind: "context", oldNo: 1, newNo: 1, text: before },
		...c.removed.map(
			(text, i): DiffLine => ({
				kind: "del",
				oldNo: 2 + i,
				text,
				clusterKey: c.key,
			}),
		),
		...c.added.map(
			(text, i): DiffLine => ({
				kind: "add",
				newNo: 2 + i,
				text,
				clusterKey: c.key,
			}),
		),
	];
	return {
		newLineCount: 1 + c.added.length,
		hunks: [
			{
				oldStart: 1,
				oldCount: 1 + c.removed.length,
				newStart: 1,
				newCount: 1 + c.added.length,
				lines,
			},
		],
	} as FileHunks;
};

interface Batch {
	revision: string;
	/** The since view's patch set (`from`), null for the full diff. */
	from: string | null;
	indexes: number[];
	held: ReturnType<typeof heldJson>;
}

let client: QueryClient;
let batches: Batch[];
/** Held per-file hunks requests, in order (`/api/files/<n>/hunks`). */
let singles: { index: number; held: ReturnType<typeof heldJson> }[];
/** Held expanded-context requests, in order (`/api/files/<n>/context`). */
let contexts: {
	index: number;
	from: string | null;
	held: ReturnType<typeof heldJson>;
}[];

beforeEach(() => {
	findState.reset();
	contextRanges.reset();
	client = newQueryClient();
	batches = [];
	singles = [];
	contexts = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL) => {
			const url = new URL(String(input), "http://test");
			if (url.pathname === "/api/files/hunks") {
				const held = heldJson();
				batches.push({
					revision: url.searchParams.get("revision") ?? "",
					from: url.searchParams.get("from"),
					indexes: (url.searchParams.get("indexes") ?? "")
						.split(",")
						.map(Number),
					held,
				});
				return held.response;
			}
			const single = /^\/api\/files\/(\d+)\/hunks$/.exec(url.pathname);
			if (single) {
				const held = heldJson();
				singles.push({ index: Number(single[1]), held });
				return held.response;
			}
			const ctx = /^\/api\/files\/(\d+)\/context$/.exec(url.pathname);
			if (ctx) {
				const held = heldJson();
				contexts.push({
					index: Number(ctx[1]),
					from: url.searchParams.get("from"),
					held,
				});
				return held.response;
			}
			return new Response("{}", { status: 404 });
		}),
	);
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	ignoreWhitespace.reset();
	sideBySide.reset();
});

function renderFind(props: {
	revision: string;
	files: FileView[];
	openIndex: number | null;
	onStale?: () => Promise<string | undefined>;
	from?: number;
}) {
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>{children}</QueryClientProvider>
	);
	return renderHook((p: typeof props) => useFind({ ...p, active: true }), {
		wrapper,
		initialProps: props,
	});
}

const search = (term: string) =>
	act(() => {
		findState.open();
		findState.setTerm(term);
	});

describe("useFind", () => {
	it("on a prefetch shared with another reader (Used in), only its own files count as searching or failed", async () => {
		const files = [file(0, ["old"], ["save it"])];
		// Another reader holds the comparison's prefetch and asks file 7 too.
		const other = acquirePrefetcher(client, "r1", undefined, async () => false);
		other.p.queue([7]);
		await waitFor(() => expect(batches).toHaveLength(1));
		const { result } = renderFind({ revision: "r1", files, openIndex: 0 });
		search("save");
		await waitFor(() => expect(batches).toHaveLength(2));
		await act(async () => {
			batches[1]?.held.release({
				files: [{ index: 0, hunks: hunksOf(files[0] as FileView, "ctx") }],
			});
		});
		// File 7 is still out, but it isn't Find's: the search is final.
		await waitFor(() => expect(result.current.searching).toBe(false));
		await act(async () => {
			batches[0]?.held.release({}, 500);
		});
		await waitFor(() => expect(other.p.snapshot().failed).toEqual([7]));
		expect(result.current.failed).toBe(0);
		other.release();
	});

	it("searches paths and changed lines at once and counts context once the prefetch lands", async () => {
		const files = [file(0, ["old"], ["save it"]), file(1, ["x"], ["y"])];
		const { result } = renderFind({ revision: "r1", files, openIndex: null });
		search("save");
		await waitFor(() => expect(batches).toHaveLength(1));
		expect(result.current.count?.of).toBe(1);
		expect(result.current.searching).toBe(true);
		await act(async () => {
			batches[0]?.held.release({
				files: [
					{ index: 0, hunks: hunksOf(files[0] as FileView, "ctx") },
					{ index: 1, hunks: hunksOf(files[1] as FileView, "save me") },
				],
			});
		});
		await waitFor(() => expect(result.current.count?.of).toBe(2));
		expect(result.current.searching).toBe(false);
		expect(result.current.failed).toBe(0);
	});

	it("the since view searches the interdiff: no hit in lines changed before it, its own lines at its numbers, its own context", async () => {
		// The full diff changed line 2 to "early term"; since PS1 only line
		// 7 changed ("was later" in PS1 to "later term").
		const files = [file(0, ["old"], ["early term"])];
		const interdiff: FileHunks = {
			newLineCount: 9,
			hunks: [
				{
					oldStart: 6,
					oldCount: 2,
					newStart: 6,
					newCount: 2,
					lines: [
						{ kind: "context", oldNo: 6, newNo: 6, text: "ctx" },
						{ kind: "del", oldNo: 7, text: "was later" },
						{ kind: "add", newNo: 7, text: "later term" },
					],
				},
			],
		};
		// Expanded context: the full diff's and the since view's are apart.
		contextRanges.add("r1", 0, 20, 21);
		contextRanges.add("r1@since1", 0, 8, 9);
		const { result, rerender } = renderFind({
			revision: "r1",
			files,
			openIndex: null,
			from: 1,
		});
		search("early");
		await waitFor(() => expect(batches).toHaveLength(1));
		expect(batches[0]?.from).toBe("1");
		// While the interdiff loads, the full diff's clusters give no hit.
		expect(result.current.searching).toBe(true);
		expect(result.current.hits).toEqual([]);
		await waitFor(() => expect(contexts).toHaveLength(1));
		expect(contexts[0]?.from).toBe("1");
		await act(async () => {
			batches[0]?.held.release({ files: [{ index: 0, hunks: interdiff }] });
			contexts[0]?.held.release([
				{ kind: "context", oldNo: 8, newNo: 8, text: "later ctx" },
			]);
		});
		await waitFor(() => expect(result.current.searching).toBe(false));
		expect(result.current.count?.of).toBe(0);
		expect(client.getQueryData(hunksQuery("r1", 0, 1).queryKey)).toEqual(
			interdiff,
		);
		expect(client.getQueryData(hunksQuery("r1", 0).queryKey)).toBeUndefined();
		search("later");
		await waitFor(() => expect(result.current.count?.of).toBe(3));
		expect(result.current.hits.map((h) => [h.side, h.line, h.col])).toEqual([
			["LEFT", 7, 4],
			["RIGHT", 7, 0],
			["RIGHT", 8, 0],
		]);
		const current = result.current.diffOf(0)?.current;
		expect(current).toEqual({ old: true, line: 7 });
		// The full diff: its own hunks, asked without from, find "early".
		rerender({ revision: "r1", files, openIndex: null, from: undefined });
		search("early");
		await waitFor(() => expect(batches).toHaveLength(2));
		expect(batches[1]?.from).toBeNull();
		// And its own expanded range, not the since view's.
		await waitFor(() => expect(contexts).toHaveLength(2));
		expect(contexts[1]?.from).toBeNull();
		await act(async () => {
			batches[1]?.held.release({
				files: [{ index: 0, hunks: hunksOf(files[0] as FileView, "z") }],
			});
			contexts[1]?.held.release([
				{ kind: "context", oldNo: 20, newNo: 20, text: "z" },
			]);
		});
		await waitFor(() => expect(result.current.searching).toBe(false));
		await waitFor(() => expect(result.current.count?.of).toBe(1));
		expect(result.current.hits[0]).toMatchObject({ side: "RIGHT", line: 2 });
	});

	it("the caret after typing is the open file's first hit, unshown; a step shows it, the next moves", async () => {
		const files = [file(0, [], ["save"]), file(1, [], ["a save b save"])];
		const { result } = renderFind({ revision: "r1", files, openIndex: 1 });
		search("save");
		const caret = result.current.caret;
		expect(caret?.pos).toEqual({ index: 1, side: "RIGHT", line: 2, col: 2 });
		expect(caret?.shown).toBe(false);
		expect(result.current.count).toEqual({ at: 2, of: 3 });
		let hit: ReturnType<typeof result.current.step> = null;
		act(() => {
			hit = result.current.step(1);
		});
		expect(hit).toMatchObject({ index: 1, line: 2, col: 2 });
		expect(result.current.caret).toEqual({ pos: caret?.pos, shown: true });
		expect(result.current.count).toEqual({ at: 2, of: 3 });
		act(() => {
			result.current.step(1);
		});
		expect(result.current.caret?.pos).toEqual({
			index: 1,
			side: "RIGHT",
			line: 2,
			col: 9,
		});
		expect(result.current.count).toEqual({ at: 3, of: 3 });
		// The marks on the open file's line: the current one painted so.
		expect(result.current.diffOf(1)?.marksOf("RIGHT", 2)).toEqual([
			{ from: 2, to: 6, current: false },
			{ from: 9, to: 13, current: true },
		]);
		expect(result.current.diffOf(1)?.current).toEqual({
			old: false,
			line: 2,
		});
	});

	it("the first step after typing moves on when the caret's hit is already seen, and goes to it when not", () => {
		const files = [file(0, [], ["save"]), file(1, [], ["a save b save"])];
		const { result } = renderFind({ revision: "r1", files, openIndex: 1 });
		search("save");
		const caret = result.current.caret;
		expect(caret?.pos).toMatchObject({ index: 1, col: 2 });
		const asked: unknown[] = [];
		let hit: ReturnType<typeof result.current.step> = null;
		act(() => {
			hit = result.current.step(1, (h) => {
				asked.push(h);
				return true;
			});
		});
		// Asked about the caret's own hit, which is seen: on to the next.
		expect(asked).toEqual([expect.objectContaining({ index: 1, col: 2 })]);
		expect(hit).toMatchObject({ index: 1, col: 9 });
		expect(result.current.count).toEqual({ at: 3, of: 3 });

		// Typing again: unseen, the first Shift+Enter goes to the caret itself.
		act(() => findState.setTerm("sav"));
		act(() => {
			hit = result.current.step(-1, () => false);
		});
		expect(hit).toMatchObject({ index: 1, col: 2 });
		// Seen and stepping back: the hit before it.
		act(() => findState.setTerm("save"));
		act(() => {
			hit = result.current.step(-1, () => true);
		});
		expect(hit).toMatchObject({ index: 0, col: 0 });
		// A shown caret isn't asked about.
		const again = vi.fn(() => true);
		act(() => {
			hit = result.current.step(1, again);
		});
		expect(again).not.toHaveBeenCalled();
		expect(hit).toMatchObject({ index: 1, col: 2 });
	});

	it("a file opened after typing moves the caret to its start: Next goes to its first hit, Previous to its last; typing again starts from it (CAR-298)", () => {
		const files = [
			file(0, [], ["save", "save"]),
			file(1, [], ["nothing"]),
			file(2, [], ["save", "x save"]),
		];
		const { result, rerender } = renderFind({
			revision: "r1",
			files,
			openIndex: 0,
		});
		search("save");
		expect(result.current.count).toEqual({ at: 1, of: 4 });
		// A reviewer's open: the caret sits at file 2's start, unshown, the
		// count on the hit Next goes to; nothing is stepped to.
		rerender({ revision: "r1", files, openIndex: 2 });
		expect(result.current.caret).toMatchObject({
			pos: { index: 2, line: 2 },
			shown: false,
		});
		expect(result.current.count).toEqual({ at: 3, of: 4 });
		let hit: ReturnType<typeof result.current.step> = null;
		act(() => {
			hit = result.current.step(-1, () => true);
		});
		expect(hit).toMatchObject({ index: 2, line: 3 });
		expect(result.current.count).toEqual({ at: 4, of: 4 });

		// File 1 has none: Previous goes to the last hit before it…
		rerender({ revision: "r1", files, openIndex: 1 });
		act(() => {
			hit = result.current.step(-1);
		});
		expect(hit).toMatchObject({ index: 0, line: 3 });
		// …and Next, after opening it again, to the first after it.
		rerender({ revision: "r1", files, openIndex: null });
		rerender({ revision: "r1", files, openIndex: 1 });
		act(() => {
			hit = result.current.step(1, () => false);
		});
		expect(hit).toMatchObject({ index: 2, line: 2 });

		// Typing again starts from the open file.
		rerender({ revision: "r1", files, openIndex: 0 });
		act(() => findState.setTerm("sav"));
		expect(result.current.caret?.pos.index).toBe(0);
	});

	it("a step that opens its hit's file keeps the caret on that hit (CAR-298)", () => {
		const files = [file(0, [], ["save"]), file(1, [], ["save", "save"])];
		const { result, rerender } = renderFind({
			revision: "r1",
			files,
			openIndex: 0,
		});
		search("save");
		act(() => {
			result.current.step(1, () => true);
		});
		expect(result.current.caret).toMatchObject({
			pos: { index: 1, line: 2 },
			shown: true,
		});
		// The page opens the file the step went into.
		rerender({ revision: "r1", files, openIndex: 1 });
		act(() => {
			result.current.step(1);
		});
		expect(result.current.caret?.pos).toMatchObject({ index: 1, line: 3 });
		expect(result.current.count).toEqual({ at: 3, of: 3 });
		// Previous and Next again: on from the caret, never the file's start.
		act(() => {
			result.current.step(-1);
		});
		expect(result.current.count).toEqual({ at: 2, of: 3 });
	});

	it("an opened file's hits that arrive after the open count from its start (CAR-298)", async () => {
		const files = [
			file(0, [], ["save"]),
			file(1, [], ["x"]),
			file(2, [], ["save"]),
		];
		const { result, rerender } = renderFind({
			revision: "r1",
			files,
			openIndex: 0,
		});
		search("save");
		await waitFor(() => expect(batches).toHaveLength(1));
		// File 1 opened while its hunks are held: the caret is on file 2's hit.
		rerender({ revision: "r1", files, openIndex: 1 });
		expect(result.current.caret?.pos.index).toBe(2);
		expect(result.current.count).toEqual({ at: 2, of: 2 });
		await act(async () => {
			batches[0]?.held.release({
				files: files.map((f) => ({
					index: f.index,
					hunks: hunksOf(f, f.index === 1 ? "save here" : "z"),
				})),
			});
		});
		// Its context line's hit came: the caret is at it, Next goes to it.
		await waitFor(() => expect(result.current.count).toEqual({ at: 2, of: 3 }));
		expect(result.current.caret?.pos).toMatchObject({ index: 1, line: 1 });
		let hit: ReturnType<typeof result.current.step> = null;
		act(() => {
			hit = result.current.step(1);
		});
		expect(hit).toMatchObject({ index: 1, line: 1 });
	});

	it("keeps the caret on the same characters when hits arrive before it", async () => {
		const files = [file(0, [], ["save"]), file(1, [], ["y"])];
		const { result } = renderFind({ revision: "r1", files, openIndex: 0 });
		search("save");
		act(() => {
			result.current.step(1);
		});
		const pos = result.current.caret?.pos;
		expect(pos).toEqual({ index: 0, side: "RIGHT", line: 2, col: 0 });
		expect(result.current.count).toEqual({ at: 1, of: 1 });
		await waitFor(() => expect(batches).toHaveLength(1));
		await act(async () => {
			batches[0]?.held.release({
				files: [
					{ index: 0, hunks: hunksOf(files[0] as FileView, "save first") },
					{ index: 1, hunks: hunksOf(files[1] as FileView, "z") },
				],
			});
		});
		await waitFor(() => expect(result.current.count).toEqual({ at: 2, of: 2 }));
		expect(result.current.caret).toEqual({ pos, shown: true });
	});

	it("unified with Ignore whitespace counts a whitespace-only pair once; a view switch keeps the current hit", async () => {
		act(() => {
			ignoreWhitespace.set(true);
			sideBySide.set(true);
		});
		const files = [file(0, ["save(a) save"], ["  save(a)  save"])];
		const { result } = renderFind({ revision: "r1", files, openIndex: 0 });
		search("save");
		await waitFor(() => expect(batches).toHaveLength(1));
		await act(async () => {
			batches[0]?.held.release({
				files: [{ index: 0, hunks: hunksOf(files[0] as FileView, "ctx") }],
			});
		});
		await waitFor(() => expect(result.current.searching).toBe(false));
		// Side by side: both texts show, both count.
		expect(result.current.count).toEqual({ at: 1, of: 4 });
		act(() => {
			result.current.step(1);
			result.current.step(1);
		});
		expect(result.current.caret).toEqual({
			pos: { index: 0, side: "LEFT", line: 2, col: 8 },
			shown: true,
		});
		// Unified: the `~` row shows the new text only; the old side's second
		// hit becomes the row's second shown one, not the top.
		act(() => sideBySide.set(false));
		expect(result.current.count).toEqual({ at: 2, of: 2 });
		expect(result.current.caret).toEqual({
			pos: { index: 0, side: "RIGHT", line: 2, col: 11 },
			shown: true,
		});
		expect(result.current.tree.counts.get(0)).toBe(2);
		expect(result.current.diffOf(0)?.marksOf("LEFT", 2)).toEqual([]);
		act(() => {
			result.current.step(-1);
		});
		expect(result.current.count).toEqual({ at: 1, of: 2 });
		// Back to side by side: N grows, the current hit stays.
		act(() => sideBySide.set(true));
		expect(result.current.count).toEqual({ at: 3, of: 4 });
		expect(result.current.caret?.pos).toEqual({
			index: 0,
			side: "RIGHT",
			line: 2,
			col: 2,
		});
		// Ignore whitespace off: both count in unified too.
		act(() => {
			sideBySide.set(false);
			ignoreWhitespace.set(false);
		});
		expect(result.current.count).toEqual({ at: 3, of: 4 });
	});

	it("turning Ignore whitespace on in unified moves a current old-side hit onto its `~` row", async () => {
		const files = [file(0, ["save(a) save"], ["  save(a)  save"])];
		const { result } = renderFind({ revision: "r1", files, openIndex: 0 });
		search("save");
		await waitFor(() => expect(batches).toHaveLength(1));
		await act(async () => {
			batches[0]?.held.release({
				files: [{ index: 0, hunks: hunksOf(files[0] as FileView, "ctx") }],
			});
		});
		await waitFor(() => expect(result.current.searching).toBe(false));
		// Unified, Ignore whitespace off: two rows, both count.
		expect(result.current.count).toEqual({ at: 1, of: 4 });
		act(() => {
			result.current.step(1);
			result.current.step(1);
		});
		expect(result.current.caret?.pos).toEqual({
			index: 0,
			side: "LEFT",
			line: 2,
			col: 8,
		});
		act(() => ignoreWhitespace.set(true));
		expect(result.current.count).toEqual({ at: 2, of: 2 });
		expect(result.current.caret).toEqual({
			pos: { index: 0, side: "RIGHT", line: 2, col: 11 },
			shown: true,
		});
	});

	it("a current hit moved onto its `~` row stays there: side by side again, or Ignore whitespace off", async () => {
		act(() => {
			ignoreWhitespace.set(true);
			sideBySide.set(true);
		});
		const files = [file(0, ["save(a) save"], ["  save(a)  save"])];
		const { result } = renderFind({ revision: "r1", files, openIndex: 0 });
		search("save");
		await waitFor(() => expect(batches).toHaveLength(1));
		await act(async () => {
			batches[0]?.held.release({
				files: [{ index: 0, hunks: hunksOf(files[0] as FileView, "ctx") }],
			});
		});
		await waitFor(() => expect(result.current.searching).toBe(false));
		act(() => {
			result.current.step(1);
			result.current.step(1);
		});
		expect(result.current.caret?.pos).toMatchObject({ side: "LEFT", col: 8 });
		const moved = {
			pos: { index: 0, side: "RIGHT", line: 2, col: 11 },
			shown: true,
		};
		act(() => sideBySide.set(false));
		expect(result.current.caret).toEqual(moved);
		// Back to side by side: still the new side's hit, not the old one.
		act(() => sideBySide.set(true));
		expect(result.current.caret).toEqual(moved);
		expect(result.current.count).toEqual({ at: 4, of: 4 });
		// Unified again, then Ignore whitespace off: the same.
		act(() => sideBySide.set(false));
		act(() => ignoreWhitespace.set(false));
		expect(result.current.caret).toEqual(moved);
		expect(result.current.count).toEqual({ at: 4, of: 4 });
		// And the next step goes on from it.
		act(() => {
			result.current.step(1);
		});
		expect(result.current.count).toEqual({ at: 1, of: 4 });
	});

	it("a current hit moved off its row (whitespace differs in the term) doesn't stick: back in side by side it is the old side's again", async () => {
		act(() => {
			ignoreWhitespace.set(true);
			sideBySide.set(true);
		});
		// "e o" is on the old side of the pair (line 2) and on added line 3,
		// not on the pair's new side ("saveother").
		const files = [file(0, ["save other"], ["saveother", "save other x"])];
		const { result } = renderFind({ revision: "r1", files, openIndex: 0 });
		search("e o");
		await waitFor(() => expect(batches).toHaveLength(1));
		await act(async () => {
			batches[0]?.held.release({
				files: [{ index: 0, hunks: hunksOf(files[0] as FileView, "ctx") }],
			});
		});
		await waitFor(() => expect(result.current.searching).toBe(false));
		expect(result.current.count).toEqual({ at: 1, of: 2 });
		act(() => {
			result.current.step(1);
		});
		const old = { index: 0, side: "LEFT", line: 2, col: 3 };
		expect(result.current.caret).toEqual({ pos: old, shown: true });
		act(() => sideBySide.set(false));
		expect(result.current.count).toEqual({ at: 1, of: 1 });
		expect(result.current.caret).toEqual({
			pos: { index: 0, side: "RIGHT", line: 3, col: 3 },
			shown: false,
		});
		act(() => sideBySide.set(true));
		expect(result.current.caret).toEqual({ pos: old, shown: true });
		expect(result.current.count).toEqual({ at: 1, of: 2 });
	});

	it("restarts the prefetch for a new revision and stops it on close", async () => {
		// More files than two batches: a third waits its turn.
		const files = Array.from({ length: 60 }, (_, i) => file(i, [], ["y"]));
		const { result, rerender } = renderFind({
			revision: "r1",
			files,
			openIndex: null,
		});
		search("save");
		await waitFor(() => expect(batches).toHaveLength(2));
		rerender({ revision: "r2", files, openIndex: null });
		await waitFor(() => expect(batches).toHaveLength(4));
		expect(batches.slice(2).map((b) => b.revision)).toEqual(["r2", "r2"]);
		await act(async () => {
			batches[0]?.held.release({ error: "stale" }, 409);
			batches[1]?.held.release({ error: "stale" }, 409);
		});
		expect(result.current.failed).toBe(0);
		expect(result.current.searching).toBe(true);
		act(() => findState.close());
		const answer = (b: Batch | undefined) => ({
			files: (b?.indexes ?? []).map((index) => ({
				index,
				hunks: hunksOf(files[index] as FileView, ""),
			})),
		});
		await act(async () => {
			batches[2]?.held.release(answer(batches[2]));
			batches[3]?.held.release(answer(batches[3]));
		});
		// Give a request that shouldn't come every chance to.
		await act(() => quietFor(20, "a batch asked after closing"));
		expect(batches).toHaveLength(4);
		expect(result.current.searching).toBe(false);
	});

	it("a 409 keeps searching, counts nothing failed and asks the page to read the review again", async () => {
		const files = [file(0, [], ["save"]), file(1, [], ["y"])];
		// The page's read of the review, still out.
		const onStale = vi.fn(() => new Promise<string | undefined>(() => {}));
		const { result } = renderFind({
			revision: "r1",
			files,
			openIndex: null,
			onStale,
		});
		search("save");
		await waitFor(() => expect(batches).toHaveLength(1));
		await act(async () => {
			batches[0]?.held.release({ error: "stale" }, 409);
		});
		await waitFor(() => expect(onStale).toHaveBeenCalledTimes(1));
		expect(result.current.searching).toBe(true);
		expect(result.current.failed).toBe(0);
	});

	it("after a 409, when the review read comes back on the same revision (its session replaced, CAR-489), the files are asked once more; a 409 again counts them failed", async () => {
		const files = [file(0, [], ["save"]), file(1, [], ["y"])];
		const onStale = vi.fn(() => Promise.resolve("r1"));
		const { result } = renderFind({
			revision: "r1",
			files,
			openIndex: null,
			onStale,
		});
		search("save");
		await waitFor(() => expect(batches).toHaveLength(1));
		await act(async () => {
			batches[0]?.held.release({ error: "stale" }, 409);
		});
		await waitFor(() => expect(batches).toHaveLength(2));
		expect(batches[1]?.indexes).toEqual([0, 1]);
		expect(result.current.searching).toBe(true);
		expect(result.current.failed).toBe(0);
		await act(async () => {
			batches[1]?.held.release({ error: "stale" }, 409);
		});
		await waitFor(() => expect(result.current.failed).toBe(2));
		expect(onStale).toHaveBeenCalledTimes(2);
		expect(result.current.searching).toBe(false);
	});

	it.each([["fails", () => Promise.reject(new Error("down"))]])(
		"after a 409, when the review read %s, the files count as failed and Retry asks again",
		async (_, answer) => {
			const files = [file(0, [], ["save"]), file(1, [], ["y"])];
			const onStale = vi.fn(answer);
			const { result } = renderFind({
				revision: "r1",
				files,
				openIndex: null,
				onStale,
			});
			search("save");
			await waitFor(() => expect(batches).toHaveLength(1));
			await act(async () => {
				batches[0]?.held.release({ error: "stale" }, 409);
			});
			await waitFor(() => expect(result.current.failed).toBe(2));
			expect(result.current.searching).toBe(false);
			act(() => result.current.retry());
			await waitFor(() => expect(batches).toHaveLength(2));
			expect(batches[1]?.indexes).toEqual([0, 1]);
			expect(result.current.searching).toBe(true);
		},
	);

	it("searching from the first render of a new revision (the old prefetch, done, never counts)", async () => {
		const files = [file(0, [], ["save"])];
		const seen: { revision: string; searching: boolean }[] = [];
		const { result, rerender } = renderHook(
			(p: { revision: string }) => {
				const f = useFind({
					revision: p.revision,
					files,
					openIndex: null,
					active: true,
				});
				seen.push({ revision: p.revision, searching: f.searching });
				return f;
			},
			{
				wrapper: ({ children }: { children: ReactNode }) => (
					<QueryClientProvider client={client}>{children}</QueryClientProvider>
				),
				initialProps: { revision: "r1" },
			},
		);
		search("save");
		await waitFor(() => expect(batches).toHaveLength(1));
		await act(async () => {
			batches[0]?.held.release({
				files: [{ index: 0, hunks: hunksOf(files[0] as FileView, "z") }],
			});
		});
		await waitFor(() => expect(result.current.searching).toBe(false));
		seen.length = 0;
		rerender({ revision: "r2" });
		expect(seen.length).toBeGreaterThan(0);
		expect(seen.every((r) => r.searching)).toBe(true);
	});

	it("searches the typed term deferred, and keeps searching while the results trail it", async () => {
		const files = [file(0, [], ["ab", "abc"], "zz.txt")];
		const seen: { typed: string; of: number; searching: boolean }[] = [];
		renderHook(
			() => {
				const f = useFind({
					revision: "r1",
					files,
					openIndex: null,
					active: true,
				});
				seen.push({
					typed: f.state.term,
					of: f.count?.of ?? -1,
					searching: f.searching,
				});
				return f;
			},
			{
				wrapper: ({ children }: { children: ReactNode }) => (
					<QueryClientProvider client={client}>{children}</QueryClientProvider>
				),
			},
		);
		search("ab");
		await waitFor(() => expect(batches).toHaveLength(1));
		await act(async () => {
			batches[0]?.held.release({
				files: [{ index: 0, hunks: hunksOf(files[0] as FileView, "z") }],
			});
		});
		await waitFor(() => expect(seen.at(-1)?.searching).toBe(false));
		expect(seen.at(-1)?.of).toBe(2);
		seen.length = 0;
		act(() => findState.setTerm("abc"));
		expect(seen.at(-1)).toEqual({ typed: "abc", of: 1, searching: false });
		// A render for the new term with the old term's results came first
		// (typing stays responsive), and it showed the spinner.
		const trailing = seen.filter((r) => r.typed === "abc" && r.of === 2);
		expect(trailing.length).toBeGreaterThan(0);
		expect(trailing.every((r) => r.searching)).toBe(true);
	});

	it("a step while the results trail the typed term steps through the typed term's hits", async () => {
		const files = [
			file(0, [], ["ab"], "zz.txt"),
			file(1, [], ["abc"], "yy.txt"),
		];
		const steps: (Hit | null)[] = [];
		const { result } = renderHook(
			() => {
				const f = useFind({
					revision: "r1",
					files,
					openIndex: null,
					active: true,
				});
				const fired = useRef(false);
				// Enter right after typing: between the keystroke's render and
				// the deferred search's.
				useEffect(() => {
					if (f.state.term !== "abc" || !f.searching || fired.current) return;
					fired.current = true;
					steps.push(f.step(1));
				});
				return f;
			},
			{
				wrapper: ({ children }: { children: ReactNode }) => (
					<QueryClientProvider client={client}>{children}</QueryClientProvider>
				),
			},
		);
		search("ab");
		await waitFor(() => expect(batches).toHaveLength(1));
		await act(async () => {
			batches[0]?.held.release({
				files: files.map((f) => ({ index: f.index, hunks: hunksOf(f, "z") })),
			});
		});
		await waitFor(() => expect(result.current.searching).toBe(false));
		act(() => findState.setTerm("abc"));
		expect(steps).toHaveLength(1);
		expect(steps[0]).toMatchObject({
			index: 1,
			side: "RIGHT",
			line: 2,
			col: 0,
		});
		await waitFor(() => expect(result.current.searching).toBe(false));
		expect(result.current.caret).toEqual({
			pos: { index: 1, side: "RIGHT", line: 2, col: 0 },
			shown: true,
		});
		expect(result.current.count).toEqual({ at: 1, of: 1 });
	});

	it("a step into another file while the results trail the typed term gives that file its step and its current hit in the same render (CAR-342)", async () => {
		const files = [
			file(0, [], ["ab"], "zz.txt"),
			file(1, [], ["x", "abc"], "yy.txt"),
		];
		// Every render of file 1's DiffFind: a step (stepSeq) must never show
		// before its current hit does, or DiffBody spends it with no line to
		// scroll to.
		const seen: { seq: number; line: number | undefined }[] = [];
		let openIndex = 0;
		const { result, rerender } = renderHook(
			() => {
				const f = useFind({ revision: "r1", files, openIndex, active: true });
				const d = f.diffOf(1);
				seen.push({ seq: d?.stepSeq ?? 0, line: d?.current?.line });
				const fired = useRef(false);
				useEffect(() => {
					if (f.state.term !== "abc" || !f.searching || fired.current) return;
					fired.current = true;
					const hit = f.step(1);
					// The page opens the hit's file and takes the step into it.
					if (hit) {
						openIndex = hit.index;
						f.stepInto(hit.index);
					}
				});
				return f;
			},
			{
				wrapper: ({ children }: { children: ReactNode }) => (
					<QueryClientProvider client={client}>{children}</QueryClientProvider>
				),
			},
		);
		search("ab");
		await waitFor(() => expect(batches).toHaveLength(1));
		await act(async () => {
			batches[0]?.held.release({
				files: files.map((f) => ({ index: f.index, hunks: hunksOf(f, "z") })),
			});
		});
		await waitFor(() => expect(result.current.searching).toBe(false));
		seen.length = 0;
		act(() => findState.setTerm("abc"));
		rerender();
		await waitFor(() => expect(result.current.searching).toBe(false));
		const stepped = seen.filter((r) => r.seq !== 0);
		expect(stepped.length).toBeGreaterThan(0);
		expect(stepped.every((r) => r.line === 3)).toBe(true);
		expect(result.current.caret).toEqual({
			pos: { index: 1, side: "RIGHT", line: 3, col: 0 },
			shown: true,
		});
	});

	it("typing ends a step's caret: back to a term stepped in before, the caret starts over and the search is deferred again (CAR-342)", async () => {
		const files = [file(0, [], ["ab", "ab x", "ab y"], "zz.txt")];
		const seen: { typed: string; at: number; searching: boolean }[] = [];
		const { result } = renderHook(
			() => {
				const f = useFind({
					revision: "r1",
					files,
					openIndex: null,
					active: true,
				});
				seen.push({
					typed: f.state.term,
					at: f.count?.at ?? -1,
					searching: f.searching,
				});
				return f;
			},
			{
				wrapper: ({ children }: { children: ReactNode }) => (
					<QueryClientProvider client={client}>{children}</QueryClientProvider>
				),
			},
		);
		search("ab");
		await waitFor(() => expect(batches).toHaveLength(1));
		await act(async () => {
			batches[0]?.held.release({
				files: [{ index: 0, hunks: hunksOf(files[0] as FileView, "z") }],
			});
		});
		await waitFor(() => expect(result.current.searching).toBe(false));
		act(() => {
			result.current.step(1);
		});
		act(() => {
			result.current.step(1);
		});
		expect(result.current.count).toEqual({ at: 2, of: 3 });
		act(() => findState.setTerm("abx"));
		await waitFor(() => expect(result.current.searching).toBe(false));
		seen.length = 0;
		// Backspace: "ab" again.
		act(() => findState.setTerm("ab"));
		await waitFor(() => expect(result.current.searching).toBe(false));
		// The keystroke's render trails (the search deferred, not run in it).
		expect(seen.find((r) => r.typed === "ab")?.searching).toBe(true);
		expect(result.current.count).toEqual({ at: 1, of: 3 });
	});

	it("Enter right after typing asks about the typed term's caret, not the trailing one in view", async () => {
		// "sav": its first hit (the line with "sav") is in view; "save": its
		// first hit is on the next line, off screen.
		const files = [file(0, [], ["sav", "x save"], "zz.txt")];
		const asked: Hit[] = [];
		const steps: (Hit | null)[] = [];
		let svLine = -1;
		const { result } = renderHook(
			() => {
				const f = useFind({
					revision: "r1",
					files,
					openIndex: 0,
					active: true,
				});
				const fired = useRef(false);
				useEffect(() => {
					if (f.state.term !== "save" || !f.searching || fired.current) return;
					fired.current = true;
					steps.push(
						f.step(1, (h) => {
							asked.push(h);
							return h.line === svLine;
						}),
					);
				});
				return f;
			},
			{
				wrapper: ({ children }: { children: ReactNode }) => (
					<QueryClientProvider client={client}>{children}</QueryClientProvider>
				),
			},
		);
		search("sav");
		await waitFor(() => expect(batches).toHaveLength(1));
		await act(async () => {
			batches[0]?.held.release({
				files: files.map((f) => ({ index: f.index, hunks: hunksOf(f, "z") })),
			});
		});
		await waitFor(() => expect(result.current.searching).toBe(false));
		svLine = result.current.caret?.pos.line ?? -1;
		expect(result.current.caret?.pos.col).toBe(0);
		act(() => findState.setTerm("save"));
		expect(steps).toHaveLength(1);
		// Asked about "save"'s caret (off screen): gone to, not passed over.
		expect(asked).toEqual([
			expect.objectContaining({ line: svLine + 1, col: 2 }),
		]);
		expect(steps[0]).toMatchObject({ index: 0, line: svLine + 1, col: 2 });
	});

	it("keeps a file's DiffFind the same object while its hits and caret don't change", async () => {
		const files = [file(0, [], ["save"]), file(1, [], ["y"])];
		const { result } = renderFind({ revision: "r1", files, openIndex: 0 });
		search("save");
		const before = result.current.diffOf(0);
		expect(before?.current).toEqual({ old: false, line: 2 });
		await waitFor(() => expect(batches).toHaveLength(1));
		await act(async () => {
			batches[0]?.held.release({
				files: [
					{ index: 0, hunks: hunksOf(files[0] as FileView, "z") },
					{ index: 1, hunks: hunksOf(files[1] as FileView, "save") },
				],
			});
		});
		await waitFor(() => expect(result.current.count?.of).toBe(2));
		expect(result.current.diffOf(0)).toBe(before);
		expect(result.current.diffOf(1)?.marksOf("RIGHT", 1)).toHaveLength(1);
	});

	it("reports failed batches and asks again on retry", async () => {
		const files = [file(0, [], ["save"]), file(1, [], ["y"])];
		const { result } = renderFind({ revision: "r1", files, openIndex: null });
		search("save");
		await waitFor(() => expect(batches).toHaveLength(1));
		await act(async () => {
			batches[0]?.held.release({ error: "boom" }, 500);
		});
		await waitFor(() => expect(result.current.failed).toBe(2));
		expect(result.current.count).toEqual({ at: 1, of: 1 });
		expect(result.current.searching).toBe(false);
		act(() => result.current.retry());
		await waitFor(() => expect(batches).toHaveLength(2));
		expect(batches[1]?.indexes).toEqual([0, 1]);
		expect(result.current.failed).toBe(0);
		expect(result.current.searching).toBe(true);
	});
	it("a file the prefetch failed that its own request then answered (opened) no longer counts as failed", async () => {
		const files = [file(0, [], ["save"]), file(1, [], ["y"])];
		const { result } = renderFind({ revision: "r1", files, openIndex: null });
		search("save");
		await waitFor(() => expect(batches).toHaveLength(1));
		await act(async () => {
			batches[0]?.held.release({ error: "boom" }, 500);
		});
		await waitFor(() => expect(result.current.failed).toBe(2));
		// The reviewer opens file 0: its diff asks for its hunks.
		void client.prefetchQuery(hunksQuery("r1", 0));
		await waitFor(() => expect(singles).toHaveLength(1));
		await act(async () => {
			singles[0]?.held.release(hunksOf(files[0] as FileView, "save it"));
		});
		await waitFor(() => expect(result.current.count?.of).toBe(2));
		expect(result.current.failed).toBe(1);
	});

	it("fetches an expanded range that isn't loaded (dropped while the bar was closed), searching until it lands", async () => {
		const files = [file(0, [], ["y"])];
		// The file was expanded earlier; its lines have since been dropped.
		contextRanges.add("r1", 0, 10, 12);
		const { result } = renderFind({ revision: "r1", files, openIndex: null });
		search("save");
		await waitFor(() => expect(contexts).toHaveLength(1));
		await waitFor(() => expect(batches).toHaveLength(1));
		await act(async () => {
			batches[0]?.held.release({
				files: [{ index: 0, hunks: hunksOf(files[0] as FileView, "z") }],
			});
		});
		// Give the prefetch's answer every chance to land.
		await act(() => quietFor(20, "the search ending before the context lands"));
		expect(result.current.searching).toBe(true);
		await act(async () => {
			contexts[0]?.held.release([
				{ kind: "context", oldNo: 10, newNo: 10, text: "save here" },
			]);
		});
		await waitFor(() => expect(result.current.searching).toBe(false));
		expect(result.current.count?.of).toBe(1);
		expect(result.current.failed).toBe(0);
	});

	it("counts a file whose expanded range failed, and asks again on retry", async () => {
		const files = [file(0, [], ["y"])];
		contextRanges.add("r1", 0, 10, 12);
		const { result } = renderFind({ revision: "r1", files, openIndex: null });
		search("save");
		await waitFor(() => expect(contexts).toHaveLength(1));
		await waitFor(() => expect(batches).toHaveLength(1));
		await act(async () => {
			batches[0]?.held.release({
				files: [{ index: 0, hunks: hunksOf(files[0] as FileView, "z") }],
			});
			contexts[0]?.held.release({ error: "boom" }, 500);
		});
		await waitFor(() => expect(result.current.failed).toBe(1));
		expect(result.current.searching).toBe(false);
		act(() => result.current.retry());
		await waitFor(() => expect(contexts).toHaveLength(2));
		expect(result.current.searching).toBe(true);
		await act(async () => {
			contexts[1]?.held.release([
				{ kind: "context", oldNo: 10, newNo: 10, text: "save here" },
			]);
		});
		await waitFor(() => expect(result.current.failed).toBe(0));
		expect(result.current.searching).toBe(false);
		expect(result.current.count?.of).toBe(1);
	});

	it("keeps searching while the open file's own hunks are still on their way", async () => {
		const files = [file(0, [], ["save"]), file(1, [], ["y"])];
		// The open file's diff asked for its hunks before the bar opened.
		void client.prefetchQuery(hunksQuery("r1", 0));
		await waitFor(() => expect(singles).toHaveLength(1));
		const { result } = renderFind({ revision: "r1", files, openIndex: 0 });
		search("save");
		await waitFor(() => expect(batches).toHaveLength(1));
		// The prefetch leaves the file being fetched to its own request.
		expect(batches[0]?.indexes).toEqual([1]);
		expect(result.current.searching).toBe(true);
		await act(async () => {
			batches[0]?.held.release({
				files: [{ index: 1, hunks: hunksOf(files[1] as FileView, "z") }],
			});
		});
		// Give the prefetch's answer every chance to land.
		await act(() =>
			quietFor(20, "the search ending before the open file's lines land"),
		);
		expect(result.current.searching).toBe(true);
		await act(async () => {
			singles[0]?.held.release(hunksOf(files[0] as FileView, "save too"));
		});
		await waitFor(() => expect(result.current.searching).toBe(false));
		expect(result.current.count?.of).toBe(2);
	});

	it("counts the open file whose own hunks request failed, and asks again on retry", async () => {
		const files = [file(0, [], ["save"]), file(1, [], ["y"])];
		void client.prefetchQuery(hunksQuery("r1", 0));
		await waitFor(() => expect(singles).toHaveLength(1));
		const { result } = renderFind({ revision: "r1", files, openIndex: 0 });
		search("save");
		await waitFor(() => expect(batches).toHaveLength(1));
		await act(async () => {
			batches[0]?.held.release({
				files: [{ index: 1, hunks: hunksOf(files[1] as FileView, "z") }],
			});
			singles[0]?.held.release({ error: "boom" }, 500);
		});
		await waitFor(() => expect(result.current.failed).toBe(1));
		expect(result.current.searching).toBe(false);
		// Only while there's a term.
		act(() => findState.setTerm(""));
		expect(result.current.failed).toBe(0);
		act(() => findState.setTerm("save"));
		expect(result.current.failed).toBe(1);
		act(() => result.current.retry());
		await waitFor(() => expect(batches).toHaveLength(2));
		expect(batches[1]?.indexes).toEqual([0]);
		expect(result.current.searching).toBe(true);
		await act(async () => {
			batches[1]?.held.release({
				files: [{ index: 0, hunks: hunksOf(files[0] as FileView, "save") }],
			});
		});
		await waitFor(() => expect(result.current.failed).toBe(0));
		expect(result.current.searching).toBe(false);
		expect(result.current.count?.of).toBe(2);
	});

	it("shows searching from the first render of a reopened bar with a kept term", () => {
		const files = [file(0, [], ["save"])];
		const { result } = renderFind({ revision: "r1", files, openIndex: null });
		act(() => findState.setTerm("save"));
		const seen: { counted: boolean; searching: boolean }[] = [];
		const { result: again } = renderHook(
			() => {
				const f = useFind({
					revision: "r1",
					files,
					openIndex: null,
					active: true,
				});
				seen.push({ counted: f.count !== null, searching: f.searching });
				return f;
			},
			{
				wrapper: ({ children }: { children: ReactNode }) => (
					<QueryClientProvider client={client}>{children}</QueryClientProvider>
				),
			},
		);
		expect(result.current.count).toBeNull();
		act(() => findState.open());
		expect(again.current.count?.of).toBe(1);
		// No render with a count and no spinner while the prefetch starts.
		const counted = seen.filter((r) => r.counted);
		expect(counted.length).toBeGreaterThan(0);
		expect(counted.every((r) => r.searching)).toBe(true);
	});
});

describe("useFind on a chapter's page (CAR-537)", () => {
	// File 0's second added line (line 3) and file 1's context line belong
	// to another page; file 0's context line and the rest are this page's.
	const files = () => [
		file(0, [], ["save a", "save b"]),
		file(1, [], ["save c"]),
	];
	const shows = (h: HitPos) =>
		!(h.index === 0 && h.line === 3) && !(h.index === 1 && h.line === 1);
	// The page reads file 1's card before file 0's.
	const rank = (h: HitPos) => (h.index === 1 ? 0 : 1);
	type PageProps = {
		files: FileView[];
		openIndex: number | null;
		shows?: (h: HitPos) => boolean;
		rank?: (h: HitPos) => number;
	};
	/** The page's Find and All's, side by side over the same loads. */
	function renderPage(props: PageProps) {
		const wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		);
		return renderHook(
			(p: PageProps) => ({
				page: useFind({
					revision: "r1",
					files: p.files,
					openIndex: p.openIndex,
					active: true,
					shows: p.shows,
					rank: p.rank,
				}),
				all: useFind({
					revision: "r1",
					files: p.files,
					openIndex: p.openIndex,
					active: true,
				}),
			}),
			{ wrapper, initialProps: props },
		);
	}
	const at = (index: number, line: number) => ({
		index,
		side: "RIGHT",
		line,
		col: 0,
	});

	it("splits the hits by `shows`: here plus elsewhere is All's count, also while files are still arriving", async () => {
		const fs = files();
		const { result } = renderPage({ files: fs, openIndex: null, shows, rank });
		search("save");
		await waitFor(() => expect(batches.length).toBeGreaterThan(0));
		// Changed lines only so far: file 0's line 2 and file 1's line 2 here.
		expect(result.current.page.searching).toBe(true);
		expect(result.current.page.count?.of).toBe(2);
		expect(result.current.page.elsewhere).toBe(1);
		expect(result.current.all.count?.of).toBe(3);
		expect(result.current.all.elsewhere).toBe(0);
		await act(async () => {
			for (const b of batches)
				b.held.release({
					files: b.indexes.map((index) => ({
						index,
						hunks: hunksOf(
							fs[index] as FileView,
							index === 0 ? "save here" : "save there",
						),
					})),
				});
		});
		await waitFor(() => expect(result.current.all.count?.of).toBe(5));
		expect(result.current.page.searching).toBe(false);
		expect(result.current.page.count?.of).toBe(3);
		expect(result.current.page.elsewhere).toBe(2);
		// The page's hits are each counted once, none of them elsewhere.
		expect(result.current.page.hits.every(shows)).toBe(true);
		expect(
			new Set(result.current.page.hits.map((h) => h.line + 10 * h.index)).size,
		).toBe(3);
	});

	it("steps through the page's hits only, in the page's reading order", () => {
		const { result } = renderPage({
			files: files(),
			openIndex: null,
			shows,
			rank,
		});
		search("save");
		// The page reads file 1 first: the caret starts on its hit.
		expect(result.current.page.caret?.pos).toEqual(at(1, 2));
		expect(result.current.page.count).toEqual({ at: 1, of: 2 });
		const steps: (Hit | null)[] = [];
		for (const dir of [1, 1, 1, -1, -1] as const)
			act(() => {
				steps.push(result.current.page.step(dir));
			});
		expect(steps.map((h) => h && [h.index, h.line])).toEqual([
			[1, 2],
			[0, 2],
			[1, 2],
			[0, 2],
			[1, 2],
		]);
	});

	it("toAll keeps the hit you were on for All, renumbered, also once All opens its file", () => {
		const { result, rerender } = renderPage({
			files: files(),
			openIndex: null,
			shows,
			rank,
		});
		search("save");
		act(() => {
			result.current.page.step(1);
		});
		expect(result.current.page.count).toEqual({ at: 1, of: 2 });
		let hit: Hit | null = null;
		act(() => {
			hit = result.current.page.toAll();
		});
		expect(hit).toMatchObject(at(1, 2));
		// All: the page's split is gone; All's landing opens the hit's file.
		rerender({ files: files(), openIndex: null });
		expect(result.current.page.elsewhere).toBe(0);
		expect(result.current.page.count).toEqual({ at: 3, of: 3 });
		rerender({ files: files(), openIndex: 1 });
		expect(result.current.page.caret).toEqual({ pos: at(1, 2), shown: true });
		expect(result.current.page.count).toEqual({ at: 3, of: 3 });
	});

	it("with no hit on the page: 0 of 0, every hit elsewhere, no step, and toAll goes to All's first hit", () => {
		const { result, rerender } = renderPage({
			files: files(),
			openIndex: 1,
			shows: () => false,
			rank,
		});
		search("save");
		expect(result.current.page.count).toEqual({ at: 0, of: 0 });
		expect(result.current.page.elsewhere).toBe(3);
		let hit: Hit | null = null;
		act(() => {
			expect(result.current.page.step(1)).toBeNull();
			hit = result.current.page.toAll();
		});
		expect(hit).toMatchObject(at(0, 2));
		rerender({ files: files(), openIndex: 1 });
		expect(result.current.page.caret).toEqual({ pos: at(0, 2), shown: true });
		expect(result.current.page.count).toEqual({ at: 1, of: 3 });
	});

	it("with no hit on the page, toAll passes over an artifact's hits (listed first) for the diff's first", () => {
		const art = file(ARTIFACT_INDEX_BASE, [], ["save notes"]);
		const { result } = renderPage({
			files: [art, ...files()],
			openIndex: null,
			shows: () => false,
		});
		search("save");
		expect(result.current.page.elsewhere).toBe(4);
		let hit: Hit | null = null;
		act(() => {
			hit = result.current.page.toAll();
		});
		expect(hit).toMatchObject(at(0, 2));
	});
});

describe("useFind on a chapter's page with a file on two cards (CAR-537)", () => {
	// File 0 is cut: its line 2 on card A (the page's first), its line 3
	// on card B (the third); file 1's card is between them.
	const files = () => [
		file(0, [], ["save a", "save b"]),
		file(1, [], ["save c"]),
	];
	const shows = () => true;
	const rank = (h: HitPos) => (h.index === 1 ? 1 : h.line === 2 ? 0 : 2);
	type Props = { openIndex: number | null; openPlace: number | null };
	function renderCards(props: Props) {
		const fs = files();
		const wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		);
		return renderHook(
			(p: Props) =>
				useFind({
					revision: "r1",
					files: fs,
					openIndex: p.openIndex,
					openPlace: p.openPlace,
					active: true,
					shows,
					rank,
				}),
			{ wrapper, initialProps: props },
		);
	}
	const at = (index: number, line: number) => ({
		index,
		side: "RIGHT",
		line,
		col: 0,
	});
	const stepTo = (r: { current: ReturnType<typeof useFind> }, dir: 1 | -1) => {
		let hit: Hit | null = null;
		act(() => {
			hit = r.current.step(dir);
		});
		return hit as Hit | null;
	};

	it("opening card B puts the caret before B's first hit, not the file's first (A's)", () => {
		const { result, rerender } = renderCards({
			openIndex: null,
			openPlace: null,
		});
		search("save");
		rerender({ openIndex: 0, openPlace: 2 });
		expect(result.current.caret).toMatchObject({
			pos: at(0, 3),
			shown: false,
		});
		expect(stepTo(result, 1)).toMatchObject(at(0, 3));
		// Previous from B's start: B's last hit, not past it.
		rerender({ openIndex: 1, openPlace: 1 });
		rerender({ openIndex: 0, openPlace: 2 });
		expect(stepTo(result, -1)).toMatchObject(at(0, 3));
	});

	it("a move from card A to card B of the same file moves the caret to B's start", () => {
		const { result, rerender } = renderCards({
			openIndex: 0,
			openPlace: 0,
		});
		search("save");
		expect(stepTo(result, 1)).toMatchObject(at(0, 2));
		expect(result.current.caret).toMatchObject({ pos: at(0, 2), shown: true });
		// A finishes (Mark remaining): the page moves on to B, the same file.
		rerender({ openIndex: 0, openPlace: 2 });
		expect(result.current.caret).toMatchObject({
			pos: at(0, 3),
			shown: false,
		});
		// Enter: B's hit, never A's again.
		expect(stepTo(result, 1)).toMatchObject(at(0, 3));
	});

	it("a step's own open of a card keeps the caret on the hit it went to (no loop)", () => {
		const { result, rerender } = renderCards({
			openIndex: 0,
			openPlace: 0,
		});
		search("save");
		expect(stepTo(result, 1)).toMatchObject(at(0, 2));
		expect(stepTo(result, 1)).toMatchObject(at(1, 2));
		rerender({ openIndex: 1, openPlace: 1 });
		expect(result.current.caret).toEqual({ pos: at(1, 2), shown: true });
		// Into B, the file of card A: the step's own open of B.
		expect(stepTo(result, 1)).toMatchObject(at(0, 3));
		rerender({ openIndex: 0, openPlace: 2 });
		expect(result.current.caret).toEqual({ pos: at(0, 3), shown: true });
		expect(stepTo(result, 1)).toMatchObject(at(0, 2));
	});
});
