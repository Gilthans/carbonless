// @vitest-environment jsdom
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	fireEvent,
	render,
	waitFor,
} from "@testing-library/react";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../../test/git-fixture";
import {
	collectUnits,
	isolationProblems,
	statesOf,
	unitProblems,
} from "../../../test/markable";
import { MarkableDiff } from "../../../test/markable-harness";
import { buildSnapshot, loadFileHunks } from "../../server/diff/snapshot";
import {
	answerRereview,
	interdiffFileHunks,
	traceRereview,
} from "../../server/rereview/engine";
import { gapBefore, orderedRows } from "../../shared/displayOrder";
import { layoutViews, unitClusters } from "../../shared/layoutMarks";
import { type LineRanges, union } from "../../shared/lineRanges";
import { lineIndex } from "../../shared/pieces";
import type {
	DiffLine,
	FileHunks,
	FileView,
	Snapshot,
} from "../../shared/types";
import { type FilePart, UNPLACED } from "../chapters/model";
import { layoutOf } from "./layoutRuns";
import { type KindEntry, sinceByFile } from "./since";

vi.mock("./highlight", () => ({
	languageFor: () => null,
	highlightLine: async () => [],
}));

// Real git processes, and a render per run.
vi.setConfig({ ...GIT_TEST_TIMEOUTS, testTimeout: 240_000 });

/*
 * The invariant (docs/product-rules.md, "Every visible cluster is
 * individually markable") over random PRs: a base file, PS1 a random edit
 * of it, PS2 a random edit of PS1 (appended: S1). Both views of PS2 are
 * built by the server's own code (the snapshot's hunks; the engine's
 * interdiff) and rendered; every unit must have its own controls, and
 * ticking one must tick it alone. Each file also gets a random stored
 * cluster layout, or none (CAR-240): cuts and joins at real rows, at rows
 * that don't exist or aren't changed, and entries that aren't rows at all
 * (a forged layout). The full diff must show every layout cluster as a
 * unit with its box, every changed line once in its own layout cluster,
 * and a tick must mark that cluster's lines and no others.
 */

type Op =
	| { op: "keep" }
	| { op: "edit" }
	| { op: "indent" }
	| { op: "drop" }
	| { op: "insert"; n: number }
	| { op: "revert" };

const opArb: fc.Arbitrary<Op> = fc.oneof(
	{ weight: 6, arbitrary: fc.constant({ op: "keep" as const }) },
	{ weight: 2, arbitrary: fc.constant({ op: "edit" as const }) },
	{ weight: 1, arbitrary: fc.constant({ op: "indent" as const }) },
	{ weight: 1, arbitrary: fc.constant({ op: "drop" as const }) },
	{
		weight: 1,
		arbitrary: fc.record({
			op: fc.constant("insert" as const),
			n: fc.integer({ min: 1, max: 3 }),
		}),
	},
	{ weight: 2, arbitrary: fc.constant({ op: "revert" as const }) },
);

interface Line {
	text: string;
	/** The base's text of this line, if it has one. */
	base?: string;
}

const BASE: Line[] = Array.from({ length: 14 }, (_, i) => ({
	text: `line ${i + 1}`,
	base: `line ${i + 1}`,
}));

/** Applies one op per line; `tag` keeps new texts unique per patch set. */
function apply(lines: Line[], ops: Op[], tag: string): Line[] {
	const out: Line[] = [];
	let fresh = 0;
	lines.forEach((line, i) => {
		const o = ops[i] ?? { op: "keep" };
		switch (o.op) {
			case "keep":
				out.push(line);
				break;
			case "edit":
				out.push({ ...line, text: `${line.text} ${tag}` });
				break;
			case "indent":
				out.push({ ...line, text: `\t${line.text}` });
				break;
			case "drop":
				break;
			case "insert":
				out.push(line);
				for (let k = 0; k < o.n; k++)
					out.push({ text: `${tag} new ${fresh++}` });
				break;
			case "revert":
				if (line.base !== undefined) out.push({ ...line, text: line.base });
				break;
		}
	});
	return out;
}

const textOf = (lines: Line[]) => lines.map((l) => `${l.text}\n`).join("");

