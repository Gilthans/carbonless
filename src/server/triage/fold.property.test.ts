import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	analysis,
	ask,
	dimension,
	evidence,
	itemId,
} from "../../../test/triage";
import type { Analysis, Score, Target } from "../../shared/triage";
import {
	type CrbEvent,
	parseEventLines,
	serializeCommitMessage,
	type TriageEvent,
} from "../review/events";
import { foldTriage } from "./fold";

/**
 * The triage fold over random refs (spec "Storage", "Fold" and "Reading"):
 * the order events are read in and events read twice change nothing, and a
 * missing event never throws. Ids, times, analyses and client ids come from
 * small pools, so events collide, name what isn't there and arrive out of
 * order. Seeded by fast-check: no clock, no I/O.
 */
const eid = (i: number) => `01jg00000000000000000${String(i).padStart(5, "0")}`;
const HEADS = ["1", "2", "3"].map((d) => d.repeat(40));
const BASES = ["b", "c"].map((d) => d.repeat(40));

const head = fc.constantFrom(...HEADS);
const score = fc.integer({ min: 1, max: 5 }) as fc.Arbitrary<Score>;
const item = fc.integer({ min: 1, max: 4 }).map(itemId);
const text = fc.constantFrom("one", "two", " two ", "three");
const target = fc.oneof(
	fc.constant<Target>({ kind: "summary" }),
	fc.record({
		kind: fc.constant("dimension" as const),
		id: fc.constantFrom("a", "b"),
	}),
	fc.record({
		kind: fc.constantFrom("value" as const, "safety" as const, "ask" as const),
		id: item,
	}),
);
const FIELDS = {
	summary: ["text"],
	dimension: ["score", "headline", "details"],
	value: ["title", "details"],
	safety: ["title", "details"],
	ask: ["text"],
} as const;
const removable = (t: Target) => t.kind !== "summary" && t.kind !== "dimension";
const about = target.chain((t) =>
	fc.record({
		target: fc.constant(t),
		field: fc.constantFrom<string>(...FIELDS[t.kind]),
		presence: fc.constant(removable(t)),
	}),
);
/** An analysis's id: mostly one that may be there. */
const setId = fc.integer({ min: 0, max: 11 }).map(eid);

const setArb = fc
	.record({
		head,
		base: fc.constantFrom(...BASES),
		dims: fc.uniqueArray(fc.constantFrom("a", "b"), { minLength: 1 }),
		score,
		items: fc.uniqueArray(fc.integer({ min: 1, max: 4 })),
		sides: fc.array(fc.constantFrom("value", "safety", "asks"), {
			minLength: 4,
			maxLength: 4,
		}),
		suggestions: fc.array(about, { maxLength: 3 }),
		previous: fc.boolean(),
	})
	.map((s) => {
		const on = (side: string) => s.items.filter((n) => s.sides[n - 1] === side);
		return {
			type: "triage-set",
			by: "ai",
			agent: { name: "claude", version: "1" },
			...analysis(s.head, {
				base: s.base,
				dimensions: s.dims.map((d) => dimension(d, s.score)),
				value: on("value").map((n) => evidence(n)),
				safety: on("safety").map((n) => evidence(n)),
				asks: on("asks").map((n) => ask(n, { dimension: s.dims[0] as string })),
				suggestions: s.suggestions.map((x) => ({
					target: x.target,
					field: x.presence ? "presence" : x.field,
					why: "Because",
				})) as NonNullable<Analysis["suggestions"]>,
				...(s.previous
					? {
							previousAsks: [
								{ ask: itemId(1), status: "open", why: "", sources: [] },
							],
						}
					: {}),
			}),
		};
	});
const editArb = fc
	.record({
		about,
		how: fc.constantFrom("value", "cleared", "removed", "restored", "added"),
		analysis: fc.option(setId),
		head,
		score,
		text,
		item,
	})
	.map(
		({ about: a, how, analysis: on, head: h, score: s, text: t, item: i }) => {
			const base = { type: "triage-edit", by: "human", head: h, analysis: on };
			if (how === "added") {
				return {
					...base,
					target: { kind: "ask", id: i },
					field: "text",
					value: t,
					added: true,
				};
			}
			if ((how === "removed" || how === "restored") && a.presence) {
				return { ...base, target: a.target, [how]: true };
			}
			return {
				...base,
				target: a.target,
				field: a.field,
				...(how === "cleared"
					? { cleared: true }
					: { value: a.field === "score" ? s : t }),
			};
		},
	);
