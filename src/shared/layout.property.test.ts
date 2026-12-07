import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../test/git-fixture";
import { buildSnapshot } from "../server/diff/snapshot";
import { gapBefore, type LayoutRow, orderedRows, rowKey } from "./displayOrder";
import type { DiffRow } from "./hunkPairs";
import { applyLayout, editLayout, fileLayout, type LayoutEdit } from "./layout";
import { fromIndexes, size } from "./lineRanges";
import type { orderRun } from "./pairOrder";
import type { Cluster } from "./types";

/**
 * The invariant (spec "The invariant, and how it is enforced"): whatever
 * layout is stored, however hostile, and whatever the pairing does to the
 * display order, every changed line lands in exactly one layout cluster.
 * Real snapshots are built once (a small fixed set, ruling PF13); only the
 * layout and the pairing vary.
 */

type Op = "keep" | "edit" | "indent" | "drop" | "insert";
const opArb = fc.constantFrom<Op>(
	"keep",
	"keep",
	"keep",
	"edit",
	"edit",
	"indent",
	"indent",
	"drop",
	"insert",
);
const BASE = Array.from({ length: 30 }, (_, i) => `line ${i + 1} body`);

function apply(ops: readonly Op[]): string {
	const out: string[] = [];
	BASE.forEach((text, i) => {
		switch (ops[i] ?? "keep") {
			case "keep":
				out.push(text);
				break;
			case "edit":
				out.push(`${text} edited`);
				break;
			case "indent":
				out.push(`\t${text}`);
				break;
			case "drop":
				break;
			case "insert":
				out.push(text, `fresh ${i} a`, `fresh ${i} b`);
				break;
		}
	});
	return out.map((l) => `${l}\n`).join("");
}

let repo: string;
const git = (args: string[], input?: string) =>
	execFileSync("git", args, {
		cwd: repo,
		encoding: "utf8",
		env: testGitEnv({
			GIT_AUTHOR_NAME: "a",
			GIT_AUTHOR_EMAIL: "a@example.com",
			GIT_COMMITTER_NAME: "a",
			GIT_COMMITTER_EMAIL: "a@example.com",
		}),
		input,
	}).trim();

const commit = (f: string, g: string): string => {
	const fb = git(["hash-object", "-w", "--stdin"], f);
	const gb = git(["hash-object", "-w", "--stdin"], g);
	const tree = git(
		["mktree"],
		`100644 blob ${fb}\tf.txt\n100644 blob ${gb}\tg.txt\n`,
	);
	return git(["commit-tree", tree, "-m", "c"], "");
};

/** Each file's line clusters, from a fixed set of real snapshots. */
let files: Cluster[][] = [];

