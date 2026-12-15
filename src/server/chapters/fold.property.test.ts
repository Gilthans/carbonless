import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	type DiffRows,
	type FileRows,
	lineCount,
	meet,
	minus,
} from "../../shared/chapterRows";
import { type LineRanges, normalize, union } from "../../shared/lineRanges";
import { parseEventLines } from "../review/events";
import { foldChapters, readSplit } from "./fold";

/**
 * The invariant (spec "The invariant, and how it is enforced"), over
 * generated diffs and stored events, forged and mutated ones included:
 * every changed row is held by exactly one chapter that can hold rows, or
 * is Unplaced; no row outside the diff is ever held; nothing throws.
 */

const chapterId = (i: number) =>
	`01jf00000000000000000${String(i).padStart(5, "0")}`;
const eventId = (i: number) =>
	`01jg00000000000000000${String(i).padStart(5, "0")}`;
const REVISIONS = ["1", "2", "3"].map((d) => d.repeat(64));
/** A patch set the review doesn't have. */
const STRANGER = "9".repeat(64);
const PATHS = ["a.ts", "b.ts", "c.bin", "d.ts"];
const agent = { name: "claude", version: "1" };

const rangesArb = (min: number, minLength = 0) =>
	fc
		.array(
			fc
				.tuple(fc.integer({ min, max: 40 }), fc.integer({ min: 1, max: 8 }))
				.map(([s, n]): [number, number] => [s, s + n]),
			{ minLength, maxLength: 4 },
		)
		.map((r) => normalize(r));

/** A diff: some files, each with old lines (maybe the file-level row) and new lines. */
const diffArb = fc
	.array(
		fc.record({
			path: fc.constantFrom(...PATHS),
			old: rangesArb(0),
			fresh: rangesArb(1),
		}),
		{ minLength: 1, maxLength: 4 },
	)
	.map((files) => {
		const out = new Map<string, FileRows>();
		for (const { path, old, fresh } of files) {
			if (out.has(path) || (old.length === 0 && fresh.length === 0)) continue;
			const order: { side: "old" | "new"; line: number }[] = [];
			for (const [s, e] of old)
				for (let l = s; l < e; l++) order.push({ side: "old", line: l });
			for (const [s, e] of fresh)
				for (let l = s; l < e; l++) order.push({ side: "new", line: l });
			out.set(path, { order, old, new: fresh });
		}
		return out as DiffRows;
	});

/** Rows inside and outside the diff, on known and unknown paths. */
const holdArb = fc
	.record({
		path: fc.constantFrom(...PATHS, "ghost.ts"),
		old: rangesArb(0, 1),
		new: rangesArb(1, 1),
		sides: fc.constantFrom("old", "new", "both"),
		test: fc.boolean(),
	})
	.map(({ path, old, new: fresh, sides, test }) => ({
		path,
		...(sides !== "new" ? { old } : {}),
		...(sides !== "old" ? { new: fresh } : {}),
		...(test ? { test: true } : {}),
	}));

const idArb = fc.integer({ min: 0, max: 7 }).map(chapterId);
const groupArb = (nullable: boolean) =>
	fc.record({
		chapter: nullable ? fc.option(idArb, { nil: null }) : idArb,
		files: fc.array(holdArb, { minLength: 1, maxLength: 3 }),
	});

/**
 * A chapter tree, mostly valid: unique ids, parents earlier in the list;
 * sometimes broken (an empty title, a third level, two housekeeping
 * chapters), which the parser drops.
 */
const treeArb = fc
	.uniqueArray(fc.integer({ min: 0, max: 7 }), { minLength: 1, maxLength: 6 })
	.chain((ids) =>
		fc
			.tuple(
				...ids.map((_, i) =>
					fc.record({
						parent: fc.oneof(
							{ weight: 2, arbitrary: fc.constant(null) },
							{ weight: 1, arbitrary: fc.nat(Math.max(i - 1, 0)) },
						),
						title: fc.oneof(
							{ weight: 30, arbitrary: fc.constantFrom("T", "Other") },
							{ weight: 1, arbitrary: fc.constant("") },
						),
						keepTitle: fc.boolean(),
						closed: fc.boolean(),
						housekeeping: fc.nat(9),
					}),
				),
			)
			.map((specs) =>
				specs.map((spec, i) => ({
					id: chapterId(ids[i] as number),
					...(spec.parent !== null && i > 0
						? { parent: chapterId(ids[spec.parent] as number) }
						: {}),
					title: spec.title,
					keepTitle: spec.keepTitle,
					intro: "",
					...(spec.closed ? { closed: true } : {}),
					...(spec.housekeeping === 0 ? { housekeeping: true } : {}),
				})),
			),
	);
