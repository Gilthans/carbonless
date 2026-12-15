/**
 * ReviewChapters on a fake source (its ChaptersSource is the session's
 * seam): a real chapters ref in a bare repo, the head, its patch sets,
 * rows and maps as literals. For what a session can't easily make: a
 * carry over an event's limits, a source that fails, a session that moves
 * during a read, what a start costs without a split, and the writes'
 * refusals with literal rows.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createBareRepo,
	GIT_TEST_TIMEOUTS,
} from "../../../test/git-fixture.js";
import { diffRows } from "../../shared/chapterRows.js";
import type { FileHold } from "../../shared/chapters.js";
import type { LayoutMap } from "../../shared/layout.js";
import type { LineRanges } from "../../shared/lineRanges.js";
import type { ReviewView } from "../../shared/types.js";
import { type ChaptersEvent, newEvent } from "../review/events.js";
import type { PatchsetRecord } from "../review/fold.js";
import { RefStore } from "../review/refStore.js";
import { packHold } from "./entries.js";
import {
	ChaptersCarryError,
	ChaptersRefusedError,
	type ChaptersSource,
	ReviewChapters,
} from "./review.js";
import { ChaptersStore } from "./store.js";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const REVIEW = "01k9e6m2q8x4v7c3n5b0h1j2t6";
const C = "01jf0000000000000000000001";
const D = "01jf0000000000000000000002";
const R1 = "1".repeat(64);
const R2 = "2".repeat(64);
const commitOf = (revision: string) => revision.slice(0, 40);
const human = { kind: "human" } as const;
const agent = { name: "fake-acp", version: "1.0.0", via: "mcp" as const };
const ai = { kind: "ai", agent } as const;

/** `n` separate one-line runs on the new side: lines 1, 3, 5, … */
const runs = (n: number): LineRanges =>
	Array.from({ length: n }, (_, i): [number, number] => [1 + 2 * i, 2 + 2 * i]);

/** A view whose files have these new-side runs, one added line per cluster. */
function viewOf(
	revision: string,
	files: Record<string, LineRanges>,
): ReviewView {
	return {
		revision,
		files: Object.entries(files).map(([path, ranges]) => ({
			path,
			clusters: ranges.map(([s], i) => ({
				key: `${path}#${i}`,
				kind: "lines",
				oldStart: s,
				oldCount: 0,
				newStart: s,
				newCount: 1,
				removed: [],
				added: ["x"],
				lines: 1,
				state: "unreviewed",
			})),
		})),
	} as unknown as ReviewView;
}

const record = (number: number, revision: string): PatchsetRecord => ({
	number,
	revision,
	mergeBase: "0".repeat(40),
	head: commitOf(revision),
	startedAt: number,
	since: number > 1 ? number - 1 : null,
	shape: null,
	baseBranch: null,
	interdiff: number > 1 ? "available" : null,
});

let repo: string;
let cleanup: () => void;
let store: ChaptersStore;
beforeEach(() => {
	({ path: repo, cleanup } = createBareRepo());
	store = new ChaptersStore(new RefStore(repo), REVIEW, "dan");
});
afterEach(() => cleanup());

/** A source over `views` (by revision), `records` and the head `head`. */
function fake(input: {
	views: Record<string, ReviewView>;
	records: PatchsetRecord[];
	head: string;
}) {
	const state = { head: input.head };
	const view = (revision: string) => {
		const v = input.views[revision];
		if (!v) throw new Error(`no view ${revision}`);
		return v;
	};
	const source = {
		store,
		slug: "dan",
		head: vi.fn(() => ({
			revision: state.head,
			commit: commitOf(state.head),
			patchset:
				input.records.find((r) => r.revision === state.head)?.number ?? null,
		})),
		view: vi.fn(async () => ({
			commit: commitOf(state.head),
			view: view(state.head),
			newer: false,
		})),
		patchsets: vi.fn(async () => input.records),
		start: vi.fn(async () => false),
		rows: vi.fn(async (r: PatchsetRecord) => diffRows(view(r.revision).files)),
		maps: vi.fn(
			async (_from: PatchsetRecord, to: PatchsetRecord) =>
				Object.fromEntries(
					view(to.revision).files.map((f): [string, LayoutMap] => [
						f.path,
						{ fromPath: f.path, head: null, base: null },
					]),
				) as Record<string, LayoutMap>,
		),
	} satisfies ChaptersSource;
	return { source, state, ch: new ReviewChapters(source) };
}

