import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createBareRepo,
	GIT_TEST_TIMEOUTS,
	testGitEnv,
} from "../../../test/git-fixture.js";
import type { AgentAnchor } from "../../shared/agent.js";
import {
	AgentThreadStore,
	agentThreadsRef,
	foldAgentThreads,
} from "../agent/store.js";
import { ArtifactStore, artifactsRef } from "../artifacts/store.js";
import { foldChapters } from "../chapters/fold.js";
import { ChaptersStore, chaptersRef } from "../chapters/store.js";
import { foldGlossary, GlossaryStore, glossaryRef } from "../glossary/store.js";
import { onSpawn } from "../spawnWatch.js";
import { foldTriage } from "../triage/fold.js";
import { TriageStore, triageRef } from "../triage/store.js";
import { compactReview, RECOMPACT_AFTER } from "./compact.js";
import {
	type ChaptersEvent,
	type CrbEvent,
	newEvent,
	parseEventLines,
	type TriageEvent,
} from "./events.js";
import {
	foldProgress as foldByLine,
	foldLegacy as foldProgress,
} from "./fold.js";
import { refStamp } from "./refStamp.js";
import { RefStore } from "./refStore.js";
import { listReviews, ReviewService } from "./reviews.js";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const REV1 = "a".repeat(64);
const REV2 = "b".repeat(64);
const key = (i: number) => i.toString(16).padStart(64, "0");
const pr = {
	owner: "acme",
	repo: "widget",
	number: 7,
	url: "https://github.com/acme/widget/pull/7",
	baseBranch: "main",
	headBranch: "feature",
	headRepo: "acme/widget",
};
const anchor: AgentAnchor = {
	subject: "line",
	path: "src/lock.ts",
	commit: "a".repeat(40),
	side: "RIGHT",
	line: 12,
	startSide: "RIGHT",
	startLine: 10,
	startCol: null,
	endCol: null,
};
const agent = { name: "fake-acp", version: "1.0.0" };

let repo: string;
let cleanup: () => void;
let store: RefStore;

const git = (...args: string[]) =>
	execFileSync("git", args, {
		cwd: repo,
		encoding: "utf8",
		env: testGitEnv(),
	}).trim();

beforeEach(() => {
	({ path: repo, cleanup } = createBareRepo());
	store = new RefStore(repo);
});
afterEach(() => cleanup());

const progressRef = (id: string, slug: string) =>
	`refs/crb/reviews/${id}/reviewers/${slug}/progress`;

let clock = 1_700_000_000_000;
const at = <E extends CrbEvent>(e: E): E => {
	clock += 10;
	return { ...e, ts: clock };
};

const started = (patchset: number, revision: string, since?: number) =>
	at(
		newEvent("patchset-started", "dan", {
			patchset,
			revision,
			mergeBase: "1".repeat(40),
			head: "2".repeat(40),
			...(since ? { since, shape: "S1" as const } : {}),
		}),
	);
const mark = (i: number, state: "reviewed" | "crossed-off" | "unreviewed") =>
	at(
		newEvent("cluster-state", "dan", {
			patchset: REV1,
			cluster: key(i),
			path: `src/f${i % 7}.ts`,
			state,
		}),
	);

/**
 * A review as a reviewer leaves it: meta, two reviewers' progress (one
 * commit per write: patch sets, marks, unmarks, line marks, carries, a
 * placement), an agent conversation, a patch set's pins, and what an older
 * or newer crb could have written (a line of an unknown type, a duplicate).
 */
