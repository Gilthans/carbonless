import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { hunkItems } from "./hunkPairs";
import { fromIndexes, type LineRanges } from "./lineRanges";
import { blockOfLine, markdownBlocks } from "./markdownBlocks";
import type { SincePiece } from "./pieces";
import {
	changeFor,
	clusterAt,
	crossOffChange,
	cutRunsAtBlocks,
	cutRunsAtLayout,
	fitRanges,
	hunkPartners,
	keptCarry,
	lineIndex,
	lineRuns,
	markRest,
	partFinishes,
	partlyCrossed,
	partlyMarked,
	partReset,
	pieceRanges,
	pieceState,
	reviewedCount,
	sinceFileChange,
	sinceMarkKey,
	sinceMarkRest,
	sinceOnlyPieces,
	sinceOnlyState,
	sincePieces,
	sinceToggleChange,
	sinceUnits,
	toggleChange,
	viewOfLines,
} from "./pieces";
import type { Cluster, ClusterView, DiffLine, SinceMark } from "./types";

/** A cluster replacing old lines 10–11 (two) with new lines 20–29 (ten). */
const cluster: Cluster = {
	key: "k".repeat(64),
	kind: "lines",
	oldStart: 10,
	oldCount: 2,
	newStart: 20,
	newCount: 10,
	removed: ["old a", "old b"],
	added: Array.from({ length: 10 }, (_, i) => `new ${i}`),
	lines: 12,
};
const view = (patch: Partial<ClusterView> = {}): ClusterView => ({
	...cluster,
	state: "unreviewed",
	...patch,
});
const add = (newNo: number): DiffLine => ({
	kind: "add",
	newNo,
	text: `new ${newNo - 20}`,
});
const del = (oldNo: number, text: string): DiffLine => ({
	kind: "del",
	oldNo,
	text,
});

