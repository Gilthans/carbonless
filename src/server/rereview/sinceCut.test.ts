import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	createGitFixture,
	GIT_TEST_TIMEOUTS,
	type GitFixture,
} from "../../../test/git-fixture";
import { size } from "../../shared/lineRanges";
import {
	sincePieceChanges,
	sincePieceState,
	sinceUnits,
	viewOfLines,
} from "../../shared/pieces";
import type {
	ClusterView,
	DiffLine,
	FileHunks,
	SinceMark,
	Snapshot,
	StateChange,
} from "../../shared/types";
import { layoutRows } from "../../web/files/sideBySide";
import { hunkView } from "../../web/files/whitespace";
import { buildSnapshot } from "../diff/snapshot";
import type { StateEntry } from "../review/fold";
import {
	answerRereview,
	interdiffFileHunks,
	type SincePatchset,
	traceRereview,
} from "./engine";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

/*
 * The since view keeps a removed line and the added line it pairs with in
 * one piece (CAR-429, CAR-442): with the compared patch set marked, its
 * hunks were cut along the line order (all removed lines, then all added
 * ones), so every pair landed in two pieces, drawn apart, and with
 * "Ignore whitespace" on, never paired at all. The two tickets' synthetic
 * examples, through the engine and the page's own view (hunkView, the
 * side-by-side layout), the switch off and on, PS1 marked and not.
 */
const text = (lines: string[]) => `${lines.join("\n")}\n`;

interface Case {
	base: string[];
	ps1: string[];
	ps2: string[];
	/** Pairs read together, the switch on: `~` rows (whitespace twins) and pairs. */
	on: { ws: [string, string][]; pairs: [string, string][] };
	/** The pairs read together with the switch off. */
	off: [string, string][];
}

const cases: Record<string, Case> = {
	// CAR-429: a condition split into two nested ones; the body re-indented.
	"CAR-429": {
		base: ["function g(a, b) {", "\tstart();", "\tend();", "}"],
		ps1: [
			"function g(a, b) {",
			"\tstart();",
			"\tif (a && b) {",
			"\t\tf();",
			"\t\th();",
			"\t}",
			"\tend();",
			"}",
		],
		ps2: [
			"function g(a, b) {",
			"\tstart();",
			"\tif (a) {",
			"\t\tif (b) {",
			"\t\t\tf();",
			"\t\t\th();",
			"\t\t}",
			"\t}",
			"\tend();",
			"}",
		],
		on: {
			ws: [
				["\t\tf();", "\t\t\tf();"],
				["\t\th();", "\t\t\th();"],
			],
			pairs: [["\tif (a && b) {", "\tif (a) {"]],
		},
		off: [
			["\tif (a && b) {", "\tif (a) {"],
			["\t\tf();", "\t\t\tf();"],
			["\t\th();", "\t\t\th();"],
		],
	},
	// CAR-442: four lines edited, the blank line between them only in its
	// whitespace (a `~` row with the switch on).
	"CAR-442": {
		base: ["import x from 'x';", "", "export {};"],
		ps1: [
			"import x from 'x';",
			"const MAX = 10;",
			"",
			"// old note",
			"const A = new Map([",
			"]);",
			"",
			"export {};",
		],
		ps2: [
			"import x from 'x';",
			"const MAX = 50;",
			"\t",
			"// new note",
			"const B = new Set([",
			"]);",
			"",
			"export {};",
		],
		on: {
			ws: [["", "\t"]],
			pairs: [
				["const MAX = 10;", "const MAX = 50;"],
				["// old note", "// new note"],
				["const A = new Map([", "const B = new Set(["],
			],
		},
		off: [
			["const MAX = 10;", "const MAX = 50;"],
			["", "\t"],
			["// old note", "// new note"],
			["const A = new Map([", "const B = new Set(["],
		],
	},
};

/** The since view's hunks of a.ts from PS1 (marked or not) to PS2, as the page gets them. */
async function sinceHunks(
	repo: string,
	a: Snapshot,
	b: Snapshot,
	marked: boolean,
): Promise<FileHunks> {
	const states = new Map<string, StateEntry>(
		marked
			? (a.files[0]?.clusters.map(
					(c) => [c.key, { state: "reviewed" }] as const,
				) ?? [])
			: [],
	);
	const ps: SincePatchset = {
		number: 1,
		revision: a.revision,
		mergeBase: a.base,
		head: a.head,
		startedAt: 0,
		since: null,
		shape: null,
		baseBranch: "main",
		interdiff: null,
		snapshot: a,
		states,
	};
	const target = { ...b, baseBranch: "main" };
	const traced = await traceRereview(repo, ps, [], target);
	const { answer, sources } = answerRereview(traced, ps, [], target);
	const hunks = interdiffFileHunks(traced, b, answer, 0, sources);
	// The answer's pieces are the page's.
	expect(answer.files[0]?.pieces).toEqual(hunks.pieces);
	return JSON.parse(JSON.stringify(hunks)) as FileHunks;
}