const chaptersArb = treeArb.map((list) =>
	list.map(({ keepTitle: _, ...c }) => c),
);
/** An arrange: new chapters carry a title, known ones mostly don't. */
const arrangedArb = treeArb.map((list) =>
	list.map(({ keepTitle, title, intro: _, ...c }) =>
		keepTitle ? { ...c, title } : c,
	),
);

const payloadArb = fc.oneof(
	{
		weight: 3,
		arbitrary: fc.record({
			type: fc.constant("chapters-set"),
			overview: fc.constant("O"),
			flow: fc.array(fc.record({ step: fc.constant("s"), chapter: idArb }), {
				maxLength: 2,
			}),
			chapters: chaptersArb,
			holds: fc.array(groupArb(false), { maxLength: 4 }),
		}),
	},
	fc.record({
		type: fc.constant("chapter-text"),
		chapter: fc.oneof(idArb, fc.constant("overview")),
		title: fc.constant("Renamed"),
	}),
	fc.record({ type: fc.constant("chapters-arranged"), chapters: arrangedArb }),
	{
		weight: 3,
		arbitrary: fc.record({
			type: fc.constant("rows-placed"),
			moves: fc.array(groupArb(true), { minLength: 1, maxLength: 3 }),
		}),
	},
	fc.record({
		type: fc.constant("chapters-carried"),
		from: fc.constantFrom(...REVISIONS, STRANGER),
		holds: fc.array(groupArb(false), { maxLength: 3 }),
	}),
	// Marks in the chapters ref: the fold must ignore them.
	fc.record({
		type: fc.constant("line-marks"),
		files: fc.constant([
			{ path: "a.ts", marks: [{ state: "reviewed", new: [[1, 40]] }] },
		]),
	}),
	fc.record({
		type: fc.constant("cluster-state"),
		cluster: fc.constant("c1"),
		path: fc.constant("a.ts"),
		state: fc.constant("reviewed"),
	}),
);

const rawEventArb = fc
	.record({
		payload: payloadArb,
		// Now and then two events share an id.
		id: fc.integer({ min: 0, max: 200 }).map(eventId),
		ts: fc.nat(30),
		// Mostly the right writer; sometimes a forged one.
		by: fc.constantFrom("ai", "ai", "human", "human", "auto"),
		patchset: fc.constantFrom(
			REVISIONS[0] as string,
			REVISIONS[0] as string,
			REVISIONS[1] as string,
			REVISIONS[2] as string,
			STRANGER,
		),
		// Mostly an agent's names it; sometimes it is forged without.
		withAgent: fc.oneof(
			{ weight: 8, arbitrary: fc.constant(true) },
			{ weight: 1, arbitrary: fc.constant(false) },
		),
		// A mark field forged onto the event.
		mark: fc.oneof(
			{ weight: 12, arbitrary: fc.constant(null) },
			{ weight: 1, arbitrary: fc.constantFrom("state", "lines", "reviewed") },
		),
	})
	.map(({ payload, id, ts, by, patchset, withAgent, mark }) => {
		const by2 =
			payload.type === "chapters-carried" && by !== "human" ? "auto" : by;
		const fixedBy =
			payload.type !== "chapters-carried" && by2 === "auto" && withAgent
				? "ai"
				: by2;
		return {
			v: 1,
			id,
			// Sets mostly come first, so later events act on a split.
			ts: payload.type === "chapters-set" ? ts % 4 : ts,
			by: fixedBy,
			actor: "dan",
			patchset,
			...(fixedBy === "ai" && withAgent ? { agent } : {}),
			...payload,
			...(mark ? { [mark]: "reviewed" } : {}),
		};
	});

const scenarioArb = fc.record({
	diff: diffArb,
	patchsets: fc.integer({ min: 1, max: 3 }),
	events: fc.array(rawEventArb, { maxLength: 25 }),
	repeats: fc.array(fc.nat(), { maxLength: 4 }),
	shuffle: fc.array(fc.nat(), { maxLength: 30 }),
});

