import { describe, expect, it } from "vitest";
import {
	type DiffRows,
	type FileRows,
	lineCount,
} from "../../shared/chapterRows";
import type { FileHold } from "../../shared/chapters";
import type { LineRanges } from "../../shared/lineRanges";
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
			set(
				[{ chapter: id(1), files: [{ path: "b.ts", new: [[1, 4]] }] }],
				[chapter(1), chapter(2), chapter(3)],
			),
			placed([
				{ chapter: id(2), files: [{ path: "b.ts", new: [[2, 3]] }] },
				{ chapter: id(3), files: [{ path: "b.ts", new: [[2, 3]] }] },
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

	describe("a file in two chapters: each chapter keeps its own order", () => {
		const pathsOf = (
			holds: readonly { chapter: string; files: FileHold[] }[],
		) =>
			Object.fromEntries(
				holds.map((h) => [h.chapter, h.files.map((f) => f.path)]),
			);
		const cut = [
			{
				chapter: id(1),
				files: [
					{ path: "a.ts", new: [[10, 12]] as LineRanges },
					{ path: "b.ts", new: [[1, 2]] as LineRanges },
				],
			},
			{
				chapter: id(2),
				files: [
					{ path: "c.bin", old: [[0, 1]] as LineRanges },
					{ path: "a.ts", new: [[15, 17]] as LineRanges },
				],
			},
		];

		it("through a set", () => {
			expect(pathsOf(split1([set(cut)]).holds)).toEqual({
				[id(1)]: ["a.ts", "b.ts"],
				[id(2)]: ["c.bin", "a.ts"],
			});
		});

		it("through a placement: after the files the chapter held", () => {
			const s = split1([
				set([
					{ chapter: id(1), files: [{ path: "b.ts", new: [[3, 4]] }] },
					{ chapter: id(2), files: [{ path: "b.ts", new: [[2, 3]] }] },
				]),
				placed(cut),
			]);
			expect(pathsOf(s.holds)).toEqual({
				[id(1)]: ["b.ts", "a.ts"],
				[id(2)]: ["b.ts", "c.bin", "a.ts"],
			});
		});

		it("through a carry", () => {
			const out = fold([
				set([{ chapter: id(1), files: [{ path: "b.ts", new: [[1, 4]] }] }]),
				ev("chapters-carried", { patchset: PS2, from: PS1, holds: cut }),
			]);
			expect(pathsOf(out.get(PS2)?.split?.holds ?? [])).toEqual({
				[id(1)]: ["a.ts", "b.ts"],
				[id(2)]: ["c.bin", "a.ts"],
			});
		});

		it("two groups for one chapter: first mention across its groups", () => {
			const s = split1([
				set([
					{ chapter: id(1), files: [{ path: "a.ts", new: [[10, 12]] }] },
					{ chapter: id(2), files: [{ path: "b.ts", new: [[1, 2]] }] },
					{
						chapter: id(2),
						files: [
							{ path: "a.ts", new: [[15, 17]] },
							{ path: "b.ts", new: [[2, 3]] },
						],
					},
				]),
			]);
			expect(pathsOf(s.holds)).toEqual({
				[id(1)]: ["a.ts"],
				[id(2)]: ["b.ts", "a.ts"],
			});
		});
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

describe("foldChapters: the rules the review settled (CAR-536)", () => {
	const at = (e: CrbEvent, eid: string, ts: number) =>
		({ ...e, id: eid, ts }) as CrbEvent;
	const E1 = "01jg0000000000000000000001";
	const E2 = "01jg0000000000000000000002";

	it("same ts: the larger id applies last, in either read order", () => {
		const s0 = set([]);
		const to1 = at(
			placed([{ chapter: id(1), files: [{ path: "b.ts", new: [[1, 2]] }] }]),
			E2,
			5_000_000,
		);
		const to2 = at(
			placed([{ chapter: id(2), files: [{ path: "b.ts", new: [[1, 2]] }] }]),
			E1,
			5_000_000,
		);
		for (const list of [
			[s0, to1, to2],
			[s0, to2, to1],
		]) {
			expect(holdsOf(split1(list))).toEqual({
				[id(1)]: [{ path: "b.ts", new: [[1, 2]] }],
			});
		}
	});

	it("two different events with one id: the same result in either order", () => {
		const s0 = set([]);
		const text = ev("chapter-text", { chapter: id(1), title: "T" }, "human");
		const other = set([], [chapter(5)]);
		for (const ts of [s0.ts, s0.ts + 1]) {
			const a = at(other, s0.id, ts);
			expect(fold([s0, a, text])).toEqual(fold([a, s0, text]));
		}
		// At one ts the JSON decides; at a lower ts, that event is kept.
		const low = at(other, s0.id, s0.ts - 1);
		const kept = fold([s0, low, text]).get(PS1)?.split;
		expect(kept?.chapters.map((c) => c.id)).toEqual([id(5)]);
	});

	it("a text keeps the patch set it was written on", () => {
		const out = fold([
			set([]),
			ev("chapter-text", { chapter: id(1), title: "On 1" }, "human"),
			ev(
				"chapter-text",
				{ chapter: id(2), title: "On 2", patchset: PS2 },
				"human",
			),
		]);
		const two = out.get(PS2)?.split;
		expect(two?.chapters[0]?.titleBy.patchset).toBe(1);
		expect(two?.chapters[1]?.titleBy.patchset).toBe(2);
		expect(two?.setBy.patchset).toBe(1);
	});

	it("who wrote the overview, an intro, and a kept chapter's texts", () => {
		const s = split1([
			set([]),
			ev("chapter-text", { chapter: "overview", overview: "O" }, "human"),
			ev("chapter-text", { chapter: id(2), intro: "I" }, "human"),
			ev("chapters-arranged", {
				chapters: [{ id: id(2) }, { id: id(1), title: "New 1" }],
			}),
		]);
		expect(s.overview).toBe("O");
		expect(s.overviewBy.by).toBe("human");
		expect(s.flowBy.by).toBe("ai");
		const [two, one] = s.chapters;
		expect(two?.introBy.by).toBe("human");
		expect(two?.titleBy.by).toBe("ai");
		expect(two?.titleBy.ts).toBe(s.setBy.ts);
		expect(one?.titleBy.ts).toBeGreaterThan(s.setBy.ts);
		expect(one?.introBy.ts).toBe(s.setBy.ts);
	});

	it("closed and housekeeping: from a set, and off when an arrange leaves them off", () => {
		const s = split1([
			set(
				[],
				[chapter(1, { closed: true }), chapter(2, { housekeeping: true })],
			),
		]);
		expect(s.chapters.map((c) => [c.closed, c.housekeeping])).toEqual([
			[true, false],
			[false, true],
		]);
		const t = split1([
			set(
				[],
				[chapter(1, { closed: true }), chapter(2, { housekeeping: true })],
			),
			ev("chapters-arranged", { chapters: [{ id: id(1) }, { id: id(2) }] }),
		]);
		expect(t.chapters.map((c) => [c.closed, c.housekeeping])).toEqual([
			[false, false],
			[false, false],
		]);
	});

	it("a deleted chapter's rows don't come back with its id", () => {
		const s = split1([
			set([{ chapter: id(2), files: [{ path: "b.ts", new: [[1, 4]] }] }]),
			ev("chapters-arranged", { chapters: [{ id: id(1) }] }),
			ev("chapters-arranged", {
				chapters: [{ id: id(1) }, { id: id(2), title: "Again" }],
			}),
		]);
		expect(s.holds).toEqual([]);
	});

	it("an event of another type with the set's id doesn't hide the set", () => {
		const s0 = set([]);
		const marks = {
			...newEvent("line-marks", "dan", {
				patchset: PS1,
				files: [
					{ path: "a.ts", marks: [{ state: "reviewed", new: [[10, 11]] }] },
				],
			}),
			id: s0.id,
			ts: s0.ts - 1,
		} as CrbEvent;
		expect(fold([marks, s0]).get(PS1)?.split?.chapters).toHaveLength(2);
	});

	describe("a chapter that has subchapters holds no rows", () => {
		const tree = [chapter(1), chapter(2, { parent: id(1) }), chapter(3)];
		// Made in the order they apply (each event's ts is the next).
		const start = () =>
			set(
				[{ chapter: id(3), files: [{ path: "a.ts", new: [[10, 20]] }] }],
				tree,
			);
		const flat = () =>
			ev("chapters-arranged", {
				chapters: [{ id: id(1) }, { id: id(3) }],
			});

		it("a placement to it moves nothing and is no correction, nor after the subchapters go", () => {
			const s = split1([
				start(),
				placed([
					{ chapter: id(1), files: [{ path: "a.ts", new: [[10, 15]] }] },
				]),
				flat(),
			]);
			expect(holdsOf(s)).toEqual({
				[id(3)]: [{ path: "a.ts", new: [[10, 20]] }],
			});
			// The arrange by the ai is none; the placement moved nothing.
			expect(s.corrections).toBe(0);
		});

		it("nor a set's holds", () => {
			const s = split1([
				set(
					[
						{ chapter: id(1), files: [{ path: "b.ts", new: [[1, 4]] }] },
						{ chapter: id(2), files: [{ path: "a.ts", new: [[10, 11]] }] },
					],
					tree,
				),
				flat(),
			]);
			expect(holdsOf(s)).toEqual({});
		});

		it("nor a carry's", () => {
			const out = fold([
				start(),
				ev("chapters-carried", {
					patchset: PS2,
					from: PS1,
					holds: [{ chapter: id(1), files: [{ path: "b.ts", new: [[1, 4]] }] }],
				}),
				ev(
					"chapters-arranged",
					{ chapters: [{ id: id(1) }, { id: id(3) }], patchset: PS2 },
					"ai",
				),
			]);
			expect(out.get(PS2)?.split?.holds).toEqual([]);
		});
	});

	it("a human placement counts as a correction only when a move applied", () => {
		const unknown = [
			set([]),
			placed([{ chapter: id(9), files: [{ path: "b.ts", new: [[1, 2]] }] }]),
		];
		expect(split1(unknown).corrections).toBe(0);
		const none = [
			set([]),
			placed([{ chapter: null, files: [{ path: "b.ts", new: [[1, 2]] }] }]),
		];
		expect(split1(none).corrections).toBe(1);
		const mixed = [
			set([]),
			placed([
				{ chapter: id(9), files: [{ path: "b.ts", new: [[1, 2]] }] },
				{ chapter: id(2), files: [{ path: "b.ts", new: [[2, 3]] }] },
			]),
		];
		expect(split1(mixed).corrections).toBe(1);
	});

	describe("the test mark sticks while the chapter holds rows of the file", () => {
		const start = set([
			{
				chapter: id(1),
				files: [{ path: "a.test.ts", new: [[1, 40]], test: true }],
			},
		]);
		const testOf = (s: RawSplit, chapter: string) =>
			holdsOf(s)[chapter]?.find((f) => f.path === "a.test.ts")?.test === true;

		it("a placement without test keeps it", () => {
			const s = split1([
				start,
				placed([
					{ chapter: id(1), files: [{ path: "a.test.ts", new: [[40, 41]] }] },
				]),
			]);
			expect(holdsOf(s)[id(1)]).toEqual([
				{ path: "a.test.ts", new: [[1, 41]], test: true },
			]);
		});

		it("a file that left the chapter comes back without it", () => {
			const aways: { chapter: string | null; files: FileHold[] }[][] = [
				// moved to another chapter, to none, or held by none (contested)
				[{ chapter: id(2), files: [{ path: "a.test.ts", new: [[1, 40]] }] }],
				[{ chapter: null, files: [{ path: "a.test.ts", new: [[1, 40]] }] }],
				[
					{ chapter: id(1), files: [{ path: "a.test.ts", new: [[1, 40]] }] },
					{ chapter: id(2), files: [{ path: "a.test.ts", new: [[1, 40]] }] },
				],
			];
			for (const away of aways) {
				const s = split1([
					start,
					placed(away),
					placed([
						{ chapter: id(1), files: [{ path: "a.test.ts", new: [[5, 6]] }] },
					]),
				]);
				expect(testOf(s, id(1))).toBe(false);
			}
		});

		it("a file that keeps a row keeps it", () => {
			const s = split1([
				start,
				placed([
					{ chapter: id(2), files: [{ path: "a.test.ts", new: [[1, 39]] }] },
				]),
			]);
			expect(testOf(s, id(1))).toBe(true);
		});

		it("rows moved to another chapter take it only when that event says so, or that chapter's part has it", () => {
			const move = (test: boolean) =>
				placed([
					{
						chapter: id(2),
						files: [
							{ path: "a.test.ts", new: [[1, 5]], ...(test ? { test } : {}) },
						],
					},
				]);
			expect(testOf(split1([start, move(false)]), id(2))).toBe(false);
			expect(testOf(split1([start, move(true)]), id(2))).toBe(true);
			const marked = split1([
				set([
					{
						chapter: id(1),
						files: [{ path: "a.test.ts", new: [[1, 40]], test: true }],
					},
					{
						chapter: id(2),
						files: [{ path: "a.test.ts", new: [[40, 41]], test: true }],
					},
				]),
				move(false),
			]);
			expect(testOf(marked, id(2))).toBe(true);
		});

		it("one hold of a repeated path with test marks the file (fold and read)", () => {
			const s = split1([
				set([
					{
						chapter: id(1),
						files: [
							{ path: "b.ts", new: [[1, 2]] },
							{ path: "b.ts", new: [[2, 3]], test: true },
						],
					},
				]),
			]);
			expect(holdsOf(s)[id(1)]).toEqual([
				{ path: "b.ts", new: [[1, 3]], test: true },
			]);
			const forged: RawSplit = {
				...s,
				holds: [
					{
						chapter: id(1),
						files: [
							{ path: "b.ts", new: [[1, 2]], test: true },
							{ path: "b.ts", new: [[2, 3]] },
						],
					},
				],
			};
			expect(readSplit(forged, rows).holds.get(id(1))).toEqual([
				{ path: "b.ts", new: [[1, 3]], test: true },
			]);
		});

		it("a carry starts from its own holds", () => {
			const out = fold([
				start,
				ev("chapters-carried", {
					patchset: PS2,
					from: PS1,
					holds: [
						{ chapter: id(1), files: [{ path: "a.test.ts", new: [[1, 9]] }] },
					],
				}),
			]);
			expect(out.get(PS2)?.split?.holds).toEqual([
				{ chapter: id(1), files: [{ path: "a.test.ts", new: [[1, 9]] }] },
			]);
		});
	});
});

describe("readSplit on a forged split", () => {
	const base = (): RawSplit => split1([set([])]);

	it("a hold of a chapter the tree lacks leaves its rows unplaced", () => {
		const r = readSplit(
			{
				...base(),
				holds: [{ chapter: id(9), files: [{ path: "b.ts", new: [[1, 4]] }] }],
			},
			rows,
		);
		expect(r.holds.has(id(9))).toBe(false);
		expect(r.unplaced).toContainEqual({ path: "b.ts", new: [[1, 4]] });
		expect(r.placed).toBe(0);
	});

	it("a path twice in one chapter's files is one file", () => {
		const r = readSplit(
			{
				...base(),
				holds: [
					{
						chapter: id(1),
						files: [
							{ path: "b.ts", new: [[1, 2]] },
							{ path: "a.ts", new: [[10, 11]] },
							{ path: "b.ts", new: [[3, 4]] },
						],
					},
				],
			},
			rows,
		);
		expect(r.holds.get(id(1))).toEqual([
			{
				path: "b.ts",
				new: [
					[1, 2],
					[3, 4],
				],
			},
			{ path: "a.ts", new: [[10, 11]] },
		]);
	});

	it("a chapter with no rows has an empty entry", () => {
		const r = readSplit(base(), rows);
		expect(r.holds.get(id(1))).toEqual([]);
		expect(r.holds.get(id(2))).toEqual([]);
	});

	it("a chapter id listed twice reads once", () => {
		const one = base();
		const r = readSplit(
			{
				...one,
				chapters: [
					...one.chapters,
					{ ...(one.chapters[0] as ChapterState), title: "Again" },
				],
				holds: [
					{
						chapter: id(1),
						files: [
							{ path: "c.bin", old: [[0, 1]] },
							{ path: "b.ts", new: [[1, 2]] },
						],
					},
				],
			},
			rows,
		);
		expect(r.chapters.map((c) => [c.id, c.title])).toEqual([
			[id(1), "Chapter 1"],
			[id(2), "Chapter 2"],
		]);
		expect(r.placed).toBe(1);
		expect(r.placed + r.unplaced.reduce((n, f) => n + lineCount(f), 0)).toBe(
			r.total,
		);
	});
});

describe("a hold or move for a chapter that can't hold rows is not read (CAR-536)", () => {
	const b14 = { chapter: id(1), files: [{ path: "b.ts", new: [[1, 4]] }] } as {
		chapter: string;
		files: FileHold[];
	};
	const b23 = (chapter: string) => ({
		chapter,
		files: [{ path: "b.ts", new: [[2, 3]] }] as FileHold[],
	});

	it("a row a placement gives to a chapter and to one the split lacks goes to the first", () => {
		const s = split1([set([b14]), placed([b23(id(2)), b23(id(9))])]);
		expect(holdsOf(s)).toEqual({
			[id(1)]: [
				{
					path: "b.ts",
					new: [
						[1, 2],
						[3, 4],
					],
				},
			],
			[id(2)]: [{ path: "b.ts", new: [[2, 3]] }],
		});
		expect(s.corrections).toBe(1);
	});

	it("the same in a set's holds", () => {
		expect(holdsOf(split1([set([b14, b23(id(9))])]))).toEqual({
			[id(1)]: [{ path: "b.ts", new: [[1, 4]] }],
		});
	});

	it("the same in a carry's holds", () => {
		const out = fold([
			set([]),
			ev("chapters-carried", {
				patchset: PS2,
				from: PS1,
				holds: [b14, b23(id(9))],
			}),
		]);
		expect(out.get(PS2)?.split?.holds).toEqual([
			{ chapter: id(1), files: [{ path: "b.ts", new: [[1, 4]] }] },
		]);
	});

	it("a placement none of whose moves is read changes nothing and is no correction", () => {
		const tree = [chapter(1), chapter(2), chapter(3, { parent: id(2) })];
		const start = () =>
			set(
				[
					{
						chapter: id(1),
						files: [{ path: "a.ts", new: [[1, 4]], test: true }],
					},
				],
				tree,
			);
		const want = {
			[id(1)]: [{ path: "a.ts", new: [[1, 4]], test: true }],
		};
		// To a chapter the split lacks and to a parent, one row.
		const one = split1([
			start(),
			placed([
				{ chapter: id(9), files: [{ path: "a.ts", new: [[2, 3]] }] },
				{ chapter: id(2), files: [{ path: "a.ts", new: [[2, 3]] }] },
			]),
		]);
		expect(holdsOf(one)).toEqual(want);
		expect(one.corrections).toBe(0);
		// To two chapters the split lacks, every row: the mark stays too.
		const all = split1([
			start(),
			placed([
				{ chapter: id(8), files: [{ path: "a.ts", new: [[1, 4]] }] },
				{ chapter: id(9), files: [{ path: "a.ts", new: [[1, 4]] }] },
			]),
			placed([{ chapter: id(1), files: [{ path: "a.ts", new: [[1, 2]] }] }]),
		]);
		expect(holdsOf(all)).toEqual(want);
		expect(all.corrections).toBe(1);
	});

	it("a row named only by moves that are not read stays, whatever else the event holds", () => {
		const s = split1([
			set([b14]),
			placed([
				b23(id(8)),
				b23(id(9)),
				{ chapter: id(2), files: [{ path: "c.bin", old: [[0, 1]] }] },
			]),
		]);
		expect(holdsOf(s)).toEqual({
			[id(1)]: [{ path: "b.ts", new: [[1, 4]] }],
			[id(2)]: [{ path: "c.bin", old: [[0, 1]] }],
		});
		expect(s.corrections).toBe(1);
	});

	it("readSplit: a hold that is not read takes no row from another chapter's", () => {
		const r = readSplit(
			{ ...split1([set([])]), holds: [b14, b23(id(9))] },
			rows,
		);
		expect(r.holds.get(id(1))).toEqual([{ path: "b.ts", new: [[1, 4]] }]);
		expect(r.placed).toBe(3);
	});
});

describe("the test mark: what the second review pinned (CAR-536)", () => {
	const marked = (chapters = [chapter(1), chapter(2)]) =>
		set(
			[
				{
					chapter: id(1),
					files: [{ path: "a.test.ts", new: [[1, 40]], test: true }],
				},
			],
			chapters,
		);
	const back = () =>
		placed([{ chapter: id(1), files: [{ path: "a.test.ts", new: [[5, 6]] }] }]);

	it("a deleted chapter back with its id has lost its mark", () => {
		const s = split1([
			marked(),
			ev("chapters-arranged", { chapters: [{ id: id(2) }] }),
			ev("chapters-arranged", {
				chapters: [{ id: id(2) }, { id: id(1), title: "Back" }],
			}),
			back(),
		]);
		expect(holdsOf(s)[id(1)]).toEqual([{ path: "a.test.ts", new: [[5, 6]] }]);
	});

	it("a chapter made a parent and back has lost its mark", () => {
		const s = split1([
			marked(),
			ev("chapters-arranged", {
				chapters: [{ id: id(1) }, { id: id(2), parent: id(1) }],
			}),
			ev("chapters-arranged", { chapters: [{ id: id(1) }, { id: id(2) }] }),
			back(),
		]);
		expect(holdsOf(s)[id(1)]).toEqual([{ path: "a.test.ts", new: [[5, 6]] }]);
	});

	it("a claim with test whose rows all go to none sets no mark", () => {
		const s = split1([
			set([{ chapter: id(1), files: [{ path: "a.test.ts", new: [[1, 3]] }] }]),
			placed([
				{
					chapter: id(1),
					files: [{ path: "a.test.ts", new: [[5, 7]], test: true }],
				},
				{ chapter: id(2), files: [{ path: "a.test.ts", new: [[5, 7]] }] },
			]),
		]);
		expect(holdsOf(s)).toEqual({
			[id(1)]: [{ path: "a.test.ts", new: [[1, 3]] }],
		});
	});

	it("kept while one side is still held (the new side emptied)", () => {
		const s = split1([
			set([
				{
					chapter: id(1),
					files: [
						{ path: "a.test.ts", old: [[1, 3]], new: [[1, 3]], test: true },
					],
				},
			]),
			placed([
				{ chapter: id(2), files: [{ path: "a.test.ts", new: [[1, 3]] }] },
			]),
			back(),
		]);
		expect(holdsOf(s)[id(1)]).toEqual([
			{ path: "a.test.ts", old: [[1, 3]], new: [[5, 6]], test: true },
		]);
	});

	it("another chapter's test in the same event doesn't mark this one", () => {
		const s = split1([
			set([]),
			placed([
				{
					chapter: id(1),
					files: [{ path: "a.test.ts", new: [[1, 3]], test: true }],
				},
				{ chapter: id(2), files: [{ path: "a.test.ts", new: [[5, 7]] }] },
			]),
		]);
		expect(holdsOf(s)).toEqual({
			[id(1)]: [{ path: "a.test.ts", new: [[1, 3]], test: true }],
			[id(2)]: [{ path: "a.test.ts", new: [[5, 7]] }],
		});
	});

	it("kept when an event moves all its rows away but gives it others of the file", () => {
		const s = split1([
			set([
				{
					chapter: id(1),
					files: [{ path: "a.test.ts", new: [[1, 3]], test: true }],
				},
			]),
			placed([
				{ chapter: id(2), files: [{ path: "a.test.ts", new: [[1, 3]] }] },
				{ chapter: id(1), files: [{ path: "a.test.ts", new: [[5, 6]] }] },
			]),
		]);
		expect(holdsOf(s)[id(1)]).toEqual([
			{ path: "a.test.ts", new: [[5, 6]], test: true },
		]);
	});

	it("readSplit: a path twice for a chapter takes the mark only from an entry that gives it a row it keeps", () => {
		const forged: RawSplit = {
			...split1([set([])]),
			holds: [
				{
					chapter: id(1),
					files: [
						{ path: "b.ts", new: [[1, 2]] },
						{ path: "b.ts", new: [[3, 4]], test: true },
					],
				},
				{ chapter: id(2), files: [{ path: "b.ts", new: [[3, 4]] }] },
			],
		};
		expect(readSplit(forged, rows).holds.get(id(1))).toEqual([
			{ path: "b.ts", new: [[1, 2]] },
		]);
	});
});

describe("tree rules the second review pinned (CAR-536)", () => {
	it("an arrange that gives a chapter subchapters takes its rows at once", () => {
		const s = split1([
			set([{ chapter: id(1), files: [{ path: "a.ts", new: [[10, 12]] }] }]),
			ev("chapters-arranged", {
				chapters: [{ id: id(1) }, { id: id(2), parent: id(1) }],
			}),
		]);
		expect(s.holds).toEqual([]);
	});

	it("readSplit: a repeated chapter id's later copy makes no parent", () => {
		const one = split1([set([])]);
		const r = readSplit(
			{
				...one,
				chapters: [
					...one.chapters,
					{ ...(one.chapters[0] as ChapterState), parent: id(2) },
				],
				holds: [{ chapter: id(2), files: [{ path: "b.ts", new: [[1, 2]] }] }],
			},
			rows,
		);
		expect(r.holds.get(id(2))).toEqual([{ path: "b.ts", new: [[1, 2]] }]);
	});

	it("two different events with one id at one ts: the one whose JSON sorts first is kept", () => {
		const a = set([], [chapter(1)]);
		const b = { ...set([], [chapter(5)]), id: a.id, ts: a.ts } as CrbEvent;
		const first = JSON.stringify(a) < JSON.stringify(b) ? id(1) : id(5);
		expect(first).toBe(id(1));
		for (const list of [
			[a, b],
			[b, a],
		]) {
			expect(split1(list).chapters.map((c) => c.id)).toEqual([first]);
		}
	});

	it("two events at one ts: the id orders them before the JSON does", () => {
		// The later id applies last, though its JSON sorts first ("{\"id\"" < "{\"p").
		const { id: _one, ...one } = set([], [chapter(1)]);
		const { id: _five, ...five } = set([], [chapter(5)]);
		const early = { ...five, ts: one.ts, id: "a-early" } as CrbEvent;
		const late = { id: "b-late", ...one } as CrbEvent;
		expect(JSON.stringify(late) < JSON.stringify(early)).toBe(true);
		for (const list of [
			[early, late],
			[late, early],
		]) {
			expect(split1(list).chapters.map((c) => c.id)).toEqual([id(1)]);
		}
	});
});
