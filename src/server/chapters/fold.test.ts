import { describe, expect, it } from "vitest";
import type { FileHold } from "../../shared/chapters";
import type { LineRanges } from "../../shared/lineRanges";
import type { Cluster } from "../../shared/types";
import {
	type CrbEvent,
	type EventPayload,
	newEvent,
	parseEventLines,
	serializeCommitMessage,
} from "../review/events";
import {
	type ChapterState,
	foldChapters,
	type RawSplit,
	readSplit,
	type TextBy,
} from "./fold";
import { type DiffRows, diffRows, type FileRows, lineCount } from "./rows";

const id = (i: number) => `01jf00000000000000000${String(i).padStart(5, "0")}`;
const PS1 = "1".repeat(64);
const PS2 = "2".repeat(64);
const PS3 = "3".repeat(64);
const patchsets = [
	{ number: 2, revision: PS2 },
	{ number: 1, revision: PS1 },
];
const agent = { name: "claude", version: "1.0" };

let clock = 1_000;
type ChaptersType =
	| "chapters-set"
	| "chapter-text"
	| "chapters-arranged"
	| "rows-placed"
	| "chapters-carried";
/** A chapters event as it reads back from the ref (so it passed the parser). */
function ev<T extends ChaptersType>(
	type: T,
	payload: Omit<EventPayload<T>, "patchset" | "agent"> & { patchset?: string },
	by: "human" | "ai" | "auto" = type === "chapters-carried" ? "auto" : "ai",
	ts: number = clock++,
): CrbEvent {
	const e = newEvent(
		type,
		"dan",
		{
			patchset: PS1,
			...(by === "ai" ? { agent } : {}),
			...payload,
		} as unknown as EventPayload<T>,
		by,
		ts,
	);
	const [back] = parseEventLines(serializeCommitMessage("s", [e]));
	if (!back) throw new Error(`invalid test event ${JSON.stringify(e)}`);
	return back;
}

const chapter = (i: number, extra: object = {}) => ({
	id: id(i),
	title: `Chapter ${i}`,
	intro: `Intro ${i}`,
	...extra,
});
const set = (
	holds: { chapter: string; files: FileHold[] }[],
	chapters = [chapter(1), chapter(2)],
	by: "human" | "ai" = "ai",
	extra: object = {},
) =>
	ev(
		"chapters-set",
		{
			overview: "Read it so",
			flow: [{ step: "First" }],
			chapters,
			holds,
			...extra,
		},
		by,
	);
const placed = (
	moves: { chapter: string | null; files: FileHold[] }[],
	by: "human" | "ai" = "human",
	extra: object = {},
) => ev("rows-placed", { moves, ...extra }, by);

/** A file's rows: old lines then new lines, in that order. */
function file(old: LineRanges, fresh: LineRanges): FileRows {
	const order: FileRows["order"][number][] = [];
	for (const [s, e] of old)
		for (let l = s; l < e; l++) order.push({ side: "old", line: l });
	for (const [s, e] of fresh)
		for (let l = s; l < e; l++) order.push({ side: "new", line: l });
	return { order, old, new: fresh };
}
const rows: DiffRows = new Map([
	["a.ts", file([[5, 8]], [[10, 20]])],
	["b.ts", file([], [[1, 4]])],
	["c.bin", file([[0, 1]], [])],
]);

const fold = (events: CrbEvent[]) => foldChapters(events, patchsets);
const split1 = (events: CrbEvent[]): RawSplit => {
	const s = fold(events).get(PS1)?.split;
	if (!s) throw new Error("no split");
	return s;
};
const holdsOf = (s: RawSplit) =>
	Object.fromEntries(s.holds.map((h) => [h.chapter, h.files]));

