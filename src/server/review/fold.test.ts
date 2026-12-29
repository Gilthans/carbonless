import { describe, expect, it } from "vitest";
import type { ClusterState } from "../../shared/types.js";
import {
	type CarriedEntry,
	type CrbEvent,
	newEvent,
	parseEventLines,
	type SplitEntry,
	type ThreadAnchorRef,
} from "./events.js";
import {
	foldProgress as foldMarks,
	foldLegacy as foldProgress,
	type StateEntry,
} from "./fold.js";

const REV = "a".repeat(64);
const OTHER_REV = "b".repeat(64);
const THIRD_REV = "c".repeat(64);
const K1 = "1".repeat(64);
const K2 = "2".repeat(64);
const K3 = "3".repeat(64);
const K4 = "4".repeat(64);

let clock = 1_000;
/** Events with strictly increasing timestamps, so their order is known. */
function at<E extends CrbEvent>(e: E): E {
	clock += 10;
	return { ...e, ts: clock };
}

const started = (revision = REV, patchset = 1, since?: number) =>
	at(
		newEvent("patchset-started", "dan", {
			patchset,
			revision,
			mergeBase: "1".repeat(40),
			head: "2".repeat(40),
			...(since !== undefined ? { since, shape: "S1" as const } : {}),
		}),
	);

const state = (
	cluster: string,
	s: ClusterState,
	opts: { reason?: string; patchset?: string; by?: "human" | "ai" } = {},
) =>
	at(
		newEvent(
			"cluster-state",
			"dan",
			{
				patchset: opts.patchset ?? REV,
				cluster,
				path: "src/a.ts",
				state: s,
				...(opts.reason !== undefined ? { reason: opts.reason } : {}),
			},
			opts.by ?? "human",
		),
	);

const carried = (
	states: CarriedEntry[],
	opts: { from?: number; to?: number; rule?: "exact" | "rename" } = {},
) =>
	at(
		newEvent(
			"carried",
			"dan",
			{
				from: opts.from ?? 1,
				to: opts.to ?? 2,
				rule: opts.rule ?? "exact",
				states,
			},
			"auto",
		),
	);

const splitCarried = (
	states: SplitEntry[],
	opts: { patchset?: string; by?: "human" | "ai" | "auto" } = {},
) =>
	at(
		newEvent(
			"split-carried",
			"dan",
			{ patchset: opts.patchset ?? REV, states },
			opts.by ?? "auto",
		),
	);

const anchor = (line: number): ThreadAnchorRef => ({
	path: "src/a.ts",
	startSide: "RIGHT",
	startLine: line,
	side: "RIGHT",
	line,
});

const placed = (thread: string, patchset: number, line: number) =>
	at(
		newEvent("thread-placed", "dan", {
			thread,
			patchset,
			anchor: anchor(line),
			engine: 1,
		}),
	);

const linesState = (
	cluster: string,
	lines: [number, number][],
	opts: {
		patchset?: string;
		by?: "human" | "ai" | "auto";
		state?: "reviewed" | "crossed-off";
	} = {},
) =>
	at(
		newEvent(
			"lines-state",
			"dan",
			{
				patchset: opts.patchset ?? REV,
				cluster,
				path: "src/a.ts",
				state: opts.state ?? "reviewed",
				lines,
			},
			opts.by ?? "human",
		),
	);
const linesReviewed = (
	cluster: string,
	lines: [number, number][],
	opts: { patchset?: string; by?: "human" | "ai" | "auto" } = {},
) => linesState(cluster, lines, opts);
const linesCrossed = (cluster: string, lines: [number, number][]) =>
	linesState(cluster, lines, { state: "crossed-off" });

const sinceMark = (
	since: number,
	path: string,
	old: [number, number][],
	opts: {
		patchset?: string;
		by?: "human" | "ai" | "auto";
		crossed?: [number, number][];
	} = {},
) =>
	at(
		newEvent(
			"since-lines-state",
			"dan",
			{
				patchset: opts.patchset ?? REV,
				since,
				path,
				reviewed: { old, new: [] },
				crossed: { old: opts.crossed ?? [], new: [] },
			},
			opts.by ?? "human",
		),
	);

function shuffle<T>(items: T[]): T[] {
	const copy = [...items];
	for (let i = copy.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1));
		[copy[i], copy[j]] = [copy[j] as T, copy[i] as T];
	}
	return copy;
}

const entry = (key: string, fromKey: string, s: CarriedEntry["state"]) => ({
	key,
	fromKey,
	state: s,
});

/** The folded entries of the patch set on `revision`, as plain objects. */
const statesOf = (events: CrbEvent[], revision: string) =>
	Object.fromEntries(
		foldProgress(events).statesByRevision.get(revision) ??
			new Map<string, StateEntry>(),
	);

