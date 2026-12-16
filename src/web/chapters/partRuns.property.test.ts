/**
 * The safety rule of a card that shows a part (CAR-537, principle 2): for
 * any hunks, clusters, part and chapterOf (a faulty split included: a part
 * that names lines past its cluster or clusters the file doesn't have, one
 * that owns nothing, chapterOf answering undefined), every changed line of
 * the file is either in a "here" run or counted in exactly one elsewhere
 * run or stretch: the lines drawn and counted add up to the file's, hunk by
 * hunk, and none is in two.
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
import { lineIndex } from "../../shared/pieces";
import type { ClusterView, DiffLine } from "../../shared/types";
import { type FilePart, UNPLACED } from "./model";
import { lines as clusterOf } from "./modelFixture";
import { type PartRun, partBody, partRuns } from "./partRuns";

/** Fixed: the same cases every run (FC_SEED=<n> to try others). */
const RUNS = { numRuns: 400, seed: Number(process.env.FC_SEED ?? 5379) };

type Label = "here" | "B" | "C" | "U" | "none";
const labelArb = fc.constantFrom<Label>("here", "here", "B", "C", "U", "none");

/** A hunk's recipe: blocks of context, or a cluster of removed and added lines. */
const blockArb = fc.oneof(
	fc.record({ context: fc.integer({ min: 1, max: 3 }) }),
	fc.record({
		removed: fc.integer({ min: 0, max: 4 }),
		added: fc.integer({ min: 0, max: 4 }),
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
	/** Forged pieces: past a cluster's lines, or of a cluster the file doesn't have. */
	forged: fc.array(
		fc.record({
			key: fc.constantFrom("k0", "k1", "k2", "ghost"),
			start: fc.integer({ min: 0, max: 12 }),
			length: fc.integer({ min: 1, max: 4 }),
		}),
		{ maxLength: 3 },
	),
});

interface Built {
	hunks: { lines: DiffLine[] }[];
	clusters: ClusterView[];
	part: FilePart;
	chapterOf: (side: "old" | "new", line: number) => string | undefined;
}

type FileCase = typeof fileArb extends fc.Arbitrary<infer T> ? T : never;

function build(f: FileCase): Built {
	let oldNo = 1;
	let newNo = 1;
	let k = 0;
	let changed = 0;
	const clusters: ClusterView[] = [];
	const owns = new Map<string, LineRanges>();
	const chapters = new Map<string, string | undefined>();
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
			clusters.push(c);
			const place: [string, number][] = [];
			for (let i = 0; i < b.removed; i++) {
				out.push({ kind: "del", oldNo, text: "d", clusterKey: key });
				place.push([`old:${oldNo}`, i]);
				oldNo++;
			}
			for (let i = 0; i < b.added; i++) {
				out.push({ kind: "add", newNo, text: "a", clusterKey: key });
				place.push([`new:${newNo}`, b.removed + i]);
				newNo++;
			}
			for (const [at, index] of place) {
				const label = f.labels[changed++ % f.labels.length] as Label;
				if (label === "here" && !f.empty) {
					owns.set(key, union(owns.get(key) ?? [], [[index, index + 1]]));
				}
				chapters.set(
					at,
					label === "here"
						? "A"
						: label === "U"
							? UNPLACED
							: label === "none"
								? undefined
								: label,
				);
			}
		}
		return { lines: out };
	});
	for (const g of f.forged) {
		owns.set(
			g.key,
			union(owns.get(g.key) ?? [], [[g.start, g.start + g.length]]),
		);
	}
	const part = {
		chapter: "A",
		index: 0,
		pieces: [...owns].map(([key, o]) => ({ key, owns: normalize(o) })),
		whole: [],
		entire: false,
		others: [],
	} as unknown as FilePart;
	return {
		hunks,
		clusters,
		part,
		chapterOf: (side, line) => chapters.get(`${side}:${line}`),
	};
}

describe("partRuns and partBody: no changed line goes missing", () => {
	it("drawn plus counted is the file's changed lines, each once", () => {
		fc.assert(
			fc.property(fileArb, (f) => {
				const { hunks, clusters, part, chapterOf } = build(f);
				const byKey = new Map(clusters.map((c) => [c.key, c]));
				const ownsOf = new Map(part.pieces.map((p) => [p.key, p.owns]));
				const runs = hunks.map((h) => partRuns(h, clusters, part, chapterOf));
				const body = partBody(hunks, (i) => runs[i] as Map<DiffLine, PartRun>);

				// Every hunk is in exactly one item, in order.
				const covered = body.flatMap((b) =>
					b.kind === "hunk"
						? [b.index]
						: Array.from({ length: b.to - b.from + 1 }, (_, i) => b.from + i),
				);
				expect(covered).toEqual(hunks.map((_, i) => i));

				// What each changed line should be, worked out on its own.
				const expectHere = new Map<string, number>();
				const expectAway = new Map<string, number>();
				const changedOf = (i: number) =>
					(hunks[i]?.lines ?? []).filter((l) => l.kind !== "context");
				for (const h of hunks) {
					for (const l of h.lines) {
						if (l.kind === "context") continue;
						const c = l.clusterKey ? byKey.get(l.clusterKey) : undefined;
						const o = l.clusterKey ? ownsOf.get(l.clusterKey) : undefined;
						const idx = c ? lineIndex(c, l) : undefined;
						if (o && idx !== undefined && has(o, idx)) {
							const key = l.clusterKey as string;
							expectHere.set(key, (expectHere.get(key) ?? 0) + 1);
						} else {
							const ch =
								(l.kind === "del"
									? chapterOf("old", l.oldNo as number)
									: chapterOf("new", l.newNo as number)) ?? UNPLACED;
							expectAway.set(ch, (expectAway.get(ch) ?? 0) + 1);
						}
					}
				}

				const here = new Map<string, LineRanges[]>();
				const away = new Map<string, number>();
				let total = 0;
				for (const item of body) {
					if (item.kind === "stretch") {
						let n = 0;
						for (let i = item.from; i <= item.to; i++) n += changedOf(i).length;
						const counted = item.where.reduce((s, w) => s + w.lines, 0);
						// A stretch counts every changed line of its hunks.
						expect(counted).toBe(n);
						expect(new Set(item.where.map((w) => w.chapter)).size).toBe(
							item.where.length,
						);
						for (const w of item.where) {
							away.set(w.chapter, (away.get(w.chapter) ?? 0) + w.lines);
						}
						total += counted;
						continue;
					}
					let n = 0;
					for (const r of (
						runs[item.index] as Map<DiffLine, PartRun>
					).values()) {
						if (r.kind === "here") {
							here.set(r.key, [...(here.get(r.key) ?? []), r.owns]);
							n += size(r.owns);
						} else {
							away.set(r.chapter, (away.get(r.chapter) ?? 0) + r.lines);
							n += r.lines;
						}
					}
					// A drawn hunk draws or counts each of its changed lines.
					expect(n).toBe(changedOf(item.index).length);
					total += n;
				}
				expect(total).toBe(
					hunks.reduce((s, _, i) => s + changedOf(i).length, 0),
				);

				// No line in two here runs; each here run within its cluster's owned lines.
				for (const [key, list] of here) {
					const sum = list.reduce((s, o) => s + size(o), 0);
					const joined = list.reduce<LineRanges>((u, o) => union(u, o), []);
					expect(size(joined)).toBe(sum);
					expect(sum).toBe(expectHere.get(key));
				}
				expect(new Set(here.keys())).toEqual(new Set(expectHere.keys()));
				expect(away).toEqual(expectAway);
			}),
			RUNS,
		);
	});
});
