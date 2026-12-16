import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	isFileLevel,
	type ModelChapter,
	modelFileOrder,
	modelFold,
	modelRead,
	type Row,
	readingOrder,
	rowsOf,
	type Seen,
} from "../../../test/chapters-model";
import type { DiffRows, FileRows } from "../../shared/chapterRows";
import { type LineRanges, normalize } from "../../shared/lineRanges";
import { type CrbEvent, parseEventLines } from "../review/events";
import { foldChapters, type RawSplit, readSplit, type TextBy } from "./fold";

/**
 * The chapters fold and its read against a naive model
 * (test/chapters-model.ts), and the invariant (spec "The invariant, and
 * how it is enforced"): every changed row is held by exactly one chapter
 * that can hold rows, or is Unplaced. The oracles are plain row sets
 * (path, side, line), never the range helpers the code uses. Seeded: no
 * clock, no I/O.
 */

const cid = (i: number) => `01jf00000000000000000${String(i).padStart(5, "0")}`;
const eid = (i: number) => `01jg00000000000000000${String(i).padStart(5, "0")}`;
const REV = ["1", "2", "3"].map((d) => d.repeat(64));
const STRANGER = "9".repeat(64);
const PATHS = ["a.ts", "b.ts", "c.bin"];
const POOL = 5;
const agent = { name: "claude", version: "1" };

/** Up to three runs, and old-side line 0 (the file-level row) half the time where `zero`. */
const rangesArb = (zero: boolean) =>
	fc
		.tuple(
			fc.array(
				fc
					.tuple(
						fc.integer({ min: 1, max: 14 }),
						fc.integer({ min: 1, max: 4 }),
					)
					.map(([s, n]): [number, number] => [s, s + n]),
				{ maxLength: 3 },
			),
			zero ? fc.boolean() : fc.constant(false),
		)
		.map(([r, z]) => normalize(z ? [...r, [0, 1]] : r));

const diffArb = fc
	.array(
		fc.record({
			path: fc.constantFrom(...PATHS),
			old: rangesArb(true),
			fresh: rangesArb(false),
		}),
		{ minLength: 1, maxLength: 3 },
	)
	.map((files) => {
		const out = new Map<string, FileRows>();
		for (const { path, old, fresh } of files) {
			if (out.has(path) || old.length + fresh.length === 0) continue;
			out.set(path, { order: [], old, new: fresh });
		}
		return out as DiffRows;
	});

/** A diff's rows, as a plain set. */
const diffSet = (diff: DiffRows) =>
	rowsOf([...diff].map(([path, f]) => ({ path, old: f.old, new: f.new })));

interface HoldSpec {
	path: string;
	/** Mostly: the path is the group's own (one path per group), so groups seldom collide. */
	lane: boolean;
	old: LineRanges;
	fresh: LineRanges;
	test: boolean;
}
const holdArb: fc.Arbitrary<HoldSpec> = fc.oneof(
	{
		weight: 4,
		arbitrary: fc
			.record({
				path: fc.constantFrom(...PATHS, "ghost.ts"),
				lane: fc.oneof(
					{ weight: 3, arbitrary: fc.constant(true) },
					{ weight: 1, arbitrary: fc.constant(false) },
				),
				old: rangesArb(true),
				fresh: rangesArb(false),
				test: fc.boolean(),
			})
			.filter((h) => h.old.length + h.fresh.length > 0),
	},
	// Every row a diff of rangesArb can have in the file.
	{
		weight: 1,
		arbitrary: fc.record({
			path: fc.constantFrom(...PATHS),
			lane: fc.oneof(
				{ weight: 3, arbitrary: fc.constant(true) },
				{ weight: 1, arbitrary: fc.constant(false) },
			),
			old: fc.constant<LineRanges>([[0, 20]]),
			fresh: fc.constant<LineRanges>([[1, 20]]),
			test: fc.boolean(),
		}),
	},
);
const holdOf = (h: HoldSpec, group: number) => ({
	path: h.lane ? (PATHS[group % PATHS.length] as string) : h.path,
	...(h.old.length > 0 ? { old: h.old } : {}),
	...(h.fresh.length > 0 ? { new: h.fresh } : {}),
	...(h.test ? { test: true } : {}),
});