describe("foldChapters", () => {
	it("patch set 1 starts with no split", () => {
		const out = fold([]);
		expect(out.get(PS1)).toEqual({ split: null, own: 0, carried: false });
		expect(out.get(PS2)).toEqual({ split: null, own: 0, carried: false });
	});

	it("a set stores the tree, the texts and the holds", () => {
		const s = split1([
			set([{ chapter: id(1), files: [{ path: "a.ts", new: [[10, 12]] }] }]),
		]);
		expect(s.chapters.map((c) => [c.id, c.title, c.intro, c.parent])).toEqual([
			[id(1), "Chapter 1", "Intro 1", null],
			[id(2), "Chapter 2", "Intro 2", null],
		]);
		expect(s.overview).toBe("Read it so");
		expect(s.flow).toEqual([{ step: "First" }]);
		expect(s.setBy).toMatchObject({ by: "ai", agent, patchset: 1 });
		expect(s.chapters[0]?.titleBy).toMatchObject({ by: "ai", agent });
		expect(holdsOf(s)).toEqual({
			[id(1)]: [{ path: "a.ts", new: [[10, 12]] }],
		});
	});

	it("a set replaces everything", () => {
		const s = split1([
			set([{ chapter: id(1), files: [{ path: "a.ts", new: [[10, 12]] }] }]),
			set(
				[{ chapter: id(3), files: [{ path: "b.ts", new: [[1, 2]] }] }],
				[chapter(3)],
				"human",
				{ overview: "Other" },
			),
		]);
		expect(s.chapters.map((c) => c.id)).toEqual([id(3)]);
		expect(s.overview).toBe("Other");
		expect(s.setBy.by).toBe("human");
		expect(holdsOf(s)).toEqual({ [id(3)]: [{ path: "b.ts", new: [[1, 2]] }] });
	});

	it("a set with no chapters removes the split", () => {
		const out = fold([
			set([]),
			ev("chapters-set", { overview: "", flow: [], chapters: [], holds: [] }),
		]);
		expect(out.get(PS1)).toEqual({ split: null, own: 2, carried: false });
	});

	it("a text sets only what it carries, and who wrote it", () => {
		const s = split1([
			set([]),
			ev("chapter-text", { chapter: id(1), title: "Better" }, "human"),
			ev("chapter-text", { chapter: "overview", flow: [{ step: "x" }] }, "ai"),
			ev("chapter-text", { chapter: id(9), title: "Gone" }, "human"),
		]);
		const c1: ChapterState | undefined = s.chapters[0];
		expect(c1?.title).toBe("Better");
		const titleBy: TextBy | undefined = c1?.titleBy;
		expect(titleBy).toEqual({ by: "human", patchset: 1, ts: titleBy?.ts });
		expect(c1?.intro).toBe("Intro 1");
		expect(c1?.introBy.by).toBe("ai");
		expect(s.overview).toBe("Read it so");
		expect(s.flow).toEqual([{ step: "x" }]);
		expect(s.flowBy.ts).toBeGreaterThan(s.overviewBy.ts);
		// The one for a chapter the split lacks is skipped: one correction.
		expect(s.corrections).toBe(1);
	});

	it("an arrange sets the tree, and a chapter left out loses its rows", () => {
		const s = split1([
			set([
				{ chapter: id(1), files: [{ path: "a.ts", new: [[10, 12]] }] },
				{ chapter: id(2), files: [{ path: "b.ts", new: [[1, 4]] }] },
			]),
			ev(
				"chapters-arranged",
				{
					chapters: [
						{ id: id(3), title: "New" },
						{ id: id(1), parent: id(3), closed: true },
					],
				},
				"human",
			),
		]);
		expect(
			s.chapters.map((c) => [c.id, c.parent, c.title, c.intro, c.closed]),
		).toEqual([
			[id(3), null, "New", "", false],
			[id(1), id(3), "Chapter 1", "Intro 1", true],
		]);
		expect(holdsOf(s)).toEqual({
			[id(1)]: [{ path: "a.ts", new: [[10, 12]] }],
		});
	});

	it("an arrange that gives a chapter subchapters takes its rows", () => {
		const s = split1([
			set([{ chapter: id(1), files: [{ path: "a.ts", new: [[10, 12]] }] }]),
			ev("chapters-arranged", {
				chapters: [{ id: id(1) }, { id: id(2), parent: id(1) }],
			}),
			ev("chapters-arranged", { chapters: [{ id: id(1) }, { id: id(2) }] }),
		]);
		expect(s.holds).toEqual([]);
	});

	it("an arrange naming an unknown chapter without a title is skipped", () => {
		const s = split1([
			set([]),
			ev(
				"chapters-arranged",
				{ chapters: [{ id: id(1) }, { id: id(7) }] },
				"human",
			),
		]);
		expect(s.chapters.map((c) => c.id)).toEqual([id(1), id(2)]);
		expect(s.corrections).toBe(0);
	});

	it("a placement moves rows, the latest winning", () => {
		const s = split1([
			set([{ chapter: id(1), files: [{ path: "a.ts", new: [[10, 20]] }] }]),
			placed([{ chapter: id(2), files: [{ path: "a.ts", new: [[12, 14]] }] }]),
			placed([{ chapter: id(9), files: [{ path: "a.ts", new: [[15, 16]] }] }]),
		]);
		expect(holdsOf(s)).toEqual({
			[id(1)]: [
				{
					path: "a.ts",
					new: [
						[10, 12],
						[14, 20],
					],
				},
			],
			[id(2)]: [{ path: "a.ts", new: [[12, 14]] }],
		});
	});

	it("a placement to null takes rows out", () => {
		const s = split1([
			set([{ chapter: id(1), files: [{ path: "a.ts", new: [[10, 20]] }] }]),
			placed([{ chapter: null, files: [{ path: "a.ts", new: [[10, 19]] }] }]),
		]);
		expect(holdsOf(s)).toEqual({
			[id(1)]: [{ path: "a.ts", new: [[19, 20]] }],
		});
	});

	it("a row one event gives to two chapters is held by none", () => {
		const s = split1([
			set([
				{ chapter: id(1), files: [{ path: "a.ts", new: [[10, 15]] }] },
				{ chapter: id(2), files: [{ path: "a.ts", new: [[14, 16]] }] },
			]),
		]);
		expect(holdsOf(s)).toEqual({
			[id(1)]: [{ path: "a.ts", new: [[10, 14]] }],
			[id(2)]: [{ path: "a.ts", new: [[15, 16]] }],
		});
		// In a placement the row also loses the chapter it had.
		const t = split1([
			set([{ chapter: id(1), files: [{ path: "b.ts", new: [[1, 4]] }] }]),
			placed([
				{ chapter: id(2), files: [{ path: "b.ts", new: [[2, 3]] }] },
				{ chapter: id(9), files: [{ path: "b.ts", new: [[2, 3]] }] },
			]),
		]);
		expect(holdsOf(t)).toEqual({
			[id(1)]: [
				{
					path: "b.ts",
					new: [
						[1, 2],
						[3, 4],
					],
				},
			],
		});
	});

	it("a file keeps the place it first had; a new file goes last", () => {
		const s = split1([
			set([
				{
					chapter: id(1),
					files: [
						{ path: "b.ts", new: [[1, 2]] },
						{ path: "a.ts", new: [[10, 11]], test: true },
					],
				},
			]),
			placed([
				{
					chapter: id(1),
					files: [
						{ path: "c.bin", old: [[0, 1]] },
						{ path: "a.ts", new: [[11, 12]], test: true },
						{ path: "b.ts", new: [[2, 3]] },
					],
				},
			]),
		]);
		expect(holdsOf(s)[id(1)]).toEqual([
			{ path: "b.ts", new: [[1, 3]] },
			{ path: "a.ts", new: [[10, 12]], test: true },
			{ path: "c.bin", old: [[0, 1]] },
		]);
	});

	it("a path that repeats in one chapter is one file", () => {
		const runs = (from: number, count: number): LineRanges =>
			Array.from({ length: count }, (_, i) => [from + 2 * i, from + 2 * i + 1]);
		const many = runs(1, 1001);
		const big: DiffRows = new Map([["big.ts", file([], many)]]);
		const s = split1([
			set([
				{
					chapter: id(1),
					files: [
						{ path: "big.ts", new: runs(1, 1000) },
						{ path: "big.ts", new: runs(2001, 1) },
					],
				},
			]),
		]);
		const read = readSplit(s, big);
		expect(read.holds.get(id(1))).toEqual([{ path: "big.ts", new: many }]);
		expect(read.unplaced).toEqual([]);
		expect(read.placed).toBe(1001);
	});

	it("events apply by (ts, id) in any read order", () => {
		const events = [
			set([{ chapter: id(1), files: [{ path: "a.ts", new: [[10, 20]] }] }]),
			placed([{ chapter: id(2), files: [{ path: "a.ts", new: [[10, 20]] }] }]),
			placed([{ chapter: id(1), files: [{ path: "a.ts", new: [[12, 13]] }] }]),
			ev("chapter-text", { chapter: id(1), title: "A" }, "human"),
			ev("chapter-text", { chapter: id(1), title: "B" }, "human"),
		];
		const forward = fold(events);
		expect(fold([...events].reverse())).toEqual(forward);
		expect(
			fold([
				events[4],
				events[0],
				events[2],
				events[1],
				events[3],
			] as CrbEvent[]),
		).toEqual(forward);
		const s = forward.get(PS1)?.split;
		expect(s?.chapters[0]?.title).toBe("B");
		expect(s && holdsOf(s)[id(1)]).toEqual([{ path: "a.ts", new: [[12, 13]] }]);
		// Same ts: the id decides; a repeated id applies once.
		const a = placed(
			[{ chapter: id(1), files: [{ path: "b.ts", new: [[1, 2]] }] }],
			"human",
			{},
		);
		const b = { ...(a as object), id: id(99) } as CrbEvent;
		const tie = [set([]), b, { ...a, ts: (b as CrbEvent).ts }, a] as CrbEvent[];
		expect(fold(tie).get(PS1)?.own).toBe(3);
	});

	it("an event for a patch set the review lacks is skipped", () => {
		const out = fold([
			set([]),
			ev(
				"chapter-text",
				{ chapter: id(1), title: "X", patchset: PS3 },
				"human",
			),
		]);
		expect(out.get(PS1)?.split?.chapters[0]?.title).toBe("Chapter 1");
		expect(out.get(PS1)?.own).toBe(1);
	});

	it("skips events that are no chapters events", () => {
		const marks = newEvent("line-marks", "dan", {
			patchset: PS1,
			files: [
				{ path: "a.ts", marks: [{ state: "reviewed", new: [[10, 20]] }] },
			],
		});
		const out = fold([marks, set([])]);
		expect(out.get(PS1)?.own).toBe(1);
	});

	it("patch set 2 starts with patch set 1's tree and texts and its carried holds", () => {
		const out = fold([
			set([{ chapter: id(1), files: [{ path: "a.ts", new: [[10, 20]] }] }]),
			ev("chapter-text", { chapter: id(2), intro: "Mine" }, "human"),
			ev("chapters-carried", {
				patchset: PS2,
				from: PS1,
				holds: [{ chapter: id(2), files: [{ path: "b.ts", new: [[1, 4]] }] }],
			}),
		]);
		const two = out.get(PS2);
		expect(two?.own).toBe(1);
		expect(two?.carried).toBe(true);
		expect(two?.split?.chapters.map((c) => c.intro)).toEqual([
			"Intro 1",
			"Mine",
		]);
		expect(two?.split?.corrections).toBe(1);
		expect(two?.split?.holds).toEqual([
			{ chapter: id(2), files: [{ path: "b.ts", new: [[1, 4]] }] },
		]);
	});

	it("the carry applies before the patch set's own events, wherever it sorts", () => {
		const late = 1e12;
		const out = fold([
			set([]),
			ev(
				"chapters-carried",
				{
					patchset: PS2,
					from: PS1,
					holds: [{ chapter: id(1), files: [{ path: "b.ts", new: [[1, 4]] }] }],
				},
				"auto",
				late,
			),
			placed(
				[{ chapter: id(2), files: [{ path: "b.ts", new: [[1, 2]] }] }],
				"human",
				{ patchset: PS2 },
			),
		]);
		expect(out.get(PS2)?.split?.holds).toEqual([
			{ chapter: id(1), files: [{ path: "b.ts", new: [[2, 4]] }] },
			{ chapter: id(2), files: [{ path: "b.ts", new: [[1, 2]] }] },
		]);
	});

	it("a second chapters-carried is skipped", () => {
		const carry = (chapter: string) =>
			ev("chapters-carried", {
				patchset: PS2,
				from: PS1,
				holds: [{ chapter, files: [{ path: "b.ts", new: [[1, 4]] }] }],
			});
		const out = fold([set([]), carry(id(1)), carry(id(2))]);
		expect(out.get(PS2)?.split?.holds).toEqual([
			{ chapter: id(1), files: [{ path: "b.ts", new: [[1, 4]] }] },
		]);
		expect(out.get(PS2)?.own).toBe(2);
	});

	it("a chapters-carried from another patch set is skipped", () => {
		const out = fold([
			set([]),
			ev("chapters-carried", {
				patchset: PS2,
				from: PS3,
				holds: [{ chapter: id(1), files: [{ path: "b.ts", new: [[1, 4]] }] }],
			}),
		]);
		expect(out.get(PS2)).toMatchObject({ own: 1, carried: false });
		expect(out.get(PS2)?.split?.holds).toEqual([]);
		// Nor onto no split.
		const none = fold([
			ev("chapters-carried", {
				patchset: PS2,
				from: PS1,
				holds: [{ chapter: id(1), files: [{ path: "b.ts", new: [[1, 4]] }] }],
			}),
		]);
		expect(none.get(PS2)).toEqual({ split: null, own: 1, carried: false });
	});

	it("chapters events but no chapters-carried: no row placed at the start", () => {
		const out = fold([
			set([{ chapter: id(1), files: [{ path: "a.ts", new: [[10, 20]] }] }]),
			ev("chapter-text", { chapter: id(1), title: "T", patchset: PS2 }, "ai"),
		]);
		expect(out.get(PS2)).toMatchObject({ own: 1, carried: false });
		expect(out.get(PS2)?.split?.holds).toEqual([]);
		expect(out.get(PS2)?.split?.chapters[0]?.title).toBe("T");
	});

	it("no chapters event at all: the tree with own 0", () => {
		const out = fold([
			set([{ chapter: id(1), files: [{ path: "a.ts", new: [[10, 20]] }] }]),
		]);
		expect(out.get(PS2)).toMatchObject({ own: 0, carried: false });
		expect(out.get(PS2)?.split?.chapters.map((c) => c.id)).toEqual([
			id(1),
			id(2),
		]);
		expect(out.get(PS2)?.split?.holds).toEqual([]);
	});

	it("housekeeping is last among the top level", () => {
		const s = split1([
			set(
				[],
				[
					chapter(1, { housekeeping: true }),
					chapter(4, { parent: id(2) }),
					chapter(2),
					chapter(3, { parent: id(1) }),
					chapter(5),
				],
			),
		]);
		expect(s.chapters.map((c) => c.id)).toEqual([
			id(2),
			id(4),
			id(5),
			id(1),
			id(3),
		]);
	});

	it("corrections count the reviewer's events since the set, across patch sets", () => {
		const events = [
			set([]),
			ev("chapter-text", { chapter: id(1), title: "A" }, "human"),
			ev("chapter-text", { chapter: id(1), title: "B" }, "ai"),
			placed(
				[{ chapter: id(1), files: [{ path: "a.ts", new: [[10, 11]] }] }],
				"human",
				{ patchset: PS2 },
			),
		];
		const out = fold(events);
		expect(out.get(PS1)?.split?.corrections).toBe(1);
		expect(out.get(PS2)?.split?.corrections).toBe(2);
		const reset = fold([
			...events,
			ev(
				"chapters-set",
				{
					overview: "",
					flow: [],
					chapters: [chapter(1)],
					holds: [],
					patchset: PS2,
				},
				"human",
			),
		]);
		expect(reset.get(PS2)?.split?.corrections).toBe(0);
	});
});