let prNumber = 7;
async function seedReview(marks: number): Promise<string> {
	const reviews = new ReviewService(store);
	const id = await reviews.findOrCreateReview(
		{ ...pr, number: prNumber++ },
		"dan",
	);
	const dan = progressRef(id, "dan");
	await store.appendEvent(dan, "PS1", started(1, REV1), "dan");
	for (let i = 0; i < marks; i++) {
		// Some marked twice, some taken back: last one wins in the fold.
		const state = i % 5 === 0 ? "crossed-off" : "reviewed";
		await store.appendEvent(dan, `m${i}`, mark(i, state), "dan");
		if (i % 9 === 0) {
			await store.appendEvent(dan, `u${i}`, mark(i, "unreviewed"), "dan");
		}
	}
	await store.appendEvent(
		dan,
		"lines",
		at(
			newEvent("lines-state", "dan", {
				patchset: REV1,
				cluster: key(marks + 1),
				path: "src/lines.ts",
				state: "reviewed",
				lines: [[0, 3]],
			}),
		),
		"dan",
	);
	await store.appendEvents(
		dan,
		"PS2",
		[
			started(2, REV2, 1),
			at(
				newEvent(
					"carried",
					"dan",
					{
						from: 1,
						to: 2,
						rule: "exact",
						states: [
							{ key: key(1), fromKey: key(1), state: "reviewed" },
							{ key: key(2), fromKey: key(2), state: "reviewed" },
						],
					},
					"auto",
				),
			),
		],
		"dan",
	);
	const placed = at(
		newEvent("thread-placed", "dan", {
			thread: "PRRT_1",
			patchset: 2,
			anchor: {
				path: "src/a.ts",
				startSide: "RIGHT",
				startLine: 3,
				side: "RIGHT",
				line: 4,
			},
			engine: 1,
		}),
	);
	await store.appendEvent(dan, "placed", placed, "dan");
	// The same event twice (a merge of two copies would do this).
	await store.appendEvent(dan, "dup", placed, "dan");
	// A newer crb's event type, and a line nobody can read: kept verbatim.
	const tip = await store.tip(dan);
	const future = await store.commitMessage(
		tip,
		'crb: future\n\n{"v":2,"id":"01kfuture0000000000000000","type":"from-the-future","x":1}\n{not json\n',
		"dan",
	);
	await store.transaction([{ ref: dan, newOid: future, oldOid: tip }]);
	// A second reviewer.
	const eve = progressRef(id, "eve");
	await store.appendEvent(
		eve,
		"PS1",
		{ ...started(1, REV1), actor: "eve" },
		"eve",
	);
	await store.appendEvent(
		eve,
		"m",
		{ ...mark(3, "reviewed"), actor: "eve" },
		"eve",
	);
	// An agent conversation.
	const threads = new AgentThreadStore(store, id, "dan");
	const t = await threads.open({
		anchor,
		text: "Why a lock here?",
		by: "human",
		clientId: "c1",
	});
	await threads.message(t.id, {
		by: "ai",
		text: "It guards the cache.",
		agent,
		stop: "end_turn",
		activity: [],
	});
	await threads.message(t.id, { by: "human", text: "Thanks", clientId: "c2" });
	// A glossary.
	const glossary = new GlossaryStore(store, id, "dan");
	const role = await glossary.define(
		{ term: "Role", synonyms: [], definition: "A hat.", clientId: "g1" },
		{ kind: "human" },
	);
	await glossary.addSynonym(role.id, "hat", "g2");
	await glossary.define(
		{ term: "Shard", synonyms: [], definition: "A piece." },
		{ kind: "ai", agent },
	);
	// A split into chapters: a set, then a text.
	const chapters = new ChaptersStore(store, id, "dan");
	const chapter = "01jf0000000000000000000001";
	await chapters.append(() => ({
		summary: "set",
		events: [
			newEvent(
				"chapters-set",
				"dan",
				{
					patchset: REV1,
					overview: "Why.",
					flow: [],
					chapters: [{ id: chapter, title: "One", intro: "" }],
					holds: [{ chapter, files: [{ path: "src/a.ts", new: [[1, 3]] }] }],
					agent,
				},
				"ai",
			) as ChaptersEvent,
		],
	}));
	await chapters.append(() => ({
		summary: "text",
		events: [
			newEvent(
				"chapter-text",
				"dan",
				{ patchset: REV1, chapter, title: "The one" },
				"human",
			) as ChaptersEvent,
		],
	}));
	// A chosen path, twice, in the triage ref.
	const triage = new TriageStore(store, id, "dan");
	for (const path of ["quick", "send-back"]) {
		await triage.append(() => ({
			summary: "path",
			events: [
				newEvent(
					"triage-path",
					"dan",
					{ head: "1".repeat(40), path } as never,
					"human",
				) as unknown as TriageEvent,
			],
		}));
	}
	// Patch set pins: refs to PR commits, never event refs.
	const pinned = await store.commitMessage(null, "a PR commit\n", "dan");
	git("update-ref", `refs/crb/reviews/${id}/reviewers/dan/patchsets/1`, pinned);
	return id;
}

/** A triage as plain data: a fold holds functions, which compare by identity. */
const triageOf = (events: CrbEvent[]) => {
	const { path, landing, shown } = foldTriage(events);
	return { path, landing, ...shown("1".repeat(40), "2".repeat(40)) };
};

