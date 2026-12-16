import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bestCpuRatio, repeat } from "../../../test/cpu";
import {
	createGitFixture,
	GIT_TEST_TIMEOUTS,
	type GitFixture,
} from "../../../test/git-fixture";
import { orderedRows, rowKey } from "../../shared/displayOrder";
import { editLayout, fileLayout, type StoredLayout } from "../../shared/layout";
import { size } from "../../shared/lineRanges";
import { markdownBlocks } from "../../shared/markdownBlocks";
import {
	lineRuns,
	type SincePiece,
	sincePieceChanges,
	sinceUnits,
} from "../../shared/pieces";
import { sinceProgress } from "../../shared/rereview/sinceProgress";
import type {
	ClusterView,
	DiffLine,
	FileHunks,
	SinceMark,
	Snapshot,
} from "../../shared/types";
import { matchDisplayHunk, SPLIT_CELLS } from "../../shared/whitespace";
import { hunkView } from "../../web/files/whitespace";
import { buildSnapshot, MARKDOWN_CUT_MAX_BYTES } from "../diff/snapshot";
import { effectiveMarksOf } from "../review/coverage";
import type { StateEntry } from "../review/fold";
import {
	answerRereview,
	interdiffFileHunks,
	type SincePatchset,
	traceRereview,
} from "./engine";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

// The parse itself, spied on: the since view parses each side once (CAR-318).
vi.mock("../../shared/markdownBlocks", async (actual) => {
	const real = await actual<typeof import("../../shared/markdownBlocks")>();
	return { ...real, markdownBlocks: vi.fn(real.markdownBlocks) };
});

/*
 * The since view's pieces against a real interdiff (pieces.ts, engine.ts
 * interdiffFileHunks). One file, three cases:
 * - two reviewed PS1 clusters that PS2 merges into one: it deletes more
 *   base lines and keeps one line the same as a reviewed PS1 line, so the
 *   since view shows a removal-only piece inside the PS2 cluster;
 * - lines PS1 added that PS2 takes out again (back to the base): reverted;
 * - a block PS1 added that PS2 edits in three places: one cluster, three pieces.
 */
const base = Array.from({ length: 40 }, (_, i) => `base ${i + 1}`);
const block = Array.from({ length: 10 }, (_, i) => `block ${i + 1}`);
const edit = (lines: string[], at: number, remove: number, add: string[]) => {
	const copy = [...lines];
	copy.splice(at, remove, ...add);
	return copy;
};
const text = (lines: string[]) => `${lines.join("\n")}\n`;

// PS1, top to bottom: the block after base 5; base 10–13 → five new
// lines (A); base 14 kept; base 15 → one new line (B); two lines added
// after base 30 (R).
let ps1 = edit(base, 30, 0, ["added 1", "added 2"]);
ps1 = edit(ps1, 14, 1, ["b new"]);
ps1 = edit(ps1, 9, 4, ["a 1", "a 2", "a 3", "a 4", "a 5"]);
ps1 = edit(ps1, 5, 0, block);
// PS2: the block edited at its lines 2, 6 and 9; base 10–15 all gone but
// B's line; R taken out again.
const reworked = block.map((l, i) => ([1, 5, 8].includes(i) ? `${l}!` : l));
let ps2 = edit(base, 9, 6, ["b new"]);
ps2 = edit(ps2, 5, 0, reworked);

let g: GitFixture;
let s1: Snapshot;
let s2: Snapshot;
beforeAll(async () => {
	g = createGitFixture([
		{ message: "base", files: { "a.txt": text(base) } },
		{ message: "ps1", files: { "a.txt": text(ps1) } },
		{ message: "ps2", files: { "a.txt": text(ps2) } },
	]);
	const [b0, h1, h2] = g.shas as [string, string, string];
	s1 = await buildSnapshot(g.path, b0, h1);
	s2 = await buildSnapshot(g.path, b0, h2);
});
afterAll(() => g.cleanup());

async function piecesOf(reviewed: (key: string, i: number) => boolean) {
	const states = new Map<string, StateEntry>();
	s1.files[0]?.clusters.forEach((c, i) => {
		if (reviewed(c.key, i)) states.set(c.key, { state: "reviewed" });
	});
	const since: SincePatchset = {
		number: 1,
		revision: s1.revision,
		mergeBase: s1.base,
		head: s1.head,
		startedAt: 0,
		since: null,
		shape: null,
		baseBranch: "main",
		interdiff: null,
		snapshot: s1,
		states,
		layouts: new Map(),
	};
	const target = { ...s2, baseBranch: "main" };
	const traced = await traceRereview(g.path, since, [], target);
	const { answer } = answerRereview(traced, since, [], target);
	const hunks = interdiffFileHunks(traced, s2, answer, 0);
	const lines = (p: SincePiece) => {
		const hunk = hunks.hunks[p.hunk];
		const run = [];
		for (const l of hunk?.lines.slice(p.line) ?? []) {
			if (l.kind === "context") break;
			run.push(`${l.kind === "add" ? "+" : "-"}${l.text}`);
		}
		return run;
	};
	/** The line marks the answer carried into a cluster (CAR-195). */
	const carriedInto = (key: string) =>
		answer.files[0]?.clusters.find((c) => c.key === key)?.lines;
	return { pieces: hunks.pieces ?? [], lines, answer, carriedInto };
}

const clusterOf = (start: number) => {
	const c = s2.files[0]?.clusters.find((c) => c.newStart === start);
	if (!c) throw new Error(`no cluster at ${start}`);
	return c;
};

describe("the since view's pieces (engine)", () => {
	it("a removal-only piece inside a PS2 cluster gets that cluster's key and the line it shows; its lines unchanged since reviewed ones carry as reviewed", async () => {
		const { pieces, lines, carriedInto } = await piecesOf(() => true);
		// PS2's cluster: base 10–15 removed, "b new" added (after the block: line 20).
		const merged = clusterOf(20);
		expect(merged).toMatchObject({
			removed: base.slice(9, 15),
			added: ["b new"],
		});
		const piece = pieces.find((p) => p.key === merged.key);
		expect(piece && lines(piece)).toEqual([
			"-a 1",
			"-a 2",
			"-a 3",
			"-a 4",
			"-a 5",
			"-base 14",
		]);
		expect(piece?.owns).toEqual([[4, 5]]);
		expect(piece?.kind).toBe("removed");
		// The rest is unchanged since lines reviewed in PS1: carried.
		expect(carriedInto(merged.key)).toEqual({
			reviewed: [
				[0, 4],
				[5, 7],
			],
		});
	});

	it("fails closed: the PS1 cluster those lines came from unreviewed, its lines carry nothing", async () => {
		// A (PS1's second cluster) unreviewed: base 10–13 it removed carry nothing.
		const { pieces, carriedInto } = await piecesOf((_, i) => i !== 1);
		const merged = clusterOf(20);
		const piece = pieces.find((p) => p.key === merged.key);
		expect(piece?.owns).toEqual([[4, 5]]);
		// base 15 (B removed it, reviewed), "b new" (B's line).
		expect(carriedInto(merged.key)).toEqual({ reviewed: [[5, 7]] });
	});

	it("lines PS1 added that PS2 takes out again are a reverted piece of their own", async () => {
		const { pieces, lines, answer } = await piecesOf(() => true);
		const revert = pieces.find((p) => p.owns === null);
		expect(revert && lines(revert)).toEqual(["-added 1", "-added 2"]);
		expect(revert).toMatchObject({ kind: "reverted", new: [] });
		// The answer lists every piece; to read counts pieces, not clusters:
		// the block's three, the merged cluster's removal, the revert.
		expect(answer.files[0]?.pieces).toEqual(pieces);
		expect(answer.toRead).toEqual({ files: 1, clusters: 5 });
	});

	it("a block edited in three places is one cluster in three pieces; its unchanged lines carry", async () => {
		const { pieces, carriedInto } = await piecesOf(() => true);
		const blockCluster = clusterOf(6);
		const own = pieces.filter((p) => p.key === blockCluster.key);
		expect(own).toHaveLength(3);
		expect(own.map((p) => p.owns)).toEqual([[[1, 2]], [[5, 6]], [[8, 9]]]);
		expect(carriedInto(blockCluster.key)).toEqual({
			reviewed: [
				[0, 1],
				[2, 5],
				[6, 8],
				[9, 10],
			],
		});
	});
});

describe("a base line removed next to a reverted line", () => {
	// PS1 edits lines 3 and 5; PS2 reverts 3 and edits 4 (keeping 5's edit):
	// PS2's one cluster removes base 4 and 5. Base 4 shows removed in the
	// since view next to the reverted line 3: it is PS2's cluster's.
	const lines = Array.from({ length: 10 }, (_, i) => `base ${i + 1}`);
	const at = (over: Record<number, string>) =>
		text(lines.map((l, i) => over[i + 1] ?? l));
	let r: GitFixture;
	let ps1: Snapshot;
	let ps2: Snapshot;
	beforeAll(async () => {
		r = createGitFixture([
			{ message: "base", files: { "b.txt": at({}) } },
			{ message: "ps1", files: { "b.txt": at({ 3: "edit 3", 5: "edit 5" }) } },
			{ message: "ps2", files: { "b.txt": at({ 4: "edit 4", 5: "edit 5" }) } },
		]);
		const [b0, h1, h2] = r.shas as [string, string, string];
		ps1 = await buildSnapshot(r.path, b0, h1);
		ps2 = await buildSnapshot(r.path, b0, h2);
	});
	afterAll(() => r.cleanup());

	it("is keyed to that cluster, so its pieces cover it and it can be completed", async () => {
		const states = new Map<string, StateEntry>(
			ps1.files[0]?.clusters.map((c) => [c.key, { state: "reviewed" }]) ?? [],
		);
		const since: SincePatchset = {
			number: 1,
			revision: ps1.revision,
			mergeBase: ps1.base,
			head: ps1.head,
			startedAt: 0,
			since: null,
			shape: null,
			baseBranch: "main",
			interdiff: null,
			snapshot: ps1,
			states,
			layouts: new Map(),
		};
		const target = { ...ps2, baseBranch: "main" };
		const traced = await traceRereview(r.path, since, [], target);
		const { answer } = answerRereview(traced, since, [], target);
		const hunks = interdiffFileHunks(traced, ps2, answer, 0);
		const k = ps2.files[0]?.clusters[0];
		expect(k).toMatchObject({
			removed: ["base 4", "base 5"],
			added: ["edit 4", "edit 5"],
		});
		const keyOf = (t: string, kind: string) =>
			hunks.hunks
				.flatMap((h) => h.lines)
				.find((l) => l.text === t && l.kind === kind)?.clusterKey;
		expect(keyOf("base 4", "del")).toBe(k?.key);
		expect(keyOf("edit 4", "add")).toBe(k?.key);
		// The reverted line's piece is the gone PS1 cluster's, on its own.
		expect(keyOf("edit 3", "del")).not.toBe(k?.key);
		// K's pieces own what they show; base 5 / edit 5, unchanged since a
		// reviewed line, carry: together, all of it.
		const carried = answer.files[0]?.clusters.find(
			(c) => c.key === k?.key,
		)?.lines;
		const owned = [
			...(hunks.pieces ?? [])
				.filter((p) => p.key === k?.key)
				.flatMap((p) => p.owns ?? []),
			...(carried?.reviewed ?? []),
		];
		const all = new Set<number>();
		for (const [s, e] of owned) for (let i = s; i < e; i++) all.add(i);
		expect([...all].sort()).toEqual([0, 1, 2, 3]);
	});
});