/** A group's chapter: mostly a chapter of the tree in force (`pick`), else any of the pool, or null. */
interface GroupSpec {
	pick: number;
	/** `stranger`: a chapter no tree has. */
	from: "tree" | "pool" | "none" | "stranger";
	files: HoldSpec[];
}
const groupArb = (nullable: boolean): fc.Arbitrary<GroupSpec> =>
	fc.record({
		pick: fc.nat(),
		from: fc.oneof(
			{ weight: 8, arbitrary: fc.constant("tree" as const) },
			{ weight: 1, arbitrary: fc.constant("pool" as const) },
			{ weight: nullable ? 2 : 0, arbitrary: fc.constant("none" as const) },
		) as fc.Arbitrary<GroupSpec["from"]>,
		files: fc.array(holdArb, { minLength: 1, maxLength: 2 }),
	});

/** A valid tree over the pool: unique ids, parents earlier top-level chapters, one housekeeping chapter at most. */
/** `nest`: one chapter in that many (after the first) is a subchapter. */
const treeArbOf = (nest: number) =>
	fc
		.uniqueArray(fc.integer({ min: 0, max: POOL - 1 }), {
			minLength: 2,
			maxLength: 4,
		})
		.chain((ids) =>
			fc
				.tuple(
					...ids.map(() =>
						fc.record({
							sub: fc.oneof(
								{ weight: nest - 1, arbitrary: fc.constant(false) },
								{ weight: 1, arbitrary: fc.constant(true) },
							),
							pick: fc.nat(3),
							closed: fc.boolean(),
							house: fc.nat(5),
							title: fc.constantFrom("T", "U"),
							intro: fc.constantFrom("", "I"),
							keep: fc.boolean(),
						}),
					),
				)
				.map((specs) => {
					const out: {
						id: string;
						parent?: string;
						title: string;
						intro: string;
						keep: boolean;
						closed?: true;
						housekeeping?: true;
					}[] = [];
					let house = false;
					specs.forEach((s, i) => {
						const tops = out.filter((c) => c.parent === undefined);
						const parent =
							s.sub && tops.length > 0
								? tops[s.pick % tops.length]?.id
								: undefined;
						const hk = parent === undefined && s.house === 0 && !house;
						if (hk) house = true;
						out.push({
							id: cid(ids[i] as number),
							...(parent ? { parent } : {}),
							title: s.title,
							intro: s.intro,
							keep: s.keep,
							...(s.closed ? { closed: true as const } : {}),
							...(hk ? { housekeeping: true as const } : {}),
						});
					});
					return out;
				}),
		);

const linkArb = fc.oneof(
	fc.record({ step: fc.constant("s") }),
	fc.record({
		step: fc.constant("s"),
		chapter: fc.integer({ min: 0, max: POOL - 1 }).map(cid),
	}),
);

type Payload =
	| {
			type: "chapters-set";
			overview: string;
			flow: { step: string; chapter?: string }[];
			chapters: { id: string; parent?: string }[];
			holds: GroupSpec[];
	  }
	| { type: "chapter-text"; text: Record<string, unknown>; pick: number }
	| { type: "chapters-arranged"; chapters: { id: string; parent?: string }[] }
	| { type: "rows-placed"; moves: GroupSpec[] }
	| { type: "chapters-carried"; fromPrev: boolean; holds: GroupSpec[] }
	| { type: "line-marks" }
	/** Three events: an arrange that deletes a chapter, one that brings it back, a placement into it without `test`. */
	| { type: "comeback"; pick: number; path: number }
	/** An arrange that nests one top-level chapter under another. */
	| { type: "nest"; pick: number; under: number };

