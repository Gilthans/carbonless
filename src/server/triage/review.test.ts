import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createBareRepo,
	GIT_TEST_TIMEOUTS,
} from "../../../test/git-fixture.js";
import { dimension, itemId } from "../../../test/triage.js";
import type { AgentMessage, AgentThread } from "../../shared/agent.js";
import { type Source, sourceKey, type Target } from "../../shared/triage.js";
import { TRIAGE_LIMITS } from "../../shared/triageLimits.js";
import { stampAfter } from "../agent/store.js";
import { runGit } from "../git.js";
import { newEvent, type TriageEvent } from "../review/events.js";
import { RefStore } from "../review/refStore.js";
import {
	ReviewTriage,
	type SetTriageInput,
	TriageHeadError,
	TriagePinnedError,
	TriageRefusedError,
	type TriageSource,
} from "./review.js";
import type { QueueState } from "./runState.js";
import type { SourceContext } from "./sources.js";
import { TriageStore } from "./store.js";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const REVIEW = "01k9e6m2q8x4v7c3n5b0h1j2t6";
const HEAD = "1".repeat(40);
const OTHER = "2".repeat(40);
const BASE = "b".repeat(40);
const AGENT = { name: "claude", version: "1.0.0" };
const THREAD = itemId(90);
const ASKED = itemId(91);
const FILES = [
	{ path: "a.ts", status: "modified" as const, additions: 3, deletions: 2 },
];
const SIZE = { files: 1, additions: 3, deletions: 2 };
const BLAST: Target = { kind: "dimension", id: "blast-radius" };

let cleanup: () => void;
let refs: RefStore;
let repo: string;
let store: TriageStore;
let triage: ReviewTriage;
let head = HEAD;
let base = BASE;
/** What the session gives beside the store; tests change it. */
let run: TriageSource["run"];
let context: Partial<SourceContext>;
/** What the session has read of the PR, for the sources the page can't resolve. */
let links: TriageSource["links"];
/** What the queue says of the PR. */
let queue: QueueState | null;

const make = (pinned: string | null = null, on = store) =>
	new ReviewTriage({
		store: on,
		slug: "dan",
		pinned,
		at: () => ({ head, base, files: FILES }),
		follow: async () => {},
		ended: () => null,
		filesAt: async () => [],
		patchset: (h) => (h === HEAD ? 1 : null),
		sources: (at) => ({
			...at,
			artifacts: async () => [],
			fileSize: async (path) => (path === "a.ts" ? 10 : null),
			lineCount: async () => 20,
			checks: async () => [{ name: "build", status: "passing" as const }],
			description: async () => "Adds a thing.",
			comments: async () => [],
			...context,
		}),
		links: (sources) => links(sources),
		run: (message) => run(message),
		queue: () => queue,
		question: async (message) => (await run(message)).thread,
		// What posts and asks is post.test.ts's.
		poster: {
			check: () => {},
			over: () => false,
			pr: () => ({ owner: "acme", repo: "widget", number: 12 }),
			viewer: "dan",
			login: () => "Dan",
			send: () => Promise.reject(new Error("nothing posts here")),
			reviews: async () => [],
			finish: async () => null,
			holdKeeps: async () => () => false,
			found: () => {},
			landed: () => undefined,
		},
		prepare: () => Promise.reject(new Error("nothing is asked here")),
	});

beforeEach(() => {
	({ path: repo, cleanup } = createBareRepo());
	refs = new RefStore(repo);
	store = new TriageStore(refs, REVIEW, "dan");
	head = HEAD;
	base = BASE;
	context = {};
	links = async () => ({});
	queue = null;
	run = async () => ({ thread: conversation(), connected: false });
	triage = make();
});
afterEach(() => cleanup());

const FILE: Source = { file: "a.ts", range: [1, 3] };
const item = (title: string, extra: object = {}) => ({
	title,
	details: "",
	sources: [FILE],
	...extra,
});
const input = (extra: Partial<SetTriageInput> = {}): SetTriageInput => ({
	head: HEAD,
	base: BASE,
	summary: "Adds a thing.",
	dimensions: [dimension("blast-radius", 4)],
	value: [item("It is fast")],
	safety: [item("It is tested")],
	asks: [{ text: "Please add a test" }],
	recommendation: { path: "prepare", reason: "It is large" },
	...extra,
});
/** The review conversation: the request's question, and its answers. */
const conversation = (...answers: Partial<AgentMessage>[]): AgentThread => ({
	id: THREAD,
	anchor: { subject: "review" },
	openedBy: "human",
	at: "",
	resolved: false,
	waiting: answers.length === 0,
	unread: false,
	messages: [
		{ id: ASKED, by: "human", at: "", text: "Triage" },
		...answers.map(
			(a, i): AgentMessage => ({
				id: itemId(92 + i),
				by: "ai",
				at: "",
				text: "",
				stop: "end_turn",
				replyTo: ASKED,
				...a,
			}),
		),
	],
});
/** Stores an analysis; fails the test when it is refused. */
const stored = async (extra: Partial<SetTriageInput> = {}) => {
	const check = await triage.set(input(extra), AGENT);
	expect(check, JSON.stringify(check)).toMatchObject({ stored: true });
	return check.analysis as string;
};
const edit = (analysis: string | null, target: Target, change: object) =>
	triage.edit({ head, analysis, target, ...change } as never);
const add = (value: string) =>
	triage.edit({
		head,
		analysis: null,
		target: { kind: "ask" },
		added: true,
		value,
	});
const shown = async () => {
	const { analysis } = await triage.read();
	if (!analysis) throw new Error("no analysis");
	return analysis;
};
const events = async () => (await store.events()) as TriageEvent[];
const refusal = (p: Promise<unknown>) =>
	p.then(
		() => {
			throw new Error("not refused");
		},
		(e: unknown) => e as Error,
	);