describe("identical text: a shown removed line is placed in the base by position", () => {
	// Base "", c, "" around d; PS1 adds two lines above and removes c and
	// the blank after it (unreviewed); PS2 removes the blank before c too.
	const base = ["l1", "l2", "", "c", "", "d", "e", "f", "g", "h", "i", "j"];
	const ps1 = [
		"l1",
		"top1",
		"top2",
		"l2",
		"",
		"d",
		"e",
		"f",
		"g",
		"h",
		"i",
		"j",
	];
	const ps2 = ["l1", "top1", "top2", "l2", "d", "e", "f", "g", "h", "i", "j"];
	let r: GitFixture;
	let a: Snapshot;
	let b: Snapshot;
	beforeAll(async () => {
		r = createGitFixture([
			{ message: "base", files: { "a.txt": text(base) } },
			{ message: "ps1", files: { "a.txt": text(ps1) } },
			{ message: "ps2", files: { "a.txt": text(ps2) } },
		]);
		const [b0, h1, h2] = r.shas as [string, string, string];
		a = await buildSnapshot(r.path, b0, h1);
		b = await buildSnapshot(r.path, b0, h2);
	});
	afterAll(() => r.cleanup());

	const piecesFor = async (states: Map<string, StateEntry>) => {
		const since: SincePatchset = {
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
			layouts: new Map(),
		};
		const target = { ...b, baseBranch: "main" };
		const traced = await traceRereview(r.path, since, [], target);
		const { answer } = answerRereview(traced, since, [], target);
		const pieces = interdiffFileHunks(traced, b, answer, 0).pieces ?? [];
		return Object.assign(pieces, {
			carriedInto: (key?: string) =>
				answer.files[0]?.clusters.find((c) => c.key === key)?.lines,
		});
	};

	it("the shown blank owns its own place, never the unshown, unvouched twin", async () => {
		const merged = b.files[0]?.clusters.find((c) => c.removed.length === 3);
		expect(merged?.removed).toEqual(["", "c", ""]);
		const pieces = await piecesFor(new Map());
		const own = pieces.find((p) => p.key === merged?.key);
		// Base line 3 (index 0) is what the since view shows; base 5 (index 2)
		// is unshown, unchanged since an unreviewed PS1 removal.
		expect(own?.owns).toEqual([[0, 1]]);
	});

	it("a file the engine has no placement map for: its removed lines are none of a cluster's (never read as base numbers)", async () => {
		const since: SincePatchset = {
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
			states: new Map(),
			layouts: new Map(),
		};
		const target = { ...b, baseBranch: "main" };
		const traced = await traceRereview(r.path, since, [], target);
		const { answer } = answerRereview(traced, since, [], target);
		// As an old cache entry would be: no baseLine at all.
		const { baseLine: _, ...keys } = traced.lineKeys;
		const stale = { ...traced, lineKeys: keys };
		const merged = b.files[0]?.clusters.find((c) => c.removed.length === 3);
		const pieces = interdiffFileHunks(stale, b, answer, 0).pieces ?? [];
		const own = pieces.filter((p) => p.key === merged?.key && p.owns);
		// Those lines stay to read in the full diff (principle 2).
		expect(own).toEqual([]);
	});

	it("PS1's removal crossed off carries as crossed off; reviewed, as reviewed", async () => {
		const states = new Map<string, StateEntry>(
			a.files[0]?.clusters.map((c) => [c.key, { state: "crossed-off" }]) ?? [],
		);
		const merged = b.files[0]?.clusters.find((c) => c.removed.length === 3);
		const crossed = await piecesFor(states);
		expect(crossed.find((p) => p.key === merged?.key)?.owns).toEqual([[0, 1]]);
		expect(crossed.carriedInto(merged?.key)).toEqual({ crossed: [[1, 3]] });
		const reviewed = new Map<string, StateEntry>(
			a.files[0]?.clusters.map((c) => [c.key, { state: "reviewed" }]) ?? [],
		);
		const all = await piecesFor(reviewed);
		expect(all.find((p) => p.key === merged?.key)?.owns).toEqual([[0, 1]]);
		expect(all.carriedInto(merged?.key)).toEqual({ reviewed: [[1, 3]] });
	});
});

describe("a file the since patch set didn't touch", () => {
	const lines = Array.from({ length: 8 }, (_, i) => `b ${i + 1}`);
	let r: GitFixture;
	let a: Snapshot;
	let b: Snapshot;
	beforeAll(async () => {
		r = createGitFixture([
			{ message: "base", files: { "a.txt": "one\n", "b.txt": text(lines) } },
			{ message: "ps1", files: { "a.txt": "one!\n" } },
			{
				message: "ps2",
				files: {
					"b.txt": text(lines.map((l, i) => (i === 3 ? "b four" : l))),
				},
			},
		]);
		const [b0, h1, h2] = r.shas as [string, string, string];
		a = await buildSnapshot(r.path, b0, h1);
		b = await buildSnapshot(r.path, b0, h2);
	});
	afterAll(() => r.cleanup());

	it("its old side is the base: a shown removed line is the cluster's own (the identity map)", async () => {
		const since: SincePatchset = {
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
			states: new Map(),
			layouts: new Map(),
		};
		const target = { ...b, baseBranch: "main" };
		const traced = await traceRereview(r.path, since, [], target);
		const { answer } = answerRereview(traced, since, [], target);
		const index = b.files.findIndex((f) => f.path === "b.txt");
		const k = b.files[index]?.clusters[0];
		expect(k).toMatchObject({ removed: ["b 4"], added: ["b four"] });
		const pieces = interdiffFileHunks(traced, b, answer, index).pieces ?? [];
		expect(pieces.find((p) => p.key === k?.key)?.owns).toEqual([[0, 2]]);
	});
});

describe("a Markdown file's since view: pieces cut at its blocks (CAR-167)", () => {
	// PS1 adds a list; PS2 edits two adjacent items of it. The same text as
	// .md and .txt: only the Markdown file's pieces are cut at its items.
	const ps1 = ["# Title", "", "- one", "- two", "- three", "", "end"];
	const ps2 = ["# Title", "", "- one!", "- two!", "- three", "", "end"];
	const baseText = text(["# Title", "", "end"]);
	let r: GitFixture;
	let a: Snapshot;
	let b: Snapshot;
	beforeAll(async () => {
		r = createGitFixture([
			{ message: "base", files: { "list.md": baseText, "list.txt": baseText } },
			{
				message: "ps1",
				files: { "list.md": text(ps1), "list.txt": text(ps1) },
			},
			{
				message: "ps2",
				files: { "list.md": text(ps2), "list.txt": text(ps2) },
			},
		]);
		const [b0, h1, h2] = r.shas as [string, string, string];
		a = await buildSnapshot(r.path, b0, h1);
		b = await buildSnapshot(r.path, b0, h2);
	});
	afterAll(() => r.cleanup());

	async function sinceOf(path: string) {
		const since: SincePatchset = {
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
			states: new Map(),
			layouts: new Map(),
		};
		const target = { ...b, baseBranch: "main" };
		const traced = await traceRereview(r.path, since, [], target);
		const { answer } = answerRereview(traced, since, [], target);
		const index = b.files.findIndex((f) => f.path === path);
		const hunks = interdiffFileHunks(traced, b, answer, index);
		/** Each piece's lines, as its run in the hunk shows them. */
		const shown = (hunks.pieces ?? []).map((p) => {
			const lines = hunks.hunks[p.hunk]?.lines ?? [];
			const first = lines[p.line];
			const out: string[] = [];
			for (const l of lines.slice(p.line)) {
				if (
					l.kind === "context" ||
					l.clusterKey !== first?.clusterKey ||
					l.blockPiece !== first?.blockPiece
				) {
					break;
				}
				out.push(`${l.kind === "add" ? "+" : "-"}${l.text}`);
			}
			return out;
		});
		return { entry: answer.files[index], hunks, shown };
	}

	it("a .md file's since answer has no piece across two list items, and says so", async () => {
		const { entry, hunks, shown } = await sinceOf("list.md");
		expect(entry?.markdownBlocks).toBe(true);
		expect(hunks.markdownBlocks).toBe(true);
		expect(entry?.pieces).toEqual(hunks.pieces);
		// Each removal is keyed by the addition of its block group (CAR-318):
		// "- two" sits by "- two!", the second item's cluster's (the full
		// diff cut it), not cut off the first item's on its own.
		// "- three" and its blank line: unreviewed on PS1 and unchanged
		// since, no piece here (CAR-444: the full diff's to read).
		expect(shown).toEqual([
			["-- one", "+- one!"],
			["-- two", "+- two!"],
		]);
		const [one, two] = hunks.pieces ?? [];
		expect(two?.key).not.toBe(one?.key);
		expect(two?.owns).not.toBeNull();
		expect(two?.kind).toBeUndefined();
	});

	it("parses each side of a .md once for the answer and every since request, not per request (CAR-318)", async () => {
		const since: SincePatchset = {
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
			states: new Map(),
			layouts: new Map(),
		};
		const target = { ...b, baseBranch: "main" };
		const traced = await traceRereview(r.path, since, [], target);
		const file =
			traced.interdiff.status === "available"
				? traced.interdiff.files.find((f) => f.path === "list.md")
				: undefined;
		expect(file?.markdown).toBe(true);
		const parse = vi.mocked(markdownBlocks);
		parse.mockClear();
		const { answer } = answerRereview(traced, since, [], target);
		const index = b.files.findIndex((f) => f.path === "list.md");
		for (let i = 0; i < 3; i++) interdiffFileHunks(traced, b, answer, index);
		const of = (lines: readonly string[] | undefined) =>
			parse.mock.calls.filter(([arg]) => arg === lines).length;
		expect(of(file?.oldLines)).toBe(1);
		expect(of(file?.newLines)).toBe(1);
	});

	it("a .txt file with the same text isn't cut", async () => {
		const { entry, hunks, shown } = await sinceOf("list.txt");
		expect(entry?.markdownBlocks).toBeUndefined();
		expect(hunks.markdownBlocks).toBeUndefined();
		expect(shown).toEqual([["-- one", "-- two", "+- one!", "+- two!"]]);
	});
});