const payloadArb: fc.Arbitrary<Payload> = fc.oneof(
	{
		weight: 3,
		arbitrary: fc.record({
			type: fc.constant("chapters-set" as const),
			overview: fc.constantFrom("", "O"),
			flow: fc.array(linkArb, { maxLength: 2 }),
			chapters: treeArbOf(4).map((l) => l.map(({ keep: _, ...c }) => c)),
			holds: fc.array(groupArb(false), { maxLength: 4 }),
		}),
	},
	{
		weight: 1,
		arbitrary: fc.constant<Payload>({
			type: "chapters-set",
			overview: "",
			flow: [],
			chapters: [],
			holds: [],
		}),
	},
	{
		weight: 2,
		arbitrary: fc.record({
			type: fc.constant("chapter-text" as const),
			pick: fc.nat(),
			// The four valid forms.
			text: fc.oneof(
				fc.record({ title: fc.constantFrom("R1", "R2") }),
				fc.record({ intro: fc.constantFrom("J1", "J2") }),
				fc.record({
					chapter: fc.constant("overview"),
					overview: fc.constantFrom("O1", "O2"),
				}),
				fc.record({
					chapter: fc.constant("overview"),
					flow: fc.array(linkArb, { maxLength: 2 }),
				}),
			),
		}),
	},
	{
		weight: 3,
		arbitrary: fc.record({
			type: fc.constant("chapters-arranged" as const),
			// A kept chapter mostly carries no texts; a new one without a title skips the event.
			// Nesting often, so a chapter that holds rows is given subchapters.
			chapters: treeArbOf(2).map((l) =>
				l.map(({ keep, title, intro, ...c }) =>
					keep ? { ...c, title, intro } : c,
				),
			),
		}),
	},
	{
		weight: 5,
		arbitrary: fc.record({
			type: fc.constant("rows-placed" as const),
			moves: fc.array(groupArb(true), { minLength: 1, maxLength: 3 }),
		}),
	},
	{
		weight: 4,
		arbitrary: fc.record({
			type: fc.constant("chapters-carried" as const),
			fromPrev: fc.oneof(
				{ weight: 5, arbitrary: fc.constant(true) },
				{ weight: 1, arbitrary: fc.constant(false) },
			),
			holds: fc.array(groupArb(false), { maxLength: 3 }),
		}),
	},
	// A placement whose every move is for a chapter no tree has.
	{
		weight: 1,
		arbitrary: fc.record({
			type: fc.constant("rows-placed" as const),
			moves: fc.array(
				groupArb(false).map((g) => ({ ...g, from: "stranger" as const })),
				{ minLength: 1, maxLength: 2 },
			),
		}),
	},
	{
		weight: 2,
		arbitrary: fc.record({
			type: fc.constant("comeback" as const),
			pick: fc.nat(),
			path: fc.nat(),
		}),
	},
	{
		weight: 2,
		arbitrary: fc.record({
			type: fc.constant("nest" as const),
			pick: fc.nat(),
			under: fc.nat(),
		}),
	},
	// Another type in the ref: the fold reads past it.
	{ weight: 1, arbitrary: fc.constant({ type: "line-marks" as const }) },
);

const eventArb = fc.record({
	payload: payloadArb,
	// Now and then the id of an earlier event, with other content.
	sameId: fc.oneof(
		{ weight: 9, arbitrary: fc.constant(null) },
		{ weight: 1, arbitrary: fc.nat() },
	),
	ts: fc.nat(6),
	human: fc.boolean(),
	ps: fc.constantFrom(0, 0, 0, 1, 1, 1, 2, 2),
});
type EventSpec = typeof eventArb extends fc.Arbitrary<infer T> ? T : never;

/**
 * The events as written: chapters drawn mostly from the tree in force
 * (followed through the specs in (patch set, ts) order), a carry mostly
 * from its predecessor.
 */