/** Events written past ReviewChapters, as another writer's. */
const write = (...events: ChaptersEvent[]) =>
	store.append(() => ({ summary: "s", events }));

const set = (revision: string, files: FileHold[], chapters = [C]) =>
	newEvent(
		"chapters-set",
		"dan",
		{
			patchset: revision,
			overview: "",
			flow: [],
			chapters: chapters.map((id, i) => ({
				id,
				title: `Chapter ${i + 1}`,
				intro: "",
			})),
			holds: files.length > 0 ? [{ chapter: C, files }] : [],
		},
		"human",
	) as ChaptersEvent;

describe("a carry over one event's limits", () => {
	/** huge.ts: 20,001 runs (more than one event carries), then small.ts, all in C on PS1. */
	async function split() {
		const files = { "huge.ts": runs(20_001), "small.ts": runs(2) };
		const all = runs(20_001);
		await write(
			set(R1, [
				...packHold("huge.ts", { old: [], new: all.slice(0, 10_000) }, false),
				{ path: "small.ts", new: runs(2) },
			]),
		);
		await write(
			newEvent(
				"rows-placed",
				"dan",
				{
					patchset: R1,
					moves: [
						{
							chapter: C,
							files: packHold(
								"huge.ts",
								{ old: [], new: all.slice(10_000) },
								false,
							),
						},
					],
				},
				"human",
			) as ChaptersEvent,
		);
		return fake({
			views: { [R1]: viewOf(R1, files), [R2]: viewOf(R2, files) },
			records: [record(1, R1), record(2, R2)],
			head: R2,
		});
	}

	it("stores what fits, and the computed read equals the stored one", async () => {
		const { ch } = await split();
		const computed = await ch.read();
		expect(computed.split?.computed).toBe(true);
		expect(computed.split?.chapters[0]?.files.map((f) => f.path)).toEqual([
			"small.ts",
		]);
		expect(computed.split?.unplaced.map((u) => u.path)).toEqual(["huge.ts"]);
		// A write stores the owed carry first: the same one.
		await ch.editText(
			{ head: commitOf(R2), chapter: C, intro: "Now with an intro." },
			human,
		);
		const stored = await ch.read();
		expect(stored.split?.computed).toBeUndefined();
		const files = (v: typeof stored) => v.split?.chapters.map((c) => c.files);
		expect(files(stored)).toEqual(files(computed));
		expect(stored.split?.unplaced).toEqual(computed.split?.unplaced);
		expect(stored.split?.lines).toEqual(computed.split?.lines);
	});
});

describe("carried()", () => {
	it("with no chapters ref, reads the ref's tip and nothing else", async () => {
		const views = { [R1]: viewOf(R1, { "a.ts": runs(1) }) };
		const { source, ch } = fake({
			views,
			records: [record(1, R1)],
			head: R1,
		});
		const events = vi.spyOn(store, "events");
		const read = vi.spyOn(store, "read");
		const revision = vi.spyOn(store, "revision");
		await ch.carried();
		expect(revision).toHaveBeenCalledTimes(1);
		expect(events).not.toHaveBeenCalled();
		expect(read).not.toHaveBeenCalled();
		expect(source.view).not.toHaveBeenCalled();
		expect(source.patchsets).not.toHaveBeenCalled();
		expect(source.rows).not.toHaveBeenCalled();
		expect(source.maps).not.toHaveBeenCalled();
		expect(await store.revision()).toBe("");
	});
});