describe("a Markdown file's since view counts its changed paragraphs' lines, as the same text as .txt does (CAR-556)", () => {
	// Every third paragraph edited by PS1, all of it reviewed there; PS2
	// edits those paragraphs again. The since view's units are what every
	// count reads (progress bar, file header, tree row: sinceUnits), in
	// Rendered and Text alike: each paragraph's old and new line.
	const paras = (edit: string) =>
		Array.from({ length: 12 }, (_, i) =>
			edit && i % 3 === 0 ? `Para ${i + 1} ${edit}.` : `Para ${i + 1} stays.`,
		);
	const doc = (edit: string) => `# Long\n\n${paras(edit).join("\n\n")}\n`;
	let r: GitFixture;
	let a: Snapshot;
	let b: Snapshot;
	beforeAll(async () => {
		r = createGitFixture([
			{ message: "base", files: { "d.md": doc(""), "d.txt": doc("") } },
			{
				message: "ps1",
				files: { "d.md": doc("edited"), "d.txt": doc("edited") },
			},
			{
				message: "ps2",
				files: { "d.md": doc("edited again"), "d.txt": doc("edited again") },
			},
		]);
		const [b0, h1, h2] = r.shas as [string, string, string];
		a = await buildSnapshot(r.path, b0, h1);
		b = await buildSnapshot(r.path, b0, h2);
	});
	afterAll(() => r.cleanup());

	async function answerOf() {
		const states = new Map<string, StateEntry>();
		for (const f of a.files) {
			for (const c of f.clusters) states.set(c.key, { state: "reviewed" });
		}
		const since: SincePatchset = {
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
			layouts: new Map(),
		};
		const target = { ...b, baseBranch: "main" };
		const traced = await traceRereview(r.path, since, [], target);
		return answerRereview(traced, since, [], target).answer;
	}

	it("each paragraph changed since is two lines to read in the .md, as in the .txt; marking one's block moves the lines", async () => {
		const answer = await answerOf();
		const md = answer.files.find((f) => f.path === "d.md");
		const txt = answer.files.find((f) => f.path === "d.txt");
		expect(md?.markdownBlocks).toBe(true);
		expect(txt?.markdownBlocks).toBeUndefined();
		// The head's clusters, none marked on it yet.
		const views = new Map<number, ClusterView[]>(
			b.files.map((f, i) => [
				i,
				f.clusters.map((c) => ({ ...c, state: "unreviewed" as const })),
			]),
		);
		const linesOf = (
			file: typeof md,
			marks: SinceMark[] | undefined = undefined,
		) =>
			sinceProgress(
				sinceUnits(
					file ? [file] : [],
					answer.from,
					(i) => views.get(i) ?? [],
					marks,
				),
			).lines;
		// Four paragraphs, each its old line and its new one.
		expect(linesOf(md)).toEqual({ total: 8, reviewed: 0, crossedOff: 0 });
		expect(linesOf(txt)).toEqual(linesOf(md));

		// A tick on the first paragraph's block: the piece's own line on its
		// cluster, the compared patch set's line on the file's since mark.
		const piece = md?.pieces?.[0] as SincePiece;
		const index = md?.index as number;
		const cluster = views
			.get(index)
			?.find((c) => c.key === piece.key) as ClusterView;
		const changes = sincePieceChanges(
			cluster,
			piece,
			undefined,
			answer.from,
			"d.md",
		);
		const marks: SinceMark[] = [];
		for (const ch of changes) {
			if (ch.sinceMark) {
				marks.push(ch.sinceMark);
				continue;
			}
			views.set(
				index,
				(views.get(index) ?? []).map((c) =>
					c.key === ch.key
						? {
								...c,
								state: ch.state,
								...(ch.reviewedLines
									? { reviewedLines: ch.reviewedLines }
									: {}),
							}
						: c,
				),
			);
		}
		expect(linesOf(md, marks)).toEqual({
			total: 8,
			reviewed: 2,
			crossedOff: 0,
		});
	});
});

describe("a Markdown file only the compared patch set changed (CAR-269)", () => {
	// PS1 adds gone.md and edits back.md; PS2 drops gone.md and puts
	// back.md back to the base: neither is in PS2's diff, both are gone
	// files of the since view, and Rendered is offered for each.
	const baseBack = text(["# Back", "", "- one", "- two", "", "end"]);
	let r: GitFixture;
	let a: Snapshot;
	let b: Snapshot;
	beforeAll(async () => {
		r = createGitFixture([
			{ message: "base", files: { "back.md": baseBack, "keep.txt": "k\n" } },
			{
				message: "ps1",
				files: {
					"gone.md": text(["# Gone", "", "- a", "- b", "", "para"]),
					"back.md": text(["# Back", "", "- one!", "- two", "", "end"]),
					"keep.txt": "k1\n",
				},
			},
			{
				message: "ps2",
				files: { "back.md": baseBack, "keep.txt": "k2\n" },
				delete: ["gone.md"],
			},
		]);
		const [b0, h1, h2] = r.shas as [string, string, string];
		a = await buildSnapshot(r.path, b0, h1);
		b = await buildSnapshot(r.path, b0, h2);
	});
	afterAll(() => r.cleanup());

	it("flags each gone .md file's since answer, its pieces cut at its blocks", async () => {
		const since: SincePatchset = {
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
			states: new Map(),
			layouts: new Map(),
		};
		const target = { ...b, baseBranch: "main" };
		const traced = await traceRereview(r.path, since, [], target);
		const { answer } = answerRereview(traced, since, [], target);
		for (const path of ["gone.md", "back.md"]) {
			expect(b.files.some((f) => f.path === path)).toBe(false);
			const entry = answer.files.find((f) => f.path === path);
			expect(entry?.markdownBlocks, path).toBe(true);
			const hunks = interdiffFileHunks(
				traced,
				b,
				answer,
				entry?.index as number,
			);
			expect(hunks.markdownBlocks, path).toBe(true);
			expect(entry?.pieces).toEqual(hunks.pieces);
		}
		// gone.md: one piece per block (heading, two items, paragraph).
		const gone = answer.files.find((f) => f.path === "gone.md");
		expect(gone?.pieces?.length).toBe(4);
	});
});

describe("a Markdown since view whose patch sets the full diff cut differently (CAR-167)", () => {
	// A list of three items; each patch set edits items one and two.
	const list = (mark: string) => [
		"# Title",
		"",
		`- one${mark}`,
		`- two${mark}`,
		"- three",
		"",
	];
	// Enough unchanged text that git pairs a rename.
	const filler = Array.from(
		{ length: 30 },
		(_, i) => `Line ${i} of a paragraph long enough to keep the rename.`,
	);
	// Over the cap with few lines: one long line per paragraph.
	const para = `${"x".repeat(999)}\n\n`;
	const pad = para.repeat(Math.ceil(MARKDOWN_CUT_MAX_BYTES / para.length));
	const doc = (mark: string, tail: string) =>
		`${text([...list(mark), ...filler])}\n${tail}`;
	let r: GitFixture;
	let a: Snapshot;
	let b: Snapshot;
	beforeAll(async () => {
		r = createGitFixture([
			{
				message: "base",
				files: {
					"notes.txt": doc("", ""),
					"half.md": doc("", ""),
					"big.md": doc("", pad),
					"big.txt": doc("", pad),
				},
			},
			{
				message: "ps1",
				files: {
					// Not Markdown on PS1: its full diff isn't cut.
					"notes.txt": doc("!", ""),
					// Over the cap on PS1 only.
					"half.md": doc("!", pad),
					// Over the cap on both; and the same text, not Markdown.
					"big.md": doc("!", pad),
					"big.txt": doc("!", pad),
				},
			},
			{
				message: "ps2",
				rename: { "notes.txt": "notes.md" },
				files: {
					"notes.md": doc("?", ""),
					"half.md": doc("?", ""),
					"big.md": doc("?", pad),
					"big.txt": doc("?", pad),
				},
			},
		]);
		const [b0, h1, h2] = r.shas as [string, string, string];
		a = await buildSnapshot(r.path, b0, h1);
		b = await buildSnapshot(r.path, b0, h2);
	});
	afterAll(() => r.cleanup());

	async function sinceOf(path: string) {
		const since: SincePatchset = {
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
			states: new Map(),
			layouts: new Map(),
		};
		const target = { ...b, baseBranch: "main" };
		const traced = await traceRereview(r.path, since, [], target);
		const { answer } = answerRereview(traced, since, [], target);
		const index = b.files.findIndex((f) => f.path === path);
		expect(index).toBeGreaterThanOrEqual(0);
		const hunks = interdiffFileHunks(traced, b, answer, index);
		return { entry: answer.files[index], hunks };
	}

	/** Every changed line, on both sides, is in exactly one piece; returns how many. */
	const coveredOnce = (hunks: Awaited<ReturnType<typeof sinceOf>>["hunks"]) => {
		const pieces = hunks.pieces ?? [];
		const inRanges = (ranges: [number, number][], n: number) =>
			ranges.some(([f, t]) => f <= n && n < t);
		let changed = 0;
		for (const hunk of hunks.hunks) {
			for (const l of hunk.lines) {
				if (l.kind === "context") continue;
				changed++;
				const holders = pieces.filter((p) =>
					l.kind === "del"
						? inRanges(p.old, l.oldNo as number)
						: inRanges(p.new, l.newNo as number),
				);
				expect(holders, `${l.kind} ${l.text}`).toHaveLength(1);
			}
		}
		const size = (ranges: [number, number][]) =>
			ranges.reduce((n, [f, t]) => n + t - f, 0);
		expect(pieces.reduce((n, p) => n + size(p.old) + size(p.new), 0)).toBe(
			changed,
		);
		return changed;
	};
	const runsOf = (hunks: Awaited<ReturnType<typeof sinceOf>>["hunks"]) =>
		hunks.hunks.flatMap((h) =>
			lineRuns(h.lines)
				.filter((run) => run.change)
				.map((run) =>
					run.lines.map((l) => `${l.kind === "add" ? "+" : "-"}${l.text}`),
				),
		);

	it("renamed from .txt since the compared patch set: cut, every changed line in exactly one piece", async () => {
		const { entry, hunks } = await sinceOf("notes.md");
		expect(entry?.markdownBlocks).toBe(true);
		expect(hunks.markdownBlocks).toBe(true);
		expect(coveredOnce(hunks)).toBe(4);
		// No piece spans the two items.
		for (const run of runsOf(hunks)) {
			expect(
				run.some((l) => l.includes("one")) &&
					run.some((l) => l.includes("two")),
			).toBe(false);
		}
	});

	it("over the cap on the compared patch set only: not cut, no flag, every changed line in exactly one piece", async () => {
		const { entry, hunks } = await sinceOf("half.md");
		expect(entry?.markdownBlocks).toBeUndefined();
		expect(hunks.markdownBlocks).toBeUndefined();
		expect(coveredOnce(hunks)).toBeGreaterThan(4);
	});

	it("over the cap on both: runs as before, no flag on the file or its hunks", async () => {
		const { entry, hunks } = await sinceOf("big.md");
		expect(entry?.markdownBlocks).toBeUndefined();
		expect(hunks.markdownBlocks).toBeUndefined();
		expect(coveredOnce(hunks)).toBe(4);
		expect(
			hunks.hunks.every((h) =>
				h.lines.every((l) => l.blockPiece === undefined),
			),
		).toBe(true);
		// Exactly as the same text that isn't Markdown (CAR-318): the same
		// runs, the same pieces.
		const txt = await sinceOf("big.txt");
		expect(runsOf(hunks)).toEqual(runsOf(txt.hunks));
		expect(hunks.pieces?.map(({ key: _, ...p }) => p)).toEqual(
			txt.hunks.pieces?.map(({ key: _, ...p }) => p),
		);
		expect(runsOf(hunks).length).toBeGreaterThan(0);
	});
});

