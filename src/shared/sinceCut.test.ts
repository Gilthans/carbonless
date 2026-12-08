import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { hunkView } from "../web/files/whitespace";
import { contains, fromIndexes, type LineRanges, size } from "./lineRanges";
import {
	cutSinceAtLayout,
	cutSinceHunks,
	lineRuns,
	restLeft,
	type SincePiece,
	type SinceWhitespace,
	settleSinceMark,
	sinceFileChange,
	sinceMarkRest,
	sinceMarkSides,
	sincePieceChanges,
	sincePieceState,
	sincePieces,
	sinceUnits,
	viewOfLines,
} from "./pieces";
import type {
	Cluster,
	ClusterView,
	DiffLine,
	SinceMark,
	StateChange,
} from "./types";
import { matchDisplayHunk, whitespaceLines } from "./whitespace";

/*
 * The since view's cut (cutSinceHunks, CAR-429, CAR-442): each region of
 * a since hunk (its removed lines, then its added ones) is cut as the full
 * diff cuts a git hunk, so a removed line and the added line it pairs with
 * stay in one piece; principle 2 throughout: every changed line in exactly
 * one piece and one row, nothing flagged whitespace-only that isn't, and
 * nothing marked.
 */

/**
 * A cluster of the viewed snapshot whose added lines are new lines 1–100
 * (every added line the tests build is one of its lines, by number), and
 * no removed line: a shown removed line is never its own (no placement),
 * so it is a piece's `rest`.
 */
const LINES = 100;
const cluster = (key: string): Cluster =>
	({
		key,
		kind: "lines",
		oldStart: 1,
		oldCount: 0,
		newStart: 1,
		newCount: LINES,
		removed: [],
		added: Array.from({ length: LINES }, (_, i) => `line ${i + 1}`),
		lines: LINES,
	}) as unknown as Cluster;

/** Owning keys `a` and `b` (clusters of the viewed snapshot); `g`, a gone cluster's. */
const CLUSTERS = [cluster("a"), cluster("b")];

interface Built {
	lines: DiffLine[];
	/** Each region's changed lines (removed then added). */
	regions: DiffLine[][];
}

/** A hunk from regions of [removed texts, added texts, keys], context lines between. */
function build(
	regions: { dels: string[]; adds: string[]; keys: (string | undefined)[] }[],
): Built {
	const lines: DiffLine[] = [];
	const out: DiffLine[][] = [];
	let oldNo = 1;
	let newNo = 1;
	const ctx = () =>
		lines.push({
			kind: "context",
			text: "ctx",
			oldNo: oldNo++,
			newNo: newNo++,
		});
	ctx();
	for (const r of regions) {
		const region: DiffLine[] = [];
		let k = 0;
		const key = () => r.keys[k++ % Math.max(1, r.keys.length)];
		for (const text of r.dels) {
			const c = key();
			region.push({
				kind: "del",
				text,
				oldNo: oldNo++,
				...(c === undefined ? {} : { clusterKey: c }),
			});
		}
		for (const text of r.adds) {
			const c = key();
			region.push({
				kind: "add",
				text,
				newNo: newNo++,
				...(c === undefined ? {} : { clusterKey: c }),
			});
		}
		lines.push(...region);
		out.push(region);
		ctx();
	}
	return { lines, regions: out };
}

const textArb = fc.constantFrom(
	"a();",
	"  a();",
	"\ta();",
	"b();",
	"  b();",
	"",
	"\t",
	"}",
	"  }",
	"x = 1;",
	"x = 2;",
);
const regionArb = fc.record({
	dels: fc.array(textArb, { maxLength: 6 }),
	adds: fc.array(textArb, { maxLength: 6 }),
	keys: fc.array(fc.constantFrom("a", "b", "g", undefined), {
		minLength: 1,
		maxLength: 3,
	}),
});

const OWNING = new Set(["a", "b"]);
/**
 * Whether cutSinceHunks keeps a region's lines in pieces of one key: its
 * added lines all one viewed cluster's, its removed lines that cluster's
 * or none's; or no added line and one key.
 */