/** Everything a reader gets from a review's refs. */
async function readAll(id: string) {
	const fresh = new RefStore(repo);
	const progress = async (slug: string) =>
		foldProgress(await fresh.readEvents(progressRef(id, slug)));
	return {
		dan: await progress("dan"),
		eve: await progress("eve"),
		threads: foldAgentThreads(
			await fresh.readEvents(agentThreadsRef(id, "dan")),
		),
		glossary: foldGlossary(await fresh.readEvents(glossaryRef(id, "dan"))),
		chapters: foldChapters(
			await fresh.readEvents(chaptersRef(id, "dan")),
			(await progress("dan")).patchsets,
		),
		triage: triageOf(await fresh.readEvents(triageRef(id, "dan"))),
		// Thread moves and their undos, as the page reads them.
		moves: await new AgentThreadStore(fresh, id, "dan").moves(),
		reviews: await listReviews(repo),
		pins: git(
			"for-each-ref",
			"--format=%(refname) %(objectname)",
			`refs/crb/reviews/${id}/reviewers/dan/patchsets/`,
		),
	};
}

/** The event lines a ref's history holds, in the order readers see them, without compaction's own. */
function lines(ref: string): string[] {
	return git("log", "--reverse", "--format=%B", ref)
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.startsWith("{") && !l.includes('"type":"compacted"'));
}

const commitCount = (ref: string) => Number(git("rev-list", "--count", ref));

const eventRefs = (id: string) => [
	`refs/crb/reviews/${id}/meta`,
	progressRef(id, "dan"),
	progressRef(id, "eve"),
	agentThreadsRef(id, "dan"),
	glossaryRef(id, "dan"),
	chaptersRef(id, "dan"),
	triageRef(id, "dan"),
];

