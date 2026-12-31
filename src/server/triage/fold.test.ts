import { describe, expect, it } from "vitest";
import {
	analysis,
	ask,
	dimension,
	evidence,
	itemId,
} from "../../../test/triage.js";
import type {
	Analysis,
	Path,
	Score,
	SuggestionField,
	Target,
} from "../../shared/triage.js";
import {
	type CrbEvent,
	newEvent,
	parseEventLines,
	type TriageEvent,
} from "../review/events.js";
import {
	foldTriage,
	type HandEdit,
	headlessView,
	type StoredAnalysis,
	type StoredPost,
} from "./fold.js";

const id = (i: number) => `01jf00000000000000000${String(i).padStart(5, "0")}`;
const HEAD1 = "1".repeat(40);
const HEAD2 = "2".repeat(40);
const HEAD3 = "3".repeat(40);
/** The merge base `analysis` stores. */
const BASE = "b".repeat(40);
const AGENT = { name: "claude", version: "1.0.0" };

/** An event at time and id `i`: later ones have a larger `i`. */
const at = (
	i: number,
	type: TriageEvent["type"],
	payload: object,
	by: "human" | "ai" | "auto" = "human",
): CrbEvent =>
	({
		...newEvent(type, "dan", payload as never, by),
		id: id(i),
		ts: i * 10,
	}) as CrbEvent;

const pathEvent = (i: number, path: Path, head = HEAD1, post?: object) =>
	at(i, "triage-path", { head, path, ...(post ? { post } : {}) });
/** An analysis; its id is `id(i)`. */
const set = (i: number, head: string, extra: Partial<Analysis> = {}) =>
	at(i, "triage-set", { ...analysis(head, extra), agent: AGENT }, "ai");
/** An edit made on the analysis `id(on)` (null: none on screen). */
const edit = (i: number, on: number | null, target: Target, change: object) =>
	at(i, "triage-edit", {
		head: HEAD1,
		analysis: on === null ? null : id(on),
		target,
		...change,
	});
const decide = (
	i: number,
	on: number,
	target: Target,
	field: SuggestionField,
	decision: "accepted" | "dismissed",
	value: string | Score | true,
) =>
	at(i, "triage-suggestion", {
		analysis: id(on),
		target,
		field,
		decision,
		value,
	});

const BLAST: Target = { kind: "dimension", id: "blast-radius" };
const SUMMARY: Target = { kind: "summary" };
const value = (i: number): Target => ({ kind: "value", id: itemId(i) });
const askT = (i: number): Target => ({ kind: "ask", id: itemId(i) });
const reason = (target: Target, field: SuggestionField, why = "Because") => ({
	suggestions: [{ target, field, why }],
});
const blast = (score: Score, extra = {}) => ({
	dimensions: [dimension("blast-radius", score, extra)],
});

const shown = (events: CrbEvent[], head = HEAD1, base = BASE) =>
	foldTriage(events).shown(head, base);
const dims = (events: CrbEvent[], head = HEAD1) =>
	shown(events, head).analysis?.dimensions ?? [];
const scoreOf = (events: CrbEvent[], head = HEAD1) =>
	dims(events, head)[0]?.score;