describe("a carry that can't be computed", () => {
	async function failing() {
		const files = { "a.ts": runs(2) };
		await write(set(R1, [{ path: "a.ts", new: runs(2) }]));
		const f = fake({
			views: { [R1]: viewOf(R1, files), [R2]: viewOf(R2, files) },
			records: [record(1, R1), record(2, R2)],
			head: R2,
		});
		f.source.rows.mockRejectedValue(
			new Error("fatal: bad object 0123456789abcdef"),
		);
		return f;
	}

	it("fails the read with one sentence, the cause kept apart", async () => {
		const { ch } = await failing();
		const error = await ch.read().catch((e: unknown) => e);
		expect(error).toBeInstanceOf(ChaptersCarryError);
		expect((error as Error).message).toBe(
			"The split can't be carried to patch set 2.",
		);
		expect(((error as Error).cause as Error).message).toMatch(/bad object/);
	});

	it("fails a write that owes it, which stores nothing, and carried() stores no empty carry", async () => {
		const { ch } = await failing();
		const tip = await store.revision();
		const error = await ch
			.editText({ head: commitOf(R2), chapter: C, title: "New" }, human)
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(ChaptersCarryError);
		expect((error as Error).message).not.toMatch(/bad object/);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			await ch.carried();
			expect(warn).toHaveBeenCalledTimes(1);
		} finally {
			warn.mockRestore();
		}
		expect(await store.revision()).toBe(tip);
	});
});

describe("read()", () => {
	it("reads again when the session moved while it read", async () => {
		const files = { "a.ts": runs(1) };
		const { source, state, ch } = fake({
			views: { [R1]: viewOf(R1, files), [R2]: viewOf(R2, files) },
			records: [record(1, R1), record(2, R2)],
			head: R2,
		});
		// The first view is of patch set 1; by the time the head is read
		// the session is on patch set 2.
		source.view.mockImplementationOnce(async () => {
			const view = viewOf(R1, files);
			state.head = R2;
			return { commit: commitOf(R1), view, newer: false };
		});
		const read = await ch.read();
		expect(read.head).toEqual({ commit: commitOf(R2), patchset: 2 });
		expect(source.view).toHaveBeenCalledTimes(2);
	});
});

