/**
 * The safety rule of a card that shows a part (CAR-537, principle 2): for
 * any hunks, clusters, part and chapterOf (a faulty split included: a part
 * that names lines past its cluster or clusters the file doesn't have, one
 * that owns nothing, an empty range, two pieces of one key, a changed line
 * whose cluster the file doesn't list, chapterOf answering undefined),
 * every changed line of the file is either in a "here" run or counted in
 * exactly one elsewhere run or stretch, line for line as the generator
 * placed it; and the hunk as drawn (hunkLayout) puts each away row where
 * its lines were.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	has,
	type LineRanges,
	normalize,
	size,
	union,
} from "../../shared/lineRanges";
import type { ClusterView, DiffLine } from "../../shared/types";
import { hunkLayout } from "../files/hunkLayout";
import { type FilePart, UNPLACED } from "./model";
import { lines as clusterOf } from "./modelFixture";
import { type PartRun, partBody, partRuns } from "./partRuns";

/** Fixed: the same cases every run (FC_SEED=<n> to try others). */
const RUNS = { numRuns: 400, seed: Number(process.env.FC_SEED ?? 5379) };

type Label = "here" | "B" | "C" | "U" | "none";
const labelArb = fc.constantFrom<Label>("here", "here", "B", "C", "U", "none");

/** A hunk's recipe: blocks of context, or a cluster of removed and added lines (`orphan`: the file doesn't list the cluster). */
const blockArb = fc.oneof(
	fc.record({ context: fc.integer({ min: 1, max: 3 }) }),
	fc.record({
		removed: fc.integer({ min: 0, max: 4 }),
		added: fc.integer({ min: 0, max: 4 }),
		orphan: fc.constantFrom(false, false, false, true),
	}),
);
const fileArb = fc.record({
	hunks: fc.array(fc.array(blockArb, { minLength: 1, maxLength: 5 }), {
		minLength: 1,
		maxLength: 6,
	}),
	labels: fc.array(labelArb, { minLength: 80, maxLength: 80 }),
	/** The part owns nothing at all. */
	empty: fc.boolean(),
	/** Forged pieces: past a cluster's lines, of a cluster the file doesn't have, or empty (`length` 0). */
	forged: fc.array(
		fc.record({
			key: fc.constantFrom("k0", "k1", "k2", "ghost"),
			start: fc.integer({ min: 0, max: 12 }),
			length: fc.integer({ min: 0, max: 4 }),
		}),
		{ maxLength: 3 },
	),
	/** Each key's lines as two pieces of that key. */
	twice: fc.boolean(),
});

/** A changed line as the generator placed it. */
interface Truth {
	key: string;
	/** Its index in its cluster. */
	index: number;
	/** Whether the file lists its cluster. */
	listed: boolean;
	/** The chapter chapterOf names for it (undefined: none). */
	chapter: string | undefined;
}

interface Built {
	hunks: { lines: DiffLine[] }[];
	clusters: ClusterView[];
	part: FilePart;
	chapterOf: (side: "old" | "new", line: number) => string | undefined;
	truth: Map<DiffLine, Truth>;
	/** Each key's owned indexes, as the generator gave them. */
	owned: Map<string, Set<number>>;
}

type FileCase = typeof fileArb extends fc.Arbitrary<infer T> ? T : never;