describe("path and landing", () => {
	it("no path: lands on the overview", () => {
		const f = foldTriage([]);
		expect(f.landing).toBe("overview");
		expect(f.path).toBeNull();
		expect(f.shown(HEAD1, BASE)).toEqual({
			analysis: null,
			asks: [],
			sentBack: null,
		});
		expect(f.asked).toBeNull();
		expect(f.handEdits(HEAD1, BASE)).toEqual([]);
	});

	it("quick, then prepare: lands on files", () => {
		const f = foldTriage([pathEvent(1, "quick"), pathEvent(2, "prepare")]);
		expect(f.landing).toBe("files");
		expect(f.path).toEqual({
			path: "prepare",
			head: HEAD1,
			at: new Date(20).toISOString(),
		});
	});

	it("send-back last: lands on the overview", () => {
		const f = foldTriage([pathEvent(1, "quick"), pathEvent(2, "send-back")]);
		expect(f.landing).toBe("overview");
		expect(f.path?.path).toBe("send-back");
	});

	it("quick on one head, the review now at another: still lands on files", () => {
		// The landing takes no current head: a path's head never changes it.
		expect(foldTriage([pathEvent(1, "quick", HEAD1)]).landing).toBe("files");
		expect(foldTriage([pathEvent(1, "quick", HEAD2)]).landing).toBe("files");
	});

	it("any read order folds the same", () => {
		// One ts: the id orders them; of two events with one id the first by JSON text is kept.
		const a = pathEvent(1, "quick");
		const b = { ...pathEvent(2, "send-back"), ts: a.ts } as CrbEvent;
		const dup = { ...b, path: "prepare" } as CrbEvent;
		for (const order of [
			[a, b, dup],
			[dup, b, a],
			[b, dup, a],
			[dup, a, b],
		]) {
			expect(foldTriage(order).path?.path).toBe("prepare");
		}
	});

	it("an event whose details nest too deep to stringify hides no other", () => {
		const depth = 50_000;
		const deep = JSON.stringify(pathEvent(1, "quick")).slice(0, -1);
		const events = parseEventLines(
			`s\n\n${deep},"details":{"a":${"[".repeat(depth)}${"]".repeat(depth)}}}\n${JSON.stringify(pathEvent(2, "send-back"))}\n`,
		);
		expect(events).toHaveLength(2);
		expect(foldTriage(events).path?.path).toBe("send-back");
		expect(foldTriage(events.slice(0, 1)).path?.path).toBe("quick");
	});

	it("ignores events of other refs' types", () => {
		const chapters = {
			...newEvent("chapters-set", "dan", {
				patchset: "1".repeat(64),
				overview: "",
				flow: [],
				chapters: [],
				holds: [],
			} as never),
			id: id(1),
			ts: 1,
		} as CrbEvent;
		const marks = {
			...newEvent("line-marks", "dan", {
				patchset: "1".repeat(64),
				files: [],
			} as never),
			id: id(8),
			ts: 980,
		} as CrbEvent;
		// The forged one has the path's id and sorts before it.
		expect(foldTriage([chapters, marks, pathEvent(1, "quick")]).path).toEqual(
			foldTriage([pathEvent(1, "quick")]).path,
		);
	});

	const post = (n: number, texts: string[] = ["Add a test"]) => ({
		clientId: `tri.${itemId(n)}`,
		asks: texts.map((text, i) => ({ id: itemId(100 + i), text })),
		next: "author",
	});
	const posted = (i: number, n: number, url?: string) =>
		at(i, "triage-posted", {
			clientId: `tri.${itemId(n)}`,
			review: "PRR_1",
			...(url ? { url } : {}),
		});
	const failed = (i: number, n: number) =>
		at(i, "triage-posted", { clientId: `tri.${itemId(n)}`, failed: "422" });

	it("a post that failed doesn't set the landing; one in doubt does", () => {
		const events = [
			pathEvent(1, "quick"),
			pathEvent(2, "send-back", HEAD1, post(1)),
		];
		const doubt = foldTriage(events);
		expect(doubt.landing).toBe("overview");
		expect(doubt.path?.post).toEqual({
			state: "posting",
			clientId: `tri.${itemId(1)}`,
		});

		const f = foldTriage([...events, failed(3, 1)]);
		expect(f.landing).toBe("files");
		// Still the latest path, with its error to show.
		expect(f.path).toMatchObject({
			path: "send-back",
			post: { state: "failed", error: "422" },
		});

		const ok = foldTriage([...events, posted(3, 1, "https://github.com/r")]);
		expect(ok.landing).toBe("overview");
		expect(ok.path?.post).toEqual({
			state: "posted",
			clientId: `tri.${itemId(1)}`,
			url: "https://github.com/r",
		});
	});

	it("a posted answer stands whatever failure is told of it; an answer to no path is nothing", () => {
		const path = pathEvent(1, "send-back", HEAD1, post(1));
		for (const events of [
			[path, posted(2, 1), failed(3, 1)],
			[path, failed(2, 1), posted(3, 1)],
		]) {
			expect(foldTriage(events).path?.post?.state).toBe("posted");
		}
		expect(foldTriage([path, posted(2, 9)]).path?.post?.state).toBe("posting");
		expect([...foldTriage([posted(2, 9)]).posts]).toEqual([]);
	});

	it("a post sent again after a failure is in doubt again", () => {
		const f = foldTriage([
			pathEvent(1, "send-back", HEAD1, post(1)),
			failed(2, 1),
			pathEvent(3, "send-back", HEAD1, post(1)),
		]);
		expect(f.path?.post).toEqual({
			state: "posting",
			clientId: `tri.${itemId(1)}`,
		});
	});

	it("a post is on GitHub since its first record, whatever came after", () => {
		const f = foldTriage([
			pathEvent(1, "send-back", HEAD1, post(1)),
			posted(2, 1),
			pathEvent(3, "send-back", HEAD1, post(1)),
			posted(4, 1),
		]);
		expect(f.latestPost).toMatchObject({ at: 30, postedAt: 20 });
	});

	it("a post's steps are left until a later record of its review says otherwise; a failure says nothing of them", () => {
		const left = at(2, "triage-posted", {
			clientId: `tri.${itemId(1)}`,
			review: "PRR_1",
			unfinished: true,
		});
		const events = [pathEvent(1, "prepare", HEAD1, post(1)), left];
		for (const more of [[], [failed(3, 1)]]) {
			expect(foldTriage([...events, ...more]).path?.post).toEqual({
				state: "posted",
				clientId: `tri.${itemId(1)}`,
				unfinished: true,
			});
		}
		expect(foldTriage([...events, posted(3, 1)]).path?.post).toEqual({
			state: "posted",
			clientId: `tri.${itemId(1)}`,
		});
	});

	it("a Prepare left without its last steps is said on its head, whatever path came after it", () => {
		const left = (i: number, n: number) =>
			at(i, "triage-posted", {
				clientId: `tri.${itemId(n)}`,
				review: `PRR_${n}`,
				unfinished: true,
			});
		const events = [
			pathEvent(1, "prepare", HEAD1, post(1)),
			left(2, 1),
			pathEvent(3, "send-back", HEAD1, post(2)),
			failed(4, 2),
		];
		const f = foldTriage(events);
		expect(f.path?.post).toMatchObject({ state: "failed" });
		expect(f.shown(HEAD1, BASE).unfinished).toBe(true);
		// Pressing Prepare on another head wouldn't finish it.
		expect(f.shown(HEAD2, BASE)).not.toHaveProperty("unfinished");
		// Done since.
		const done = foldTriage([...events, posted(5, 1)]);
		expect(done.shown(HEAD1, BASE)).not.toHaveProperty("unfinished");
		// Only the head says whether it still matters: the review answers, open.
		expect(headlessView("rev", events.slice(0, 2))).toBeNull();
	});

	it("posts: every post by its client id, with its asks and what became of it", () => {
		const f = foldTriage([
			pathEvent(1, "send-back", HEAD1, post(1, ["A", "B"])),
			posted(2, 1, "https://github.com/r"),
			pathEvent(3, "prepare", HEAD2, post(2)),
		]);
		expect([...f.posts.values()]).toEqual([
			{
				clientId: `tri.${itemId(1)}`,
				path: "send-back",
				head: HEAD1,
				at: 10,
				next: "author",
				asks: [
					{ id: itemId(100), text: "A" },
					{ id: itemId(101), text: "B" },
				],
				state: "posted",
				review: "PRR_1",
				postedAt: 20,
				url: "https://github.com/r",
			},
			{
				clientId: `tri.${itemId(2)}`,
				path: "prepare",
				head: HEAD2,
				at: 30,
				next: "author",
				asks: [{ id: itemId(100), text: "Add a test" }],
				state: "posting",
			},
		] satisfies StoredPost[]);
	});

	describe("sentBack", () => {
		const sent = [
			set(1, HEAD1),
			pathEvent(2, "send-back", HEAD1, post(1, ["A", "B"])),
			posted(3, 1, "https://github.com/r"),
		];
		const previousAsks: Analysis["previousAsks"] = [
			{
				ask: itemId(100),
				status: "answered",
				why: "A test",
				sources: [{ check: "ci" }],
			},
		];
		const none = {
			at: new Date(20).toISOString(),
			head: HEAD1,
			url: "https://github.com/r",
			asks: [
				{ id: itemId(100), text: "A" },
				{ id: itemId(101), text: "B" },
			],
		};

		it("sentBack: only after the head moved, with the statuses of the shown analysis", () => {
			expect(shown(sent, HEAD1).sentBack).toBeNull();
			// Moved, not analyzed yet: no status.
			expect(shown(sent, HEAD2).sentBack).toEqual(none);
			expect(
				shown([...sent, set(4, HEAD2, { previousAsks })], HEAD2).sentBack,
			).toEqual({
				...none,
				asks: [
					{
						id: itemId(100),
						text: "A",
						status: "answered",
						why: "A test",
						sources: [{ check: "ci" }],
					},
					{ id: itemId(101), text: "B" },
				],
			});
		});

		it("statuses an analysis gave of an earlier Send Back aren't this one's", () => {
			// The asks keep their ids between Send Backs.
			const events = [
				...sent,
				set(4, HEAD2, { previousAsks }),
				pathEvent(5, "send-back", HEAD2, post(2, ["A"])),
				posted(6, 2),
				set(7, HEAD2, { previousAsks }),
			];
			expect(shown(events, HEAD3).sentBack).toEqual({
				at: new Date(50).toISOString(),
				head: HEAD2,
				asks: [{ id: itemId(100), text: "A" }],
			});
		});

		it("none for a post in doubt, a failed one or a prepare, posted or with no post", () => {
			const back = pathEvent(2, "send-back", HEAD1, post(1));
			expect(shown([back], HEAD2).sentBack).toBeNull();
			expect(shown([back, failed(3, 1)], HEAD2).sentBack).toBeNull();
			expect(
				shown([pathEvent(2, "prepare", HEAD1, post(1)), posted(3, 1)], HEAD2)
					.sentBack,
			).toBeNull();
			expect(shown([pathEvent(2, "prepare")], HEAD2).sentBack).toBeNull();
			// One that failed after one that posted: the posted one stays.
			expect(
				shown(
					[...sent, pathEvent(4, "send-back", HEAD2, post(2)), failed(5, 2)],
					HEAD2,
				).sentBack?.head,
			).toBe(HEAD1);
		});

		it("what became of the asks stays on a push after the one analyzed, the analysis then older", () => {
			const events = [...sent, set(4, HEAD2, { previousAsks })];
			const { analysis: a, sentBack } = shown(events, HEAD3);
			expect(a).toMatchObject({ head: HEAD2, older: true });
			expect(sentBack?.asks[0]).toMatchObject({ status: "answered" });
		});

		it("each ask reads as it was posted, whatever the reviewer did with it since", () => {
			const events = [
				...sent,
				edit(4, 1, askT(100), { field: "text", value: "Changed" }),
				edit(5, 1, askT(101), { removed: true }),
			];
			expect(shown(events, HEAD2).sentBack?.asks).toEqual(none.asks);
		});

		describe("one with no post (a preset's)", () => {
			const asks = [ask(1, { text: "A" }), ask(2, { text: "B" })];
			const one = set(1, HEAD1, { asks });
			const back = pathEvent(5, "send-back");

			it("counts as sent, with the asks the page showed then and no link", () => {
				const events = [
					one,
					edit(2, 1, askT(1), { field: "text", value: "Mine" }),
					edit(3, 1, askT(2), { removed: true }),
					edit(4, 1, askT(3), { field: "text", value: "Own", added: true }),
					back,
					// Nothing done since is part of it.
					edit(6, 1, askT(1), { field: "text", value: "Later" }),
					edit(7, 1, askT(4), { field: "text", value: "New", added: true }),
				];
				expect(shown(events, HEAD1).sentBack).toBeNull();
				expect(shown(events, HEAD2).sentBack).toEqual({
					at: new Date(50).toISOString(),
					head: HEAD1,
					asks: [
						{ id: itemId(1), text: "Mine" },
						{ id: itemId(3), text: "Own" },
					],
				});
			});

			it("an ask that is only suggested back wasn't on the page, so it wasn't sent", () => {
				const events = [
					one,
					edit(2, 1, askT(2), { removed: true }),
					set(3, HEAD1, { asks, ...reason(askT(2), "presence") }),
					back,
				];
				expect(shown(events, HEAD1).asks).toHaveLength(2);
				expect(shown(events, HEAD2).sentBack?.asks).toEqual([
					{ id: itemId(1), text: "A" },
				]);
			});

			it("an analysis of a later push says what became of it", () => {
				const told: Analysis["previousAsks"] = [
					{ ask: itemId(1), status: "partly", why: "Half", sources: [] },
				];
				const events = [one, back, set(6, HEAD2, { previousAsks: told })];
				expect(shown(events, HEAD2).sentBack?.asks).toEqual([
					{
						id: itemId(1),
						text: "A",
						status: "partly",
						why: "Half",
						sources: [],
					},
					{ id: itemId(2), text: "B" },
				]);
			});

			it("the newest Send Back is the one shown, posted or not", () => {
				const posts = [
					pathEvent(6, "send-back", HEAD2, post(1, ["A"])),
					posted(7, 1, "https://github.com/r"),
				];
				expect(shown([one, back, ...posts], HEAD3).sentBack).toMatchObject({
					head: HEAD2,
					url: "https://github.com/r",
				});
				const after = [one, ...posts, pathEvent(8, "send-back", HEAD2)];
				const { sentBack } = shown(after, HEAD3);
				expect(sentBack?.asks.map((k) => k.text)).toEqual(["A", "B"]);
				expect(sentBack).not.toHaveProperty("url");
			});
		});
	});
});

