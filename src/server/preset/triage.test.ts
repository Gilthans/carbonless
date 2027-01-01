import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	createBareRepo,
	createGitFixture,
	GIT_TEST_TIMEOUTS,
	type GitFixture,
} from "../../../test/git-fixture.js";
import { dimension } from "../../../test/triage.js";
import type { PresetFile } from "../../shared/preset/file.js";
import type { PresetTriage } from "../../shared/preset/triage.js";
import { closeCatFiles } from "../catFile.js";
import { runGit } from "../git.js";
import { newEvent, type TriageEvent } from "../review/events.js";
import { RefStore } from "../review/refStore.js";
import { ReviewService } from "../review/reviews.js";
import { foldTriage } from "../triage/fold.js";
import type { SourceContext } from "../triage/sources.js";
import { TriageStore } from "../triage/store.js";
import { type ApplyContext, applyPreset, applyTestHooks } from "./apply.js";
import type { LoadedPreset } from "./fetch.js";

/** A preset's triage written into a review (CAR-604, spec "A preset's triage"). */

vi.setConfig(GIT_TEST_TIMEOUTS);

let fx: GitFixture;
let base: string;
let heads: [string, string];
let repo: string;
let cleanup: () => void;
let svc: ReviewService;
let number = 0;
/** What the review holds for the sources; tests change it. */
let facts: Partial<SourceContext>;
let opened: number;
let closed: number;

beforeAll(() => {
	fx = createGitFixture([
		{ message: "base", files: { "a.txt": "x\n" } },
		{ message: "PS1", files: { "a.txt": "x\nalpha\n" } },
		{ message: "PS2", files: { "a.txt": "x\nalpha\nbeta\n" } },
	]);
	base = fx.shas[0] as string;
	heads = fx.shas.slice(1) as [string, string];
});
afterAll(() => fx.cleanup());
beforeEach(async () => {
	({ path: repo, cleanup } = createBareRepo());
	await runGit(repo, ["fetch", "--quiet", fx.path, "main:refs/heads/main"]);
	svc = new ReviewService(new RefStore(repo));
	facts = {};
	opened = 0;
	closed = 0;
});
afterEach(async () => {
	applyTestHooks.failMarksAt = null;
	vi.restoreAllMocks();
	await closeCatFiles();
	cleanup();
});

const ctx = async (): Promise<ApplyContext> => ({
	repo,
	reviews: svc,
	reviewId: await svc.findOrCreateReview(
		{
			owner: "gilthans",
			repo: "carbonless-gallery",
			number: ++number,
			url: `https://github.com/gilthans/carbonless-gallery/pull/${number}`,
			baseBranch: "main",
			headBranch: "case/x",
			headRepo: "gilthans/carbonless-gallery",
		},
		"dan",
	),
	viewer: "dan",
	baseBranch: "main",
	sources: () => {
		opened++;
		return {
			at: (on) => ({
				...on,
				artifacts: async () => [],
				fileSize: async () => 10,
				lineCount: async () => 3,
				checks: async () => [{ name: "build", status: "passing" as const }],
				description: async () => "Adds a thing.",
				comments: async () => [],
				...facts,
			}),
			close: async () => {
				closed++;
			},
		};
	},
});

const item = (
	id: string | undefined,
	title: string,
	sources: object[] = [],
) => ({
	...(id ? { id } : {}),
	title,
	details: "",
	sources,
});
const one = (extra: object = {}): PresetTriage =>
	({
		agent: "claude",
		analysis: {
			summary: "Adds a thing.",
			dimensions: [dimension("blast-radius", 4)],
			value: [item("fast", "It is fast", [{ check: "build" }])],
			safety: [
				item(undefined, "It is tested", [{ file: "a.txt", range: [1, 2] }]),
			],
			asks: [{ id: "tests", text: "Please add a test" }],
			recommendation: { path: "prepare", reason: "It is large" },
			...extra,
		},
		edits: [
			{
				target: { kind: "dimension", id: "blast-radius" },
				field: "score",
				value: 2,
			},
			{
				target: { kind: "value", id: "fast" },
				field: "title",
				value: "It is very fast",
			},
			{ target: { kind: "ask", id: "mine" }, added: true, value: "Say why" },
		],
		path: "quick",
	}) as PresetTriage;