function build(f: FileCase): Built {
	let oldNo = 1;
	let newNo = 1;
	let k = 0;
	let changed = 0;
	const clusters: ClusterView[] = [];
	const owns = new Map<string, [number, number][]>();
	const owned = new Map<string, Set<number>>();
	const own = (key: string, s: number, e: number) => {
		owns.set(key, [...(owns.get(key) ?? []), [s, e]]);
		const set = owned.get(key) ?? new Set<number>();
		for (let i = s; i < e; i++) set.add(i);
		owned.set(key, set);
	};
	const chapters = new Map<string, string | undefined>();
	const truth = new Map<DiffLine, Truth>();
	const hunks = f.hunks.map((blocks) => {
		const out: DiffLine[] = [];
		for (const b of blocks) {
			if ("context" in b) {
				for (let i = 0; i < b.context; i++) {
					out.push({ kind: "context", oldNo, newNo, text: "c" });
					oldNo++;
					newNo++;
				}
				continue;
			}
			if (b.removed + b.added === 0) continue;
			const key = `k${k++}`;
			const c = clusterOf(key, oldNo, b.removed, newNo, b.added);
			if (!b.orphan) clusters.push(c);
			const place: [DiffLine, string, number][] = [];
			for (let i = 0; i < b.removed; i++) {
				const line: DiffLine = {
					kind: "del",
					oldNo,
					text: "d",
					clusterKey: key,
				};
				out.push(line);
				place.push([line, `old:${oldNo}`, i]);
				oldNo++;
			}
			for (let i = 0; i < b.added; i++) {
				const line: DiffLine = {
					kind: "add",
					newNo,
					text: "a",
					clusterKey: key,
				};
				out.push(line);
				place.push([line, `new:${newNo}`, b.removed + i]);
				newNo++;
			}
			for (const [line, at, index] of place) {
				const label = f.labels[changed++ % f.labels.length] as Label;
				if (label === "here" && !f.empty) own(key, index, index + 1);
				const chapter =
					label === "here"
						? "A"
						: label === "U"
							? UNPLACED
							: label === "none"
								? undefined
								: label;
				chapters.set(at, chapter);
				truth.set(line, { key, index, listed: !b.orphan, chapter });
			}
		}
		return { lines: out };
	});
	for (const g of f.forged) own(g.key, g.start, g.start + g.length);
	const pieces: FilePart["pieces"] = [];
	for (const [key, o] of owns) {
		const ranges = normalize(o);
		// An empty range reaches partRuns as it is (normalize drops it).
		const empty = o.filter(([s, e]) => s === e);
		if (f.twice && ranges.length > 0) {
			const half = Math.ceil(ranges.length / 2);
			pieces.push({ key, owns: [...ranges.slice(0, half), ...empty] });
			pieces.push({ key, owns: ranges.slice(half) });
		} else {
			pieces.push({ key, owns: [...ranges, ...empty] });
		}
	}
	const part = {
		chapter: "A",
		index: 0,
		pieces,
		whole: [],
		entire: false,
		others: [],
	} as unknown as FilePart;
	return {
		hunks,
		clusters,
		part,
		chapterOf: (side, line) => chapters.get(`${side}:${line}`),
		truth,
		owned,
	};
}

/** What a changed line should be, from the generator's own record. */
type Want =
	| { kind: "here"; key: string; index: number }
	| { kind: "elsewhere"; chapter: string };

function wantOf(b: Built, line: DiffLine): Want {
	const t = b.truth.get(line) as Truth;
	if (t.listed && b.owned.get(t.key)?.has(t.index)) {
		return { kind: "here", key: t.key, index: t.index };
	}
	return { kind: "elsewhere", chapter: t.chapter ?? UNPLACED };
}

/** A hunk's changed lines as runs, by the generator's record: a context line or a change of key or chapter ends one. */
function wantRuns(b: Built, lines: DiffLine[]) {
	const out: { first: DiffLine; lines: DiffLine[]; want: Want }[] = [];
	let open: (typeof out)[number] | undefined;
	for (const line of lines) {
		if (line.kind === "context") {
			open = undefined;
			continue;
		}
		const w = wantOf(b, line);
		const same =
			open &&
			open.want.kind === w.kind &&
			(w.kind === "here"
				? open.want.kind === "here" && open.want.key === w.key
				: open.want.kind === "elsewhere" && open.want.chapter === w.chapter);
		if (open && same) {
			open.lines.push(line);
			continue;
		}
		open = { first: line, lines: [line], want: w };
		out.push(open);
	}
	return out;
}

const indexesOf = (r: LineRanges) =>
	r.flatMap(([s, e]) => Array.from({ length: e - s }, (_, i) => s + i));