describe("the analysis shown", () => {
	it("the head's own analysis, else the latest older one, flagged older; a moved merge base flags it too", () => {
		const events = [
			set(1, HEAD1, { summary: "one" }),
			set(2, HEAD1, { summary: "one again" }),
			set(3, HEAD2, { summary: "two" }),
		];
		const of = (head: string, base = BASE) => {
			const a = shown(events, head, base).analysis;
			return [a?.summary.value, a?.older];
		};
		expect(of(HEAD1)).toEqual(["one again", false]);
		expect(of(HEAD2)).toEqual(["two", false]);
		expect(of(HEAD3)).toEqual(["two", true]);
		expect(of(HEAD2, "c".repeat(40))).toEqual(["two", true]);
	});

	it("holds what the event says: who, when, on what; the patch set is the reader's", () => {
		const e = {
			...set(1, HEAD1, { value: [evidence(1)] }),
			agent: { name: "cl\u202eaude\n", version: "1", machine: "m" },
		} as CrbEvent;
		expect(shown([e]).analysis).toEqual({
			id: id(1),
			head: HEAD1,
			base: BASE,
			at: new Date(10).toISOString(),
			agent: { name: "claude", version: "1" },
			patchset: null,
			older: false,
			summary: { value: "Adds a thing.", by: "ai" },
			dimensions: [
				{
					id: "blast-radius",
					name: "Name of blast-radius",
					question: "What about blast-radius?",
					score: { value: 4, by: "ai" },
					headline: { value: "Headline of blast-radius", by: "ai" },
					details: { value: "Details of blast-radius", by: "ai" },
				},
			],
			value: [
				{
					id: itemId(1),
					title: { value: "Evidence 1", by: "ai" },
					details: { value: "", by: "ai" },
					sources: [{ file: "test/e1.test.ts", range: [3, 9] }],
				},
			],
			safety: [],
			recommendation: { path: "prepare", reason: "It is large" },
		});
	});

	it("was: up or down, by the score shown now; none on the first analysis, and as it was once that one is older", () => {
		const one = set(1, HEAD1, blast(2));
		const two = set(3, HEAD2, blast(3));
		const of = (events: CrbEvent[], head = HEAD2) => {
			const d = dims(events, head)[0];
			return [d?.was, d?.score.value];
		};
		expect(of([one], HEAD1)).toEqual([undefined, 2]);
		expect(of([one, two])).toEqual([2, 3]);
		const mine = (value: Score) => edit(4, 3, BLAST, { field: "score", value });
		expect(of([one, two, mine(1)])).toEqual([2, 1]);
		expect(of([one, two, mine(2)])).toEqual([undefined, 2]);
		expect(of([one, two], HEAD3)).toEqual([2, 3]);
	});

	it("was: the previous push's shown score, only when it differs", () => {
		const was = (events: CrbEvent[], head = HEAD2) =>
			dims(events, head)[0]?.was;
		const one = set(1, HEAD1, blast(4));
		expect(was([one, set(3, HEAD2, blast(2))])).toBe(4);
		expect(was([one, set(3, HEAD2, blast(4))])).toBeUndefined();
		// The same head analyzed again is no earlier push.
		expect(was([one, set(2, HEAD1, blast(2))], HEAD1)).toBeUndefined();
		expect(was([one, set(3, HEAD2, blast(3)), set(4, HEAD2, blast(2))])).toBe(
			4,
		);
		// By the reviewer's value where they edited, on either side.
		const mine = edit(2, 1, BLAST, { field: "score", value: 5 });
		expect(was([one, mine, set(3, HEAD2, blast(4))])).toBeUndefined();
		expect(
			was([
				one,
				mine,
				set(3, HEAD2, { ...blast(2), ...reason(BLAST, "score") }),
				decide(4, 3, BLAST, "score", "accepted", 2),
			]),
		).toBe(5);
		// An edit made on the new push says nothing of what the old one showed.
		expect(
			was([
				one,
				set(3, HEAD2, blast(4)),
				edit(4, 3, BLAST, { field: "score", value: 1 }),
			]),
		).toBe(4);
		// A dimension the previous analysis didn't have.
		expect(
			was([
				set(1, HEAD1, { dimensions: [dimension("other", 1)] }),
				set(2, HEAD2, blast(2)),
			]),
		).toBeUndefined();
	});
});