describe("pieces of a cluster", () => {
	it("indexes the cluster's own lines: removed first, then added", () => {
		expect(lineIndex(cluster, del(10, "old a"))).toBe(0);
		expect(lineIndex(cluster, del(11, "old b"))).toBe(1);
		expect(lineIndex(cluster, add(20))).toBe(2);
		expect(lineIndex(cluster, add(29))).toBe(11);
		expect(lineIndex(cluster, add(30))).toBeUndefined();
		expect(lineIndex(cluster, del(12, "x"))).toBeUndefined();
		// Lines just before the cluster are none of its lines either.
		expect(lineIndex(cluster, add(19))).toBeUndefined();
		expect(lineIndex(cluster, del(9, "x"))).toBeUndefined();
		expect(
			lineIndex(cluster, { kind: "context", oldNo: 10, newNo: 20 }),
		).toBeUndefined();
	});

	const vouched = { vouched: () => true };

	it("splits the cluster among its pieces, every line owned once, unshown lines unchanged since a reviewed one to the piece before them", () => {
		// Three pieces: new lines 21, 25–26 and 28 changed since; the rest
		// unchanged since lines reviewed on the compared patch set.
		const ranges = pieceRanges(
			cluster,
			[[add(21)], [add(25), add(26)], [add(28)]],
			vouched,
		);
		expect(ranges).toEqual([
			[[0, 7]], // removed 0–1, added 20–24 (indexes 2–6)
			[[7, 10]], // added 25–27
			[[10, 12]], // added 28–29
		]);
	});

	it("gives a removed line to the piece that shows it, by its place in the base (the since view numbers it in the compared head)", () => {
		const ranges = pieceRanges(
			cluster,
			[[add(22)], [del(57, "old b"), add(27)]],
			{ ...vouched, baseNo: (l) => (l.oldNo === 57 ? 11 : undefined) },
		);
		expect(ranges).toEqual([
			[
				[0, 1],
				[2, 9],
			],
			[
				[1, 2],
				[9, 12],
			],
		]);
	});

	it("a piece showing none of the cluster's lines owns nothing", () => {
		expect(
			pieceRanges(cluster, [[del(3, "gone line")], [add(24)]], vouched),
		).toEqual([null, [[0, 12]]]);
		expect(pieceRanges(cluster, [[del(3, "gone line")]])).toEqual([null]);
		expect(
			pieceRanges({ ...cluster, kind: "file", lines: 0 }, [[add(24)]]),
		).toEqual([null]);
	});

	it("fails closed: an unshown line not unchanged since a reviewed one joins no piece, so ticking them all leaves it unreviewed", () => {
		// New lines 23 and 24 (indexes 5, 6) match no reviewed line then.
		const ranges = pieceRanges(
			cluster,
			[[add(21)], [add(25), add(26)], [add(28)]],
			{ vouched: (i) => i !== 5 && i !== 6 },
		);
		expect(ranges).toEqual([[[0, 5]], [[7, 10]], [[10, 12]]]);
		// With nothing vouched, each piece owns what it shows, nothing more.
		expect(
			pieceRanges(cluster, [[add(21)], [add(25), add(26)], [add(28)]]),
		).toEqual([[[3, 4]], [[7, 9]], [[10, 11]]]);
	});

	it("a removed line the engine can't place in the base (the compared patch set added it) is never one of the cluster's", () => {
		expect(
			pieceRanges(cluster, [[del(57, "old b")]], { baseNo: () => undefined }),
		).toEqual([null]);
	});

	it("without the engine's placement, a shown removed line is none of the cluster's (never read in the full diff's numbering)", () => {
		// del(10, "old a") would be index 0 in the full diff's numbering.
		expect(pieceRanges(cluster, [[del(10, "old a")]])).toEqual([null]);
	});

	it("never by text: a shown blank line owns its own place, not an unshown twin (principle 2)", () => {
		const twins: Cluster = {
			...cluster,
			oldStart: 10,
			oldCount: 4,
			newCount: 1,
			removed: ["x", "", "y", ""],
			added: ["n0"],
			lines: 5,
		};
		// Base line 11 (index 1), numbered 13 in the compared head (two lines added above).
		const shown = [del(13, "")];
		expect(
			pieceRanges(twins, [shown], {
				baseNo: (l) => (l.oldNo === 13 ? 11 : undefined),
			}),
		).toEqual([[[1, 2]]]);
		// Unmapped: nothing, never the twin at index 3.
		expect(pieceRanges(twins, [shown], { baseNo: () => undefined })).toEqual([
			null,
		]);
		// A place whose text differs owns nothing either.
		expect(pieceRanges(twins, [shown], { baseNo: () => 10 })).toEqual([null]);
	});

	it("a piece is reviewed when its cluster is, or every line it owns is", () => {
		const piece: [number, number][] = [[7, 10]];
		expect(pieceState(view({ state: "reviewed" }), piece)).toBe("reviewed");
		expect(pieceState(view({ state: "crossed-off" }), piece)).toBe(
			"crossed-off",
		);
		expect(pieceState(view(), piece)).toBe("unreviewed");
		expect(pieceState(view({ reviewedLines: [[6, 10]] }), piece)).toBe(
			"reviewed",
		);
		expect(pieceState(view({ reviewedLines: [[8, 12]] }), piece)).toBe(
			"unreviewed",
		);
	});

	it("ticking a piece adds its lines only; ticking the last makes the cluster reviewed; unticking one takes its lines away", () => {
		const a: [number, number][] = [[0, 7]];
		const b: [number, number][] = [[7, 10]];
		const c: [number, number][] = [[10, 12]];
		const k = cluster.key;
		expect(toggleChange(view(), b)).toEqual({
			key: k,
			state: "unreviewed",
			reviewedLines: b,
		});
		expect(toggleChange(view({ reviewedLines: [[7, 12]] }), a)).toEqual({
			key: k,
			state: "reviewed",
		});
		expect(toggleChange(view({ state: "reviewed" }), b)).toEqual({
			key: k,
			state: "unreviewed",
			reviewedLines: [
				[0, 7],
				[10, 12],
			],
		});
		expect(toggleChange(view({ reviewedLines: c }), c)).toEqual({
			key: k,
			state: "unreviewed",
		});
		// A carried mark is the cluster's: unticking a piece keeps the rest.
		expect(
			toggleChange(
				view({ state: "reviewed", carried: { from: 1, rule: "exact" } }),
				c,
			),
		).toEqual({ key: k, state: "unreviewed", reviewedLines: [[0, 10]] });
	});

	it("without a piece the checkbox is the whole cluster's: mixed and unreviewed to reviewed, reviewed to unreviewed, crossed off undone", () => {
		const k = cluster.key;
		expect(toggleChange(view({ reviewedLines: [[0, 3]] }))).toEqual({
			key: k,
			state: "reviewed",
		});
		expect(toggleChange(view())).toEqual({ key: k, state: "reviewed" });
		expect(toggleChange(view({ state: "reviewed" }))).toEqual({
			key: k,
			state: "unreviewed",
		});
		expect(toggleChange(view({ state: "crossed-off" }))).toEqual({
			key: k,
			state: "unreviewed",
		});
	});

	it("a partly crossed-off cluster (a cross-off carried in part, CAR-513): its box crosses off the rest, never reviews", () => {
		const k = cluster.key;
		// PS1 crossed off; PS2 grew it: two lines carried crossed off.
		const carried = view({
			crossedLines: [[3, 5]],
			linesCarried: { from: 1, lines: [[3, 5]] },
		});
		expect(partlyMarked(carried)).toBe(true);
		expect(partlyCrossed(carried)).toBe(true);
		expect(reviewedCount(carried)).toBe(0);
		// The whole box: crossed off whole, the carried lines yours.
		expect(toggleChange(carried)).toEqual({ key: k, state: "crossed-off" });
		// The same for cross-offs made one piece at a time.
		expect(toggleChange(view({ crossedLines: [[7, 10]] }))).toEqual({
			key: k,
			state: "crossed-off",
		});
		// Undone from there to unreviewed, as any cross-off.
		expect(toggleChange(view({ state: "crossed-off" }))).toEqual({
			key: k,
			state: "unreviewed",
		});
		// Not partly crossed off: any reviewed line, or nothing marked.
		expect(partlyCrossed(view({ reviewedLines: [[0, 1]] }))).toBe(false);
		expect(
			partlyCrossed(view({ reviewedLines: [[0, 1]], crossedLines: [[3, 5]] })),
		).toBe(false);
		expect(partlyCrossed(view())).toBe(false);
		expect(partlyCrossed(view({ state: "crossed-off" }))).toBe(false);
	});

	it("the full diff's Mark remaining reviewed reviews only unmarked lines: a carried cross-off stays crossed off and carried (CAR-557)", () => {
		const k = cluster.key;
		// PS1 crossed off; PS2 grew it: two lines carried crossed off.
		const carried = view({
			crossedLines: [[3, 5]],
			linesCarried: { from: 1, lines: [[3, 5]] },
		});
		expect(markRest([carried])).toEqual([
			{
				key: k,
				state: "unreviewed",
				reviewedLines: [
					[0, 3],
					[5, 12],
				],
				crossedLines: [[3, 5]],
			},
		]);
		// Crossed off by hand, one piece at a time: the same, by lines.
		expect(markRest([view({ crossedLines: [[7, 10]] })])).toEqual([
			{
				key: k,
				state: "unreviewed",
				reviewedLines: [
					[0, 7],
					[10, 12],
				],
				crossedLines: [[7, 10]],
			},
		]);
		// Partly reviewed alone: reviewed whole, as before.
		expect(markRest([view({ reviewedLines: [[0, 2]] })])).toEqual([
			{ key: k, state: "reviewed" },
		]);
		// Unmarked: a whole mark; marked whole: untouched.
		expect(
			markRest([
				view(),
				view({ key: "x", state: "reviewed" }),
				view({ key: "y", state: "crossed-off" }),
			]),
		).toEqual([{ key: k, state: "reviewed" }]);
		// A file-level cluster: a whole mark.
		expect(markRest([{ ...view(), kind: "file", lines: 0 }])).toEqual([
			{ key: k, state: "reviewed" },
		]);
		// Nothing left unmarked (a carry-shaped view): no change.
		expect(
			markRest([
				view({
					reviewedLines: [[0, 3]],
					crossedLines: [[3, 12]],
					linesCarried: { from: 1, lines: [[3, 12]] },
				}),
			]),
		).toEqual([]);
	});

	it("the since view of a partly carried cross-off: each shown piece marks only its lines, the carried cross-offs stay crossed off (CAR-513)", () => {
		const k = cluster.key;
		const carried = view({
			crossedLines: [[3, 5]],
			linesCarried: { from: 1, lines: [[3, 5]] },
		});
		// The shown pieces own the lines new since PS1, not the carried ones.
		const a: LineRanges = [[0, 3]];
		const b: LineRanges = [[5, 12]];
		expect(pieceState(carried, a)).toBe("unreviewed");
		expect(toggleChange(carried, a)).toEqual({
			key: k,
			state: "unreviewed",
			reviewedLines: a,
			crossedLines: [[3, 5]],
		});
		// Crossing one off: partly crossed off, the carry kept.
		expect(crossOffChange(carried, b)).toEqual({
			key: k,
			state: "unreviewed",
			crossedLines: [[3, 12]],
		});
		// Mark remaining crossed off: every shown line, the carry kept as
		// lines (it stays the engine's, CAR-333).
		expect(
			sinceMarkRest(
				[carried],
				[
					{ key: k, owns: a },
					{ key: k, owns: b },
				],
				"crossed-off",
			),
		).toEqual([{ key: k, state: "unreviewed", crossedLines: [[0, 12]] }]);
	});

	it("a cluster partly reviewed and partly crossed off reads partly reviewed: its box reviews it whole (CAR-513, CAR-333)", () => {
		const k = cluster.key;
		const mixed = view({ reviewedLines: [[0, 3]], crossedLines: [[3, 5]] });
		expect(partlyMarked(mixed)).toBe(true);
		expect(partlyCrossed(mixed)).toBe(false);
		expect(toggleChange(mixed)).toEqual({ key: k, state: "reviewed" });
		// Carried that way too: the same, every line the reviewer's own.
		const carried = view({
			reviewedLines: [[0, 3]],
			crossedLines: [[3, 5]],
			linesCarried: { from: 1, lines: [[0, 5]] },
		});
		expect(toggleChange(carried)).toEqual({ key: k, state: "reviewed" });
	});

	it("a piece's box undoes its own cross-off only; its cross-off toggle crosses off its lines only", () => {
		const k = cluster.key;
		expect(toggleChange(view({ state: "crossed-off" }), [[0, 3]])).toEqual({
			key: k,
			state: "unreviewed",
			crossedLines: [[3, 12]],
		});
		expect(
			crossOffChange(view({ reviewedLines: [[0, 7]] }), [[7, 10]]),
		).toEqual({
			key: k,
			state: "unreviewed",
			reviewedLines: [[0, 7]],
			crossedLines: [[7, 10]],
		});
		expect(
			crossOffChange(view({ crossedLines: [[7, 10]] }), [[7, 10]]),
		).toEqual({ key: k, state: "unreviewed" });
		expect(
			crossOffChange(view({ crossedLines: [[0, 10]] }), [[10, 12]]),
		).toEqual({ key: k, state: "crossed-off" });
		expect(crossOffChange(view())).toEqual({ key: k, state: "crossed-off" });
		// The cross-off toggle undoes a whole cross-off.
		expect(crossOffChange(view({ state: "crossed-off" }))).toEqual({
			key: k,
			state: "unreviewed",
		});
		expect(pieceState(view({ crossedLines: [[7, 10]] }), [[7, 10]])).toBe(
			"crossed-off",
		);
		expect(partlyMarked(view({ crossedLines: [[7, 10]] }))).toBe(true);
		expect(
			partlyMarked(view({ state: "reviewed", crossedLines: [[7, 10]] })),
		).toBe(false);
	});

	it("lays lines out as the views show them: done mixed counts reviewed with its crossed lines", () => {
		expect(viewOfLines(cluster, [[0, 10]], [[10, 12]])).toMatchObject({
			state: "reviewed",
			crossedLines: [[10, 12]],
		});
		expect(viewOfLines(cluster, [], [[0, 12]])?.state).toBe("crossed-off");
		expect(viewOfLines(cluster, [[0, 3]], [])).toMatchObject({
			state: "unreviewed",
			reviewedLines: [[0, 3]],
		});
		expect(viewOfLines(cluster, [[0, 13]], [])).toBeNull();
	});

	it("changeFor names the whole cluster when its lines are all or none", () => {
		expect(changeFor(cluster, [[0, 12]])).toEqual({
			key: cluster.key,
			state: "reviewed",
		});
		expect(changeFor(cluster, [])).toEqual({
			key: cluster.key,
			state: "unreviewed",
		});
	});

	describe("lines the engine carried into it (CAR-333)", () => {
		// Lines 0–3 carried reviewed, 10 crossed off by hand; the rest unread.
		const carried = view({
			reviewedLines: [[0, 4]],
			crossedLines: [[10, 11]],
			linesCarried: { from: 1, lines: [[0, 4]] },
		});

		it("keptCarry: a carried line stays carried only while marked as it was", () => {
			const before = { reviewed: [[0, 4]] as LineRanges, crossed: [] };
			expect(
				keptCarry([[0, 4]], before, { reviewed: [[0, 6]], crossed: [] }),
			).toEqual([[0, 4]]);
			// Unticked (line 1), crossed off (line 2): theirs now.
			expect(
				keptCarry([[0, 4]], before, {
					reviewed: [
						[0, 1],
						[3, 4],
					],
					crossed: [[2, 3]],
				}),
			).toEqual([
				[0, 1],
				[3, 4],
			]);
		});

		it("ticking the last unread lines keeps the change by lines, not a whole reviewed", () => {
			const all = view({
				reviewedLines: [[0, 11]],
				linesCarried: { from: 1, lines: [[0, 4]] },
			});
			expect(toggleChange(all, [[11, 12]])).toEqual({
				key: cluster.key,
				state: "unreviewed",
				reviewedLines: [[0, 12]],
			});
			// Crossing off the last ones too.
			expect(
				crossOffChange(
					view({
						crossedLines: [[0, 11]],
						linesCarried: { from: 1, lines: [[0, 4]] },
					}),
					[[11, 12]],
				),
			).toEqual({
				key: cluster.key,
				state: "unreviewed",
				crossedLines: [[0, 12]],
			});
		});

		it("collapses to a whole mark once no carried line stays carried", () => {
			// The carried lines crossed off by hand: nothing carried is left.
			expect(changeFor(carried, [], [[0, 12]])).toEqual({
				key: cluster.key,
				state: "crossed-off",
			});
			// No carry at all: as before.
			expect(
				toggleChange(view({ reviewedLines: [[0, 11]] }), [[11, 12]]),
			).toEqual({ key: cluster.key, state: "reviewed" });
		});

		it("the since view's mark-the-rest marks only the lines its pieces show: a carry stays carried, an unshown line unmarked (owner, 2026-11-29)", () => {
			// Pieces show 4–9 and 11; 0–3 carried, 10 crossed by hand.
			const pieces = [
				{ key: cluster.key, owns: [[4, 10]] as LineRanges },
				{ key: cluster.key, owns: [[11, 12]] as LineRanges },
				{ key: "other", owns: [[0, 1]] as LineRanges },
				{ owns: null },
			];
			expect(sinceMarkRest([carried], pieces, "reviewed")).toEqual([
				{
					key: cluster.key,
					state: "unreviewed",
					reviewedLines: [
						[0, 10],
						[11, 12],
					],
					crossedLines: [[10, 11]],
				},
			]);
			// Crossing off the rest: the carried reviewed lines stay so.
			expect(sinceMarkRest([carried], pieces, "crossed-off")).toEqual([
				{
					key: cluster.key,
					state: "unreviewed",
					reviewedLines: [[0, 4]],
					crossedLines: [[4, 12]],
				},
			]);
			// A line no piece shows stays unmarked (no carry here either).
			expect(
				sinceMarkRest(
					[view()],
					[{ key: cluster.key, owns: [[0, 11]] }],
					"reviewed",
				),
			).toEqual([
				{ key: cluster.key, state: "unreviewed", reviewedLines: [[0, 11]] },
			]);
			// Every line shown, no carry: a whole mark, as before.
			expect(
				sinceMarkRest(
					[view()],
					[{ key: cluster.key, owns: [[0, 12]] }],
					"reviewed",
				),
			).toEqual([{ key: cluster.key, state: "reviewed" }]);
			// Nothing shown or nothing open: no change; a marked cluster: none.
			expect(sinceMarkRest([view()], [], "reviewed")).toEqual([]);
			expect(
				sinceMarkRest(
					[view({ state: "reviewed" }), view({ reviewedLines: [[0, 6]] })],
					[{ key: cluster.key, owns: [[0, 6]] }],
					"reviewed",
				),
			).toEqual([]);
		});

		it("the whole-cluster box confirms it: a whole reviewed", () => {
			expect(toggleChange(carried)).toEqual({
				key: cluster.key,
				state: "reviewed",
			});
		});
	});

	it("counts reviewed lines, and fits only ranges within the cluster", () => {
		expect(reviewedCount(view({ state: "reviewed" }))).toBe(12);
		expect(reviewedCount(view({ reviewedLines: [[2, 5]] }))).toBe(3);
		expect(reviewedCount(view({ state: "crossed-off" }))).toBe(0);
		expect(fitRanges(cluster, [[0, 12]])).toEqual([[0, 12]]);
		expect(fitRanges(cluster, [[10, 13]])).toBeNull();
		expect(fitRanges({ kind: "file", lines: 0 }, [[0, 1]])).toBeNull();
	});
});