describe("partRuns and partBody: no changed line goes missing", () => {
	it("each run holds the lines the generator placed there, each once", () => {
		fc.assert(
			fc.property(fileArb, (f) => {
				const b = build(f);
				const { hunks, clusters, part, chapterOf } = b;
				const runs = hunks.map((h) => partRuns(h, clusters, part, chapterOf));
				const body = partBody(hunks, (i) => runs[i] as Map<DiffLine, PartRun>);

				// Every hunk is in exactly one item, in order.
				const covered = body.flatMap((x) =>
					x.kind === "hunk"
						? [x.index]
						: Array.from({ length: x.to - x.from + 1 }, (_, i) => x.from + i),
				);
				expect(covered).toEqual(hunks.map((_, i) => i));

				// Each hunk: its runs are the generator's, line for line.
				const wantAway = new Map<string, number>();
				hunks.forEach((h, i) => {
					const want = wantRuns(b, h.lines);
					const got = runs[i] as Map<DiffLine, PartRun>;
					expect([...got.keys()]).toEqual(want.map((w) => w.first));
					for (const w of want) {
						const r = got.get(w.first) as PartRun;
						if (w.want.kind === "here") {
							expect(r.kind).toBe("here");
							if (r.kind !== "here") continue;
							expect(r.key).toBe(w.want.key);
							// Its box marks exactly the lines the generator labelled here in it.
							expect(indexesOf(r.owns)).toEqual(
								w.lines
									.map((l) => (b.truth.get(l) as Truth).index)
									.sort((x, y) => x - y),
							);
						} else {
							expect(r).toMatchObject({
								kind: "elsewhere",
								chapter: w.want.chapter,
								lines: w.lines.length,
							});
							wantAway.set(
								w.want.chapter,
								(wantAway.get(w.want.chapter) ?? 0) + w.lines.length,
							);
						}
					}
				});

				// The rows elsewhere (a drawn hunk's, a stretch's) count, per
				// chapter, the lines the generator put there.
				const away = new Map<string, number>();
				for (const item of body) {
					if (item.kind === "stretch") {
						expect(new Set(item.where.map((w) => w.chapter)).size).toBe(
							item.where.length,
						);
						for (const w of item.where) {
							away.set(w.chapter, (away.get(w.chapter) ?? 0) + w.lines);
						}
						continue;
					}
					for (const r of (
						runs[item.index] as Map<DiffLine, PartRun>
					).values()) {
						if (r.kind === "elsewhere") {
							away.set(r.chapter, (away.get(r.chapter) ?? 0) + r.lines);
						}
					}
				}
				expect(away).toEqual(wantAway);

				// No line in two here runs.
				const here = new Map<string, LineRanges>();
				for (const m of runs) {
					for (const r of m.values()) {
						if (r.kind !== "here") continue;
						const before = here.get(r.key) ?? [];
						for (const i of indexesOf(r.owns))
							expect(has(before, i)).toBe(false);
						here.set(r.key, union(before, r.owns));
					}
				}
				const total = [...here.values()].reduce((s, o) => s + size(o), 0);
				expect(total).toBe(
					[...b.truth.keys()].filter((l) => wantOf(b, l).kind === "here")
						.length,
				);
			}),
			RUNS,
		);
	});

	for (const view of ["unified", "side-by-side"] as const) {
		it(`${view}: each away row is drawn where its lines were`, () => {
			fc.assert(
				fc.property(fileArb, (f) => {
					const b = build(f);
					for (const h of b.hunks) {
						const runs = partRuns(h, b.clusters, b.part, b.chapterOf);
						const laid = hunkLayout(
							h.lines,
							false,
							view,
							null,
							undefined,
							undefined,
							runs,
						);
						// Where each away row should go: before the first kept line
						// (context or here) after its lines, or at the end (null).
						const want: { run: PartRun; before: DiffLine | null }[] = [];
						const kept = (l: DiffLine) =>
							l.kind === "context" || wantOf(b, l).kind === "here";
						for (const w of wantRuns(b, h.lines)) {
							if (w.want.kind !== "elsewhere") continue;
							const from = h.lines.indexOf(w.lines.at(-1) as DiffLine) + 1;
							const before = h.lines.slice(from).find(kept) ?? null;
							want.push({ run: runs.get(w.first) as PartRun, before });
						}
						const got: { run: PartRun; before: DiffLine | null }[] = [];
						laid.runs.forEach((r, i) => {
							if (!r.away) return;
							const next = laid.runs.slice(i + 1).find((x) => !x.away);
							got.push({ run: r.away, before: next?.lines[0] ?? null });
						});
						expect(got).toEqual(want);
						for (const g of got) {
							expect(want.filter((w) => w.run === g.run)).toHaveLength(1);
						}
					}
				}),
				RUNS,
			);
		});
	}
});