const decisionArb = fc
	.record({
		about,
		presence: fc.boolean(),
		analysis: setId,
		decision: fc.constantFrom("accepted", "dismissed"),
		score,
		text,
	})
	.map(({ about: a, presence, analysis: on, decision, score: s, text: t }) => {
		const add = presence && a.presence;
		return {
			type: "triage-suggestion",
			by: "human",
			analysis: on,
			target: a.target,
			field: add ? "presence" : a.field,
			decision,
			value: add ? true : a.field === "score" ? s : t,
		};
	});
const clientId = fc.integer({ min: 1, max: 2 }).map((i) => `tri.${itemId(i)}`);
const pathArb = fc
	.record({
		head,
		path: fc.constantFrom("send-back", "prepare", "quick"),
		clientId: fc.option(clientId),
	})
	.map(({ head: h, path, clientId: c }) => ({
		type: "triage-path",
		by: "human",
		head: h,
		path,
		...(c && path !== "quick"
			? {
					post: {
						clientId: c,
						asks: [{ id: itemId(1), text: "one" }],
						next: "author",
					},
				}
			: {}),
	}));
const postedArb = fc
	.record({ clientId, ok: fc.boolean() })
	.map(({ clientId: c, ok }) => ({
		type: "triage-posted",
		by: "human",
		clientId: c,
		...(ok ? { review: "PRR_1" } : { failed: "422" }),
	}));
const requestArb = head.map((h) => ({
	type: "triage-requested",
	by: "auto",
	head: h,
	thread: itemId(1),
	message: itemId(2),
}));

const eventArb = fc
	.record({
		// Few ids and times: some events share either, or both.
		n: fc.integer({ min: 0, max: 11 }),
		ts: fc.integer({ min: 1, max: 12 }),
		payload: fc.oneof(
			{ weight: 4, arbitrary: setArb as fc.Arbitrary<object> },
			{ weight: 5, arbitrary: editArb },
			{ weight: 3, arbitrary: decisionArb },
			{ weight: 2, arbitrary: pathArb },
			{ weight: 2, arbitrary: postedArb },
			{ weight: 1, arbitrary: requestArb },
		),
	})
	.map(
		({ n, ts, payload }) =>
			({ v: 1, id: eid(n), ts, actor: "dan", ...payload }) as CrbEvent,
	);
const eventsArb = fc.array(eventArb, { maxLength: 14 });

/** Everything a fold answers, as plain data. */
const all = (events: readonly CrbEvent[]) => {
	const f = foldTriage(events);
	return {
		path: f.path,
		landing: f.landing,
		analyses: [...f.analyses],
		posts: [...f.posts],
		minted: [...f.minted],
		asked: f.asked,
		at: HEADS.flatMap((h) =>
			BASES.map((b) => [f.shown(h, b), f.handEdits(h, b)]),
		),
	};
};

describe("foldTriage, over random refs", () => {
	it("the arbitrary's events are ones the ref keeps", () => {
		const seen = new Set<TriageEvent["type"]>();
		fc.assert(
			fc.property(eventArb, (e) => {
				const [read, ...rest] = parseEventLines(
					serializeCommitMessage("s", [e]),
				);
				expect(rest).toEqual([]);
				expect(read?.type).toBe(e.type);
				seen.add(e.type as TriageEvent["type"]);
			}),
			{ numRuns: 300 },
		);
		expect(seen.size).toBe(6);
	});

	it("any order and any duplicates fold the same", () => {
		fc.assert(
			fc.property(
				eventsArb.chain((events) =>
					fc.record({
						events: fc.constant(events),
						other: fc.shuffledSubarray(events).chain((again) =>
							fc.shuffledSubarray([...events, ...again], {
								minLength: events.length + again.length,
							}),
						),
					}),
				),
				({ events, other }) => {
					expect(all(other)).toEqual(all(events));
				},
			),
			{ numRuns: 300 },
		);
	});

	it("dropping any one event never throws, and every shown item is there once", () => {
		fc.assert(
			fc.property(eventsArb, (events) => {
				for (let i = -1; i < events.length; i++) {
					const { at } = all(events.filter((_, j) => j !== i));
					for (const [view] of at as [
						ReturnType<ReturnType<typeof foldTriage>["shown"]>,
					][]) {
						const ids = [
							...(view.analysis?.value ?? []),
							...(view.analysis?.safety ?? []),
							...view.asks,
						].map((x) => x.id);
						// One id may be evidence in one analysis and an ask in another here.
						const evidenceIds = ids.slice(0, ids.length - view.asks.length);
						expect(new Set(evidenceIds).size).toBe(evidenceIds.length);
						const askIds = view.asks.map((x) => x.id);
						expect(new Set(askIds).size).toBe(askIds.length);
					}
				}
			}),
			{ numRuns: 150 },
		);
	});
});