describe("compactReview", () => {
	it("rewrites each event ref to one commit and every fold reads the same", async () => {
		const id = await seedReview(40);
		// Meta with a history too.
		await store.appendEvent(
			`refs/crb/reviews/${id}/meta`,
			"closed",
			newEvent("review-closed", "dan", { outcome: "merged" }),
			"dan",
		);
		const before = await readAll(id);
		const linesBefore = eventRefs(id).map(lines);
		const tipsBefore = eventRefs(id).map((r) => git("rev-parse", r));
		expect(before.dan.patchsets).toHaveLength(2);
		expect(before.threads[0]?.messages).toHaveLength(3);
		expect(before.glossary.map((e) => e.term)).toEqual(["Role", "Shard"]);
		expect(before.triage.path?.path).toBe("send-back");
		expect(before.chapters.get(REV1)?.split?.chapters[0]?.title).toBe(
			"The one",
		);

		const result = await compactReview(store, id, "dan");

		expect(result.skipped).toEqual([]);
		expect(result.compacted.map((c) => c.ref).sort()).toEqual(
			[...eventRefs(id)].sort(),
		);
		for (const ref of eventRefs(id)) expect(commitCount(ref)).toBe(1);
		// The same lines in the same order (one exact duplicate dropped).
		const linesAfter = eventRefs(id).map(lines);
		expect(linesAfter[1]).toEqual(
			(linesBefore[1] as string[]).filter((l, i, all) => all.indexOf(l) === i),
		);
		for (const i of [0, 2, 3, 4, 5]) {
			expect(linesAfter[i]).toEqual(linesBefore[i]);
		}
		expect(linesAfter[1]?.some((l) => l.includes("from-the-future"))).toBe(
			true,
		);
		expect(linesAfter[1]).toContain("{not json");
		expect(await readAll(id)).toEqual(before);
		// Each ref says it was compacted, from which tip, of how many commits.
		for (const [i, ref] of eventRefs(id).entries()) {
			const marker = parseEventLines(git("log", "-1", "--format=%B", ref)).find(
				(e) => e.type === "compacted",
			);
			expect(marker).toMatchObject({
				by: "auto",
				from: tipsBefore[i],
				commits: commitCount(tipsBefore[i] as string),
			});
		}
		// The reviewer's refs keep the reviewer as author; never a real identity.
		expect(
			git("log", "-1", "--format=%an <%ae> %cn <%ce>", progressRef(id, "eve")),
		).toBe("eve <eve@crb> crb <crb@crb>");
	});

	it("leaves a compacted review alone, and compacts writes made after it", async () => {
		const id = await seedReview(5);
		await compactReview(store, id, "dan");
		const tips = eventRefs(id).map((r) => git("rev-parse", r));
		const again = await compactReview(store, id, "dan");
		expect(again.compacted).toEqual([]);
		expect(eventRefs(id).map((r) => git("rev-parse", r))).toEqual(tips);

		// Marks after the merge land on top and fold in; a few aren't worth
		// another full copy of the history (each compaction leaves one
		// unreachable), RECOMPACT_AFTER are.
		const dan = progressRef(id, "dan");
		const late = async (from: number, n: number) => {
			for (let i = 0; i < n; i++) {
				await store.appendEvent(dan, "late", mark(from + i, "reviewed"), "dan");
			}
		};
		await late(100, RECOMPACT_AFTER - 1);
		const few = await compactReview(store, id, "dan");
		expect(few.compacted).toEqual([]);
		expect(commitCount(dan)).toBe(RECOMPACT_AFTER);
		await late(200, 1);
		const before = await readAll(id);
		const third = await compactReview(store, id, "dan");
		expect(third.compacted.map((c) => c.ref)).toEqual([dan]);
		expect(commitCount(dan)).toBe(1);
		expect(await readAll(id)).toEqual(before);
		// The threshold is an option: one late mark, compacted at 1.
		await late(300, 1);
		const one = await compactReview(store, id, "dan", { recompactAfter: 1 });
		expect(one.compacted.map((c) => c.ref)).toEqual([dan]);
	});

	it("shares one compaction of a review among those who ask at once", async () => {
		const id = await seedReview(3);
		const a = compactReview(store, id, "dan");
		const b = compactReview(new RefStore(repo), id, "dan");
		expect(b).toBe(a);
		expect((await a).compacted.length).toBeGreaterThan(0);
		// Once it's done, a new ask runs anew (and finds nothing to do).
		const c = compactReview(store, id, "dan");
		expect(c).not.toBe(a);
		expect((await c).compacted).toEqual([]);
	});

	it("says the clone's refs changed, and a warm store's next read sees the rewrite (CAR-326)", async () => {
		const id = await seedReview(5);
		const dan = progressRef(id, "dan");
		// Warm: the clone's cat-file has read the tip already.
		const before = await store.tip(dan);
		const stamp = await refStamp(repo);
		const result = await compactReview(store, id, "dan");
		const to = result.compacted.find((c) => c.ref === dan)?.to;
		expect(to).toBeDefined();
		expect(to).not.toBe(before);
		expect(await refStamp(repo)).not.toBe(stamp);
		expect(await store.tip(dan)).toBe(to);
		expect(await new RefStore(repo).tip(dan)).toBe(to);
	});

	it("compaction keeps layouts (CAR-240)", async () => {
		const id = await seedReview(6);
		const dan = progressRef(id, "dan");
		const cut = (line: number) => ({ o: line, n: null, by: "h" });
		const layout = (
			patchset: string,
			path: string,
			cuts: ReturnType<typeof cut>[] | null,
		) =>
			at(
				newEvent("cluster-layout", "dan", {
					patchset,
					path,
					cuts,
					joins: cuts === null ? null : [],
				}),
			);
		await store.appendEvent(
			dan,
			"L1",
			layout(REV1, "src/a.ts", [cut(3)]),
			"dan",
		);
		await store.appendEvent(
			dan,
			"L2",
			layout(REV1, "src/b.ts", [cut(5)]),
			"dan",
		);
		await store.appendEvent(dan, "L3", layout(REV1, "src/b.ts", null), "dan");
		await store.appendEvent(
			dan,
			"L4",
			at(
				newEvent(
					"layout-carried",
					"dan",
					{
						from: 1,
						to: 2,
						files: [{ path: "src/a.ts", cuts: [cut(4)], joins: [] }],
					},
					"auto",
				),
			),
			"dan",
		);
		await store.appendEvent(
			dan,
			"L5",
			layout(REV2, "src/c.ts", [cut(9)]),
			"dan",
		);
		const before = foldByLine(await new RefStore(repo).readEvents(dan));
		expect(before.layouts.get(REV1)?.get("src/a.ts")?.cuts).toEqual([cut(3)]);
		expect(before.layouts.get(REV2)?.size).toBe(2);
		await compactReview(store, id, "dan");
		expect(commitCount(dan)).toBe(1);
		const after = foldByLine(await new RefStore(repo).readEvents(dan));
		expect(after.layouts).toEqual(before.layouts);
		expect(after).toEqual(before);
	});

	it("keeps a write that lands while it compacts (compare-and-swap, then again)", async () => {
		const id = await seedReview(10);
		const dan = progressRef(id, "dan");
		let raced = false;
		const result = await compactReview(store, id, "dan", {
			beforeSwap: async (ref) => {
				if (ref !== dan || raced) return;
				raced = true;
				// Another tab marks a line meanwhile.
				await store.appendEvent(dan, "racing", mark(77, "reviewed"), "dan");
			},
		});
		expect(raced).toBe(true);
		expect(result.skipped).toEqual([]);
		expect(commitCount(dan)).toBe(1);
		const progress = foldProgress(await new RefStore(repo).readEvents(dan));
		expect(progress.statesByRevision.get(REV1)?.get(key(77))?.state).toBe(
			"reviewed",
		);
	});

	it("gives up on a ref that keeps moving, losing nothing", async () => {
		const id = await seedReview(3);
		const dan = progressRef(id, "dan");
		let n = 0;
		const result = await compactReview(store, id, "dan", {
			beforeSwap: async (ref) => {
				if (ref === dan) {
					await store.appendEvent(
						dan,
						"racing",
						mark(200 + n++, "reviewed"),
						"dan",
					);
				}
			},
		});
		expect(result.skipped.map((s) => s.ref)).toEqual([dan]);
		const progress = foldProgress(await new RefStore(repo).readEvents(dan));
		for (let i = 0; i < n; i++) {
			expect(
				progress.statesByRevision.get(REV1)?.get(key(200 + i))?.state,
			).toBe("reviewed");
		}
		// The others were compacted all the same.
		expect(commitCount(progressRef(id, "eve"))).toBe(1);
	});

	it("starts as many git processes for 4x the events, and for 4x the other reviews", async () => {
		const spawnsOf = async (id: string) => {
			let n = 0;
			const stop = onSpawn(() => {
				n++;
			});
			try {
				// A fresh store: the empty tree's lookup counts every time.
				await compactReview(new RefStore(repo), id, "dan");
			} finally {
				stop();
			}
			return n;
		};
		const small = await seedReview(10);
		const large = await seedReview(40);
		let made = 0;
		const others = async (k: number) => {
			const commit = git("rev-parse", progressRef(small, "eve"));
			const input = Array.from(
				{ length: k - made },
				(_, i) =>
					`create refs/crb/reviews/01k${String(made + i).padStart(23, "0")}/reviewers/dan/progress ${commit}\n`,
			).join("");
			made = k;
			execFileSync("git", ["update-ref", "--stdin"], {
				cwd: repo,
				input,
				env: testGitEnv(),
			});
		};
		const atSmall = await spawnsOf(small);
		const atLarge = await spawnsOf(large);
		expect(atLarge).toBe(atSmall);
		// Isolation: other reviews in the clone don't add processes.
		const third = await seedReview(10);
		await others(50);
		const atK = await spawnsOf(third);
		const fourth = await seedReview(10);
		await others(200);
		const at4K = await spawnsOf(fourth);
		expect(at4K).toBe(atK);
		expect(atK).toBe(atSmall);
	});
});

