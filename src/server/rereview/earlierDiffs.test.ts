import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	createGitFixture,
	GIT_TEST_TIMEOUTS,
	type GitFixture,
} from "../../../test/git-fixture";
import {
	aTxt,
	createRereviewHistory,
	type RereviewHistory,
} from "../../../test/rereview-fixture";
import { spawnsOf } from "../../../test/spawn-count";
import type { ClusterState, Snapshot } from "../../shared/types";
import { buildSnapshot } from "../diff/snapshot";
import type { StateEntry } from "../review/fold";
import {
	answerRereview,
	type EarlierPatchset,
	type SincePatchset,
	type TargetSnapshot,
	traceRereview,
} from "./engine";

/*
 * CAR-418: the since view traces where each earlier patch set's clusters
 * land (two diffs into the target per patch set). Only a patch set holding
 * a human state can give the carry anything (carryTraced reads nothing
 * else), so the others cost no git; identical diffs run once; and the
 * answer is exactly the one tracing every patch set gives.
 */

vi.setConfig(GIT_TEST_TIMEOUTS);

const record = (number: number, snapshot: Snapshot) => ({
	number,
	revision: snapshot.revision,
	mergeBase: snapshot.base,
	head: snapshot.head,
	startedAt: 0,
	since: null,
	shape: null,
	baseBranch: "main",
	interdiff: null,
});