const two = (extra: object = {}): PresetTriage =>
	({
		agent: "claude",
		analysis: {
			summary: "Adds two things.",
			dimensions: [dimension("blast-radius", 5)],
			value: [item("fast", "It is fast")],
			safety: [],
			asks: [],
			recommendation: { path: "quick", reason: "It is small" },
			suggestions: [
				{
					target: { kind: "dimension", id: "blast-radius" },
					field: "score",
					why: "It grew",
				},
				{
					target: { kind: "value", id: "fast" },
					field: "title",
					why: "Not that fast",
				},
			],
			previousAsks: [
				{ ask: "tests", status: "answered", why: "Added", sources: [] },
				{ ask: "mine", status: "open", why: "", sources: [] },
			],
			...extra,
		},
	}) as PresetTriage;

const loaded = (
	...triages: (PresetTriage | undefined)[]
): Extract<LoadedPreset, { ok: true }> => ({
	ok: true,
	name: "crb-preset/probe",
	commit: "c0ffee0".padEnd(40, "0"),
	preset: {
		v: 1,
		patchsets: heads.map((head, i) => ({
			head,
			base,
			marks: i === 0 ? [{ do: "tick", file: "a.txt", lines: ["alpha"] }] : [],
			...(triages[i] ? { triage: triages[i] } : {}),
		})),
	} satisfies PresetFile,
});

const storeOf = (c: ApplyContext) =>
	new TriageStore(new RefStore(repo), c.reviewId, "dan");
const eventsOf = async (c: ApplyContext) =>
	(await storeOf(c).events()) as TriageEvent[];
const shown = async (c: ApplyContext, head: string) =>
	foldTriage(await eventsOf(c)).shown(head, base);