describe("the writes' refusals", () => {
	const files = { "a.ts": runs(3), "b.ts": runs(1) };
	const one = () =>
		fake({
			views: { [R1]: viewOf(R1, files) },
			records: [record(1, R1)],
			head: R1,
		});
	const head = commitOf(R1);
	const refusal = (p: Promise<unknown>) =>
		p.then(
			() => {
				throw new Error("not refused");
			},
			(e: unknown) => {
				expect(e).toBeInstanceOf(ChaptersRefusedError);
				return (e as Error).message;
			},
		);

	it("names every broken limit, not only the first", async () => {
		const { ch } = one();
		const message = await refusal(
			ch.set(
				{
					head,
					overview: "o".repeat(3_001),
					flow: Array.from({ length: 31 }, () => ({ step: "s" })),
					chapters: [
						{ title: "t".repeat(121), intro: "i".repeat(2_001) },
						{ title: "u".repeat(121), intro: "" },
					],
				},
				ai,
			),
		);
		expect(message).toMatch(/a title of 121 characters.*a title of 121/s);
		expect(message).toMatch(/an intro of 2,001 characters/);
		expect(message).toMatch(/an overview of 3,001 characters/);
		expect(message).toMatch(/31 flow steps/);
		expect(await store.revision()).toBe("");
	});

	it("a whole file of more than 20,000 runs is refused, saying how to go on", async () => {
		const big = { "big.ts": runs(20_001) };
		const { ch } = fake({
			views: { [R1]: viewOf(R1, big) },
			records: [record(1, R1)],
			head: R1,
		});
		await write(set(R1, []));
		const tip = await store.revision();
		const message = await refusal(
			ch.place(
				{
					head,
					moves: [{ chapter: C, files: [{ path: "big.ts", whole: true }] }],
				},
				ai,
			),
		);
		expect(message).toMatch(
			/"big\.ts" has 20,001 separate changed runs.*place it by line ranges, in several calls/,
		);
		expect(await store.revision()).toBe(tip);
	});

	describe("a write that changes nothing", () => {
		async function stored() {
			const f = one();
			await write(
				set(R1, [{ path: "a.ts", new: runs(3) }], [C, D]),
				newEvent(
					"chapter-text",
					"dan",
					{ patchset: R1, chapter: OVERVIEW_ID, overview: "Why.", flow: [] },
					"human",
				) as ChaptersEvent,
			);
			return { ...f, tip: await store.revision() };
		}
		const OVERVIEW_ID = "overview";

		it("a place of rows where they are is refused, and a test mark alone is a change", async () => {
			const { ch, tip } = await stored();
			const message = await refusal(
				ch.place(
					{
						head,
						moves: [{ chapter: C, files: [{ path: "a.ts", whole: true }] }],
					},
					ai,
				),
			);
			expect(message).toMatch(/Nothing to change/);
			expect(await store.revision()).toBe(tip);
			const check = await ch.place(
				{
					head,
					moves: [
						{ chapter: C, files: [{ path: "a.ts", whole: true, test: true }] },
					],
				},
				ai,
			);
			expect(check.stored).toBe(true);
			expect(await store.revision()).not.toBe(tip);
		});

		it("an editText to the stored texts is refused", async () => {
			const { ch, tip } = await stored();
			for (const input of [
				{ chapter: C, title: "Chapter 1" },
				{ chapter: C, title: "Chapter 1", intro: "" },
				{ chapter: "overview", overview: "Why." },
				{ chapter: "overview", overview: "Why.", flow: [] },
			]) {
				const message = await refusal(ch.editText({ head, ...input }, ai));
				expect(message).toMatch(/Nothing to change/);
			}
			expect(await store.revision()).toBe(tip);
		});

		it("an arrange in the order there is is refused", async () => {
			const { ch, tip } = await stored();
			const message = await refusal(
				ch.arrange(
					{ head, chapters: [{ id: C, title: "Chapter 1" }, { id: D }] },
					ai,
				),
			);
			expect(message).toMatch(/Nothing to change/);
			expect(await store.revision()).toBe(tip);
		});

		it("an agent that sends back the reviewer's title doesn't take its authorship", async () => {
			const { ch } = await stored();
			const read = await ch.editText(
				{ head, chapter: C, title: "Chapter 1", intro: "Its intro." },
				ai,
			);
			const c = read.split?.chapters.find((x) => x.id === C);
			expect(c?.intro).toBe("Its intro.");
			expect(c?.introBy).toMatchObject({ by: "ai" });
			expect(c?.titleBy).toMatchObject({ by: "human" });
			const again = await ch.arrange(
				{ head, chapters: [{ id: D }, { id: C, title: "Chapter 1" }] },
				ai,
			);
			expect(again.split?.chapters.map((x) => x.id)).toEqual([D, C]);
			expect(
				again.split?.chapters.find((x) => x.id === C)?.titleBy,
			).toMatchObject({ by: "human" });
		});
	});

	it("an arrange that leaves no chapter is refused, saying how to remove the split", async () => {
		const { ch } = one();
		await write(set(R1, [], [C, D]));
		const tip = await store.revision();
		const message = await refusal(
			ch.arrange({ head, chapters: [], delete: [C, D] }, ai),
		);
		expect(message).toMatch(
			/an arrange leaves at least one chapter: to remove the split, send set_chapters with no chapters/,
		);
		expect(await store.revision()).toBe(tip);
	});
});
