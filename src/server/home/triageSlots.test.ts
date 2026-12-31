import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../../test/git-fixture.js";
import { countSpawns } from "../../../test/spawn-count.js";
import { analysis, dimension, itemId } from "../../../test/triage.js";
import type { TriageSlot } from "../../shared/home.js";
import type { Analysis, Path } from "../../shared/triage.js";
import { AgentThreadStore } from "../agent/store.js";
import { clonePath } from "../clone.js";
import { newEvent, type TriageEvent } from "../review/events.js";
import { RefStore } from "../review/refStore.js";
import { ReviewService } from "../review/reviews.js";
import { ReviewTriage, type TriageSource } from "../triage/review.js";
import type { QueueState } from "../triage/runState.js";
import { TriageStore } from "../triage/store.js";
import { StartedReviews } from "./started.js";
import {
	type LiveReview,
	type SlotPr,
	TriageSlotReader,
} from "./triageSlots.js";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const HEAD = "1".repeat(40);
const PUSHED = "2".repeat(40);
const AGENT = { name: "claude", version: "1.0.0" };
const SLUG = "dan";

let dir: string;
let savedCache: string | undefined;
let refs: RefStore;
let reviews: ReviewService;
let started: StartedReviews;
/** The PRs Home knows. */
let prs: SlotPr[];
let queued: Map<string, QueueState>;
let live: Map<string, LiveReview>;
let slots: TriageSlotReader;

const pr = (number: number, extra: Partial<SlotPr> = {}): SlotPr => ({
	owner: "Acme",
	repo: "Api",
	number,
	head: HEAD,
	open: true,
	...extra,
});
const reader = () =>
	new TriageSlotReader({
		prs: () => ({ slug: SLUG, prs }),
		started,
		queue: { stateOf: (key) => queued.get(key) ?? null },
		live: (id) => live.get(id) ?? null,
	});
const slot = async (n = 1): Promise<TriageSlot | undefined> =>
	(await slots.read())[`acme/api#${n}`];

const open = (number = 1, view: { head?: string } = {}) =>
	reviews.findOrCreateReview(
		{
			owner: "Acme",
			repo: "Api",
			number,
			url: `https://github.com/Acme/Api/pull/${number}`,
			baseBranch: "main",
			headBranch: "b",
			headRepo: "Acme/Api",
		},
		SLUG,
		view,
	);
const triage = (id: string) => new TriageStore(refs, id, SLUG);
const write = (id: string, ...events: unknown[]) =>
	triage(id).append(() => ({
		summary: "crb: triage",
		events: events as TriageEvent[],
	}));
const set = (extra: Partial<Analysis> = {}, head = HEAD) =>
	newEvent(
		"triage-set",
		SLUG,
		{ ...analysis(head, extra), agent: AGENT },
		"ai",
	);
/** The question in the review conversation, and its request. */
const ask = async (id: string, head = HEAD) => {
	const threads = new AgentThreadStore(refs, id, SLUG);
	const t = await threads.open({
		anchor: { subject: "review" },
		text: "Triage this PR",
		by: "human",
		clientId: `c-${id}`,
	});
	const message = t.messages[0]?.id as string;
	await write(
		id,
		newEvent(
			"triage-requested",
			SLUG,
			{ head, thread: t.id, message },
			"human",
		),
	);
	return { thread: t.id, message, threads };
};
const answer = (
	{ thread, message, threads }: Awaited<ReturnType<typeof ask>>,
	extra: { stop: "end_turn" | "error"; error?: string },
) =>
	threads.message(thread, {
		by: "ai",
		text: "",
		agent: { ...AGENT, via: "acp" },
		activity: [],
		replyTo: message,
		...extra,
	});

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "crb-slots-"));
	savedCache = process.env.XDG_CACHE_HOME;
	process.env.XDG_CACHE_HOME = dir;
	const clone = clonePath("Acme", "Api");
	mkdirSync(clone, { recursive: true });
	execFileSync("git", ["init", "--quiet", "--bare", clone], {
		env: testGitEnv(),
	});
	refs = new RefStore(clone);
	reviews = new ReviewService(refs);
	started = new StartedReviews();
	prs = [pr(1)];
	queued = new Map();
	live = new Map();
	slots = reader();
});
afterEach(() => {
	if (savedCache === undefined) delete process.env.XDG_CACHE_HOME;
	else process.env.XDG_CACHE_HOME = savedCache;
	rmSync(dir, { recursive: true, force: true });
	vi.restoreAllMocks();
});