const fits = (lines: readonly DiffLine[]) => {
	const adds = lines.filter((l) => l.kind === "add");
	if (adds.length === 0)
		return new Set(lines.map((l) => l.clusterKey)).size <= 1;
	const key = adds[0]?.clusterKey;
	if (key === undefined || !OWNING.has(key)) return false;
	return lines.every(
		(l) =>
			l.clusterKey === key ||
			(l.kind === "del" &&
				(l.clusterKey === undefined || !OWNING.has(l.clusterKey))),
	);
};

const id = (l: DiffLine) => `${l.kind}:${l.oldNo ?? ""}:${l.newNo ?? ""}`;

describe("the since view's cut (cutSinceHunks)", () => {
	it("principle 2: every changed line in exactly one piece and one row, each side in order, a twin pair in one piece, nothing flagged that isn't whitespace-only and marked", () => {
		fc.assert(
			fc.property(
				fc.array(regionArb, { minLength: 1, maxLength: 4 }),
				fc.boolean(),
				fc.integer({ min: 0, max: 0xffff }),
				(regions, withWs, seed) => {
					const { lines, regions: input } = build(regions);
					let s = seed;
					const rand = (k: number) => {
						s = (s * 1103515245 + 12345) & 0x7fffffff;
						return (s >>> 16) % k;
					};
					const all = whitespaceLines(lines);
					const wsLines = new Set([...all].filter(() => rand(5) > 0));
					const marked = new Set([...wsLines].filter(() => rand(3) > 0));
					const ws: SinceWhitespace | undefined = withWs
						? { lines: wsLines, marked: (l) => marked.has(l) }
						: undefined;
					const cut = cutSinceHunks([{ newStart: 1, lines }], CLUSTERS, ws);
					const [hunk] = cut.hunks;
					if (!hunk) throw new Error("no hunk");
					const out = hunk.lines;
					// The same lines, each side in its order, context in place.
					expect(out.map(id).sort()).toEqual(lines.map(id).sort());
					expect(out.filter((l) => l.kind !== "add").map(id)).toEqual(
						lines.filter((l) => l.kind !== "add").map(id),
					);
					expect(out.filter((l) => l.kind !== "del").map(id)).toEqual(
						lines.filter((l) => l.kind !== "del").map(id),
					);
					out.forEach((l, i) => {
						if (l.kind === "context") expect(lines[i]).toBe(l);
					});
					const byId = new Map(out.map((l) => [id(l), l]));
					const pieces = sincePieces(cut.hunks, CLUSTERS, () => ({}), cut.ws);
					// Each piece is one run of lineRuns, and every changed line is in one.
					const runs = lineRuns(out).filter((r) => r.change);
					expect(pieces.length).toBe(runs.length);
					const pieceOf = new Map<DiffLine, number>();
					pieces.forEach((p, k) => {
						const n = size(p.old) + size(p.new);
						const run = out.slice(p.line, p.line + n);
						expect(run).toEqual(runs[k]?.lines);
						for (const l of run) {
							expect(pieceOf.has(l)).toBe(false);
							pieceOf.set(l, k);
						}
						// Flagged only when every line is whitespace-only and marked
						// (by the original line: the cut's copies map back).
						if (p.whitespaceOnly) {
							expect(ws).toBeDefined();
							for (const l of run) {
								expect(cut.ws?.lines.has(l)).toBe(true);
								expect(cut.ws?.marked(l)).toBe(true);
							}
						}
						// No piece mixes `~` lines with real changes.
						if (cut.ws) {
							const kinds = new Set(run.map((l) => cut.ws?.lines.has(l)));
							expect(kinds.size).toBe(1);
						}
					});
					for (const l of out) {
						if (l.kind !== "context") expect(pieceOf.has(l)).toBe(true);
					}
					// Nothing marked: every unit to read, every changed line counted.
					const units = sinceUnits(
						[
							{
								index: 0,
								path: "a.ts",
								clusters: CLUSTERS.map((c) => ({
									key: c.key,
									kind: "reworked",
								})),
								pieces,
							},
						],
						1,
						() => CLUSTERS.map((c) => ({ ...c, state: "unreviewed" as const })),
						[],
					);
					for (const u of units) {
						expect(u.state).toBe("unreviewed");
						expect(u.open).toBe(u.lines);
					}
					expect(units.reduce((n, u) => n + u.lines, 0)).toBe(
						out.filter((l) => l.kind !== "context").length,
					);
					// Random marks (the clusters' lines, the since mark's): a
					// piece reads reviewed only when a mark holds every line it
					// shows (principle 2, CAR-429 B1); ticking one marks them all,
					// unticking unmarks them all.
					const pick = (n: number) =>
						fromIndexes(
							Array.from({ length: n }, (_, i) => i).filter(() => rand(3) > 0),
						);
					const views = new Map<string, ClusterView>(
						CLUSTERS.map((c) => [
							c.key,
							rand(4) === 0
								? { ...c, state: "reviewed" }
								: (viewOfLines(c, pick(LINES), []) as ClusterView),
						]),
					);
					const newNos = out.flatMap((l) => (l.newNo ? [l.newNo] : []));
					const oldNos = out.flatMap((l) => (l.oldNo ? [l.oldNo] : []));
					let mark: SinceMark = {
						since: 1,
						path: "a.ts",
						reviewed: {
							old: fromIndexes(oldNos.filter(() => rand(2) === 0)),
							new: fromIndexes(newNos.filter(() => rand(2) === 0)),
						},
						crossed: { old: [], new: [] },
					};
					const linesOf = (p: SincePiece) =>
						out.slice(p.line, p.line + size(p.old) + size(p.new));
					const has = (r: LineRanges, n: number) => contains(r, [[n, n + 1]]);
					/** Whether a mark the reviewer made holds the line, as part of piece `p`. */
					const held = (p: SincePiece, l: DiffLine) => {
						const c = p.key === undefined ? undefined : views.get(p.key);
						if (l.kind === "add" && p.owns && c) {
							const i = (l.newNo as number) - 1;
							const r =
								c.state === "reviewed" ? [[0, LINES]] : (c.reviewedLines ?? []);
							if (has(p.owns, i) && has(r as LineRanges, i)) return true;
						}
						return l.kind === "del"
							? has(mark.reviewed.old, l.oldNo as number)
							: has(mark.reviewed.new, l.newNo as number);
					};
					const stateOf = (p: SincePiece) =>
						sincePieceState(
							p.key === undefined ? undefined : views.get(p.key),
							p,
							[mark],
							1,
							"a.ts",
						);
					for (const p of pieces) {
						if (stateOf(p) !== "reviewed") continue;
						for (const l of linesOf(p)) expect(held(p, l)).toBe(true);
					}
					const apply = (changes: StateChange[]) => {
						for (const c of changes) {
							if (c.sinceMark) {
								mark = c.sinceMark;
								continue;
							}
							const v = views.get(c.key) as ClusterView;
							views.set(
								c.key,
								c.reviewedLines === undefined && c.crossedLines === undefined
									? {
											...v,
											state: c.state,
											reviewedLines: undefined,
											crossedLines: undefined,
										}
									: (viewOfLines(
											v,
											c.reviewedLines ?? [],
											c.crossedLines ?? [],
										) as ClusterView),
							);
						}
					};
					const owned = pieces.filter(
						(p) => p.owns && p.key !== undefined && views.has(p.key),
					);
					const p = owned[rand(Math.max(1, owned.length))];
					if (p) {
						const changes = () =>
							sincePieceChanges(
								views.get(p.key as string) as ClusterView,
								p,
								[mark],
								1,
								"a.ts",
							);
						if (stateOf(p) !== "unreviewed") apply(changes());
						expect(stateOf(p)).toBe("unreviewed");
						apply(changes());
						expect(stateOf(p)).toBe("reviewed");
						for (const l of linesOf(p)) expect(held(p, l)).toBe(true);
						apply(changes());
						expect(stateOf(p)).toBe("unreviewed");
						for (const l of linesOf(p)) {
							if (!p.rest) continue;
							// Neither side of the rest stays held (CAR-429 fix round 2).
							if (l.kind === "del" && has(p.rest.old, l.oldNo as number)) {
								expect(has(mark.reviewed.old, l.oldNo as number)).toBe(false);
							}
							if (l.kind === "add" && has(p.rest.new, l.newNo as number)) {
								expect(has(mark.reviewed.new, l.newNo as number)).toBe(false);
							}
						}
					}
					// A twin pair inside a region whose keys fit: one piece.
					const twins = matchDisplayHunk(lines);
					for (const region of input) {
						if (!fits(region)) continue;
						for (const d of region) {
							const t = twins.get(d);
							if (d.kind !== "del" || !t || !region.includes(t)) continue;
							const [cd, ct] = [byId.get(id(d)), byId.get(id(t))];
							expect(pieceOf.get(cd as DiffLine)).toBe(
								pieceOf.get(ct as DiffLine),
							);
						}
					}
					// The view: every line in exactly one row; with the switch on,
					// every pair and two-sided `~` row of a fitting region inside
					// one piece.
					const starts = new Set(pieces.map((p) => out[p.line] as DiffLine));
					const fitting = new Set(
						input
							.filter(fits)
							.flat()
							.map((l) => byId.get(id(l))),
					);
					for (const on of [false, true]) {
						const view = hunkView(out, on, starts);
						const rows = view.runs.flatMap((r) =>
							r.rows.flatMap((row) =>
								row.kind === "line"
									? [row.line]
									: [row.del, row.add].filter((l) => l !== undefined),
							),
						);
						expect(rows.length).toBe(out.length);
						expect(new Set(rows).size).toBe(out.length);
						if (!on) continue;
						for (const [d, a] of view.pairs) {
							if (!fitting.has(d) || !fitting.has(a)) continue;
							// An unkeyed piece's lines are plain rows (no `~`), as before.
							if (d.clusterKey === undefined) continue;
							expect(pieceOf.get(d)).toBe(pieceOf.get(a));
						}
						for (const r of view.runs) {
							for (const row of r.rows) {
								if (row.kind !== "ws" || !row.del || !row.add) continue;
								expect(pieceOf.get(row.del)).toBe(pieceOf.get(row.add));
							}
						}
					}
				},
			),
			{ numRuns: 400 },
		);
	});

	it("a pair split by its keys before (a gone cluster's removal, the viewed cluster's addition) is one piece, keyed to the viewed cluster", () => {
		const { lines } = build([
			{ dels: ["x = 1;"], adds: ["x = 2;"], keys: ["g", "a"] },
		]);
		const cut = cutSinceHunks([{ newStart: 1, lines }], CLUSTERS, {
			lines: new Set(),
			marked: () => false,
		});
		const out = cut.hunks[0]?.lines ?? [];
		const pieces = sincePieces(cut.hunks, CLUSTERS, () => ({}), cut.ws);
		expect(pieces.map((p) => [p.key, p.old, p.new])).toEqual([
			["a", [[2, 3]], [[2, 3]]],
		]);
		expect(
			out.filter((l) => l.kind !== "context").map((l) => l.clusterKey),
		).toEqual(["a", "a"]);
	});

	it("a removed line keyed only by where it sits (placed) reads with the cluster that replaced it; one of another cluster's own lines doesn't", () => {
		const { lines } = build([
			{ dels: ["x = 1;"], adds: ["x = 2;"], keys: ["a", "b"] },
		]);
		const del = lines.find((l) => l.kind === "del") as DiffLine;
		const placed = cutSinceHunks(
			[{ newStart: 1, lines }],
			CLUSTERS,
			undefined,
			(l) => l === del,
		);
		expect(sincePieces(placed.hunks, CLUSTERS).map((p) => p.key)).toEqual([
			"b",
		]);
		const own = cutSinceHunks([{ newStart: 1, lines }], CLUSTERS);
		expect(sincePieces(own.hunks, CLUSTERS).map((p) => p.key)).toEqual([
			"a",
			"b",
		]);
	});

	it("two viewed clusters' lines stay apart, cut where the key changes, as before", () => {
		const { lines } = build([
			{ dels: ["x = 1;"], adds: ["x = 2;"], keys: ["a", "b"] },
		]);
		const cut = cutSinceHunks([{ newStart: 1, lines }], CLUSTERS);
		const pieces = sincePieces(cut.hunks, CLUSTERS);
		expect(pieces.map((p) => p.key)).toEqual(["a", "b"]);
	});

	it("a re-indent between two edits (CAR-442's shape): the edit before it, its twin pair, the edits after, each one piece of both sides", () => {
		const { lines } = build([
			{
				dels: ["x = 1;", "", "a();", "b();"],
				adds: ["x = 2;", "\t", "  a(1);", "b(1);"],
				keys: ["a"],
			},
		]);
		const ws = whitespaceLines(lines);
		const cut = cutSinceHunks([{ newStart: 1, lines }], CLUSTERS, {
			lines: ws,
			marked: () => true,
		});
		const out = cut.hunks[0]?.lines ?? [];
		const pieces = sincePieces(cut.hunks, CLUSTERS, () => ({}), cut.ws);
		expect(
			pieces.map((p) =>
				out
					.slice(p.line, p.line + size(p.old) + size(p.new))
					.map((l) => `${l.kind === "del" ? "-" : "+"}${l.text}`),
			),
		).toEqual([
			["-x = 1;", "+x = 2;"],
			["-", "+\t"],
			["-a();", "-b();", "+  a(1);", "+b(1);"],
		]);
		expect(pieces.map((p) => p.whitespaceOnly === true)).toEqual([
			false,
			true,
			false,
		]);
	});
});