/** The events as the ref reads them, in a scrambled order, some repeated. */
function stored(
	raw: readonly object[],
	repeats: readonly number[],
	shuffle: readonly number[],
) {
	const list = [...raw];
	for (const r of repeats)
		if (raw.length > 0) list.push(raw[r % raw.length] as object);
	for (let i = 0; i < shuffle.length && list.length > 1; i++) {
		const j = (shuffle[i] as number) % list.length;
		const k = i % list.length;
		[list[j], list[k]] = [list[k] as object, list[j] as object];
	}
	const message = `s\n\n${list.map((e) => JSON.stringify(e)).join("\n")}\n`;
	return parseEventLines(message);
}

describe("chapters invariant (property)", () => {
	it("every changed row is held by one chapter that can hold rows, or is unplaced", () => {
		let splits = 0;
		fc.assert(
			fc.property(
				scenarioArb,
				({ diff, patchsets, events, repeats, shuffle }) => {
					const ps = REVISIONS.slice(0, patchsets).map((revision, i) => ({
						number: i + 1,
						revision,
					}));
					const folded = foldChapters(stored(events, repeats, shuffle), ps);
					for (const { revision } of ps) {
						const raw = folded.get(revision)?.split;
						if (!raw) continue;
						splits++;
						// The fold's own promise: no row in two chapters.
						const rawSeen = new Map<string, LineRanges>();
						for (const h of raw.holds) {
							for (const f of h.files) {
								for (const side of ["old", "new"] as const) {
									const key = `${f.path}\0${side}`;
									const had = rawSeen.get(key) ?? [];
									expect(meet(had, normalize(f[side] ?? []))).toEqual([]);
									rawSeen.set(key, union(had, f[side] ?? []));
								}
							}
						}
						const read = readSplit(raw, diff);
						const parents = new Set(
							read.chapters.flatMap((c) => (c.parent ? [c.parent] : [])),
						);
						const ids = new Set(read.chapters.map((c) => c.id));
						const held = new Map<string, LineRanges>();
						let placed = 0;
						for (const [chapter, files] of read.holds) {
							expect(ids.has(chapter)).toBe(true);
							expect(parents.has(chapter)).toBe(false);
							for (const f of files) {
								const rows = diff.get(f.path);
								expect(rows).toBeDefined();
								placed += lineCount(f);
								for (const side of ["old", "new"] as const) {
									const r = f[side] ?? [];
									expect(minus(r, rows?.[side] ?? [])).toEqual([]);
									const key = `${f.path}\0${side}`;
									const had = held.get(key) ?? [];
									expect(meet(had, r)).toEqual([]);
									held.set(key, union(had, r));
								}
							}
						}
						expect(read.placed).toBe(placed);
						const unplaced = new Map(read.unplaced.map((f) => [f.path, f]));
						let total = 0;
						for (const [path, rows] of diff) {
							total += lineCount(rows);
							for (const side of ["old", "new"] as const) {
								const h = held.get(`${path}\0${side}`) ?? [];
								const u = unplaced.get(path)?.[side] ?? [];
								expect(meet(h, u)).toEqual([]);
								expect(union(h, u)).toEqual(rows[side]);
							}
						}
						for (const path of unplaced.keys())
							expect(diff.has(path)).toBe(true);
						expect(read.total).toBe(total);
						expect(
							read.placed + read.unplaced.reduce((n, f) => n + lineCount(f), 0),
						).toBe(total);
					}
				},
			),
			{ numRuns: 400, seed: 536 },
		);
		// The generator reaches splits often enough to mean something.
		expect(splits).toBeGreaterThan(100);
	});

	it("foldChapters and readSplit never throw on what the parser returns", () => {
		fc.assert(
			fc.property(
				scenarioArb,
				fc.array(fc.anything(), { maxLength: 5 }),
				({ diff, events }, junk) => {
					const message = `s\n\n${[...events, ...junk]
						.map((e) => {
							try {
								return JSON.stringify(e);
							} catch {
								return "";
							}
						})
						.join("\n")}\n`;
					const ps = REVISIONS.map((revision, i) => ({
						number: i + 1,
						revision,
					}));
					for (const { split } of foldChapters(
						parseEventLines(message),
						ps,
					).values()) {
						if (split) readSplit(split, diff);
					}
				},
			),
			{ numRuns: 200, seed: 537 },
		);
	});
});