beforeAll(async () => {
	repo = mkdtempSync(join(tmpdir(), "crb-layout-"));
	git(["init", "--quiet", "--initial-branch=main"]);
	const base = commit(apply([]), apply([]));
	const sets = fc.sample(fc.array(opArb, { minLength: 30, maxLength: 30 }), {
		seed: 240,
		numRuns: 5,
	});
	// One with whitespace pieces in every hunk, beside the sampled ones.
	sets.push(
		BASE.map(
			(_, i): Op => (["indent", "edit", "keep"] as const)[i % 3] ?? "keep",
		),
	);
	for (let k = 0; k + 1 < sets.length; k += 2) {
		const head = commit(apply(sets[k] as Op[]), apply(sets[k + 1] as Op[]));
		const snap = await buildSnapshot(repo, base, head);
		for (const file of snap.files) files.push(file.clusters);
	}
	files = files.filter((cs) => cs.some((c) => c.kind === "lines"));
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

vi.setConfig({ ...GIT_TEST_TIMEOUTS, testTimeout: 240_000 });

/** A small seeded PRNG: the same seed gives the same orders. */
function prng(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (s + 0x6d2b79f5) >>> 0;
		let t = s;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/**
 * A stand-in for orderRun: a random re-pairing, an interleave of the run's
 * removed and added rows that keeps each side's order; or, when `hostile`,
 * an order that drops or repeats a row (orderedRows must fall back).
 */
const makeOrder =
	(seed: number, hostile: boolean): typeof orderRun =>
	(rows: readonly DiffRow[]): DiffRow[] => {
		const rand = prng(seed);
		if (hostile) {
			const out = [...rows];
			if (out.length > 0 && rand() < 0.5) out.splice(0, 1);
			else if (out.length > 0) out.push(out[0] as DiffRow);
			return out;
		}
		if (rows.some((r) => r.kind !== "line")) return [...rows];
		const dels = rows.filter((r) => r.kind === "line" && r.line.kind === "del");
		const adds = rows.filter((r) => r.kind === "line" && r.line.kind !== "del");
		const out: DiffRow[] = [];
		let d = 0;
		let a = 0;
		while (d < dels.length || a < adds.length) {
			const takeDel = a >= adds.length || (d < dels.length && rand() < 0.5);
			out.push((takeDel ? dels[d++] : adds[a++]) as DiffRow);
		}
		return out;
	};

const rowsOf = (cs: readonly Cluster[]): LayoutRow[] => orderedRows(cs).rows;

/** Hostile row-like values: out of range, non-integer, unchanged, foreign. */
const rowLike = (foreign: readonly LayoutRow[]) =>
	fc.oneof(
		fc.tuple(fc.constantFrom("o", "n"), fc.integer({ min: -5, max: 120 })),
		fc.tuple(
			fc.constantFrom("o", "n", "x", "", "O"),
			fc.constantFrom(
				Number.NaN,
				Number.POSITIVE_INFINITY,
				Number.NEGATIVE_INFINITY,
				2 ** 53,
				Number.MAX_SAFE_INTEGER,
				1e300,
				1.5,
				-0,
				0,
				"3",
			),
		),
		foreign.length > 0
			? fc.constantFrom(...foreign).map((r) => [...r])
			: fc.constant(["n", 1]),
		fc.array(fc.anything(), { maxLength: 3 }),
		fc.anything(),
	);

const manyOf = <T>(arb: fc.Arbitrary<T>) =>
	fc.oneof(
		fc.array(arb, { maxLength: 3000 }),
		fc.array(arb, { maxLength: 3000, size: "max" }),
	);

/** A hostile stored layout for one file (the brief's shape). */
function storedArb(cs: readonly Cluster[], foreign: readonly LayoutRow[]) {
	const rows = rowsOf(cs);
	const row = fc.constantFrom(...rows).map((r) => [...r] as LayoutRow);
	const o = orderedRows(cs);
	const gaps = rows.flatMap((r, i) =>
		i > 0 && o.run[i] !== o.run[i - 1] ? [[rows[i - 1], r] as const] : [],
	);
	const side = (k: "o" | "n") =>
		fc.oneof(
			fc.constant(null),
			fc.constantFrom(
				...rows.filter((r) => r[0] === k).map((r) => r[1]),
				...(rows.some((r) => r[0] === k) ? [] : [1]),
			),
		);
	const validCutArb = fc.record({
		o: side("o"),
		n: side("n"),
		by: fc.constant("human"),
	});
	const validJoinArb = fc.oneof(
		gaps.length > 0
			? fc
					.constantFrom(...gaps)
					.map(([after, before]) => ({ after, before, by: "ai" }))
			: fc.constant({}),
		fc.record({ after: row, before: row, by: fc.constant("human") }),
	);
	const bad = rowLike(foreign);
	return fc.oneof(
		fc.record({
			cuts: manyOf(
				fc.oneof(
					validCutArb,
					fc.record({
						o: fc.anything(),
						n: fc.anything(),
						by: fc.constant("x"),
					}),
					bad.map((r) => ({ o: r, n: null, by: "x" })),
					fc.anything(),
				),
			),
			joins: manyOf(
				fc.oneof(
					validJoinArb,
					fc.record({ after: bad, before: bad }),
					fc.record({ after: row, before: bad }),
					fc.anything(),
				),
			),
		}),
		fc.anything(),
	);
}

/** The invariant on one file, for one stored layout and one order. */
function check(
	cs: readonly Cluster[],
	stored: unknown,
	order: () => typeof orderRun | undefined,
) {
	const lineClusters = cs.filter((c) => c.kind === "lines");
	const o = orderedRows(cs, order());
	const applied = applyLayout(o, stored);
	const layout = fileLayout(cs, stored, order());

	// Every line of every line cluster in exactly one part.
	const seen = new Map<string, Set<number>>();
	for (const lc of layout.clusters) {
		expect(lc.lines).toBeGreaterThan(0);
		expect(lc.lines).toBe(lc.parts.reduce((n, p) => n + size(p.lines), 0));
		for (const part of lc.parts) {
			const got = seen.get(part.key) ?? new Set<number>();
			for (const [s, e] of part.lines) {
				for (let i = s; i < e; i++) {
					expect(got.has(i)).toBe(false);
					got.add(i);
				}
			}
			seen.set(part.key, got);
		}
	}
	for (const c of lineClusters) {
		expect(fromIndexes(seen.get(c.key) ?? [])).toEqual(
			c.lines > 0 ? [[0, c.lines]] : [],
		);
	}
	expect(
		[...seen.keys()].every((k) => lineClusters.some((c) => c.key === k)),
	).toBe(true);
	// Totals are git's.
	expect(layout.clusters.reduce((n, c) => n + c.lines, 0)).toBe(
		lineClusters.reduce((n, c) => n + c.lines, 0),
	);
	// In each run, each layout cluster is a range of its removed lines and
	// one of its added lines, the clusters in order on both sides; and the
	// layout's order shows them cluster by cluster.
	const clusterOfRow = new Map<string, number>();
	layout.clusters.forEach((lc, k) => {
		for (const p of lc.parts) {
			const c = cs.find((x) => x.key === p.key) as Cluster;
			for (const [s, e] of p.lines) {
				for (let i = s; i < e; i++) {
					clusterOfRow.set(
						rowKey(
							i < c.removed.length
								? ["o", c.oldStart + i]
								: ["n", c.newStart + i - c.removed.length],
						),
						k,
					);
				}
			}
		}
	});
	expect(clusterOfRow.size).toBe(o.rows.length);
	for (const run of new Set(o.run)) {
		for (const side of ["o", "n"] as const) {
			const ks = o.rows
				.filter((r, i) => o.run[i] === run && r[0] === side)
				.sort((x, y) => x[1] - y[1])
				.map((r) => clusterOfRow.get(rowKey(r)) as number);
			ks.forEach((k, i) => {
				if (i > 0) expect(k).toBeGreaterThanOrEqual(ks[i - 1] as number);
			});
		}
	}
	expect(layout.order.map(rowKey).sort()).toEqual(o.rows.map(rowKey).sort());
	layout.order.forEach((r, i) => {
		const k = clusterOfRow.get(rowKey(r)) as number;
		if (i > 0) {
			const prev = clusterOfRow.get(
				rowKey(layout.order[i - 1] as LayoutRow),
			) as number;
			expect(k === prev || k === prev + 1).toBe(true);
		}
	});
	// The layout's starts match its clusters, and its valid entries alone
	// give the same layout.
	if (new Set(lineClusters.map((c) => c.key)).size === lineClusters.length) {
		expect(applied.starts.length).toBe(layout.clusters.length);
		const again = applyLayout(o, applied.valid);
		expect(again.cluster).toEqual(applied.cluster);
		expect(again.custom).toBe(applied.custom);
	}
	expect(new Set(applied.valid.cuts.map((c) => `${c.o}:${c.n}`)).size).toBe(
		applied.valid.cuts.length,
	);
	// A valid cut names changed lines of one run.
	const index = new Map(o.rows.map((r, i) => [rowKey(r), i]));
	for (const c of applied.valid.cuts) {
		const runs = new Set(
			[
				c.o === null ? undefined : index.get(`o${c.o}`),
				c.n === null ? undefined : index.get(`n${c.n}`),
			]
				.filter((i) => i !== undefined)
				.map((i) => o.run[i as number]),
		);
		expect(runs.size).toBe(1);
	}
	for (const j of applied.valid.joins) {
		const i = index.get(rowKey(j.before)) as number;
		expect(i).toBeDefined();
		expect(gapBefore(o, i)).toBe(true);
		// The run above's last cluster goes on as this run's first.
		const of = (run: number | undefined) =>
			applied.cluster.filter((_, x) => o.run[x] === run);
		expect(Math.min(...of(o.run[i]))).toBe(Math.max(...of(o.run[i - 1])));
	}
}

describe("layout: every changed line in exactly one cluster", () => {
	it("whatever the stored layout and the pairing", () => {
		expect(files.length).toBeGreaterThan(1);
		const foreign = (k: number) =>
			files.flatMap((cs, j) => (j === k ? [] : rowsOf(cs)));
		fc.assert(
			fc.property(
				fc
					.nat({ max: files.length - 1 })
					.chain((k) =>
						fc.tuple(
							fc.constant(k),
							storedArb(files[k] as Cluster[], foreign(k)),
							fc.integer(),
							fc.constantFrom("real", "repair", "hostile"),
						),
					),
				([k, stored, seed, mode]) => {
					const cs = files[k] as Cluster[];
					// A fresh stand-in per call: the same seed, the same order.
					const order = () =>
						mode === "real" ? undefined : makeOrder(seed, mode === "hostile");
					check(cs, stored, order);
				},
			),
			{ numRuns: 200 },
		);
	});
});

/** Each layout cluster's rows, as sets of row keys. */
const clusterSets = (cs: readonly Cluster[], stored: unknown): Set<string>[] =>
	fileLayout(cs, stored).clusters.map((lc) => {
		const out = new Set<string>();
		for (const p of lc.parts) {
			const c = cs.find((x) => x.key === p.key) as Cluster;
			for (const [s, e] of p.lines) {
				for (let i = s; i < e; i++) {
					out.add(
						rowKey(
							i < c.removed.length
								? ["o", c.oldStart + i]
								: ["n", c.newStart + i - c.removed.length],
						),
					);
				}
			}
		}
		return out;
	});

/**
 * A layout's side-by-side table, as the page draws it with no pairs:
 * each git hunk cluster by cluster, each cluster's piece's lines a row per
 * place (its i-th removed line beside its i-th added one).
 */
function table(cs: readonly Cluster[], stored: unknown): LayoutRow[][][] {
	const o = orderedRows(cs);
	const layout = fileLayout(cs, stored);
	const at = new Map(o.rows.map((r, i) => [rowKey(r), i]));
	const runs: LayoutRow[][][] = [];
	let segment: LayoutRow[] = [];
	let key = "";
	const flush = () => {
		if (segment.length === 0) return;
		const olds = segment.filter((r) => r[0] === "o");
		const news = segment.filter((r) => r[0] === "n");
		const rows: LayoutRow[][] = [];
		for (let i = 0; i < Math.max(olds.length, news.length); i++) {
			rows.push([olds[i], news[i]].filter((r) => r !== undefined));
		}
		(runs[runs.length - 1] as LayoutRow[][]).push(...rows);
		segment = [];
	};
	const sets = clusterSets(cs, stored);
	let run = -1;
	for (const r of layout.order) {
		const i = at.get(rowKey(r)) as number;
		const k = sets.findIndex((s) => s.has(rowKey(r)));
		const next = `${o.run[i]}:${k}:${o.piece[i]}`;
		if (next !== key) flush();
		if (o.run[i] !== run) {
			run = o.run[i] as number;
			runs.push([]);
		}
		key = next;
		segment.push(r);
	}
	flush();
	return runs;
}

/** Some splits to start from: random unified picks inside one run. */
function startFrom(cs: readonly Cluster[], picks: [number, number][]) {
	const o = orderedRows(cs);
	let stored: unknown = null;
	for (const [x, y] of picks) {
		const order = fileLayout(cs, stored).order;
		const a = x % order.length;
		const b = Math.min(order.length - 1, a + (y % 6));
		const r = editLayout(
			o,
			cs,
			stored,
			{ op: "split", from: order[a] as LayoutRow, to: order[b] as LayoutRow },
			"h",
		);
		if (r.ok) stored = r.layout;
	}
	return stored;
}

describe("split: the cluster is exactly the pick (owner, 2026-12-07)", () => {
	const unique = () =>
		files.filter(
			(cs) =>
				new Set(cs.filter((c) => c.kind === "lines").map((c) => c.key)).size ===
				cs.filter((c) => c.kind === "lines").length,
		);
	const exact = (
		cs: readonly Cluster[],
		stored: unknown,
		edit: LayoutEdit,
		want: readonly LayoutRow[],
	) => {
		const o = orderedRows(cs);
		const r = editLayout(o, cs, stored, edit, "h");
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		const sets = clusterSets(cs, r.layout);
		const keys = new Set(want.map(rowKey));
		expect(
			sets.some(
				(s) => s.size === keys.size && [...keys].every((k) => s.has(k)),
			),
		).toBe(true);
		// Every line once, each side in order (the invariant check).
		check(cs, r.layout, () => undefined);
		// The same pick again changes nothing.
		const again = editLayout(o, cs, r.layout, edit, "h");
		expect(again.ok && again.changed).toBe(false);
	};

	it("a contiguous pick in the unified order, as a range or as rows", () => {
		const all = unique();
		fc.assert(
			fc.property(
				fc.nat({ max: all.length - 1 }),
				fc.array(fc.tuple(fc.nat(), fc.nat()), { maxLength: 3 }),
				fc.nat(),
				fc.nat(),
				(k, before, x, y) => {
					const cs = all[k] as Cluster[];
					const stored = startFrom(cs, before);
					const order = fileLayout(cs, stored).order;
					const a = x % order.length;
					const b = a + (y % (order.length - a));
					const want = order.slice(a, b + 1);
					exact(
						cs,
						stored,
						{
							op: "split",
							from: order[a] as LayoutRow,
							to: order[b] as LayoutRow,
						},
						want,
					);
					exact(cs, stored, { op: "split", rows: [...want] }, want);
				},
			),
			{ numRuns: 150 },
		);
	});

	it("a contiguous pick of side-by-side rows in one hunk", () => {
		const all = unique();
		fc.assert(
			fc.property(
				fc.nat({ max: all.length - 1 }),
				fc.array(fc.tuple(fc.nat(), fc.nat()), { maxLength: 3 }),
				fc.nat(),
				fc.nat(),
				fc.nat(),
				(k, before, h, x, y) => {
					const cs = all[k] as Cluster[];
					const stored = startFrom(cs, before);
					const runs = table(cs, stored);
					const rows = runs[h % runs.length] as LayoutRow[][];
					const a = x % rows.length;
					const b = a + (y % (rows.length - a));
					const want = rows.slice(a, b + 1).flat();
					const above = rows.slice(0, a).flat();
					const last = (side: "o" | "n") =>
						above.filter((r) => r[0] === side).at(-1);
					exact(
						cs,
						stored,
						{
							op: "split",
							rows: want,
							before: [last("o"), last("n")].filter(
								(r): r is LayoutRow => r !== undefined,
							),
						},
						want,
					);
				},
			),
			{ numRuns: 150 },
		);
	});
});