function build(specs: readonly EventSpec[]): object[] {
	const tsOf = (s: EventSpec) =>
		s.payload.type === "chapters-set" && s.payload.chapters.length > 0
			? s.ts % 3
			: s.ts;
	const order = specs
		.map((s, i) => ({ s, i }))
		.sort((a, b) => a.s.ps - b.s.ps || tsOf(a.s) - tsOf(b.s));
	/** The chapters of the tree in force that can hold rows, and the whole tree. */
	let tree: string[] = [];
	type Entry = { id: string; parent?: string; housekeeping?: true };
	let full: Entry[] = [];
	const leavesOf = (list: readonly { id: string; parent?: string }[]) =>
		list.filter((c) => !list.some((x) => x.parent === c.id)).map((c) => c.id);
	const out: object[][] = new Array(specs.length);
	const chapterOf = (g: GroupSpec) =>
		g.from === "none"
			? null
			: g.from === "stranger"
				? cid(POOL + (g.pick % 2))
				: g.from === "pool" || tree.length === 0
					? cid(g.pick % POOL)
					: (tree[g.pick % tree.length] as string);
	const groups = (list: readonly GroupSpec[]) =>
		list.map((g, i) => ({
			chapter: chapterOf(g),
			files: g.files.map((f) => holdOf(f, i)),
		}));
	for (const { s, i } of order) {
		const p = s.payload;
		const by =
			p.type === "chapters-carried"
				? "auto"
				: s.human || p.type === "line-marks"
					? "human"
					: "ai";
		const base = {
			v: 1,
			id: s.sameId !== null && i > 0 ? eid(s.sameId % i) : eid(i),
			// Sets mostly come first, so the other events act on a split.
			ts: tsOf(s),
			by,
			actor: "dan",
			patchset: REV[s.ps],
			...(by === "ai" ? { agent } : {}),
		};
		let payload: object;
		switch (p.type) {
			case "comeback":
			case "nest": {
				const tops = full.filter((c) => c.parent === undefined);
				const free = tops.filter(
					(c) => !c.housekeeping && !full.some((x) => x.parent === c.id),
				);
				const shape = (list: Entry[]) =>
					list.map(({ id, parent, housekeeping }) => ({
						id,
						...(parent ? { parent } : {}),
						...(housekeeping ? { housekeeping } : {}),
					}));
				const arranged = (k: number, chapters: object[]) => ({
					...base,
					id: eid(1000 + 3 * i + k),
					type: "chapters-arranged",
					chapters,
				});
				if (p.type === "nest") {
					const child = free[p.pick % Math.max(free.length, 1)];
					const parents = tops.filter((c) => c.id !== child?.id);
					const parent = parents[p.under % Math.max(parents.length, 1)];
					if (!child || !parent) {
						out[i] = [];
						continue;
					}
					full = full.map((c) =>
						c.id === child.id ? { ...c, parent: parent.id } : c,
					);
					tree = leavesOf(full);
					out[i] = [arranged(0, shape(full))];
					continue;
				}
				const gone = tree.length > 0 ? tree[p.pick % tree.length] : undefined;
				if (!gone) {
					out[i] = [];
					continue;
				}
				const path = PATHS[p.path % PATHS.length] as string;
				out[i] = [
					arranged(0, shape(full.filter((c) => c.id !== gone))),
					arranged(
						1,
						shape(full).map((c) =>
							c.id === gone ? { ...c, title: "Back" } : c,
						),
					),
					{
						...base,
						id: eid(1000 + 3 * i + 2),
						type: "rows-placed",
						moves: [
							{
								chapter: gone,
								files: [{ path, old: [[0, 20]], new: [[1, 20]] }],
							},
						],
					},
				];
				continue;
			}
			case "chapters-set":
				full = p.chapters;
				tree = leavesOf(p.chapters);
				payload = { ...p, holds: groups(p.holds) };
				break;
			case "chapter-text": {
				const chapter =
					tree.length > 0 ? tree[p.pick % tree.length] : cid(p.pick % POOL);
				payload = { type: p.type, chapter, ...p.text };
				break;
			}
			case "chapters-arranged":
				payload = p;
				// Skipped when a new chapter has no title: the tree stays.
				if (
					p.chapters.every(
						(c) => "title" in c || full.some((x) => x.id === c.id),
					)
				) {
					full = p.chapters;
					tree = leavesOf(p.chapters);
				}
				break;
			case "rows-placed":
				payload = { type: p.type, moves: groups(p.moves) };
				break;
			case "chapters-carried":
				payload = {
					type: p.type,
					from: p.fromPrev && s.ps > 0 ? REV[s.ps - 1] : STRANGER,
					holds: groups(p.holds),
				};
				break;
			case "line-marks":
				payload = {
					type: p.type,
					files: [
						{ path: "a.ts", marks: [{ state: "reviewed", new: [[1, 9]] }] },
					],
				};
				break;
		}
		out[i] = [{ ...base, ...payload }];
	}
	return out.flat();
}