describe("a piece with a rest under the header's whole-file marks (CAR-429 fix round 2)", () => {
	// Cluster k's lines 0-1 are new lines 3-4; the piece also shows old
	// line 3 (a line PS1 added) and new line 9 (none of k's): its rest.
	const k: ClusterView = {
		key: "k",
		kind: "lines",
		oldStart: 1,
		oldCount: 0,
		newStart: 3,
		newCount: 2,
		removed: [],
		added: ["a", "b"],
		lines: 2,
		state: "unreviewed",
	} as ClusterView;
	const piece: SincePiece = {
		hunk: 0,
		line: 0,
		key: "k",
		owns: [[0, 2]],
		old: [[3, 4]],
		new: [
			[3, 5],
			[9, 10],
		],
		rest: { old: [[3, 4]], new: [[9, 10]] },
	};
	const keys = new Set(["k"]);
	const apply = (
		view: ClusterView,
		marks: SinceMark[],
		changes: readonly StateChange[],
	) => {
		let v = view;
		let m = marks;
		for (const c of changes) {
			if (c.sinceMark) m = [c.sinceMark];
			else if (c.key === v.key) {
				v =
					c.reviewedLines === undefined && c.crossedLines === undefined
						? {
								...v,
								state: c.state,
								reviewedLines: undefined,
								crossedLines: undefined,
							}
						: (viewOfLines(
								v,
								c.reviewedLines ?? [],
								c.crossedLines ?? [],
							) as ClusterView);
			}
		}
		return { v, m };
	};
	const header = (
		view: ClusterView,
		marks: SinceMark[],
		state: "reviewed" | "crossed-off",
	) =>
		settleSinceMark(
			[view],
			[piece],
			[
				...sinceMarkRest(
					view.state === "unreviewed" ? [view] : [],
					[piece],
					state,
				),
				...[
					sinceFileChange(
						marks,
						1,
						"a.ts",
						sinceMarkSides([piece], keys),
						state,
					),
				].filter((c) => c !== null),
			],
			marks,
			1,
			"a.ts",
			state,
		);

	it("the cluster crossed off in the full diff: the piece is left, and the header's Mark reviewed leaves it one state, never mixed", () => {
		const crossed = { ...k, state: "crossed-off" as const };
		expect(restLeft([crossed], [piece], [], 1, "a.ts")).toBe(true);
		const { v, m } = apply(crossed, [], header(crossed, [], "reviewed"));
		const now = sincePieceState(v, piece, m, 1, "a.ts");
		expect(now).not.toBe("unreviewed");
		// What's marked stays as marked (R21): crossed off, rest with it.
		expect(now).toBe("crossed-off");
		expect(restLeft([v], [piece], m, 1, "a.ts")).toBe(false);
	});

	it("the reverse: reviewed in the full diff, then the header's cross-off: one state", () => {
		const reviewed = { ...k, state: "reviewed" as const };
		const { v, m } = apply(reviewed, [], header(reviewed, [], "crossed-off"));
		expect(sincePieceState(v, piece, m, 1, "a.ts")).toBe("reviewed");
	});

	it("nothing marked: the header marks both, as its state", () => {
		const { v, m } = apply(k, [], header(k, [], "reviewed"));
		expect(sincePieceState(v, piece, m, 1, "a.ts")).toBe("reviewed");
	});

	it("the next-file fallback and the header wait for the rests too (sinceMarkSides)", () => {
		expect(sinceMarkSides([piece], keys)).toEqual([piece.rest]);
	});

	it("unticking clears the rest's new side as well as its old", () => {
		let state = { v: k, m: [] as SinceMark[] };
		state = apply(
			state.v,
			state.m,
			sincePieceChanges(state.v, piece, state.m, 1, "a.ts"),
		);
		expect(state.m[0]?.reviewed).toEqual({ old: [[3, 4]], new: [[9, 10]] });
		state = apply(
			state.v,
			state.m,
			sincePieceChanges(state.v, piece, state.m, 1, "a.ts"),
		);
		expect(state.m[0]?.reviewed).toEqual({ old: [], new: [] });
		expect(sincePieceState(state.v, piece, state.m, 1, "a.ts")).toBe(
			"unreviewed",
		);
	});
});