describe("since pieces judged on the interdiff (CAR-218)", () => {
	const head = Array.from({ length: 12 }, (_, i) => `head ${i + 1}`);
	const tail = Array.from({ length: 12 }, (_, i) => `tail ${i + 1}`);
	// PS1 adds a block; PS2 only wraps it one level deeper. The blank line
	// inside reads the same at both depths: an unchanged line between the
	// interdiff's two git hunks, so one display hunk spans both.
	const block = ["if (ready) {", "  start();", "", "  finish();", "}"];
	const deeper = block.map((l) => (l === "" ? l : `  ${l}`));
	// Elsewhere, PS1 changes a base line for real; PS2 instead only
	// re-indents it: whitespace-only against the base, a real edit since.
	const base = [...head, "load();", ...tail];
	const ps1 = [...head, "unload();", ...block, ...tail];
	const ps2 = [...head, "  load();", ...deeper, ...tail];
	let r: GitFixture;
	let a: Snapshot;
	let b: Snapshot;
	beforeAll(async () => {
		r = createGitFixture([
			{ message: "base", files: { "a.ts": text(base) } },
			{ message: "ps1", files: { "a.ts": text(ps1) } },
			{ message: "ps2", files: { "a.ts": text(ps2) } },
		]);
		const [b0, h1, h2] = r.shas as [string, string, string];
		a = await buildSnapshot(r.path, b0, h1);
		b = await buildSnapshot(r.path, b0, h2);
	});
	afterAll(() => r.cleanup());

	const since = async (state: "reviewed" | "crossed-off" | null) => {
		const states = new Map<string, StateEntry>(
			state === null
				? []
				: (a.files[0]?.clusters.map((c) => [c.key, { state }]) ?? []),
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
			layouts: new Map(),
		};
		const target = { ...b, baseBranch: "main" };
		const traced = await traceRereview(r.path, ps, [], target);
		const { answer } = answerRereview(traced, ps, [], target);
		const hunks = interdiffFileHunks(
			traced,
			b,
			answer,
			0,
			effectiveMarksOf(a, states),
		);
		const linesOf = (p: SincePiece) => {
			const out: DiffLine[] = [];
			const all = hunks.hunks[p.hunk]?.lines ?? [];
			const n = p.line + size(p.old) + size(p.new);
			for (const l of all.slice(p.line, n)) out.push(l);
			return out;
		};
		const pieces = hunks.pieces ?? [];
		return { hunks, pieces, linesOf, answer };
	};
	const textsOf = (lines: DiffLine[]) =>
		lines.map((l) => `${l.kind === "add" ? "+" : "-"}${l.text}`);

	it("a re-indent since the last review is whitespace-only", async () => {
		for (const state of ["reviewed", "crossed-off"] as const) {
			const { pieces, linesOf, answer } = await since(state);
			const reindent = pieces.filter((p) =>
				linesOf(p).some((l) => l.text.includes("start();")),
			);
			expect(reindent.length).toBeGreaterThan(0);
			const blockLines = pieces
				.filter((p) =>
					linesOf(p).every(
						(l) => block.includes(l.text) || deeper.includes(l.text),
					),
				)
				.flatMap(linesOf);
			// Every changed line of the block, both depths, in a flagged piece;
			// the blank line inside stays unchanged.
			expect(textsOf(blockLines).sort()).toEqual(
				[...block, ...deeper]
					.filter((l) => l !== "")
					.map((l) => (block.includes(l) ? `-${l}` : `+${l}`))
					.sort(),
			);
			for (const p of pieces) {
				if (linesOf(p).some((l) => l.text.includes("load();"))) continue;
				expect(p.whitespaceOnly, `${state} ${textsOf(linesOf(p))}`).toBe(true);
			}
			// The answer's pieces are the page's.
			expect(answer.files[0]?.pieces).toEqual(pieces);
		}
	});

	it("an unread re-indent still counts", async () => {
		const { pieces } = await since(null);
		expect(pieces.length).toBeGreaterThan(0);
		expect(pieces.filter((p) => p.whitespaceOnly)).toEqual([]);
	});

	it("a real edit since counts though its cluster is whitespace-only against the base", async () => {
		const cluster = b.files[0]?.clusters.find((c) =>
			c.added.includes("  load();"),
		);
		expect(cluster?.whitespaceOnly).toBe(true);
		const { pieces, linesOf } = await since("reviewed");
		const edit = pieces.filter((p) =>
			linesOf(p).some((l) => l.text.includes("load();")),
		);
		expect(edit.flatMap((p) => textsOf(linesOf(p)))).toEqual([
			"-unload();",
			"+  load();",
		]);
		for (const p of edit) expect(p.whitespaceOnly).toBeUndefined();
	});
});

/**
 * The since view's hunks of one file as the page gets them (JSON: nothing
 * shares an array) against the view's rows (hunkView, with the pieces'
 * first lines as HunkRows passes them): every changed line in exactly one
 * piece; every piece's first line starts a run of the view, the switch off
 * and on (so every piece has its controls); a whitespace-only piece's lines
 * all `~` rows; and, where the file's pieces are cut at whitespace runs
 * (`cut`: something of it marked at PS1), each piece all `~` or none.
 */
function expectAgree(hunks: FileHunks, cut: boolean, label: string) {
	const page = JSON.parse(JSON.stringify(hunks)) as FileHunks;
	const pieces = page.pieces ?? [];
	let flagged = 0;
	let wsRows = 0;
	page.hunks.forEach((hk, h) => {
		const mine = pieces.filter((p) => p.hunk === h);
		const starts = new Set(mine.map((p) => hk.lines[p.line] as DiffLine));
		const tilde = new Set<DiffLine>();
		for (const on of [false, true]) {
			const view = hunkView(hk.lines, on, starts);
			const firsts = new Set(view.runs.map((r) => r.lines[0]));
			for (const p of mine) {
				expect(firsts.has(hk.lines[p.line]), `${label} ${h}:${p.line}`).toBe(
					true,
				);
			}
			if (!on) continue;
			for (const run of view.runs) {
				for (const row of run.rows) {
					if (row.kind !== "ws") continue;
					if (row.del) tilde.add(row.del);
					if (row.add) tilde.add(row.add);
				}
			}
		}
		wsRows += tilde.size;
		const covered = new Set<number>();
		for (const p of mine) {
			const n = size(p.old) + size(p.new);
			const lines = hk.lines.slice(p.line, p.line + n);
			for (let k = p.line; k < p.line + n; k++) {
				expect(covered.has(k)).toBe(false);
				covered.add(k);
			}
			const rows = lines.map((l) => tilde.has(l));
			if (cut) {
				expect(new Set(rows).size, `${label} ${h}:${p.line}`).toBe(1);
			}
			if (p.whitespaceOnly) {
				expect(rows.every(Boolean), `${label} ${h}:${p.line}`).toBe(true);
				flagged++;
			}
		}
		hk.lines.forEach((l, k) => {
			if (l.kind !== "context") expect(covered.has(k)).toBe(true);
		});
	});
	return { flagged, wsRows };
}

/** The since view from PS1 (`a`, marked by `states`) to PS2 (`b`). */
async function sinceView(
	repo: string,
	a: Snapshot,
	b: Snapshot,
	states: Map<string, StateEntry>,
) {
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
		layouts: new Map(),
	};
	const target = { ...b, baseBranch: "main" };
	const traced = await traceRereview(repo, ps, [], target);
	const { answer, sources } = answerRereview(traced, ps, [], target);
	return {
		traced,
		answer,
		sources,
		hunks: (index: number) =>
			interdiffFileHunks(traced, b, answer, index, sources),
	};
}