describe("foldProgress", () => {
	it("has no patch set and no states without events", () => {
		expect(foldProgress([])).toEqual({
			patchsets: [],
			patchset: null,
			states: new Map(),
			statesByRevision: new Map(),
			sinceMarks: new Map(),
			placed: [],
		});
	});

	it("is independent of event order and duplicates", () => {
		const evs = [
			started(),
			state(K1, "reviewed"),
			state(K2, "crossed-off", { reason: "generated" }),
			state(K1, "unreviewed"),
			state(K3, "reviewed"),
			state(K1, "reviewed"),
			started(OTHER_REV, 2, 1),
			carried([entry(K4, K3, "reviewed")]),
			placed("t1", 2, 3),
		];
		const expected = foldProgress(evs);
		for (let i = 0; i < 20; i++) {
			expect(foldProgress(shuffle([...evs, ...evs]))).toEqual(expected);
		}
		expect(expected.statesByRevision.get(REV)?.size).toBe(3);
		expect(expected.states.size).toBe(1);
	});

	it("orders events with the same timestamp by id", () => {
		const a = state(K1, "reviewed");
		const b = { ...state(K1, "unreviewed"), ts: a.ts };
		expect(a.id < b.id).toBe(true);
		expect(foldProgress([started(), b, a]).states.get(K1)?.state).toBe(
			"unreviewed",
		);
	});

	it("orders events sharing a timestamp by id, whatever order they come in", () => {
		// Every order of four states stamped alike: the greatest id wins.
		const first = state(K1, "reviewed");
		const evs = [
			first,
			{ ...state(K1, "crossed-off"), ts: first.ts },
			{ ...state(K1, "unreviewed"), ts: first.ts },
			{ ...state(K1, "reviewed"), ts: first.ts },
		];
		const last = [...evs].sort((a, b) => (a.id < b.id ? -1 : 1)).at(-1);
		const orders = (items: CrbEvent[]): CrbEvent[][] =>
			items.length <= 1
				? [items]
				: items.flatMap((e, i) =>
						orders(items.filter((_, j) => j !== i)).map((rest) => [e, ...rest]),
					);
		for (const order of orders(evs)) {
			expect(foldProgress([started(), ...order]).states.get(K1)).toEqual({
				state: last?.state,
			});
		}
	});

	it("orders two different events sharing an id and a timestamp (forged) the same, whatever order they come in", () => {
		const a = state(K1, "reviewed");
		const b = { ...state(K1, "crossed-off"), id: a.id, ts: a.ts };
		expect(foldProgress([started(), a, b]).states.get(K1)).toEqual(
			foldProgress([started(), b, a]).states.get(K1),
		);
	});

	it("last event per cluster wins", () => {
		const progress = foldProgress([
			started(),
			state(K1, "reviewed"),
			state(K1, "crossed-off", { reason: "generated" }),
			state(K2, "crossed-off", { reason: "generated" }),
			state(K2, "reviewed"),
		]);
		expect(progress.states.get(K1)).toEqual({
			state: "crossed-off",
			reason: "generated",
		});
		expect(progress.states.get(K2)).toEqual({ state: "reviewed" });
	});

	it("keeps every patch set in start order, the latest as `patchset`", () => {
		const first = started(REV, 1);
		const second = started(OTHER_REV, 2, 1);
		const progress = foldProgress(shuffle([second, first]));
		expect(progress.patchsets).toEqual([
			{
				number: 1,
				revision: REV,
				mergeBase: "1".repeat(40),
				head: "2".repeat(40),
				startedAt: first.ts,
				since: null,
				shape: null,
				baseBranch: null,
				interdiff: null,
			},
			{
				number: 2,
				revision: OTHER_REV,
				mergeBase: "1".repeat(40),
				head: "2".repeat(40),
				startedAt: second.ts,
				since: 1,
				shape: "S1",
				baseBranch: null,
				interdiff: null,
			},
		]);
		expect(progress.patchset).toBe(progress.patchsets[1]);
	});

	it("records a patch set's optional fields", () => {
		const first = started();
		const e = at(
			newEvent("patchset-started", "dan", {
				patchset: 2,
				revision: OTHER_REV,
				mergeBase: "1".repeat(40),
				head: "2".repeat(40),
				since: 1,
				shape: "S4b",
				baseBranch: "main",
				interdiff: "unavailable",
			}),
		);
		expect(foldProgress([first, e]).patchset).toMatchObject({
			since: 1,
			shape: "S4b",
			baseBranch: "main",
			interdiff: "unavailable",
		});
	});

	it("ignores a repeated patch set number, and a repeated revision", () => {
		const progress = foldProgress([
			started(REV, 1),
			started(OTHER_REV, 1),
			started(REV, 2),
			started(THIRD_REV, 3),
		]);
		expect(progress.patchsets.map((p) => [p.number, p.revision])).toEqual([
			[1, REV],
			[3, THIRD_REV],
		]);
	});

	it("folds each patch set's states into its own map", () => {
		const evs = [
			started(REV, 1),
			state(K1, "reviewed"),
			started(OTHER_REV, 2, 1),
			state(K2, "reviewed", { patchset: OTHER_REV }),
			state(K1, "crossed-off"),
		];
		expect(statesOf(evs, REV)).toEqual({ [K1]: { state: "crossed-off" } });
		expect(statesOf(evs, OTHER_REV)).toEqual({ [K2]: { state: "reviewed" } });
		const progress = foldProgress(evs);
		expect(progress.states).toBe(progress.statesByRevision.get(OTHER_REV));
	});

	it("ignores states recorded against a revision that is no patch set", () => {
		const progress = foldProgress([
			started(),
			state(K1, "reviewed", { patchset: OTHER_REV }),
			state(K2, "reviewed"),
			state(K2, "unreviewed", { patchset: OTHER_REV }),
		]);
		expect([...progress.states.keys()]).toEqual([K2]);
		expect(progress.states.get(K2)?.state).toBe("reviewed");
		expect(progress.statesByRevision.has(OTHER_REV)).toBe(false);
	});

	it("ignores states when there is no patch set", () => {
		expect(foldProgress([state(K1, "reviewed")]).states.size).toBe(0);
	});

	it("ignores cluster states not written by a human", () => {
		const progress = foldProgress([
			started(),
			state(K1, "reviewed"),
			state(K1, "unreviewed", { by: "ai" }),
			state(K2, "reviewed", { by: "ai" }),
		]);
		expect(progress.states.get(K1)?.state).toBe("reviewed");
		expect(progress.states.has(K2)).toBe(false);
	});

	describe("carried entries", () => {
		const twoSets = () => [
			started(REV, 1),
			state(K1, "reviewed"),
			state(K2, "crossed-off", { reason: "generated" }),
			state(K3, "reviewed"),
			state(K3, "unreviewed"),
			started(OTHER_REV, 2, 1),
		];

		it("mark the target with the state and where it came from", () => {
			const evs = [
				...twoSets(),
				carried([entry(K4, K1, "reviewed")]),
				carried([entry(K3, K2, "crossed-off")], { rule: "rename" }),
			];
			expect(statesOf(evs, OTHER_REV)).toEqual({
				[K4]: { state: "reviewed", carried: { from: 1, rule: "exact" } },
				[K3]: {
					state: "crossed-off",
					reason: "generated",
					carried: { from: 1, rule: "rename" },
				},
			});
			// The source patch set is untouched.
			expect(statesOf(evs, REV)[K1]).toEqual({ state: "reviewed" });
		});

		it("are ignored when the source cluster was unreviewed in `from`", () => {
			const evs = [...twoSets(), carried([entry(K4, K3, "reviewed")])];
			expect(statesOf(evs, OTHER_REV)).toEqual({});
		});

		it("are ignored when the source cluster has no state in `from`", () => {
			const evs = [...twoSets(), carried([entry(K4, K4, "reviewed")])];
			expect(statesOf(evs, OTHER_REV)).toEqual({});
		});

		it("are ignored when `from` is not a known patch set", () => {
			const evs = [
				...twoSets(),
				carried([entry(K4, K1, "reviewed")], { from: 3, to: 4 }),
			];
			expect(statesOf(evs, OTHER_REV)).toEqual({});
			const unknownTo = [
				...twoSets(),
				carried([entry(K4, K1, "reviewed")], { from: 1, to: 3 }),
			];
			expect(foldProgress(unknownTo).statesByRevision.size).toBe(2);
			expect(statesOf(unknownTo, OTHER_REV)).toEqual({});
		});

		it("are ignored when the source entry was itself carried", () => {
			const evs = [
				...twoSets(),
				carried([entry(K4, K1, "reviewed")]),
				started(THIRD_REV, 3, 2),
				// K4 in PS2 is a carried entry, not a human state.
				carried([entry(K4, K4, "reviewed")], { from: 2, to: 3 }),
				// K2 in PS2 has no state at all.
				carried([entry(K2, K2, "crossed-off")], { from: 2, to: 3 }),
			];
			expect(statesOf(evs, THIRD_REV)).toEqual({});
			expect(statesOf(evs, OTHER_REV)[K4]).toMatchObject({
				state: "reviewed",
			});
		});

		it("are ignored when the entry's state differs from the source's", () => {
			const evs = [
				...twoSets(),
				carried([entry(K4, K1, "crossed-off"), entry(K3, K2, "reviewed")]),
			];
			expect(statesOf(evs, OTHER_REV)).toEqual({});
		});

		it("are ignored when the source state reached `from` after the carry", () => {
			// The source cluster's human state must stand at the carry's moment.
			const evs = [
				started(REV, 1),
				started(OTHER_REV, 2, 1),
				carried([entry(K4, K1, "reviewed")]),
				state(K1, "reviewed"),
			];
			expect(statesOf(evs, OTHER_REV)).toEqual({});
		});

		it("are ignored when from isn't before to, even past the parser", () => {
			// newEvent doesn't validate: the fold must hold the rule on its own.
			const evs = [
				...twoSets(),
				state(K4, "reviewed", { patchset: OTHER_REV }),
				carried([entry(K1, K4, "reviewed")], { from: 2, to: 1 }),
				carried([entry(K2, K2, "crossed-off")], { from: 1, to: 1 }),
			];
			expect(statesOf(evs, REV)[K1]).toEqual({ state: "reviewed" });
			expect(statesOf(evs, REV)[K2]).toEqual({
				state: "crossed-off",
				reason: "generated",
			});
			expect(statesOf(evs, OTHER_REV)).toEqual({ [K4]: { state: "reviewed" } });
		});

		it("are ignored unless the engine wrote them, even past the parser", () => {
			const before = twoSets();
			const human = {
				...carried([entry(K4, K1, "reviewed")]),
				by: "human" as const,
			};
			expect(statesOf([...before, human], OTHER_REV)).toEqual({});
			// The same event by the engine carries.
			const auto = carried([entry(K4, K1, "reviewed")]);
			expect(statesOf([...before, auto], OTHER_REV)).toHaveProperty(K4);
		});

		it("apply entry by entry: a bad entry doesn't take the good ones with it", () => {
			const evs = [
				...twoSets(),
				carried([entry(K4, K1, "reviewed"), entry(K3, K3, "reviewed")]),
			];
			expect(Object.keys(statesOf(evs, OTHER_REV))).toEqual([K4]);
		});

		it("lose to a later human state on the same key", () => {
			const evs = [
				...twoSets(),
				carried([entry(K4, K1, "reviewed")]),
				state(K4, "unreviewed", { patchset: OTHER_REV }),
			];
			expect(statesOf(evs, OTHER_REV)).toEqual({
				[K4]: { state: "unreviewed" },
			});
		});

		it("don't override an earlier-ordered human untick in the target, and do a later one", () => {
			const base = twoSets();
			const untick = state(K4, "unreviewed", { patchset: OTHER_REV });
			const carry = carried([entry(K4, K1, "reviewed")]);
			// Ordered by (ts, id): the carry comes first, the untick wins.
			const first = [...base, { ...carry, ts: untick.ts - 1 }, untick];
			expect(statesOf(first, OTHER_REV)[K4]).toEqual({ state: "unreviewed" });
			// The engine never writes this, but the rule is last event wins.
			const later = [...base, untick, { ...carry, ts: untick.ts + 1 }];
			expect(statesOf(later, OTHER_REV)[K4]).toMatchObject({
				state: "reviewed",
				carried: { from: 1, rule: "exact" },
			});
		});

		it("can chain: a human state carried into PS2 and then a human re-tick carries on", () => {
			const evs = [
				...twoSets(),
				carried([entry(K4, K1, "reviewed")]),
				state(K4, "reviewed", { patchset: OTHER_REV }),
				started(THIRD_REV, 3, 2),
				carried([entry(K4, K4, "reviewed")], { from: 2, to: 3 }),
			];
			expect(statesOf(evs, THIRD_REV)).toEqual({
				[K4]: { state: "reviewed", carried: { from: 2, rule: "exact" } },
			});
		});
	});

	describe("partial marks (lines-reviewed)", () => {
		it("union into the cluster's reviewed lines, in any order", () => {
			const evs = [
				started(),
				linesReviewed(K1, [[0, 3]]),
				linesReviewed(K1, [[5, 7]]),
				linesReviewed(K1, [[2, 4]]),
			];
			expect(statesOf(shuffle(evs), REV)).toEqual({
				[K1]: {
					state: "unreviewed",
					lines: [
						[0, 4],
						[5, 7],
					],
				},
			});
		});

		it("a later whole-cluster mark overrides earlier partial ones", () => {
			const evs = [
				started(),
				linesReviewed(K1, [[0, 3]]),
				state(K1, "reviewed"),
				linesReviewed(K2, [[0, 3]]),
				state(K2, "unreviewed"),
			];
			expect(statesOf(evs, REV)).toEqual({
				[K1]: { state: "reviewed" },
				[K2]: { state: "unreviewed" },
			});
		});

		it("a partial mark on a whole mark changes nothing (the writer resets the cluster first)", () => {
			const evs = [
				started(),
				state(K1, "reviewed"),
				linesCrossed(K1, [[0, 3]]),
				state(K2, "crossed-off", { reason: "generated" }),
				linesReviewed(K2, [[1, 2]]),
			];
			expect(statesOf(evs, REV)).toEqual({
				[K1]: { state: "reviewed" },
				[K2]: { state: "crossed-off", reason: "generated" },
			});
		});

		it("crossing lines off takes them from the reviewed ones, and back", () => {
			const evs = [
				started(),
				linesReviewed(K1, [[0, 6]]),
				linesCrossed(K1, [[2, 4]]),
				linesReviewed(K1, [[3, 4]]),
			];
			expect(statesOf(evs, REV)).toEqual({
				[K1]: {
					state: "unreviewed",
					lines: [
						[0, 2],
						[3, 6],
					],
					crossed: [[2, 3]],
				},
			});
		});

		it("since marks: the last per (since, path) wins, only by a human, only on a patch set", () => {
			const evs = [
				started(),
				sinceMark(1, "a.ts", [[10, 12]]),
				sinceMark(1, "b.ts", [[3, 4]]),
				sinceMark(1, "a.ts", [[10, 11]], { crossed: [[11, 12]] }),
				sinceMark(1, "c.ts", [[1, 2]], { by: "ai" }),
				sinceMark(1, "d.ts", [[1, 2]], { patchset: OTHER_REV }),
			];
			const progress = foldProgress(shuffle(evs));
			expect(progress.sinceMarks.get(REV)).toEqual([
				{
					since: 1,
					path: "a.ts",
					reviewed: { old: [[10, 11]], new: [] },
					crossed: { old: [[11, 12]], new: [] },
				},
				{
					since: 1,
					path: "b.ts",
					reviewed: { old: [[3, 4]], new: [] },
					crossed: { old: [], new: [] },
				},
			]);
			expect(progress.sinceMarks.get(OTHER_REV)).toBeUndefined();
			// One mark per (since, path): another since's mark on the path
			// is a mark of its own.
			expect(
				foldProgress([
					started(),
					sinceMark(1, "a.ts", [[10, 12]]),
					sinceMark(2, "a.ts", [[3, 4]]),
				]).sinceMarks.get(REV),
			).toHaveLength(2);
			// They never touch a cluster's state.
			expect(progress.states.size).toBe(0);
		});

		it("unticking a piece inside a reviewed cluster: unreviewed, then the rest reviewed, leaves exactly the rest", () => {
			const evs = [
				started(),
				state(K1, "reviewed"),
				state(K1, "unreviewed"),
				linesReviewed(K1, [
					[0, 4],
					[7, 10],
				]),
			];
			expect(statesOf(evs, REV)).toEqual({
				[K1]: {
					state: "unreviewed",
					lines: [
						[0, 4],
						[7, 10],
					],
				},
			});
		});

		it("ignores partial marks not written by a human, or for a revision that is no patch set", () => {
			const evs = [
				started(),
				linesReviewed(K1, [[0, 3]], { by: "ai" }),
				linesReviewed(K2, [[0, 3]], { by: "auto" }),
				linesReviewed(K3, [[0, 3]], { patchset: OTHER_REV }),
			];
			expect(statesOf(evs, REV)).toEqual({});
			expect(statesOf(evs, OTHER_REV)).toEqual({});
		});

		it("a partly reviewed source never carries", () => {
			const evs = [
				started(REV, 1),
				linesReviewed(K1, [[0, 3]]),
				started(OTHER_REV, 2, 1),
				carried([entry(K1, K1, "reviewed")]),
			];
			expect(statesOf(evs, OTHER_REV)).toEqual({});
		});
	});

	describe("split carries (CAR-156)", () => {
		// K1: a whole hunk's key before it split; K2, K3: its pieces.
		it("put a whole mark on the pieces, as human as the hunk's (a carried one stays carried), reason too", () => {
			const evs = [
				started(),
				started(OTHER_REV, 2, 1),
				state(K1, "crossed-off", { reason: "generated" }),
				state(K4, "reviewed"),
				carried([entry(K4, K4, "reviewed")]),
				splitCarried([
					{ key: K2, fromKey: K1, state: "crossed-off" },
					{ key: K3, fromKey: K1, state: "crossed-off" },
				]),
				splitCarried([{ key: K2, fromKey: K4, state: "reviewed" }], {
					patchset: OTHER_REV,
				}),
			];
			expect(statesOf(shuffle(evs), REV)).toMatchObject({
				[K2]: { state: "crossed-off", reason: "generated" },
				[K3]: { state: "crossed-off", reason: "generated" },
			});
			expect(statesOf(evs, REV)[K2]?.carried).toBeUndefined();
			expect(statesOf(evs, OTHER_REV)[K2]).toEqual({
				state: "reviewed",
				carried: { from: 1, rule: "exact" },
			});
		});

		it("map line marks onto a piece, whole when they cover it, by lines when partly", () => {
			const evs = [
				started(),
				linesReviewed(K1, [[0, 4]]),
				linesCrossed(K1, [[6, 8]]),
				splitCarried([
					{ key: K2, fromKey: K1, state: "reviewed", from: [[0, 2]] },
					{
						key: K3,
						fromKey: K1,
						state: "reviewed",
						from: [[2, 4]],
						lines: [[0, 2]],
					},
					{
						key: K3,
						fromKey: K1,
						state: "crossed-off",
						from: [[6, 7]],
						lines: [[3, 4]],
					},
				]),
			];
			expect(statesOf(evs, REV)).toMatchObject({
				[K2]: { state: "reviewed" },
				[K3]: { state: "unreviewed", lines: [[0, 2]], crossed: [[3, 4]] },
			});
		});

		it("never mark more than the hunk had: a stale or forged entry leaves the piece unreviewed", () => {
			const evs = [
				started(),
				state(K1, "reviewed"),
				linesReviewed(K4, [[0, 2]]),
				splitCarried([
					// The hunk is reviewed, not crossed off.
					{ key: K2, fromKey: K1, state: "crossed-off" },
					// K4's line 3 was never marked.
					{ key: K3, fromKey: K4, state: "reviewed", from: [[0, 3]] },
				]),
				// Not the engine's.
				splitCarried(
					[{ key: "5".repeat(64), fromKey: K1, state: "reviewed" }],
					{
						by: "human",
					},
				),
				// No such patch set.
				splitCarried(
					[{ key: "6".repeat(64), fromKey: K1, state: "reviewed" }],
					{ patchset: THIRD_REV },
				),
			];
			const states = statesOf(evs, REV);
			expect(states[K2]).toBeUndefined();
			expect(states[K3]).toBeUndefined();
			expect(states["5".repeat(64)]).toBeUndefined();
			expect(statesOf(evs, THIRD_REV)).toEqual({});
		});

		it("never override what a piece already holds, and lose to a later human mark", () => {
			const evs = [
				started(),
				state(K1, "reviewed"),
				state(K2, "unreviewed"),
				splitCarried([
					{ key: K2, fromKey: K1, state: "reviewed" },
					{ key: K3, fromKey: K1, state: "reviewed" },
				]),
				splitCarried([{ key: K3, fromKey: K1, state: "reviewed" }]),
				state(K3, "unreviewed"),
			];
			expect(statesOf(evs, REV)).toMatchObject({
				[K2]: { state: "unreviewed" },
				[K3]: { state: "unreviewed" },
			});
		});

		it("need the hunk's mark at the time: an entry before it marks nothing", () => {
			const evs = [
				started(),
				splitCarried([{ key: K2, fromKey: K1, state: "reviewed" }]),
				state(K1, "reviewed"),
			];
			expect(statesOf(evs, REV)[K2]).toBeUndefined();
		});

		describe("of a hunk's line carry (CAR-308): the piece stays carried and carries nothing further", () => {
			/** PS1 marks K1's lines [0,2); PS2 line-carries them onto K2. */
			const lineCarried = () => [
				started(REV, 1),
				state(K1, "unreviewed"),
				linesReviewed(K1, [[0, 2]]),
				started(OTHER_REV, 2, 1),
				at(
					newEvent(
						"lines-carried",
						"dan",
						{
							from: 1,
							to: 2,
							states: [
								{
									key: K2,
									fromKey: K1,
									state: "reviewed" as const,
									lines: [[0, 2] as [number, number]],
									fromLines: [[0, 2] as [number, number]],
								},
							],
						},
						"auto",
					),
				),
			];
			/** PS3 follows PS2 and tries both carries from K3 onto K4. */
			const nextPush = () => [
				started(THIRD_REV, 3, 2),
				carried([entry(K4, K3, "reviewed")], { from: 2, to: 3 }),
				at(
					newEvent(
						"lines-carried",
						"dan",
						{
							from: 2,
							to: 3,
							states: [
								{
									key: K4,
									fromKey: K3,
									state: "reviewed" as const,
									lines: [[0, 1] as [number, number]],
									fromLines: [[0, 1] as [number, number]],
								},
							],
						},
						"auto",
					),
				),
			];

			it("a piece the line carry covers keeps the tag, and PS3 carries nothing from it", () => {
				const evs = [
					...lineCarried(),
					splitCarried(
						[
							{
								key: K3,
								fromKey: K2,
								state: "reviewed",
								from: [[0, 2]],
								lines: [[0, 2]],
							},
						],
						{ patchset: OTHER_REV },
					),
					...nextPush(),
				];
				expect(statesOf(evs, OTHER_REV)[K3]).toEqual({
					state: "unreviewed",
					lines: [[0, 2]],
					linesCarried: { from: 1, lines: [[0, 2]] },
				});
				expect(statesOf(evs, THIRD_REV)[K4]).toBeUndefined();
			});

			it("an entry naming no piece lines (as written before CAR-308) leaves the piece unmarked, never the reviewer's own", () => {
				const evs = [
					...lineCarried(),
					splitCarried(
						[{ key: K3, fromKey: K2, state: "reviewed", from: [[0, 2]] }],
						{
							patchset: OTHER_REV,
						},
					),
					...nextPush(),
				];
				expect(statesOf(evs, OTHER_REV)[K3]).toBeUndefined();
				expect(statesOf(evs, THIRD_REV)[K4]).toBeUndefined();
			});

			it("two entries filling one piece from the line carry add up, still carried", () => {
				const mixed = [
					...lineCarried(),
					splitCarried(
						[
							{
								key: K3,
								fromKey: K2,
								state: "reviewed",
								from: [[1, 2]],
								lines: [[0, 1]],
							},
							{
								key: K3,
								fromKey: K2,
								state: "reviewed",
								from: [[0, 1]],
								lines: [[1, 2]],
							},
						],
						{ patchset: OTHER_REV },
					),
				];
				expect(statesOf(mixed, OTHER_REV)[K3]).toEqual({
					state: "unreviewed",
					lines: [[0, 2]],
					linesCarried: { from: 1, lines: [[0, 2]] },
				});
			});
		});

		it("a split-carried piece is a source for the next patch set's carry", () => {
			const evs = [
				started(),
				state(K1, "reviewed"),
				splitCarried([{ key: K2, fromKey: K1, state: "reviewed" }]),
				started(OTHER_REV, 2, 1),
				carried([entry(K2, K2, "reviewed")]),
			];
			expect(statesOf(evs, OTHER_REV)[K2]).toEqual({
				state: "reviewed",
				carried: { from: 1, rule: "exact" },
			});
		});
	});

	describe("thread placements", () => {
		it("keeps every human one in order, for reading as moves (CAR-139); an ai one is left out", () => {
			const a = placed("t1", 1, 3);
			const b = placed("t1", 1, 7);
			const c = placed("t2", 1, 2);
			const d = placed("t1", 2, 9);
			const ai = { ...placed("t3", 1, 4), by: "ai" as const };
			const progress = foldProgress(shuffle([started(), b, a, c, d, ai]));
			expect(progress.placed.map((e) => e.id).sort()).toEqual(
				[a, b, c, d].map((e) => e.id).sort(),
			);
		});

		it("never touch cluster states", () => {
			const progress = foldProgress([
				started(),
				state(K1, "reviewed"),
				placed("t1", 1, 3),
			]);
			expect(progress.states.get(K1)).toEqual({ state: "reviewed" });
		});
	});
});