const scenarioArb = fc.record({
	diffs: fc.tuple(diffArb, diffArb, diffArb),
	events: fc.array(eventArb, { maxLength: 14 }),
	shuffle: fc.array(fc.nat(), { maxLength: 20 }),
	repeats: fc.array(fc.nat(), { maxLength: 3 }),
});

const parse = (list: readonly object[]) =>
	parseEventLines(`s\n\n${list.map((e) => JSON.stringify(e)).join("\n")}\n`);

/** `list` scrambled, some repeated. */
function scrambled<T>(
	list: readonly T[],
	repeats: number[],
	shuffle: number[],
) {
	const out = [...list];
	for (const r of repeats)
		if (list.length > 0) out.push(list[r % list.length] as T);
	for (let i = 0; i < shuffle.length && out.length > 1; i++) {
		const j = (shuffle[i] as number) % out.length;
		const k = i % out.length;
		[out[j], out[k]] = [out[k] as T, out[j] as T];
	}
	return out;
}

/** The rows `files` list, a row listed twice counted twice. */
const listed = (files: readonly { old?: LineRanges; new?: LineRanges }[]) =>
	files.reduce(
		(n, f) =>
			n +
			[...(f.old ?? []), ...(f.new ?? [])].reduce((m, [s, e]) => m + e - s, 0),
		0,
	);

const sorted = <T>(it: Iterable<T>) =>
	[...it].map((x) => JSON.stringify(x)).sort();
const tree = (list: readonly ModelChapter[]) =>
	list.map((c) => [c.id, c.parent, c.title, c.intro, c.closed, c.housekeeping]);