describe("readSplit", () => {
	const read = (events: CrbEvent[], diff: DiffRows = rows) =>
		readSplit(split1(events), diff);

	it("a row that is no changed row is dropped", () => {
		const r = read([
			set([
				{
					chapter: id(1),
					files: [{ path: "a.ts", old: [[1, 7]], new: [[15, 30]] }],
				},
			]),
		]);
		expect(r.holds.get(id(1))).toEqual([
			{ path: "a.ts", old: [[5, 7]], new: [[15, 20]] },
		]);
	});

	it("a path the diff lacks is dropped", () => {
		const r = read([
			set([
				{
					chapter: id(1),
					files: [
						{ path: "gone.ts", new: [[1, 4]] },
						{ path: "b.ts", new: [[1, 4]] },
					],
				},
			]),
		]);
		expect(r.holds.get(id(1))).toEqual([{ path: "b.ts", new: [[1, 4]] }]);
	});

	it("rows of a chapter with subchapters are held by none", () => {
		const r = read([
			set(
				[
					{ chapter: id(1), files: [{ path: "b.ts", new: [[1, 4]] }] },
					{ chapter: id(2), files: [{ path: "a.ts", new: [[10, 11]] }] },
				],
				[chapter(1), chapter(2, { parent: id(1) })],
			),
		]);
		expect(r.holds.has(id(1))).toBe(false);
		expect(r.holds.get(id(2))).toEqual([{ path: "a.ts", new: [[10, 11]] }]);
		expect(r.unplaced).toContainEqual({ path: "b.ts", new: [[1, 4]] });
	});

	it("held and unplaced rows are every row once", () => {
		const r = read([
			set([
				{
					chapter: id(1),
					files: [
						{ path: "a.ts", old: [[5, 6]], new: [[10, 12]] },
						{ path: "c.bin", old: [[0, 1]] },
					],
				},
				{ chapter: id(2), files: [{ path: "a.ts", new: [[18, 20]] }] },
			]),
		]);
		expect(r.unplaced).toEqual([
			{ path: "a.ts", old: [[6, 8]], new: [[12, 18]] },
			{ path: "b.ts", new: [[1, 4]] },
		]);
		expect(r.total).toBe(3 + 10 + 3);
		expect(r.placed).toBe(1 + 2 + 2);
		expect(r.placed + r.unplaced.reduce((n, f) => n + lineCount(f), 0)).toBe(
			r.total,
		);
	});

	it("a file-level row is a row and counts no line", () => {
		const r = read([
			set([{ chapter: id(1), files: [{ path: "b.ts", new: [[1, 4]] }] }]),
		]);
		expect(r.unplaced).toContainEqual({ path: "c.bin", old: [[0, 1]] });
		expect(lineCount({ old: [[0, 1]] })).toBe(0);
		expect(lineCount({ old: [[0, 3]], new: [[1, 2]] })).toBe(3);
		const all = read([
			set([
				{
					chapter: id(1),
					files: [
						{ path: "a.ts", old: [[5, 8]], new: [[10, 20]] },
						{ path: "b.ts", new: [[1, 4]] },
					],
				},
			]),
		]);
		// Every line is placed, yet a file is unplaced.
		expect(all.placed).toBe(all.total);
		expect(all.unplaced).toEqual([{ path: "c.bin", old: [[0, 1]] }]);
	});

	it("a flow step keeps its text and loses a link to a chapter that is gone", () => {
		const r = read([
			set([], [chapter(1), chapter(2)], "ai", {
				flow: [
					{ step: "One", chapter: id(1) },
					{ step: "Two", chapter: id(2) },
				],
			}),
			ev("chapters-arranged", { chapters: [{ id: id(1) }] }),
		]);
		expect(r.flow).toEqual([{ step: "One", chapter: id(1) }, { step: "Two" }]);
	});

	it("a row two chapters of a forged split claim is held by neither", () => {
		const forged: RawSplit = {
			...split1([set([])]),
			holds: [
				{ chapter: id(1), files: [{ path: "b.ts", new: [[1, 3]] }] },
				{ chapter: id(2), files: [{ path: "b.ts", new: [[2, 4]] }] },
				{ chapter: id(9), files: [{ path: "a.ts", new: [[10, 20]] }] },
			],
		};
		const r = readSplit(forged, rows);
		expect(r.holds.get(id(1))).toEqual([{ path: "b.ts", new: [[1, 2]] }]);
		expect(r.holds.get(id(2))).toEqual([{ path: "b.ts", new: [[3, 4]] }]);
		expect(r.holds.has(id(9))).toBe(false);
		expect(r.unplaced).toContainEqual({ path: "b.ts", new: [[2, 3]] });
	});
});