describe("edits on fields", () => {
	it("a headline edit after a score edit keeps both", () => {
		const [d] = dims([
			set(1, HEAD1),
			edit(2, 1, BLAST, { field: "score", value: 2 }),
			edit(3, 1, BLAST, { field: "headline", value: "Mine" }),
		]);
		expect(d?.score).toEqual({ value: 2, by: "human", agent: 4 });
		expect(d?.headline).toEqual({
			value: "Mine",
			by: "human",
			agent: "Headline of blast-radius",
		});
		expect(d?.details.by).toBe("ai");
	});

	it("the newest edit of a field wins, on a later push too", () => {
		const events = [
			set(1, HEAD1, blast(4)),
			edit(2, 1, BLAST, { field: "score", value: 2 }),
			edit(3, 1, BLAST, { field: "score", value: 3 }),
			set(4, HEAD2, blast(5)),
		];
		expect(scoreOf(events, HEAD2)).toEqual({ value: 3, by: "human", agent: 5 });
	});

	it("cleared gives the field back to the agent, later analyses too", () => {
		const events = [
			set(1, HEAD1, blast(4)),
			edit(2, 1, BLAST, { field: "score", value: 2 }),
			edit(3, 1, BLAST, { field: "score", cleared: true }),
		];
		expect(scoreOf(events)).toEqual({ value: 4, by: "ai" });
		expect(scoreOf([...events, set(4, HEAD2, blast(5))], HEAD2)).toEqual({
			value: 5,
			by: "ai",
		});
	});

	it("an accepted suggestion does the same", () => {
		const events = [
			set(1, HEAD1, blast(4)),
			edit(2, 1, BLAST, { field: "score", value: 2 }),
			set(3, HEAD1, { ...blast(5), ...reason(BLAST, "score") }),
			decide(4, 3, BLAST, "score", "accepted", 5),
		];
		expect(scoreOf(events)).toEqual({ value: 5, by: "ai" });
		expect(scoreOf([...events, set(5, HEAD2, blast(1))], HEAD2)).toEqual({
			value: 1,
			by: "ai",
		});
		// Until the next hand edit.
		expect(
			scoreOf([...events, edit(5, 3, BLAST, { field: "score", value: 3 })]),
		).toMatchObject({ value: 3, by: "human" });
	});

	it("a dismissed value is not suggested again, another one is", () => {
		const says = (i: number, score: Score) =>
			set(i, HEAD1, { ...blast(score), ...reason(BLAST, "score", `Why ${i}`) });
		const events = [
			set(1, HEAD1, blast(4)),
			edit(2, 1, BLAST, { field: "score", value: 2 }),
			says(3, 5),
		];
		expect(scoreOf(events)?.suggestion).toEqual({ value: 5, why: "Why 3" });
		events.push(decide(4, 3, BLAST, "score", "dismissed", 5));
		expect(scoreOf(events)).toEqual({ value: 2, by: "human", agent: 5 });
		expect(scoreOf([...events, says(5, 5)])?.suggestion).toBeUndefined();
		expect(scoreOf([...events, says(5, 4)])?.suggestion).toEqual({
			value: 4,
			why: "Why 5",
		});
	});

	it("an accepted value edited over is not suggested again by that analysis; a later one's is", () => {
		const says = (i: number, score: Score) =>
			set(i, HEAD1, { ...blast(score), ...reason(BLAST, "score", `Why ${i}`) });
		const events = [
			set(1, HEAD1, blast(4)),
			edit(2, 1, BLAST, { field: "score", value: 2 }),
			says(3, 5),
			decide(4, 3, BLAST, "score", "accepted", 5),
			edit(5, 3, BLAST, { field: "score", value: 3 }),
		];
		expect(scoreOf(events)).toEqual({ value: 3, by: "human", agent: 5 });
		expect(scoreOf([...events, says(6, 5)])?.suggestion).toEqual({
			value: 5,
			why: "Why 6",
		});
		expect(scoreOf([...events, says(6, 4)])?.suggestion).toEqual({
			value: 4,
			why: "Why 6",
		});
	});

	it("the same value after trimming is no suggestion", () => {
		const events = (summary: string) => [
			set(1, HEAD1),
			edit(2, 1, SUMMARY, { field: "text", value: "Mine\nnow" }),
			set(3, HEAD1, { summary, ...reason(SUMMARY, "text") }),
		];
		expect(
			shown(events(" Mine\r\nnow\u202e ")).analysis?.summary.suggestion,
		).toBeUndefined();
		expect(shown(events("Other")).analysis?.summary.suggestion).toEqual({
			value: "Other",
			why: "Because",
		});
	});

	it("a differing value with no reason shows none", () => {
		const events = [
			set(1, HEAD1, blast(4)),
			edit(2, 1, BLAST, { field: "score", value: 2 }),
			// A reason for another field of the same dimension is not one.
			set(3, HEAD1, { ...blast(5), ...reason(BLAST, "headline") }),
		];
		expect(scoreOf(events)).toEqual({ value: 2, by: "human", agent: 5 });
	});

	it("a decision about an analysis the ref doesn't hold is dropped", () => {
		const events = [
			set(1, HEAD1, blast(4)),
			edit(2, 1, BLAST, { field: "score", value: 2 }),
			decide(3, 99, BLAST, "score", "accepted", 5),
		];
		expect(scoreOf(events)?.value).toBe(2);
	});
});

