import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { LayoutView } from "../../shared/layoutMarks";
import type { DiffLine, DisplayHunk } from "../../shared/types";
import {
	gapsInside,
	insideOf,
	isSegment,
	type LayoutOf,
	type LayoutSegment,
	layoutSegments,
} from "./layoutRuns";
import { type DiffRow, hunkView, type ViewRun } from "./whitespace";

const del = (oldNo: number, text: string, clusterKey = "k"): DiffLine => ({
	kind: "del",
	oldNo,
	text,
	clusterKey,
});
const add = (newNo: number, text: string, clusterKey = "k"): DiffLine => ({
	kind: "add",
	newNo,
	text,
	clusterKey,
});
const ctx = (oldNo: number, newNo: number): DiffLine => ({
	kind: "context",
	oldNo,
	newNo,
	text: `ctx ${newNo}`,
});

/** A stand-in layout cluster: only its id and its rank (A, B, … in order) are read here. */
const lv = (id: string) =>
	({ cluster: { id }, rank: id.charCodeAt(0) }) as unknown as LayoutView;

/** Layout clusters by line, as a map the test fills. */
function layoutBy(entries: [DiffLine, string][]): LayoutOf {
	const views = new Map<string, LayoutView>();
	const of = new Map(
		entries.map(([line, id]) => {
			const v = views.get(id) ?? lv(id);
			views.set(id, v);
			return [line, v] as const;
		}),
	);
	return (line) => of.get(line);
}

const linesOf = (r: DiffRow): DiffLine[] =>
	r.kind === "line"
		? [r.line]
		: [r.del, r.add].filter((l): l is DiffLine => l !== undefined);

const runOf = (x: ViewRun | LayoutSegment): ViewRun =>
	isSegment(x) ? x.run : x;