describe("a preset's triage", () => {
	it("is written as its patch set's: the analysis, then the edits and the path", async () => {
		const c = await ctx();
		const r = await applyPreset(c, loaded(one()));
		expect(r).toMatchObject({ applied: 2, stopped: null, dropped: [] });
		const events = await eventsOf(c);
		expect(events.map((e) => [e.type, e.by])).toEqual([
			["triage-set", "ai"],
			["triage-edit", "human"],
			["triage-edit", "human"],
			["triage-edit", "human"],
			["triage-path", "human"],
		]);
		expect(events[0]).toMatchObject({
			head: heads[0],
			base,
			agent: { name: "claude", version: "preset" },
		});
		expect(events[4]).toEqual(
			expect.not.objectContaining({ post: expect.anything() }),
		);
		for (const e of events) {
			expect(e.actor).toBe("dan");
			expect(e.details).toEqual({ preset: "probe@c0ffee0" });
		}
		const { analysis, asks } = await shown(c, heads[0]);
		expect(analysis).toMatchObject({
			older: false,
			dimensions: [{ score: { value: 2, by: "human", agent: 4 } }],
			value: [{ title: { value: "It is very fast", by: "human" } }],
			safety: [{ title: { value: "It is tested", by: "ai" } }],
		});
		expect(asks).toMatchObject([
			{ text: { value: "Please add a test", by: "ai" } },
			{ text: { value: "Say why", by: "human" }, added: true },
		]);
		const ids = [...(analysis?.value ?? []), ...asks].map((x) => x.id);
		for (const id of ids) expect(id).toMatch(/^[0-9a-hjkmnp-tv-z]{26}$/);
		expect(foldTriage(events).landing).toBe("files");
	});

	it("takes one commit a patch set (GitDB: few commits)", async () => {
		const c = await ctx();
		await applyPreset(c, loaded(one(), two()));
		const log = await runGit(repo, ["rev-list", "--count", storeOf(c).ref]);
		expect(log.trim()).toBe("2");
	});

	it("a second analysis on patch set 2 carries the first's edits, by the names both give", async () => {
		const c = await ctx();
		expect(await applyPreset(c, loaded(one(), two()))).toMatchObject({
			stopped: null,
			dropped: [],
		});
		const { analysis, asks } = await shown(c, heads[1]);
		expect(analysis).toMatchObject({
			older: false,
			dimensions: [
				{
					score: {
						value: 2,
						by: "human",
						suggestion: { value: 5, why: "It grew" },
					},
				},
			],
			value: [
				{
					title: {
						value: "It is very fast",
						suggestion: { value: "It is fast", why: "Not that fast" },
					},
				},
			],
		});
		expect(asks).toMatchObject([{ text: { value: "Say why" }, added: true }]);
		// The previous asks are the first patch set's, by their minted ids.
		const [first] = await eventsOf(c);
		const second = (await eventsOf(c)).findLast((e) => e.type === "triage-set");
		if (first?.type !== "triage-set" || second?.type !== "triage-set") {
			throw new Error("no analyses");
		}
		expect(second.value[0]?.id).toBe(first.value[0]?.id);
		expect(second.previousAsks?.map((p) => p.ask)).toEqual([
			first.asks[0]?.id,
			asks[0]?.id,
		]);
	});

	it("a Send Back on patch set 1 counts as sent: patch set 2's analysis says what became of its asks; the same applied again, as Reset does", async () => {
		const back = { ...one(), path: "send-back" as const };
		const ids: string[][] = [];
		for (const c of [await ctx(), await ctx()]) {
			expect(await applyPreset(c, loaded(back, two()))).toMatchObject({
				stopped: null,
				dropped: [],
			});
			expect(foldTriage(await eventsOf(c)).landing).toBe("overview");
			expect((await shown(c, heads[0])).sentBack).toBeNull();
			const { sentBack } = await shown(c, heads[1]);
			expect(sentBack).toEqual({
				at: expect.any(String),
				head: heads[0],
				asks: [
					{
						id: expect.any(String),
						text: "Please add a test",
						status: "answered",
						why: "Added",
						sources: [],
					},
					{
						id: expect.any(String),
						text: "Say why",
						status: "open",
						why: "",
						sources: [],
					},
				],
			});
			ids.push(sentBack?.asks.map((k) => k.id) ?? []);
		}
		expect(new Set(ids.flat()).size).toBe(4);
	});

	it("an analysis that leaves out an ask sent back before it is dropped, by the preset's name for it", async () => {
		const back = { ...one(), path: "send-back" as const };
		const previousAsks = [
			{ ask: "tests", status: "answered", why: "Added", sources: [] },
		];
		const c = await ctx();
		const r = await applyPreset(c, loaded(back, two({ previousAsks })));
		expect(r.dropped).toMatchObject([
			{
				patchset: 2,
				why: 'previous asks: each ask last sent back needs its report, and these have none: "mine" ("Say why")',
			},
		]);
	});

	it("a source that isn't there drops that patch set's triage whole, with why; nothing else", async () => {
		const c = await ctx();
		const bad = one({
			value: [item("fast", "It is fast", [{ check: "deploy" }])],
		});
		const r = await applyPreset(
			c,
			loaded(bad, two({ previousAsks: [], suggestions: [] })),
		);
		expect(r).toMatchObject({ applied: 2, stopped: null });
		expect(r.dropped).toEqual([
			{
				triage: true,
				patchset: 1,
				file: null,
				line: null,
				why: 'value 1: source 1: no check "deploy" on the head: it has "build"',
			},
		]);
		const events = await eventsOf(c);
		expect(events.map((e) => e.type)).toEqual(["triage-set"]);
		expect(events[0]).toMatchObject({ head: heads[1] });
		// The marks are all there.
		const progress = await svc.progressEvents(c.reviewId, "dan");
		expect(progress.some((e) => e.type === "line-marks")).toBe(true);
	});

	it("a source that can't be read drops it too, saying so", async () => {
		facts = {
			checks: async () => {
				throw new Error("GitHub is unreachable");
			},
		};
		const r = await applyPreset(await ctx(), loaded(one()));
		expect(r.stopped).toBeNull();
		expect(r.dropped).toMatchObject([
			{
				triage: true,
				why: "value 1: source 1: couldn't be checked, try again: GitHub is unreachable",
			},
		]);
	});

	it("whatever breaks as it is looked up drops the triage, never the open", async () => {
		const c = await ctx();
		const r = await applyPreset(
			{
				...c,
				sources: () => ({
					at: () => {
						throw new Error("no such tree");
					},
					close: () => Promise.reject(new Error("not closed")),
				}),
			},
			loaded(one()),
		);
		expect(r).toMatchObject({
			applied: 2,
			stopped: null,
			dropped: [
				{ triage: true, why: "sources: couldn't be checked: no such tree" },
			],
		});
	});

	it("a later one that speaks of a dropped one's items is dropped too, by the preset's names", async () => {
		const c = await ctx();
		const bad = one({
			value: [item("fast", "It is fast", [{ check: "deploy" }])],
		});
		const r = await applyPreset(c, loaded(bad, two()));
		expect(r.dropped.map((d) => [d.patchset, d.why])).toEqual([
			[1, expect.stringContaining("deploy")],
			[2, 'it names "tests", of an earlier triage that didn\'t apply'],
		]);
		expect(await eventsOf(c)).toEqual([]);
		// Nothing written, no ref either.
		expect(await storeOf(c).revision()).toBe("");
	});

	it("a value that differs from an edit with no suggestion is dropped, by the preset's names", async () => {
		const c = await ctx();
		const r = await applyPreset(
			c,
			loaded(
				one(),
				two({
					suggestions: [
						{
							target: { kind: "dimension", id: "blast-radius" },
							field: "score",
							why: "It grew",
						},
					],
				}),
			),
		);
		expect(r.dropped).toMatchObject([
			{
				patchset: 2,
				why: 'the title of value "fast" differs from the reviewer\'s edit, with no suggestion saying why',
			},
		]);
		expect(await shown(c, heads[1])).toMatchObject({
			analysis: { older: true },
		});
	});

	it("an edit that can't be made drops it, naming the edit", async () => {
		const triage = one();
		triage.edits = Array.from({ length: 20 }, (_, i) => ({
			target: { kind: "ask" as const },
			added: true as const,
			value: `Ask ${i}`,
		}));
		const r = await applyPreset(await ctx(), loaded(triage));
		expect(r.dropped).toMatchObject([
			{
				patchset: 1,
				why: "edit 20: 21 asks on the page, the reviewer's own counted: at most 20",
			},
		]);
	});

	it("a write that fails drops the triage, never the rest of the preset", async () => {
		const c = await ctx();
		vi.spyOn(TriageStore.prototype, "append").mockRejectedValueOnce(
			new Error("disk full"),
		);
		const r = await applyPreset(c, loaded(one()));
		expect(r).toMatchObject({ applied: 2, stopped: null });
		expect(r.dropped).toMatchObject([
			{ triage: true, patchset: 1, why: "couldn't be saved: disk full" },
		]);
	});

	it("a reviewer's own triage is never written over", async () => {
		const c = await ctx();
		await storeOf(c).append(() => ({
			summary: "crb: triage path",
			events: [
				newEvent("triage-path", "dan", { head: heads[0], path: "prepare" }),
			],
		}));
		const r = await applyPreset(c, loaded(one(), two()));
		expect(r.dropped.map((d) => [d.patchset, d.why])).toEqual([
			[1, "this review has a triage of its own"],
			[2, expect.any(String)],
		]);
		expect((await eventsOf(c)).map((e) => e.type)).toEqual(["triage-path"]);
	});

	it("without one: no ref, and nothing looked up", async () => {
		const c = await ctx();
		await applyPreset(c, loaded());
		expect(await storeOf(c).revision()).toBe("");
		expect(opened).toBe(0);
	});

	it("with one: its reads are stopped once looked up", async () => {
		await applyPreset(await ctx(), loaded(one(), two()));
		expect([opened, closed]).toEqual([1, 1]);
	});

	it("changes no mark and no patch set (principle 2)", async () => {
		const states = async (...triages: PresetTriage[]) => {
			const c = await ctx();
			await applyPreset(c, loaded(...triages));
			return (await svc.progressEvents(c.reviewId, "dan")).map(
				({ id: _, ts: __, ...e }) => e,
			);
		};
		expect(await states(one(), two())).toEqual(await states());
	});

	it("a failure in a patch set's marks leaves its triage out", async () => {
		const c = await ctx();
		applyTestHooks.failMarksAt = 2;
		const r = await applyPreset(c, loaded(one(), two()));
		expect(r).toMatchObject({ applied: 2, stopped: "failed" });
		const sets = (await eventsOf(c)).filter((e) => e.type === "triage-set");
		expect(sets).toMatchObject([{ head: heads[0] }]);
	});
});