/** Each run of the view (HunkRows': the pieces' first lines start runs), unified and side by side. */
function viewOf(hunks: FileHunks, on: boolean) {
	const pieces = hunks.pieces ?? [];
	return hunks.hunks.map((hk, h) => {
		const mine = pieces.filter((p) => p.hunk === h);
		const starts = new Set(mine.map((p) => hk.lines[p.line] as DiffLine));
		const view = hunkView(hk.lines, on, starts);
		// Every piece starts a run, and every changed line is in one row.
		const firsts = new Set(view.runs.map((r) => r.lines[0]));
		for (const p of mine) expect(firsts.has(hk.lines[p.line])).toBe(true);
		const inRows = view.runs.flatMap((r) =>
			r.rows.flatMap((row) =>
				row.kind === "line"
					? [row.line]
					: [row.del, row.add].filter((l) => l !== undefined),
			),
		);
		expect(inRows.length).toBe(hk.lines.length);
		expect(new Set(inRows).size).toBe(hk.lines.length);
		return {
			view,
			side: view.runs.map((r) => layoutRows(r.rows, view.partners)),
			piece: (line: DiffLine) =>
				mine.findIndex(
					(p) =>
						hk.lines.indexOf(line) >= p.line &&
						hk.lines.indexOf(line) < p.line + size(p.old) + size(p.new),
				),
		};
	});
}

const textOf = (l: DiffLine | undefined) => l?.text;

