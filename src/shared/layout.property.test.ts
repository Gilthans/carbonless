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
import { applyLayout, fileLayout } from "./layout";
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
	const validCutArb = row.map((before) => ({ before, by: "human" }));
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
					bad.map((before) => ({ before, by: "x" })),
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
	// Each layout cluster is a contiguous stretch of rows, in order.
	const at = new Map<string, number>();
	o.rows.forEach((_, i) => {
		at.set(`${cs[o.piece[i] as number]?.key}:${o.line[i]}`, i);
	});
	let next = 0;
	for (const lc of layout.clusters) {
		const idx = lc.parts
			.flatMap((p) =>
				p.lines.flatMap(([s, e]) =>
					Array.from({ length: e - s }, (_, k) => at.get(`${p.key}:${s + k}`)),
				),
			)
			.sort((x, y) => (x as number) - (y as number));
		expect(idx).toEqual(Array.from({ length: lc.lines }, (_, k) => next + k));
		next += lc.lines;
	}
	expect(next).toBe(o.rows.length);
	// The layout's starts match its clusters, and its valid entries alone
	// give the same layout.
	if (new Set(lineClusters.map((c) => c.key)).size === lineClusters.length) {
		expect(applied.starts.length).toBe(layout.clusters.length);
		expect(applyLayout(o, applied.valid).starts).toEqual(applied.starts);
		expect(applyLayout(o, applied.valid).custom).toBe(applied.custom);
	}
	expect(new Set(applied.valid.cuts.map((c) => rowKey(c.before))).size).toBe(
		applied.valid.cuts.length,
	);
	// Stored entries land at their rows' positions in this order (spec: a
	// cut follows its row wherever it is shown), whatever the pairing.
	const index = new Map(o.rows.map((r, i) => [rowKey(r), i]));
	const starts = new Set(applied.starts);
	const cutIndexes = new Set<number>();
	for (const c of applied.valid.cuts) {
		const i = index.get(rowKey(c.before)) as number;
		expect(i).toBeDefined();
		cutIndexes.add(i);
		if (!gapBefore(o, i)) expect(starts.has(i)).toBe(true);
	}
	for (const j of applied.valid.joins) {
		const i = index.get(rowKey(j.before)) as number;
		expect(i).toBeDefined();
		expect(gapBefore(o, i)).toBe(true);
		expect(starts.has(i)).toBe(false);
	}
	const customRuns = new Set([...cutIndexes].map((i) => o.run[i]));
	for (const i of applied.starts) {
		if (!gapBefore(o, i) && customRuns.has(o.run[i]))
			expect(cutIndexes.has(i)).toBe(true);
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
