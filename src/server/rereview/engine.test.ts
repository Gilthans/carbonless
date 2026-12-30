import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bestCpuRatio, bestCpuRatioAsync, repeat } from "../../../test/cpu";
import {
	createGitFixture,
	GIT_TEST_TIMEOUTS,
	testGitEnv,
} from "../../../test/git-fixture";
import {
	aTxt,
	createRereviewHistory,
	type RereviewHistory,
} from "../../../test/rereview-fixture";
import type { StoredLayout } from "../../shared/layout";
import type {
	ClusterState,
	RereviewAnswer,
	Snapshot,
} from "../../shared/types";
import { buildSnapshot } from "../diff/snapshot";
import type { PatchsetRecord, StateEntry } from "../review/fold";
import { RereviewCache } from "./cache";
import {
	answerRereview,
	computeRereview,
	type EarlierPatchset,
	interdiffBlobName,
	interdiffFileHunks,
	REREVIEW_CACHE_VERSION,
	rereviewKey,
	type SincePatchset,
	type TargetSnapshot,
	type Traced,
	traceRereview,
	wasOf,
} from "./engine";
import { interdiffHeadings } from "./interdiff";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const record = (
	number: number,
	snapshot: Snapshot,
	since: number | null = null,
): PatchsetRecord => ({
	number,
	revision: snapshot.revision,
	mergeBase: snapshot.base,
	head: snapshot.head,
	startedAt: 0,
	since,
	shape: null,
	baseBranch: "main",
	interdiff: null,
});

/** Every cluster of the snapshot in `state` (a human mark). */
const marked = (
	snapshot: Snapshot,
	state: ClusterState = "reviewed",
	except: Record<string, ClusterState> = {},
): Map<string, StateEntry> =>
	new Map(
		snapshot.files.flatMap((f) =>
			f.clusters.map((c) => [c.key, { state: except[c.key] ?? state }]),
		),
	);

const since = (
	number: number,
	snapshot: Snapshot,
	states: Map<string, StateEntry>,
	sinceNumber: number | null = null,
	layouts: ReadonlyMap<string, StoredLayout> = new Map(),
): SincePatchset => ({
	...record(number, snapshot, sinceNumber),
	baseBranch: "main",
	snapshot,
	states,
	layouts,
});
const earlierOf = (
	number: number,
	snapshot: Snapshot,
	states: Map<string, StateEntry>,
): EarlierPatchset => ({ ...record(number, snapshot), snapshot, states });
const targetOf = (snapshot: Snapshot): TargetSnapshot => ({
	...snapshot,
	baseBranch: "main",
});

/** The key of the cluster of `path` whose new side starts at `newStart` (or the file's only one). */
function keyOf(snapshot: Snapshot, path: string, newStart?: number): string {
	const file = snapshot.files.find((f) => f.path === path);
	const c =
		newStart === undefined
			? file?.clusters[0]
			: file?.clusters.find((c) => c.newStart === newStart);
	if (!c) throw new Error(`no cluster ${path}:${newStart}`);
	return c.key;
}

/** `files` of an answer as `path: kind[,from] …`. */
const kinds = (answer: {
	files: {
		path: string;
		conflict: boolean;
		clusters: { kind: string; from?: number }[];
	}[];
}) =>
	Object.fromEntries(
		answer.files.map((f) => [
			f.conflict ? `${f.path} (conflict)` : f.path,
			f.clusters.map((c) =>
				c.from === undefined ? c.kind : `${c.kind}:${c.from}`,
			),
		]),
	);