/** A row as a forged layout might name it: real-looking or not a row at all. */
const rawRowArb: fc.Arbitrary<unknown> = fc.oneof(
	{
		weight: 6,
		arbitrary: fc.tuple(
			fc.constantFrom("o", "n"),
			fc.integer({ min: -2, max: 80 }),
		),
	},
	{
		weight: 1,
		arbitrary: fc.constantFrom(
			["n", 1.5],
			["n", "3"],
			["x", 3],
			["n", Number.MAX_SAFE_INTEGER + 2],
			["n"],
			[["n", 3]],
			"n3",
			null,
			{ before: ["n", 3] },
		),
	},
);

/**
 * A stored layout's recipe: cuts and joins picked among the file's real
 * rows (by index into its display order, so most take effect: joins only
 * at its gaps), plus raw entries naming anything.
 */
interface LayoutRecipe {
	cuts: number[];
	joins: number[];
	rawCuts: unknown[];
	rawJoins: [unknown, unknown][];
	by: string;
}
const layoutArb: fc.Arbitrary<LayoutRecipe> = fc.record({
	cuts: fc.array(fc.nat(), { maxLength: 10 }),
	joins: fc.array(fc.nat(), { maxLength: 6 }),
	rawCuts: fc.array(rawRowArb, { maxLength: 6 }),
	rawJoins: fc.array(fc.tuple(rawRowArb, rawRowArb), { maxLength: 4 }),
	by: fc.constantFrom("human", "ai:bot", ""),
});