describe("layoutSegments", () => {
	it("a run is cut where its rows change layout cluster", () => {
		const lines = [
			ctx(1, 1),
			add(2, "a"),
			add(3, "b"),
			add(4, "c"),
			add(5, "d"),
			ctx(2, 6),
		];
		const [, a2, a3, a4, a5] = lines as DiffLine[];
		const idOf = layoutBy([
			[a2 as DiffLine, "A"],
			[a3 as DiffLine, "A"],
			[a4 as DiffLine, "B"],
			[a5 as DiffLine, "B"],
		]);
		const seen = new Set<string>();
		const out = layoutSegments(hunkView(lines, false), idOf, seen);
		expect(out.map((x) => (isSegment(x) ? x.layout.cluster.id : "-"))).toEqual([
			"-",
			"A",
			"B",
			"-",
		]);
		expect(
			out.filter(isSegment).map((s) => s.run.rows.flatMap(linesOf)),
		).toEqual([
			[a2, a3],
			[a4, a5],
		]);
		expect(out.filter(isSegment).map((s) => s.first)).toEqual([true, true]);
		expect([...seen]).toEqual(["A", "B"]);
		// A layout cluster shown above: its segment here is a continuation.
		const again = layoutSegments(hunkView(lines, false), idOf, new Set(["A"]));
		expect(again.filter(isSegment).map((s) => s.first)).toEqual([false, true]);
	});

	it("a default-layout run (no line in a layout cluster) stays the run it was", () => {
		const lines = [ctx(1, 1), del(2, "x"), add(2, "y"), ctx(3, 3)];
		const view = hunkView(lines, false);
		const out = layoutSegments(view, () => undefined, new Set());
		expect(out).toEqual(view.runs);
		out.forEach((x, i) => {
			expect(x).toBe(view.runs[i]);
		});
	});

	it("a hunk shows cluster by cluster: a two-sided cluster isn't one stretch of it", () => {
		// o1 o2 n1 n2 (git's order); A holds o1 and n1, B o2 and n2.
		const [o1, o2, n1, n2] = [
			del(1, "p"),
			del(2, "q"),
			add(1, "r"),
			add(2, "s"),
		];
		const lines = [ctx(0, 0), o1, o2, n1, n2, ctx(3, 3)] as DiffLine[];
		const idOf = layoutBy([
			[o1 as DiffLine, "A"],
			[n1 as DiffLine, "A"],
			[o2 as DiffLine, "B"],
			[n2 as DiffLine, "B"],
		]);
		const segs = layoutSegments(hunkView(lines, false), idOf, new Set()).filter(
			isSegment,
		);
		expect(segs.map((s) => s.layout.cluster.id)).toEqual(["A", "B"]);
		expect(segs.map((s) => s.run.rows.flatMap(linesOf))).toEqual([
			[o1, n1],
			[o2, n2],
		]);
		// The walk (bars, the clusters shown above) reads the same order:
		// nothing inside a bar, both seen.
		const hunk: DisplayHunk = {
			oldStart: 0,
			oldCount: 4,
			newStart: 0,
			newCount: 4,
			lines,
		};
		expect(insideOf([hunk], idOf).size).toBe(0);
	});

	it("a two-sided ~ row split by a cut: its lines show apart, each a ~ row", () => {
		// "\tx" and "  x" are whitespace-equal: one `~` row with the setting on.
		const d = del(2, "\tx");
		const a = add(2, "  x");
		const lines = [ctx(1, 1), d, a, ctx(3, 3)];
		const on = hunkView(lines, true);
		expect(on.runs[1]?.rows).toEqual([{ kind: "ws", del: d, add: a }]);
		const idOf = layoutBy([
			[d, "A"],
			[a, "B"],
		]);
		const out = layoutSegments(on, idOf, new Set());
		const segs = out.filter(isSegment);
		expect(segs.map((s) => s.layout.cluster.id)).toEqual(["A", "B"]);
		expect(segs.map((s) => s.run.rows)).toEqual([
			[{ kind: "ws", del: d }],
			[{ kind: "ws", add: a }],
		]);
		// Not cut, the `~` row stays as it is.
		const one = layoutBy([
			[d, "A"],
			[a, "A"],
		]);
		const kept = layoutSegments(on, one, new Set()).filter(isSegment);
		expect(kept.map((s) => s.run.rows)).toEqual([
			[{ kind: "ws", del: d, add: a }],
		]);
	});

	// A random hunk: context and clusters (removed, then added lines, some
	// whitespace twins), each changed line in a random layout cluster or
	// none, in any order (even not consecutive: a layout the page and the
	// server disagree on, or a forged one).
	const textArb = fc.constantFrom("a", "\ta", "  a", "b", " b", "c");
	const blockArb = fc.oneof(
		fc.record({ ctx: fc.integer({ min: 1, max: 3 }) }),
		fc.record({
			dels: fc.array(textArb, { maxLength: 4 }),
			adds: fc.array(textArb, { maxLength: 4 }),
		}),
	);
	const hunkArb = fc
		.tuple(
			fc.array(blockArb, { minLength: 1, maxLength: 6 }),
			fc.array(fc.option(fc.constantFrom("A", "B", "C", "D")), {
				minLength: 40,
				maxLength: 40,
			}),
		)
		.map(([blocks, ids]) => {
			const lines: DiffLine[] = [];
			let o = 1;
			let n = 1;
			blocks.forEach((b, k) => {
				if ("ctx" in b) {
					for (let i = 0; i < b.ctx; i++) lines.push(ctx(o++, n++));
					return;
				}
				// Two clusters never touch without context between (runs).
				if (lines.at(-1)?.kind !== "context" && lines.length > 0) {
					lines.push(ctx(o++, n++));
				}
				for (const t of b.dels) lines.push(del(o++, t, `c${k}`));
				for (const t of b.adds) lines.push(add(n++, t, `c${k}`));
			});
			const changed = lines.filter((l) => l.kind !== "context");
			const idOf = layoutBy(
				changed.flatMap((l, i) => {
					const id = ids[i % ids.length];
					return id ? [[l, id] as [DiffLine, string]] : [];
				}),
			);
			return { lines, idOf };
		});

	it("every changed line in exactly one segment", () => {
		fc.assert(
			fc.property(hunkArb, fc.boolean(), ({ lines, idOf }, ws) => {
				const out = layoutSegments(hunkView(lines, ws), idOf, new Set());
				const shown = out.flatMap((x) => runOf(x).rows.flatMap(linesOf));
				// Each line of the hunk once, none added.
				expect(shown.length).toBe(lines.length);
				expect(new Set(shown)).toEqual(new Set(lines));
				for (const x of out) {
					const run = runOf(x);
					// A run's lines are its rows' lines.
					expect(new Set(run.lines)).toEqual(
						new Set(run.rows.flatMap(linesOf)),
					);
					// A segment holds its layout cluster's lines only.
					for (const l of run.rows.flatMap(linesOf)) {
						expect(idOf(l)?.cluster.id).toBe(
							isSegment(x) ? x.layout.cluster.id : undefined,
						);
					}
				}
				// Each layout cluster has exactly one first segment.
				const firsts = out.filter(isSegment).filter((s) => s.first);
				const ids = new Set(
					out.filter(isSegment).map((s) => s.layout.cluster.id),
				);
				expect(firsts.map((s) => s.layout.cluster.id).sort()).toEqual(
					[...ids].sort(),
				);
			}),
			{ numRuns: 500 },
		);
	});
});

describe("insideOf", () => {
	it("insideOf: context between two segments of one cluster only", () => {
		// A: n2, then (context 3–4) n5, a merged cluster across context;
		// B: n7 after context 6, a cluster of its own; then context 8.
		const h1: DisplayHunk = {
			oldStart: 1,
			oldCount: 5,
			newStart: 1,
			newCount: 8,
			lines: [
				ctx(1, 1),
				add(2, "a", "x"),
				ctx(2, 3),
				ctx(3, 4),
				add(5, "b", "y"),
				ctx(4, 6),
				add(7, "c", "z"),
				ctx(5, 8),
			],
		};
		// The next hunk: B goes on past the gap (n20).
		const h2: DisplayHunk = {
			oldStart: 10,
			oldCount: 2,
			newStart: 19,
			newCount: 3,
			lines: [ctx(10, 19), add(20, "d", "w"), ctx(11, 21)],
		};
		const l = (h: DisplayHunk, i: number) => h.lines[i] as DiffLine;
		const idOf = layoutBy([
			[l(h1, 1), "A"],
			[l(h1, 4), "A"],
			[l(h1, 6), "B"],
			[l(h2, 1), "B"],
		]);
		const inside = insideOf([h1, h2], idOf);
		expect([...inside].map(([line, v]) => [line.newNo, v.cluster.id])).toEqual([
			[3, "A"],
			[4, "A"],
			[8, "B"],
			[19, "B"],
		]);
		// The gap between the hunks is inside B's bar too; nothing above h1.
		expect(
			[...gapsInside([h1, h2], idOf)].map(([g, v]) => [g, v.cluster.id]),
		).toEqual([[1, "B"]]);
	});
});