const allReviewed = (s: Snapshot) =>
	new Map<string, StateEntry>(
		s.files.flatMap((f) =>
			f.clusters.map((c) => [c.key, { state: "reviewed" }] as const),
		),
	);

describe("since pieces and the view's `~` rows agree (CAR-218)", () => {
	let seed = 4218;
	const rand = (k: number) => {
		seed = (seed * 1103515245 + 12345) & 0x7fffffff;
		return (seed >>> 16) % k;
	};
	const words = ["<div>", "</div>", "}", "a();", "if (x) {", "", "b"];
	const pad = ["", "  ", "\t"];
	const line = () => `${pad[rand(pad.length)]}${words[rand(words.length)]}`;
	const indent = (l: string) => (l === "" ? l : `  ${l}`);
	const edit = (old: string[]) =>
		old.flatMap((l) => {
			const r = rand(8);
			if (r === 0) return [];
			if (r === 1) return [line()];
			if (r === 2) return [l, line()];
			if (r < 5) return [indent(l)];
			return [l];
		});
	const FILES = 24;
	const names = Array.from({ length: FILES }, (_, i) => `f${i}.txt`);
	const bases = names.map(() => Array.from({ length: 6 + rand(24) }, line));
	const ps1s = bases.map(edit);
	const ps2s = ps1s.map(edit);
	const files = (texts: string[][]) =>
		Object.fromEntries(names.map((n, i) => [n, text(texts[i] as string[])]));
	let r: GitFixture;
	let a: Snapshot;
	let b: Snapshot;
	beforeAll(async () => {
		r = createGitFixture([
			{ message: "base", files: files(bases) },
			{ message: "ps1", files: files(ps1s) },
			{ message: "ps2", files: files(ps2s) },
		]);
		const [b0, h1, h2] = r.shas as [string, string, string];
		a = await buildSnapshot(r.path, b0, h1);
		b = await buildSnapshot(r.path, b0, h2);
	});
	afterAll(() => r.cleanup());

	it("every piece starts a view run; every whitespace-only piece's lines are `~` rows; nothing marked, only re-indents of lines PS1 left alone or whitespace-only against the base are", async () => {
		let flagged = 0;
		let wsRows = 0;
		let leftAlone = 0;
		let quietSince = 0;
		for (const marked of [true, false]) {
			const view = await sinceView(
				r.path,
				a,
				b,
				marked ? allReviewed(a) : new Map(),
			);
			for (const f of view.answer.files) {
				// Marked: every file PS1 added a line to is cut.
				const cut =
					marked &&
					Object.keys(view.traced.lineKeys.old[f.path] ?? {}).length > 0;
				const hunks = view.hunks(f.index);
				const seen = expectAgree(hunks, cut, f.path);
				if (!marked) {
					// Each line of a flagged piece is whitespace only against
					// the base, as the full diff reads it (CAR-319): its new
					// side (itself, or a removed line's added twin) is in a
					// whitespace-only cluster of PS2; or it stands for a
					// removed line no cluster of PS1 added (itself, or an
					// added line's twin).
					const addedThen = view.traced.lineKeys.old[f.path] ?? {};
					const quiet = new Set(
						(b.files.find((x) => x.path === f.path)?.clusters ?? []).flatMap(
							(c) =>
								c.kind === "lines" && c.whitespaceOnly
									? Array.from({ length: c.newCount }, (_, i) => c.newStart + i)
									: [],
						),
					);
					for (const p of hunks.pieces ?? []) {
						if (!p.whitespaceOnly) continue;
						const all = hunks.hunks[p.hunk]?.lines ?? [];
						const twins = matchDisplayHunk(all);
						const n = size(p.old) + size(p.new);
						let alone = true;
						for (const l of all.slice(p.line, p.line + n)) {
							const young = l.kind === "del" ? twins.get(l) : l;
							if (young?.kind === "add" && quiet.has(young.newNo as number)) {
								alone = false;
								continue;
							}
							const old = l.kind === "add" ? twins.get(l) : l;
							expect(old?.kind, f.path).toBe("del");
							expect(addedThen[old?.oldNo as number], f.path).toBeUndefined();
						}
						if (alone) leftAlone++;
						else quietSince++;
					}
				}
				flagged += seen.flagged;
				wsRows += seen.wsRows;
			}
		}
		expect(wsRows).toBeGreaterThan(0);
		expect(flagged).toBeGreaterThan(0);
		expect(leftAlone).toBeGreaterThan(0);
		expect(quietSince).toBeGreaterThan(0);
	});
});

describe("a Markdown file's since view: the block cut, then the whitespace cut (CAR-167, CAR-218)", () => {
	// Random Markdown files: list items, headings, table rows, paragraphs;
	// each patch set edits, inserts, deletes and re-indents lines. The
	// since view cuts each run at the blocks, then at whitespace-only runs:
	// every changed line in one piece, every piece a run of the view with
	// its box, each all `~` rows or none, and no piece across two blocks.
	let seed = 167218;
	const rand = (k: number) => {
		seed = (seed * 1103515245 + 12345) & 0x7fffffff;
		return (seed >>> 16) % k;
	};
	const words = ["- one", "- two", "# Head", "| a | b |", "", "Some text."];
	const pad = ["", " ", "  "];
	const line = () => `${words[rand(words.length)]}${pad[rand(pad.length)]}`;
	const respace = (l: string) => (l === "" ? l : `${l.trimEnd()} `);
	const edit = (old: string[]) =>
		old.flatMap((l) => {
			const r = rand(8);
			if (r === 0) return [];
			if (r === 1) return [line()];
			if (r === 2) return [l, line()];
			if (r < 5) return [respace(l)];
			return [l];
		});
	const FILES = 16;
	const names = Array.from({ length: FILES }, (_, i) => `d${i}.md`);
	const bases = names.map(() => Array.from({ length: 6 + rand(24) }, line));
	const ps1s = bases.map(edit);
	const ps2s = ps1s.map(edit);
	const files = (texts: string[][]) =>
		Object.fromEntries(names.map((n, i) => [n, text(texts[i] as string[])]));
	let r: GitFixture;
	let a: Snapshot;
	let b: Snapshot;
	beforeAll(async () => {
		r = createGitFixture([
			{ message: "base", files: files(bases) },
			{ message: "ps1", files: files(ps1s) },
			{ message: "ps2", files: files(ps2s) },
		]);
		const [b0, h1, h2] = r.shas as [string, string, string];
		a = await buildSnapshot(r.path, b0, h1);
		b = await buildSnapshot(r.path, b0, h2);
	});
	afterAll(() => r.cleanup());

	it("pieces and the view's rows agree, and no piece spans two blocks", async () => {
		let flagged = 0;
		let cutAtBlocks = 0;
		const view = await sinceView(r.path, a, b, allReviewed(a));
		for (const f of view.answer.files) {
			const cut =
				Object.keys(view.traced.lineKeys.old[f.path] ?? {}).length > 0;
			const hunks = view.hunks(f.index);
			expect(hunks.markdownBlocks, f.path).toBe(true);
			flagged += expectAgree(hunks, cut, f.path).flagged;
			for (const p of hunks.pieces ?? []) {
				const lines = (hunks.hunks[p.hunk]?.lines ?? []).slice(
					p.line,
					p.line + size(p.old) + size(p.new),
				);
				// One block group: one run of lineRuns, one blockPiece.
				expect(lineRuns(lines), f.path).toHaveLength(1);
				if (lines[0]?.blockPiece !== undefined) cutAtBlocks++;
			}
		}
		expect(flagged).toBeGreaterThan(0);
		expect(cutAtBlocks).toBeGreaterThan(0);
	});
});

describe("a Markdown since run cut at its blocks, then one block group at whitespace runs (CAR-167, CAR-218)", () => {
	// PS1 adds a list to a .txt file (not cut at blocks: one cluster over
	// its items, marked); PS2 renames it to .md, edits items one and two,
	// and only re-indents item two's continuation. The interdiff's removals
	// are that one cluster's lines: one run over two items. The block cut
	// parts the items, then the whitespace cut parts item two's group, its
	// edited line from its re-indented one.
	const intro = ["# Title", "", "Intro one.", "Intro two.", "Intro three."];
	const list = (one: string, two: string, more: string) => [
		...intro,
		"",
		one,
		two,
		more,
		"- three",
		"",
		"end",
	];
	let r: GitFixture;
	let a: Snapshot;
	let b: Snapshot;
	beforeAll(async () => {
		r = createGitFixture([
			{ message: "base", files: { "doc.txt": text([...intro, "", "end"]) } },
			{
				message: "ps1",
				files: { "doc.txt": text(list("- one", "- two", "  more two")) },
			},
			{
				message: "ps2",
				rename: { "doc.txt": "doc.md" },
				files: { "doc.md": text(list("- one!", "- two!", "    more two")) },
			},
		]);
		const [b0, h1, h2] = r.shas as [string, string, string];
		a = await buildSnapshot(r.path, b0, h1);
		b = await buildSnapshot(r.path, b0, h2);
	});
	afterAll(() => r.cleanup());

	it("applies both cuts: every changed line in one piece, each all `~` or none", async () => {
		const view = await sinceView(r.path, a, b, allReviewed(a));
		const hunks = view.hunks(b.files.findIndex((f) => f.path === "doc.md"));
		expect(hunks.markdownBlocks).toBe(true);
		expectAgree(hunks, true, "doc.md");
		const pieces = (hunks.pieces ?? []).map((p) => {
			const lines = (hunks.hunks[p.hunk]?.lines ?? []).slice(
				p.line,
				p.line + size(p.old) + size(p.new),
			);
			return {
				texts: lines.map((l) => `${l.kind === "add" ? "+" : "-"}${l.text}`),
				key: p.key,
				block: lines[0]?.blockPiece,
				ws: p.whitespaceOnly === true,
			};
		});
		const of = (t: string) => pieces.find((p) => p.texts.includes(t));
		const one = of("-- one");
		const two = of("-- two");
		const more = of("-  more two");
		// One interdiff cluster over both items, cut at the blocks; item
		// two's removals keyed by its own addition's cluster, so they sit
		// by it (CAR-318)...
		const twoNew = of("+- two!");
		expect(two?.key).toBe(twoNew?.key);
		expect(two?.key).not.toBe(one?.key);
		expect(more?.key).toBe(two?.key);
		expect(one).toMatchObject({ texts: ["-- one", "+- one!"], ws: false });
		expect(two?.block).toBeDefined();
		expect(one?.block).not.toBe(two?.block);
		// ... and item two's group cut again: the re-indent a piece of its
		// own, whitespace-only, both sides; the edit next to it, with its
		// replacement, not (CAR-429).
		expect(two).toMatchObject({ texts: ["-- two", "+- two!"], ws: false });
		expect(more).toMatchObject({
			texts: ["-  more two", "+    more two"],
			ws: true,
		});
		expect(more?.block).not.toBe(two?.block);
	});
});