const sinceOf = (
	number: number,
	snapshot: Snapshot,
	states: Map<string, StateEntry>,
): SincePatchset => ({
	...record(number, snapshot),
	baseBranch: "main",
	snapshot,
	states,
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

/** Every cluster of the snapshot in `state`, or only every other one with `some`. */
const marked = (
	snapshot: Snapshot,
	state: ClusterState = "reviewed",
	some = false,
): Map<string, StateEntry> =>
	new Map(
		snapshot.files
			.flatMap((f) => f.clusters)
			.filter((_, i) => !some || i % 2 === 0)
			.map((c) => [c.key, { state }]),
	);

/** Carried states only: nothing human, so nothing for the carry to read. */
const carriedOnly = (snapshot: Snapshot): Map<string, StateEntry> =>
	new Map(
		snapshot.files
			.flatMap((f) => f.clusters)
			.map((c) => [
				c.key,
				{
					state: "reviewed" as const,
					carried: { from: 1, rule: "exact" as const },
				},
			]),
	);

/**
 * The git command lines `run` starts itself, sorted (some start side by
 * side). Not those of the snapshots built before it: each starts a headings
 * run that nothing waits for, whose git could start during the first count
 * and make that one too high (CAR-621).
 */
const gitsOf = async (run: () => Promise<unknown>): Promise<string[]> =>
	(await spawnsOf(run)).calls.sort();

describe("earlier patch sets in the since view's trace (CAR-418)", () => {
	let fx: GitFixture;
	/** PS i's head: line i of a.txt changed (distinct heads, one base). */
	let heads: string[];
	const PUSHES = 9;
	beforeAll(() => {
		fx = createGitFixture([
			{ message: "base", files: { "a.txt": aTxt({}) } },
			...Array.from({ length: PUSHES }, (_, i) => ({
				message: `push ${i + 1}`,
				files: {
					"a.txt": aTxt(
						Object.fromEntries(
							Array.from({ length: i + 1 }, (_, j) => [
								j * 4 + 1,
								`push ${j + 1}`,
							]),
						),
					),
				},
			})),
		]);
		heads = fx.shas.slice(1);
	});
	afterAll(() => fx.cleanup());
	const base = () => fx.shas[0] as string;
	const snap = (head: string) => buildSnapshot(fx.path, base(), head);

	/** The gits of a trace from the last push but one to the last, with `n` earlier patch sets in `states`. */
	async function traceCost(
		n: number,
		states: (s: Snapshot) => Map<string, StateEntry>,
	): Promise<string[]> {
		const target = await snap(heads[PUSHES - 1] as string);
		const ps = await snap(heads[PUSHES - 2] as string);
		const earlier: EarlierPatchset[] = [];
		for (let i = 0; i < n; i++) {
			const s = await snap(heads[PUSHES - 3 - i] as string);
			earlier.push(earlierOf(PUSHES - 2 - i, s, states(s)));
		}
		return gitsOf(() =>
			traceRereview(
				fx.path,
				sinceOf(PUSHES - 1, ps, marked(ps)),
				earlier,
				targetOf(target),
				undefined,
				// The headings' run (CAR-559) is one git at any N, and may
				// start after the trace returns: left out of the count.
				{ headings: false },
			),
		);
	}

	it("earlier patch sets with no human state run no git: the trace costs the same at N as at 4N", async () => {
		const none = await traceCost(0, () => new Map());
		const few = await traceCost(1, () => new Map());
		const many = await traceCost(4, () => new Map());
		const carried = await traceCost(4, carriedOnly);
		expect([few, many, carried]).toEqual([none, none, none]);
		// A marked one still costs its diffs (the guard above counts them).
		expect((await traceCost(1, (s) => marked(s))).length).toBeGreaterThan(
			none.length,
		);
	});

	it("an untick is a human state too: that patch set is traced (it blocks an older mark)", async () => {
		const none = await traceCost(0, () => new Map());
		expect(
			(await traceCost(1, (s) => marked(s, "unreviewed"))).length,
		).toBeGreaterThan(none.length);
	});

	it("identical diffs run once: two marked patch sets on one head cost what one does", async () => {
		const target = await snap(heads[PUSHES - 1] as string);
		const ps = await snap(heads[PUSHES - 2] as string);
		const old = await snap(heads[0] as string);
		const trace = (earlier: EarlierPatchset[]) =>
			gitsOf(() =>
				traceRereview(
					fx.path,
					sinceOf(4, ps, marked(ps)),
					earlier,
					targetOf(target),
					undefined,
					// Its headings' run is counted: waited for, however slow.
					{ headingWaitMs: 60_000 },
				),
			);
		const one = await trace([earlierOf(1, old, marked(old))]);
		const twice = await trace([
			earlierOf(2, old, marked(old)),
			earlierOf(1, old, marked(old)),
		]);
		expect(twice).toEqual(one);
	});
});

type Commit = {
	[K in keyof RereviewHistory]: RereviewHistory[K] extends string ? K : never;
}[keyof RereviewHistory];

describe("the answer with untraced unmarked patch sets is the answer of tracing them all (CAR-418, principle 2)", () => {
	let h: RereviewHistory;
	beforeAll(() => {
		h = createRereviewHistory();
	});
	afterAll(() => h.cleanup());
	/** The snapshot from fixture commit `base` to `head`, by their names. */
	const snap = (base: Commit, head: Commit) =>
		buildSnapshot(h.path, h[base], h[head]);

	/** A human state on no cluster: makes the trace walk the patch set, as it did for every one before. */
	const forced = (states: Map<string, StateEntry>) =>
		new Map([...states, ["(no cluster)", { state: "unreviewed" as const }]]);

	const cases: {
		name: string;
		since: [Commit, Commit];
		target: [Commit, Commit];
		earlier: {
			at: [Commit, Commit];
			marks: "all" | "some" | "none" | "carried";
		}[];
	}[] = [
		{
			name: "rebased between pushes, marks on PS1 and PS3",
			since: ["b1", "amended"],
			target: ["b1c", "resolvedPlus"],
			earlier: [
				// latest first: PS4 … PS1
				{ at: ["b1", "rebased"], marks: "none" },
				{ at: ["b0", "h3"], marks: "some" },
				{ at: ["b0", "reworked"], marks: "none" },
				{ at: ["b0", "p2"], marks: "all" },
			],
		},
		{
			name: "P8 walk back across an unmarked patch set",
			since: ["b0", "reworked"],
			target: ["b0", "reworkedBack"],
			earlier: [
				{ at: ["b0", "h3"], marks: "none" },
				{ at: ["b0", "p2"], marks: "all" },
			],
		},
		{
			name: "nothing marked before the since patch set",
			since: ["b0", "h3"],
			target: ["b1", "mergedPlus"],
			earlier: [
				{ at: ["b0", "reworked"], marks: "none" },
				{ at: ["b0", "p2"], marks: "carried" },
			],
		},
	];

	for (const c of cases) {
		it(c.name, async () => {
			const n = c.earlier.length;
			const ps = await snap(...c.since);
			const since = sinceOf(n + 1, ps, marked(ps, "reviewed", true));
			const target = targetOf(await snap(...c.target));
			const earlier: EarlierPatchset[] = [];
			for (const [i, e] of c.earlier.entries()) {
				const s = await snap(...e.at);
				const states =
					e.marks === "all"
						? marked(s)
						: e.marks === "some"
							? marked(s, "crossed-off", true)
							: e.marks === "carried"
								? carriedOnly(s)
								: new Map<string, StateEntry>();
				earlier.push(earlierOf(n - i, s, states));
			}
			const traced = await traceRereview(h.path, since, earlier, target);
			const all = await traceRereview(
				h.path,
				since,
				earlier.map((e) => ({ ...e, states: forced(e.states) })),
				target,
			);
			// The comparison is real: the reference traced more.
			expect(all.traced.length).toBeGreaterThan(traced.traced.length);
			expect(answerRereview(traced, since, earlier, target)).toEqual(
				answerRereview(all, since, earlier, target),
			);
			const { traced: _t, earlier: _e, ...rest } = traced;
			const { traced: _at, earlier: _ae, ...restAll } = all;
			expect(rest).toEqual(restAll);
		});
	}
});

describe("an answer never carries past an untraced earlier patch set with a human state (CAR-418, principle 2)", () => {
	let h: RereviewHistory;
	beforeAll(() => {
		h = createRereviewHistory();
	});
	afterAll(() => h.cleanup());

	it("an untick synced to PS2 after the trace (which skipped PS2, then unmarked) blocks PS1's mark: nothing carries from PS1", async () => {
		// PS1 and PS2 on one head (a push of the same thing): one cluster key.
		const ps1 = await buildSnapshot(h.path, h.b0, h.p2);
		const ps2 = await buildSnapshot(h.path, h.b0, h.p2);
		const ps3 = await buildSnapshot(h.path, h.b0, h.reworked);
		const target = targetOf(await buildSnapshot(h.path, h.b0, h.reworkedBack));
		const since = sinceOf(3, ps3, marked(ps3));
		const atTrace = [
			earlierOf(2, ps2, new Map()),
			earlierOf(1, ps1, marked(ps1)),
		];
		const traced = await traceRereview(h.path, since, atTrace, target);
		expect(traced.earlier).toEqual([1]);
		// The untick on PS2 arrives later (synced from another machine).
		const x = ps1.files
			.flatMap((f) => f.clusters)
			.find((c) => c.newStart === 30)?.key as string;
		expect(x).toBeDefined();
		const now = [
			earlierOf(2, ps2, new Map([[x, { state: "unreviewed" as const }]])),
			earlierOf(1, ps1, marked(ps1)),
		];
		const { answer } = answerRereview(traced, since, now, target);
		const carried = answer.files.flatMap((f) =>
			f.clusters.filter((c) => c.kind === "carried"),
		);
		expect(carried.filter((c) => "from" in c && c.from === 1)).toEqual([]);
		// The trace of the moment agrees: PS2's untick blocks PS1's mark.
		const fresh = await traceRereview(h.path, since, now, target);
		expect(
			answerRereview(fresh, since, now, target)
				.answer.files.flatMap((f) => f.clusters)
				.filter((c) => c.kind === "carried" && c.from === 1),
		).toEqual([]);
	});
});