describe("the since view's pieces", () => {
	const ctx = (oldNo: number, newNo: number): DiffLine => ({
		kind: "context",
		oldNo,
		newNo,
		text: `c${newNo}`,
	});
	const keyed = (line: DiffLine, key?: string): DiffLine =>
		key === undefined ? line : { ...line, clusterKey: key };

	it("runs: an unkeyed removal is a run of its own, never part of the context", () => {
		const lines = [ctx(1, 1), del(2, "x"), ctx(3, 2), keyed(add(3), "k")];
		expect(
			lineRuns(lines).map((r) => [r.change, r.key, r.lines.length]),
		).toEqual([
			[false, undefined, 1],
			[true, undefined, 1],
			[false, undefined, 1],
			[true, "k", 1],
		]);
	});

	it("finds the cluster at a removal's place", () => {
		expect(clusterAt([cluster], 19)?.key).toBe(cluster.key); // before line 20
		expect(clusterAt([cluster], 29)?.key).toBe(cluster.key);
		expect(clusterAt([cluster], 30)).toBeUndefined();
		expect(clusterAt([cluster], 5)).toBeUndefined();
	});

	it("every run of changed lines is a piece: a cluster's own, or one on its own lines, reverted or removed", () => {
		const pieces = sincePieces(
			[
				{
					newStart: 1,
					lines: [
						ctx(1, 1),
						// Lines the compared head had, gone, far from any cluster: reverted.
						del(2, "a"),
						del(3, "b"),
						ctx(4, 2),
						ctx(20, 19),
						keyed(add(21), cluster.key),
						ctx(21, 22),
						// Next to the cluster, owning none of its lines: removed.
						keyed(del(22, "not in it"), cluster.key),
						ctx(23, 23),
					],
				},
			],
			[cluster],
			() => ({ vouched: () => true }),
		);
		expect(pieces).toEqual([
			{
				hunk: 0,
				line: 1,
				owns: null,
				old: [[2, 4]],
				new: [],
				kind: "reverted",
			},
			{
				hunk: 0,
				line: 5,
				key: cluster.key,
				owns: [[0, 12]],
				old: [],
				new: [[21, 22]],
			},
			{
				hunk: 0,
				line: 7,
				key: cluster.key,
				owns: null,
				old: [[22, 23]],
				new: [],
				kind: "removed",
			},
		]);
	});

	it("marks a piece on its own lines: the comparison's whole set, ticked, crossed off, undone", () => {
		const piece = { old: [[2, 4]] as [number, number][], new: [] };
		const tick = sinceToggleChange(undefined, 1, "a.ts", piece);
		expect(tick).toEqual({
			key: sinceMarkKey(1, "a.ts"),
			state: "reviewed",
			sinceMark: {
				since: 1,
				path: "a.ts",
				reviewed: { old: [[2, 4]], new: [] },
				crossed: { old: [], new: [] },
			},
		});
		const marks = [tick.sinceMark as SinceMark];
		expect(sinceOnlyState(marks, 1, "a.ts", piece)).toBe("reviewed");
		expect(sinceOnlyState(marks, 2, "a.ts", piece)).toBe("unreviewed");
		expect(sinceOnlyState(marks, 1, "b.ts", piece)).toBe("unreviewed");
		const cross = sinceToggleChange(marks, 1, "a.ts", piece, true);
		expect(cross.sinceMark).toEqual({
			since: 1,
			path: "a.ts",
			reviewed: { old: [], new: [] },
			crossed: { old: [[2, 4]], new: [] },
		});
		const undo = sinceToggleChange(
			[cross.sinceMark as SinceMark],
			1,
			"a.ts",
			piece,
		);
		expect(undo.state).toBe("unreviewed");
		expect(undo.sinceMark?.crossed).toEqual({ old: [], new: [] });
		// Crossing off a crossed-off piece undoes it too.
		const uncross = sinceToggleChange(
			[cross.sinceMark as SinceMark],
			1,
			"a.ts",
			piece,
			true,
		);
		expect(uncross.state).toBe("unreviewed");
		expect(uncross.sinceMark?.crossed).toEqual({ old: [], new: [] });
	});

	it("whole-file marks move only the given pieces of the file's own mark (CAR-155)", () => {
		type R = [number, number][];
		const a = { old: [[1, 3]] as R, new: [] as R };
		const b = { old: [] as R, new: [[5, 6]] as R };
		const c = { old: [[9, 10]] as R, new: [] as R };
		// b already crossed off; another file's mark and another
		// comparison's must stay as they are.
		const other: SinceMark = {
			since: 1,
			path: "b.ts",
			reviewed: { old: [[1, 3]], new: [] },
			crossed: { old: [], new: [] },
		};
		const older: SinceMark = { ...other, since: 2, path: "a.ts" };
		const marks: SinceMark[] = [
			other,
			older,
			{
				since: 1,
				path: "a.ts",
				reviewed: { old: [], new: [] },
				crossed: { old: [], new: [[5, 6]] },
			},
		];
		const tick = sinceFileChange(marks, 1, "a.ts", [a, b, c], "reviewed");
		expect(tick).toEqual({
			key: sinceMarkKey(1, "a.ts"),
			state: "reviewed",
			sinceMark: {
				since: 1,
				path: "a.ts",
				reviewed: {
					old: [
						[1, 3],
						[9, 10],
					],
					new: [],
				},
				crossed: { old: [], new: [[5, 6]] },
			},
		});
		const after = [other, older, tick?.sinceMark as SinceMark];
		for (const p of [a, c])
			expect(sinceOnlyState(after, 1, "a.ts", p)).toBe("reviewed");
		expect(sinceOnlyState(after, 1, "a.ts", b)).toBe("crossed-off");
		// Nothing left to mark: no change.
		expect(sinceFileChange(after, 1, "a.ts", [a, b, c], "reviewed")).toBe(null);
		expect(sinceFileChange(after, 1, "a.ts", [a, b, c], "crossed-off")).toBe(
			null,
		);
		// Resets take back only their kind.
		const unReview = sinceFileChange(
			after,
			1,
			"a.ts",
			[a, b, c],
			"reset-reviewed",
		);
		expect(unReview?.state).toBe("unreviewed");
		expect(unReview?.sinceMark).toEqual({
			since: 1,
			path: "a.ts",
			reviewed: { old: [], new: [] },
			crossed: { old: [], new: [[5, 6]] },
		});
		const unCross = sinceFileChange(
			after,
			1,
			"a.ts",
			[a, b, c],
			"reset-crossed-off",
		);
		expect(unCross?.sinceMark?.crossed).toEqual({ old: [], new: [] });
		expect(unCross?.sinceMark?.reviewed).toEqual(tick?.sinceMark?.reviewed);
		// Crossing off marks every unreviewed piece crossed, none reviewed.
		const cross = sinceFileChange(undefined, 1, "a.ts", [a, c], "crossed-off");
		expect(cross?.sinceMark).toEqual({
			since: 1,
			path: "a.ts",
			reviewed: { old: [], new: [] },
			crossed: {
				old: [
					[1, 3],
					[9, 10],
				],
				new: [],
			},
		});
	});

	it("since-only pieces: those owning no line of a viewed cluster", () => {
		const own = {
			hunk: 0,
			line: 0,
			key: "k1",
			owns: [[0, 1]] as [number, number][],
			old: [],
			new: [],
		};
		const goneKey = { ...own, key: "g1", owns: null };
		const notInView = { ...own, key: "k2" };
		const reverted = { hunk: 0, line: 3, owns: null, old: [], new: [] };
		expect(
			sinceOnlyPieces([own, goneKey, notInView, reverted], new Set(["k1"])),
		).toEqual([goneKey, notInView, reverted]);
		expect(sinceOnlyPieces([own], new Set())).toEqual([own]);
	});
});