describe("the engine", () => {
	let h: RereviewHistory;
	const snap = (base: string, head: string) =>
		buildSnapshot(h.path, base, head);
	beforeAll(() => {
		h = createRereviewHistory();
	});
	afterAll(() => h.cleanup());

	it("S1 appended: carried and new clusters, the counts and the start's carried event", async () => {
		const ps1 = await snap(h.b0, h.p2);
		const r = await snap(h.b0, h.h3);
		const { answer, start, interdiff } = await computeRereview(
			h.path,
			since(1, ps1, marked(ps1)),
			[],
			targetOf(r),
		);
		expect(kinds(answer)).toEqual({
			"a.txt": ["carried:1", "carried:1", "new"],
			"new.txt": ["carried:1"],
		});
		expect(answer).toMatchObject({
			from: 1,
			toHead: h.h3,
			toRevision: r.revision,
			shape: { code: "S1", commits: 1 },
			interdiff: "available",
			toRead: { files: 1, clusters: 1 },
			threads: [],
		});
		expect(answer.files.map((f) => f.index)).toEqual([0, 1]);
		expect(interdiff.status).toBe("available");
		expect(start).toEqual({
			since: 1,
			shape: "S1",
			baseBranch: "main",
			interdiff: "available",
			carried: [
				{
					type: "carried",
					from: 1,
					rule: "exact",
					states: [
						{
							key: keyOf(ps1, "a.txt", 2),
							fromKey: keyOf(ps1, "a.txt", 2),
							state: "reviewed",
						},
						{
							key: keyOf(ps1, "a.txt", 30),
							fromKey: keyOf(ps1, "a.txt", 30),
							state: "reviewed",
						},
						{
							key: keyOf(ps1, "new.txt"),
							fromKey: keyOf(ps1, "new.txt"),
							state: "reviewed",
						},
					],
				},
			],
		});
	});

	/** a.txt at PS1: its first run cut between o2 and n2, and a join across the gap. */
	const LAYOUT = {
		cuts: [{ o: null, n: 2, by: "h" }],
		joins: [
			{ after: ["n", 2] as const, before: ["o", 30] as const, by: "claude" },
		],
	};

	it("answerRereview carries the since patch set's layout into start.layoutCarried and answer.files[].layout", async () => {
		const ps1 = await snap(h.b0, h.p2);
		const r = await snap(h.b0, h.h3);
		const target = targetOf(r);
		const ps = since(1, ps1, marked(ps1), null, new Map([["a.txt", LAYOUT]]));
		const traced = await traceRereview(h.path, ps, [], target);
		expect(traced.layoutMaps["a.txt"]).toEqual({
			fromPath: "a.txt",
			head: [{ oldStart: 35, oldCount: 1, newStart: 35, newCount: 1 }],
			base: null,
		});
		const { answer, start } = answerRereview(traced, ps, [], target);
		expect(answer.files.find((f) => f.path === "a.txt")?.layout).toEqual(
			LAYOUT,
		);
		expect(answer.files.find((f) => f.path === "new.txt")).not.toHaveProperty(
			"layout",
		);
		expect(start.layoutCarried).toEqual({
			from: 1,
			files: [{ path: "a.txt", ...LAYOUT }],
		});
		// A stored entry that never took effect on PS1 carries nothing, even
		// where its row is a changed line of the target.
		const junk = since(
			1,
			ps1,
			marked(ps1),
			null,
			new Map([["a.txt", { cuts: [{ o: null, n: 35, by: "h" }], joins: [] }]]),
		);
		const none = answerRereview(traced, junk, [], target);
		expect(none.start).not.toHaveProperty("layoutCarried");
		expect(none.answer.files.some((f) => f.layout)).toBe(false);
	});

	it("a layout split on PS1 at a.ts shows on b.ts when PS2 renames and edits it (CAR-455)", async () => {
		const text = (extra: string[], edit?: string) =>
			`${[
				...Array.from({ length: 9 }, (_, i) => `l ${i + 1}`),
				...extra,
				...Array.from({ length: 30 }, (_, i) =>
					i === 20 && edit ? edit : `l ${i + 10}`,
				),
			].join("\n")}\n`;
		const fx = createGitFixture([
			{ message: "base", files: { "a.ts": text([]) } },
			{ message: "PS1", files: { "a.ts": text(["p", "q", "r"]) } },
			{
				message: "PS2: rename and edit",
				rename: { "a.ts": "b.ts" },
				files: { "b.ts": text(["p", "q", "r"], "edited") },
			},
		]);
		try {
			const [b0 = "", p1 = "", p2 = ""] = fx.shas;
			const ps1 = await buildSnapshot(fx.path, b0, p1);
			const r = await buildSnapshot(fx.path, b0, p2);
			const layout: StoredLayout = {
				cuts: [{ o: null, n: 11, by: "h" }],
				joins: [],
			};
			const ps = since(1, ps1, marked(ps1), null, new Map([["a.ts", layout]]));
			const target = targetOf(r);
			const traced = await traceRereview(fx.path, ps, [], target);
			expect(traced.layoutMaps["b.ts"]?.fromPath).toBe("a.ts");
			const { answer, start } = answerRereview(traced, ps, [], target);
			expect(answer.files.find((f) => f.path === "b.ts")?.layout).toEqual(
				layout,
			);
			expect(start.layoutCarried).toEqual({
				from: 1,
				files: [{ path: "b.ts", ...layout }],
			});
		} finally {
			fx.cleanup();
		}
	});

	it("a layout never changes carried marks", async () => {
		const ps1 = await snap(h.b0, h.reworked);
		const r = await snap(h.b0, h.h3);
		const target = targetOf(r);
		const states = marked(ps1);
		const plain = since(1, ps1, states);
		const traced = await traceRereview(h.path, plain, [], target);
		const without = answerRereview(traced, plain, [], target);
		const withLayout = answerRereview(
			traced,
			since(1, ps1, states, null, new Map([["a.txt", LAYOUT]])),
			[],
			target,
		);
		const clustersOf = (a: RereviewAnswer) =>
			a.files.map((f) => ({
				path: f.path,
				clusters: f.clusters,
				pieces: f.pieces,
			}));
		expect(clustersOf(withLayout.answer)).toEqual(clustersOf(without.answer));
		expect(withLayout.answer.toRead).toEqual(without.answer.toRead);
		expect(withLayout.start.layoutCarried?.files).toHaveLength(1);
		const { layoutCarried: _carried, ...marks } = withLayout.start;
		expect(marks).toEqual(without.start);
	});

	it("a reworked cluster is reworked and counts; a crossed-off one carries crossed off", async () => {
		const ps1 = await snap(h.b0, h.p2);
		const r = await snap(h.b0, h.reworked);
		const states = marked(ps1, "reviewed", {
			[keyOf(ps1, "new.txt")]: "crossed-off",
		});
		const { answer, start } = await computeRereview(
			h.path,
			since(1, ps1, states),
			[],
			targetOf(r),
		);
		expect(kinds(answer)).toEqual({
			"a.txt": ["carried:1", "reworked"],
			"new.txt": ["carried:1"],
		});
		expect(answer.toRead).toEqual({ files: 1, clusters: 1 });
		expect(start.carried[0]?.states.map((s) => s.state)).toEqual([
			"reviewed",
			"crossed-off",
		]);
	});

	it("a reverted file is gone: listed past the snapshot's files, its removal keyed to it", async () => {
		const ps1 = await snap(h.b0, h.p3);
		const r = await snap(h.b0, h.reverted);
		const traced = await traceRereview(
			h.path,
			since(1, ps1, marked(ps1)),
			[],
			targetOf(r),
		);
		const { answer } = answerRereview(
			traced,
			since(1, ps1, marked(ps1)),
			[],
			targetOf(r),
		);
		const extraKey = keyOf(ps1, "extra.txt");
		expect(answer.files).toEqual([
			{
				index: 0,
				path: "a.txt",
				conflict: false,
				clusters: [
					{
						key: keyOf(ps1, "a.txt", 2),
						kind: "carried",
						from: 1,
						state: "reviewed",
						rule: "exact",
					},
					{
						key: keyOf(ps1, "a.txt", 30),
						kind: "carried",
						from: 1,
						state: "reviewed",
						rule: "exact",
					},
				],
			},
			{
				index: 1,
				path: "new.txt",
				conflict: false,
				clusters: [
					{
						key: keyOf(ps1, "new.txt"),
						kind: "carried",
						from: 1,
						state: "reviewed",
						rule: "exact",
					},
				],
			},
			{
				index: 2,
				path: "extra.txt",
				conflict: false,
				gone: { status: "deleted", additions: 0, deletions: 1 },
				clusters: [
					{
						key: extraKey,
						kind: "gone",
						from: 1,
						// Its rows in PS1's own diff (CAR-538).
						was: { path: "extra.txt", old: [1, 1], new: [1, 2] },
					},
				],
				// Its removal is a piece of its own, back to the base: to read.
				pieces: [
					{
						hunk: 0,
						line: 0,
						key: extraKey,
						owns: null,
						old: [[1, 2]],
						new: [],
						kind: "reverted",
					},
				],
			},
		]);
		expect(answer.toRead).toEqual({ files: 1, clusters: 1 });
		const hunks = interdiffFileHunks(traced, r, answer, 2);
		expect(hunks).toEqual({
			hunks: [
				{
					oldStart: 1,
					oldCount: 1,
					newStart: 0,
					newCount: 0,
					lines: [
						{
							kind: "del",
							oldNo: 1,
							text: "extra",
							clusterKey: extraKey,
							// Only PS1 had it: no line on the head (CAR-217).
							baseNo: null,
							// Its line on PS1's commit, where a comment on it goes (CAR-233).
							psNo: 1,
						},
					],
				},
			],
			newLineCount: 0,
			pieces: [
				{
					hunk: 0,
					line: 0,
					key: extraKey,
					owns: null,
					old: [[1, 2]],
					new: [],
					kind: "reverted",
				},
			],
		});
		// A file the interdiff doesn't touch has no hunks since.
		expect(interdiffFileHunks(traced, r, answer, 0)).toEqual({
			hunks: [],
			newLineCount: 0,
		});
		expect(() => interdiffFileHunks(traced, r, answer, 3)).toThrow(/No file 3/);
	});

	it("an unavailable interdiff: everything new, nothing carried, the start says so", async () => {
		const ps1 = await snap(h.b0, h.p2);
		const r = await snap(h.orphan, h.orphanHead);
		const { answer, start } = await computeRereview(
			h.path,
			since(1, ps1, marked(ps1)),
			[],
			targetOf(r),
		);
		expect(answer).toMatchObject({
			interdiff: "unavailable",
			reason: "unrelated",
			toRead: { files: 1, clusters: 1 },
		});
		expect(kinds(answer)).toEqual({ "z.txt": ["new"] });
		expect(start).toMatchObject({
			since: 1,
			shape: "S4c",
			interdiff: "unavailable",
			carried: [],
		});
	});

	it("a conflicted file is all new and flagged; its since hunks are keyed to its own clusters; a clean file carries or reworks", async () => {
		const ps1 = await snap(h.b0, h.p2);
		const r = await snap(h.b1c, h.resolvedPlus);
		const traced = await traceRereview(
			h.path,
			since(1, ps1, marked(ps1)),
			[],
			targetOf(r),
		);
		const { answer, start } = answerRereview(
			traced,
			since(1, ps1, marked(ps1)),
			[],
			targetOf(r),
		);
		expect(kinds(answer)).toEqual({
			"a.txt (conflict)": ["new", "new"],
			// new.txt gained a line: the reviewed one-line addition grew.
			"new.txt": ["reworked"],
		});
		expect(answer.shape).toMatchObject({ code: "S4b", conflicts: ["a.txt"] });
		expect(answer.toRead).toEqual({ files: 2, clusters: 3 });
		expect(start.carried).toEqual([]);
		// Nothing of a conflicted file carries, line by line either (new.txt's
		// unchanged line does).
		const conflictKeys = new Set(
			r.files.find((f) => f.path === "a.txt")?.clusters.map((c) => c.key),
		);
		expect(conflictKeys.size).toBe(2);
		const carriedKeys = (start.linesCarried?.states ?? []).map((e) => e.key);
		expect(carriedKeys.length).toBeGreaterThan(0);
		expect(carriedKeys.filter((k) => conflictKeys.has(k))).toEqual([]);
		const hunks = interdiffFileHunks(traced, r, answer, 0);
		const keyed = hunks.hunks.flatMap((hk) =>
			hk.lines
				.filter((l) => l.clusterKey)
				.map((l) => [l.kind, l.oldNo ?? null, l.newNo ?? null, l.clusterKey]),
		);
		expect(keyed).toEqual([
			["del", 2, null, keyOf(r, "a.txt", 2)],
			["add", null, 2, keyOf(r, "a.txt", 2)],
			["del", 30, null, keyOf(r, "a.txt", 30)],
			["add", null, 30, keyOf(r, "a.txt", 30)],
		]);
	});

	it("P8: reworked in PS2, back to PS1's content in PS3: carried from PS1, the rest from PS2", async () => {
		const ps1 = await snap(h.b0, h.p2);
		const ps2 = await snap(h.b0, h.reworked);
		const r = await snap(h.b0, h.reworkedBack);
		const { answer, start } = await computeRereview(
			h.path,
			since(2, ps2, marked(ps2), 1),
			[earlierOf(1, ps1, marked(ps1))],
			targetOf(r),
		);
		expect(kinds(answer)).toEqual({
			"a.txt": ["carried:2", "carried:1"],
			"new.txt": ["carried:2"],
		});
		expect(start.carried.map((e) => [e.from, e.rule, e.states.length])).toEqual(
			[
				[2, "exact", 2],
				[1, "exact", 1],
			],
		);
	});

	it("the answer applies the marks of the moment to the traced result", async () => {
		const ps1 = await snap(h.b0, h.p2);
		const r = await snap(h.b0, h.h3);
		const traced = await traceRereview(
			h.path,
			since(1, ps1, marked(ps1)),
			[],
			targetOf(r),
		);
		const first = answerRereview(
			traced,
			since(1, ps1, marked(ps1)),
			[],
			targetOf(r),
		);
		expect(first.start.carried[0]?.states).toHaveLength(3);
		const unticked = marked(ps1, "reviewed", {
			[keyOf(ps1, "a.txt", 2)]: "unreviewed",
		});
		const second = answerRereview(
			traced,
			since(1, ps1, unticked),
			[],
			targetOf(r),
		);
		expect(kinds(second.answer)).toEqual({
			"a.txt": ["new", "carried:1", "new"],
			"new.txt": ["carried:1"],
		});
		expect(second.start.carried[0]?.states).toHaveLength(2);
		// JSON-safe: what the cache holds.
		expect(JSON.parse(JSON.stringify(traced))).toEqual(traced);
	});

	it("since hunks number the old side in the virtual rebase and key lines to the target's clusters", async () => {
		const ps1 = await snap(h.b0, h.p2);
		const r = await snap(h.b1, h.amended);
		const traced = await traceRereview(
			h.path,
			since(1, ps1, marked(ps1)),
			[],
			targetOf(r),
		);
		const { answer } = answerRereview(
			traced,
			since(1, ps1, marked(ps1)),
			[],
			targetOf(r),
		);
		expect(answer.shape.code).toBe("S4c");
		expect(kinds(answer)).toEqual({
			"a.txt": ["carried:1", "reworked"],
			"new.txt": ["carried:1"],
		});
		const k30 = keyOf(r, "a.txt", 30);
		// The headings may come after the trace's short wait: taken whole here.
		await interdiffHeadings(traced.interdiff);
		const hunks = interdiffFileHunks(traced, r, answer, 0);
		expect(hunks.newLineCount).toBe(40);
		expect(hunks.hunks).toEqual([
			{
				oldStart: 27,
				oldCount: 7,
				newStart: 27,
				newCount: 7,
				// git's function context, from the new side (CAR-559).
				heading: "line 26",
				lines: [
					{ kind: "context", oldNo: 27, newNo: 27, text: "line 27" },
					{ kind: "context", oldNo: 28, newNo: 28, text: "line 28" },
					{ kind: "context", oldNo: 29, newNo: 29, text: "line 29" },
					{
						kind: "del",
						oldNo: 30,
						text: "thirty",
						clusterKey: k30,
						// PS1's own line, in neither base nor head (CAR-217).
						baseNo: null,
						// Its line on PS1's commit (CAR-233).
						psNo: 30,
					},
					{ kind: "add", newNo: 30, text: "thirty!", clusterKey: k30 },
					{ kind: "context", oldNo: 31, newNo: 31, text: "line 31" },
					{ kind: "context", oldNo: 32, newNo: 32, text: "line 32" },
					{ kind: "context", oldNo: 33, newNo: 33, text: "line 33" },
				],
			},
		]);
		expect(interdiffFileHunks(traced, r, answer, 1)).toEqual({
			hunks: [],
			newLineCount: 0,
		});
	});

	it("a removed line of the since view carries its base number, GitHub's LEFT line on the head; one only the earlier patch set had carries null (CAR-217)", async () => {
		const ps1 = await snap(h.b0, h.p2);
		const r = await snap(h.b0, h.deletesLine);
		const traced = await traceRereview(
			h.path,
			since(1, ps1, marked(ps1)),
			[],
			targetOf(r),
		);
		const { answer } = answerRereview(
			traced,
			since(1, ps1, marked(ps1)),
			[],
			targetOf(r),
		);
		const removed = interdiffFileHunks(traced, r, answer, 0).hunks.flatMap(
			(hk) => hk.lines.filter((l) => l.kind === "del"),
		);
		expect(removed).toEqual([
			expect.objectContaining({ oldNo: 20, text: "line 20", baseNo: 20 }),
		]);
		// No other line carries one: added and context lines are the head's.
		const others = interdiffFileHunks(traced, r, answer, 0).hunks.flatMap(
			(hk) => hk.lines.filter((l) => l.kind !== "del"),
		);
		expect(others.every((l) => !("baseNo" in l))).toBe(true);
	});

	it("rebased between patch sets, a since-view removed line carries its number in the new base: master inserted lines above it, or changed the line itself (CAR-217)", async () => {
		const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
		const text = (ls: string[]) => `${ls.join("\n")}\n`;
		const fx = createGitFixture([
			{ message: "base", files: { "a.txt": text(lines) } },
		]);
		try {
			const git = (...args: string[]) =>
				execFileSync("git", args, {
					cwd: fx.path,
					encoding: "utf8",
					stdio: "pipe",
					env: testGitEnv(),
				}).trim();
			const commit = (message: string, content: string[]) => {
				writeFileSync(join(fx.path, "a.txt"), text(content));
				git("commit", "--quiet", "-am", message);
				return git("rev-parse", "HEAD");
			};
			const b1 = fx.shas[0] as string;
			// PS1 on B1: line 5 changed.
			const ps1Lines = lines.map((l) => (l === "line 5" ? "five" : l));
			const h1 = commit("PR: five", ps1Lines);
			// B2: master inserts three lines on top and changes line 30.
			git("checkout", "--quiet", "--detach", b1);
			const masterLines = [
				"master 1",
				"master 2",
				"master 3",
				...lines.map((l) => (l === "line 30" ? "thirty on master" : l)),
			];
			const b2 = commit("base: three on top, line 30", masterLines);
			// PS2, rebased on B2: PS1's change, then lines 20 and 30 dropped.
			const h2 = commit(
				"PR: five, rebased; lines 20 and 30 dropped",
				masterLines
					.map((l) => (l === "line 5" ? "five" : l))
					.filter((l) => l !== "line 20" && l !== "thirty on master"),
			);
			const ps1 = await buildSnapshot(fx.path, b1, h1);
			const r = await buildSnapshot(fx.path, b2, h2);
			const traced = await traceRereview(
				fx.path,
				since(1, ps1, marked(ps1)),
				[],
				targetOf(r),
			);
			const { answer } = answerRereview(
				traced,
				since(1, ps1, marked(ps1)),
				[],
				targetOf(r),
			);
			const removed = interdiffFileHunks(traced, r, answer, 0).hunks.flatMap(
				(hk) =>
					hk.lines
						.filter((l) => l.kind === "del")
						.map((l) => [l.text, l.baseNo]),
			);
			// B2's numbers (three lines down), never B1's: "line 20" is B2's 23.
			// "thirty on master" is B2's 33, though PS1 never had that text.
			// The old base can't place that shown row (baseLine), GitHub's
			// LEFT line can: the shown row owns its line (CAR-277).
			expect(removed).toEqual([
				["line 20", 23],
				["thirty on master", 33],
			]);
		} finally {
			fx.cleanup();
		}
	});

	for (const update of ["rebase", "merge-base-in"] as const) {
		it(`a since-view line put back as the base had it is off GitHub's diff, as are context lines around it outside that diff; the change beside it isn't, whatever the methodology: ${update} (CAR-293)`, async () => {
			const lines = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`);
			const text = (ls: string[]) => `${ls.join("\n")}\n`;
			const changed = (ls: string[], at: number[]) =>
				ls.map((l, i) => (at.includes(i + 1) ? `${l} changed` : l));
			const fx = createGitFixture([
				{ message: "base", files: { "a.txt": text(lines) } },
			]);
			try {
				const git = (...args: string[]) =>
					execFileSync("git", args, {
						cwd: fx.path,
						encoding: "utf8",
						stdio: "pipe",
						env: testGitEnv(),
					}).trim();
				const commit = (message: string, content: string[]) => {
					writeFileSync(join(fx.path, "a.txt"), text(content));
					git("commit", "--quiet", "-am", message);
					return git("rev-parse", "HEAD");
				};
				const b1 = fx.shas[0] as string;
				// PS1 on B1: lines 10 and 30 changed.
				const h1 = commit("PR: 10 and 30", changed(lines, [10, 30]));
				// B2: the base changes line 50.
				git("checkout", "--quiet", "--detach", b1);
				const b2Lines = changed(lines, [50]);
				const b2 = commit("base: line 50", b2Lines);
				// PS2 on B2: line 10 kept, line 30 put back, line 34 changed.
				let h2: string;
				if (update === "rebase") {
					h2 = commit("PR, rebased", changed(b2Lines, [10, 34]));
				} else {
					git("checkout", "--quiet", "--detach", h1);
					git("merge", "--quiet", "--no-edit", b2);
					h2 = commit("PR: 30 back, 34", changed(b2Lines, [10, 34]));
				}
				const ps1 = await buildSnapshot(fx.path, b1, h1);
				const r = await buildSnapshot(fx.path, git("merge-base", b2, h2), h2);
				const traced = await traceRereview(
					fx.path,
					since(1, ps1, marked(ps1)),
					[],
					targetOf(r),
				);
				const { answer } = answerRereview(
					traced,
					since(1, ps1, marked(ps1)),
					[],
					targetOf(r),
				);
				const rows = interdiffFileHunks(traced, r, answer, 0).hunks.flatMap(
					(hk) =>
						hk.lines.flatMap((l) =>
							l.newNo === undefined
								? []
								: [[l.newNo, l.kind, l.offGithub === true] as const],
						),
				);
				// GitHub's diff (B2 → head): hunks 7–13 and 31–37. Line 30
				// and the context above it are the base's text there.
				expect(rows).toEqual([
					[27, "context", true],
					[28, "context", true],
					[29, "context", true],
					[30, "add", true],
					[31, "context", false],
					[32, "context", false],
					[33, "context", false],
					[34, "add", false],
					[35, "context", false],
					[36, "context", false],
					[37, "context", false],
				]);
			} finally {
				fx.cleanup();
			}
		});
	}

	it("a renamed file the head's diff pairs with another base file than the since view's map does: no base numbers, so no comment lands in the wrong file (CAR-217)", async () => {
		const block = (name: string) =>
			`${Array.from({ length: 30 }, (_, i) => `${name} ${i + 1}`).join("\n")}\n`;
		const fx = createGitFixture([
			{
				message: "base",
				files: { "x.txt": block("ex"), "y.txt": block("why") },
			},
		]);
		try {
			const git = (...args: string[]) =>
				execFileSync("git", args, {
					cwd: fx.path,
					encoding: "utf8",
					stdio: "pipe",
					env: testGitEnv(),
				}).trim();
			const b0 = fx.shas[0] as string;
			// PS1: x.txt renamed to z.txt (its base file is x.txt).
			git("mv", "x.txt", "z.txt");
			git("commit", "--quiet", "-m", "PR: x.txt as z.txt");
			const h1 = git("rev-parse", "HEAD");
			// PS2: z.txt now reads as y.txt, which goes: the head's diff
			// pairs z.txt with y.txt, and x.txt is deleted.
			writeFileSync(
				join(fx.path, "z.txt"),
				block("why").replace("why 30", "why thirty"),
			);
			git("rm", "--quiet", "y.txt");
			git("commit", "--quiet", "-am", "PR: z.txt from y.txt");
			const h2 = git("rev-parse", "HEAD");
			const ps1 = await buildSnapshot(fx.path, b0, h1);
			const r = await buildSnapshot(fx.path, b0, h2);
			const z = r.files.find((f) => f.path === "z.txt");
			expect(z?.oldPath).toBe("y.txt");
			const traced = await traceRereview(
				fx.path,
				since(1, ps1, marked(ps1)),
				[],
				targetOf(r),
			);
			const { answer } = answerRereview(
				traced,
				since(1, ps1, marked(ps1)),
				[],
				targetOf(r),
			);
			const removed = interdiffFileHunks(
				traced,
				r,
				answer,
				z?.index ?? -1,
			).hunks.flatMap((hk) => hk.lines.filter((l) => l.kind === "del"));
			// z.txt's removed lines are x.txt's ("ex …"): no number in y.txt.
			expect(removed.length).toBeGreaterThan(0);
			expect(removed.every((l) => l.text.startsWith("ex "))).toBe(true);
			expect(removed.every((l) => l.baseNo === undefined)).toBe(true);
		} finally {
			fx.cleanup();
		}
	});

	it("a since removed line names its line in the full diff's old side (baseNo); one the patch set added names none (CAR-139)", async () => {
		const ps1 = await snap(h.b0, h.p2);
		const removed = async (head: string, base = h.b0) => {
			const r = await snap(base, head);
			const traced = await traceRereview(
				h.path,
				since(1, ps1, marked(ps1)),
				[],
				targetOf(r),
			);
			const { answer } = answerRereview(
				traced,
				since(1, ps1, marked(ps1)),
				[],
				targetOf(r),
			);
			const a = answer.files.find((f) => f.path === "a.txt");
			if (!a) throw new Error("no a.txt");
			return interdiffFileHunks(traced, r, answer, a.index)
				.hunks.flatMap((hk) => hk.lines)
				.filter((l) => l.kind === "del")
				.map((l) => [l.text, l.oldNo, l.baseNo ?? null]);
		};
		// Line 35 is the base's, unchanged in PS1: the base's line 35.
		expect(await removed(h.h3)).toEqual([["line 35", 35, 35]]);
		// "thirty" is PS1's own line: no line of the base.
		expect(await removed(h.reworked)).toEqual([["thirty", 30, null]]);
	});

	/** Commits `files` on top of `parent` (detached) in the history's repo. */
	const commitOn = (parent: string, files: Record<string, string>) => {
		h.git("checkout", "--quiet", "--detach", parent);
		for (const [name, content] of Object.entries(files)) {
			writeFileSync(join(h.path, name), content);
		}
		h.git("add", "--all");
		h.git("commit", "--quiet", "-m", "fixture");
		const sha = h.git("rev-parse", "HEAD");
		h.git("checkout", "--quiet", "main");
		return sha;
	};
	/** The since view's removed lines of `path`: text, own number, baseNo. */
	const removedSince = async (
		ps1: Awaited<ReturnType<typeof snap>>,
		r: Awaited<ReturnType<typeof snap>>,
		path: string,
	) => {
		const traced = await traceRereview(
			h.path,
			since(1, ps1, marked(ps1)),
			[],
			targetOf(r),
		);
		const { answer } = answerRereview(
			traced,
			since(1, ps1, marked(ps1)),
			[],
			targetOf(r),
		);
		const f = answer.files.find((x) => x.path === path);
		if (!f) throw new Error(`no ${path}`);
		return interdiffFileHunks(traced, r, answer, f.index)
			.hunks.flatMap((hk) => hk.lines)
			.filter((l) => l.kind === "del")
			.map((l) => [l.text, l.oldNo, l.baseNo ?? null]);
	};

	it("the base moved on (three lines on top): baseNo is the new base's line, neither the since view's number nor the old base's (CAR-139)", async () => {
		// PS1 dropped line 20, so its line 35 is the since view's 34 + 3.
		const ps1 = await snap(h.b0, h.deletesLine);
		const top = "top 1\ntop 2\ntop 3\n";
		const moved = commitOn(h.b0, { "a.txt": `${top}${aTxt({})}` });
		const head = commitOn(moved, {
			"a.txt": `${top}${aTxt({ 2: "two", 30: "thirty", 35: "thirty-five" }).replace("line 20\n", "")}`,
			"new.txt": "new\n",
		});
		const r = await snap(moved, head);
		// Old base: 35; the since view (PS1 rebased on the new base): 37;
		// the new base: 38.
		expect(await removedSince(ps1, r, "a.txt")).toEqual([["line 35", 37, 38]]);
	});

	it("twins git aligns differently: a removed line's baseNo names the base line that reads the same, not the line its own number names (CAR-139, on CAR-217's map)", async () => {
		// Base "x q } b". PS1 drops x and adds a second "}" (git: after the
		// first): "q } } b". The head turns x into Y instead: "q Y } b". The
		// since view removes PS1's *first* "}" (its old 2; git trims the
		// common ends), which is base line 3. Its number (2) names base "q":
		// a map by number would put a move or comment on another line.
		const base = commitOn(h.b0, { "g.txt": "x\nq\n}\nb\n" });
		const ps = commitOn(base, { "g.txt": "q\n}\n}\nb\n" });
		const head = commitOn(base, { "g.txt": "q\nY\n}\nb\n" });
		const ps1 = await snap(base, ps);
		const r = await snap(base, head);
		const removed = await removedSince(ps1, r, "g.txt");
		expect(removed).toEqual([["}", 2, 3]]);
		// The text guarantee: the base line it names reads as the row does
		// (base 2, the row's own number, is "q").
		const baseLines = h.git("show", `${base}:g.txt`).split("\n");
		expect(baseLines[1]).toBe("q");
		for (const [text, , b] of removed) {
			expect(baseLines[(b as number) - 1]).toBe(text);
		}
	});

	it("rebased between patch sets, a since-view removed line only PS1 had carries its line on PS1's commit, an added line of PS1's diff (CAR-233)", async () => {
		const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
		const text = (ls: string[]) => `${ls.join("\n")}\n`;
		const fx = createGitFixture([
			{ message: "base", files: { "a.txt": text(lines) } },
		]);
		try {
			const git = (...args: string[]) =>
				execFileSync("git", args, {
					cwd: fx.path,
					encoding: "utf8",
					stdio: "pipe",
					env: testGitEnv(),
				}).trim();
			const commit = (message: string, content: string[]) => {
				writeFileSync(join(fx.path, "a.txt"), text(content));
				git("commit", "--quiet", "-am", message);
				return git("rev-parse", "HEAD");
			};
			const b1 = fx.shas[0] as string;
			// PS1 on B1: a line of its own after line 20 (PS1's line 21).
			const ps1Lines = lines.flatMap((l) =>
				l === "line 20" ? [l, "PS1's own"] : [l],
			);
			const h1 = commit("PR: its own line", ps1Lines);
			// B2: master inserts three lines on top.
			git("checkout", "--quiet", "--detach", b1);
			const masterLines = ["master 1", "master 2", "master 3", ...lines];
			const b2 = commit("base: three on top", masterLines);
			// PS2 on B2: PS1's line dropped again, line 30 changed.
			const h2 = commit(
				"PR: line 30 instead",
				masterLines.map((l) => (l === "line 30" ? "thirty" : l)),
			);
			const ps1 = await buildSnapshot(fx.path, b1, h1);
			const r = await buildSnapshot(fx.path, b2, h2);
			const traced = await traceRereview(
				fx.path,
				since(1, ps1, marked(ps1)),
				[],
				targetOf(r),
			);
			const { answer } = answerRereview(
				traced,
				since(1, ps1, marked(ps1)),
				[],
				targetOf(r),
			);
			const removed = interdiffFileHunks(traced, r, answer, 0).hunks.flatMap(
				(hk) =>
					hk.lines
						.filter((l) => l.kind === "del")
						.map((l) => [l.text, l.oldNo, l.baseNo, l.psNo]),
			);
			// The virtual rebase numbers it 24 (three lines down); on PS1's
			// commit it is 21. A base line carries no psNo.
			expect(removed).toEqual([
				["PS1's own", 24, null, 21],
				["line 30", 34, 33, undefined],
			]);
		} finally {
			fx.cleanup();
		}
	});

	it("a file back to the base's version since PS1, rebased between: its kept lines carry their PS1 numbers (psKept), a line the base added since none (CAR-256)", async () => {
		const lines = Array.from({ length: 12 }, (_, i) => `l${i + 1}`);
		const text = (ls: string[]) => `${ls.join("\n")}\n`;
		const fx = createGitFixture([
			{
				message: "base",
				files: { "a.txt": text(lines), "keep.txt": text(lines) },
			},
		]);
		try {
			const git = (...args: string[]) =>
				execFileSync("git", args, {
					cwd: fx.path,
					encoding: "utf8",
					stdio: "pipe",
					env: testGitEnv(),
				}).trim();
			const b1 = fx.shas[0] as string;
			const write = (path: string, ls: string[]) =>
				writeFileSync(join(fx.path, path), text(ls));
			// PS1: line 5 of a.txt changed, keep.txt's line 2.
			write(
				"a.txt",
				lines.map((l) => (l === "l5" ? "five" : l)),
			);
			write(
				"keep.txt",
				lines.map((l) => (l === "l2" ? "two" : l)),
			);
			git("commit", "--quiet", "-am", "PS1");
			const h1 = git("rev-parse", "HEAD");
			// B2: master puts three lines on top of a.txt.
			git("checkout", "--quiet", "--detach", b1);
			const masterLines = ["m1", "m2", "m3", ...lines];
			write("a.txt", masterLines);
			git("commit", "--quiet", "-am", "base: three on top");
			const b2 = git("rev-parse", "HEAD");
			// PS2 on B2: a.txt left as the base has it (gone), keep.txt as PS1.
			write(
				"keep.txt",
				lines.map((l) => (l === "l2" ? "two" : l)),
			);
			git("commit", "--quiet", "-am", "PS2");
			const h2 = git("rev-parse", "HEAD");
			const ps1 = await buildSnapshot(fx.path, b1, h1);
			const r = await buildSnapshot(fx.path, b2, h2);
			const traced = await traceRereview(
				fx.path,
				since(1, ps1, marked(ps1)),
				[],
				targetOf(r),
			);
			const { answer } = answerRereview(
				traced,
				since(1, ps1, marked(ps1)),
				[],
				targetOf(r),
			);
			const gone = answer.files.find((f) => f.path === "a.txt");
			expect(gone?.index).toBe(r.files.length);
			const rows = interdiffFileHunks(
				traced,
				r,
				answer,
				gone?.index as number,
			).hunks.flatMap((hk) => hk.lines);
			const del = rows.find((l) => l.kind === "del");
			expect(del).toMatchObject({ text: "five", psNo: 5 });
			const kept = rows.filter((l) => l.kind === "context");
			expect(kept.length).toBeGreaterThan(0);
			for (const l of kept) {
				// PS1's line l<N> is its line N, whatever the rebase's number.
				expect(l.psKept, l.text).toBe(Number(l.text.slice(1)));
			}
			// A file still in the full diff carries none.
			const still = r.files.find((f) => f.path === "keep.txt");
			const stillRows = interdiffFileHunks(
				traced,
				r,
				answer,
				still?.index as number,
			).hunks.flatMap((hk) => hk.lines);
			expect(stillRows.some((l) => l.psKept !== undefined)).toBe(false);
		} finally {
			fx.cleanup();
		}
	});

	it("a file renamed between PS1 and the head: PS1's own removed line has no line to name on PS1's commit by the head's path (psMoved, no psNo; CAR-233)", async () => {
		const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
		const text = (ls: string[]) => `${ls.join("\n")}\n`;
		const fx = createGitFixture([
			{ message: "base", files: { "old.txt": text(lines) } },
		]);
		try {
			const git = (...args: string[]) =>
				execFileSync("git", args, {
					cwd: fx.path,
					encoding: "utf8",
					stdio: "pipe",
					env: testGitEnv(),
				}).trim();
			const b0 = fx.shas[0] as string;
			writeFileSync(
				join(fx.path, "old.txt"),
				text(lines.flatMap((l) => (l === "line 20" ? [l, "PS1's own"] : [l]))),
			);
			git("commit", "--quiet", "-am", "PR: its own line");
			const h1 = git("rev-parse", "HEAD");
			git("mv", "old.txt", "new.txt");
			writeFileSync(join(fx.path, "new.txt"), text(lines));
			git("commit", "--quiet", "-am", "PR: renamed, the line dropped");
			const h2 = git("rev-parse", "HEAD");
			const ps1 = await buildSnapshot(fx.path, b0, h1);
			const r = await buildSnapshot(fx.path, b0, h2);
			const traced = await traceRereview(
				fx.path,
				since(1, ps1, marked(ps1)),
				[],
				targetOf(r),
			);
			const { answer } = answerRereview(
				traced,
				since(1, ps1, marked(ps1)),
				[],
				targetOf(r),
			);
			const file = r.files.find((f) => f.path === "new.txt");
			if (!file) throw new Error("no new.txt");
			const removed = interdiffFileHunks(traced, r, answer, file.index)
				.hunks.flatMap((hk) => hk.lines)
				.filter((l) => l.kind === "del");
			expect(removed).toEqual([
				expect.objectContaining({
					text: "PS1's own",
					baseNo: null,
					psMoved: true,
				}),
			]);
			expect(removed[0]?.psNo).toBeUndefined();
		} finally {
			fx.cleanup();
		}
	});

	it("a deletion the author restored: gone, its restored line keyed to it", async () => {
		const ps1 = await snap(h.b0, h.deletesLine);
		const r = await snap(h.b0, h.restoresLine);
		const traced = await traceRereview(
			h.path,
			since(1, ps1, marked(ps1)),
			[],
			targetOf(r),
		);
		const { answer } = answerRereview(
			traced,
			since(1, ps1, marked(ps1)),
			[],
			targetOf(r),
		);
		const file = ps1.files.find((f) => f.path === "a.txt");
		const del = file?.clusters.find(
			(c) => c.oldStart === 20 && c.newCount === 0,
		);
		if (!del) throw new Error("no deletion cluster");
		expect(kinds(answer)).toEqual({
			"a.txt": ["carried:1", "carried:1", "gone:1"],
			"new.txt": ["carried:1"],
		});
		const lines = interdiffFileHunks(traced, r, answer, 0).hunks.flatMap((hk) =>
			hk.lines.filter((l) => l.kind !== "context"),
		);
		expect(lines).toEqual([
			{
				kind: "add",
				newNo: 20,
				text: "line 20",
				clusterKey: del.key,
				// Restored as the base had it: not in GitHub's diff (CAR-293).
				offGithub: true,
			},
		]);
	});

	it("a file only the interdiff has says how it changed: deleted since by the author, or by a rewritten base (not the author's); a file renamed, deleted at both ends or put back since is no such file (CAR-565)", async () => {
		const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
		const text = (ls: string[]) => `${ls.join("\n")}\n`;
		const fx = createGitFixture([
			{
				message: "base",
				files: { "shared.txt": text(lines), "old.txt": "old\n" },
			},
		]);
		try {
			const git = (...args: string[]) =>
				execFileSync("git", args, {
					cwd: fx.path,
					encoding: "utf8",
					stdio: "pipe",
					env: testGitEnv(),
				}).trim();
			const commit = (
				message: string,
				files: Record<string, string>,
				remove: string[] = [],
			) => {
				for (const [path, content] of Object.entries(files)) {
					writeFileSync(join(fx.path, path), content);
				}
				for (const path of remove) git("rm", "--quiet", path);
				git("add", "-A");
				git("commit", "--quiet", "-m", message);
				return git("rev-parse", "HEAD");
			};
			const m0 = fx.shas[0] as string;
			const parentOne = lines.map((l) => (l === "line 1" ? "parent one" : l));
			const childTen = (ls: string[]) =>
				ls.map((l) => (l === "line 10" ? "child ten" : l));
			// The parent PR (the old base): head.go, and shared.txt's line 1.
			const b1 = commit("parent", {
				"head.go": "h\n",
				"shared.txt": text(parentOne),
			});
			// PS1 on it: own.go, extra.go and ren.txt added, old.txt deleted.
			const h1 = commit(
				"child PS1",
				{
					"own.go": "own\n",
					"extra.go": "e1\ne2\n",
					"ren.txt": "r1\nr2\nr3\n",
					"shared.txt": text(childTen(parentOne)),
				},
				["old.txt"],
			);
			// The parent rewritten (squashed, without head.go): the new base.
			git("checkout", "--quiet", "--detach", m0);
			const b2 = commit("parent rewritten", { "x.go": "x\n" });
			// PS2 on it: extra.go gone, ren.txt moved, old.txt still deleted.
			const h2Files = {
				"own.go": "own\n",
				"moved.txt": "r1\nr2\nr3\n",
				"shared.txt": text(childTen(lines)),
			};
			const h2 = commit("child PS2", h2Files, ["old.txt"]);
			// PS3: extra.go put back.
			const h3 = commit("child PS3", { "extra.go": "e1\ne2\n" });
			const ps1 = await buildSnapshot(fx.path, b1, h1);
			const answerOf = async (head: string) => {
				const r = await buildSnapshot(fx.path, b2, head);
				const { answer } = await computeRereview(
					fx.path,
					since(1, ps1, new Map()),
					[],
					targetOf(r),
				);
				return { answer, r };
			};
			const { answer, r } = await answerOf(h2);
			expect(r.files.map((f) => f.path).sort()).toEqual([
				"moved.txt",
				"old.txt",
				"own.go",
				"shared.txt",
			]);
			const past = answer.files.filter((f) => f.index >= r.files.length);
			expect(Object.fromEntries(past.map((f) => [f.path, f.gone]))).toEqual({
				// The author's: PS1 added it, PS2 deleted it.
				"extra.go": { status: "deleted", additions: 0, deletions: 2 },
				// The old base's, left in by its rewrite: never the author's.
				"head.go": {
					status: "deleted",
					additions: 0,
					deletions: 1,
					base: true,
				},
			});
			// Both still to read: their deletion is the since view's pieces.
			for (const f of past) expect(f.pieces?.length).toBeGreaterThan(0);
			// The snapshot's files carry none, the moved one included (its
			// old path is no file of its own), nor the one deleted at both ends.
			for (const f of answer.files.slice(0, r.files.length)) {
				expect(f.gone).toBeUndefined();
			}
			expect(answer.files.map((f) => f.path)).not.toContain("ren.txt");
			// Put back since: a file of the snapshot again, gone no more.
			const back = await answerOf(h3);
			expect(
				back.answer.files
					.filter((f) => f.gone && !f.gone.base)
					.map((f) => f.path),
			).toEqual([]);
			expect(back.r.files.map((f) => f.path)).toContain("extra.go");
		} finally {
			fx.cleanup();
		}
	});

	it("a stacked parent's file the author deleted, or whose edit they reverted, on the same history is the author's change, though the merge base moved back past the parent (CAR-565)", async () => {
		const fx = createGitFixture([
			{ message: "main", files: { "a.txt": "a\n" } },
			{
				message: "parent",
				files: { "head.go": "h1\nh2\n", "a.txt": "parent\n" },
			},
			{ message: "child PS1", files: { "own.go": "own\n" } },
			// PS2: one more commit, on PS1. The parent then lands squashed and
			// the child is retargeted to main: its merge base is main's root.
			{
				message: "child PS2",
				files: { "a.txt": "a\n" },
				delete: ["head.go"],
			},
		]);
		try {
			const [m, b1, h1, h2] = fx.shas as [string, string, string, string];
			const ps1 = await buildSnapshot(fx.path, b1, h1);
			const r = await buildSnapshot(fx.path, m, h2);
			const { answer } = await computeRereview(
				fx.path,
				{ ...since(1, ps1, new Map()), baseBranch: "parent" },
				[],
				targetOf(r),
			);
			expect(answer.shape.code).toBe("S7");
			const own = answer.files.find((f) => f.path === "head.go");
			expect(own?.gone).toEqual({
				status: "deleted",
				additions: 0,
				deletions: 2,
			});
			expect(own?.pieces?.length).toBeGreaterThan(0);
			const reverted = answer.files.find((f) => f.path === "a.txt");
			expect(reverted?.gone).toEqual({
				status: "modified",
				additions: 1,
				deletions: 1,
			});
		} finally {
			fx.cleanup();
		}
	});

	it("a rename undone since: the path it left reads deleted with no lines, never modified (CAR-565)", async () => {
		const body = "r1\nr2\nr3\nr4\nr5\nr6\n";
		const fx = createGitFixture([
			{ message: "base", files: { "old.txt": body } },
			{ message: "PS1", files: {}, rename: { "old.txt": "new.txt" } },
			{ message: "PS2", files: {}, rename: { "new.txt": "old.txt" } },
		]);
		try {
			const [b0, h1, h2] = fx.shas as [string, string, string];
			const ps1 = await buildSnapshot(fx.path, b0, h1);
			const { answer } = await computeRereview(
				fx.path,
				since(1, ps1, marked(ps1)),
				[],
				targetOf(await buildSnapshot(fx.path, b0, h2)),
			);
			const away = answer.files.find((f) => f.path === "new.txt");
			expect(away?.gone).toEqual({
				status: "deleted",
				additions: 0,
				deletions: 0,
			});
			expect(away?.pieces?.length).toBe(1);
		} finally {
			fx.cleanup();
		}
	});

	it("S8: a stacked parent landed in the base: its clusters are absorbed, not gone; a reverted one stays gone", async () => {
		const ps1 = await snap(h.b0, h.child);
		const r = await snap(h.parentLanded, h.childRebased);
		const result = await computeRereview(
			h.path,
			since(1, ps1, marked(ps1)),
			[],
			targetOf(r),
		);
		expect(kinds(result.answer)).toEqual({
			"a.txt": ["carried:1", "carried:1"],
			"new.txt": ["carried:1"],
		});
		expect(result.answer.shape.code).toBe("S4a");
		expect(result.absorbed.map((a) => a.path).sort()).toEqual([
			"a.txt",
			"parent.txt",
		]);
		expect(result.answer.toRead).toEqual({ files: 0, clusters: 0 });
		const revertedPs = await snap(h.b0, h.p3);
		const reverted = await computeRereview(
			h.path,
			since(1, revertedPs, marked(revertedPs)),
			[],
			targetOf(await snap(h.b0, h.reverted)),
		);
		expect(reverted.absorbed).toEqual([]);
		expect(kinds(reverted.answer)["extra.txt"]).toEqual(["gone:1"]);
	});

	it("R1: a reviewed binary file the author removes again is gone, not absorbed", async () => {
		const fx = createGitFixture([
			{ message: "base", files: { "a.txt": "a1\na2\n" } },
		]);
		try {
			const git = (...args: string[]) =>
				execFileSync("git", args, {
					cwd: fx.path,
					encoding: "utf8",
					stdio: "pipe",
					env: testGitEnv(),
				}).trim();
			const b0 = fx.shas[0] as string;
			writeFileSync(join(fx.path, "bin.dat"), Buffer.from([0, 1, 2]));
			git("add", "--all");
			git("commit", "--quiet", "-m", "PR: bin.dat");
			const p1 = git("rev-parse", "HEAD");
			git("rm", "--quiet", "bin.dat");
			git("commit", "--quiet", "-m", "PR: drop bin.dat");
			const h2 = git("rev-parse", "HEAD");
			const ps1 = await buildSnapshot(fx.path, b0, p1);
			expect(ps1.files.map((f) => f.clusters.map((c) => c.kind))).toEqual([
				["file"],
			]);
			const result = await computeRereview(
				fx.path,
				since(1, ps1, marked(ps1)),
				[],
				targetOf(await buildSnapshot(fx.path, b0, h2)),
			);
			expect(result.answer.shape.code).toBe("S1");
			expect(kinds(result.answer)).toEqual({ "bin.dat": ["gone:1"] });
			// Deleted with no lines: still a deleted file with a piece to read
			// (CAR-565), so the page lists it.
			expect(result.answer.files[0]).toMatchObject({
				gone: { status: "deleted", additions: 0, deletions: 0 },
				pieces: [{ kind: "reverted" }],
			});
			expect(result.absorbed).toEqual([]);
		} finally {
			fx.cleanup();
		}
	});

	it("R1: a reviewed mode change the author undoes is gone, not absorbed: in a deleted file, and beside an edit", async () => {
		// PS1 only changes modes. PS2 deletes a.txt (its lines, no
		// file-level change) and turns b.txt back while editing a line:
		// the interdiff shows both, so neither mode change went into a base.
		const fx = createGitFixture([
			{ message: "base", files: { "a.txt": "a1\na2\n", "b.txt": "b1\nb2\n" } },
			{
				message: "PR: modes",
				files: {},
				chmod: { "a.txt": "755", "b.txt": "755" },
			},
			{
				message: "PR: drop a, edit b",
				files: { "b.txt": "b1\nB2\n" },
				delete: ["a.txt"],
				chmod: { "b.txt": "644" },
			},
		]);
		try {
			const [b0, p1, h2] = fx.shas as [string, string, string];
			const ps1 = await buildSnapshot(fx.path, b0, p1);
			expect(ps1.files.map((f) => f.clusters.map((c) => c.kind))).toEqual([
				["file"],
				["file"],
			]);
			const result = await computeRereview(
				fx.path,
				since(1, ps1, marked(ps1)),
				[],
				targetOf(await buildSnapshot(fx.path, b0, h2)),
			);
			expect(result.absorbed).toEqual([]);
			expect(
				Object.values(kinds(result.answer))
					.flat()
					.filter((k) => k === "gone:1"),
			).toHaveLength(2);
		} finally {
			fx.cleanup();
		}
	});

	it("the cache key names the since and earlier snapshots, not their numbers", () => {
		const a = "a".repeat(64);
		const b = "b".repeat(64);
		const c = "c".repeat(64);
		expect(rereviewKey(a, b)).not.toBe(rereviewKey(a, b, [c]));
		expect(rereviewKey(a, b, [c])).toBe(rereviewKey(a, b, [c]));
		expect(rereviewKey(a, b)).toContain(`${a}:${b}:`);
		// The engine's version is in it: a cache entry of an older engine
		// (before `was`, CAR-538) is never served as this one's.
		expect(rereviewKey(a, b).endsWith(`:${REREVIEW_CACHE_VERSION}`)).toBe(true);
	});

	it("a path that looks like a glob is diffed literally", async () => {
		const ps1 = await snap(h.g0, h.g1);
		const r = await snap(h.g0, h.g2);
		const { answer } = await computeRereview(
			h.path,
			since(1, ps1, marked(ps1)),
			[],
			targetOf(r),
		);
		expect(kinds(answer)).toEqual({
			"a.txt": ["new"],
			"we[i]rd.txt": ["carried:1"],
		});
	});

	it("stops when the signal aborts", async () => {
		const ps1 = await snap(h.b0, h.p2);
		const r = await snap(h.b0, h.h3);
		const controller = new AbortController();
		controller.abort();
		await expect(
			computeRereview(
				h.path,
				since(1, ps1, marked(ps1)),
				[],
				targetOf(r),
				controller.signal,
			),
		).rejects.toThrow(/stopped/);
	});

	describe("interdiffBlobName", () => {
		/** The traced result and answer of PS1 → `r`. */
		const compare = async (ps1: Snapshot, r: Snapshot) => {
			const sincePs = since(1, ps1, marked(ps1));
			const traced = await traceRereview(h.path, sincePs, [], targetOf(r));
			const { answer } = answerRereview(traced, sincePs, [], targetOf(r));
			const index = (path: string) => {
				const f = answer.files.find((x) => x.path === path);
				if (!f) throw new Error(`no ${path}`);
				return f.index;
			};
			return { traced, answer, index };
		};
		const show = (name: string) =>
			execFileSync("git", ["cat-file", "-p", name], {
				cwd: h.path,
				encoding: "utf8",
				env: testGitEnv(),
			});

		it("clean file after the base moved: old is the virtual rebase's, new the head's", async () => {
			const ps1 = await snap(h.b0, h.p2);
			const r = await snap(h.b1, h.amended);
			const { traced, answer, index } = await compare(ps1, r);
			if (traced.interdiff.status !== "available")
				throw new Error("no interdiff");
			const a = index("a.txt");
			const old = interdiffBlobName(traced, r, answer, a, "old");
			expect(old).toBe(`${traced.interdiff.virtualHead}:a.txt`);
			// H1': PS1's lines on the moved base, never PS1's own commit.
			expect(show(old as string)).toBe(
				aTxt({ 2: "two", 15: "fifteen", 30: "thirty" }),
			);
			expect(interdiffBlobName(traced, r, answer, a, "new")).toBe(
				`${h.amended}:a.txt`,
			);
		});

		it("conflicted file: old is the target's merge base", async () => {
			const ps1 = await snap(h.b0, h.p2);
			const r = await snap(h.b1c, h.resolvedPlus);
			const { traced, answer, index } = await compare(ps1, r);
			const a = index("a.txt");
			expect(interdiffBlobName(traced, r, answer, a, "old")).toBe(
				`${h.b1c}:a.txt`,
			);
			expect(interdiffBlobName(traced, r, answer, a, "new")).toBe(
				`${h.resolvedPlus}:a.txt`,
			);
			// new.txt rebased cleanly: the virtual rebase's.
			if (traced.interdiff.status !== "available")
				throw new Error("no interdiff");
			expect(
				interdiffBlobName(traced, r, answer, index("new.txt"), "old"),
			).toBe(`${traced.interdiff.virtualHead}:new.txt`);
		});

		it("a file the interdiff doesn't list is the head's on both sides; added has no old, deleted no new", async () => {
			const ps1 = await snap(h.b0, h.p2);
			const r = await snap(h.b0, h.p3);
			const { traced, answer, index } = await compare(ps1, r);
			const n = index("new.txt");
			expect(interdiffBlobName(traced, r, answer, n, "old")).toBe(
				`${h.p3}:new.txt`,
			);
			expect(interdiffBlobName(traced, r, answer, n, "new")).toBe(
				`${h.p3}:new.txt`,
			);
			const extra = index("extra.txt");
			expect(interdiffBlobName(traced, r, answer, extra, "old")).toBeNull();
			expect(interdiffBlobName(traced, r, answer, extra, "new")).toBe(
				`${h.p3}:extra.txt`,
			);
			// PS3 had extra.txt; the revert deletes it since.
			const ps3 = await snap(h.b0, h.p3);
			const back = await snap(h.b0, h.reverted);
			const gone = await compare(ps3, back);
			if (gone.traced.interdiff.status !== "available") {
				throw new Error("no interdiff");
			}
			const e = gone.index("extra.txt");
			expect(interdiffBlobName(gone.traced, back, gone.answer, e, "old")).toBe(
				`${gone.traced.interdiff.virtualHead}:extra.txt`,
			);
			expect(
				interdiffBlobName(gone.traced, back, gone.answer, e, "new"),
			).toBeNull();
			expect(() => interdiffBlobName(traced, r, answer, 99, "old")).toThrow(
				/No file 99/,
			);
		});

		it("a file renamed and edited since: old is the virtual rebase's at its old path", async () => {
			const lines = (changes: Record<number, string>) =>
				`${[1, 2, 3, 4, 5, 6, 7, 8].map((n) => changes[n] ?? `pic ${n}`).join("\n")}\n`;
			const fx = createGitFixture([
				{ message: "base", files: { "pic.txt": lines({}) } },
				{ message: "PS1", files: { "pic.txt": lines({ 2: "two" }) } },
				{
					message: "PS2: rename and edit",
					rename: { "pic.txt": "moved.txt" },
					files: { "moved.txt": lines({ 2: "two", 7: "seven" }) },
				},
			]);
			try {
				const [b0 = "", p1 = "", p2 = ""] = fx.shas;
				const ps1 = await buildSnapshot(fx.path, b0, p1);
				const r = await buildSnapshot(fx.path, b0, p2);
				const sincePs = since(1, ps1, marked(ps1));
				const traced = await traceRereview(fx.path, sincePs, [], targetOf(r));
				const { answer } = answerRereview(traced, sincePs, [], targetOf(r));
				if (traced.interdiff.status !== "available") {
					throw new Error("no interdiff");
				}
				expect(traced.interdiff.files[0]).toMatchObject({
					path: "moved.txt",
					oldPath: "pic.txt",
				});
				const moved = answer.files.find((f) => f.path === "moved.txt");
				if (!moved) throw new Error("no moved.txt");
				const old = interdiffBlobName(traced, r, answer, moved.index, "old");
				expect(old).toBe(`${traced.interdiff.virtualHead}:pic.txt`);
				expect(
					execFileSync("git", ["cat-file", "-p", old as string], {
						cwd: fx.path,
						encoding: "utf8",
						env: testGitEnv(),
					}),
				).toBe(lines({ 2: "two" }));
				expect(interdiffBlobName(traced, r, answer, moved.index, "new")).toBe(
					`${p2}:moved.txt`,
				);
			} finally {
				fx.cleanup();
			}
		});

		it("an unavailable interdiff has no old side", async () => {
			const ps1 = await snap(h.b0, h.p2);
			const r = await snap(h.orphan, h.orphanHead);
			const { traced, answer, index } = await compare(ps1, r);
			const z = index("z.txt");
			expect(interdiffBlobName(traced, r, answer, z, "old")).toBeNull();
			expect(interdiffBlobName(traced, r, answer, z, "new")).toBe(
				`${h.orphanHead}:z.txt`,
			);
		});
	});
});

/**
 * PS1 (two commits: lines 5 and 8) on B1; master changes lines 30 and 35
 * (B2); PS2 updates onto B2 per `method`, then drops master's line 30
 * and edits its line 35. PS1 was reviewed, so lines 5 and 8 carry and
 * show nothing; the since view shows the drop and the edit, whose
 * removed lines the old base can't place (baseLine), GitHub's LEFT line
 * can (CAR-277). Every method ends on the same tree (principle 7).
 */
async function baseChangedLine(method: "rebase" | "merge-base-in" | "squash") {
	const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
	const text = (ls: string[]) => `${ls.join("\n")}\n`;
	const fx = createGitFixture([
		{ message: "base", files: { "a.txt": text(lines) } },
	]);
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: fx.path,
			encoding: "utf8",
			stdio: "pipe",
			env: testGitEnv(),
		}).trim();
	const commit = (message: string, content: string[]) => {
		writeFileSync(join(fx.path, "a.txt"), text(content));
		git("commit", "--quiet", "-am", message);
		return git("rev-parse", "HEAD");
	};
	const pr = (ls: string[], upTo: 5 | 8) =>
		ls.map((l) =>
			l === "line 5" ? "five" : upTo === 8 && l === "line 8" ? "eight" : l,
		);
	const b1 = fx.shas[0] as string;
	commit("PR: five", pr(lines, 5));
	const h1 = commit("PR: eight", pr(lines, 8));
	git("checkout", "--quiet", "--detach", b1);
	const masterLines = lines.map((l) =>
		l === "line 30"
			? "thirty on master"
			: l === "line 35"
				? "thirty-five on master"
				: l,
	);
	const b2 = commit("base: lines 30 and 35", masterLines);
	const final = pr(masterLines, 8)
		.map((l) => (l === "thirty-five on master" ? "thirty-five, PR" : l))
		.filter((l) => l !== "thirty on master");
	if (method === "rebase") {
		commit("PR: five, rebased", pr(masterLines, 5));
		commit("PR: eight, rebased", pr(masterLines, 8));
	} else if (method === "merge-base-in") {
		git("checkout", "--quiet", "--detach", h1);
		git("merge", "--quiet", "--no-edit", b2);
	}
	const h2 = commit("PR: line 30 dropped, line 35 edited", final);
	const ps1 = await buildSnapshot(fx.path, b1, h1);
	const r = await buildSnapshot(fx.path, b2, h2);
	const traced = await traceRereview(
		fx.path,
		since(1, ps1, marked(ps1)),
		[],
		targetOf(r),
	);
	const { answer } = answerRereview(
		traced,
		since(1, ps1, marked(ps1)),
		[],
		targetOf(r),
	);
	return { traced, answer, r, cleanup: fx.cleanup };
}

describe.each(["merge-base-in", "squash"] as const)(
	"a line the base move changed, PS2 by %s (CAR-277)",
	(method) => {
		it("shows once, one unit each", async () => {
			const { traced, answer, r, cleanup } = await baseChangedLine(method);
			try {
				const rows = interdiffFileHunks(traced, r, answer, 0).hunks.flatMap(
					(h) => h.lines,
				);
				expect(
					rows.filter((l) => l.kind !== "context").map((l) => l.text),
				).toEqual([
					"thirty on master",
					"thirty-five on master",
					"thirty-five, PR",
				]);
				expect(answer.toRead).toEqual({ files: 1, clusters: 2 });
			} finally {
				cleanup();
			}
		});
	},
);

describe("a line the base move changed, shown removed in the since view (CAR-277)", () => {
	let cleanup = () => {};
	let traced: Traced;
	let answer: RereviewAnswer;
	let r: Snapshot;
	beforeAll(async () => {
		({ traced, answer, r, cleanup } = await baseChangedLine("rebase"));
	});
	afterAll(() => cleanup());

	/** The dropped line's cluster in the head. */
	const thirty = () => {
		const c = r.files[0]?.clusters.find((c) =>
			c.removed.includes("thirty on master"),
		);
		if (!c) throw new Error("no cluster");
		return c;
	};
	/** The since view's rows of the dropped line, and its cluster's pieces. */
	const view = (t: Traced = traced, target: Snapshot = r) => {
		const shown = interdiffFileHunks(t, target, answer, 0);
		const key = thirty().key;
		return {
			rows: shown.hunks.flatMap((h) =>
				h.lines
					.filter((l) => l.kind === "del" && l.clusterKey === key)
					.map(() => "shown"),
			),
			pieces: (shown.pieces ?? [])
				.filter((p) => p.key === key)
				.map((p) => p.owns),
		};
	};
	/** The shown row's old-side number (the interdiff's). */
	const shownOldNo = () => {
		const row = interdiffFileHunks(traced, r, answer, 0)
			.hunks.flatMap((h) => h.lines)
			.find((l) => l.kind === "del");
		return row?.oldNo as number;
	};
	/** `traced` with one line's map entries replaced. */
	const tampered = (
		edit: (keys: Traced["lineKeys"], oldNo: number) => void,
	): Traced => {
		const keys = structuredClone(traced.lineKeys);
		edit(keys, shownOldNo());
		return { ...traced, lineKeys: keys };
	};

	it("shows once: the shown row owns the line", () => {
		// The premise: the old base can't place it, GitHub's LEFT line can.
		const oldNo = shownOldNo();
		expect(traced.lineKeys.baseLine?.["a.txt"]?.[oldNo]).toBeUndefined();
		expect(traced.lineKeys.githubLeft?.["a.txt"]?.[oldNo]).toBe(30);
		// The tracer names it (and the edited line 35's) as the base move's.
		expect(traced.lineKeys.baseMoved?.["a.txt"]).toEqual([oldNo, oldNo + 5]);
		expect(view()).toEqual({ rows: ["shown"], pieces: [[[0, 1]]] });
		const rows = interdiffFileHunks(traced, r, answer, 0).hunks.flatMap(
			(h) => h.lines,
		);
		expect(rows.filter((l) => l.kind !== "context").map((l) => l.text)).toEqual(
			["thirty on master", "thirty-five on master", "thirty-five, PR"],
		);
		// One unit to read for each of lines 30 and 35, not two (lines 5 and 8 carry).
		expect(answer.toRead).toEqual({ files: 1, clusters: 2 });
	});

	it("the text differs at that place: the shown row owns nothing (the full diff has the line to read)", () => {
		const head = structuredClone(r);
		const c = head.files[0]?.clusters.find((c) => c.key === thirty().key);
		if (!c) throw new Error("no cluster");
		c.removed = ["thirty elsewhere"];
		expect(view(traced, head)).toEqual({ rows: ["shown"], pieces: [null] });
	});

	it("the fallback places it elsewhere: the shown row owns nothing (the full diff has the line to read)", () => {
		// Outside the cluster here. A same-text line elsewhere in the same
		// cluster would be accepted, by design: the text guard is the check,
		// and the cluster's true line then stays to read in the full diff.
		const t = tampered((keys, oldNo) => {
			(keys.githubLeft?.["a.txt"] as Record<number, number>)[oldNo] = 29;
		});
		expect(view(t)).toEqual({ rows: ["shown"], pieces: [null] });
	});

	it("no fallback (no LEFT line for it): the shown row owns nothing (the full diff has the line to read)", () => {
		const t = tampered((keys, oldNo) => {
			delete keys.githubLeft?.["a.txt"]?.[oldNo];
		});
		expect(view(t)).toEqual({ rows: ["shown"], pieces: [null] });
	});

	it("a line the compared patch set added never takes the fallback: the shown row owns nothing (the full diff has the line to read)", () => {
		const t = tampered((keys, oldNo) => {
			keys.old["a.txt"] = { ...keys.old["a.txt"], [oldNo]: "ps1-cluster" };
		});
		expect(view(t)).toEqual({ rows: ["shown"], pieces: [null] });
	});

	it("a base line the old base already places for another row: the fallback never takes it, both rows stay", () => {
		// Repeated lines, two diffs: the old base places another row at base
		// line 30 while GitHub's LEFT line puts this one there too. The
		// positive placement wins; this row owns nothing.
		const t = tampered((keys) => {
			(keys.baseLine?.["a.txt"] as Record<number, number>)[1] = 30;
		});
		expect(view(t)).toEqual({ rows: ["shown"], pieces: [null] });
	});

	it("an empty placement map (no head file pairs with the patch set's) turns no fallback on: the shown row owns nothing (the full diff has the line to read)", () => {
		const t = tampered((keys) => {
			(keys.baseLine as Record<string, Record<number, number>>)["a.txt"] = {};
			delete keys.baseMoved?.["a.txt"];
		});
		expect(view(t)).toEqual({ rows: ["shown"], pieces: [null] });
	});

	it("a line the tracer doesn't name as the base move's (an older cache entry) takes no fallback: the shown row owns nothing (the full diff has the line to read)", () => {
		const t = tampered((keys) => {
			delete keys.baseMoved;
		});
		expect(view(t)).toEqual({ rows: ["shown"], pieces: [null] });
	});

	it("a file with no placement map at all fails closed: the shown row owns nothing (the full diff has the line to read)", () => {
		const t = tampered((keys) => {
			delete keys.baseLine?.["a.txt"];
		});
		expect(view(t)).toEqual({ rows: ["shown"], pieces: [null] });
	});
});

describe("RereviewCache", () => {
	it("serves from memory, then from disk in a new instance; a corrupt or foreign file is a miss", async () => {
		const dir = mkdtempSync(join(tmpdir(), "crb-rereview-cache-"));
		try {
			const key = rereviewKey("a".repeat(64), "b".repeat(64));
			const cache = new RereviewCache<{ n: number }>(dir);
			expect(await cache.get(key)).toBeNull();
			await cache.set(key, { n: 1 });
			expect(await cache.get(key)).toEqual({ n: 1 });
			expect(await new RereviewCache<{ n: number }>(dir).get(key)).toEqual({
				n: 1,
			});
			expect(
				await new RereviewCache(dir).get(
					rereviewKey("a".repeat(64), "c".repeat(64)),
				),
			).toBeNull();
			const [file = ""] = execFileSync("ls", [dir], { encoding: "utf8" })
				.trim()
				.split("\n");
			expect(file).toMatch(/^[0-9a-f]{64}\.json$/);
			writeFileSync(join(dir, file), "{nope");
			expect(await new RereviewCache(dir).get(key)).toBeNull();
			writeFileSync(
				join(dir, file),
				JSON.stringify({ key: "other", value: 1 }),
			);
			expect(await new RereviewCache(dir).get(key)).toBeNull();
			// The memory copy stands whatever the disk says.
			expect(await cache.get(key)).toEqual({ n: 1 });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("the engine's cost", () => {
	/**
	 * A PR of `count` 60-line files, three lines changed in each, then a
	 * push that changes one more line in every 40th file; and a run of the
	 * engine over it (its trace and its answer).
	 */
	const pr = async (count: number) => {
		const files: Record<string, string> = {};
		const changed: Record<string, string> = {};
		const again: Record<string, string> = {};
		const body = (n: number, marks: number[]) =>
			`${Array.from({ length: 60 }, (_, i) => (marks.includes(i) ? `file ${n} line ${i + 1} changed` : `file ${n} line ${i + 1}`)).join("\n")}\n`;
		for (let n = 0; n < count; n++) {
			files[`src/f${n}.txt`] = body(n, []);
			changed[`src/f${n}.txt`] = body(n, [4, 20, 45]);
			again[`src/f${n}.txt`] = body(
				n,
				n % 40 === 0 ? [4, 20, 45, 50] : [4, 20, 45],
			);
		}
		const fx = createGitFixture([
			{ message: "base", files },
			{ message: "PR", files: changed },
			{ message: "PR: more", files: again },
		]);
		const [b0, h1, h2] = fx.shas as [string, string, string];
		const ps1 = await buildSnapshot(fx.path, b0, h1);
		const r = await buildSnapshot(fx.path, b0, h2);
		expect(ps1.files).toHaveLength(count);
		const states = marked(ps1);
		const trace = () =>
			traceRereview(fx.path, since(1, ps1, states), [], targetOf(r));
		const traced = await trace();
		const answer = () =>
			answerRereview(traced, since(1, ps1, states), [], targetOf(r)).answer;
		return { fx, trace, answer };
	};

	// Two PRs, built once for both tests (the fixtures are most of the time).
	let large: Awaited<ReturnType<typeof pr>>;
	let small: Awaited<ReturnType<typeof pr>>;
	beforeAll(async () => {
		large = await pr(200);
		small = await pr(50);
	});
	afterAll(() => {
		large?.fx.cleanup();
		small?.fx.cleanup();
	});

	it("answers a 200-file PR in linear time", () => {
		// Git is out of the loop (traced once, above): the answer's CPU
		// against four answers over a PR a quarter the size (CLAUDE.md):
		// linear is about 1x, a cost quadratic in the files 4x.
		const { best, ratio } = bestCpuRatio(large.answer, repeat(4, small.answer));
		console.info(
			`engine answer CPU for 200 files: ${(best / 1000).toFixed(1)} ms, ${ratio.toFixed(2)}x four 50-file answers`,
		);
		expect(ratio).toBeLessThan(2);
		const answer = large.answer();
		expect(answer.toRead).toEqual({ files: 5, clusters: 5 });
		expect(
			answer.files
				.flatMap((f) => f.clusters)
				.filter((c) => c.kind === "carried"),
		).toHaveLength(600);
		execFileSync("git", ["-C", large.fx.path, "status"], {
			env: testGitEnv(),
		});
	});

	it("traces a 200-file PR without git work per file", async () => {
		// A trace runs a fixed number of git commands, whatever the PR's
		// size; spawning and reading them is most of this thread's CPU for
		// 50 files. Against one 50-file trace, that is about 1.15x; a git
		// command per file (about 1 ms here each) would be about 4x. Too
		// coarse for the trace's own per-file work: a quadratic step there
		// fails only once it adds about 10 ms at 200 files.
		const { best, ratio, times } = await bestCpuRatioAsync(
			large.trace,
			small.trace,
		);
		// One trace's CPU: a side below the helper's floor runs `times` traces.
		const one = best / times;
		console.info(
			`engine trace CPU for 200 files: ${(one / 1000).toFixed(0)} ms, ${ratio.toFixed(2)}x a 50-file trace`,
		);
		expect(ratio).toBeLessThan(2);
		// The absolute backstop CLAUDE.md allows: both sides pay the fixed
		// per-run cost, so the ratio can't see it grow, even 100x. One
		// 200-file trace measured 16-27 ms CPU on the dev machine and
		// 15-35 ms on CI over 10 runs; 250 ms is about 7x CI's slowest.
		expect(one).toBeLessThan(250_000);
	});
});

describe("toRead.withoutWhitespaceOnly (CAR-247)", () => {
	const text = (ls: string[]) => `${ls.join("\n")}\n`;
	const body = (name: string) =>
		Array.from({ length: 12 }, (_, i) => `${name} ${i + 1}`);
	const run = async (
		path: string,
		base: string,
		ps1Head: string,
		head: string,
		states: (s: Snapshot) => Map<string, StateEntry>,
	) => {
		const ps1 = await buildSnapshot(path, base, ps1Head);
		const r = await buildSnapshot(path, base, head);
		const { answer } = await computeRereview(
			path,
			since(1, ps1, states(ps1)),
			[],
			targetOf(r),
		);
		return answer;
	};

	it("without an interdiff: every cluster is to read, and the switch on leaves out the whitespace-only ones", async () => {
		const fx = createGitFixture([
			{
				message: "base",
				files: { "a.ts": text(body("a")), "b.ts": text(body("b")) },
			},
			{
				message: "head",
				files: {
					// a.ts: a re-indent at line 2, a real change at line 9.
					"a.ts": text(
						body("a").map((l, i) =>
							i === 1 ? `  ${l}` : i === 8 ? "a nine!" : l,
						),
					),
					// b.ts: only a re-indent.
					"b.ts": text(body("b").map((l, i) => (i === 4 ? `  ${l}` : l))),
				},
			},
		]);
		try {
			const [b0, h1] = fx.shas as [string, string];
			const r = await buildSnapshot(fx.path, b0, h1);
			const traced: Traced = {
				shape: {
					code: "S4c",
					commits: 1,
					identical: false,
					conflicts: [],
					virtualRebase: "unrelated",
					virtualHead: null,
				},
				interdiff: { status: "unavailable", reason: "unrelated" },
				traced: [],
				earlier: [],
				lineKeys: { old: {}, new: {}, base: {}, baseLine: {} },
				layoutMaps: {},
			};
			const { answer } = answerRereview(
				traced,
				since(1, r, new Map()),
				[],
				targetOf(r),
			);
			expect(answer.toRead).toEqual({
				files: 2,
				clusters: 3,
				withoutWhitespaceOnly: { files: 1, clusters: 1 },
			});
			expect(
				answer.files.map((f) =>
					f.clusters.map((c) => c.whitespaceOnly === true),
				),
			).toEqual([[true, false], [true]]);
		} finally {
			fx.cleanup();
		}
	});

	it("is absent when the count is the same: nothing whitespace-only to leave out", async () => {
		const h = createRereviewHistory();
		try {
			const ps1 = await buildSnapshot(h.path, h.b0, h.p2);
			const r = await buildSnapshot(h.path, h.b0, h.h3);
			const { answer } = await computeRereview(
				h.path,
				since(1, ps1, marked(ps1)),
				[],
				targetOf(r),
			);
			expect(answer.toRead).toEqual({ files: 1, clusters: 1 });
			expect("withoutWhitespaceOnly" in answer.toRead).toBe(false);
			expect(
				answer.files.flatMap((f) => f.clusters).some((c) => c.whitespaceOnly),
			).toBe(false);
		} finally {
			h.cleanup();
		}
	});

	it("a file whose only to-read units are whitespace-only drops out of files; a re-indent of a change nobody marked at PS1 stays counted (CAR-218)", async () => {
		const fx = createGitFixture([
			{
				message: "base",
				files: {
					"a.ts": text(body("a")),
					"c.ts": text(body("c")),
				},
			},
			{
				message: "ps1",
				files: {
					// a.ts: PS1 leaves it alone; c.ts: PS1 changes line 3.
					"a.ts": text(body("a")),
					"c.ts": text(body("c").map((l, i) => (i === 2 ? "c three" : l))),
				},
			},
			{
				message: "ps2",
				files: {
					// Both only re-indented since PS1.
					"a.ts": text(body("a").map((l, i) => (i === 5 ? `  ${l}` : l))),
					"c.ts": text(body("c").map((l, i) => (i === 2 ? "  c three" : l))),
				},
			},
		]);
		try {
			const [b0, h1, h2] = fx.shas as [string, string, string];
			const answer = await run(fx.path, b0, h1, h2, () => new Map());
			// Nothing marked at PS1: a.ts's re-indent is whitespace-only (it
			// left the line alone); c.ts's re-indent of a line PS1 changed
			// and nobody read is a change to read.
			// c.ts's re-indent is one unit (the line PS1 had, the line now).
			// PS1's removal of the base's `c 3`, never read there, is
			// unchanged since: the full diff's to count (CAR-444).
			expect(answer.toRead).toEqual({
				files: 2,
				clusters: 2,
				withoutWhitespaceOnly: { files: 1, clusters: 1 },
			});
			// The same judgement per cluster, for the verdict's since line
			// (CAR-266): a.ts's re-indent is whitespace-only, c.ts's is not.
			const flags = answer.files.map((f) =>
				f.clusters
					.filter((c) => c.kind === "reworked" || c.kind === "new")
					.map((c) => c.whitespaceOnly === true),
			);
			expect(flags).toEqual([[true], [false]]);
		} finally {
			fx.cleanup();
		}
	});

	it("a conflicted file keeps counting as a file while a file of only whitespace-only units drops out", async () => {
		const fx = createGitFixture([
			{
				message: "base",
				files: { "a.ts": text(body("a")), "b.ts": text(body("b")) },
			},
		]);
		try {
			const git = (...args: string[]) =>
				execFileSync("git", args, {
					cwd: fx.path,
					encoding: "utf8",
					stdio: "pipe",
					env: testGitEnv(),
				}).trim();
			const commit = (
				message: string,
				content: string[],
				other = body("b"),
			) => {
				writeFileSync(join(fx.path, "a.ts"), text(content));
				writeFileSync(join(fx.path, "b.ts"), text(other));
				git("commit", "--quiet", "-am", message);
				return git("rev-parse", "HEAD");
			};
			const b1 = fx.shas[0] as string;
			const h1 = commit(
				"PS1",
				body("a").map((l, i) => (i === 4 ? "a five" : l)),
			);
			git("checkout", "--quiet", "--detach", b1);
			// Master changes the same line otherwise: PS1 conflicts on it.
			const b2 = commit(
				"master",
				body("a").map((l, i) => (i === 4 ? "master five" : l)),
			);
			// PS2, on B2: a.ts takes master's line and re-indents another;
			// b.ts, which PS1 left alone, is only re-indented.
			const h2 = commit(
				"PS2",
				body("a").map((l, i) =>
					i === 4 ? "master five" : i === 8 ? `  ${l}` : l,
				),
				body("b").map((l, i) => (i === 6 ? `  ${l}` : l)),
			);
			const ps1 = await buildSnapshot(fx.path, b1, h1);
			const r = await buildSnapshot(fx.path, b2, h2);
			const { answer } = await computeRereview(
				fx.path,
				since(1, ps1, marked(ps1)),
				[],
				targetOf(r),
			);
			expect(answer.files.map((f) => f.conflict)).toEqual([true, false]);
			expect(answer.toRead).toEqual({
				files: 2,
				clusters: 2,
				withoutWhitespaceOnly: { files: 1, clusters: 1 },
			});
		} finally {
			fx.cleanup();
		}
	});
});

describe("an added file cut at blank lines, in the since view (CAR-235)", () => {
	const added = "one\n\ntwo\n\nthree\n";
	let fx: ReturnType<typeof createGitFixture>;
	beforeAll(() => {
		fx = createGitFixture([
			{ message: "base", files: { "a.txt": "a\n" } },
			{ message: "ps1", files: { "a.txt": "A\n" } },
			{ message: "ps2", files: { "new.txt": added } },
		]);
	});
	afterAll(() => fx.cleanup());
	const sha = (i: number) => () => fx.shas[i] as string;
	const [b0, p1, p2] = [sha(0), sha(1), sha(2)];

	it("a file added since the compared patch set reads as one new unit per block", async () => {
		const ps1 = await buildSnapshot(fx.path, b0(), p1());
		const r = await buildSnapshot(fx.path, b0(), p2());
		const file = r.files.find((f) => f.path === "new.txt");
		expect(file?.clusters.map((c) => c.added)).toEqual([
			["one", ""],
			["two", ""],
			["three"],
		]);
		const { answer } = await computeRereview(
			fx.path,
			since(1, ps1, marked(ps1)),
			[],
			targetOf(r),
		);
		expect(kinds(answer)).toEqual({
			"a.txt": ["carried:1"],
			"new.txt": ["new", "new", "new"],
		});
		expect(answer.toRead).toEqual({ files: 1, clusters: 3 });
	});

	it("an added file reviewed whole at the compared patch set carries onto every piece", async () => {
		const ps1 = await buildSnapshot(fx.path, b0(), p2());
		const r = await buildSnapshot(fx.path, b0(), p2());
		const { answer } = await computeRereview(
			fx.path,
			since(1, ps1, marked(ps1)),
			[],
			targetOf(r),
		);
		expect(kinds(answer)["new.txt"]).toEqual([
			"carried:1",
			"carried:1",
			"carried:1",
		]);
		expect(answer.toRead).toEqual({ files: 0, clusters: 0 });
	});
});

describe("where a gone cluster was (CAR-538)", () => {
	const C_LINES = Array.from({ length: 40 }, (_, i) => `c ${i + 1}`);
	const cTxt = (changes: Record<number, string>) =>
		`${C_LINES.map((l, i) => changes[i + 1] ?? l).join("\n")}\n`;
	const TOP = "top 1\ntop 2\ntop 3\ntop 4\ntop 5\n";
	const D_LINES = Array.from({ length: 10 }, (_, i) => `d ${i + 1}`);
	const dTxt = (lines: string[]) => `${lines.join("\n")}\n`;
	let fx: ReturnType<typeof createGitFixture>;
	let at: Record<string, string>;
	beforeAll(() => {
		fx = createGitFixture([
			{
				message: "base",
				files: {
					"a.txt": aTxt({}),
					"c.txt": cTxt({}),
					"d.txt": dTxt(D_LINES),
				},
			},
		]);
		const git = (...args: string[]) =>
			execFileSync("git", args, {
				cwd: fx.path,
				encoding: "utf8",
				stdio: "pipe",
				env: testGitEnv(),
			}).trim();
		const commit = (
			from: string,
			message: string,
			files: Record<string, string | null>,
		) => {
			git("checkout", "--quiet", "--detach", from);
			for (const [name, content] of Object.entries(files)) {
				if (content === null) git("rm", "-q", name);
				else writeFileSync(join(fx.path, name), content);
			}
			git("add", "--all");
			git("commit", "--quiet", "-m", message);
			return git("rev-parse", "HEAD");
		};
		const b0 = fx.shas[0] as string;
		const ps1 = {
			"a.txt": aTxt({ 10: "ten", 30: "thirty" }),
			"new.txt": "n1\nn2\n",
			"c.txt": cTxt({ 2: "two", 30: "thirty" }),
			// Line 5 removed: a cluster with removed lines only.
			"d.txt": dTxt(D_LINES.filter((_, i) => i !== 4)),
		};
		const p1 = commit(b0, "PR", ps1);
		// The push took back line 10: its cluster is gone.
		const dropped = commit(p1, "PR: line 10 back", {
			"a.txt": aTxt({ 30: "thirty" }),
		});
		// The base moved on (five lines on top), the PR rebased onto it and
		// line 10 taken back: line 10 of PS1 is line 15 now.
		const b1 = commit(b0, "base: top", { "a.txt": TOP + aTxt({}) });
		const moved = commit(b1, "PR, rebased", {
			"a.txt": TOP + aTxt({ 30: "thirty" }),
			"new.txt": ps1["new.txt"],
			"c.txt": ps1["c.txt"],
			"d.txt": ps1["d.txt"],
		});
		// a.txt renamed to b.txt, line 10 taken back.
		const renamed = commit(p1, "PR: rename", {
			"a.txt": null,
			"b.txt": aTxt({ 30: "thirty" }),
		});
		// new.txt deleted since (back to the base), and c.txt deleted.
		const deleted = commit(p1, "PR: drop new.txt and c.txt", {
			"new.txt": null,
			"c.txt": null,
		});
		// c.txt back to the base: both its clusters are gone. d.txt's line 5
		// put back (line 9 changed keeps the file in the diff): its
		// removal-only cluster is gone.
		const restored = commit(p1, "PR: c.txt and d.txt's line 5 back", {
			"c.txt": cTxt({}),
			"d.txt": dTxt(D_LINES.map((l, i) => (i === 8 ? "d 9 changed" : l))),
		});
		at = { b0, b1, p1, dropped, moved, renamed, deleted, restored };
	});
	afterAll(() => fx.cleanup());

	const answerOf = async (base: string, head: string) => {
		const ps1 = await buildSnapshot(fx.path, at.b0 as string, at.p1 as string);
		const to = await buildSnapshot(fx.path, base, head);
		const { answer } = await computeRereview(
			fx.path,
			since(1, ps1, marked(ps1)),
			[],
			targetOf(to),
		);
		return { ps1, answer };
	};
	/** `was` is on every gone cluster and on no other. */
	const wasOnGoneOnly = (answer: RereviewAnswer) => {
		for (const f of answer.files) {
			for (const c of f.clusters) {
				expect(c.was !== undefined, `${f.path} ${c.kind}`).toBe(
					c.kind === "gone",
				);
			}
		}
	};
	const gone = (answer: RereviewAnswer) =>
		answer.files.flatMap((f) =>
			f.clusters
				.filter((c) => c.kind === "gone")
				.map((c) => ({ at: f.path, key: c.key, was: c.was })),
		);

	it("a push takes back a whole cluster: `was` holds its rows in PS1's own diff; carried ones have none", async () => {
		const { ps1, answer } = await answerOf(
			at.b0 as string,
			at.dropped as string,
		);
		expect(gone(answer)).toEqual([
			{
				at: "a.txt",
				key: keyOf(ps1, "a.txt", 10),
				was: { path: "a.txt", old: [10, 11], new: [10, 11] },
			},
		]);
		expect(kinds(answer)["a.txt"]).toEqual(["carried:1", "gone:1"]);
		wasOnGoneOnly(answer);
	});

	it("the base moved between the patch sets: still PS1's own numbers, not the new base's", async () => {
		const { ps1, answer } = await answerOf(at.b1 as string, at.moved as string);
		expect(gone(answer)).toEqual([
			{
				at: "a.txt",
				key: keyOf(ps1, "a.txt", 10),
				was: { path: "a.txt", old: [10, 11], new: [10, 11] },
			},
		]);
		wasOnGoneOnly(answer);
	});

	it("a file renamed since: `was.path` is its PS1 path, under the file it became", async () => {
		const { ps1, answer } = await answerOf(
			at.b0 as string,
			at.renamed as string,
		);
		expect(gone(answer)).toEqual([
			{
				at: "b.txt",
				key: keyOf(ps1, "a.txt", 10),
				was: { path: "a.txt", old: [10, 11], new: [10, 11] },
			},
		]);
		wasOnGoneOnly(answer);
	});

	it("files deleted since: every gone cluster of them has `was`", async () => {
		const { ps1, answer } = await answerOf(
			at.b0 as string,
			at.deleted as string,
		);
		const all = gone(answer);
		expect(all.filter((g) => g.at === "new.txt")).toEqual([
			{
				at: "new.txt",
				key: keyOf(ps1, "new.txt"),
				was: { path: "new.txt", old: [1, 1], new: [1, 3] },
			},
		]);
		for (const g of all) {
			const source = ps1.files
				.find((f) => f.path === g.was?.path)
				?.clusters.find((c) => c.key === g.key);
			expect(source, g.key).toBeDefined();
		}
		wasOnGoneOnly(answer);
	});

	it("two gone clusters in one file, and one of removed lines only (its new side the empty range where the line was)", async () => {
		const { ps1, answer } = await answerOf(
			at.b0 as string,
			at.restored as string,
		);
		// d.txt is in the head's diff, so it's listed first; c.txt isn't.
		expect(gone(answer)).toEqual([
			{
				at: "d.txt",
				key: keyOf(ps1, "d.txt"),
				was: { path: "d.txt", old: [5, 6], new: [5, 5] },
			},
			{
				at: "c.txt",
				key: keyOf(ps1, "c.txt", 2),
				was: { path: "c.txt", old: [2, 3], new: [2, 3] },
			},
			{
				at: "c.txt",
				key: keyOf(ps1, "c.txt", 30),
				was: { path: "c.txt", old: [30, 31], new: [30, 31] },
			},
		]);
		wasOnGoneOnly(answer);
	});

	it("a file-level cluster is old [0, 1], new empty", () => {
		const level = {
			key: "k",
			kind: "file" as const,
			label: "Mode changed",
			oldStart: 0,
			oldCount: 0,
			newStart: 0,
			newCount: 0,
			removed: [],
			added: [],
			lines: 0,
		};
		expect(wasOf("x.sh", level)).toEqual({
			path: "x.sh",
			old: [0, 1],
			new: [0, 0],
		});
	});
});