describe("a since display hunk over the cap (CAR-218)", () => {
	// 600 lines; PS1 changes every 4th, PS2 re-indents those and edits a
	// few for real: the interdiff's changes sit 3 lines apart, so one
	// display hunk of about 600 x 600 lines, over SPLIT_CELLS and not the
	// same keys line for line. Server and view both fall back per run.
	const base = Array.from({ length: 600 }, (_, i) => `row ${i + 1};`);
	const ps1 = base.map((l, i) => (i % 4 === 0 ? `${l} // one` : l));
	const ps2 = ps1.map((l, i) =>
		i % 4 !== 0 ? l : i % 40 === 0 ? `${l} two` : `  ${l}`,
	);
	let r: GitFixture;
	let a: Snapshot;
	let b: Snapshot;
	beforeAll(async () => {
		r = createGitFixture([
			{ message: "base", files: { "big.ts": text(base) } },
			{ message: "ps1", files: { "big.ts": text(ps1) } },
			{ message: "ps2", files: { "big.ts": text(ps2) } },
		]);
		const [b0, h1, h2] = r.shas as [string, string, string];
		a = await buildSnapshot(r.path, b0, h1);
		b = await buildSnapshot(r.path, b0, h2);
	});
	afterAll(() => r.cleanup());

	it("pieces and rows still agree", async () => {
		const view = await sinceView(r.path, a, b, allReviewed(a));
		const hunks = view.hunks(0);
		const [hunk] = hunks.hunks;
		const sides = (k: string) =>
			hunk?.lines.filter((l) => l.kind !== k).length ?? 0;
		expect(hunks.hunks).toHaveLength(1);
		expect(sides("add") * sides("del")).toBeGreaterThan(SPLIT_CELLS);
		const { flagged } = expectAgree(hunks, true, "big.ts");
		expect(flagged).toBeGreaterThan(0);
		// The real edits count.
		const real = (hunks.pieces ?? []).filter((p) =>
			hunk?.lines
				.slice(p.line, p.line + size(p.old) + size(p.new))
				.some((l) => l.text.endsWith("two")),
		);
		expect(real.length).toBeGreaterThan(0);
		for (const p of real) expect(p.whitespaceOnly).toBeUndefined();
	});
});

describe("a run mixing a re-indent and a real edit (CAR-218)", () => {
	const head = Array.from({ length: 8 }, (_, i) => `head ${i + 1}`);
	const tail = Array.from({ length: 8 }, (_, i) => `tail ${i + 1}`);
	// PS1 adds three lines (one cluster); PS2 re-indents two and edits one.
	const ps1 = [...head, "one();", "two();", "three();", ...tail];
	const ps2 = [...head, "  one();", "  two();", "three!();", ...tail];
	let r: GitFixture;
	let a: Snapshot;
	let b: Snapshot;
	beforeAll(async () => {
		r = createGitFixture([
			{ message: "base", files: { "a.ts": text([...head, ...tail]) } },
			{ message: "ps1", files: { "a.ts": text(ps1) } },
			{ message: "ps2", files: { "a.ts": text(ps2) } },
		]);
		const [b0, h1, h2] = r.shas as [string, string, string];
		a = await buildSnapshot(r.path, b0, h1);
		b = await buildSnapshot(r.path, b0, h2);
	});
	afterAll(() => r.cleanup());

	const shape = (hunks: FileHunks) =>
		(hunks.pieces ?? []).map((p) => [
			hunks.hunks[p.hunk]?.lines
				.slice(p.line, p.line + size(p.old) + size(p.new))
				.map((l) => `${l.kind === "add" ? "+" : "-"}${l.text}`),
			p.whitespaceOnly === true,
		]);

	it("read in PS1: each run is cut at its re-indent, which alone is whitespace-only; each removed line in one piece with its replacement (CAR-429)", async () => {
		const view = await sinceView(r.path, a, b, allReviewed(a));
		expect(shape(view.hunks(0))).toEqual([
			[["-one();", "-two();", "+  one();", "+  two();"], true],
			[["-three();", "+three!();"], false],
		]);
		expectAgree(view.hunks(0), true, "a.ts");
	});

	it("nothing of the file marked in PS1: no matching, no cut, it all counts", async () => {
		const view = await sinceView(r.path, a, b, new Map());
		expect(shape(view.hunks(0))).toEqual([
			[
				[
					"-one();",
					"-two();",
					"-three();",
					"+  one();",
					"+  two();",
					"+three!();",
				],
				false,
			],
		]);
	});

	it("one line of PS1's cluster reviewed, its neighbour not: the re-indent counts", async () => {
		const key = a.files[0]?.clusters[0]?.key as string;
		// "one();" (line 0) reviewed, "two();" not.
		const states = new Map<string, StateEntry>([
			[key, { state: "unreviewed", lines: [[0, 1]] }],
		]);
		const view = await sinceView(r.path, a, b, states);
		const pieces = view.hunks(0).pieces ?? [];
		expect(pieces.length).toBeGreaterThan(0);
		expect(pieces.filter((p) => p.whitespaceOnly)).toEqual([]);
		// Both lines reviewed: whitespace-only again.
		const both = await sinceView(
			r.path,
			a,
			b,
			new Map<string, StateEntry>([
				[key, { state: "unreviewed", lines: [[0, 2]] }],
			]),
		);
		expect(
			(both.hunks(0).pieces ?? []).filter((p) => p.whitespaceOnly),
		).toHaveLength(1);
	});
});

describe("a base line PS1 left alone, only re-indented since (CAR-218)", () => {
	const head = Array.from({ length: 8 }, (_, i) => `head ${i + 1}`);
	const mid = Array.from({ length: 8 }, (_, i) => `mid ${i + 1}`);
	const tail = Array.from({ length: 8 }, (_, i) => `tail ${i + 1}`);
	// a.ts: PS1 changes `old();` and leaves `load();` alone; PS2 keeps
	// PS1's change and only re-indents `load();`. b.ts: PS1 never touches
	// it; PS2 only re-indents `save();`. c.ts: PS1 changes `keep();`
	// (left unmarked) and PS2 only re-indents PS1's line. d.ts: PS1 adds
	// a copy of `end();` right after the base's (git takes the second as
	// added); PS2 re-indents the first copy, a slider twin of PS1's line.
	const files = (
		load: string,
		old: string,
		save: string,
		keep: string,
		end: string[],
	): Record<string, string> => ({
		"a.ts": text([...head, old, ...mid, load, ...tail]),
		"b.ts": text([...head, save, ...tail]),
		"c.ts": text([...head, keep, ...tail]),
		"d.ts": text([...head, ...end, ...tail]),
	});
	let r: GitFixture;
	let a: Snapshot;
	let b: Snapshot;
	beforeAll(async () => {
		r = createGitFixture([
			{
				message: "base",
				files: files("load();", "old();", "save();", "keep();", ["end();"]),
			},
			{
				message: "ps1",
				files: files("load();", "new();", "save();", "kept();", [
					"end();",
					"end();",
				]),
			},
			{
				message: "ps2",
				files: files("  load();", "new();", "  save();", "  kept();", [
					"  end();",
					"end();",
				]),
			},
		]);
		const [b0, h1, h2] = r.shas as [string, string, string];
		a = await buildSnapshot(r.path, b0, h1);
		b = await buildSnapshot(r.path, b0, h2);
	});
	afterAll(() => r.cleanup());

	// The re-indents' pieces.
	const shape = (hunks: FileHunks) =>
		(hunks.pieces ?? []).map((p) => [
			hunks.hunks[p.hunk]?.lines
				.slice(p.line, p.line + size(p.old) + size(p.new))
				.map((l) => `${l.kind === "add" ? "+" : "-"}${l.text}`),
			p.whitespaceOnly === true,
		]);
	const at = (path: string) => b.files.findIndex((f) => f.path === path);

	it("nothing marked in PS1: the re-indent is whitespace-only, as in the full diff", async () => {
		const view = await sinceView(r.path, a, b, new Map());
		expect(shape(view.hunks(at("a.ts")))).toEqual([
			[["-load();", "+  load();"], true],
		]);
		// PS1's change, never reviewed, unchanged since: no piece here
		// (CAR-444: the full diff's to read).
		expectAgree(view.hunks(at("a.ts")), true, "a.ts");
		// A file PS1 never touched: the same.
		expect(shape(view.hunks(at("b.ts")))).toEqual([
			[["-save();", "+  save();"], true],
		]);
	});

	it("fails closed: no placement map (an old cache entry), the re-indent counts", async () => {
		const view = await sinceView(r.path, a, b, new Map());
		const { baseLine: _, ...keys } = view.traced.lineKeys;
		const stale = { ...view.traced, lineKeys: keys };
		// Nor the full diff's judgment (CAR-319, which would leave these
		// re-indents out on its own): only the placement is asked here.
		const noWs: Snapshot = {
			...b,
			files: b.files.map((f) => ({
				...f,
				clusters: f.clusters.map(({ whitespaceOnly: _w, ...c }) => c),
			})),
		};
		for (const path of ["a.ts", "b.ts"]) {
			const hunks = interdiffFileHunks(
				stale,
				noWs,
				view.answer,
				at(path),
				view.sources,
			);
			expect(hunks.pieces?.length, path).toBeGreaterThan(0);
			expect(
				hunks.pieces?.filter((p) => p.whitespaceOnly),
				path,
			).toEqual([]);
		}
	});

	it("fails closed: a re-indent of a slider twin of a line PS1 added still counts", async () => {
		const view = await sinceView(r.path, a, b, new Map());
		const hunks = view.hunks(at("d.ts"));
		// The interdiff removes the copy PS1's diff kept as the base's
		// (no cluster's line, placed in the new base): only the slider
		// twin check tells it from PS1's own.
		const addedThen = view.traced.lineKeys.old["d.ts"] ?? {};
		const placed = view.traced.lineKeys.baseLine?.["d.ts"] ?? {};
		const removed = hunks.hunks
			.flatMap((h) => h.lines)
			.filter((l) => l.kind === "del");
		expect(removed.map((l) => l.text)).toEqual(["end();"]);
		const oldNo = removed[0]?.oldNo as number;
		expect(addedThen[oldNo]).toBeUndefined();
		expect(placed[oldNo]).toBeDefined();
		expect(shape(hunks)).toEqual([[["-end();", "+  end();"], false]]);
	});

	it("a line PS1 changed, left unmarked, still counts when only re-indented since", async () => {
		const view = await sinceView(r.path, a, b, new Map());
		const pieces = view.hunks(at("c.ts")).pieces ?? [];
		expect(pieces.length).toBeGreaterThan(0);
		expect(pieces.filter((p) => p.whitespaceOnly)).toEqual([]);
	});
});