/** The stored layout a recipe makes for these clusters (raw, as forged). */
function layoutFor(
	recipe: LayoutRecipe,
	clusters: FileView["clusters"],
): FileView["layout"] {
	const o = orderedRows(clusters);
	const n = o.rows.length;
	const gaps = o.rows.flatMap((_, i) => (i > 0 && gapBefore(o, i) ? [i] : []));
	// Two-sided cuts: a removed line and an added one (or null, a side's
	// end), often of two runs (dropped); and forged sides.
	const side = (k: "o" | "n", i: number) => {
		const list = o.rows.filter((r) => r[0] === k).map((r) => r[1]);
		const at = i % (list.length + 1);
		return at === list.length ? null : list[at];
	};
	const cuts: unknown[] = [
		...(n > 0
			? recipe.cuts.map((i) => ({ o: side("o", i), n: side("n", i >> 2) }))
			: []),
		...recipe.rawCuts.map((raw) =>
			Array.isArray(raw) && raw[0] === "n"
				? { o: null, n: raw[1] }
				: { o: Array.isArray(raw) ? raw[1] : raw, n: null },
		),
	].map((c) => ({ ...c, by: recipe.by }));
	const joins: unknown[] = [
		...(gaps.length > 0
			? recipe.joins.map((k) => {
					const i = gaps[k % gaps.length] as number;
					return [o.rows[i - 1], o.rows[i]];
				})
			: []),
		...recipe.rawJoins,
	].map(([after, before]) => ({ after, before, by: recipe.by }));
	return { cuts, joins } as unknown as FileView["layout"];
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

/** A commit of `f.txt` with `content`, on `parent`. */
function commit(content: string, parent?: string): string {
	const blob = git(["hash-object", "-w", "--stdin"], content);
	const tree = git(["mktree"], `100644 blob ${blob}\tf.txt\n`);
	return git(
		["commit-tree", tree, "-m", "c", ...(parent ? ["-p", parent] : [])],
		"",
	);
}

beforeAll(() => {
	repo = mkdtempSync(join(tmpdir(), "crb-markable-"));
	git(["init", "--quiet", "--initial-branch=main"]);
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

const record = (number: number, s: Snapshot) => ({
	number,
	revision: s.revision,
	mergeBase: s.base,
	head: s.head,
	startedAt: 0,
	since: null,
	shape: null,
	baseBranch: "main",
	interdiff: null,
});

interface Views {
	file: FileView;
	full: FileHunks;
	since: { hunks: FileHunks; kinds: Map<string, KindEntry> } | null;
}

/** PS2's file as the page gets it: its clusters, its full diff and its since view from PS1. */
async function views(
	ps1Ops: Op[],
	ps2Ops: Op[],
	layout: LayoutRecipe | null = null,
): Promise<Views | null> {
	const ps1Lines = apply(BASE, ps1Ops, "v1");
	const ps2Lines = apply(ps1Lines, ps2Ops, "v2");
	const base = commit(textOf(BASE));
	const p1 = commit(textOf(ps1Lines), base);
	const p2 = commit(textOf(ps2Lines), p1);
	const ps1 = await buildSnapshot(repo, base, p1);
	const ps2 = await buildSnapshot(repo, base, p2);
	const summary = ps2.files[0];
	if (!summary || ps1.files.length === 0) return null;
	const clusters = summary.clusters.map((c) => ({
		...c,
		state: "unreviewed" as const,
	}));
	const file: FileView = {
		...summary,
		clusters,
		done: false,
		reviewed: false,
		crossedOff: false,
		...(layout ? { layout: layoutFor(layout, clusters) } : {}),
	};
	const full = await loadFileHunks(repo, ps2, 0);
	// PS1 reviewed in full: what PS2 left alone carries, the rest is to read.
	const states = new Map(
		ps1.files.flatMap((f) =>
			f.clusters.map((c) => [c.key, { state: "reviewed" as const }]),
		),
	);
	const sincePs = {
		...record(1, ps1),
		snapshot: ps1,
		states,
		layouts: new Map(),
	};
	const target = { ...ps2, baseBranch: "main" };
	const traced = await traceRereview(repo, sincePs, [], target);
	const { answer } = answerRereview(traced, sincePs, [], target);
	const hunks = interdiffFileHunks(traced, ps2, answer, 0);
	const view = {
		revision: ps2.revision,
		patchset: null,
		files: [file],
		progress: {
			clusters: { total: 0, reviewed: 0, crossedOff: 0 },
			lines: { total: 0, reviewed: 0, crossedOff: 0 },
			files: { total: 0, reviewed: 0, crossedOff: 0, done: 0 },
		},
	};
	const kinds = sinceByFile(answer, view).get(0)?.kinds ?? new Map();
	return { file, full, since: { hunks, kinds } };
}

/** Renders one view and checks the invariant: own controls, a tick ticks its unit alone. */
async function check(
	file: FileView,
	hunks: FileHunks,
	since?: Map<string, KindEntry>,
): Promise<void> {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(JSON.stringify(hunks), { status: 200 })),
	);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	try {
		render(
			<QueryClientProvider client={client}>
				<MarkableDiff
					path={file.path}
					clusters={file.clusters}
					layout={file.layout}
					store={new Map()}
					from={since ? 1 : undefined}
					kinds={since}
				/>
			</QueryClientProvider>,
		);
		await waitFor(() =>
			expect(document.querySelector('[aria-busy="true"]')).toBeNull(),
		);
		const units = collectUnits(document.body);
		expect(unitProblems(units)).toEqual([]);
		if (!since) shownOnce(file, hunks, units.length);
		for (const u of units) {
			const before = statesOf(collectUnits(document.body));
			const reviewedBefore = reviewedRows();
			const box = collectUnits(document.body)[u.index]?.el.querySelector(
				'input[type="checkbox"]',
			) as HTMLInputElement;
			act(() => {
				fireEvent.click(box);
			});
			expect(
				isolationProblems(
					u.index,
					before,
					statesOf(collectUnits(document.body)),
					"reviewed",
				),
			).toEqual([]);
			// The full diff: the tick marked its unit's rows, and only them.
			if (!since) {
				const own = rowsOf(u.bodies);
				expect(reviewedRows()).toEqual(new Set([...reviewedBefore, ...own]));
			}
		}
	} finally {
		cleanup();
		vi.unstubAllGlobals();
	}
}

const CHANGED_ROW = 'tr[data-testid="diff-line"]:not([data-kind="context"])';

/** A changed row's name: its kind and its number. */
const rowName = (tr: Element) =>
	`${tr.getAttribute("data-kind")}:${tr.getAttribute("data-old-no") ?? ""}:${tr.getAttribute("data-new-no") ?? ""}`;

/** The changed rows shown reviewed now, by name. */
const reviewedRows = () =>
	new Set(
		Array.from(document.querySelectorAll(CHANGED_ROW))
			.filter((tr) => tr.hasAttribute("data-reviewed"))
			.map(rowName),
	);

/** The changed rows of these `<tbody>`s (a unit's), by name. */
function rowsOf(bodies: number[]): string[] {
	const all = Array.from(document.querySelectorAll("tbody"));
	return bodies.flatMap((b) =>
		Array.from(all[b]?.querySelectorAll(CHANGED_ROW) ?? []).map(rowName),
	);
}

/**
 * The full diff's coverage (CAR-240): every changed line of the hunks is
 * one row, shown once, in the layout cluster the file's layout puts it in
 * (its `<tbody>`'s `data-layout`; none under the default layout), and
 * there is a unit per cluster the file counts (unitClusters).
 */
function shownOnce(file: FileView, hunks: FileHunks, units: number) {
	const views = layoutViews(file);
	const idOf = views ? layoutOf(views) : () => undefined;
	const want = hunks.hunks
		.flatMap((h) => h.lines)
		.filter((l) => l.kind !== "context")
		.map((l: DiffLine): [string, string | null] => [
			`${l.kind}:${l.oldNo ?? ""}:${l.newNo ?? ""}`,
			idOf(l)?.cluster.id ?? null,
		]);
	const shown = Array.from(document.querySelectorAll(CHANGED_ROW)).map(
		(tr): [string, string | null] => [
			rowName(tr),
			tr.closest("tbody")?.getAttribute("data-layout") ?? null,
		],
	);
	expect(new Map(shown).size).toBe(shown.length);
	expect(new Map(shown)).toEqual(new Map(want));
	// A layout covers every changed line: none falls outside it.
	if (views) expect(want.every(([, id]) => id !== null)).toBe(true);
	expect(units).toBe(unitClusters(file).length);
}

/**
 * The same PRs every run (FC_SEED=<n> to try others): a rare shape can't
 * flake the suite. A failure names the seed, to run it again.
 */
const SEED = Number(process.env.FC_SEED ?? 20261108);
async function assertSeeded<T>(
	property: fc.IAsyncPropertyWithHooks<T>,
	params: fc.Parameters<T>,
): Promise<void> {
	try {
		await fc.assert(property, { ...params, seed: SEED });
	} catch (error) {
		throw new Error(
			`FC_SEED=${SEED}: ${error instanceof Error ? error.message : error}`,
		);
	}
}

/** Where each changed line is (by its order in the hunks): this card's chapter, another, Unplaced, or nowhere chapterOf knows. */
type Where = "here" | "B" | "U" | "none";
const whereArb = fc.array(
	fc.constantFrom<Where>("here", "here", "B", "U", "none"),
	{
		minLength: 50,
		maxLength: 50,
	},
);

/** A chapter's part of the file, and chapterOf, from `where` (CAR-537). */
function partFor(
	file: FileView,
	hunks: FileHunks,
	where: Where[],
): {
	part: FilePart;
	chapterOf: (side: "old" | "new", line: number) => string | undefined;
	here: Set<string>;
} {
	const byKey = new Map(file.clusters.map((c) => [c.key, c]));
	const owns = new Map<string, LineRanges>();
	const chapters = new Map<string, string | undefined>();
	const here = new Set<string>();
	let at = 0;
	for (const l of hunks.hunks.flatMap((h) => h.lines)) {
		if (l.kind === "context") continue;
		const w = where[at++ % where.length] as Where;
		const c = l.clusterKey ? byKey.get(l.clusterKey) : undefined;
		const i = c ? lineIndex(c, l) : undefined;
		const place = l.kind === "del" ? `old:${l.oldNo}` : `new:${l.newNo}`;
		if (w === "here" && c && i !== undefined) {
			owns.set(c.key, union(owns.get(c.key) ?? [], [[i, i + 1]]));
			here.add(`${l.kind}:${l.oldNo ?? ""}:${l.newNo ?? ""}`);
		}
		chapters.set(
			place,
			w === "here" ? "A" : w === "U" ? UNPLACED : w === "B" ? "B" : undefined,
		);
	}
	const part = {
		chapter: "A",
		index: 0,
		pieces: [...owns].map(([key, o]) => ({ key, owns: o })),
		whole: [],
		entire: false,
		others: [],
	} as unknown as FilePart;
	return {
		part,
		chapterOf: (side, line) => chapters.get(`${side}:${line}`),
		here,
	};
}

/**
 * A card that shows a part: every box marks its own run's lines alone; the
 * rows drawn are the part's lines exactly; every other changed line is
 * counted in a row that names where it is.
 */
async function checkPart(
	file: FileView,
	hunks: FileHunks,
	where: Where[],
): Promise<void> {
	const { part, chapterOf, here } = partFor(file, hunks, where);
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(JSON.stringify(hunks), { status: 200 })),
	);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	try {
		render(
			<QueryClientProvider client={client}>
				<MarkableDiff
					path={file.path}
					clusters={file.clusters}
					layout={file.layout}
					store={new Map()}
					part={part}
					chapterOf={chapterOf}
				/>
			</QueryClientProvider>,
		);
		await waitFor(() =>
			expect(document.querySelector('[aria-busy="true"]')).toBeNull(),
		);
		const units = collectUnits(document.body);
		expect(unitProblems(units)).toEqual([]);
		const drawn = Array.from(document.querySelectorAll(CHANGED_ROW)).map(
			rowName,
		);
		expect(new Set(drawn).size).toBe(drawn.length);
		expect(new Set(drawn)).toEqual(here);
		const changed = hunks.hunks
			.flatMap((h) => h.lines)
			.filter((l) => l.kind !== "context").length;
		const counted = Array.from(
			document.querySelectorAll('[data-testid="part-elsewhere"] button'),
		).reduce(
			(n, b) => n + Number(/^(\d+) line/.exec(b.textContent ?? "")?.[1] ?? 0),
			0,
		);
		expect(drawn.length + counted).toBe(changed);
		for (const u of units) {
			const before = statesOf(collectUnits(document.body));
			const reviewedBefore = reviewedRows();
			const box = collectUnits(document.body)[u.index]?.el.querySelector(
				'input[type="checkbox"]',
			) as HTMLInputElement;
			act(() => {
				fireEvent.click(box);
			});
			expect(
				isolationProblems(
					u.index,
					before,
					statesOf(collectUnits(document.body)),
					"reviewed",
				),
			).toEqual([]);
			expect(reviewedRows()).toEqual(
				new Set([...reviewedBefore, ...rowsOf(u.bodies)]),
			);
		}
	} finally {
		cleanup();
		vi.unstubAllGlobals();
	}
}