describe("lines-carried (CAR-195)", () => {
	const linesCarried = (
		states: {
			key: string;
			fromKey: string;
			state: "reviewed" | "crossed-off";
			lines: [number, number][];
			fromLines: [number, number][];
		}[],
		by: "auto" | "human" = "auto",
	) => at(newEvent("lines-carried", "dan", { from: 1, to: 2, states }, by));
	/** PS1 on REV with `ps1` marks, PS2 on OTHER_REV, then `after`. */
	const fold = (ps1: CrbEvent[], after: CrbEvent[]) =>
		foldProgress([started(REV, 1), ...ps1, started(OTHER_REV, 2, 1), ...after])
			.states;

	it("carries a human mark's lines, reviewed and crossed off, into a cluster holding nothing", () => {
		const states = fold(
			[
				state(K1, "unreviewed"),
				linesReviewed(K1, [[0, 2]], { patchset: REV }),
				linesCrossed(K1, [[2, 3]]),
			],
			[
				linesCarried([
					{
						key: K2,
						fromKey: K1,
						state: "reviewed",
						lines: [[3, 5]],
						fromLines: [[0, 2]],
					},
					{
						key: K2,
						fromKey: K1,
						state: "crossed-off",
						lines: [[1, 2]],
						fromLines: [[2, 3]],
					},
				]),
			],
		);
		expect(states.get(K2)).toEqual({
			state: "unreviewed",
			lines: [[3, 5]],
			crossed: [[1, 2]],
			linesCarried: {
				from: 1,
				lines: [
					[1, 2],
					[3, 5],
				],
			},
		});
	});

	it("a whole human mark carries any of its lines", () => {
		const states = fold(
			[state(K1, "reviewed")],
			[
				linesCarried([
					{
						key: K2,
						fromKey: K1,
						state: "reviewed",
						lines: [[0, 1]],
						fromLines: [[4, 5]],
					},
				]),
			],
		);
		expect(states.get(K2)?.lines).toEqual([[0, 1]]);
	});

	it("fails closed: a source unmarked, missing, carried, marked the other way or not on those lines carries nothing", () => {
		const entry = (
			fromKey: string,
			state: "reviewed" | "crossed-off" = "reviewed",
		) =>
			linesCarried([
				{ key: K3, fromKey, state, lines: [[0, 1]], fromLines: [[1, 2]] },
			]);
		// Unmarked, and missing.
		expect(fold([], [entry(K1)]).get(K3)).toBeUndefined();
		// Marked the other way.
		expect(
			fold([state(K1, "crossed-off")], [entry(K1)]).get(K3),
		).toBeUndefined();
		// Marks of part that don't hold that line.
		expect(
			fold(
				[state(K1, "unreviewed"), linesReviewed(K1, [[0, 1]])],
				[entry(K1)],
			).get(K3),
		).toBeUndefined();
		// A source carried itself (PS1 as a carry's target).
		const chained = foldProgress([
			started(REV, 1),
			state(K1, "reviewed"),
			started(OTHER_REV, 2, 1),
			carried([{ key: K2, fromKey: K1, state: "reviewed" }]),
			started(THIRD_REV, 3, 2),
			at(
				newEvent(
					"lines-carried",
					"dan",
					{
						from: 2,
						to: 3,
						states: [
							{
								key: K3,
								fromKey: K2,
								state: "reviewed",
								lines: [[0, 1]],
								fromLines: [[0, 1]],
							},
						],
					},
					"auto",
				),
			),
		]).states;
		expect(chained.get(K3)).toBeUndefined();
	});

	it("never over a human mark, and a human mark after it replaces it", () => {
		const entry = linesCarried([
			{
				key: K2,
				fromKey: K1,
				state: "reviewed",
				lines: [[0, 1]],
				fromLines: [[0, 1]],
			},
		]);
		expect(
			fold(
				[state(K1, "reviewed")],
				[state(K2, "unreviewed", { patchset: OTHER_REV }), entry],
			).get(K2),
		).toEqual({ state: "unreviewed" });
		expect(
			fold(
				[state(K1, "reviewed")],
				[entry, state(K2, "unreviewed", { patchset: OTHER_REV })],
			).get(K2),
		).toEqual({ state: "unreviewed" });
	});

	it("only the engine's: a human lines-carried is dropped on parse and ignored by the fold", () => {
		const states = fold(
			[state(K1, "reviewed")],
			[
				linesCarried(
					[
						{
							key: K2,
							fromKey: K1,
							state: "reviewed",
							lines: [[0, 1]],
							fromLines: [[0, 1]],
						},
					],
					"human",
				),
			],
		);
		expect(states.get(K2)).toBeUndefined();
	});

	/** A `lines-carried` event from patch set `from` to `to`, one entry. */
	const hop = (from: number, to: number, key: string, fromKey: string) =>
		at(
			newEvent(
				"lines-carried",
				"dan",
				{
					from,
					to,
					states: [
						{
							key,
							fromKey,
							state: "reviewed" as const,
							lines: [[0, 1] as [number, number]],
							fromLines: [[0, 1] as [number, number]],
						},
					],
				},
				"auto",
			),
		);

	it("a source that is itself a line carry carries nothing further", () => {
		const states = foldProgress([
			started(REV, 1),
			state(K1, "reviewed"),
			started(OTHER_REV, 2, 1),
			hop(1, 2, K2, K1),
			started(THIRD_REV, 3, 2),
			hop(2, 3, K3, K2),
		]).statesByRevision;
		expect(states.get(OTHER_REV)?.get(K2)?.linesCarried).toEqual({
			from: 1,
			lines: [[0, 1]],
		});
		expect(states.get(THIRD_REV)?.get(K3)).toBeUndefined();
	});

	it("never over a human line mark already there", () => {
		const states = fold(
			[state(K1, "reviewed")],
			[
				state(K2, "unreviewed", { patchset: OTHER_REV }),
				linesReviewed(K2, [[3, 4]], { patchset: OTHER_REV }),
				hop(1, 2, K2, K1),
			],
		);
		expect(states.get(K2)).toEqual({ state: "unreviewed", lines: [[3, 4]] });
	});

	it("never over a human whole mark: a crossed-off cluster stays crossed off", () => {
		const states = fold(
			[state(K1, "reviewed")],
			[state(K2, "crossed-off", { patchset: OTHER_REV }), hop(1, 2, K2, K1)],
		);
		expect(states.get(K2)).toEqual({ state: "crossed-off" });
	});

	it("never over a human unmark either: a cluster the reviewer left unreviewed stays so", () => {
		const states = fold(
			[state(K1, "reviewed")],
			[state(K2, "unreviewed", { patchset: OTHER_REV }), hop(1, 2, K2, K1)],
		);
		expect(states.get(K2)).toEqual({ state: "unreviewed" });
	});

	it("fails closed on a forged entry or event: lines not matching their source's, an unknown patch set, a hop not forward, a human's", () => {
		// More lines than the source lines they stand for.
		expect(
			fold(
				[state(K1, "reviewed")],
				[
					linesCarried([
						{
							key: K2,
							fromKey: K1,
							state: "reviewed",
							lines: [[0, 3]],
							fromLines: [[0, 1]],
						},
					]),
				],
			).get(K2),
		).toBeUndefined();
		// From a patch set there is none of.
		expect(
			foldProgress([
				started(REV, 1),
				state(K1, "reviewed"),
				started(OTHER_REV, 2, 1),
				hop(5, 2, K2, K1),
			]).states.get(K2),
		).toBeUndefined();
		// Into a patch set there is none of (nothing to throw on either).
		expect(() =>
			foldProgress([started(REV, 1), state(K1, "reviewed"), hop(1, 5, K2, K1)]),
		).not.toThrow();
		// Within one patch set (one that names itself as the one it follows).
		expect(
			foldProgress([
				started(REV, 1, 1),
				state(K1, "reviewed"),
				hop(1, 1, K2, K1),
			]).states.get(K2),
		).toBeUndefined();
	});

	describe("marking other lines of a cluster holding a line carry (CAR-333)", () => {
		/**
		 * PS1 reviews K1 whole; PS2 line-carries lines 0–2 of K2 from it
		 * (reviewed), then `after` (the writer's reset and lines, as one
		 * piece's tick sends them).
		 */
		const carriedThen = (after: () => CrbEvent[]) =>
			foldProgress([
				started(REV, 1),
				state(K1, "reviewed"),
				started(OTHER_REV, 2, 1),
				linesCarried([
					{
						key: K2,
						fromKey: K1,
						state: "reviewed",
						lines: [[0, 2]],
						fromLines: [[0, 2]],
					},
				]),
				...after(),
			]);
		const on = { patchset: OTHER_REV };
		/** The writer's events for a piece's change: a reset, then the lines. */
		const mark = (
			reviewed: [number, number][],
			crossed: [number, number][] = [],
		) => [
			state(K2, "unreviewed", on),
			...(reviewed.length > 0 ? [linesState(K2, reviewed, on)] : []),
			...(crossed.length > 0
				? [linesState(K2, crossed, { ...on, state: "crossed-off" })]
				: []),
		];

		it("ticking another line keeps the carried lines carried; only the ticked line is the reviewer's", () => {
			const states = carriedThen(() => [...mark([[0, 3]])]).states;
			expect(states.get(K2)).toEqual({
				state: "unreviewed",
				lines: [[0, 3]],
				linesCarried: { from: 1, lines: [[0, 2]] },
			});
		});

		it("ticking the last unread line keeps them carried (marked by lines, never a whole human mark)", () => {
			// Line 3 of 4 was marked before; ticking 2 leaves every line marked.
			const states = carriedThen(() => [
				...mark([[0, 3]]),
				...mark([[0, 4]]),
			]).states;
			expect(states.get(K2)).toEqual({
				state: "unreviewed",
				lines: [[0, 4]],
				linesCarried: { from: 1, lines: [[0, 2]] },
			});
		});

		it("unticking or crossing off a carried line makes that line the reviewer's; re-ticking it stays theirs", () => {
			// Untick line 1: line 0 stays carried.
			const unticked = carriedThen(() => [...mark([[0, 1]])]);
			expect(unticked.states.get(K2)).toEqual({
				state: "unreviewed",
				lines: [[0, 1]],
				linesCarried: { from: 1, lines: [[0, 1]] },
			});
			// Tick it again: it is the reviewer's own now.
			const again = carriedThen(() => [...mark([[0, 1]]), ...mark([[0, 2]])]);
			expect(again.states.get(K2)?.linesCarried).toEqual({
				from: 1,
				lines: [[0, 1]],
			});
			// Cross off line 1: crossed by hand, line 0 still carried.
			const crossed = carriedThen(() => [...mark([[0, 1]], [[1, 2]])]);
			expect(crossed.states.get(K2)).toEqual({
				state: "unreviewed",
				lines: [[0, 1]],
				crossed: [[1, 2]],
				linesCarried: { from: 1, lines: [[0, 1]] },
			});
		});

		it("unmarking every line, then marking them again, makes them the reviewer's", () => {
			const states = carriedThen(() => [
				state(K2, "unreviewed", on),
				...mark([[0, 2]]),
			]).states;
			expect(states.get(K2)).toEqual({ state: "unreviewed", lines: [[0, 2]] });
		});

		it("the whole-cluster box confirms everything as the reviewer's", () => {
			const states = carriedThen(() => [state(K2, "reviewed", on)]).states;
			expect(states.get(K2)).toEqual({ state: "reviewed" });
			// And unticking the box after that leaves nothing carried.
			const reset = carriedThen(() => [
				state(K2, "reviewed", on),
				...mark([[2, 3]]),
			]).states;
			expect(reset.get(K2)).toEqual({ state: "unreviewed", lines: [[2, 3]] });
		});

		it("the next push: the reviewer's own lines carry, the carried ones never again", () => {
			const events = [
				started(REV, 1),
				state(K1, "reviewed"),
				started(OTHER_REV, 2, 1),
				linesCarried([
					{
						key: K2,
						fromKey: K1,
						state: "reviewed",
						lines: [[0, 2]],
						fromLines: [[0, 2]],
					},
				]),
				...mark([[0, 3]]),
				started(THIRD_REV, 3, 2),
				at(
					newEvent(
						"lines-carried",
						"dan",
						{
							from: 2,
							to: 3,
							states: [
								// The ticked line: the reviewer's own, it carries.
								{
									key: K3,
									fromKey: K2,
									state: "reviewed" as const,
									lines: [[2, 3] as [number, number]],
									fromLines: [[2, 3] as [number, number]],
								},
								// A carried line: never again.
								{
									key: K4,
									fromKey: K2,
									state: "reviewed" as const,
									lines: [[0, 1] as [number, number]],
									fromLines: [[0, 1] as [number, number]],
								},
							],
						},
						"auto",
					),
				),
			];
			const ps3 = foldProgress(events).states;
			expect(ps3.get(K3)).toEqual({
				state: "unreviewed",
				lines: [[2, 3]],
				linesCarried: { from: 2, lines: [[2, 3]] },
			});
			expect(ps3.get(K4)).toBeUndefined();
			// Nor does the cluster carry whole: it is no human reviewed.
			const whole = foldProgress([
				...events.slice(0, -1),
				carried([{ key: K4, fromKey: K2, state: "reviewed" }], {
					from: 2,
					to: 3,
				}),
			]).states;
			expect(whole.get(K4)).toBeUndefined();
		});

		describe("an entry from PS2 into PS3, K2's lines 0–1 carried and line 2 ticked by hand in PS2", () => {
			const entry = (
				lines: [number, number][],
				fromLines: [number, number][],
			) =>
				at(
					newEvent(
						"lines-carried",
						"dan",
						{
							from: 2,
							to: 3,
							states: [
								{
									key: K3,
									fromKey: K2,
									state: "reviewed" as const,
									lines,
									fromLines,
								},
							],
						},
						"auto",
					),
				);
			const fold = (last: () => CrbEvent) =>
				foldProgress([
					started(REV, 1),
					state(K1, "reviewed"),
					started(OTHER_REV, 2, 1),
					linesCarried([
						{
							key: K2,
							fromKey: K1,
							state: "reviewed",
							lines: [[0, 2]],
							fromLines: [[0, 2]],
						},
					]),
					...mark([[0, 3]]),
					started(THIRD_REV, 3, 2),
					last(),
				]).states.get(K3);

			it("carries the reviewer's own line", () => {
				expect(fold(() => entry([[7, 8]], [[2, 3]]))).toEqual({
					state: "unreviewed",
					lines: [[7, 8]],
					linesCarried: { from: 2, lines: [[7, 8]] },
				});
			});

			it("an entry mixing own lines with carried ones (an older crb wrote one per cluster) carries nothing: which stands for which isn't stored", () => {
				expect(fold(() => entry([[5, 8]], [[0, 3]]))).toBeUndefined();
				expect(
					fold(() =>
						entry(
							[
								[0, 1],
								[4, 6],
							],
							[[0, 3]],
						),
					),
				).toBeUndefined();
				// Only carried lines, or a counterpart not marked at all.
				expect(fold(() => entry([[5, 7]], [[0, 2]]))).toBeUndefined();
				expect(fold(() => entry([[5, 7]], [[2, 4]]))).toBeUndefined();
			});

			it("slider twins: sorted lines don't pair in order, so no line of a mixed entry may carry by its place", () => {
				// The engine pairs in the target's scan order, then stores each
				// side sorted. A blank at a run's edge (the CAR-195 grown
				// shape) asks first and takes the last rank: K3's 4 stood for
				// K2's 2 (own), 5 for 0 and 6 for 1 (carried). Stored sorted,
				// 4–6 for 0–2 reads as if 6 stood for the own line 2; pairing
				// by place would carry 6, whose real source was carried.
				expect(fold(() => entry([[4, 7]], [[0, 3]]))).toBeUndefined();
			});
		});

		it("the order of events within one patch set doesn't matter beyond time: a lines-state before the reset is replaced", () => {
			const states = carriedThen(() => [
				linesState(K2, [[2, 3]], on),
				...mark([[0, 2]]),
			]).states;
			// The tick of line 2 was undone by the later change: 0–1 still carried.
			expect(states.get(K2)).toEqual({
				state: "unreviewed",
				lines: [[0, 2]],
				linesCarried: { from: 1, lines: [[0, 2]] },
			});
		});
	});

	it("only from the patch set the target follows: a hop past one is ignored", () => {
		const states = foldProgress([
			started(REV, 1),
			state(K1, "reviewed"),
			started(OTHER_REV, 2, 1),
			started(THIRD_REV, 3, 2),
			hop(1, 3, K3, K1),
		]).statesByRevision;
		expect(states.get(THIRD_REV)?.get(K3)).toBeUndefined();
	});
});