describe("a line PS1 only re-indented, unmarked, re-indented again since (CAR-319)", () => {
	const head = Array.from({ length: 8 }, (_, i) => `head ${i + 1}`);
	const tail = Array.from({ length: 8 }, (_, i) => `tail ${i + 1}`);
	// notes.txt: PS1 only re-indents two lines (whitespace only against
	// the base), and nobody marks them; PS2 re-indents them again, still
	// whitespace only against the base. real.txt: PS1 changes a line for
	// real (unmarked), PS2 only re-indents it: a real change against the
	// base. new.txt: PS1 adds two lines (unmarked), PS2 re-indents them.
	const files = (
		notes: string[],
		real: string,
		added: string[],
	): Record<string, string> => ({
		"notes.txt": text([...head, ...notes, ...tail]),
		"real.txt": text([...head, real, ...tail]),
		"new.txt": text([...head, ...added, ...tail]),
	});
	let r: GitFixture;
	let a: Snapshot;
	let b: Snapshot;
	beforeAll(async () => {
		r = createGitFixture([
			{
				message: "base",
				files: files(["    count", "    total"], "keep", []),
			},
			{
				message: "ps1",
				files: files(["  count", "  total"], "kept", ["  one", "  two"]),
			},
			{
				message: "ps2",
				files: files(["   count", "   total"], "  kept", ["one", "two"]),
			},
		]);
		const [b0, h1, h2] = r.shas as [string, string, string];
		a = await buildSnapshot(r.path, b0, h1);
		b = await buildSnapshot(r.path, b0, h2);
	});
	afterAll(() => r.cleanup());

	const at = (path: string) => b.files.findIndex((f) => f.path === path);
	const shape = (hunks: FileHunks) =>
		(hunks.pieces ?? []).map((p) => [
			hunks.hunks[p.hunk]?.lines
				.slice(p.line, p.line + size(p.old) + size(p.new))
				.map((l) => `${l.kind === "add" ? "+" : "-"}${l.text}`),
			p.whitespaceOnly === true,
		]);

	it("whitespace only against the base too: nothing to read with the switch on, as in the full diff", async () => {
		const cluster = b.files[at("notes.txt")]?.clusters[0];
		expect(cluster?.kind === "lines" && cluster.whitespaceOnly).toBe(true);
		const view = await sinceView(r.path, a, b, new Map());
		const hunks = view.hunks(at("notes.txt"));
		// The re-indent since PS1: left out.
		const shown = shape(hunks);
		expect(shown).toEqual([
			[["-  count", "-  total", "+   count", "+   total"], true],
		]);
		expectAgree(hunks, true, "notes.txt");
		// The answer's pieces are the page's.
		expect(
			view.answer.files.find((f) => f.path === "notes.txt")?.pieces,
		).toEqual(hunks.pieces);
	});

	it("a real change against the base, never reviewed, still counts when only re-indented since (principle 2)", async () => {
		const view = await sinceView(r.path, a, b, new Map());
		for (const path of ["real.txt", "new.txt"]) {
			const pieces = view.hunks(at(path)).pieces ?? [];
			expect(pieces.length, path).toBeGreaterThan(0);
			expect(
				pieces.filter((p) => p.whitespaceOnly),
				path,
			).toEqual([]);
		}
	});
});

describe("a removal re-indented since an unmarked PS1 re-indent pairs with its whitespace twin (CAR-340)", () => {
	// A card's markup, re-indented by two in PS1 (unmarked) and again in
	// PS2: whitespace only against the base.
	// card-gone.tsx: the same, but PS2 also drops `<Title />` (a real
	// change against the base): PS1's `<Title />` has no twin there.
	const markup = [
		"<div>",
		"  <div>",
		"    <Title />",
		"  </div>",
		"  <Body />",
		"</div>",
	];
	const card = (depth: number, title = true) =>
		text([
			"export function Card() {",
			"  return (",
			...markup
				.filter((l) => title || !l.includes("Title"))
				.map((l) => `${" ".repeat(depth)}${l}`),
			"  );",
			"}",
		]);
	let r: GitFixture;
	let a: Snapshot;
	let b: Snapshot;
	beforeAll(async () => {
		r = createGitFixture([
			{
				message: "base",
				files: { "card.tsx": card(2), "card-gone.tsx": card(2) },
			},
			{
				message: "ps1",
				files: { "card.tsx": card(4), "card-gone.tsx": card(4) },
			},
			{
				message: "ps2",
				files: { "card.tsx": card(6), "card-gone.tsx": card(6, false) },
			},
		]);
		const [b0, h1, h2] = r.shas as [string, string, string];
		a = await buildSnapshot(r.path, b0, h1);
		b = await buildSnapshot(r.path, b0, h2);
	});
	afterAll(() => r.cleanup());

	const at = (path: string) => b.files.findIndex((f) => f.path === path);
	/** Each piece's lines, and its flag. */
	const shape = (hunks: FileHunks) =>
		(hunks.pieces ?? []).map((p) => [
			hunks.hunks[p.hunk]?.lines
				.slice(p.line, p.line + size(p.old) + size(p.new))
				.map((l) => `${l.kind === "add" ? "+" : "-"}${l.text.trim()}`),
			p.whitespaceOnly === true,
		]);

	it("pairs with its twin on the interdiff, so nothing is left to read with the switch on", async () => {
		const view = await sinceView(r.path, a, b, new Map());
		const hunks = view.hunks(at("card.tsx"));
		const shown = shape(hunks);
		// PS1's `<Title />` removal reads with PS2's `<Title />`.
		const title = shown.find(([lines]) =>
			(lines as string[]).includes("-<Title />"),
		);
		expect(title?.[1]).toBe(true);
		expect(shown.every(([, ws]) => ws)).toBe(true);
		expectAgree(hunks, true, "card.tsx");
	});

	it("fails closed: with no twin on the interdiff, the removal still counts", async () => {
		const view = await sinceView(r.path, a, b, new Map());
		const hunks = view.hunks(at("card-gone.tsx"));
		const title = shape(hunks).find(([lines]) =>
			(lines as string[]).includes("-<Title />"),
		);
		expect(title?.[1]).toBe(false);
		expectAgree(hunks, true, "card-gone.tsx");
	});
});

describe("the since pieces' whitespace cost (CAR-218)", () => {
	// A file of `blocks` blocks of three lines, ten unchanged lines apart
	// (a display hunk each): PS1 changes every block (reviewed), PS2
	// re-indents it and edits one line, so every hunk is matched and cut.
	const body = (blocks: number, tag: string, at: (l: string) => string) =>
		Array.from({ length: blocks }, (_, k) => [
			...Array.from({ length: 10 }, (_, i) => `${tag} gap ${k} ${i}`),
			...[0, 1, 2].map((j) => at(`${tag} block ${k} ${j}`)),
		]).flat();
	const versions = (blocks: number, tag: string) => [
		body(blocks, tag, (l) => l),
		body(blocks, tag, (l) => `${l} // one`),
		body(blocks, tag, (l) =>
			l.endsWith(" 2") ? `${l} // one two` : `  ${l} // one`,
		),
	];
	let r: GitFixture;
	let a: Snapshot;
	let b: Snapshot;
	beforeAll(async () => {
		const small = versions(30, "s");
		const large = versions(120, "l");
		r = createGitFixture(
			[0, 1, 2].map((v) => ({
				message: `v${v}`,
				files: {
					"small.ts": text(small[v] as string[]),
					"large.ts": text(large[v] as string[]),
				},
			})),
		);
		const [b0, h1, h2] = r.shas as [string, string, string];
		a = await buildSnapshot(r.path, b0, h1);
		b = await buildSnapshot(r.path, b0, h2);
	});
	afterAll(() => r.cleanup());

	it("is linear in a file's hunks", async () => {
		const view = await sinceView(r.path, a, b, allReviewed(a));
		const at = (path: string) => b.files.findIndex((f) => f.path === path);
		const large = () => view.hunks(at("large.ts"));
		const small = () => view.hunks(at("small.ts"));
		// The cut is in play: 120 blocks, each one re-indent piece of both
		// sides (CAR-429).
		expect((large().pieces ?? []).filter((p) => p.whitespaceOnly)).toHaveLength(
			120,
		);
		// The file 4x as large against four runs of the quarter (test/cpu.ts):
		// linear is about 1x, a cost quadratic in the hunks 4x.
		const { best, ratio } = bestCpuRatio(large, repeat(4, small));
		console.info(
			`since hunks CPU for 120 hunks: ${(best / 1000).toFixed(1)} ms, ${ratio.toFixed(2)}x four 30-hunk files`,
		);
		expect(ratio).toBeLessThan(2);
	});
});