/*
 * The since view's cut, then the viewed snapshot's layout cut over its
 * pieces (cutSinceAtLayout, CAR-240 over CAR-429): the engine's order.
 * Principle 2 throughout, and the whitespace lines and marks carried to
 * the layout cut's copies.
 */
describe("the since cut, then the layout cut (cutSinceAtLayout)", () => {
	/** A layout by line: one of three clusters, or none (a line it has no row for). */
	const layoutFor = (seed: number) => (l: DiffLine) => {
		if (l.kind === "context") return undefined;
		let h = seed;
		for (const c of id(l)) h = (h * 31 + c.charCodeAt(0)) & 0xffff;
		return [undefined, "L0", "L1", "L2"][h % 4];
	};

	it("principle 2: every changed line in one piece, each side in order, no piece across a layout cut, ws and marks follow the copies", () => {
		fc.assert(
			fc.property(
				fc.array(regionArb, { minLength: 1, maxLength: 4 }),
				fc.boolean(),
				fc.integer({ min: 0, max: 0xffff }),
				(regions, withWs, seed) => {
					const { lines } = build(regions);
					let s = seed;
					const rand = (k: number) => {
						s = (s * 1103515245 + 12345) & 0x7fffffff;
						return (s >>> 16) % k;
					};
					const all = whitespaceLines(lines);
					const wsLines = new Set([...all].filter(() => rand(5) > 0));
					const marked = new Set([...wsLines].filter(() => rand(3) > 0));
					const ws: SinceWhitespace | undefined = withWs
						? { lines: wsLines, marked: (l) => marked.has(l) }
						: undefined;
					const cut = cutSinceHunks([{ newStart: 1, lines }], CLUSTERS, ws);
					const layoutOf = layoutFor(seed);
					const laid = cutSinceAtLayout(cut.hunks, layoutOf, cut.ws);
					const out = laid.hunks[0]?.lines ?? [];
					// The same lines, each side in its order, context in place.
					expect(out.map(id).sort()).toEqual(lines.map(id).sort());
					expect(out.filter((l) => l.kind !== "add").map(id)).toEqual(
						lines.filter((l) => l.kind !== "add").map(id),
					);
					expect(out.filter((l) => l.kind !== "del").map(id)).toEqual(
						lines.filter((l) => l.kind !== "del").map(id),
					);
					out.forEach((l, i) => {
						if (l.kind === "context") expect(lines[i]).toBe(l);
					});
					// The copies read as the lines they were cut from.
					const before = new Map(
						(cut.hunks[0]?.lines ?? []).map((l) => [id(l), l]),
					);
					expect(Boolean(laid.ws)).toBe(Boolean(cut.ws));
					for (const l of out) {
						const o = before.get(id(l)) as DiffLine;
						expect(laid.ws?.lines.has(l)).toBe(cut.ws?.lines.has(o));
						expect(laid.ws?.marked(l)).toBe(cut.ws?.marked(o));
					}
					const pieces = sincePieces(
						laid.hunks,
						CLUSTERS,
						() => ({}),
						laid.ws,
						layoutOf,
					);
					const seen = new Set<DiffLine>();
					for (const p of pieces) {
						const run = out.slice(p.line, p.line + size(p.old) + size(p.new));
						for (const l of run) {
							expect(seen.has(l)).toBe(false);
							seen.add(l);
						}
						// Never across a layout cut: its named lines, one cluster.
						const ids = new Set(run.map(layoutOf).filter((x) => x));
						expect(ids.size).toBeLessThanOrEqual(1);
						if (p.whitespaceOnly) {
							for (const l of run) {
								expect(laid.ws?.lines.has(l)).toBe(true);
								expect(laid.ws?.marked(l)).toBe(true);
							}
						}
					}
					for (const l of out) {
						if (l.kind !== "context") expect(seen.has(l)).toBe(true);
					}
				},
			),
			{ numRuns: 400 },
		);
	});

	it("a pair CAR-429 keeps together is split where the layout cuts between them", () => {
		const { lines } = build([
			{ dels: ["x = 1;"], adds: ["x = 2;"], keys: ["a"] },
		]);
		const cut = cutSinceHunks([{ newStart: 1, lines }], CLUSTERS);
		expect(sincePieces(cut.hunks, CLUSTERS, () => ({})).length).toBe(1);
		const layoutOf = (l: DiffLine) =>
			l.kind === "del" ? "L0" : l.kind === "add" ? "L1" : undefined;
		const laid = cutSinceAtLayout(cut.hunks, layoutOf);
		const pieces = sincePieces(
			laid.hunks,
			CLUSTERS,
			() => ({}),
			undefined,
			layoutOf,
		);
		expect(pieces.map((p) => [p.layout, size(p.old), size(p.new)])).toEqual([
			["L0", 1, 0],
			["L1", 0, 1],
		]);
	});

	it("a hunk matched per run (over the cap) is left to the layout cut alone, its ws kept", () => {
		const n = 520;
		const { lines } = build([
			{
				dels: Array.from({ length: n }, (_, i) => `old ${i}`),
				adds: Array.from({ length: n }, (_, i) => ` new ${i}`),
				keys: ["a"],
			},
		]);
		const ws: SinceWhitespace = {
			lines: new Set([lines[1] as DiffLine]),
			marked: () => true,
		};
		const cut = cutSinceHunks([{ newStart: 1, lines }], CLUSTERS, ws);
		expect(cut.hunks[0]?.lines).toBe(lines);
		const layoutOf = (l: DiffLine) =>
			l.kind === "context"
				? undefined
				: (l.oldNo ?? l.newNo ?? 0) % 2
					? "L0"
					: "L1";
		const laid = cutSinceAtLayout(cut.hunks, layoutOf, cut.ws);
		const out = laid.hunks[0]?.lines ?? [];
		expect(out.map(id).sort()).toEqual(lines.map(id).sort());
		const copy = out.find(
			(l) => id(l) === id(lines[1] as DiffLine),
		) as DiffLine;
		expect(laid.ws?.lines.has(copy)).toBe(true);
		expect(laid.ws?.marked(copy)).toBe(true);
	});
});