describe("diffRows", () => {
	const cluster = (c: Partial<Cluster>): Cluster => ({
		key: "k",
		kind: "lines",
		oldStart: 0,
		oldCount: 0,
		newStart: 0,
		newCount: 0,
		removed: [],
		added: [],
		lines: 0,
		...c,
	});

	it("a cluster's removed lines come before its added lines", () => {
		const d = diffRows([
			{
				path: "a.ts",
				clusters: [
					cluster({
						oldStart: 3,
						newStart: 3,
						removed: ["x", "y"],
						added: ["z"],
					}),
					cluster({ oldStart: 9, newStart: 8, added: ["w"] }),
				],
			},
		]);
		expect(d.get("a.ts")).toEqual({
			order: [
				{ side: "old", line: 3 },
				{ side: "old", line: 4 },
				{ side: "new", line: 3 },
				{ side: "new", line: 8 },
			],
			old: [[3, 5]],
			new: [
				[3, 4],
				[8, 9],
			],
		});
	});

	it("a file-level change is old-side line 0", () => {
		const d = diffRows([
			{ path: "b.bin", clusters: [cluster({ kind: "file", label: "Binary" })] },
			{ path: "a.ts", clusters: [] },
		]);
		expect(d.get("b.bin")).toEqual({
			order: [{ side: "old", line: 0 }],
			old: [[0, 1]],
			new: [],
		});
		expect([...d.keys()]).toEqual(["b.bin", "a.ts"]);
	});
});