const scripts = fc.tuple(
	fc.array(opArb, { minLength: 14, maxLength: 14 }),
	fc.array(opArb, { minLength: 20, maxLength: 20 }),
	fc.option(layoutArb),
);

describe("every unit is markable on its own, over random PS1 → PS2 edits", () => {
	window.scrollTo = vi.fn();

	it("the full diff of PS2", async () => {
		await assertSeeded(
			fc.asyncProperty(scripts, async ([ops1, ops2, layout]) => {
				const v = await views(ops1, ops2, layout);
				fc.pre(v !== null);
				if (!v) return;
				await check(v.file, v.full);
			}),
			{ numRuns: 40 },
		);
	});

	// A chapter's part of the file (CAR-537): its runs' boxes, any layout
	// stored (not drawn with a part), lines here and elsewhere at random.
	it("a chapter's part of PS2's full diff", async () => {
		await assertSeeded(
			fc.asyncProperty(
				scripts,
				whereArb,
				async ([ops1, ops2, layout], where) => {
					const v = await views(ops1, ops2, layout);
					fc.pre(v !== null);
					if (!v) return;
					await checkPart(v.file, v.full, where);
				},
			),
			{ numRuns: 30 },
		);
	});

	// Every piece its own unit: a cluster in several pieces, a removal-only
	// piece, a gone block (Brief 8).
	it("the since view from PS1", async () => {
		await assertSeeded(
			fc.asyncProperty(scripts, async ([ops1, ops2, layout]) => {
				const v = await views(ops1, ops2, layout);
				fc.pre(v !== null && v.since !== null);
				if (!v?.since) return;
				await check(v.file, v.since.hunks, v.since.kinds);
			}),
			{ numRuns: 25 },
		);
	});
});