describe("compaction of an artifacts ref (CAR-438)", () => {
	it("compaction keeps every blob and every version of an artifacts ref", async () => {
		const id = "01k9e6m2q8x4v7c3n5b0h1j2t6";
		const commit = await store.commit(null, "pr", [], "dan");
		const artifacts = new ArtifactStore(store, id, "dan");
		const content = (s: string) => new TextEncoder().encode(s);
		const input = (path: string, s: string) => ({
			commit,
			side: "head" as const,
			path,
			content: content(s),
			mediaType: "text/markdown",
		});
		const a = await artifacts.attach(input("a.md", "one"));
		const b = await artifacts.attach(input("a.md", "two"));
		const c = await artifacts.attach(input("b.md", "three"));
		await artifacts.remove(c.id);
		const ref = artifactsRef(id, "dan");
		const before = await artifacts.read();
		const result = await compactReview(store, id, "dan");
		expect(result.compacted.map((x) => x.ref)).toEqual([ref]);
		expect(git("rev-list", "--count", ref)).toBe("1");
		expect(await artifacts.read()).toEqual(before);
		expect(git("show", `${ref}:${a.id}/a.md`)).toBe("one");
		expect(git("show", `${ref}:${b.id}/a.md`)).toBe("two");
		expect(git("show", `${ref}:${c.id}/b.md`)).toBe("three");
	});
});