describe("ReviewTriage.recordPath", () => {
	it("says it changed on an analysis, an edit and a path, never on a request alone or a write that changes nothing", async () => {
		const changed = vi.fn();
		const { source } = triage as unknown as { source: TriageSource };
		const told = new ReviewTriage({ ...source, changed });
		await told.request({ head, thread: THREAD, message: ASKED, by: "human" });
		expect(changed).toHaveBeenCalledTimes(0);
		await told.set(input(), AGENT);
		expect(changed).toHaveBeenCalledTimes(1);
		await told.edit({
			head,
			analysis: (await told.read()).analysis?.id ?? null,
			target: BLAST,
			field: "score",
			value: 2,
		});
		expect(changed).toHaveBeenCalledTimes(2);
		await told.recordPath(head, "quick");
		await told.recordPath(head, "quick");
		expect(changed).toHaveBeenCalledTimes(3);
	});

	it("the same head and path again leaves the ref's tip where it was", async () => {
		await triage.recordPath(HEAD, "quick");
		const tip = await store.revision();
		expect(tip).not.toBe("");
		await triage.recordPath(HEAD, "quick");
		expect(await store.revision()).toBe(tip);
	});

	it("takes no Send Back: one with no post would read as sent (a preset's)", () => {
		type Recorded = Parameters<ReviewTriage["recordPath"]>[1];
		// @ts-expect-error A press's Send Back always has its post (choose).
		const path: Recorded = "send-back";
		expect(path).toBe("send-back");
	});

	it("another path, or another head, still appends", async () => {
		await triage.recordPath(HEAD, "quick");
		let tip = await store.revision();
		await triage.recordPath(HEAD, "prepare");
		expect(await store.revision()).not.toBe(tip);
		tip = await store.revision();
		head = OTHER;
		await triage.recordPath(OTHER, "prepare");
		expect(await store.revision()).not.toBe(tip);
		tip = await store.revision();
		// Back to the first path after another: a new choice.
		await triage.recordPath(OTHER, "quick");
		expect(await store.revision()).not.toBe(tip);
	});
});