describe("the since view's pieces cut at the viewed snapshot's cluster layout (CAR-240)", () => {
	// PS1 edits base 5; PS2 replaces base 5–8 with four new lines: one PS2
	// cluster, one since run (-edit 5, -base 6..8, +p 1..4) by default.
	const lines = Array.from({ length: 20 }, (_, i) => `base ${i + 1}`);
	const at = (over: Record<number, string>) =>
		text(lines.map((l, i) => over[i + 1] ?? l));
	let r: GitFixture;
	let ps1: Snapshot;
	let ps2: Snapshot;
	beforeAll(async () => {
		r = createGitFixture([
			{ message: "base", files: { "c.txt": at({}) } },
			{ message: "ps1", files: { "c.txt": at({ 5: "edit 5" }) } },
			{
				message: "ps2",
				files: { "c.txt": at({ 5: "p 1", 6: "p 2", 7: "p 3", 8: "p 4" }) },
			},
		]);
		const [b0, h1, h2] = r.shas as [string, string, string];
		ps1 = await buildSnapshot(r.path, b0, h1);
		ps2 = await buildSnapshot(r.path, b0, h2);
	});
	afterAll(() => r.cleanup());

	async function sinceOf(
		target: Parameters<typeof interdiffFileHunks>[1],
		carried?: StoredLayout,
	) {
		const since: SincePatchset = {
			number: 1,
			revision: ps1.revision,
			mergeBase: ps1.base,
			head: ps1.head,
			startedAt: 0,
			since: null,
			shape: null,
			baseBranch: "main",
			interdiff: null,
			snapshot: ps1,
			// PS1 reviewed: no orphan rows, one since run by default.
			states: new Map(
				ps1.files[0]?.clusters.map((c) => [c.key, { state: "reviewed" }]),
			),
			layouts: new Map(),
		};
		const t = { ...ps2, baseBranch: "main" };
		const traced = await traceRereview(r.path, since, [], t);
		const { answer } = answerRereview(traced, since, [], t);
		const file = answer.files[0];
		if (file && carried) file.layout = carried;
		return interdiffFileHunks(traced, target, answer, 0);
	}

	/** A layout of PS2's file: its first two rows in display order one cluster. */
	const split = () => {
		const clusters = ps2.files[0]?.clusters ?? [];
		const o = orderedRows(clusters);
		const result = editLayout(
			o,
			clusters,
			null,
			{ op: "split", from: o.rows[0] as never, to: o.rows[1] as never },
			"h",
		);
		if (!result.ok || !result.layout) throw new Error("no split");
		return result.layout;
	};

	/** Each piece's layout ids, read from its lines (added by head line, removed by base line). */
	const idsOf = (hunks: FileHunks, layout: StoredLayout | null) => {
		const clusters = ps2.files[0]?.clusters ?? [];
		const byRow = new Map<string, string>();
		for (const lc of fileLayout(clusters, layout).clusters) {
			for (const part of lc.parts) {
				const c = clusters.find((x) => x.key === part.key);
				if (!c) continue;
				for (const [a, b] of part.lines) {
					for (let i = a; i < b; i++) {
						byRow.set(
							i < c.removed.length
								? rowKey(["o", c.oldStart + i])
								: rowKey(["n", c.newStart + i - c.removed.length]),
							lc.id,
						);
					}
				}
			}
		}
		return (hunks.pieces ?? []).map((p) => {
			const run = lineRuns(hunks.hunks[p.hunk]?.lines.slice(p.line) ?? [])[0];
			const ids = new Set(
				(run?.lines ?? []).flatMap((l: DiffLine) => {
					const id =
						l.kind === "add"
							? byRow.get(rowKey(["n", l.newNo as number]))
							: typeof l.baseNo === "number"
								? byRow.get(rowKey(["o", l.baseNo]))
								: undefined;
					return id === undefined ? [] : [id];
				}),
			);
			return { layout: p.layout, ids: [...ids] };
		});
	};

	const changed = (hunks: FileHunks) =>
		hunks.hunks.flatMap((h) =>
			h.lines
				.filter((l) => l.kind !== "context")
				.map((l) => `${l.kind}${l.text}`),
		);

	it("the since view's pieces honour the viewed patch set's layout", async () => {
		const plain = await sinceOf({ ...ps2, layouts: new Map() });
		expect(plain.pieces).toHaveLength(1);
		const layout = split();
		const cut = await sinceOf({
			...ps2,
			layouts: new Map([["c.txt", layout]]),
		});
		expect((cut.pieces ?? []).length).toBeGreaterThan(1);
		// Each piece in one layout cluster, named by it; the clusters differ.
		const ids = idsOf(cut, layout);
		for (const p of ids) {
			expect(p.ids).toHaveLength(1);
			expect(p.layout).toBe(p.ids[0]);
		}
		expect(new Set(ids.map((p) => p.layout)).size).toBeGreaterThan(1);
		// The same lines, in the same order: a layout hides nothing.
		expect(changed(cut)).toEqual(changed(plain));
	});

	it("the answer's to read counts the layout's pieces, as the since view shows them", async () => {
		const layout = split();
		const answerFor = async (layouts: Map<string, StoredLayout>) => {
			const since: SincePatchset = {
				number: 1,
				revision: ps1.revision,
				mergeBase: ps1.base,
				head: ps1.head,
				startedAt: 0,
				since: null,
				shape: null,
				baseBranch: "main",
				interdiff: null,
				snapshot: ps1,
				states: new Map(
					ps1.files[0]?.clusters.map((c) => [c.key, { state: "reviewed" }]),
				),
				layouts: new Map(),
			};
			const t = { ...ps2, baseBranch: "main", layouts };
			const traced = await traceRereview(r.path, since, [], t);
			return answerRereview(traced, since, [], t).answer;
		};
		const plain = await answerFor(new Map());
		const cut = await answerFor(new Map([["c.txt", layout]]));
		const hunks = await sinceOf({
			...ps2,
			layouts: new Map([["c.txt", layout]]),
		});
		expect(cut.files[0]?.pieces).toEqual(hunks.pieces);
		expect(cut.toRead.clusters).toBe((hunks.pieces ?? []).length);
		expect(cut.toRead.clusters).toBeGreaterThan(plain.toRead.clusters);
	});

	it("on a head that is no patch set yet, the pieces cut at the layout its start would carry", async () => {
		const layout = split();
		// No layouts of its own: the answer's carried one.
		const unstarted = await sinceOf(ps2, layout);
		const started = await sinceOf({
			...ps2,
			layouts: new Map([["c.txt", layout]]),
		});
		expect((unstarted.pieces ?? []).length).toBeGreaterThan(1);
		expect(unstarted.pieces).toEqual(started.pieces);
		// A patch set's own layout wins over the carried one (none: default).
		const own = await sinceOf({ ...ps2, layouts: new Map() }, layout);
		expect(own.pieces).toHaveLength(1);
	});
});

describe("a since run of two edited lines, its pairs split by the layout (CAR-240)", () => {
	// PS1 edits line 15; PS2 edits lines 5 and 7 and drops 6: git shows
	// -5 -6 -7 +5 +7, the page pairs each edit with its old line
	// (-5 +5 -6 -7 +7). The layout splits after the first pair.
	const lines = Array.from(
		{ length: 20 },
		(_, i) => `const v${i + 1} = ${i + 1};`,
	);
	const at = (over: Record<number, string>) =>
		text(lines.map((l, i) => over[i + 1] ?? l));
	let r: GitFixture;
	let ps1: Snapshot;
	let ps2: Snapshot;
	beforeAll(async () => {
		r = createGitFixture([
			{ message: "base", files: { "d.ts": at({}) } },
			{ message: "ps1", files: { "d.ts": at({ 15: "const v15 = 150;" }) } },
			{
				message: "ps2",
				files: {
					"d.ts": text(
						lines
							.map((l, i) =>
								i === 4
									? "const v5 = 500;"
									: i === 6
										? "const v7 = 700;"
										: i === 14
											? "const v15 = 150;"
											: l,
							)
							.filter((_, i) => i !== 5),
					),
				},
			},
		]);
		const [b0, h1, h2] = r.shas as [string, string, string];
		ps1 = await buildSnapshot(r.path, b0, h1);
		ps2 = await buildSnapshot(r.path, b0, h2);
	});
	afterAll(() => r.cleanup());

	it("is two pieces, one per layout cluster, in the hunks and the answer's to read", async () => {
		const clusters = ps2.files[0]?.clusters ?? [];
		const edited = clusters.find((c) => c.newStart === 5);
		if (!edited) throw new Error("no cluster at 5");
		const o = orderedRows(clusters);
		// The page's order pairs them.
		expect(o.rows.slice(0, 5).map(rowKey)).toEqual([
			"o5",
			"n5",
			"o6",
			"o7",
			"n6",
		]);
		const result = editLayout(
			o,
			clusters,
			null,
			{ op: "split", from: ["o", 5], to: ["n", 5] },
			"h",
		);
		if (!result.ok || !result.layout) throw new Error("no split");
		const since: SincePatchset = {
			number: 1,
			revision: ps1.revision,
			mergeBase: ps1.base,
			head: ps1.head,
			startedAt: 0,
			since: null,
			shape: null,
			baseBranch: "main",
			interdiff: null,
			snapshot: ps1,
			states: new Map(
				ps1.files[0]?.clusters.map((c) => [c.key, { state: "reviewed" }]),
			),
			layouts: new Map(),
		};
		const answerOf = async (layouts: Map<string, StoredLayout>) => {
			const t = { ...ps2, baseBranch: "main", layouts };
			const traced = await traceRereview(r.path, since, [], t);
			const { answer } = answerRereview(traced, since, [], t);
			return { answer, hunks: interdiffFileHunks(traced, t, answer, 0) };
		};
		const plain = await answerOf(new Map());
		const cut = await answerOf(new Map([["d.ts", result.layout]]));
		const ofEdit = (pieces: SincePiece[] | undefined) =>
			(pieces ?? []).filter((p) => p.key === edited.key);
		expect(ofEdit(plain.hunks.pieces)).toHaveLength(1);
		expect(
			ofEdit(cut.hunks.pieces).map((p) => ({
				layout: p.layout,
				old: p.old,
				new: p.new,
			})),
		).toEqual([
			{ layout: "o5", old: [[5, 6]], new: [[5, 6]] },
			{ layout: "o6", old: [[6, 8]], new: [[6, 7]] },
		]);
		// Each piece's rows: its removals, then its additions.
		const rows = (cut.hunks.hunks[0]?.lines ?? [])
			.filter((l) => l.kind !== "context")
			.map((l) => `${l.kind === "del" ? "-" : "+"}${l.text}`);
		expect(rows).toEqual([
			"-const v5 = 5;",
			"+const v5 = 500;",
			"-const v6 = 6;",
			"-const v7 = 7;",
			"+const v7 = 700;",
		]);
		expect(cut.answer.files[0]?.pieces).toEqual(cut.hunks.pieces);
		expect(cut.answer.toRead.clusters).toBe(plain.answer.toRead.clusters + 1);
	});
});