describe("items", () => {
	const itemsOf = (events: CrbEvent[], head = HEAD1) =>
		shown(events, head).analysis?.value ?? [];

	it("removed, included by a later analysis: only an add-back; accepted, it is back; dismissed, it stays gone until edited", () => {
		const again = (i: number) =>
			set(i, HEAD2, {
				value: [evidence(1)],
				...reason(value(1), "presence", `Again ${i}`),
			});
		const events = [
			set(1, HEAD1, { value: [evidence(1), evidence(2)] }),
			edit(2, 1, value(1), { removed: true }),
			again(3),
		];
		expect(itemsOf(events, HEAD2)).toMatchObject([
			{ id: itemId(1), addBack: { why: "Again 3" } },
		]);

		const back = [
			...events,
			decide(4, 3, value(1), "presence", "accepted", true),
		];
		expect(itemsOf(back, HEAD2)[0]).not.toHaveProperty("addBack");
		expect(itemsOf(back, HEAD2)).toHaveLength(1);

		const gone = [
			...events,
			decide(4, 3, value(1), "presence", "dismissed", true),
			again(5),
		];
		expect(itemsOf(gone, HEAD2)).toEqual([]);
		// Undone, removed anew, included again: a new question.
		const anew = [
			...gone,
			edit(6, 5, value(1), { restored: true }),
			edit(7, 5, value(1), { removed: true }),
			again(8),
		];
		expect(itemsOf(anew, HEAD2)).toMatchObject([
			{ addBack: { why: "Again 8" } },
		]);
	});

	it("removed on the analysis shown: gone, no add-back", () => {
		const events = [
			set(1, HEAD1, {
				value: [evidence(1), evidence(2)],
				...reason(value(1), "presence"),
			}),
			edit(2, 1, value(1), { removed: true }),
		];
		expect(itemsOf(events).map((e) => e.id)).toEqual([itemId(2)]);
		expect(
			itemsOf([...events, edit(3, 1, value(1), { restored: true })]).map(
				(e) => e.id,
			),
		).toEqual([itemId(1), itemId(2)]);
	});

	it("an add-back with no reason shows nothing", () => {
		expect(
			itemsOf(
				[
					set(1, HEAD1, { value: [evidence(1)] }),
					edit(2, 1, value(1), { removed: true }),
					set(3, HEAD2, { value: [evidence(1)] }),
				],
				HEAD2,
			),
		).toEqual([]);
	});

	it("an edited dimension the new analysis leaves out stays, its other fields from the analysis the edit named", () => {
		const named = dimension("fixability", 3, { headline: "Named" });
		const later = dimension("fixability", 5, { headline: "Later" });
		const events = [
			set(1, HEAD1, { dimensions: [dimension("a", 1), named] }),
			set(2, HEAD2, { dimensions: [later] }),
			edit(
				3,
				1,
				{ kind: "dimension", id: "fixability" },
				{
					field: "score",
					value: 2,
				},
			),
			set(4, HEAD3, { dimensions: [dimension("a", 1)] }),
		];
		const all = dims(events, HEAD3);
		expect(all.map((d) => d.id)).toEqual(["a", "fixability"]);
		expect(all[1]).toMatchObject({
			name: "Name of fixability",
			score: { value: 2, by: "human" },
			headline: { value: "Named", by: "ai" },
			older: true,
		});
		expect(all[1]?.score).not.toHaveProperty("agent");
		expect(all[0]).not.toHaveProperty("older");
		// Given back to the agent, which left it out: gone.
		expect(
			dims(
				[
					...events,
					edit(
						5,
						4,
						{ kind: "dimension", id: "fixability" },
						{
							field: "score",
							cleared: true,
						},
					),
				],
				HEAD3,
			).map((d) => d.id),
		).toEqual(["a"]);
	});

	it("an item edited again while it is only kept stays, from the last analysis that had it", () => {
		const events = [
			set(1, HEAD1, { value: [evidence(1, { details: "Proof" })] }),
			edit(2, 1, value(1), { field: "title", value: "Mine" }),
			set(3, HEAD2),
			// On screen: the analysis without it.
			edit(4, 3, value(1), { field: "title", value: "Mine again" }),
		];
		expect(itemsOf(events, HEAD2)).toEqual([
			{
				id: itemId(1),
				title: { value: "Mine again", by: "human" },
				details: { value: "Proof", by: "ai" },
				sources: evidence(1).sources,
				older: true,
			},
		]);
		expect(
			itemsOf([...events, edit(5, 3, value(1), { removed: true })], HEAD2),
		).toEqual([]);
	});

	it("an evidence item the agent moves to the other side keeps its edits, once", () => {
		const events = [
			set(1, HEAD1, { value: [evidence(1)] }),
			edit(2, 1, value(1), { field: "title", value: "Mine" }),
			set(3, HEAD2, { safety: [evidence(1)] }),
		];
		const a = shown(events, HEAD2).analysis;
		expect(a?.value).toEqual([]);
		expect(a?.safety).toMatchObject([{ title: { value: "Mine" } }]);
	});

	it("hand-added asks come after the agent's, in order", () => {
		const mine = (i: number, on: number | null, n: number, text: string) =>
			edit(i, on, askT(n), { field: "text", value: text, added: true });
		const events = [
			mine(1, null, 50, "First"),
			set(2, HEAD1, { asks: [ask(1, { why: "Unproven" }), ask(2)] }),
			mine(3, 2, 40, "Second"),
			edit(4, 2, askT(2), { field: "text", value: "Edited" }),
			edit(5, 2, askT(50), { field: "text", value: "First, better" }),
			set(6, HEAD2, { asks: [ask(3)] }),
		];
		expect(shown(events).asks).toEqual([
			{
				id: itemId(1),
				text: { value: "Please add 1", by: "ai" },
				why: "Unproven",
			},
			{
				id: itemId(2),
				text: { value: "Edited", by: "human", agent: "Please add 2" },
			},
			{
				id: itemId(50),
				text: { value: "First, better", by: "human" },
				added: true,
			},
			{ id: itemId(40), text: { value: "Second", by: "human" }, added: true },
		]);
		// The next push: the agent's new one, the edited one kept, then mine.
		expect(
			shown(events, HEAD2).asks.map((a) => [a.text.value, a.older ?? false]),
		).toEqual([
			["Please add 3", false],
			["Edited", true],
			["First, better", false],
			["Second", false],
		]);
		expect(
			shown([...events, edit(7, 2, askT(50), { removed: true })]).asks.map(
				(a) => a.id,
			),
		).toEqual([itemId(1), itemId(2), itemId(40)]);
	});

	it("a dimension's examples and the dimension an ask names come through", () => {
		const examples = { low: "A typo", mid: "One page", high: "Every tenant" };
		const events = [
			set(1, HEAD1, {
				...blast(5, { examples }),
				asks: [ask(1, { dimension: "blast-radius" }), ask(2)],
			}),
			edit(2, 1, BLAST, { field: "score", value: 2 }),
			edit(3, 1, askT(1), { field: "text", value: "Mine" }),
			edit(4, 1, askT(9), { field: "text", value: "Own", added: true }),
		];
		expect(dims(events)[0]?.examples).toEqual(examples);
		expect(shown(events).asks.map((a) => a.dimension)).toEqual([
			"blast-radius",
			undefined,
			undefined,
		]);
		expect(shown(events).asks[1]).not.toHaveProperty("dimension");
	});

	it("an ask kept from an older analysis names its dimension only while that one is shown", () => {
		const events = (dimensions: Analysis["dimensions"]) => [
			set(1, HEAD1, {
				dimensions: [dimension("monitoring", 5)],
				asks: [ask(1, { dimension: "monitoring" })],
			}),
			edit(2, 1, askT(1), { field: "text", value: "Mine" }),
			set(3, HEAD2, { dimensions }),
		];
		const kept = (list: CrbEvent[]) => shown(list, HEAD2).asks[0];
		expect(kept(events([dimension("monitoring", 3)]))).toMatchObject({
			dimension: "monitoring",
			older: true,
		});
		const without = events([dimension("fixability", 3)]);
		expect(kept(without)).toMatchObject({ older: true });
		expect(kept(without)).not.toHaveProperty("dimension");
	});

	it("asks written before any analysis show with none", () => {
		const events = [
			edit(1, null, askT(1), { field: "text", value: "Why?", added: true }),
		];
		expect(shown(events)).toEqual({
			analysis: null,
			asks: [
				{ id: itemId(1), text: { value: "Why?", by: "human" }, added: true },
			],
			sentBack: null,
		});
	});

	it("an added ask whose text is cleared goes back to what was added", () => {
		const events = [
			edit(1, null, askT(1), { field: "text", value: "Why?", added: true }),
			edit(2, null, askT(1), { field: "text", value: "How?" }),
			edit(3, null, askT(1), { field: "text", cleared: true }),
		];
		expect(shown(events).asks[0]?.text).toEqual({ value: "Why?", by: "human" });
	});
});