describe("ReviewTriage.set", () => {
	it("stores the analysis as the agent's, its ids minted", async () => {
		const id = await stored({
			summary: " Adds\u202e a thing.\r\n",
			asks: [{ text: "Add\na test", why: " ", dimension: "blast-radius" }],
		});
		const [event] = await events();
		expect(event).toMatchObject({
			id,
			type: "triage-set",
			by: "ai",
			agent: AGENT,
			head: HEAD,
			base: BASE,
		});
		// As committed: cleaned before it was stored, not only when read.
		const raw = await runGit(repo, ["log", "-1", "--format=%B", store.ref]);
		expect(raw).toContain("Add a test");
		expect(raw).not.toMatch(/\u202e|\\u202e|\\r/);
		expect(await shown()).toMatchObject({
			id,
			head: HEAD,
			patchset: 1,
			older: false,
			summary: { value: "Adds a thing.", by: "ai" },
		});
		const { asks, rev, writable } = await triage.read();
		expect(asks).toEqual([
			{
				id: expect.stringMatching(/^[0-9a-hjkmnp-tv-z]{26}$/),
				text: { value: "Add a test", by: "ai" },
				dimension: "blast-radius",
			},
		]);
		expect(rev).toBe(await triage.revision());
		expect(writable).toBe(true);
	});

	it("keeps the ids given and mints the others", async () => {
		await stored();
		const first = await shown();
		const [speed] = first.value;
		const [ask] = (await triage.read()).asks;
		await stored({
			value: [
				item("It is faster", { id: speed?.id }),
				item("It is smaller", { sources: [] }),
			],
			asks: [{ id: ask?.id, text: "Please add two tests" }],
		});
		const second = await shown();
		expect(second.value.map((v) => v.id)).toEqual([
			speed?.id,
			expect.not.stringMatching(String(speed?.id)),
		]);
		expect((await triage.read()).asks.map((a) => a.id)).toEqual([ask?.id]);
	});

	it("refuses an id no earlier analysis holds, and one of the other kind", async () => {
		await stored();
		const [speed] = (await shown()).value;
		const [ask] = (await triage.read()).asks;
		await add("My own ask");
		const own = (await triage.read()).asks.at(-1);
		const tip = await triage.revision();
		const check = await triage.set(
			input({
				value: [item("A", { id: itemId(5) }), item("B", { id: ask?.id })],
				// Any side of the evidence, though.
				safety: [item("C", { id: speed?.id })],
				asks: [
					{ id: own?.id, text: "Mine now" },
					{ id: itemId(6), text: "What" },
				],
			}),
			AGENT,
		);
		expect(check.stored).toBe(false);
		expect(check.analysis).toBeUndefined();
		expect(check.refused).toEqual([
			{ item: "value 1", why: expect.stringContaining(itemId(5)) },
			{ item: "value 2", why: expect.stringMatching(/an ask's/) },
			{ item: "ask 1", why: expect.stringMatching(/reviewer's own/) },
			{ item: "ask 2", why: expect.stringContaining(itemId(6)) },
		]);
		const swapped = await triage.set(
			input({ value: [], asks: [{ id: speed?.id, text: "Evidence no more" }] }),
			AGENT,
		);
		expect(swapped.refused).toEqual([
			{ item: "ask 1", why: expect.stringMatching(/evidence/) },
		]);
		expect(await triage.revision()).toBe(tip);
	});

	it("refuses a source that doesn't resolve, naming its item, and lists what has none", async () => {
		const check = await triage.set(
			input({
				value: [item("A", { sources: [FILE, { check: "nope" }] })],
				safety: [item("B", { sources: [] })],
			}),
			AGENT,
		);
		expect(check).toMatchObject({
			stored: false,
			refused: [
				{ item: "value 1", why: expect.stringMatching(/^source 2: .*"nope"/) },
			],
			unsourced: ["safety 1"],
		});
		expect(await triage.revision()).toBe("");
	});

	it("refuses a passed limit by its item, before any source is read", async () => {
		const fileSize = vi.fn(async () => 1);
		context = { fileSize };
		const check = await triage.set(
			input({ value: [item("x".repeat(TRIAGE_LIMITS.title + 1))] }),
			AGENT,
		);
		expect(check.refused).toEqual([
			{ item: "value 1", why: "a title of 121 characters: at most 120" },
		]);
		expect(fileSize).not.toHaveBeenCalled();
	});

	it("after a passed limit nothing else is looked at, and an id is never echoed whole", async () => {
		const id = `\u202e${"x".repeat(5000)}\u202e`;
		const target: Target = { kind: "ask", id: itemId(7) };
		const suggestions = [{ target, field: "text" as const, why: "Because" }];
		const check = await triage.set(
			input({
				value: [item("A", { id })],
				asks: [{ id: itemId(6), text: "What" }],
				suggestions,
			}),
			AGENT,
		);
		expect(check).toMatchObject({ needReason: [], leftOut: [] });
		expect(check.refused).toEqual([
			{ item: "value 1", why: expect.stringMatching(/not a lowercase ULID/) },
		]);
		expect(check.refused[0]?.why.length).toBeLessThan(120);
		expect(check.refused[0]?.why).not.toContain("\u202e");
	});

	it("an id it names is quoted", async () => {
		const target: Target = { kind: "ask", id: itemId(7) };
		const check = await triage.set(
			input({
				asks: [{ id: itemId(6), text: "What" }],
				suggestions: [{ target, field: "text", why: "Because" }],
				previousAsks: [
					{ ask: itemId(8), status: "open", why: "", sources: [] },
				],
			}),
			AGENT,
		);
		expect(check.refused.map((r) => r.why)).toEqual([
			expect.stringContaining(`"${itemId(6)}"`),
			expect.stringContaining(`"${itemId(7)}"`),
			expect.stringContaining(`"${itemId(8)}"`),
		]);
	});

	it("refuses a mark's key and an analysis over the byte cap, dry too", async () => {
		const marked = input({
			value: [item("A", { sources: [{ ...FILE, lines: [1] }] })],
		});
		const wide = "語".repeat(1900);
		const link = { link: `https://x.example/${wide}` };
		const sources = [link, link, link, link];
		context = { description: async () => link.link };
		const many = Array.from({ length: 5 }, (_, i) =>
			item(`T${i}`, { sources }),
		);
		const big = input({
			value: many,
			safety: many.map((m) => ({ ...m, details: wide })),
			dimensions: Array.from({ length: 8 }, (_, i) =>
				dimension(`d${i}`, 1, { details: "語".repeat(2000) }),
			),
		});
		for (const bad of [marked, big]) {
			for (const dryRun of [true, false]) {
				const check = await triage.set({ ...bad, dryRun }, AGENT);
				expect(check).toMatchObject({
					stored: false,
					refused: [
						{
							item: "analysis",
							why: expect.stringMatching(/carry a mark|size cap/),
						},
					],
				});
			}
		}
	});

	it("dryRun answers the same check and stores nothing", async () => {
		const check = await triage.set(input({ dryRun: true }), AGENT);
		expect(check).toEqual({
			stored: false,
			refused: [],
			unsourced: [],
			needReason: [],
			leftOut: [],
		});
		expect(await triage.revision()).toBe("");
	});

	it("an analysis equal to the head's is refused: nothing to change", async () => {
		await stored();
		const [speed] = (await shown()).value;
		for (const again of [
			input(),
			// White space is no change, nor is naming an item it keeps.
			input({
				summary: " Adds a thing. ",
				value: [item("It is fast", { id: speed?.id })],
			}),
			input({ dryRun: true }),
		]) {
			expect((await triage.set(again, AGENT)).refused).toEqual([
				{ item: "analysis", why: "Nothing to change" },
			]);
		}
		await stored({ summary: "Adds two things." });
		// Another head's is another analysis, whatever it says.
		head = OTHER;
		await stored({ head: OTHER, summary: "Adds two things." });
	});

	it("one the reviewer asked for again is stored though it is equal: it answers the request", async () => {
		await stored();
		await triage.request({
			head,
			thread: THREAD,
			message: ASKED,
			by: "human",
		});
		expect((await triage.read()).run).toEqual({
			state: "waiting",
			message: ASKED,
		});
		await stored();
		expect((await triage.read()).run).toBeNull();
		const all = await events();
		expect(all.at(-1)).toMatchObject({ request: all.at(-2)?.id });
	});

	it("a value that differs from the reviewer's needs a reason", async () => {
		const first = await stored();
		const [speed] = (await shown()).value;
		await edit(first, BLAST, { field: "score", value: 2 });
		// Edited as value; the agent now holds it as safety: the same item.
		const title = { kind: "value", id: speed?.id as string } as const;
		await edit(first, title, { field: "title", value: "Fast enough" });
		const next = {
			summary: "Adds more.",
			value: [],
			safety: [item("It is fast", { id: speed?.id })],
		};
		const check = await triage.set(input(next), AGENT);
		const moved: Target = { kind: "safety", id: speed?.id as string };
		expect(check).toMatchObject({
			stored: false,
			refused: [],
			needReason: [
				{ target: BLAST, field: "score", yours: 4, reviewers: 2 },
				{
					target: moved,
					field: "title",
					yours: "It is fast",
					reviewers: "Fast enough",
				},
			],
		});
		await stored({
			...next,
			suggestions: [
				{ target: BLAST, field: "score", why: "It touches billing" },
				{ target: title, field: "title", why: "Measured" },
			],
		});
		const now = await shown();
		expect(now.dimensions[0]?.score).toEqual({
			value: 2,
			by: "human",
			agent: 4,
			suggestion: { value: 4, why: "It touches billing" },
		});
		expect(now.safety[0]?.title).toMatchObject({
			value: "Fast enough",
			suggestion: { why: "Measured" },
		});
	});

	it("the reviewer's own value, white space aside, needs none", async () => {
		const first = await stored();
		await edit(first, { kind: "summary" }, { field: "text", value: "Mine." });
		await stored({ summary: " Mine.\n" });
	});

	it("an item the reviewer removed, included again, needs one too", async () => {
		const first = await stored();
		const [ask] = (await triage.read()).asks;
		const target: Target = { kind: "ask", id: ask?.id as string };
		await edit(first, target, { removed: true });
		const again = { asks: [{ id: target.id, text: "Please add a test" }] };
		const check = await triage.set(
			input({ ...again, summary: "More." }),
			AGENT,
		);
		expect(check.needReason).toEqual([
			{ target, field: "presence", yours: true, reviewers: "removed" },
		]);
		await stored({
			...again,
			suggestions: [{ target, field: "presence", why: "Still untested" }],
		});
		expect((await triage.read()).asks).toMatchObject([
			{ id: target.id, addBack: { why: "Still untested" } },
		]);
	});

	it("a suggestion for what the analysis doesn't hold is refused", async () => {
		const target: Target = { kind: "ask", id: itemId(7) };
		const check = await triage.set(
			input({ suggestions: [{ target, field: "text", why: "Because" }] }),
			AGENT,
		);
		expect(check.refused).toEqual([
			{ item: "suggestion 1", why: expect.stringContaining(itemId(7)) },
		]);
	});

	it("names what the reviewer edited and it leaves out, not what they removed or wrote", async () => {
		const first = await stored({
			dimensions: [dimension("blast-radius", 4), dimension("cost", 1)],
		});
		const cost: Target = { kind: "dimension", id: "cost" };
		const { value, safety } = await shown();
		const speed: Target = { kind: "value", id: value[0]?.id as string };
		const tested: Target = { kind: "safety", id: safety[0]?.id as string };
		await edit(first, cost, { field: "score", value: 3 });
		await edit(first, cost, { field: "headline", value: "Dear" });
		await edit(first, speed, { field: "title", value: "Fast" });
		await edit(first, tested, { field: "title", value: "Tested" });
		await edit(first, tested, { removed: true });
		await add("Mine");
		const check = await triage.set(
			input({ value: [], safety: [], dryRun: true }),
			AGENT,
		);
		expect(check).toMatchObject({
			refused: [],
			needReason: [],
			leftOut: [cost, speed],
		});
	});

	it("an edit that lands while its sources are checked makes it ask for a reason", async () => {
		const first = await stored();
		// Past its first checks, reading a source: held there.
		let letGo = () => {};
		const held = new Promise<void>((r) => {
			letGo = r;
		});
		let reading = () => {};
		const read = new Promise<void>((r) => {
			reading = r;
		});
		context = {
			fileSize: async () => {
				reading();
				await held;
				return 10;
			},
		};
		const setting = triage.set(input({ summary: "Later." }), AGENT);
		await read;
		await edit(first, BLAST, { field: "score", value: 1 });
		letGo();
		expect(await setting).toMatchObject({
			stored: false,
			needReason: [{ target: BLAST, field: "score", yours: 4, reviewers: 1 }],
		});
		expect((await shown()).dimensions[0]?.score.value).toBe(1);
	});

	it("another crb's edit under its commit (a moved tip) builds the check again", async () => {
		const first = await stored();
		const elsewhere = make(
			null,
			new TriageStore(new RefStore(repo), REVIEW, "dan"),
		);
		// The set's commit is made: held until the edit has landed.
		const transaction = refs.transaction.bind(refs);
		const held = vi
			.spyOn(refs, "transaction")
			.mockImplementationOnce(async (updates) => {
				await elsewhere.edit({
					head,
					analysis: first,
					target: BLAST,
					field: "score",
					value: 1,
				});
				return transaction(updates);
			});
		const check = await triage.set(input({ summary: "Later." }), AGENT);
		expect(held).toHaveBeenCalledTimes(1);
		expect(check).toEqual({
			stored: false,
			refused: [],
			unsourced: [],
			needReason: [{ target: BLAST, field: "score", yours: 4, reviewers: 1 }],
			leftOut: [],
		});
		expect((await shown()).id).toBe(first);
	});

	it("a head that moved is refused naming the new one, before and during the write", async () => {
		await expect(triage.set(input({ head: OTHER }), AGENT)).rejects.toThrow(
			TriageHeadError,
		);
		context = {
			fileSize: async () => {
				head = OTHER;
				return 10;
			},
		};
		const error = await refusal(triage.set(input(), AGENT));
		expect(error).toBeInstanceOf(TriageHeadError);
		expect((error as TriageHeadError).head).toBe(OTHER);
		expect(await triage.revision()).toBe("");
	});

	it("a base that moved is refused naming the new one, before and during the write", async () => {
		const moved = "c".repeat(40);
		await expect(
			triage.set(input({ base: moved }), AGENT),
		).rejects.toMatchObject({ head: HEAD, base: BASE });
		context = {
			fileSize: async () => {
				base = moved;
				return 10;
			},
		};
		const error = await refusal(triage.set(input(), AGENT));
		expect(error).toBeInstanceOf(TriageHeadError);
		expect(error).toMatchObject({ head: HEAD, base: moved });
		expect(await triage.revision()).toBe("");
	});

	it("a review pinned on a head only reads, dryRun included", async () => {
		const pinned = make(HEAD);
		const target = { kind: "ask" } as const;
		for (const write of [
			() => pinned.set(input(), AGENT),
			() => pinned.set(input({ dryRun: true }), AGENT),
			() =>
				pinned.edit({
					head,
					analysis: null,
					target,
					added: true,
					value: "Mine",
				}),
			() =>
				pinned.request({ head, thread: THREAD, message: ASKED, by: "auto" }),
		]) {
			await expect(write()).rejects.toThrow(TriagePinnedError);
		}
		expect((await pinned.read()).writable).toBe(false);
		expect(await pinned.revision()).toBe("");
	});

	it("a previous ask is one of the last Send Back's", async () => {
		const previousAsks = [
			{
				ask: itemId(8),
				status: "open" as const,
				why: "",
				sources: [{ check: "nope" }],
			},
		];
		const check = await triage.set(input({ previousAsks }), AGENT);
		expect(check.refused).toEqual([
			{ item: "previous ask 1", why: expect.stringMatching(/^source 1: /) },
			{ item: "previous ask 1", why: expect.stringContaining(itemId(8)) },
		]);
	});

	describe("on a head after a Send Back", () => {
		const LONG =
			`Attach the failure-rate dashboard ${"and more ".repeat(20)}`.trim();
		const append = (type: TriageEvent["type"], payload: object) =>
			store.append((events) => ({
				summary: "crb: triage path",
				events: [
					newEvent(
						type,
						"dan",
						payload as never,
						"human",
						stampAfter(events),
					) as TriageEvent,
				],
			}));
		/** `asks` posted on `on`, as a press writes it. */
		const sentBack = async (n: number, on: string, asks: string[]) => {
			const clientId = `tri.${itemId(700 + n)}`;
			const items = asks.map((text, i) => ({ id: itemId(600 + i), text }));
			const post = { clientId, asks: items, next: "author" };
			await append("triage-path", { head: on, path: "send-back", post });
			await append("triage-posted", { clientId, review: `R_${n}` });
			return items.map((k) => k.id);
		};
		const told = (ask = "") => ({
			ask,
			status: "answered" as const,
			why: "Done",
			sources: [FILE],
		});
		const refusals = async (extra: Partial<SetTriageInput> = {}) =>
			(await triage.set(input({ head, ...extra }), AGENT)).refused;

		it("every ask posted needs its report: one refusal names all it leaves out, shortened; dry too", async () => {
			await stored();
			const [a, b, c] = await sentBack(1, HEAD, [
				LONG,
				"Test a 503",
				"Say why",
			]);
			head = OTHER;
			const missing = [
				{
					item: "previous asks",
					why: `each ask last sent back needs its report, and these have none: "${a}" ("Attach the failure-rate dashboard and mo"), "${c}" ("Say why")`,
				},
			];
			const previousAsks = [told(b)];
			expect(await refusals({ previousAsks })).toEqual(missing);
			expect(await refusals({ previousAsks, dryRun: true })).toEqual(missing);
			expect(await refusals()).toMatchObject([
				{ item: "previous asks", why: expect.stringContaining(`"${b}"`) },
			]);
			// Beside one that is none of them.
			const wrong = await refusals({
				previousAsks: [...previousAsks, told(itemId(8))],
			});
			expect(wrong.map((r) => r.item)).toEqual([
				"previous ask 2",
				"previous asks",
			]);
			await stored({ head, previousAsks: [a, b, c].map(told) });
			expect((await triage.read()).sentBack?.asks).toMatchObject([
				{ text: LONG, status: "answered", why: "Done", sources: [FILE] },
				{ status: "answered" },
				{ status: "answered" },
			]);
		});

		it("two reports on one ask are refused by its name, never the first taken", async () => {
			const [a] = await sentBack(1, HEAD, ["Test a 503"]);
			head = OTHER;
			const previousAsks = [told(a), { ...told(a), status: "open" as const }];
			expect(await refusals({ previousAsks })).toEqual([
				{
					item: "previous ask 2",
					why: `the ask "${a}" ("Test a 503") has a report already: one each`,
				},
			]);
		});

		it("the same analysis is an answer again after a newer Send Back on another head", async () => {
			const [a] = await sentBack(1, HEAD, ["A"]);
			head = OTHER;
			const same = { head, previousAsks: [told(a)] };
			await stored(same);
			const nothing = [{ item: "analysis", why: "Nothing to change" }];
			// Kept ids: what is sent is what is stored.
			expect(await refusals(same)).toEqual(nothing);
			// Forced back, sent back anew, and forced to this push again.
			await sentBack(2, HEAD, ["A"]);
			expect((await triage.read()).sentBack?.asks[0]).not.toHaveProperty(
				"status",
			);
			await stored(same);
			expect((await triage.read()).sentBack?.asks).toMatchObject([
				{ status: "answered" },
			]);
			expect(await refusals(same)).toEqual(nothing);
			// Sent back on this very head: it says nothing of that one's asks.
			await sentBack(3, OTHER, ["A"]);
			expect(await refusals(same)).toEqual(nothing);
		});

		it("on the head it was sent back at, nothing is asked for", async () => {
			await sentBack(1, HEAD, ["A"]);
			await stored();
		});

		it("the newest Send Back's, not those of the one before it", async () => {
			await sentBack(1, HEAD, ["A", "B"]);
			const [a] = await sentBack(2, HEAD, ["A"]);
			head = OTHER;
			await stored({ head, previousAsks: [told(a)] });
		});

		it("one with no post counts too, its asks as the page showed them, though removed since", async () => {
			await add("Name the owner");
			const own = (await triage.read()).asks[0]?.id ?? "";
			await append("triage-path", { head, path: "send-back" });
			await edit(null, { kind: "ask", id: own }, { removed: true });
			head = OTHER;
			expect(await refusals()).toEqual([
				{
					item: "previous asks",
					why: expect.stringContaining(`"${own}" ("Name the owner")`),
				},
			]);
			await stored({ head, previousAsks: [told(own)] });
		});

		it("what crb read of the reports' sources goes to the page, as of the evidence's", async () => {
			const [a] = await sentBack(1, HEAD, ["A"]);
			head = OTHER;
			const check: Source = { check: "build" };
			const asked: Source[][] = [];
			links = async (sources) => {
				asked.push([...sources]);
				return { [sourceKey(check)]: { state: "pending" } };
			};
			await stored({
				head,
				value: [],
				safety: [],
				previousAsks: [{ ...told(a), sources: [FILE, check] }],
			});
			expect(await triage.read()).toMatchObject({
				sourceFiles: ["a.ts"],
				sourceLinks: { [sourceKey(check)]: { state: "pending" } },
			});
			expect(asked.at(-1)).toEqual([check]);
		});
	});

	it("more asks than the page takes, the reviewer's own counted, are refused", async () => {
		for (let i = 0; i < 11; i++) await add(`Mine ${i}`);
		const asks = Array.from({ length: 10 }, (_, i) => ({ text: `Ask ${i}` }));
		const check = await triage.set(input({ asks }), AGENT);
		expect(check.refused).toEqual([
			{ item: "asks", why: expect.stringMatching(/^21 .*at most 20/) },
		]);
		await stored({ asks: asks.slice(1) });
	});
});

describe("ReviewTriage.edit", () => {
	it("answers the triage as it is then; undo gives the field back to the agent", async () => {
		const id = await stored();
		const view = await edit(id, BLAST, { field: "score", value: 1 });
		expect(view.analysis?.dimensions[0]?.score).toEqual({
			value: 1,
			by: "human",
			agent: 4,
		});
		expect(view.rev).toBe(await triage.revision());
		const back = await edit(id, BLAST, { field: "score", cleared: true });
		expect(back.analysis?.dimensions[0]?.score).toEqual({ value: 4, by: "ai" });
	});

	it("stores a text cleaned", async () => {
		const id = await stored();
		await edit(id, BLAST, {
			field: "headline",
			value: " Small\u202e\nindeed ",
		});
		expect((await events()).at(-1)).toMatchObject({ value: "Small indeed" });
	});

	it("an ask added with no analysis: its id minted, edited, removed and brought back", async () => {
		const view = await add("Please split it");
		expect(view.analysis).toBeNull();
		const [own] = view.asks;
		expect(own).toMatchObject({ text: { value: "Please split it" } });
		const target: Target = { kind: "ask", id: own?.id as string };
		expect(
			(await edit(null, target, { field: "text", value: "Split it" })).asks,
		).toMatchObject([
			{ id: own?.id, text: { value: "Split it" }, added: true },
		]);
		expect((await edit(null, target, { removed: true })).asks).toEqual([]);
		expect((await edit(null, target, { restored: true })).asks).toHaveLength(1);
		// There is no agent's text to go back to.
		const error = await refusal(
			edit(null, target, { field: "text", cleared: true }),
		);
		expect(error).toBeInstanceOf(TriageRefusedError);
	});

	it("a change that changes nothing writes nothing", async () => {
		const id = await stored();
		const [ask] = (await triage.read()).asks;
		const target: Target = { kind: "ask", id: ask?.id as string };
		const same = async (change: object, of = target) => {
			const tip = await triage.revision();
			await edit(id, of, change);
			expect(await triage.revision(), JSON.stringify(change)).toBe(tip);
		};
		await same({ field: "text", cleared: true });
		await same({ restored: true });
		await edit(id, target, { field: "text", value: "Mine" });
		await same({ field: "text", value: " Mine " });
		await edit(id, target, { removed: true });
		await same({ removed: true });
	});

	it("refuses what isn't there, a passed limit and a field it hasn't", async () => {
		const id = await stored();
		const [ask] = (await triage.read()).asks;
		const askId = ask?.id as string;
		const tip = await triage.revision();
		const bad: [string | null, Target, object][] = [
			[id, { kind: "ask", id: itemId(5) }, { field: "text", value: "x" }],
			[id, { kind: "value", id: askId }, { field: "title", value: "x" }],
			[id, { kind: "dimension", id: "cost" }, { field: "score", value: 1 }],
			[itemId(9), BLAST, { field: "score", value: 1 }],
			[id, BLAST, { field: "score", value: 6 }],
			[id, BLAST, { field: "text", value: "x" }],
			[id, BLAST, { removed: true }],
			[
				id,
				{ kind: "ask", id: askId },
				{ field: "text", value: "x".repeat(501) },
			],
			[id, { kind: "ask", id: askId }, { field: "text", value: " \n" }],
		];
		for (const [on, target, change] of bad) {
			const error = await refusal(edit(on, target, change));
			expect(error, JSON.stringify([target, change])).toBeInstanceOf(
				TriageRefusedError,
			);
		}
		expect(await triage.revision()).toBe(tip);
	});

	it("nothing to edit in a review never triaged", async () => {
		const error = await refusal(
			edit(null, { kind: "summary" }, { field: "text", value: "Mine" }),
		);
		expect(error).toBeInstanceOf(TriageRefusedError);
	});

	it("a 21st ask on the page is refused, added or brought back", async () => {
		const asks = Array.from({ length: 10 }, (_, i) => ({ text: `Ask ${i}` }));
		const id = await stored({ asks });
		const [first] = (await triage.read()).asks;
		const target: Target = { kind: "ask", id: first?.id as string };
		await edit(id, target, { removed: true });
		for (let i = 0; i < 11; i++) await add(`Mine ${i}`);
		expect((await triage.read()).asks).toHaveLength(20);
		const tip = await triage.revision();
		for (const change of [
			() => add("One more"),
			() => edit(id, target, { restored: true }),
		]) {
			const error = await refusal(change());
			expect(error).toBeInstanceOf(TriageRefusedError);
			expect(error.message).toMatch(/21 asks.*at most 20/);
		}
		expect(await triage.revision()).toBe(tip);
	});

	it("on another head is refused, and writes nothing", async () => {
		const id = await stored();
		const tip = await triage.revision();
		head = OTHER;
		const error = await refusal(
			triage.edit({
				head: HEAD,
				analysis: id,
				target: BLAST,
				field: "score",
				value: 1,
			}),
		);
		expect((error as TriageHeadError).head).toBe(OTHER);
		expect(await triage.revision()).toBe(tip);
	});
});

describe("ReviewTriage.decide", () => {
	const why = "It touches billing";
	/** The reviewer said 2, the agent says 4 still: suggested. */
	const suggested = async () => {
		const first = await stored();
		await edit(first, BLAST, { field: "score", value: 2 });
		return stored({
			summary: "Again.",
			suggestions: [{ target: BLAST, field: "score", why }],
		});
	};
	const decide = (
		analysis: string,
		decision: "accepted" | "dismissed",
		value: number = 4,
	) =>
		triage.decide({
			head,
			analysis,
			target: BLAST,
			field: "score",
			decision,
			value: value as 4,
		});

	it("accepted: the agent's value, the agent's again", async () => {
		const id = await suggested();
		const view = await decide(id, "accepted");
		expect(view.analysis?.dimensions[0]?.score).toEqual({ value: 4, by: "ai" });
		const tip = await triage.revision();
		// Pressed twice (two tabs): nothing more to decide.
		await decide(id, "accepted");
		expect(await triage.revision()).toBe(tip);
	});

	it("dismissed: the reviewer's stays, with no suggestion", async () => {
		const id = await suggested();
		const view = await decide(id, "dismissed");
		expect(view.analysis?.dimensions[0]?.score).toEqual({
			value: 2,
			by: "human",
			agent: 4,
		});
		const tip = await triage.revision();
		await decide(id, "dismissed");
		expect(await triage.revision()).toBe(tip);
	});

	it("an add-back accepted: the item is back", async () => {
		const first = await stored();
		const [ask] = (await triage.read()).asks;
		const target: Target = { kind: "ask", id: ask?.id as string };
		await edit(first, target, { removed: true });
		const id = await stored({
			asks: [{ id: target.id, text: "Please add a test" }],
			suggestions: [{ target, field: "presence", why }],
		});
		const view = await triage.decide({
			head,
			analysis: id,
			target,
			field: "presence",
			decision: "accepted",
			value: true,
		});
		expect(view.asks).toEqual([
			{ id: target.id, text: { value: "Please add a test", by: "ai" } },
		]);
	});

	it("refuses a value the agent didn't give, and an analysis there isn't", async () => {
		const id = await suggested();
		const tip = await triage.revision();
		for (const bad of [
			decide(id, "accepted", 5),
			decide(itemId(9), "accepted"),
		]) {
			expect(await refusal(bad)).toBeInstanceOf(TriageRefusedError);
		}
		expect(await triage.revision()).toBe(tip);
	});

	it("accepting what a newer analysis no longer says is refused: it would take the newer value", async () => {
		const old = await suggested();
		await stored({
			dimensions: [dimension("blast-radius", 5)],
			suggestions: [{ target: BLAST, field: "score", why }],
		});
		expect(await refusal(decide(old, "accepted"))).toBeInstanceOf(
			TriageRefusedError,
		);
		// A dismissal is of the value: it holds.
		await decide(old, "dismissed");
		expect((await shown()).dimensions[0]?.score).toMatchObject({
			value: 2,
			suggestion: { value: 5 },
		});
	});
});

describe("ReviewTriage.request and the run", () => {
	const request = (by: "human" | "auto" = "human") =>
		triage.request({ head, thread: THREAD, message: ASKED, by });
	it("stores who asked, once for a question", async () => {
		await request("auto");
		expect(await events()).toMatchObject([
			{ type: "triage-requested", by: "auto", thread: THREAD, message: ASKED },
		]);
		const tip = await triage.revision();
		await request("auto");
		expect(await triage.revision()).toBe(tip);
	});

	it("the run is of the request's question, and only read when one is out", async () => {
		const facts = vi.fn(async () => ({
			thread: conversation(),
			connected: true,
		}));
		run = facts;
		expect((await triage.read()).run).toBeNull();
		expect(facts).not.toHaveBeenCalled();
		await request();
		expect((await triage.read()).run).toEqual({
			state: "running",
			message: ASKED,
		});
		expect(facts).toHaveBeenLastCalledWith(ASKED);
		await stored();
		expect((await triage.read()).run).toBeNull();
	});

	it("on another head, a question that waits is still the run, and one that is over is no more", async () => {
		await request();
		head = OTHER;
		expect((await triage.read()).run).toEqual({
			state: "waiting",
			message: ASKED,
		});
		run = async () => ({ thread: conversation({}), connected: true });
		expect((await triage.read()).run).toBeNull();
		head = HEAD;
		expect((await triage.read()).run).toEqual({ state: "unfinished" });
	});

	it("the analysis of a push answers the request made before it, and says so", async () => {
		await request();
		head = OTHER;
		await triage.set(input({ head: OTHER }), AGENT);
		const [asked, set] = await events();
		expect(set).toMatchObject({ type: "triage-set", request: asked?.id });
		expect((await triage.read()).run).toBeNull();
	});

	it("a question asked for again on another head is a request of that head", async () => {
		await request();
		head = OTHER;
		await request();
		await request();
		expect(await events()).toMatchObject([
			{ head: HEAD, message: ASKED },
			{ head: OTHER, message: ASKED },
		]);
		run = async () => ({ thread: conversation({}), connected: true });
		expect((await triage.read()).run).toEqual({ state: "unfinished" });
	});

	it("an analysis stored while the turn is read is never 'finished without one'", async () => {
		await request();
		run = async () => {
			// Between the triage's read and the conversation's.
			await stored();
			return { thread: conversation({}), connected: true };
		};
		const view = await triage.read();
		expect(view.run).toBeNull();
		expect(view.analysis).not.toBeNull();
		run = async () => ({ thread: conversation({}), connected: true });
		await request();
		expect((await triage.read()).run).toBeNull();
	});

	it("a request is recorded only once its question is stored: none ever reads as gone before it is there", async () => {
		run = async () => ({ thread: null, connected: true });
		expect((await refusal(request())).message).toMatch(/isn't stored/);
		expect(await triage.revision()).toBe("");
	});

	it("a conversation that is gone since is unfinished; one git can't read fails the read, never taken for gone", async () => {
		await request();
		run = async () => ({ thread: null, connected: true });
		expect((await triage.read()).run).toEqual({ state: "unfinished" });
		run = async () => {
			throw new Error("git failed");
		};
		await expect(triage.read()).rejects.toThrow("git failed");
	});

	it("a turn over with nothing stored is unfinished", async () => {
		await request();
		run = async () => ({ thread: conversation({}), connected: true });
		expect((await triage.read()).run).toEqual({ state: "unfinished" });
	});
});

describe("ReviewTriage and the queue", () => {
	const request = () =>
		triage.request({ head, thread: THREAD, message: ASKED, by: "human" });

	it("queued, then running from the open on; the revision moves with it, so an open page reads it", async () => {
		const plain = await triage.read();
		expect(plain.run).toBeNull();
		queue = { state: "queued" };
		const queued = await triage.read();
		expect(queued.run).toEqual({ state: "queued" });
		expect(await triage.revision()).toBe(queued.rev);
		expect(queued.rev).not.toBe(plain.rev);
		queue = { state: "running" };
		expect((await triage.read()).run).toEqual({ state: "running" });
		await request();
		run = async () => ({ thread: conversation(), connected: false });
		expect((await triage.read()).run).toEqual({
			state: "running",
			message: ASKED,
		});
		expect(await triage.revision()).not.toBe(queued.rev);
		queue = null;
		expect((await triage.read()).run?.state).toBe("waiting");
	});

	it("a run that couldn't start says why, until the reviewer asks here", async () => {
		queue = { state: "failed", error: "No such PR", at: Date.now() };
		expect((await triage.read()).run).toEqual({
			state: "failed",
			error: "No such PR",
		});
		queue = { ...queue, at: 1 };
		await request();
		expect((await triage.read()).run?.state).toBe("waiting");
	});

	it("a review pinned on a head has no part in it", async () => {
		queue = { state: "queued" };
		const pinned = make(HEAD);
		expect((await pinned.read()).run).toBeNull();
		expect(await pinned.revision()).toBe("");
	});

	it("standing: whether the head is analyzed, and the question that waits", async () => {
		expect(await triage.standing()).toMatchObject({
			head,
			analyzed: false,
			waits: null,
		});
		await request();
		const waits = { message: ASKED, thread: THREAD, head: HEAD };
		expect(await triage.standing()).toMatchObject({
			head,
			analyzed: false,
			waits,
		});
		// Pushed: the same question, still to be answered.
		head = OTHER;
		expect(await triage.standing()).toMatchObject({
			head,
			analyzed: false,
			waits,
		});
		head = HEAD;
		// Its agent crashed: it waits all the same.
		run = async () => ({
			thread: conversation(),
			connected: false,
			failed: { error: "crashed", at: "2999-01-01T00:00:00.000Z" },
		});
		expect(await triage.standing()).toMatchObject({
			head,
			analyzed: false,
			waits,
		});
		run = async () => ({ thread: conversation({}), connected: false });
		expect(await triage.standing()).toMatchObject({
			head,
			analyzed: false,
			waits: null,
		});
		await stored();
		expect(await triage.standing()).toMatchObject({
			head,
			analyzed: true,
			waits: null,
		});
		head = OTHER;
		expect(await triage.standing()).toMatchObject({
			head,
			analyzed: false,
			waits: null,
		});
	});

	it("became: what came of a question asked, whatever head the review is on since", async () => {
		await request();
		const since = Date.now();
		const now = () => triage.became(ASKED, since);
		expect(await now()).toEqual({
			stored: false,
			wrote: false,
			run: { state: "waiting" },
		});
		// A failure from before this run says nothing of it.
		run = async () => ({
			thread: conversation(),
			connected: false,
			failed: { error: "crashed", at: new Date(since - 1).toISOString() },
		});
		expect((await now()).run).toEqual({ state: "waiting" });
		run = async () => ({
			thread: conversation(),
			connected: false,
			failed: { error: "crashed", at: new Date(since).toISOString() },
		});
		expect((await now()).run).toEqual({ state: "failed", error: "crashed" });
		// Pushed meanwhile: the agent stored for the new head.
		head = OTHER;
		run = async () => ({ thread: conversation({}), connected: true });
		await triage.set(input({ head: OTHER }), AGENT);
		expect(await now()).toMatchObject({ stored: true, wrote: false });
		await add("My ask");
		expect((await now()).wrote).toBe(true);
	});
});

describe("ReviewTriage.forAgent", () => {
	it("the head to analyze, what is stored for it, and what the reviewer changed and turned down", async () => {
		const id = await stored();
		await edit(id, BLAST, { field: "score", value: 2 });
		await add("My ask");
		const got = await triage.forAgent();
		const view = await triage.read();
		expect(got).toMatchObject({ head: HEAD, size: SIZE, sentBack: null });
		expect(got.analysis).toEqual(view.analysis);
		expect(got.analysis?.patchset).toBe(1);
		expect(got.asks).toEqual(view.asks);
		expect(got.edits).toEqual([
			{ target: BLAST, field: "score", value: 2 },
			{
				target: { kind: "ask", id: view.asks.at(-1)?.id },
				field: "text",
				value: "My ask",
				added: true,
			},
		]);
	});

	it("the head's checks, by name and state; ones that couldn't be read are never none", async () => {
		const got = await triage.forAgent();
		expect(got.checks).toEqual([{ name: "build", status: "passing" }]);
		expect(got).not.toHaveProperty("checksError");
		context = {
			checks: async () => {
				throw new Error("gh: rate limited");
			},
		};
		const failed = await triage.forAgent();
		expect(failed).not.toHaveProperty("checks");
		expect(failed.checksError).toMatch(/rate limited/);
		context = { checks: async () => [] };
		expect((await triage.forAgent()).checks).toEqual([]);
	});

	it("on another head, the head now and the older push's analysis", async () => {
		await stored();
		head = OTHER;
		expect(await triage.forAgent()).toMatchObject({
			head: OTHER,
			analysis: { head: HEAD, older: true },
		});
	});
});

describe("ReviewTriage.read on another head", () => {
	it("an older push's analysis says it is", async () => {
		await stored();
		head = OTHER;
		expect(await shown()).toMatchObject({
			head: HEAD,
			older: true,
			patchset: 1,
		});
	});
});

describe("ReviewTriage.read: sourceLinks", () => {
	const set = (sources: Source[]) =>
		triage.set(
			input({ value: [item("It is fast", { sources })], safety: [] }),
			AGENT,
		);

	it("holds what the session says of the shown evidence's check, comment and link sources, and asks for no other", async () => {
		const asked: Source[][] = [];
		links = async (sources) => {
			asked.push([...sources]);
			return { [sourceKey({ check: "build" })]: { state: "pending" } };
		};
		await set([FILE, { check: "build" }, { description: "Adds" }]);
		const view = await triage.read();
		expect(view.sourceLinks).toEqual({
			[sourceKey({ check: "build" })]: { state: "pending" },
		});
		expect(asked.at(-1)).toEqual([{ check: "build" }]);
	});

	it("is empty with no analysis", async () => {
		const view = await triage.read();
		expect(view.sourceLinks).toEqual({});
	});
});