describe("chapters fold and read (property)", () => {
	it("equal the naive model, and every changed row is held once or unplaced", () => {
		const seen: Seen = new Map();
		const count = (what: string) => seen.set(what, (seen.get(what) ?? 0) + 1);
		fc.assert(
			fc.property(scenarioArb, ({ diffs, events, shuffle, repeats }) => {
				const raw = build(events);
				const parsed = parse(raw);
				// Every generated event is valid: the model reads them all.
				expect(parsed).toHaveLength(raw.length);
				const n = 1 + (events.length % 3);
				const patchsets = REV.slice(0, n).map((revision, i) => ({
					number: i + 1,
					revision,
				}));
				const got = foldChapters(
					scrambled(parsed, repeats, shuffle),
					[...patchsets].reverse(),
				);
				const want = modelFold(parsed, patchsets, seen);
				patchsets.forEach(({ revision }, index) => {
					const g = got.get(revision);
					const w = want.get(revision);
					expect(g?.own).toBe(w?.own);
					expect(g?.carried).toBe(w?.carried);
					expect(g?.split === null).toBe(w?.split === null);
					const split = g?.split;
					const model = w?.split;
					if (!split || !model) return;
					count("splits");
					expect(tree(split.chapters)).toEqual(
						tree(readingOrder(model.chapters)),
					);
					expect(split.overview).toBe(model.overview);
					expect(split.flow).toEqual(model.flow);
					expect(split.corrections).toBe(model.corrections);
					// The stored holds: each row once, each path once per chapter.
					const rowsTo = new Map<Row, string>();
					const test = new Set<string>();
					for (const h of split.holds) {
						const paths = h.files.map((f) => f.path);
						expect(new Set(paths).size).toBe(paths.length);
						for (const f of h.files) {
							if (f.test) test.add(`${h.chapter}|${f.path}`);
							for (const row of rowsOf([f])) {
								expect(rowsTo.has(row)).toBe(false);
								rowsTo.set(row, h.chapter);
							}
						}
					}
					expect(sorted(rowsTo)).toEqual(sorted(model.rowsTo));
					// Each chapter's files in the chapter's own order.
					expect(
						new Map(
							split.holds.map((h) => [
								h.chapter,
								[...new Set(h.files.map((f) => f.path))],
							]),
						),
					).toEqual(modelFileOrder(model));
					expect(sorted(test)).toEqual(sorted(model.test));
					// The read against this patch set's diff.
					const diff = diffs[index] as DiffRows;
					const rows = diffSet(diff);
					const read = readSplit(split, diff);
					const m = modelRead(model.chapters, model.rowsTo, rows);
					const held = new Map<Row, string>();
					for (const [chapter, files] of read.holds) {
						for (const f of files) {
							expect(f.test === true).toBe(
								model.test.has(`${chapter}|${f.path}`),
							);
							for (const row of rowsOf([f])) {
								expect(held.has(row)).toBe(false);
								held.set(row, chapter);
							}
						}
					}
					expect(sorted(held)).toEqual(sorted(m.held));
					const unplaced = rowsOf(read.unplaced);
					expect(listed(read.unplaced)).toBe(unplaced.size);
					expect(sorted(unplaced)).toEqual(sorted(m.unplaced));
					// The invariant, on plain sets: held and unplaced are every row, each once.
					for (const row of rows) {
						expect(held.has(row) !== unplaced.has(row)).toBe(true);
					}
					expect(held.size + unplaced.size).toBe(rows.size);
					expect([read.placed, read.total]).toEqual([m.placed, m.total]);
					const parents = new Set(model.chapters.map((c) => c.parent));
					expect(sorted(read.holds.keys())).toEqual(
						sorted(
							model.chapters.filter((c) => !parents.has(c.id)).map((c) => c.id),
						),
					);
					if (m.held.size > 0) count("splits with placed rows");
					if (new Set(m.held.values()).size > 1)
						count("splits with rows in two or more chapters");
					if (m.held.size > 0 && m.unplaced.size === 0)
						count("splits with every row placed");
					if ([...m.held.keys()].some(isFileLevel))
						count("splits with a held file-level row");
				});
			}),
			{ numRuns: 1600, seed: 536 },
		);
		// About half of what seed 536 reaches (printed with CRB_PRINT_REACHED=1).
		const floors: [string, number][] = [
			["splits", 400],
			["splits with placed rows", 180],
			["splits with rows in two or more chapters", 30],
			["splits with every row placed", 35],
			["splits with a held file-level row", 90],
			["a carry applied", 30],
			["a carry applied that sorts after another event", 20],
			["two different events with one id", 45],
			["a mark kept by a placement without test", 10],
			["a mark dropped because an event took the rows", 20],
			["a mark dropped with its chapter", 50],
			["a chapter back after losing its mark, given rows without test", 10],
			["an arrange takes the rows of a chapter it gives subchapters", 18],
			["a placement with every move skipped", 30],
		];
		if (process.env.CRB_PRINT_REACHED) console.log(JSON.stringify([...seen]));
		for (const [what, floor] of floors) {
			expect([what, (seen.get(what) ?? 0) >= floor]).toEqual([what, true]);
		}
	});

	it("readSplit of a forged split: held and unplaced are every row of the diff, each once", () => {
		const by: TextBy = { by: "ai", patchset: 1, ts: 1 };
		const ranges = fc.array(
			fc
				.tuple(fc.integer({ min: 0, max: 14 }), fc.integer({ min: 0, max: 6 }))
				.map(([s, n]): [number, number] => [s, s + n]),
			{ maxLength: 4 },
		);
		const forgedArb = fc.record({
			// A chapter id twice, a chapter the holds name that the tree lacks, a parent.
			chapters: fc.array(
				fc.record({
					id: fc.integer({ min: 0, max: 3 }).map(cid),
					parent: fc.oneof(
						{ weight: 4, arbitrary: fc.constant(null) },
						{ weight: 1, arbitrary: fc.integer({ min: 0, max: 4 }).map(cid) },
					),
				}),
				{ minLength: 1, maxLength: 5 },
			),
			// A row in two chapters, a path twice in one chapter's files.
			holds: fc.array(
				fc.record({
					chapter: fc.integer({ min: 0, max: 4 }).map(cid),
					files: fc.array(
						fc.record({
							path: fc.constantFrom(...PATHS, "ghost.ts", "__proto__"),
							old: ranges,
							new: ranges,
							test: fc.boolean(),
						}),
						{ maxLength: 4 },
					),
				}),
				{ maxLength: 6 },
			),
			flow: fc.array(linkArb, { maxLength: 2 }),
		});
		const seen = new Map<string, number>();
		const count = (what: string) => seen.set(what, (seen.get(what) ?? 0) + 1);
		fc.assert(
			fc.property(forgedArb, diffArb, (forged, diff) => {
				const split: RawSplit = {
					chapters: forged.chapters.map((c, i) => ({
						...c,
						title: `T${i}`,
						intro: "",
						closed: false,
						housekeeping: false,
						titleBy: by,
						introBy: by,
					})),
					overview: "",
					overviewBy: by,
					flow: forged.flow,
					flowBy: by,
					holds: forged.holds.map((h) => ({
						chapter: h.chapter,
						files: h.files.map((f) => ({
							path: f.path,
							old: f.old,
							new: f.new,
							...(f.test ? { test: true as const } : {}),
						})),
					})),
					setBy: by,
					corrections: 0,
				};
				const read = readSplit(split, diff);
				const rows = diffSet(diff);
				// The oracle: the first of each id; a row is held when exactly one chapter that can hold rows claims it.
				const ids = new Set<string>();
				const first = forged.chapters.filter(
					(c) => !ids.has(c.id) && ids.add(c.id),
				);
				const parents = new Set(first.map((c) => c.parent));
				const claims = new Map<Row, Set<string>>();
				for (const h of forged.holds) {
					if (!ids.has(h.chapter) || parents.has(h.chapter)) continue;
					for (const row of rowsOf(h.files)) {
						if (!rows.has(row)) continue;
						const set = claims.get(row) ?? new Set<string>();
						set.add(h.chapter);
						claims.set(row, set);
					}
				}
				const want = new Map<Row, string>();
				for (const [row, set] of claims) {
					if (set.size === 1) want.set(row, [...set][0] as string);
					else count("a row two chapters claim");
				}
				const held = new Map<Row, string>();
				for (const [chapter, files] of read.holds) {
					expect(ids.has(chapter) && !parents.has(chapter)).toBe(true);
					for (const row of rowsOf(files)) {
						expect(held.has(row)).toBe(false);
						held.set(row, chapter);
					}
				}
				expect(sorted(held)).toEqual(sorted(want));
				const unplaced = rowsOf(read.unplaced);
				expect(listed(read.unplaced)).toBe(unplaced.size);
				for (const row of rows)
					expect(held.has(row) !== unplaced.has(row)).toBe(true);
				expect(held.size + unplaced.size).toBe(rows.size);
				const lines = (it: Iterable<Row>) =>
					[...it].filter((r) => !isFileLevel(r)).length;
				expect([read.placed, read.total]).toEqual([
					lines(want.keys()),
					lines(rows),
				]);
				expect(read.chapters.map((c) => c.id)).toEqual(first.map((c) => c.id));
				if (want.size > 0) count("forged splits with held rows");
				if (forged.chapters.length > first.length) count("a chapter id twice");
				if (
					forged.holds.some(
						(h) => !ids.has(h.chapter) && rowsOf(h.files).size > 0,
					)
				)
					count("a hold of a chapter the tree lacks");
			}),
			{ numRuns: 1500, seed: 538 },
		);
		if (process.env.CRB_PRINT_REACHED) console.log(JSON.stringify([...seen]));
		for (const [what, floor] of [
			["forged splits with held rows", 150],
			["a row two chapters claim", 40],
			["a chapter id twice", 100],
			["a hold of a chapter the tree lacks", 150],
		] as const) {
			expect([what, (seen.get(what) ?? 0) >= floor]).toEqual([what, true]);
		}
	});

	it("foldChapters and readSplit never throw on what the parser returns", () => {
		fc.assert(
			fc.property(
				scenarioArb,
				fc.array(fc.anything(), { maxLength: 5 }),
				({ diffs, events }, junk) => {
					const message = `s\n\n${[...build(events), ...junk]
						.map((e) => {
							try {
								return JSON.stringify(e);
							} catch {
								return "";
							}
						})
						.join("\n")}\n`;
					const ps = REV.map((revision, i) => ({ number: i + 1, revision }));
					for (const { split } of foldChapters(
						parseEventLines(message) as CrbEvent[],
						ps,
					).values()) {
						if (split) readSplit(split, diffs[0]);
					}
				},
			),
			{ numRuns: 200, seed: 537 },
		);
	});
});