describe("for the writers", () => {
	it("asked: the newest request, of whatever head, with no analysis after it; askedAt: the newest of either", () => {
		const request = (i: number, head: string) =>
			at(i, "triage-requested", {
				head,
				thread: itemId(i),
				message: itemId(i + 1),
			});
		const none = foldTriage([edit(1, null, SUMMARY, { removed: true })]);
		expect(none.asked).toBeNull();
		expect(none.askedAt).toBe(0);
		const out = foldTriage([request(1, HEAD1), request(2, HEAD2)]);
		expect(out.asked).toEqual({
			id: id(2),
			head: HEAD2,
			thread: itemId(2),
			message: itemId(3),
		});
		expect(out.askedAt).toBe(20);
		// The agent stored for the push that came meanwhile: answered.
		const done = foldTriage([request(1, HEAD1), set(3, HEAD2)]);
		expect(done.asked).toBeNull();
		expect(done.askedAt).toBe(30);
		const again = [request(1, HEAD1), set(3, HEAD1), request(4, HEAD1)];
		expect(foldTriage(again).asked?.id).toBe(id(4));
	});

	it("heads: each with a request, whoever's and whatever came of it, or an analysis", () => {
		expect(
			foldTriage([edit(1, null, SUMMARY, { removed: true })]).heads,
		).toEqual(new Set());
		const asked = at(1, "triage-requested", {
			head: HEAD1,
			thread: itemId(1),
			message: itemId(2),
		});
		expect(foldTriage([asked, set(3, HEAD2)]).heads).toEqual(
			new Set([HEAD1, HEAD2]),
		);
	});

	it("analyses: each by its id, as stored", () => {
		const f = foldTriage([set(1, HEAD1), set(2, HEAD2, blast(1))]);
		expect([...f.analyses.keys()]).toEqual([id(1), id(2)]);
		expect(f.analyses.get(id(2))).toEqual({
			...analysis(HEAD2, blast(1)),
			id: id(2),
			at: 20,
			agent: AGENT,
		} satisfies StoredAnalysis);
	});

	it("minted: every evidence and ask id, the reviewer's asks too, no dimension", () => {
		const f = foldTriage([
			set(1, HEAD1, { value: [evidence(1)], asks: [ask(2)] }),
			set(2, HEAD2, { safety: [evidence(3)] }),
			edit(3, 2, askT(4), { field: "text", value: "Mine", added: true }),
		]);
		expect([...f.minted].sort()).toEqual([1, 2, 3, 4].map(itemId));
	});

	it("handEdits: each value that stands, each item removed, with what was dismissed on it", () => {
		const events = [
			set(1, HEAD1, { value: [evidence(1), evidence(2)], asks: [ask(3)] }),
			edit(2, 1, BLAST, { field: "score", value: 2 }),
			edit(3, 1, BLAST, { field: "headline", value: "Mine" }),
			edit(4, 1, BLAST, { field: "headline", cleared: true }),
			edit(5, 1, value(1), { removed: true }),
			edit(6, 1, value(2), { removed: true }),
			edit(7, 1, value(2), { restored: true }),
			edit(8, 1, askT(9), { field: "text", value: "Mine", added: true }),
			edit(9, 1, askT(10), { field: "text", value: "Gone", added: true }),
			edit(10, 1, askT(10), { removed: true }),
			set(11, HEAD1, {
				...blast(5),
				value: [evidence(1)],
				suggestions: [
					{ target: BLAST, field: "score", why: "w" },
					{ target: value(1), field: "presence", why: "w" },
				],
			}),
			decide(12, 11, BLAST, "score", "dismissed", 5),
			decide(13, 11, value(1), "presence", "dismissed", true),
		];
		const f = foldTriage(events);
		expect(f.handEdits(HEAD1, BASE)).toEqual([
			{ target: BLAST, field: "score", value: 2, dismissed: [5] },
			{
				target: value(1),
				field: "presence",
				removed: true,
				dismissed: [true],
			},
			{ target: askT(9), field: "text", value: "Mine", added: true },
		] satisfies HandEdit[]);
		// An edit holds on every head.
		expect(f.handEdits(HEAD3, HEAD3)).toEqual(f.handEdits(HEAD1, BASE));
	});
});