for (const [name, c] of Object.entries(cases)) {
	describe(`the since view keeps a pair in one piece (${name})`, () => {
		let r: GitFixture;
		let a: Snapshot;
		let b: Snapshot;
		beforeAll(async () => {
			r = createGitFixture([
				{ message: "base", files: { "a.ts": text(c.base) } },
				{ message: "ps1", files: { "a.ts": text(c.ps1) } },
				{ message: "ps2", files: { "a.ts": text(c.ps2) } },
			]);
			const [b0, h1, h2] = r.shas as [string, string, string];
			a = await buildSnapshot(r.path, b0, h1);
			b = await buildSnapshot(r.path, b0, h2);
		});
		afterAll(() => r.cleanup());

		for (const marked of [true, false]) {
			const label = marked ? "PS1 marked" : "PS1 not marked";
			it(`${label}, "Ignore whitespace" on: each re-indent is one two-sided \`~\` row, each pair reads together, unified and side by side`, async () => {
				const hunks = await sinceHunks(r.path, a, b, marked);
				const [hk] = viewOf(hunks, true);
				if (!hk) throw new Error("no hunk");
				const unified = hk.view.runs.flatMap((run) => run.rows);
				for (const [del, add] of c.on.ws) {
					expect(
						unified.some(
							(row) =>
								row.kind === "ws" &&
								textOf(row.del) === del &&
								textOf(row.add) === add,
						),
						`${del} ~ ${add}`,
					).toBe(true);
					expect(
						hk.side
							.flat()
							.some(
								(row) =>
									row.kind === "pair" &&
									row.ws &&
									textOf(row.del) === del &&
									textOf(row.add) === add,
							),
					).toBe(true);
				}
				// No one-sided `~` row: every twin has its partner beside it.
				for (const row of unified) {
					if (row.kind === "ws") {
						expect(row.del && row.add, JSON.stringify(row)).toBeTruthy();
					}
				}
				expectTogether(hk, c.on.pairs);
			});

			it(`${label}, "Ignore whitespace" off: each pair reads together, unified and side by side`, async () => {
				const hunks = await sinceHunks(r.path, a, b, marked);
				const [hk] = viewOf(hunks, false);
				if (!hk) throw new Error("no hunk");
				expectTogether(hk, c.off);
			});
		}

		it("PS1 marked: a removal that reads with its cluster's lines is marked with them only where it shows (principle 2, CAR-429 B1)", async () => {
			const hunks = await sinceHunks(r.path, a, b, true);
			const k = b.files[0]?.clusters[0];
			if (!k) throw new Error("no cluster");
			// The piece that shows PS1's removed lines with the cluster's own.
			const mixed = (hunks.pieces ?? []).filter((p) => p.owns && p.rest);
			expect(mixed.length).toBeGreaterThan(0);
			const units = (view: ClusterView, marks: SinceMark[]) =>
				sinceUnits(
					[
						{
							index: 0,
							path: "a.ts",
							clusters: [{ key: k.key, kind: "reworked" }],
							pieces: hunks.pieces ?? [],
						},
					],
					1,
					() => [view],
					marks,
				);
			// The cluster ticked in the full diff, where PS1's lines don't show:
			// the pieces showing them stay to read.
			const ticked: ClusterView = { ...k, state: "reviewed" };
			for (const p of mixed) {
				expect(sincePieceState(ticked, p, [], 1, "a.ts")).toBe("unreviewed");
			}
			expect(
				units(ticked, []).filter((u) => u.state === "unreviewed").length,
			).toBeGreaterThanOrEqual(mixed.length);
			// Half ticked before the cut changed (master: the added lines' box
			// ticked, the removals' own box not): still to read.
			const owned = mixed.flatMap((p) => p.owns ?? []);
			const half = viewOfLines(k, owned, []) as ClusterView;
			for (const p of mixed) {
				expect(sincePieceState(half, p, [], 1, "a.ts")).toBe("unreviewed");
			}
			// Ticked in the since view: its lines and the removals, both; then
			// unticked: both again.
			let view: ClusterView = { ...k, state: "unreviewed" };
			let marks: SinceMark[] = [];
			const apply = (changes: StateChange[]) => {
				for (const c of changes) {
					if (c.sinceMark) marks = [c.sinceMark];
					else
						view =
							c.reviewedLines === undefined && c.crossedLines === undefined
								? { ...k, state: c.state }
								: (viewOfLines(
										k,
										c.reviewedLines ?? [],
										c.crossedLines ?? [],
									) as ClusterView);
				}
			};
			const [p] = mixed;
			if (!p) throw new Error("no piece");
			apply(sincePieceChanges(view, p, marks, 1, "a.ts"));
			expect(sincePieceState(view, p, marks, 1, "a.ts")).toBe("reviewed");
			expect(marks[0]?.reviewed.old).toEqual(p.rest?.old);
			apply(sincePieceChanges(view, p, marks, 1, "a.ts"));
			expect(sincePieceState(view, p, marks, 1, "a.ts")).toBe("unreviewed");
			expect(marks[0]?.reviewed.old).toEqual([]);
			expect(view.reviewedLines ?? []).toEqual([]);
		});

		it("PS1 marked: the re-indent read there is whitespace-only, the edits count", async () => {
			const hunks = await sinceHunks(r.path, a, b, true);
			const [hk] = hunks.hunks;
			if (!hk) throw new Error("no hunk");
			const flagged = (hunks.pieces ?? []).filter((p) => p.whitespaceOnly);
			const ws = flagged.flatMap((p) =>
				hk.lines
					.slice(p.line, p.line + size(p.old) + size(p.new))
					.map((l) => l.text),
			);
			expect(ws.sort()).toEqual(c.on.ws.flat().sort());
		});
	});
}

/**
 * Each pair: its lines in one piece and one run (unified, a run lists its
 * removed lines, then its added ones, as git does), side by side on one row.
 */
function expectTogether(
	hk: ReturnType<typeof viewOf>[number],
	pairs: [string, string][],
) {
	const found = hk.view.pairs.map(([d, a]) => [d.text, a.text]);
	for (const [del, add] of pairs) {
		const pair = hk.view.pairs.find(
			([d, a]) => d.text === del && a.text === add,
		);
		expect(pair, `${del} -> ${add} in ${JSON.stringify(found)}`).toBeDefined();
		if (!pair) continue;
		const [d, a] = pair;
		expect(hk.piece(d)).toBeGreaterThanOrEqual(0);
		expect(hk.piece(d)).toBe(hk.piece(a));
		const run = hk.view.runs.findIndex((r) => r.lines.includes(d));
		expect(hk.view.runs[run]?.lines.includes(a)).toBe(true);
		expect(
			hk.side[run]?.some(
				(row) => row.kind === "pair" && row.del === d && row.add === a,
			),
			`${del} beside ${add}`,
		).toBe(true);
	}
}