describe("Home's triage slots (CAR-604)", () => {
	it("none: no clone, no review, or one never triaged", async () => {
		prs = [pr(1), pr(2, { owner: "other" })];
		expect(await slots.read()).toEqual({
			"acme/api#1": { state: "none" },
			"other/api#2": { state: "none" },
		});
		const id = await open();
		await write(
			id,
			newEvent("triage-path", SLUG, { head: HEAD, path: "quick" }),
		);
		expect(await slot()).toEqual({ state: "none", review: id });
	});

	it("done: the agent's recommendation, the highest score, with the reviewer's edits", async () => {
		const id = await open();
		const dimensions = [
			dimension("blast-radius", 5),
			dimension("fixability", 2),
		];
		const first = set({ dimensions });
		await write(id, first);
		expect(await slot()).toEqual({
			state: "done",
			path: "prepare",
			reason: "It is large",
			score: 5,
			older: false,
			review: id,
		});
		await write(
			id,
			newEvent("triage-edit", SLUG, {
				head: HEAD,
				analysis: first.id,
				target: { kind: "dimension", id: "blast-radius" },
				field: "score",
				value: 3,
			}),
		);
		expect(await slot()).toMatchObject({ score: 3 });
	});

	it("older once the PR is pushed, until the push is analyzed", async () => {
		const id = await open();
		await write(id, set());
		prs = [pr(1, { head: PUSHED })];
		expect(await slot()).toMatchObject({ state: "done", older: true });
		await write(id, set({}, PUSHED));
		expect(await slot()).toMatchObject({ state: "done", older: false });
	});

	it("the path the reviewer chose on that version, beside the agent's; one whose post failed, or of another version, isn't it", async () => {
		const id = await open();
		await write(id, set());
		const choose = (path: Path, head = HEAD, post?: object) =>
			write(
				id,
				newEvent("triage-path", SLUG, {
					head,
					path,
					...(post ? { post } : {}),
				} as never),
			);
		await choose("quick");
		expect(await slot()).toMatchObject({ path: "quick", suggested: "prepare" });
		const clientId = `tri.${itemId(1)}`;
		await choose("send-back", HEAD, {
			clientId,
			asks: [{ id: itemId(2), text: "Add a test" }],
			next: "author",
		});
		await write(
			id,
			newEvent("triage-posted", SLUG, {
				clientId,
				failed: "HTTP 422",
			} as never),
		);
		expect(await slot()).toMatchObject({ path: "prepare" });
		expect(await slot()).not.toHaveProperty("suggested");
		await choose("quick", PUSHED);
		expect(await slot()).not.toHaveProperty("suggested");
	});

	it("a request out: waiting with no agent here, running with one, failed or over as its turn ended", async () => {
		const id = await open();
		await write(id, set({}, PUSHED));
		const q = await ask(id);
		// Over the older analysis.
		expect(await slot()).toEqual({ state: "waiting", review: id });
		live.set(id, { connected: true });
		expect(await slot()).toEqual({ state: "running", review: id });
		live.set(id, {
			connected: false,
			failed: { error: "exited with code 1", at: "2999-01-01T00:00:00.000Z" },
		});
		expect(await slot()).toEqual({
			state: "failed",
			error: "exited with code 1",
			review: id,
		});
		live.clear();
		await answer(q, { stop: "end_turn" });
		expect(await slot()).toEqual({
			state: "failed",
			error: "The agent finished without an analysis",
			review: id,
		});
	});

	describe("after a push, Home and the review's Overview say the same of a request of the version before", () => {
		/** The Overview's triage of review `id`, on the head Home has. */
		const overview = async (id: string) => {
			const threads = new AgentThreadStore(refs, id, SLUG);
			return new ReviewTriage({
				store: triage(id),
				slug: SLUG,
				pinned: null,
				at: () => ({
					head: prs[0]?.head ?? "",
					base: "b".repeat(40),
					files: [],
				}),
				follow: async () => {},
				ended: () => null,
				patchset: () => null,
				links: async () => ({}),
				run: async (message: string) => ({
					thread:
						(await threads.read()).find((t) =>
							t.messages.some((m) => m.id === message),
						) ?? null,
					connected: false,
					...live.get(id),
				}),
			} as unknown as TriageSource).read();
		};
		type View = Awaited<ReturnType<typeof overview>>;
		/** What the page shows, in the slot's words. */
		const said = ({ run, analysis }: View): string =>
			run
				? run.state === "unfinished"
					? "failed"
					: run.state
				: analysis
					? analysis.older
						? "older"
						: "done"
					: "none";
		const slotSays = (s: TriageSlot | undefined): string | undefined =>
			s?.state === "done" ? (s.older ? "older" : "done") : s?.state;
		const crashed = {
			connected: false,
			failed: { error: "crashed", at: "2999-01-01T00:00:00.000Z" },
		};

		it.each([
			// The question is still to be answered: for the push too.
			["waiting", "waiting", "waiting"],
			["running", "running", "running"],
			// Over: it was about the version before.
			["failed", "failed", null],
			["crashed", "failed", null],
			["unfinished", "failed", null],
		] as const)("%s", async (how, before, after) => {
			for (const analyzed of [false, true]) {
				const n = analyzed ? 2 : 1;
				prs = [pr(n)];
				const id = await open(n);
				if (analyzed) await write(id, set({}, "9".repeat(40)));
				const q = await ask(id);
				if (how === "running") live.set(id, { connected: true });
				if (how === "crashed") live.set(id, crashed);
				if (how === "failed") {
					await answer(q, { stop: "error", error: "Out of credit" });
				}
				if (how === "unfinished") await answer(q, { stop: "end_turn" });
				const both = async () => [
					slotSays(await slot(n)),
					said(await overview(id)),
				];
				expect(await both(), `analyzed: ${analyzed}`).toEqual([before, before]);
				prs = [pr(n, { head: PUSHED })];
				const then = after ?? (analyzed ? "older" : "none");
				expect(await both(), `analyzed: ${analyzed}`).toEqual([then, then]);
			}
		});
	});

	it("a request whose conversation is gone is a failed one: Analyze again", async () => {
		const id = await open();
		await write(
			id,
			newEvent(
				"triage-requested",
				SLUG,
				{ head: HEAD, thread: itemId(8), message: itemId(9) },
				"human",
			),
		);
		expect(await slot()).toMatchObject({ state: "failed" });
	});

	it("after a restart nothing reads running: what was asked waits, what was queued is forgotten", async () => {
		const id = await open();
		await ask(id);
		live.set(id, { connected: true });
		expect((await slot())?.state).toBe("running");
		live.clear();
		started = new StartedReviews();
		slots = reader();
		expect((await slot())?.state).toBe("waiting");
	});

	it("the queue's word comes first: queued, running from the open on, failed before anything was asked", async () => {
		queued.set("acme/api#1", { state: "queued" });
		expect(await slot()).toEqual({ state: "queued" });
		queued.set("acme/api#1", { state: "running" });
		expect(await slot()).toEqual({ state: "running" });
		queued.set("acme/api#1", { state: "failed", error: "No such PR", at: 5 });
		expect(await slot()).toEqual({ state: "failed", error: "No such PR" });
		await write(await open(), set());
		expect((await slot())?.state).toBe("done");
	});

	it("a merged or closed PR has its analysis, and nothing to press or wait for", async () => {
		prs = [pr(1, { open: false }), pr(2, { open: false })];
		expect(await slots.read()).toEqual({});
		await write(await open(1), set());
		await ask(await open(2));
		expect(await slots.read()).toMatchObject({
			"acme/api#1": { state: "done" },
		});
		expect(await slot(2)).toBeUndefined();
	});

	it("reads the PR's own review: never one pinned on a head, nor one a Reset replaced", async () => {
		const pinned = await open(1, { head: HEAD });
		await write(pinned, set());
		expect(await slot()).toEqual({ state: "none" });
		const old = await open();
		await write(old, set());
		expect((await slot())?.state).toBe("done");
		const meta = {
			owner: "Acme",
			repo: "Api",
			number: 1,
			url: "https://github.com/Acme/Api/pull/1",
			baseBranch: "main",
			headBranch: "b",
			headRepo: "Acme/Api",
		};
		const fresh = await reviews.startResetReview(meta, SLUG, old, {
			preset: "x@1234567",
		});
		await reviews.moveLookup(meta, old, fresh);
		expect(await slot()).toEqual({ state: "none" });
	});

	it("another reviewer's triage in the clone is not the viewer's", async () => {
		const id = await open();
		await new TriageStore(refs, id, "eve").append(() => ({
			summary: "crb: triage",
			events: [set() as TriageEvent],
		}));
		expect(await slot()).toEqual({ state: "none" });
	});

	it("starts no process while no ref moved, and one git log for what did; a triage makes no review started", async () => {
		const ids = [await open(1), await open(2)];
		prs = [pr(1), pr(2)];
		for (const id of ids) await write(id, set());
		await ask(ids[1] as string);
		await slots.read();
		const spawns = countSpawns();
		try {
			await slots.read();
			await slots.read();
			expect(spawns.calls).toEqual([]);
			await write(ids[0] as string, set());
			spawns.shapes.length = 0;
			expect((await slot(1))?.state).toBe("done");
			// The lookups go to the one cat-file that stays up.
			expect(
				spawns.shapes.filter((s) => !s.startsWith("git cat-file")).sort(),
			).toEqual(["git for-each-ref", "git log --stdin"]);
		} finally {
			spawns.stop();
		}
		expect(await started.list(SLUG)).toEqual([]);
	});

	it("a triage that can't be read says so, and costs no other PR its slot", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const id = await open(1);
		await write(id, set());
		prs = [pr(1), pr(2)];
		await write(await open(2), set());
		const bad = await triage(id).revision();
		const read = RefStore.prototype.eventsOfTips;
		vi.spyOn(RefStore.prototype, "eventsOfTips").mockImplementation(
			async function (this: RefStore, tips) {
				return (await read.call(this, tips)).set(bad, new Error("bad object"));
			},
		);
		const all = await slots.read();
		expect(all["acme/api#1"]).toMatchObject({
			state: "failed",
			error: "The triage couldn't be read",
		});
		expect(all["acme/api#2"]?.state).toBe("done");
	});

	it("touched: any request or analysis for the head named, whatever came of it; another head's isn't", async () => {
		prs = [1, 2, 3, 4, 5].map((n) => pr(n));
		await write(await open(1), set());
		const failed = await ask(await open(2));
		await answer(failed, { stop: "error", error: "Out of credit" });
		await ask(await open(3), PUSHED);
		await open(4);
		expect(await slots.touched(prs)).toEqual(
			new Set(["acme/api#1", "acme/api#2"]),
		);
		expect(
			await slots.touched([pr(1, { head: PUSHED }), pr(3, { head: PUSHED })]),
		).toEqual(new Set(["acme/api#3"]));
	});

	it("touched: what can't be read, or Home doesn't know, counts as touched", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		prs = [pr(1), pr(2)];
		await write(await open(1), set({}, PUSHED));
		expect(await slots.touched([pr(9), pr(2)])).toEqual(
			new Set(["acme/api#9"]),
		);
		const read = vi
			.spyOn(RefStore.prototype, "eventsOfTips")
			.mockImplementation(async (tips) => {
				return new Map([...tips].map((t) => [t, new Error("bad object")]));
			});
		slots.reset();
		expect(await slots.touched(prs)).toEqual(new Set(["acme/api#1"]));
		read.mockRestore();
		slots = reader();
		vi.spyOn(started, "refs").mockRejectedValue(new Error("git: busy"));
		expect(await slots.touched(prs)).toEqual(
			new Set(["acme/api#1", "acme/api#2"]),
		);
	});
});