describe("the since view's pieces of a Markdown file, cut at its blocks (CAR-167)", () => {
	const line = (
		kind: DiffLine["kind"],
		oldNo: number | undefined,
		newNo: number | undefined,
		text: string,
		clusterKey?: string,
	): DiffLine => ({
		kind,
		...(oldNo === undefined ? {} : { oldNo }),
		...(newNo === undefined ? {} : { newNo }),
		text,
		...(clusterKey === undefined ? {} : { clusterKey }),
	});
	const sides = (oldLines: string[], newLines: string[]) => ({
		old: markdownBlocks(oldLines),
		new: markdownBlocks(newLines),
	});
	/** A piece's lines in its hunk: its run (lineRuns) from its first line. */
	const textOf = (
		hunks: readonly { lines: readonly DiffLine[] }[],
		p: { hunk: number; line: number },
	) => {
		const lines = hunks[p.hunk]?.lines ?? [];
		const run = lineRuns(lines.slice(p.line))[0];
		return run?.lines.map((l) => `${l.kind === "add" ? "+" : "-"}${l.text}`);
	};

	// The viewed snapshot's one cluster: two list items edited (old 3–4 → new 3–4).
	const oldLines = ["# Title", "", "- one", "- two", ""];
	const newLines = ["# Title", "", "- one!", "- two!", ""];
	const list: Cluster = {
		key: "l".repeat(64),
		kind: "lines",
		oldStart: 3,
		oldCount: 2,
		newStart: 3,
		newCount: 2,
		removed: ["- one", "- two"],
		added: ["- one!", "- two!"],
		lines: 4,
	};
	const k = list.key;
	const listHunk = {
		newStart: 1,
		lines: [
			line("context", 1, 1, "# Title"),
			line("context", 2, 2, ""),
			line("del", 3, undefined, "- one", k),
			line("del", 4, undefined, "- two", k),
			line("add", undefined, 3, "- one!", k),
			line("add", undefined, 4, "- two!", k),
			line("context", 5, 5, ""),
		],
	};
	const facts = () => ({ baseNo: (l: DiffLine) => l.oldNo });

	it("a run across two list items of one cluster is two pieces, each owning only its item's lines", () => {
		const whole = sincePieces([listHunk], [list], facts);
		expect(whole.map((p) => p.owns)).toEqual([[[0, 4]]]);
		const hunks = cutRunsAtBlocks([listHunk], sides(oldLines, newLines));
		const pieces = sincePieces(hunks, [list], facts);
		expect(pieces.map((p) => textOf(hunks, p))).toEqual([
			["-- one", "+- one!"],
			["-- two", "+- two!"],
		]);
		expect(pieces).toEqual([
			{
				hunk: 0,
				line: 2,
				key: k,
				owns: [
					[0, 1],
					[2, 3],
				],
				old: [[3, 4]],
				new: [[3, 4]],
			},
			{
				hunk: 0,
				line: 4,
				key: k,
				owns: [
					[1, 2],
					[3, 4],
				],
				old: [[4, 5]],
				new: [[4, 5]],
			},
		]);
		// The context stays where it was; only the run's lines are regrouped.
		expect(hunks[0]?.lines.filter((l) => l.kind === "context")).toEqual(
			listHunk.lines.filter((l) => l.kind === "context"),
		);
	});

	it("a run marked before the cut reads the same per line: every block piece of it is marked", () => {
		const [whole] = sincePieces([listHunk], [list], facts);
		const cut = sincePieces(
			cutRunsAtBlocks([listHunk], sides(oldLines, newLines)),
			[list],
			facts,
		);
		const marked = toggleChange(
			{ ...list, state: "unreviewed" },
			whole?.owns ?? undefined,
		);
		const after: ClusterView = {
			...list,
			state: marked.state,
			...(marked.reviewedLines ? { reviewedLines: marked.reviewedLines } : {}),
		};
		expect(cut).toHaveLength(2);
		for (const p of cut) {
			expect(pieceState(after, p.owns ?? [])).toBe("reviewed");
		}
		// A piece of its own (lines the compared patch set had, gone): its
		// file mark holds each block piece's lines too.
		const goneHunk = {
			newStart: 1,
			lines: [
				line("context", 1, 1, "# Title"),
				line("context", 2, 2, ""),
				line("del", 3, undefined, "- one"),
				line("del", 4, undefined, "- two"),
				line("context", 5, 3, ""),
			],
		};
		const [gone] = sincePieces([goneHunk], []);
		const tick = sinceToggleChange(undefined, 1, "a.md", gone as SincePiece);
		const marks = [tick.sinceMark as SinceMark];
		const goneCut = sincePieces(
			cutRunsAtBlocks([goneHunk], sides(oldLines, ["# Title", "", ""])),
			[],
		);
		expect(goneCut.map((p) => p.old)).toEqual([[[3, 4]], [[4, 5]]]);
		for (const p of goneCut) {
			expect(sinceOnlyState(marks, 1, "a.md", p)).toBe("reviewed");
		}
	});

	it("a whitespace-only change inside a paragraph keeps one piece per cluster, as without the cut", () => {
		const para: Cluster = {
			key: "p".repeat(64),
			kind: "lines",
			oldStart: 1,
			oldCount: 1,
			newStart: 1,
			newCount: 1,
			removed: ["Some text here."],
			added: ["Some  text here."],
			lines: 2,
			whitespaceOnly: true,
		};
		const hunk = {
			newStart: 1,
			lines: [
				line("del", 1, undefined, "Some text here.", para.key),
				line("add", undefined, 1, "Some  text here.", para.key),
				line("context", 2, 2, "more words."),
			],
		};
		const hunks = cutRunsAtBlocks(
			[hunk],
			sides(
				["Some text here.", "more words."],
				["Some  text here.", "more words."],
			),
		);
		expect(hunks[0]).toBe(hunk);
		expect(sincePieces(hunks, [para], facts)).toEqual(
			sincePieces([hunk], [para], facts),
		);
	});

	it("a run whose removals don't all come before its additions isn't cut", () => {
		const hunk = {
			newStart: 1,
			lines: [
				line("add", undefined, 3, "- one!", k),
				line("del", 3, undefined, "- one", k),
				line("del", 4, undefined, "- two", k),
				line("add", undefined, 4, "- two!", k),
			],
		};
		expect(cutRunsAtBlocks([hunk], sides(oldLines, newLines))[0]).toBe(hunk);
	});

	/** A line diff of two texts (LCS), each run of changes its removals first. */
	const diffLines = (a: string[], b: string[]): DiffLine[] => {
		const n = a.length;
		const m = b.length;
		const table = new Array<number>((n + 1) * (m + 1)).fill(0);
		const lcs = (i: number, j: number) => table[i * (m + 1) + j] as number;
		for (let i = n - 1; i >= 0; i--) {
			for (let j = m - 1; j >= 0; j--) {
				table[i * (m + 1) + j] =
					a[i] === b[j]
						? lcs(i + 1, j + 1) + 1
						: Math.max(lcs(i + 1, j), lcs(i, j + 1));
			}
		}
		const out: DiffLine[] = [];
		let dels: DiffLine[] = [];
		let adds: DiffLine[] = [];
		const flush = () => {
			out.push(...dels, ...adds);
			dels = [];
			adds = [];
		};
		let i = 0;
		let j = 0;
		while (i < n || j < m) {
			if (i < n && j < m && a[i] === b[j]) {
				flush();
				out.push(line("context", i + 1, j + 1, a[i] as string));
				i++;
				j++;
			} else if (j >= m || (i < n && lcs(i + 1, j) >= lcs(i, j + 1))) {
				dels.push(line("del", i + 1, undefined, a[i] as string));
				i++;
			} else {
				adds.push(line("add", undefined, j + 1, b[j] as string));
				j++;
			}
		}
		flush();
		return out;
	};
	const LINE = fc.constantFrom(
		"",
		"# Title",
		"## Section",
		"- item one",
		"- item two",
		"  - nested",
		"1. first",
		"> quoted",
		"```",
		"code()",
		"| a | b |",
		"| - | - |",
		"| x | y |",
		"plain text",
		"more words here",
	);
	/** An edit of `lines`: `count` lines at `at` replaced by `put`. */
	const EDIT = fc.record({
		at: fc.nat(),
		count: fc.nat({ max: 6 }),
		put: fc.array(LINE, { maxLength: 6 }),
	});
	const apply = (
		lines: string[],
		edits: { at: number; count: number; put: string[] }[],
	) => {
		const out = [...lines];
		for (const e of edits) {
			const at = e.at % (out.length + 1);
			out.splice(at, e.count, ...e.put);
		}
		return out;
	};

	it("every changed line is in exactly one piece, each piece one run (random edits on both patch sets)", () => {
		fc.assert(
			fc.property(
				fc.array(LINE, { maxLength: 25 }),
				fc.array(EDIT, { maxLength: 4 }),
				fc.array(EDIT, { maxLength: 4 }),
				fc.array(fc.constantFrom("a", "b", undefined), {
					minLength: 1,
					maxLength: 5,
				}),
				(base, edits1, edits2, keys) => {
					const ps1 = apply(base, edits1);
					const ps2 = apply(base, edits2);
					const lines = diffLines(ps1, ps2).map((l, i) => {
						const key = keys[i % keys.length];
						return l.kind === "context" || key === undefined
							? l
							: { ...l, clusterKey: key };
					});
					const hunk = { newStart: 1, lines };
					const [cut] = cutRunsAtBlocks([hunk], sides(ps1, ps2));
					const id = (l: DiffLine) => `${l.kind}:${l.oldNo}:${l.newNo}`;
					// The same lines, context in place, keys kept.
					expect(
						cut?.lines.map((l) => `${id(l)}:${l.clusterKey}`).sort(),
					).toEqual(lines.map((l) => `${id(l)}:${l.clusterKey}`).sort());
					cut?.lines.forEach((l, i) => {
						if (l.kind === "context" || lines[i]?.kind === "context") {
							expect(l).toEqual(lines[i]);
						}
					});
					const pieces = sincePieces([cut as typeof hunk], []);
					const dels = lines.flatMap((l) =>
						l.kind === "del" ? [l.oldNo as number] : [],
					);
					const adds = lines.flatMap((l) =>
						l.kind === "add" ? [l.newNo as number] : [],
					);
					const olds = pieces.flatMap((p) =>
						p.old.flatMap(([f, t]) =>
							Array.from({ length: t - f }, (_, i) => f + i),
						),
					);
					const news = pieces.flatMap((p) =>
						p.new.flatMap(([f, t]) =>
							Array.from({ length: t - f }, (_, i) => f + i),
						),
					);
					expect(olds.sort((x, y) => x - y)).toEqual(dels);
					expect(news.sort((x, y) => x - y)).toEqual(adds);
					// Each piece is a run of its own, with its first line.
					const runs = lineRuns(cut?.lines ?? []).filter((r) => r.change);
					expect(pieces).toHaveLength(runs.length);
					// A cut piece's added lines lie in one block of the new side.
					const newBlocks = markdownBlocks(ps2);
					for (const r of runs) {
						if (r.lines[0]?.blockPiece === undefined) continue;
						const blocks = new Set(
							r.lines.flatMap((l) =>
								l.newNo === undefined ? [] : [blockOfLine(newBlocks, l.newNo)],
							),
						);
						expect(blocks.size).toBeLessThanOrEqual(1);
					}
				},
			),
			{ numRuns: 500 },
		);
	});
});