describe("triage events in the progress ref (CAR-604)", () => {
	it("drops triage events before comparing ids", () => {
		const raw = (type: string, ts: number, extra: object) => ({
			v: 1,
			id: "01jf00000000000000000000aa",
			ts,
			by: "human",
			actor: "dan",
			type,
			...extra,
		});
		const started = raw("patchset-started", 10, {
			patchset: 1,
			revision: REV,
			mergeBase: "1".repeat(40),
			head: "1".repeat(40),
		});
		// A triage-path with the patch set's id, sorting before it.
		const forged = raw("triage-path", 5, {
			head: "1".repeat(40),
			path: "quick",
		});
		const read = (list: object[]): CrbEvent[] =>
			parseEventLines(
				`s\n\n${list.map((e) => JSON.stringify(e)).join("\n")}\n`,
			);
		expect(read([forged]).map((e) => e.type)).toEqual(["triage-path"]);
		const alone = foldProgress(read([started]));
		expect(alone.patchsets).toHaveLength(1);
		for (const order of [
			[forged, started],
			[started, forged],
		]) {
			expect(foldProgress(read(order))).toEqual(alone);
		}
	});
});

describe("chapters events in the progress ref (CAR-536)", () => {
	// A chapters event is no progress: forged into the progress ref with a
	// real event's id, it must not take that event's place in the fold's
	// dedupe, whatever it sorts before.
	const ulid = (i: number) =>
		`01jf00000000000000000${String(i).padStart(5, "0")}`;
	const PS = REV;
	const CH = ulid(900);
	const raw = (i: number, ts: number, by = "human") => ({
		v: 1,
		id: ulid(i),
		ts,
		by,
		actor: "dan",
	});
	const read = (list: object[]): CrbEvent[] =>
		parseEventLines(`s\n\n${list.map((e) => JSON.stringify(e)).join("\n")}\n`);
	/** One forged event of each chapters type, with `id` and `ts`. */
	const forged = (id: string, ts: number): Record<string, object> => ({
		"chapters-set": {
			...raw(0, ts, "ai"),
			id,
			agent: { name: "claude", version: "1" },
			type: "chapters-set",
			patchset: PS,
			overview: "",
			flow: [],
			chapters: [{ id: CH, title: "T", intro: "" }],
			holds: [],
		},
		"chapter-text": {
			...raw(0, ts),
			id,
			type: "chapter-text",
			patchset: PS,
			chapter: CH,
			title: "x",
		},
		"chapters-arranged": {
			...raw(0, ts),
			id,
			type: "chapters-arranged",
			patchset: PS,
			chapters: [{ id: CH }],
		},
		"rows-placed": {
			...raw(0, ts),
			id,
			type: "rows-placed",
			patchset: PS,
			moves: [{ chapter: null, files: [{ path: "a.ts", new: [[1, 2]] }] }],
		},
		"chapters-carried": {
			...raw(0, ts, "auto"),
			id,
			type: "chapters-carried",
			patchset: PS,
			from: OTHER_REV,
			holds: [],
		},
	});
	const startedRaw = (
		i: number,
		ts: number,
		patchset: number,
		revision: string,
	) => ({
		...raw(i, ts),
		type: "patchset-started",
		patchset,
		revision,
		mergeBase: "1".repeat(40),
		head: String(patchset).repeat(40),
		...(patchset > 1 ? { since: patchset - 1 } : {}),
	});
	const marks = (i: number, ts: number, state: string) => ({
		...raw(i, ts),
		type: "line-marks",
		patchset: PS,
		files: [{ path: "a.ts", marks: [{ state, new: [[1, 5]] }] }],
	});
	const clusterState = (i: number, ts: number, state: string) => ({
		...raw(i, ts),
		type: "cluster-state",
		patchset: PS,
		cluster: K1,
		path: "a.ts",
		state,
	});
	/** What the progress fold reads from a ref. */
	const progress = (list: object[]) => {
		const events = read(list);
		const p = foldMarks(events);
		const legacy = foldProgress(events);
		return {
			marks: p.marks,
			patchset: p.patchset,
			patchsets: p.patchsets,
			states: legacy.statesByRevision,
		};
	};
	const cases: { name: string; ref: object[]; shadowed: object }[] = [
		(() => {
			const reset = marks(3, 30, "unreviewed");
			return {
				name: "the latest line-marks (a reset)",
				ref: [startedRaw(1, 10, 1, PS), marks(2, 20, "reviewed"), reset],
				shadowed: reset,
			};
		})(),
		(() => {
			const reset = clusterState(13, 30, "unreviewed");
			return {
				name: "a cluster-state reset",
				ref: [
					startedRaw(11, 10, 1, PS),
					clusterState(12, 20, "reviewed"),
					reset,
				],
				shadowed: reset,
			};
		})(),
		(() => {
			const newest = startedRaw(22, 30, 2, OTHER_REV);
			return {
				name: "the newest patchset-started",
				ref: [startedRaw(21, 10, 1, PS), newest],
				shadowed: newest,
			};
		})(),
		(() => {
			const only = startedRaw(31, 30, 1, PS);
			return {
				name: "the only patchset-started",
				ref: [only, marks(32, 40, "reviewed")],
				shadowed: only,
			};
		})(),
	];

	for (const { name, ref, shadowed } of cases) {
		it(`none of the five types takes the place of ${name}`, () => {
			const { id, ts } = shadowed as { id: string; ts: number };
			const expected = progress(ref);
			for (const at of [ts - 25, ts]) {
				for (const [type, e] of Object.entries(forged(id, at))) {
					// It parses: the fold, not the parser, must keep it out.
					expect(
						read([e]).map((x) => x.type),
						type,
					).toEqual([type]);
					for (const order of [
						[...ref, e],
						[e, ...ref],
					]) {
						expect(progress(order), `${type} at ${at}`).toEqual(expected);
					}
				}
			}
		});
	}
});