describe("headlessView", () => {
	const own = edit(1, null, askT(9), {
		field: "text",
		value: "Mine",
		added: true,
	});

	it("a review never analyzed reads whole from its ref: the path, their own asks", () => {
		expect(headlessView("rev", [own, pathEvent(2, "quick")])).toEqual({
			rev: "rev",
			landing: "files",
			path: { path: "quick", head: HEAD1, at: new Date(20).toISOString() },
			writable: true,
			// Only the review says which head it is of.
			head: null,
			analysis: null,
			sourceLinks: {},
			sourcesHead: null,
			sourceFiles: [],
			asks: [
				{ id: itemId(9), text: { value: "Mine", by: "human" }, added: true },
			],
			run: null,
			sentBack: null,
		});
	});

	it("null once the review's head matters (an analysis, a request, a Send Back that posts), or a post is in doubt", () => {
		const post = {
			clientId: `tri.${itemId(8)}`,
			asks: [{ id: itemId(9), text: "Mine" }],
			next: "author",
		};
		const asked = { head: HEAD1, thread: itemId(1), message: itemId(2) };
		for (const event of [
			set(2, HEAD1),
			at(2, "triage-requested", asked),
			pathEvent(2, "send-back", HEAD1, post),
			pathEvent(2, "send-back"),
		]) {
			expect(headlessView("rev", [own, event])).toBeNull();
		}
		const preparing = [own, pathEvent(2, "prepare", HEAD1, post)];
		expect(headlessView("rev", preparing)).toBeNull();
		const failed = { clientId: post.clientId, failed: "No" };
		expect(
			headlessView("rev", [...preparing, at(3, "triage-posted", failed)]),
		).toMatchObject({ path: { post: { state: "failed" } } });
	});
});