describe("the since view's pieces cut at whitespace runs (CAR-218)", () => {
	const line = (
		kind: "add" | "del" | "context",
		no: number,
		key?: string,
	): DiffLine => ({
		kind,
		text: `${kind} ${no}`,
		...(kind !== "add" ? { oldNo: no } : {}),
		...(kind !== "del" ? { newNo: no } : {}),
		...(key === undefined || kind === "context" ? {} : { clusterKey: key }),
	});

	it("a run mixing whitespace-only and changed lines is one piece per stretch; flagged only when every line is marked", () => {
		const lines = [
			line("context", 1),
			line("del", 2, "k"),
			line("del", 3, "k"),
			line("del", 4, "k"),
			line("add", 2, "k"),
			line("add", 3, "k"),
			line("add", 4, "k"),
			line("context", 5),
		];
		const [, d2, d3, , a2, , a4] = lines as DiffLine[];
		const ws = new Set([d2, d3, a2, a4] as DiffLine[]);
		const pieces = sincePieces([{ newStart: 1, lines }], [], () => ({}), {
			lines: ws,
			marked: (l) => l !== a4,
		});
		expect(
			pieces.map((p) => [p.line, p.old, p.new, p.whitespaceOnly === true]),
		).toEqual([
			[1, [[2, 4]], [], true],
			[3, [[4, 5]], [], false],
			[4, [], [[2, 3]], true],
			[5, [], [[3, 4]], false],
			// Whitespace-only on the interdiff, but its line wasn't marked then.
			[6, [], [[4, 5]], false],
		]);
		// Without `ws`: one piece per run, never flagged (as before).
		const plain = sincePieces([{ newStart: 1, lines }], []);
		expect(plain.map((p) => [p.line, p.whitespaceOnly])).toEqual([
			[1, undefined],
		]);
	});

	it("pieces split at whitespace runs: every changed line in exactly one piece, in order, each piece all whitespace-only or none (any hunks)", () => {
		let seed = 3218;
		const rand = (k: number) => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return (seed >>> 16) % k;
		};
		for (let round = 0; round < 300; round++) {
			const hunks: { newStart: number; lines: DiffLine[] }[] = [];
			const ws = new Set<DiffLine>();
			let no = 1;
			for (let h = 0; h < 1 + rand(3); h++) {
				const lines: DiffLine[] = [];
				for (let i = 0; i < 1 + rand(14); i++) {
					const kind = (["add", "del", "context"] as const)[rand(3)];
					const key = ["a", "b", undefined][rand(3)];
					const l = line(kind ?? "context", no++, key);
					if (l.kind !== "context" && rand(2) === 0) ws.add(l);
					lines.push(l);
				}
				hunks.push({ newStart: no, lines });
			}
			const marked = new Set([...ws].filter(() => rand(3) > 0));
			const pieces = sincePieces(hunks, [], () => ({}), {
				lines: ws,
				marked: (l) => marked.has(l),
			});
			const seen: DiffLine[] = [];
			for (const p of pieces) {
				const run: DiffLine[] = [];
				for (const l of hunks[p.hunk]?.lines.slice(p.line) ?? []) {
					if (l.kind === "context") break;
					if (run.length > 0) {
						const prev = run.at(-1) as DiffLine;
						if (prev.clusterKey !== l.clusterKey) break;
						if (ws.has(prev) !== ws.has(l)) break;
					}
					run.push(l);
				}
				expect(run.length).toBeGreaterThan(0);
				const flagged = run.every((l) => ws.has(l) && marked.has(l));
				expect(p.whitespaceOnly === true).toBe(flagged);
				// Its numbers are its lines'.
				expect(p.old).toEqual(
					fromIndexes(
						run.flatMap((l) => (l.kind === "del" ? [l.oldNo as number] : [])),
					),
				);
				expect(p.new).toEqual(
					fromIndexes(
						run.flatMap((l) => (l.kind === "add" ? [l.newNo as number] : [])),
					),
				);
				seen.push(...run);
			}
			const changed = hunks.flatMap((hk) =>
				hk.lines.filter((l) => l.kind !== "context"),
			);
			expect(seen).toEqual(changed);
		}
	});

	it("a file-level cluster whose change is new since is one unit, unreviewed until marked; one unchanged since is none (CAR-444)", () => {
		// A binary or mode change: no lines, so nothing of it is ever "rest".
		const fileLevel: Cluster = {
			key: "f".repeat(64),
			kind: "file",
			label: "Binary file changed",
			oldStart: 0,
			oldCount: 0,
			newStart: 0,
			newCount: 0,
			removed: [],
			added: [],
			lines: 0,
		};
		const units = (
			kind: string,
			state: ClusterView["state"],
			since: boolean,
			rests: "shown" | "all" = "shown",
		) =>
			sinceUnits(
				[
					{
						index: 0,
						path: "a.bin",
						clusters: [{ key: fileLevel.key, kind }],
						...(since ? { fileLevelSince: true as const } : {}),
					},
				],
				1,
				() => [{ ...fileLevel, state }],
				undefined,
				rests,
			).map(({ kind, state, lines, open }) => ({ kind, state, lines, open }));
		for (const kind of ["new", "reworked"]) {
			expect(units(kind, "unreviewed", true)).toEqual([
				{ kind, state: "unreviewed", lines: 0, open: 0 },
			]);
			expect(units(kind, "reviewed", true)).toEqual([
				{ kind, state: "reviewed", lines: 0, open: 0 },
			]);
			// Left unreviewed at PS1, untouched since: nothing of the since view's.
			expect(units(kind, "unreviewed", false)).toEqual([]);
			// The full diff's per-file state counts it (principle 2).
			expect(units(kind, "unreviewed", false, "all")).toEqual([
				{ kind, state: "unreviewed", lines: 0, open: 0 },
			]);
		}
	});

	it("with an interdiff, the since view counts only its pieces: the rest of a line cluster is no unit, marked or not (CAR-444)", () => {
		const piece = {
			hunk: 0,
			line: 0,
			key: cluster.key,
			owns: [[0, 2]] as [number, number][],
			old: [[10, 12]] as [number, number][],
			new: [],
		};
		const files = (pieces: (typeof piece)[]) => [
			{
				index: 0,
				path: "a.ts",
				clusters: [{ key: cluster.key, kind: "reworked" }],
				pieces,
			},
		];
		const units = sinceUnits(files([piece]), 1, () => [view({})], undefined);
		expect(
			units.map(({ rest, lines, open }) => ({ rest, lines, open })),
		).toEqual([{ rest: undefined, lines: 2, open: 2 }]);
		// No piece at all (unchanged since): nothing to count here.
		expect(sinceUnits(files([]), 1, () => [view({})], undefined)).toEqual([]);
		// An untick in the full diff of a carried cluster unchanged since: the
		// full diff counts it; the since view shows nothing of it.
		expect(
			sinceUnits(
				[{ index: 0, path: "a.ts", clusters: [] }],
				1,
				() => [view({})],
				undefined,
			),
		).toEqual([]);
		// Without an interdiff the view shows whole clusters: the rest counts.
		expect(
			sinceUnits(files([piece]), 1, () => [view({})], undefined, "all").map(
				({ rest, lines }) => ({ rest, lines }),
			),
		).toEqual([
			{ rest: undefined, lines: 2 },
			{ rest: true, lines: 10 },
		]);
	});

	it("without an interdiff, the rest of a cluster is reviewed once its own lines are, whatever its pieces' state", () => {
		// A piece owns lines 0–1 (unmarked); lines 2–11, the rest, reviewed.
		const piece = {
			hunk: 0,
			line: 0,
			key: cluster.key,
			owns: [[0, 2]] as [number, number][],
			old: [[10, 12]] as [number, number][],
			new: [],
		};
		const units = sinceUnits(
			[
				{
					index: 0,
					path: "a.ts",
					clusters: [{ key: cluster.key, kind: "reworked" }],
					pieces: [piece],
				},
			],
			1,
			() => [view({ reviewedLines: [[2, 12]] })],
			undefined,
			"all",
		);
		expect(units.map(({ rest, state }) => [rest === true, state])).toEqual([
			[false, "unreviewed"],
			[true, "reviewed"],
		]);
	});

	it("without an interdiff, the rest of a cluster counts only its unmarked lines open", () => {
		// Lines 0–4 reviewed, 5 crossed off, 6–11 unmarked: six open.
		const units = sinceUnits(
			[
				{
					index: 0,
					path: "a.ts",
					clusters: [{ key: cluster.key, kind: "reworked" }],
				},
			],
			1,
			() => [view({ reviewedLines: [[0, 5]], crossedLines: [[5, 6]] })],
			undefined,
			"all",
		);
		expect(
			units.map(({ state, lines, open }) => ({ state, lines, open })),
		).toEqual([{ state: "unreviewed", lines: 12, open: 6 }]);
		// Every line marked: no line open.
		const done = sinceUnits(
			[
				{
					index: 0,
					path: "a.ts",
					clusters: [{ key: cluster.key, kind: "reworked" }],
				},
			],
			1,
			() => [view({ state: "reviewed" })],
			undefined,
			"all",
		);
		expect(done.map(({ state, open }) => ({ state, open }))).toEqual([
			{ state: "reviewed", open: 0 },
		]);
	});

	it("a piece's unit takes the piece's flag, the rest of a cluster (without an interdiff) its cluster's", () => {
		const ws: Cluster = { ...cluster, whitespaceOnly: true };
		const piece = {
			hunk: 0,
			line: 0,
			key: ws.key,
			owns: [[2, 3]] as [number, number][],
			old: [],
			new: [[22, 23]] as [number, number][],
		};
		const free = {
			hunk: 0,
			line: 4,
			owns: null,
			old: [[40, 41]] as [number, number][],
			new: [],
			kind: "reverted" as const,
		};
		const units = (pieces: object[]) =>
			sinceUnits(
				[
					{
						index: 0,
						path: "a.ts",
						clusters: [{ key: ws.key, kind: "reworked" }],
						pieces: pieces as never,
					},
				],
				1,
				() => [{ ...ws, state: "unreviewed" }],
				undefined,
				"all",
			).map((u) => [u.rest === true, u.whitespaceOnly === true]);
		// A real change since, in a cluster whitespace-only against the base: counts.
		expect(units([piece, free])).toEqual([
			[false, false],
			[false, false],
			[true, true],
		]);
		expect(
			units([
				{ ...piece, whitespaceOnly: true },
				{ ...free, whitespaceOnly: true },
			]),
		).toEqual([
			[false, true],
			[false, true],
			[true, true],
		]);
	});
});

describe("the since view's pieces cut at the cluster layout (CAR-240)", () => {
	const line = (
		kind: "add" | "del" | "context",
		no: number,
		key?: string,
	): DiffLine => ({
		kind,
		text: `${kind} ${no}`,
		...(kind !== "add" ? { oldNo: no } : {}),
		...(kind !== "del" ? { newNo: no } : {}),
		...(key === undefined || kind === "context" ? {} : { clusterKey: key }),
	});
	/** The layout cluster of a line by its number: added 1–3 in "n1", 4+ in "n4". */
	const byNew = (l: DiffLine) =>
		l.kind === "add" ? ((l.newNo as number) < 4 ? "n1" : "n4") : undefined;

	it("a run of one cluster crossing a layout cut is two pieces", () => {
		const lines = [
			line("context", 0),
			line("add", 1, "k"),
			line("add", 2, "k"),
			line("add", 3, "k"),
			line("add", 4, "k"),
			line("add", 5, "k"),
			line("context", 6),
		];
		const hunks = [{ newStart: 0, lines }];
		expect(sincePieces(hunks, []).length).toBe(1);
		const cut = cutRunsAtLayout(hunks, byNew);
		const pieces = sincePieces(cut, [], () => ({}), undefined, byNew);
		expect(pieces.map((p) => [p.line, p.new])).toEqual([
			[1, [[1, 4]]],
			[4, [[4, 6]]],
		]);
		// The lines are the same lines, in the same order.
		expect(cut[0]?.lines.map((l) => l.text)).toEqual(lines.map((l) => l.text));
		// Nothing to cut: the hunks as they were.
		const one = cutRunsAtLayout(hunks, () => "n1");
		expect(one[0]).toBe(hunks[0]);
	});

	it("a two-pair edit split between its pairs is two pieces, one per layout cluster, each side in order", () => {
		// Git's order: both removals, then both additions. The page's order
		// pairs them (-5 +5 -6 +6): the split puts each pair in its own cluster.
		const lines = [
			line("context", 4),
			line("del", 5, "k"),
			line("del", 6, "k"),
			line("add", 5, "k"),
			line("add", 6, "k"),
			line("context", 7),
		];
		const pairOf = (l: DiffLine) =>
			l.kind === "context"
				? undefined
				: (l.kind === "del" ? l.oldNo : l.newNo) === 5
					? "o5"
					: "o6";
		const cut = cutRunsAtLayout([{ newStart: 4, lines }], pairOf);
		const pieces = sincePieces(cut, [], () => ({}), undefined, pairOf);
		expect(
			pieces.map((p) => ({ layout: p.layout, old: p.old, new: p.new })),
		).toEqual([
			{ layout: "o5", old: [[5, 6]], new: [[5, 6]] },
			{ layout: "o6", old: [[6, 7]], new: [[6, 7]] },
		]);
		// Each piece's own rows: its removal, then its addition.
		expect(cut[0]?.lines.map((l) => `${l.kind}${l.oldNo ?? l.newNo}`)).toEqual([
			"context4",
			"del5",
			"add5",
			"del6",
			"add6",
			"context7",
		]);
	});

	it("a line the layout doesn't name stays with its run's stretch, never a piece of its own", () => {
		const lines = [
			line("del", 1, "k"),
			line("add", 1, "k"),
			line("add", 2, "k"),
			line("add", 4, "k"),
		];
		// The removed line has no row: it goes with the first stretch.
		const pieces = sincePieces(
			cutRunsAtLayout([{ newStart: 1, lines }], byNew),
			[],
			() => ({}),
			undefined,
			byNew,
		);
		expect(pieces.map((p) => [p.old, p.new, p.layout])).toEqual([
			[[[1, 2]], [[1, 3]], "n1"],
			[[], [[4, 5]], "n4"],
		]);
	});

	it("an old line the layout doesn't name sits with the added line it pairs with (owner, 2026-12-06)", () => {
		// Scratch #16's shape: four lines rewritten since, a cut before the
		// third added line. The compared patch set's lines are no rows of the
		// layout: each goes with its replacement, not all with the first.
		const text = (n: number, side: string) => `const zone${n} = ${side}(${n});`;
		const lines: DiffLine[] = [
			...[21, 22, 23, 24].map(
				(n): DiffLine => ({
					kind: "del",
					oldNo: n,
					text: text(n, "old"),
					clusterKey: "k",
				}),
			),
			...[21, 22, 23, 24].map(
				(n): DiffLine => ({
					kind: "add",
					newNo: n,
					text: text(n, "new"),
					clusterKey: "k",
				}),
			),
		];
		const at23 = (l: DiffLine) =>
			l.kind === "add" ? ((l.newNo as number) < 23 ? "n20" : "n23") : undefined;
		const cut = cutRunsAtLayout([{ newStart: 21, lines }], at23);
		const pieces = sincePieces(cut, [], () => ({}), undefined, at23);
		expect(pieces.map((p) => [p.layout, p.old, p.new])).toEqual([
			["n20", [[21, 23]], [[21, 23]]],
			["n23", [[23, 25]], [[23, 25]]],
		]);
		// Every line once, each side in its order.
		expect(cut[0]?.lines.map((l) => `${l.kind}${l.oldNo ?? l.newNo}`)).toEqual([
			"del21",
			"del22",
			"add21",
			"add22",
			"del23",
			"del24",
			"add23",
			"add24",
		]);
	});

	it("old lines pair as the view pairs them: past the hunk's budget, unpaired (neighbours), never a pairing the word marks don't show", () => {
		// Seven unequal stretches of 40 removed and 39 added lines of 192
		// tokens (each about 1.8M of the hunk's 12M word steps): the seventh
		// is past the budget, and so is all after it (the view pairs nothing
		// there; with six, the small stretch below still pairs). Then a small unequal stretch
		// that alone would pair: its removed lines must not go by a pairing
		// the view doesn't draw.
		const words = (tag: string) =>
			Array.from({ length: 192 }, (_, i) => `${tag}${i}`).join(" ");
		const lines: DiffLine[] = [];
		let o = 1;
		let n = 1;
		const ctx = () => {
			lines.push({ kind: "context", oldNo: o++, newNo: n++, text: "" });
		};
		for (let s = 0; s < 7; s++) {
			ctx();
			for (let i = 0; i < 40; i++)
				lines.push({
					kind: "del",
					oldNo: o++,
					text: words(`a${i}y`),
					clusterKey: "k",
				});
			for (let i = 0; i < 39; i++)
				lines.push({
					kind: "add",
					newNo: n++,
					text: words(`a${i}y`),
					clusterKey: "k",
				});
		}
		ctx();
		const small: DiffLine[] = [
			{
				kind: "del",
				oldNo: o++,
				text: "const alpha = one();",
				clusterKey: "k",
			},
			{
				kind: "del",
				oldNo: o++,
				text: "const omega = two(3);",
				clusterKey: "k",
			},
			{ kind: "add", newNo: n++, text: "// new start", clusterKey: "k" },
			{
				kind: "add",
				newNo: n++,
				text: "const alpha = one(1);",
				clusterKey: "k",
			},
			{
				kind: "add",
				newNo: n++,
				text: "const omega = two(4);",
				clusterKey: "k",
			},
		];
		lines.push(...small);
		const [, oDel, n1, , n3] = small as [
			DiffLine,
			DiffLine,
			DiffLine,
			DiffLine,
			DiffLine,
		];
		// The small stretch alone pairs its last removed line with the last
		// added one (a fresh budget)…
		const alone = hunkItems([small.map((line) => ({ kind: "line", line }))]);
		expect(alone.pairs.some(([d, a]) => d === oDel && a === n3)).toBe(true);
		// …but in the hunk, as the view reads it, the budget is spent.
		const partners = hunkPartners(lines);
		expect(partners.has(oDel)).toBe(false);
		// So the cut leaves it with its neighbours: every removed line of
		// that run in the first layout cluster, with "// new start".
		const layoutOf = (l: DiffLine) =>
			l.kind !== "add"
				? undefined
				: l.newNo === n1.newNo
					? "x"
					: (l.newNo as number) > (n1.newNo as number)
						? "y"
						: "big";
		const cut = cutRunsAtLayout([{ newStart: 1, lines }], layoutOf);
		const pieces = sincePieces(cut, [], () => ({}), undefined, layoutOf);
		const x = pieces.find((p) => p.layout === "x");
		expect(x?.old).toEqual([
			[(oDel.oldNo as number) - 1, (oDel.oldNo as number) + 1],
		]);
	});

	it("SincePiece.layout is its layout cluster's id", () => {
		const lines = [
			line("add", 1, "k"),
			line("context", 2),
			line("add", 5, "j"),
		];
		const pieces = sincePieces(
			cutRunsAtLayout([{ newStart: 1, lines }], byNew),
			[],
			() => ({}),
			undefined,
			byNew,
		);
		expect(pieces.map((p) => p.layout)).toEqual(["n1", "n4"]);
		// Without layoutOf, no id.
		expect(
			sincePieces([{ newStart: 1, lines }], []).map((p) => p.layout),
		).toEqual([undefined, undefined]);
	});

	it("a layout over the page's order (pairs interleaved, any cuts): each layout cluster one piece of a run, each side in order", () => {
		fc.assert(
			fc.property(
				// A run's page order: its removals and additions interleaved.
				fc.array(fc.boolean(), { minLength: 2, maxLength: 16 }),
				// Where the layout cuts that order, and which lines it doesn't name.
				fc.array(fc.boolean(), { minLength: 16, maxLength: 16 }),
				fc.array(fc.boolean(), { minLength: 16, maxLength: 16 }),
				(page, cuts, unnamed) => {
					const dels = page.filter((d) => d).length;
					let d = 0;
					let a = 0;
					let segment = 0;
					const idOf = new Map<string, string | undefined>();
					page.forEach((isDel, i) => {
						if (i > 0 && cuts[i]) segment++;
						const text = isDel ? `del ${10 + d++}` : `add ${10 + a++}`;
						idOf.set(text, unnamed[i] ? undefined : `s${segment}`);
					});
					// Git's order: the removals, then the additions.
					const lines = [
						line("context", 9),
						...Array.from({ length: dels }, (_, k) => line("del", 10 + k, "k")),
						...Array.from({ length: a }, (_, k) => line("add", 10 + k, "k")),
					];
					const layoutOf = (l: DiffLine) => idOf.get(l.text);
					const cut = cutRunsAtLayout([{ newStart: 9, lines }], layoutOf);
					const pieces = sincePieces(cut, [], () => ({}), undefined, layoutOf);
					const named = new Set(
						[...idOf.values()].filter((id) => id !== undefined),
					);
					if (named.size === 0) {
						expect(pieces).toHaveLength(1);
						return;
					}
					// One piece per layout cluster the run touches.
					expect(pieces.map((p) => p.layout).sort()).toEqual([...named].sort());
					for (const p of pieces) {
						const run = lineRuns(cut[0]?.lines.slice(p.line) ?? [])[0];
						for (const l of run?.lines ?? []) {
							const id = layoutOf(l);
							if (id !== undefined) expect(id).toBe(p.layout);
						}
					}
					// Each side keeps its order.
					for (const kind of ["del", "add"] as const) {
						const nos = (cut[0]?.lines ?? [])
							.filter((l) => l.kind === kind)
							.map((l) => (kind === "del" ? l.oldNo : l.newNo) as number);
						expect(nos).toEqual([...nos].sort((x, y) => x - y));
					}
				},
			),
			{ numRuns: 500 },
		);
	});

	it("every changed line in exactly one piece with any layoutOf", () => {
		const LINE = fc.record({
			kind: fc.constantFrom("add", "del", "context"),
			// Mostly one key and no earlier tag: long runs, where ids alternate.
			key: fc.constantFrom("a", "a", "a", "b", undefined),
			id: fc.constantFrom("x", "y", "z", undefined),
			// A tag a cut made before (the block cut, or another layout cut).
			tag: fc.constantFrom(undefined, undefined, undefined, undefined, 0, 3),
		});
		fc.assert(
			fc.property(
				fc.array(fc.array(LINE, { minLength: 1, maxLength: 14 }), {
					minLength: 1,
					maxLength: 3,
				}),
				fc.boolean(),
				fc.func(fc.boolean()),
				(shape, ws, marked) => {
					let no = 1;
					const hunks = shape.map((ls) => {
						const newStart = no;
						const lines = ls.map(({ kind, key, tag }) => {
							const l = line(kind, no++, key);
							return tag === undefined || kind === "context"
								? l
								: { ...l, layoutPiece: tag };
						});
						return { newStart, lines };
					});
					// Any answer at all, by the line's text (the cut copies lines).
					const byText = new Map(
						shape.flatMap((ls, h) =>
							ls.map((x, i) => [hunks[h]?.lines[i]?.text, x.id] as const),
						),
					);
					const layoutOf = (l: DiffLine) => byText.get(l.text);
					const cut = cutRunsAtLayout(hunks, layoutOf);
					const all = new Set(
						cut.flatMap((h) => h.lines.filter((l) => l.kind !== "context")),
					);
					const pieces = sincePieces(
						cut,
						[],
						() => ({}),
						ws
							? {
									lines: new Set([...all].filter((l) => marked(l.text))),
									marked: () => true,
								}
							: undefined,
						layoutOf,
					);
					// Every changed line exactly once: the pieces' sides.
					const sides = (ls: DiffLine[]) =>
						ls
							.filter((l) => l.kind !== "context")
							.map((l) => `${l.kind}${l.kind === "del" ? l.oldNo : l.newNo}`)
							.sort();
					const fromPieces = pieces
						.flatMap((p) => [
							...p.old.flatMap(([a, b]) =>
								Array.from({ length: b - a }, (_, k) => `del${a + k}`),
							),
							...p.new.flatMap(([a, b]) =>
								Array.from({ length: b - a }, (_, k) => `add${a + k}`),
							),
						])
						.sort();
					expect(fromPieces).toEqual(sides(hunks.flatMap((h) => h.lines)));
					// The cut keeps every line, each side in its order.
					for (const [h, hunk] of hunks.entries()) {
						const after = cut[h]?.lines ?? [];
						expect(after.length).toBe(hunk.lines.length);
						for (const kind of ["add", "del", "context"] as const) {
							expect(
								after.filter((l) => l.kind === kind).map((l) => l.text),
							).toEqual(
								hunk.lines.filter((l) => l.kind === kind).map((l) => l.text),
							);
						}
					}
					if (ws) return;
					// Without the whitespace cut, no piece holds two layout ids.
					for (const p of pieces) {
						const run = lineRuns(cut[p.hunk]?.lines.slice(p.line) ?? [])[0];
						const ids = new Set(
							(run?.lines ?? []).map(layoutOf).filter((id) => id !== undefined),
						);
						expect(ids.size).toBeLessThanOrEqual(1);
					}
				},
			),
			{ numRuns: 500 },
		);
	});
});

describe("a part of a file (CAR-537): partReset and partFinishes", () => {
	// A cluster of four lines (0-1 removed, 2-3 added), cut in two: this
	// part owns 0-1, another chapter's part 2-3.
	const cut = (over: Partial<ClusterView> = {}): ClusterView => ({
		key: "c",
		kind: "lines",
		oldStart: 1,
		oldCount: 2,
		newStart: 1,
		newCount: 2,
		removed: ["a", "b"],
		added: ["c", "d"],
		lines: 4,
		state: "unreviewed",
		...over,
	});
	const level = (over: Partial<ClusterView> = {}): ClusterView => ({
		key: "f",
		kind: "file",
		label: "Renamed",
		oldStart: 0,
		oldCount: 0,
		newStart: 0,
		newCount: 0,
		removed: [],
		added: [],
		lines: 0,
		state: "unreviewed",
		...over,
	});
	const mine = [{ key: "c", owns: [[0, 2]] as LineRanges }];

	it("a cluster cut in two: the reset leaves the other half as it is", () => {
		const both = cut({ state: "reviewed" });
		expect(partReset([both], mine, [], "reviewed")).toEqual([
			{ key: "c", state: "unreviewed", reviewedLines: [[2, 4]] },
		]);
		const half = cut({ reviewedLines: [[0, 2]] });
		expect(partReset([half], mine, [], "reviewed")).toEqual([
			{ key: "c", state: "unreviewed" },
		]);
		// Crossed lines stay crossed on a reviewed reset, and the other way.
		const mixed = cut({ reviewedLines: [[0, 1]], crossedLines: [[1, 3]] });
		expect(partReset([mixed], mine, [], "reviewed")).toEqual([
			{ key: "c", state: "unreviewed", crossedLines: [[1, 3]] },
		]);
		expect(partReset([mixed], mine, [], "crossed-off")).toEqual([
			{
				key: "c",
				state: "unreviewed",
				reviewedLines: [[0, 1]],
				crossedLines: [[2, 3]],
			},
		]);
	});

	it("resets the file-level clusters named, and only those", () => {
		const cs = [
			cut({ reviewedLines: [[0, 2]] }),
			level({ state: "reviewed" }),
			level({ key: "g", state: "reviewed" }),
		];
		expect(partReset(cs, mine, ["f"], "reviewed")).toEqual([
			{ key: "c", state: "unreviewed" },
			{ key: "f", state: "unreviewed" },
		]);
		// Nothing of its kind: nothing to reset.
		expect(partReset(cs, mine, ["f"], "crossed-off")).toEqual([]);
	});

	it("resets nothing while a line of the part is left, whatever the rest of the cluster is", () => {
		const cs = [cut({ reviewedLines: [[1, 4]] })];
		expect(partReset(cs, mine, [], "reviewed")).toEqual([]);
		const lvl = [cut({ reviewedLines: [[0, 2]] }), level()];
		expect(partReset(lvl, mine, ["f"], "reviewed")).toEqual([]);
	});

	it("finishes on the part's own lines: the other half unmarked doesn't hold it back", () => {
		const cs = [cut()];
		expect(partFinishes(cs, mine, [], [])).toBe(false);
		expect(
			partFinishes(
				cs,
				mine,
				[],
				[{ key: "c", state: "unreviewed", reviewedLines: [[0, 2]] }],
			),
		).toBe(true);
		// One line of the part left: not finished.
		expect(
			partFinishes(
				cs,
				mine,
				[],
				[
					{
						key: "c",
						state: "unreviewed",
						reviewedLines: [
							[0, 1],
							[2, 4],
						],
					},
				],
			),
		).toBe(false);
		// Crossed off counts as done; the last change of a key wins.
		expect(
			partFinishes(
				cs,
				mine,
				[],
				[
					{ key: "c", state: "unreviewed", reviewedLines: [[0, 2]] },
					{ key: "c", state: "unreviewed", crossedLines: [[0, 1]] },
				],
			),
		).toBe(false);
		expect(
			partFinishes(cs, mine, [], [{ key: "c", state: "crossed-off" }]),
		).toBe(true);
	});

	it("a pending half-mark plus this one finishes: each read from the clusters as they are", () => {
		// The pending mark on line 0 is already on the (overlaid) cluster.
		const pending = cut({ reviewedLines: [[0, 1]] });
		expect(partFinishes([pending], mine, [], [])).toBe(false);
		const change = toggleChange(pending, [[1, 2]]);
		expect(partFinishes([pending], mine, [], [change])).toBe(true);
	});

	it("waits for the file-level clusters named, not for others", () => {
		const cs = [cut({ reviewedLines: [[0, 2]] }), level(), level({ key: "g" })];
		expect(partFinishes(cs, mine, ["f"], [])).toBe(false);
		expect(
			partFinishes(cs, mine, ["f"], [{ key: "f", state: "reviewed" }]),
		).toBe(true);
		expect(partFinishes(cs, mine, [], [])).toBe(true);
	});

	describe("forged input", () => {
		it("a piece whose ranges run past its cluster: nothing past its lines is needed or reset", () => {
			const past = [{ key: "c", owns: [[2, 9]] as LineRanges }];
			const cs = [cut({ reviewedLines: [[2, 4]] })];
			expect(partFinishes(cs, past, [], [])).toBe(true);
			expect(partReset(cs, past, [], "reviewed")).toEqual([
				{ key: "c", state: "unreviewed" },
			]);
			const reset = partReset(
				[cut({ state: "reviewed" })],
				past,
				[],
				"reviewed",
			);
			expect(reset).toEqual([
				{ key: "c", state: "unreviewed", reviewedLines: [[0, 2]] },
			]);
		});

		it("a key of no cluster: ignored", () => {
			const ghost = [{ key: "nope", owns: [[0, 2]] as LineRanges }];
			const cs = [cut({ state: "reviewed" })];
			expect(partReset(cs, ghost, ["nope"], "reviewed")).toEqual([]);
			expect(partFinishes(cs, ghost, ["nope"], [])).toBe(true);
			expect(partFinishes([cut()], [...ghost, ...mine], [], [])).toBe(false);
		});

		it("a file-level key named as a piece, or a line cluster named as whole: no whole mark of a line cluster", () => {
			const cs = [cut({ state: "reviewed" }), level({ state: "reviewed" })];
			expect(
				partReset(cs, [{ key: "f", owns: [[0, 1]] }], ["c"], "reviewed"),
			).toEqual([]);
		});

		it("an empty part is finished and resets nothing", () => {
			const cs = [cut(), level()];
			expect(partFinishes(cs, [], [], [])).toBe(true);
			expect(partReset(cs, [], [], "reviewed")).toEqual([]);
		});
	});
});
