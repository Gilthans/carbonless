import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prView } from "../../../test/fake-gh/scenario";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../../test/pr-fixture";
import { countSpawns } from "../../../test/spawn-count";
import { orderedRows } from "../../shared/displayOrder";
import type { ReviewView, StateChange } from "../../shared/types";
import { buildSnapshot } from "../diff/snapshot";
import { compactReview } from "../review/compact";
import { type CrbEvent, newEvent } from "../review/events";
import { RefStore } from "../review/refStore";
import { ReviewService } from "../review/reviews";
import { Session } from "../session";
import {
	type ChapterInput,
	ChaptersBehindError,
	ChaptersHeadError,
	ChaptersRefusedError,
	ReviewChapters,
} from "./review";
import { ChaptersStore } from "./store";
import type { ChaptersSource } from "./types";

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const agent = { name: "fake-acp", version: "1.0.0", via: "mcp" as const };
const ai = { kind: "ai", agent } as const;
const human = { kind: "human" } as const;

/** a.txt has two changed places (lines 2 and 26), new.txt one line, bin.dat is binary. */
const BIN = "\u0000\u0001\u0002binary\u0000";

let pr: PrFixture;
beforeEach(() => {
	pr = createPrFixture({ pr: { files: { "bin.dat": BIN } } });
});
afterEach(() => pr.cleanup());

/** The session's cache clone (a private field: tests read its refs). */
const repoOf = (s: Session) => (s as unknown as { repo: string }).repo;
const git = (repo: string, ...args: string[]) =>
	execFileSync("git", args, {
		cwd: repo,
		encoding: "utf8",
		env: testGitEnv(),
	}).trim();
/** Every crb ref of the clone → its tip. */
const crbRefs = (s: Session): Record<string, string> => {
	const out: Record<string, string> = {};
	const text = git(
		repoOf(s),
		"for-each-ref",
		"--format=%(refname) %(objectname)",
		"refs/crb/",
	);
	for (const line of text.split("\n").filter(Boolean)) {
		const [name = "", oid = ""] = line.split(" ");
		out[name] = oid;
	}
	return out;
};
const chaptersRefOf = (s: Session) =>
	Object.keys(crbRefs(s)).find((r) => r.endsWith("/chapters"));
const progressRefOf = (s: Session) => {
	const ref = Object.keys(crbRefs(s)).find((r) => r.endsWith("/progress"));
	if (!ref) throw new Error("no progress ref");
	return ref;
};
const slugOf = (s: Session) =>
	(progressRefOf(s).match(/reviewers\/([^/]+)\/progress$/) ?? [])[1] ?? "";

async function open(): Promise<{ s: Session; ch: ReviewChapters }> {
	const s = await Session.open(pr.arg, process.cwd());
	const ch = s.chapters;
	if (!ch) throw new Error("no chapters");
	return { s, ch };
}

/** Chapter 1 takes a.txt's first change, chapter 2 its second and new.txt. */
const twoChapters = (): ChapterInput[] => [
	{
		title: "The change",
		intro: "Line 2.",
		files: [{ path: "a.txt", old: [[1, 10]], new: [[1, 10]] }],
	},
	{
		title: "The rest",
		intro: "Line 26 and the new file.",
		files: [
			{ path: "a.txt", rest: true },
			{ path: "new.txt", whole: true, test: true },
		],
	},
];

const setTwo = (ch: ReviewChapters, head: string, extra = {}) =>
	ch.set(
		{
			head,
			overview: "Two parts.",
			flow: [{ step: "Change", chapter: "1" }],
			chapters: twoChapters(),
			...extra,
		},
		ai,
	);

/** The chapters ref's events as "type by". */
const typesOf = async (s: Session) =>
	(await new RefStore(repoOf(s)).readEvents(chaptersRefOf(s) ?? "")).map(
		(e) => `${e.type} ${e.by}`,
	);

/**
 * Holds the first append at the store until a second one arrives, then
 * lets the first into the store's write chain before the second: both
 * writes passed their check before the store on the same events, and
 * nothing depends on timing.
 */
function gateAppends() {
	const append = ChaptersStore.prototype.append;
	let release = () => {};
	const gate = new Promise<void>((r) => {
		release = r;
	});
	let entered = () => {};
	const inChain = new Promise<void>((r) => {
		entered = r;
	});
	let arrived = () => {};
	const first = new Promise<void>((r) => {
		arrived = r;
	});
	let calls = 0;
	const spy = vi
		.spyOn(ChaptersStore.prototype, "append")
		.mockImplementation(function (this: ChaptersStore, build) {
			calls++;
			if (calls === 1) {
				arrived();
				return gate.then(() => {
					const landed = append.call(this, build);
					entered();
					return landed;
				});
			}
			if (calls === 2) {
				release();
				return inChain.then(() => append.call(this, build));
			}
			return append.call(this, build);
		});
	return { first, restore: () => spy.mockRestore() };
}

/** What progress reads: lines, clusters and each cluster's marks. */
const marksOf = (view: ReviewView) => ({
	progress: view.progress,
	clusters: view.files.flatMap((f) =>
		f.clusters.map((c) => ({
			path: f.path,
			key: c.key,
			state: c.state,
			reviewedLines: c.reviewedLines,
			crossedLines: c.crossedLines,
		})),
	),
});

describe("ReviewChapters", () => {
	it("no split: the head's commit, patch set null, split null", async () => {
		const { s, ch } = await open();
		expect(await ch.read()).toEqual({
			head: { commit: pr.head(), patchset: null },
			split: null,
		});
		expect(await ch.revision()).toBe("");
		expect(chaptersRefOf(s)).toBeUndefined();
	});

	it("a set stores the split and starts patch set 1", async () => {
		const { s, ch } = await open();
		const check = await setTwo(ch, pr.head());
		// A read never writes: every crb ref's tip is the same after it.
		const tips = crbRefs(s);
		await ch.read();
		expect(crbRefs(s)).toEqual(tips);
		expect(check).toMatchObject({
			stored: true,
			started: true,
			lines: { placed: 5, total: 5 },
			twice: [],
			unmatched: [],
			faults: [],
		});
		expect(check.chapters.map((c) => [c.number, c.title, c.lines])).toEqual([
			["1", "The change", 2],
			["2", "The rest", 3],
		]);
		// The binary file's one row is held by none.
		expect(check.unplaced).toEqual([
			{ path: "bin.dat", whole: true, lines: 0 },
		]);
		expect((await s.agentPatchsets()).current).toBe(1);
		const view = await ch.read();
		expect(view.head).toEqual({ commit: pr.head(), patchset: 1 });
		const split = view.split;
		expect(split).toMatchObject({
			by: "ai",
			agent,
			patchset: 1,
			overview: "Two parts.",
			corrections: 0,
			lines: { placed: 5, total: 5, reviewed: 0, crossedOff: 0 },
		});
		expect(split?.flow).toEqual([
			{ step: "Change", chapter: split?.chapters[0]?.id },
		]);
		expect(split?.chapters[0]?.files).toEqual([
			{ path: "a.txt", old: [[2, 2]], new: [[2, 2]], lines: 2 },
		]);
		expect(split?.chapters[1]?.files).toEqual([
			{ path: "a.txt", old: [[26, 26]], new: [[26, 26]], lines: 2 },
			{ path: "new.txt", whole: true, test: true, lines: 1 },
		]);
		expect(await ch.revision()).toBe(crbRefs(s)[chaptersRefOf(s) ?? ""]);
	});

	it("a dry run stores nothing and starts nothing", async () => {
		const { s, ch } = await open();
		const before = crbRefs(s);
		const check = await setTwo(ch, pr.head(), { dryRun: true });
		expect(check).toMatchObject({ stored: false, lines: { placed: 5 } });
		expect(check.started).toBeUndefined();
		expect(crbRefs(s)).toEqual(before);
		expect((await s.agentPatchsets()).patchsets).toEqual([]);
		// A dry run with a fault answers it rather than throwing.
		const bad = await ch.set(
			{
				head: pr.head(),
				overview: "",
				flow: [],
				chapters: [
					{ title: "x", intro: "", files: [{ path: "nope", whole: true }] },
				],
				dryRun: true,
			},
			ai,
		);
		expect(bad.stored).toBe(false);
		expect(bad.unmatched).toEqual([
			{
				chapter: expect.any(String),
				entry: { path: "nope", whole: true },
				why: "not-in-diff",
			},
		]);
		expect(crbRefs(s)).toEqual(before);
	});

	it("lines in no chapter are accepted and listed", async () => {
		const { ch } = await open();
		const check = await ch.set(
			{
				head: pr.head(),
				overview: "",
				flow: [],
				chapters: [
					{
						title: "Only new",
						intro: "",
						files: [{ path: "new.txt", whole: true }],
					},
				],
			},
			ai,
		);
		expect(check.stored).toBe(true);
		expect(check.lines).toEqual({ placed: 1, total: 5 });
		expect(check.unplaced.map((u) => u.path)).toEqual(["a.txt", "bin.dat"]);
	});

	it("a set on another head is refused and names the head it is now", async () => {
		const { s, ch } = await open();
		const first = pr.head();
		for (const head of [
			"",
			"garbage",
			first.slice(0, 12),
			42 as unknown as string,
		]) {
			const error = await setTwo(ch, head).catch((e) => e);
			expect(error).toBeInstanceOf(ChaptersHeadError);
			expect(error.now).toEqual({ commit: first, patchset: null });
			expect(error.message).toContain(first);
		}
		await setTwo(ch, first);
		// A newer head, viewed but no patch set: still refused, naming PS1.
		const next = pr.moveHead({ "new.txt": "new, again\n" });
		await s.checkHead();
		await s.viewHead(next);
		const error = await setTwo(ch, next, { replace: true }).catch((e) => e);
		expect(error).toBeInstanceOf(ChaptersHeadError);
		expect(error.now).toEqual({ commit: first, patchset: 1 });
		const read = await ch.read();
		expect(read.head).toEqual({ commit: first, patchset: 1, newer: true });
	});

	it("rows in two chapters, an entry that matches nothing, a bad entry, a chapter with files and subchapters, and a title of 121 characters are each refused, naming the fault, and store nothing", async () => {
		const { s, ch } = await open();
		const cases: [ChapterInput[], RegExp][] = [
			[
				[
					{ title: "A", intro: "", files: [{ path: "new.txt", whole: true }] },
					{
						title: "B",
						intro: "",
						files: [{ path: "new.txt", new: [[1, 1]] }],
					},
				],
				/two chapters/,
			],
			[
				[
					{
						title: "A",
						intro: "",
						files: [{ path: "missing.txt", whole: true }],
					},
				],
				/not-in-diff/,
			],
			[
				[
					{
						title: "A",
						intro: "",
						files: [{ path: "a.txt", whole: true, rest: true }],
					},
				],
				/bad-entry/,
			],
			[
				[
					{
						title: "A",
						intro: "",
						files: [{ path: "new.txt", whole: true }],
						chapters: [{ title: "A.1", intro: "" }],
					},
				],
				/both subchapters and files/,
			],
			[
				[{ title: "x".repeat(121), intro: "" }],
				/a title of 121 characters: at most 120/,
			],
		];
		for (const [chapters, fault] of cases) {
			const error = await ch
				.set({ head: pr.head(), overview: "", flow: [], chapters }, ai)
				.catch((e) => e);
			expect(error).toBeInstanceOf(ChaptersRefusedError);
			expect(error.message).toMatch(fault);
			expect(error.check?.stored).toBe(false);
		}
		const flowError = await ch
			.set(
				{
					head: pr.head(),
					overview: "",
					flow: [{ step: "go", chapter: "3" }],
					chapters: twoChapters(),
				},
				ai,
			)
			.catch((e) => e);
		expect(flowError.message).toMatch(/names chapter "3"/);
		expect(chaptersRefOf(s)).toBeUndefined();
	});

	it("a refused write starts no patch set", async () => {
		const { s, ch } = await open();
		const before = crbRefs(s);
		await expect(
			ch.set(
				{
					head: pr.head(),
					overview: "",
					flow: [],
					chapters: [{ title: "", intro: "" }],
				},
				ai,
			),
		).rejects.toBeInstanceOf(ChaptersRefusedError);
		expect(crbRefs(s)).toEqual(before);
		expect((await s.agentPatchsets()).patchsets).toEqual([]);
	});

	it("a second set is refused without replace, with the counts", async () => {
		const { ch } = await open();
		await setTwo(ch, pr.head());
		const [one] = (await ch.read()).split?.chapters ?? [];
		await ch.editText(
			{ head: pr.head(), chapter: one?.id ?? "", title: "Mine" },
			human,
		);
		const error = await setTwo(ch, pr.head()).catch((e) => e);
		expect(error).toBeInstanceOf(ChaptersRefusedError);
		expect(error.message).toContain(
			"This replaces 2 chapters and 1 of the reviewer's corrections",
		);
		expect((await ch.read()).split?.chapters[0]?.title).toBe("Mine");
	});

	it("with replace it stores, and the corrections are 0", async () => {
		const { ch } = await open();
		await setTwo(ch, pr.head());
		const [one] = (await ch.read()).split?.chapters ?? [];
		await ch.editText(
			{ head: pr.head(), chapter: one?.id ?? "", title: "Mine" },
			human,
		);
		const check = await setTwo(ch, pr.head(), { replace: true });
		expect(check.stored).toBe(true);
		expect(check.started).toBeUndefined();
		const split = (await ch.read()).split;
		expect(split?.corrections).toBe(0);
		expect(split?.chapters[0]?.title).toBe("The change");
		expect(split?.chapters[0]?.id).not.toBe(one?.id);
	});

	it("place adds rows and the check describes the whole split", async () => {
		const { ch } = await open();
		await ch.set(
			{
				head: pr.head(),
				overview: "",
				flow: [],
				chapters: [
					{ title: "A", intro: "", files: [{ path: "new.txt", whole: true }] },
					{ title: "B", intro: "" },
				],
			},
			ai,
		);
		const [a, b] = (await ch.read()).split?.chapters ?? [];
		const check = await ch.place(
			{
				head: pr.head(),
				moves: [
					{
						chapter: b?.id ?? "",
						files: [{ path: "a.txt", new: [[20, 30]], old: [[20, 30]] }],
					},
				],
			},
			ai,
		);
		expect(check.stored).toBe(true);
		expect(check.lines).toEqual({ placed: 3, total: 5 });
		expect(check.chapters.map((c) => [c.id, c.lines])).toEqual([
			[a?.id, 1],
			[b?.id, 2],
		]);
		expect(check.unplaced.map((u) => [u.path, u.old, u.new])).toEqual([
			["a.txt", [[2, 2]], [[2, 2]]],
			["bin.dat", undefined, undefined],
		]);
		// A dry run of a move to none describes the split after it, and stores nothing.
		const rev = await ch.revision();
		const dry = await ch.place(
			{
				head: pr.head(),
				moves: [{ chapter: null, files: [{ path: "new.txt", whole: true }] }],
				dryRun: true,
			},
			ai,
		);
		expect(dry.lines.placed).toBe(2);
		expect(await ch.revision()).toBe(rev);
	});

	it("place into a chapter that is gone, or that has subchapters, is refused and stores nothing", async () => {
		const { ch } = await open();
		await ch.set(
			{
				head: pr.head(),
				overview: "",
				flow: [],
				chapters: [
					{ title: "A", intro: "", files: [{ path: "new.txt", whole: true }] },
					{ title: "B", intro: "", files: [{ path: "a.txt", whole: true }] },
				],
			},
			ai,
		);
		const [a, b] = (await ch.read()).split?.chapters ?? [];
		// B goes (a second agent call, between this one's read and its write).
		await ch.arrange(
			{ head: pr.head(), chapters: [{ id: a?.id }], delete: [b?.id ?? ""] },
			ai,
		);
		const rev = await ch.revision();
		const gone = await ch
			.place(
				{
					head: pr.head(),
					moves: [
						{ chapter: b?.id ?? "", files: [{ path: "a.txt", whole: true }] },
					],
				},
				ai,
			)
			.catch((e) => e);
		expect(gone).toBeInstanceOf(ChaptersRefusedError);
		expect(gone.message).toMatch(/not in the split/);
		// A gains a subchapter: it holds no rows now.
		await ch.arrange(
			{
				head: pr.head(),
				chapters: [{ id: a?.id, chapters: [{ title: "A.1" }] }],
			},
			ai,
		);
		const parent = await ch
			.place(
				{
					head: pr.head(),
					moves: [
						{ chapter: a?.id ?? "", files: [{ path: "a.txt", whole: true }] },
					],
				},
				ai,
			)
			.catch((e) => e);
		expect(parent).toBeInstanceOf(ChaptersRefusedError);
		expect(parent.message).toMatch(/has subchapters/);
		expect((await ch.read()).split?.lines.placed).toBe(0);
		expect(await ch.revision()).not.toBe(rev);
		const after = await ch.revision();
		await ch
			.place(
				{
					head: pr.head(),
					moves: [
						{ chapter: a?.id ?? "", files: [{ path: "a.txt", whole: true }] },
					],
				},
				ai,
			)
			.catch(() => {});
		expect(await ch.revision()).toBe(after);
	});

	it("rest leaves held rows", async () => {
		const { ch } = await open();
		await setTwo(ch, pr.head());
		const [a, b] = (await ch.read()).split?.chapters ?? [];
		// a.txt's rows are all held: rest finds none.
		const none = await ch
			.place(
				{
					head: pr.head(),
					moves: [
						{ chapter: a?.id ?? "", files: [{ path: "a.txt", rest: true }] },
					],
				},
				ai,
			)
			.catch((e) => e);
		expect(none).toBeInstanceOf(ChaptersRefusedError);
		expect(none.message).toMatch(/no-changed-line/);
		await ch.place(
			{
				head: pr.head(),
				moves: [{ chapter: null, files: [{ path: "a.txt", new: [[26, 26]] }] }],
			},
			ai,
		);
		const check = await ch.place(
			{
				head: pr.head(),
				moves: [
					{ chapter: a?.id ?? "", files: [{ path: "a.txt", rest: true }] },
				],
			},
			ai,
		);
		const split = (await ch.read()).split;
		expect(split?.chapters[0]?.files).toEqual([
			{
				path: "a.txt",
				old: [[2, 2]],
				new: [
					[2, 2],
					[26, 26],
				],
				lines: 3,
			},
		]);
		expect(split?.chapters[1]?.id).toBe(b?.id);
		expect(check.lines.placed).toBe(5);
	});

	it("a chapter's files read back in the order sent, a rest among them", async () => {
		const { ch } = await open();
		await ch.set(
			{
				head: pr.head(),
				overview: "One part.",
				flow: [],
				chapters: [
					{
						title: "All",
						intro: "Every file.",
						files: [
							{ path: "new.txt", whole: true },
							{ path: "bin.dat", rest: true },
							{ path: "a.txt", whole: true },
						],
					},
				],
			},
			ai,
		);
		const split = (await ch.read()).split;
		expect(split?.chapters[0]?.files.map((f) => f.path)).toEqual([
			"new.txt",
			"bin.dat",
			"a.txt",
		]);
	});

	it("a file cut between two chapters keeps its place in each", async () => {
		const { ch } = await open();
		await ch.set(
			{
				head: pr.head(),
				overview: "Two parts.",
				flow: [],
				chapters: [
					{
						title: "First",
						intro: "Line 2.",
						files: [
							{ path: "a.txt", old: [[1, 10]], new: [[1, 10]] },
							{ path: "bin.dat", whole: true },
						],
					},
					{
						title: "Second",
						intro: "The new file, then line 26.",
						files: [
							{ path: "new.txt", whole: true },
							{ path: "a.txt", rest: true },
						],
					},
				],
			},
			ai,
		);
		const split = (await ch.read()).split;
		expect(split?.chapters.map((c) => c.files.map((f) => f.path))).toEqual([
			["a.txt", "bin.dat"],
			["new.txt", "a.txt"],
		]);
	});

	it("a binary file is unplaced until whole or rest takes it, though placed equals the total", async () => {
		const { ch } = await open();
		const check = await setTwo(ch, pr.head());
		expect(check.lines).toEqual({ placed: 5, total: 5 });
		expect(check.unplaced.map((u) => u.path)).toEqual(["bin.dat"]);
		const [a] = (await ch.read()).split?.chapters ?? [];
		const range = await ch
			.place(
				{
					head: pr.head(),
					moves: [
						{
							chapter: a?.id ?? "",
							files: [{ path: "bin.dat", old: [[1, 5]] }],
						},
					],
				},
				ai,
			)
			.catch((e) => e);
		expect(range).toBeInstanceOf(ChaptersRefusedError);
		const done = await ch.place(
			{
				head: pr.head(),
				moves: [
					{ chapter: a?.id ?? "", files: [{ path: "bin.dat", rest: true }] },
				],
			},
			ai,
		);
		expect(done.unplaced).toEqual([]);
		expect((await ch.read()).split?.chapters[0]?.files.at(-1)).toEqual({
			path: "bin.dat",
			whole: true,
			lines: 0,
		});
	});

	it("editText changes a title and says who wrote it", async () => {
		const { ch } = await open();
		await setTwo(ch, pr.head());
		const [a] = (await ch.read()).split?.chapters ?? [];
		const view = await ch.editText(
			{ head: pr.head(), chapter: a?.id ?? "", title: "Better" },
			human,
		);
		const c = view.split?.chapters[0];
		expect(c?.title).toBe("Better");
		expect(c?.titleBy).toMatchObject({ by: "human", patchset: 1 });
		expect(c?.introBy).toMatchObject({ by: "ai", agent, patchset: 1 });
		expect(view.split?.corrections).toBe(1);
		const over = await ch.editText(
			{
				head: pr.head(),
				chapter: "overview",
				overview: "New.",
				flow: [{ step: "Read", chapter: a?.id }],
			},
			ai,
		);
		expect(over.split?.overview).toBe("New.");
		expect(over.split?.overviewBy).toMatchObject({ by: "ai", agent });
		for (const bad of [
			{ chapter: a?.id ?? "" },
			{ chapter: a?.id ?? "", overview: "x" },
			{ chapter: "overview", title: "x" },
			{ chapter: "01jf0000000000000000000000", title: "x" },
		]) {
			await expect(
				ch.editText({ head: pr.head(), ...bad }, ai),
			).rejects.toBeInstanceOf(ChaptersRefusedError);
		}
	});

	it("arrange reorders, nests, adds and deletes, and a deleted chapter's rows are unplaced", async () => {
		const { ch } = await open();
		await setTwo(ch, pr.head());
		const [a, b] = (await ch.read()).split?.chapters ?? [];
		const view = await ch.arrange(
			{
				head: pr.head(),
				chapters: [
					{ title: "Fresh", intro: "New one." },
					{ id: a?.id, closed: true },
				],
				delete: [b?.id ?? ""],
			},
			ai,
		);
		const chapters = view.split?.chapters ?? [];
		expect(chapters.map((c) => [c.number, c.title, c.closed])).toEqual([
			["1", "Fresh", undefined],
			["2", "The change", true],
		]);
		expect(view.split?.lines.placed).toBe(2);
		expect(view.split?.unplaced.map((u) => u.path)).toEqual([
			"a.txt",
			"bin.dat",
			"new.txt",
		]);
		// Nesting: the new chapter under A's level, as its subchapter.
		const nested = await ch.arrange(
			{
				head: pr.head(),
				chapters: [
					{ id: chapters[1]?.id, chapters: [{ id: chapters[0]?.id }] },
				],
			},
			ai,
		);
		const top = nested.split?.chapters ?? [];
		expect(top).toHaveLength(1);
		expect(top[0]?.chapters?.map((c) => [c.number, c.title])).toEqual([
			["1.1", "Fresh"],
		]);
		// A has subchapters now: its rows are unplaced.
		expect(nested.split?.lines.placed).toBe(0);
	});

	it("arrange is refused when a chapter is in neither list", async () => {
		const { ch } = await open();
		await setTwo(ch, pr.head());
		const [a, b] = (await ch.read()).split?.chapters ?? [];
		const rev = await ch.revision();
		const error = await ch
			.arrange({ head: pr.head(), chapters: [{ id: a?.id }] }, ai)
			.catch((e) => e);
		expect(error).toBeInstanceOf(ChaptersRefusedError);
		expect(error.message).toContain(b?.id);
		expect(await ch.revision()).toBe(rev);
	});

	it("texts are stored cleaned", async () => {
		const { s, ch } = await open();
		await ch.set(
			{
				head: pr.head(),
				overview: "  Over\u202eview\r\n ",
				flow: [{ step: "a\nstep\u2066", chapter: "1" }],
				chapters: [
					{ title: " Ti\u202etle\nnext ", intro: "In\u0007tro\u2069" },
				],
			},
			ai,
		);
		const events = git(repoOf(s), "log", "--format=%B", chaptersRefOf(s) ?? "");
		expect(events).not.toMatch(/\\u202e|\\u2066|\\u2069|\\u0007|\u202e/);
		const split = (await ch.read()).split;
		expect(split?.overview).toBe("Overview");
		expect(split?.flow[0]?.step).toBe("a step");
		expect(split?.chapters[0]?.title).toBe("Title next");
		expect(split?.chapters[0]?.intro).toBe("Intro");
	});

	it("a path with a space, a leading dash and non-ASCII letters is matched as text", async () => {
		await pr.cleanup();
		const odd = "-dir/ünï cödé.txt";
		pr = createPrFixture({ pr: { files: { [odd]: "x\n" } } });
		const { ch } = await open();
		const check = await ch.set(
			{
				head: pr.head(),
				overview: "",
				flow: [],
				chapters: [
					{ title: "Odd", intro: "", files: [{ path: odd, whole: true }] },
				],
			},
			ai,
		);
		expect(check.chapters[0]?.lines).toBe(1);
		const near = await ch
			.set(
				{
					head: pr.head(),
					overview: "",
					flow: [],
					chapters: [
						{
							title: "Odd",
							intro: "",
							files: [{ path: odd.normalize("NFD"), whole: true }],
						},
					],
					replace: true,
				},
				ai,
			)
			.catch((e) => e);
		expect(near).toBeInstanceOf(ChaptersRefusedError);
	});

	it("no chapters as of a cutoff, as another viewer, or in an earlier review", async () => {
		const { s, ch } = await open();
		// An earlier review opens only with a patch set.
		await setTwo(ch, pr.head());
		const other = await Session.open(pr.arg, process.cwd(), () => {}, {
			viewer: "someone-else",
		});
		expect(other.writes()).toBe("viewer");
		expect(other.chapters).toBeNull();
		const earlier = await Session.open(pr.arg, process.cwd(), () => {}, {
			review: s.id,
		});
		expect(earlier.chapters).toBeNull();
		const then = pr.head();
		const now = pr.moveHead({ "later.txt": "later\n" });
		const user = (login: string) => ({ login, __typename: "User" });
		pr.scenario({
			prs: {
				12: {
					view: prView({
						headRefOid: now,
						baseRefName: "main",
						state: "MERGED",
					}),
					graphql: {
						commits: [
							{ commit: { oid: then, committedDate: "2026-01-02T00:00:00Z" } },
							{ commit: { oid: now, committedDate: "2099-01-01T00:00:00Z" } },
						],
						reviews: [
							{
								author: user("Octo_Cat"),
								state: "APPROVED",
								submittedAt: "2026-01-03T00:00:00Z",
								commit: { oid: then },
							},
						],
						reviewThreads: [],
						comments: [],
					},
				},
			},
		});
		const asOf = await Session.open(pr.arg, process.cwd(), () => {}, {
			asOf: "2098-01-01T00:00:00Z",
		});
		expect(asOf.writes()).toBe("as-of");
		expect(asOf.chapters).toBeNull();
		// Their review reads say nothing of chapters.
		for (const session of [other, earlier, asOf]) {
			expect(await session.review()).not.toHaveProperty("chapters");
		}
		expect(await earlier.reviewAt(1)).not.toHaveProperty("chapters");
	});

	it("sync neither pushes nor fetches the chapters ref", async () => {
		const { s, ch } = await open();
		await setTwo(ch, pr.head());
		const ref = chaptersRefOf(s) ?? "";
		// Sync (CAR-12) isn't built: its allow-list (docs/review-data-storage.md,
		// "Sync with the remote") is meta, a reviewer's progress, patch set
		// pins, artifacts and artifact pins, and the lookup ref. The chapters
		// ref matches none of them.
		const allowed = [
			/^refs\/crb\/reviews\/[^/]+\/meta$/,
			/^refs\/crb\/reviews\/[^/]+\/reviewers\/[^/]+\/progress$/,
			/^refs\/crb\/reviews\/[^/]+\/reviewers\/[^/]+\/patchsets\/.+$/,
			/^refs\/crb\/reviews\/[^/]+\/reviewers\/[^/]+\/artifacts$/,
			/^refs\/crb\/reviews\/[^/]+\/reviewers\/[^/]+\/artifact-pins\/.+$/,
			/^refs\/crb\/lookup\//,
		];
		expect(ref).toMatch(/\/reviewers\/[^/]+\/chapters$/);
		for (const pattern of allowed) expect(ref).not.toMatch(pattern);
		// Nothing of crb's reached the PR's remote.
		expect(git(pr.repo.path, "for-each-ref", "refs/crb/")).toBe("");
	});

	it("after a restart the split reads the same", async () => {
		const { ch } = await open();
		await setTwo(ch, pr.head());
		const before = await ch.read();
		await Session.closeAll();
		const { ch: again } = await open();
		expect(await again.read()).toEqual(before);
	});
});

describe("removing the split", () => {
	const empty = (head: string, extra = {}) => ({
		head,
		overview: "",
		flow: [],
		chapters: [],
		...extra,
	});

	it("a set with no chapters and an overview is refused, starts nothing, and the dry run says so", async () => {
		const { s, ch } = await open();
		const before = crbRefs(s);
		const words = empty(pr.head(), { overview: "Only words." });
		const dry = await ch.set({ ...words, dryRun: true }, ai);
		expect(dry.stored).toBe(false);
		expect(dry.faults).toContain(
			"a set with no chapters removes the split: send no overview and no flow with it",
		);
		await expect(ch.set(words, ai)).rejects.toBeInstanceOf(
			ChaptersRefusedError,
		);
		expect(crbRefs(s)).toEqual(before);
		expect((await s.agentPatchsets()).patchsets).toEqual([]);
	});

	it("a set with no chapters on a review with no split writes no ref and starts no patch set", async () => {
		const { s, ch } = await open();
		const before = crbRefs(s);
		const error = await ch.set(empty(pr.head()), ai).catch((e) => e);
		expect(error).toBeInstanceOf(ChaptersRefusedError);
		expect(error.message).toContain("the head has no split to remove");
		expect(crbRefs(s)).toEqual(before);
		expect(chaptersRefOf(s)).toBeUndefined();
		expect((await s.agentPatchsets()).patchsets).toEqual([]);
	});

	it("with replace it removes the split", async () => {
		const { ch } = await open();
		await setTwo(ch, pr.head());
		const error = await ch.set(empty(pr.head()), ai).catch((e) => e);
		expect(error).toBeInstanceOf(ChaptersRefusedError);
		expect(error.message).toContain("This replaces 2 chapters");
		expect((await ch.read()).split).not.toBeNull();
		const check = await ch.set(empty(pr.head(), { replace: true }), ai);
		expect(check.stored).toBe(true);
		expect((await ch.read()).split).toBeNull();
	});

	it("an author the writer refuses is refused before anything starts", async () => {
		const { s, ch } = await open();
		const before = crbRefs(s);
		// An ai author without its agent: the writer would refuse the event.
		const nameless = { kind: "ai" } as unknown as typeof ai;
		const dry = await ch.set(
			{
				head: pr.head(),
				overview: "",
				flow: [],
				chapters: twoChapters(),
				dryRun: true,
			},
			nameless,
		);
		expect(dry.stored).toBe(false);
		expect(dry.faults.join(" ")).toMatch(/can't be stored/);
		await expect(
			ch.set(
				{ head: pr.head(), overview: "", flow: [], chapters: twoChapters() },
				nameless,
			),
		).rejects.toBeInstanceOf(ChaptersRefusedError);
		expect(crbRefs(s)).toEqual(before);
		expect((await s.agentPatchsets()).patchsets).toEqual([]);
	});
});

describe("each write is checked on the tip it lands on", () => {
	it("two sets at once without replace: the second is refused", async () => {
		const { s, ch } = await open();
		const gate = gateAppends();
		try {
			const first = setTwo(ch, pr.head());
			await gate.first;
			const second = setTwo(ch, pr.head()).catch((e) => e);
			expect((await first).stored).toBe(true);
			const error = await second;
			expect(error).toBeInstanceOf(ChaptersRefusedError);
			expect(error.message).toContain("This replaces 2 chapters");
		} finally {
			gate.restore();
		}
		expect(
			(await typesOf(s)).filter((t) => t.startsWith("chapters-set")),
		).toHaveLength(1);
	});

	it("an arrange that deletes a chapter, racing a place into it: the place is refused", async () => {
		const { s, ch } = await open();
		await setTwo(ch, pr.head());
		const [one, two] = (await ch.read()).split?.chapters ?? [];
		const gate = gateAppends();
		try {
			const arranged = ch.arrange(
				{
					head: pr.head(),
					chapters: [{ id: one?.id }],
					delete: [two?.id ?? ""],
				},
				human,
			);
			await gate.first;
			const placed = ch
				.place(
					{
						head: pr.head(),
						moves: [
							{
								chapter: two?.id ?? "",
								files: [{ path: "bin.dat", whole: true }],
							},
						],
					},
					ai,
				)
				.catch((e) => e);
			await arranged;
			const error = await placed;
			expect(error).toBeInstanceOf(ChaptersRefusedError);
			expect(error.message).toContain("is not in the split");
		} finally {
			gate.restore();
		}
		expect(await typesOf(s)).not.toContain("rows-placed ai");
		expect((await ch.read()).split?.chapters.map((c) => c.id)).toEqual([
			one?.id,
		]);
	});

	it("a place that enters the store after a mark started the next patch set is refused, naming it", async () => {
		const { s, ch } = await open();
		await setTwo(ch, pr.head());
		const first = pr.head();
		const [one] = (await ch.read()).split?.chapters ?? [];
		const gate = gateAppends();
		let next = "";
		try {
			const placed = ch
				.place(
					{
						head: first,
						moves: [
							{
								chapter: one?.id ?? "",
								files: [{ path: "bin.dat", whole: true }],
							},
						],
					},
					ai,
				)
				.catch((e) => e);
			await gate.first;
			next = pr.moveHead({ "added.txt": "added\n" });
			await s.checkHead();
			const view = await s.viewHead(next);
			const added = view.files.find((f) => f.path === "added.txt");
			// The mark starts patch set 2; its carry's append lets the place in.
			const after = await s.setStates(view.revision, [
				{ key: added?.clusters[0]?.key ?? "", state: "reviewed" },
			]);
			expect(after.patchset).toBe(2);
			const error = await placed;
			expect(error).toBeInstanceOf(ChaptersHeadError);
			expect(error.now).toEqual({ commit: next, patchset: 2 });
		} finally {
			gate.restore();
		}
		expect(await typesOf(s)).not.toContain("rows-placed ai");
		expect((await typesOf(s)).at(-1)).toBe("chapters-carried auto");
	});
});

describe("a session that is behind", () => {
	it("refuses every write, naming the newest patch set, and still reads its own", async () => {
		const { s, ch } = await open();
		await setTwo(ch, pr.head());
		const first = pr.head();
		const [one] = (await ch.read()).split?.chapters ?? [];
		// Another crb on the clone starts patch set 2.
		const next = pr.moveHead({ "added.txt": "added\n" });
		await s.checkHead();
		const clone = repoOf(s);
		const snap2 = await buildSnapshot(clone, pr.mergeBase, next);
		await new ReviewService(new RefStore(clone)).ensurePatchset(
			s.id,
			slugOf(s),
			snap2,
			{
				since: 1,
				shape: "S1",
				baseBranch: "main",
				interdiff: "available",
				carried: [],
			},
		);
		const refs = crbRefs(s);
		const patchsets = (await s.agentPatchsets()).patchsets.length;
		// Naming either head, and as a dry run: the same refusal.
		for (const head of [first, next]) {
			for (const write of [
				() =>
					ch.place(
						{
							head,
							moves: [
								{
									chapter: one?.id ?? "",
									files: [{ path: "bin.dat", whole: true }],
								},
							],
						},
						ai,
					),
				() =>
					ch.place(
						{
							head,
							moves: [
								{
									chapter: one?.id ?? "",
									files: [{ path: "bin.dat", whole: true }],
								},
							],
							dryRun: true,
						},
						ai,
					),
				() => ch.editText({ head, chapter: one?.id ?? "", title: "T" }, ai),
				() => ch.arrange({ head, chapters: [{ id: one?.id }] }, ai),
				() => setTwo(ch, head, { replace: true }),
				() => setTwo(ch, head, { replace: true, dryRun: true }),
			]) {
				const error = await write().catch((e) => e);
				expect(error).toBeInstanceOf(ChaptersBehindError);
				expect(error).toBeInstanceOf(ChaptersRefusedError);
				expect(error).toMatchObject({ shown: 1, latest: 2 });
				expect(error.message).toBe(
					"This review shows patch set 1, which is read-only now: patch set 2 is the latest. Reload the review before changing its chapters.",
				);
			}
		}
		expect(crbRefs(s)).toEqual(refs);
		expect((await s.agentPatchsets()).patchsets).toHaveLength(patchsets);
		const read = await ch.read();
		expect(read.head).toMatchObject({ commit: first, patchset: 1 });
		expect(read.split?.chapters).toHaveLength(2);
	});
});

describe("chapters and marks", () => {
	/** Every line of a.txt reviewed but its second change crossed off, part of new.txt's. */
	async function marked(s: Session): Promise<ReviewView> {
		const view = await s.review();
		const a = view.files.find((f) => f.path === "a.txt");
		const changes: StateChange[] = [
			{ key: a?.clusters[0]?.key ?? "", state: "reviewed" },
			{ key: a?.clusters[1]?.key ?? "", state: "crossed-off", reason: "noise" },
		];
		return s.setStates(view.revision, changes);
	}

	it("chapters change no mark and no progress", async () => {
		const { s, ch } = await open();
		const before0 = marksOf(await s.review());
		await setTwo(ch, pr.head());
		expect(marksOf(await s.review())).toEqual(before0);
		await marked(s);
		// A reset: reviewed, then unreviewed again (an unreviewed line-marks).
		let view = await s.review();
		const n = view.files.find((f) => f.path === "new.txt");
		const key = n?.clusters[0]?.key ?? "";
		await s.setStates(view.revision, [{ key, state: "reviewed" }]);
		view = await s.setStates(view.revision, [{ key, state: "unreviewed" }]);
		const before = marksOf(view);
		const progress = (await s.coverage()).view.progress;
		const same = async () => {
			expect(marksOf(await s.review())).toEqual(before);
			expect((await s.coverage()).view.progress).toEqual(progress);
		};
		const [a, b] = (await ch.read()).split?.chapters ?? [];
		await ch.place(
			{
				head: pr.head(),
				moves: [
					{ chapter: a?.id ?? "", files: [{ path: "bin.dat", whole: true }] },
				],
			},
			ai,
		);
		await same();
		await ch.place(
			{
				head: pr.head(),
				moves: [{ chapter: null, files: [{ path: "a.txt", whole: true }] }],
			},
			human,
		);
		await same();
		await ch.editText(
			{ head: pr.head(), chapter: a?.id ?? "", intro: "x" },
			human,
		);
		await same();
		await ch.arrange(
			{ head: pr.head(), chapters: [{ id: b?.id }], delete: [a?.id ?? ""] },
			ai,
		);
		await same();
		await setTwo(ch, pr.head(), { replace: true });
		await same();
		// Forged: marks in the chapters ref.
		const refs = new RefStore(repoOf(s));
		const progressRef = progressRefOf(s);
		const chaptersRef = chaptersRefOf(s) ?? "";
		const stored = await refs.readEvents(progressRef);
		const marks = stored.filter(
			(e) => e.type === "line-marks" || e.type === "cluster-state",
		);
		expect(marks.length).toBeGreaterThan(0);
		// One that would change a state if it were read: new.txt is
		// unreviewed, this marks it reviewed.
		const forgedMark = newEvent(
			"line-marks",
			slugOf(s),
			{
				patchset: (await s.review()).revision,
				files: [
					{ path: "new.txt", marks: [{ state: "reviewed", new: [[1, 2]] }] },
				],
			},
			"human",
		);
		const forgedState = newEvent(
			"cluster-state",
			slugOf(s),
			{
				patchset: (await s.review()).revision,
				cluster: key,
				path: "new.txt",
				state: "reviewed",
			},
			"human",
		);
		await refs.appendEvents(
			chaptersRef,
			"forged",
			[forgedMark, forgedState],
			slugOf(s),
		);
		await same();
		expect((await ch.read()).split?.lines).toMatchObject({ placed: 5 });
		// Forged: a chapters-set in the progress ref carrying a real event's id.
		const reset = [...stored]
			.reverse()
			.find((e) => e.type === "line-marks" || e.type === "cluster-state");
		const started = [...stored]
			.reverse()
			.find((e) => e.type === "patchset-started");
		expect(reset).toBeDefined();
		expect(started).toBeDefined();
		const revision = (await s.review()).revision;
		for (const real of [reset, started] as CrbEvent[]) {
			for (const ts of [real.ts, real.ts - 1, real.ts + 1]) {
				const forged = {
					...newEvent(
						"chapters-set",
						slugOf(s),
						{
							patchset: revision,
							overview: "",
							flow: [],
							chapters: [
								{ id: "01jf0000000000000000000001", title: "F", intro: "" },
							],
							holds: [
								{
									chapter: "01jf0000000000000000000001",
									files: [{ path: "a.txt", old: [[0, 100]], new: [[1, 100]] }],
								},
							],
						},
						"human",
					),
					id: real.id,
					ts,
				} as CrbEvent;
				await refs.appendEvents(progressRef, "forged", [forged], slugOf(s));
				await same();
			}
		}
		expect((await s.agentPatchsets()).current).toBe(1);
		// The forged split in the progress ref is no split: the chapters ref's stays.
		expect((await ch.read()).split?.chapters.map((c) => c.title)).toEqual([
			"The change",
			"The rest",
		]);
		// The forged mark bites where marks are read: in the progress ref.
		await refs.appendEvents(progressRef, "forged", [forgedMark], slugOf(s));
		expect(marksOf(await s.review())).not.toEqual(before);
		// A carry among the writes: patch set 2 started with its carry held
		// back, then stored.
		const held = vi.spyOn(ch, "carried").mockResolvedValueOnce();
		const next = pr.moveHead({ "added.txt": "added\n" });
		await s.checkHead();
		const v2 = await s.viewHead(next);
		const added = v2.files.find((f) => f.path === "added.txt");
		await s.setStates(v2.revision, [
			{ key: added?.clusters[0]?.key ?? "", state: "reviewed" },
		]);
		held.mockRestore();
		const before2 = marksOf(await s.review());
		const progress2 = (await s.coverage()).view.progress;
		expect((await typesOf(s)).at(-1)).not.toBe("chapters-carried auto");
		await ch.carried();
		expect((await typesOf(s)).at(-1)).toBe("chapters-carried auto");
		expect(marksOf(await s.review())).toEqual(before2);
		expect((await s.coverage()).view.progress).toEqual(progress2);
	});

	it("the chapters' and Unplaced's lines, reviewed and crossed off add up to the progress read's", async () => {
		const { s, ch } = await open();
		await setTwo(ch, pr.head());
		await marked(s);
		// Part of a chapter: new.txt's line reviewed by line.
		const view = await s.review();
		const n = view.files.find((f) => f.path === "new.txt");
		await s.setStates(view.revision, [
			{
				key: n?.clusters[0]?.key ?? "",
				state: "unreviewed",
				reviewedLines: [[0, 1]],
			},
		]);
		// One chapter's rows back to Unplaced: the sums still hold.
		const [a] = (await ch.read()).split?.chapters ?? [];
		await ch.place(
			{
				head: pr.head(),
				moves: [{ chapter: null, files: [{ path: "a.txt", old: [[2, 2]] }] }],
			},
			ai,
		);
		void a;
		const split = (await ch.read()).split;
		const lines = (await s.coverage()).view.progress.lines;
		const sum = (split?.chapters ?? []).reduce(
			(m, c) => ({
				lines: m.lines + c.lines,
				reviewed: m.reviewed + c.reviewed,
				crossedOff: m.crossedOff + c.crossedOff,
			}),
			split?.unplacedLines ?? { lines: 0, reviewed: 0, crossedOff: 0 },
		);
		expect(sum).toEqual({
			lines: lines.total,
			reviewed: lines.reviewed,
			crossedOff: lines.crossedOff,
		});
		expect(split?.lines).toMatchObject({
			total: lines.total,
			reviewed: lines.reviewed,
			crossedOff: lines.crossedOff,
		});
		expect(lines).toMatchObject({ total: 5, crossedOff: 2 });
		expect(lines.reviewed).toBe(3);
		expect(split?.unplacedLines).toEqual({
			lines: 1,
			reviewed: 1,
			crossedOff: 0,
		});
	});
});

describe("the carry", () => {
	/** PS1 split in two; PS2 pushed with a new file, viewed, not yet a patch set. */
	async function pushed() {
		const { s, ch } = await open();
		await setTwo(ch, pr.head());
		const first = pr.head();
		const next = pr.moveHead({ "added.txt": "added\n" });
		await s.checkHead();
		const view = await s.viewHead(next);
		return { s, ch, first, next, view };
	}
	/** A mark on the viewed head: it starts patch set 2. */
	const markOn = async (s: Session, view: ReviewView) => {
		const added = view.files.find((f) => f.path === "added.txt");
		const after = await s.setStates(view.revision, [
			{ key: added?.clusters[0]?.key ?? "", state: "reviewed" },
		]);
		expect(after.patchset).toBe(2);
		return after;
	};
	it("a mark that starts patch set 2 stores the carry", async () => {
		const { s, ch, next, view } = await pushed();
		await markOn(s, view);
		expect((await typesOf(s)).at(-1)).toBe("chapters-carried auto");
		const read = await ch.read();
		expect(read.head).toEqual({ commit: next, patchset: 2 });
		expect(read.split?.computed).toBeUndefined();
		expect(read.split?.chapters.map((c) => c.files)).toEqual([
			[{ path: "a.txt", old: [[2, 2]], new: [[2, 2]], lines: 2 }],
			[
				{ path: "a.txt", old: [[26, 26]], new: [[26, 26]], lines: 2 },
				{ path: "new.txt", whole: true, test: true, lines: 1 },
			],
		]);
		expect(read.split?.unplaced.map((u) => u.path)).toEqual([
			"added.txt",
			"bin.dat",
		]);
	});

	it("the carry keeps each chapter's order, a cut file second in the later chapter", async () => {
		const { s, ch } = await open();
		await ch.set(
			{
				head: pr.head(),
				overview: "Two parts.",
				flow: [],
				chapters: [
					{
						title: "First",
						intro: "Line 2.",
						files: [{ path: "a.txt", old: [[1, 10]], new: [[1, 10]] }],
					},
					{
						title: "Second",
						intro: "The new file, then line 26.",
						files: [
							{ path: "new.txt", whole: true },
							{ path: "a.txt", rest: true },
						],
					},
				],
			},
			ai,
		);
		const order = async () =>
			((await ch.read()).split?.chapters ?? []).map((c) =>
				c.files.map((f) => f.path),
			);
		expect(await order()).toEqual([["a.txt"], ["new.txt", "a.txt"]]);
		const next = pr.moveHead({ "added.txt": "added\n" });
		await s.checkHead();
		await markOn(s, await s.viewHead(next));
		expect((await typesOf(s)).at(-1)).toBe("chapters-carried auto");
		expect(await order()).toEqual([["a.txt"], ["new.txt", "a.txt"]]);
	});

	it("a write on the earlier patch set's commit is refused, naming patch set 2", async () => {
		const { s, ch, first, next, view } = await pushed();
		await markOn(s, view);
		const [one] = (await ch.read()).split?.chapters ?? [];
		const tip = crbRefs(s)[chaptersRefOf(s) ?? ""];
		const error = await ch
			.editText({ head: first, chapter: one?.id ?? "", title: "Late" }, ai)
			.catch((e) => e);
		expect(error).toBeInstanceOf(ChaptersHeadError);
		expect(error.now).toEqual({ commit: next, patchset: 2 });
		expect(crbRefs(s)[chaptersRefOf(s) ?? ""]).toBe(tip);
	});

	it("a closed chapter gains no line through a push", async () => {
		const { s, ch } = await open();
		await ch.set(
			{
				head: pr.head(),
				overview: "",
				flow: [],
				chapters: [
					{
						title: "Closed",
						intro: "",
						closed: true,
						files: [{ path: "a.txt", whole: true }],
					},
					{
						title: "New",
						intro: "",
						files: [{ path: "new.txt", whole: true }],
					},
				],
			},
			ai,
		);
		// The push changes line 10 too: between a.txt's two kept changes.
		const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
		lines[1] = "line 2 changed";
		lines[9] = "line 10 pushed";
		lines[25] = "line 26 changed";
		const next = pr.moveHead({
			"a.txt": `${lines.join("\n")}\n`,
			"added.txt": "added\n",
		});
		await s.checkHead();
		await markOn(s, await s.viewHead(next));
		const read = await ch.read();
		expect(read.split?.computed).toBeUndefined();
		expect(read.split?.chapters[0]?.files).toEqual([
			{
				path: "a.txt",
				old: [
					[2, 2],
					[26, 26],
				],
				new: [
					[2, 2],
					[26, 26],
				],
				lines: 4,
			},
		]);
		expect(read.split?.unplaced.find((u) => u.path === "a.txt")).toEqual({
			path: "a.txt",
			old: [[10, 10]],
			new: [[10, 10]],
			lines: 2,
		});
	});

	it("a verdict that starts patch set 2 stores the carry", async () => {
		const { s, next } = await pushed();
		await s.submitVerdict({
			clientId: "v1",
			event: "APPROVE",
			commit: next,
			attemptedAt: new Date().toISOString(),
			retry: false,
		});
		expect(s.info()).toMatchObject({ patchset: 2, snapshotHead: next });
		expect((await typesOf(s)).at(-1)).toBe("chapters-carried auto");
	});

	it("a mark refused after its start landed still stores the carry", async () => {
		const { s, view } = await pushed();
		const record = vi
			.spyOn(ReviewService.prototype, "recordStates")
			.mockImplementationOnce(async function (
				this: ReviewService,
				reviewId,
				slug,
				snapshot,
				_changes,
				start,
			) {
				if (!start) throw new Error("no start");
				await this.ensurePatchset(reviewId, slug, snapshot, start);
				throw new Error("refused after the start");
			});
		try {
			const added = view.files.find((f) => f.path === "added.txt");
			await expect(
				s.setStates(view.revision, [
					{ key: added?.clusters[0]?.key ?? "", state: "reviewed" },
				]),
			).rejects.toThrow("refused after the start");
		} finally {
			record.mockRestore();
		}
		expect(s.info().patchset).toBe(2);
		expect((await typesOf(s)).at(-1)).toBe("chapters-carried auto");
	});

	it("a patch set start with no split writes nothing", async () => {
		const { s } = await open();
		const first = await s.review();
		await s.setStates(first.revision, [
			{ key: first.files[0]?.clusters[0]?.key ?? "", state: "reviewed" },
		]);
		const next = pr.moveHead({ "added.txt": "added\n" });
		await s.checkHead();
		await markOn(s, await s.viewHead(next));
		expect(chaptersRefOf(s)).toBeUndefined();
	});

	it("a patch set with no chapters event reads the computed carry, and the read writes nothing", async () => {
		const { s, ch, view } = await pushed();
		// A start that misses the call (another machine's, a crash between
		// the two writes): patch set 2 has no chapters event.
		ch.carried = async () => {};
		await markOn(s, view);
		const tips = crbRefs(s);
		const read = await ch.read();
		expect(crbRefs(s)).toEqual(tips);
		expect(read.head.patchset).toBe(2);
		expect(read.split?.computed).toBe(true);
		expect(read.split?.chapters[0]?.files).toEqual([
			{ path: "a.txt", old: [[2, 2]], new: [[2, 2]], lines: 2 },
		]);
		expect(read.split?.unplaced.map((u) => u.path)).toEqual([
			"added.txt",
			"bin.dat",
		]);
	});

	it("the first write on it stores the carry first", async () => {
		const { s, ch, next, view } = await pushed();
		ch.carried = async () => {};
		await markOn(s, view);
		const computed = await ch.read();
		const [one] = computed.split?.chapters ?? [];
		const before = await typesOf(s);
		await ch.place(
			{
				head: next,
				moves: [
					{
						chapter: one?.id ?? "",
						files: [{ path: "added.txt", whole: true }],
					},
				],
			},
			ai,
		);
		const after = await typesOf(s);
		expect(after.slice(before.length)).toEqual([
			"chapters-carried auto",
			"rows-placed ai",
		]);
		// In one commit.
		const message = git(
			repoOf(s),
			"log",
			"-1",
			"--format=%B",
			chaptersRefOf(s) ?? "",
		);
		expect(
			message.match(/"type":"chapters-carried"|"type":"rows-placed"/g),
		).toEqual(['"type":"chapters-carried"', '"type":"rows-placed"']);
		// The stored carry is the computed one.
		const stored = await ch.read();
		expect(stored.split?.computed).toBeUndefined();
		expect(stored.split?.chapters[0]?.files).toEqual([
			...(computed.split?.chapters[0]?.files ?? []),
			{ path: "added.txt", whole: true, lines: 1 },
		]);
		expect(stored.split?.chapters[1]).toEqual(computed.split?.chapters[1]);
		expect(stored.split?.unplaced.map((u) => u.path)).toEqual(["bin.dat"]);
	});

	it("a carry that fails doesn't fail the mark", async () => {
		const { s, ch, view } = await pushed();
		const append = vi
			.spyOn(ChaptersStore.prototype, "append")
			.mockRejectedValueOnce(new Error("disk full"));
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			await markOn(s, view);
			expect(warn).toHaveBeenCalledWith(expect.stringContaining("disk full"));
		} finally {
			append.mockRestore();
			warn.mockRestore();
		}
		expect((await typesOf(s)).at(-1)).not.toBe("chapters-carried auto");
		expect((await ch.read()).split?.computed).toBe(true);
	});

	it("a carry that fails logs one line, its cause's too", async () => {
		const { s, view } = await pushed();
		const append = vi
			.spyOn(ChaptersStore.prototype, "append")
			.mockRejectedValueOnce(
				new Error("git failed\nfatal: one\nfatal: two", {
					cause: new Error("stderr:\nline a\nline b"),
				}),
			);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			await markOn(s, view);
			const line = warn.mock.calls
				.map((c) => String(c[0]))
				.find((m) => m.includes("weren't carried"));
			expect(line).toContain("git failed fatal: one fatal: two");
			expect(line).toContain("stderr: line a line b");
			expect(line).not.toMatch(/\n/);
		} finally {
			append.mockRestore();
			warn.mockRestore();
		}
	});

	it("texts keep who wrote them and on which patch set", async () => {
		const { s, ch } = await open();
		await setTwo(ch, pr.head());
		const [one] = (await ch.read()).split?.chapters ?? [];
		await ch.editText(
			{ head: pr.head(), chapter: one?.id ?? "", title: "Mine" },
			human,
		);
		const next = pr.moveHead({ "added.txt": "added\n" });
		await s.checkHead();
		await markOn(s, await s.viewHead(next));
		const read = await ch.read();
		expect(read.head.patchset).toBe(2);
		const c = read.split?.chapters[0];
		expect(c?.title).toBe("Mine");
		expect(c?.titleBy).toMatchObject({ by: "human", patchset: 1 });
		expect(c?.introBy).toMatchObject({ by: "ai", agent, patchset: 1 });
		expect(read.split?.patchset).toBe(1);
	});
});

describe("compaction", () => {
	it("compacting the review leaves the split as it reads, and the next write lands after it", async () => {
		const { s, ch } = await open();
		await setTwo(ch, pr.head());
		const [one] = (await ch.read()).split?.chapters ?? [];
		await ch.place(
			{
				head: pr.head(),
				moves: [
					{ chapter: one?.id ?? "", files: [{ path: "bin.dat", whole: true }] },
				],
			},
			ai,
		);
		const next = pr.moveHead({ "added.txt": "added\n" });
		await s.checkHead();
		const view = await s.viewHead(next);
		const added = view.files.find((f) => f.path === "added.txt");
		await s.setStates(view.revision, [
			{ key: added?.clusters[0]?.key ?? "", state: "reviewed" },
		]);
		expect((await typesOf(s)).at(-1)).toBe("chapters-carried auto");
		const before = await ch.read();
		const ref = chaptersRefOf(s) ?? "";
		const result = await compactReview(
			new RefStore(repoOf(s)),
			s.id,
			slugOf(s),
		);
		expect(result.compacted.map((c) => c.ref)).toContain(ref);
		expect(git(repoOf(s), "rev-list", "--count", ref)).toBe("1");
		expect(await ch.read()).toEqual(before);
		// The next write lands, stamped after the compacted events.
		await ch.editText(
			{ head: next, chapter: one?.id ?? "", title: "After" },
			human,
		);
		const events = await new RefStore(repoOf(s)).readEvents(ref);
		const marker = events.find((e) => e.type === "compacted");
		const last = events.at(-1);
		expect(last?.type).toBe("chapter-text");
		expect(last?.ts).toBeGreaterThan(marker?.ts ?? Number.POSITIVE_INFINITY);
		expect(Math.max(...events.slice(0, -1).map((e) => e.ts))).toBeLessThan(
			last?.ts ?? 0,
		);
		const read = await ch.read();
		expect(read.split?.chapters[0]).toMatchObject({
			title: "After",
			titleBy: { by: "human", patchset: 2 },
		});
		expect(read.split?.chapters.map((c) => c.files)).toEqual(
			before.split?.chapters.map((c) => c.files),
		);
	});
});

describe("the page's read", () => {
	/** A nested split: 1 "The change" (a.txt's first change), 2 "Two parts" with 2.1 (line 26) and 2.2 (new.txt, test). */
	const nested = (ch: ReviewChapters) =>
		ch.set(
			{
				head: pr.head(),
				overview: "Read it **so**.",
				flow: [{ step: "Change", chapter: "1" }],
				chapters: [
					twoChapters()[0] as ChapterInput,
					{
						title: "Two parts",
						intro: "Both.",
						chapters: [
							{
								title: "Line 26",
								intro: "",
								files: [{ path: "a.txt", old: [[20, 30]], new: [[20, 30]] }],
							},
							{
								title: "New",
								intro: "A file.",
								files: [{ path: "new.txt", whole: true, test: true }],
							},
						],
					},
				],
			},
			ai,
		);
	/** PS1 split in two; PS2 pushed with a new file, viewed, not yet a patch set. */
	async function pushed() {
		const { s, ch } = await open();
		await setTwo(ch, pr.head());
		const next = pr.moveHead({ "added.txt": "added\n" });
		await s.checkHead();
		const view = await s.viewHead(next);
		return { s, ch, next, view };
	}
	const markOn = async (s: Session, view: ReviewView) => {
		const added = view.files.find((f) => f.path === "added.txt");
		const after = await s.setStates(view.revision, [
			{ key: added?.clusters[0]?.key ?? "", state: "reviewed" },
		]);
		expect(after.patchset).toBe(2);
	};
	const holdsOf = (page: Awaited<ReturnType<ReviewChapters["page"]>>) =>
		page?.chapters.map((c) => c.files);

	it("of a review with no ref: null, has() false, and no ref is created", async () => {
		const { s, ch } = await open();
		expect(await ch.page()).toBeNull();
		// A first-review head with no patch set, named as the page names it.
		expect(await ch.page({ head: pr.head() })).toBeNull();
		expect(await ch.has()).toBe(false);
		expect(await ch.info()).toEqual({ rev: "", split: false });
		expect(chaptersRefOf(s)).toBeUndefined();
	});

	it("of a split: chapters in order with numbers, subchapters nested, each text's author and patch set, holds half-open", async () => {
		const { s, ch } = await open();
		await nested(ch);
		const tips = crbRefs(s);
		const page = await ch.page();
		expect(crbRefs(s)).toEqual(tips);
		const review = await s.review();
		expect(page).toMatchObject({
			revision: review.revision,
			patchset: 1,
			by: "ai",
			madeOn: 1,
			overview: { text: "Read it **so**.", by: "ai", patchset: 1 },
			corrections: 0,
		});
		expect(typeof page?.at).toBe("number");
		const [one, two] = page?.chapters ?? [];
		expect(page?.flow).toEqual([{ step: "Change", chapter: one?.id }]);
		expect(page?.chapters.map((c) => [c.number, c.title])).toEqual([
			["1", "The change"],
			["2", "Two parts"],
		]);
		expect(one).toMatchObject({
			intro: { text: "Line 2.", by: "ai", patchset: 1 },
			files: [{ path: "a.txt", old: [[2, 3]], new: [[2, 3]] }],
		});
		expect(one?.chapters).toBeUndefined();
		// A parent holds no row; its subchapters do.
		expect(two?.files).toEqual([]);
		expect(
			two?.chapters?.map((c) => [c.number, c.title, c.intro.text, c.files]),
		).toEqual([
			[
				"2.1",
				"Line 26",
				"",
				[{ path: "a.txt", old: [[26, 27]], new: [[26, 27]] }],
			],
			[
				"2.2",
				"New",
				"A file.",
				[{ path: "new.txt", new: [[1, 2]], test: true }],
			],
		]);
		expect(await ch.has()).toBe(true);
		expect(await ch.info()).toEqual({
			rev: tips[chaptersRefOf(s) ?? ""],
			split: true,
		});
		// The patch set named: the same.
		expect(await ch.page({ patchset: 1 })).toEqual(page);
		expect(await ch.page({ head: pr.head() })).toEqual(page);
	});

	it("an earlier patch set's split after a push is what it was when that patch set ended", async () => {
		const { s, ch, next, view } = await pushed();
		await markOn(s, view);
		const before = await ch.page({ patchset: 1 });
		const [one] = before?.chapters ?? [];
		await ch.editText(
			{ head: next, chapter: one?.id ?? "", title: "Later" },
			human,
		);
		expect((await ch.page())?.chapters[0]?.title).toBe("Later");
		const first = await ch.page({ patchset: 1 });
		expect(first).toEqual(before);
		expect(first?.chapters[0]?.title).toBe("The change");
		expect(first?.patchset).toBe(1);
		// Its holds are its own rows: no added.txt, which PS1 hasn't.
		expect(
			holdsOf(first)
				?.flat()
				.map((h) => h.path),
		).toEqual(["a.txt", "a.txt", "new.txt"]);
		expect(await ch.page({ patchset: 9 }).catch((e) => e)).toBeInstanceOf(
			RangeError,
		);
	});

	it("a pushed head that is no patch set yet: the carry, computed, with patchset null and nothing written", async () => {
		const { s, ch, next, view } = await pushed();
		const tips = crbRefs(s);
		expect(await ch.has({ head: next })).toBe(true);
		const page = await ch.page({ head: next });
		expect(crbRefs(s)).toEqual(tips);
		expect(s.info().patchset).toBe(1);
		expect(page).toMatchObject({
			revision: view.revision,
			patchset: null,
			madeOn: 1,
		});
		expect(holdsOf(page)).toEqual([
			[{ path: "a.txt", old: [[2, 3]], new: [[2, 3]] }],
			[
				{ path: "a.txt", old: [[26, 27]], new: [[26, 27]] },
				{ path: "new.txt", new: [[1, 2]], test: true },
			],
		]);
		// The review's own head is still patch set 1's split.
		expect((await ch.page())?.patchset).toBe(1);
		// Once a mark started its patch set: the same holds, stored.
		await markOn(s, view);
		expect((await typesOf(s)).at(-1)).toBe("chapters-carried auto");
		const stored = await ch.page();
		expect(stored).toMatchObject({ revision: view.revision, patchset: 2 });
		expect(holdsOf(stored)).toEqual(holdsOf(page));
		expect(await ch.page({ head: next })).toEqual(stored);
	});

	/** a.txt as the base has it, with these 1-based lines changed as the PR changes them. */
	const aWith = (...changed: number[]) =>
		`${Array.from({ length: 30 }, (_, i) =>
			changed.includes(i + 1) ? `line ${i + 1} changed` : `line ${i + 1}`,
		).join("\n")}\n`;
	/** Starts the viewed head's patch set with a mark on a.txt's first cluster. */
	const startOn = async (s: Session, view: ReviewView) => {
		const a = view.files.find((f) => f.path === "a.txt");
		const after = await s.setStates(view.revision, [
			{ key: a?.clusters[0]?.key ?? "", state: "reviewed" },
		]);
		expect(after.patchset).toBe(2);
	};
	const emptiedOf = (page: Awaited<ReturnType<ReviewChapters["page"]>>) =>
		page?.chapters.map((c) => [
			c.title,
			c.emptied ?? false,
			...(c.chapters ?? []).map((sub) => [sub.title, sub.emptied ?? false]),
		]);

	it("a chapter the push emptied reads emptied (carried, stored, by patch set); one that keeps a row, one written empty and PS1 never do (CAR-538)", async () => {
		const { s, ch } = await open();
		await setTwo(ch, pr.head(), {
			chapters: [
				...twoChapters(),
				{ title: "Empty", intro: "Nothing yet.", files: [] },
			],
		});
		const ps1 = await ch.page();
		expect(emptiedOf(ps1)).toEqual([
			["The change", false],
			["The rest", false],
			["Empty", false],
		]);
		// The push takes line 2 back: chapter 1 loses its only row.
		const next = pr.moveHead({ "a.txt": aWith(26) });
		await s.checkHead();
		const view = await s.viewHead(next);
		const carried = await ch.page({ head: next });
		expect(emptiedOf(carried)).toEqual([
			["The change", true],
			["The rest", false],
			["Empty", false],
		]);
		// Emptied is a flag on an empty chapter, never on one with a row.
		expect(carried?.chapters[0]?.files).toEqual([]);
		expect(carried?.chapters[1]?.files.length).toBeGreaterThan(0);
		await startOn(s, view);
		const tips = crbRefs(s);
		const stored = await ch.page();
		expect(crbRefs(s)).toEqual(tips);
		expect(stored?.patchset).toBe(2);
		expect(emptiedOf(stored)).toEqual(emptiedOf(carried));
		expect(await ch.page({ patchset: 2 })).toEqual(stored);
		expect(await ch.page({ head: next })).toEqual(stored);
		// PS1 as it ended: nothing emptied.
		expect(await ch.page({ patchset: 1 })).toEqual(ps1);
	});

	it("a second read past PS1 with nothing changed reads the previous patch set's rows no more; a chapters write or a new patch set reads them again (CAR-539)", async () => {
		const { s, ch } = await open();
		await setTwo(ch, pr.head());
		const ps1 = pr.head();
		const next = pr.moveHead({ "a.txt": aWith(26) });
		await s.checkHead();
		const view = await s.viewHead(next);
		await startOn(s, view);
		const source = (ch as unknown as { source: ChaptersSource }).source;
		const rows = vi.spyOn(source, "rows");
		/** source.rows calls for PS1 (the previous patch set) since the last look. */
		const prevReads = () => {
			const n = rows.mock.calls.filter(([r]) => r.head === ps1).length;
			rows.mockClear();
			return n;
		};
		const first = await ch.page();
		expect(prevReads()).toBeGreaterThan(0);
		expect(await ch.page()).toEqual(first);
		expect(prevReads()).toBe(0);
		// The same pair read for the patch set by number: nothing again.
		expect(await ch.page({ patchset: 2 })).toEqual(first);
		expect(prevReads()).toBe(0);
		// A chapters write moves the ref's tip: read again.
		const chapters = first?.chapters ?? [];
		await ch.arrange(
			{
				head: next,
				chapters: [
					{ id: chapters[0]?.id },
					{ id: chapters[1]?.id, title: "Renamed" },
				],
			},
			ai,
		);
		const edited = await ch.page();
		expect(edited?.chapters[1]?.title).toBe("Renamed");
		expect(prevReads()).toBeGreaterThan(0);
		await ch.page();
		expect(prevReads()).toBe(0);
		// A new patch set: its pair (PS2, PS3) is read, and PS1's no more.
		const third = pr.moveHead({ "a.txt": aWith(2, 26) });
		await s.checkHead();
		const v3 = await s.viewHead(third);
		const marked = await s.setStates(v3.revision, [
			{
				key: v3.files.find((f) => f.path === "a.txt")?.clusters[0]?.key ?? "",
				state: "reviewed",
			},
		]);
		expect(marked.patchset).toBe(3);
		const ps2 = next;
		await ch.page();
		expect(
			rows.mock.calls.filter(([r]) => r.head === ps2).length,
		).toBeGreaterThan(0);
		rows.mockClear();
		await ch.page();
		expect(rows.mock.calls.filter(([r]) => r.head === ps2).length).toBe(0);
	});

	it("a carried chapter the agent empties on the new patch set is not emptied: the push didn't do it (CAR-538)", async () => {
		const { s, ch } = await open();
		await setTwo(ch, pr.head());
		// The push keeps both of a.txt's changes and adds a file.
		const next = pr.moveHead({ "a.txt": aWith(2, 26), "b.txt": "b\n" });
		await s.checkHead();
		const view = await s.viewHead(next);
		await startOn(s, view);
		const [one, rest] = (await ch.page())?.chapters ?? [];
		expect(one?.files.length).toBeGreaterThan(0);
		await ch.place(
			{
				head: next,
				moves: [
					{
						chapter: rest?.id ?? "",
						files: [{ path: "a.txt", old: [[1, 10]], new: [[1, 10]] }],
					},
				],
			},
			ai,
		);
		const stored = await ch.page();
		expect(stored?.chapters[0]?.files).toEqual([]);
		expect(emptiedOf(stored)).toEqual([
			["The change", false],
			["The rest", false],
		]);
		expect(await ch.page({ patchset: 2 })).toEqual(stored);
		expect(await ch.page({ head: next })).toEqual(stored);
	});

	it("a chapter the push emptied and the agent refilled is not emptied (CAR-538)", async () => {
		const { s, ch } = await open();
		await setTwo(ch, pr.head());
		// The push takes line 2 back: chapter 1 loses its only row.
		const next = pr.moveHead({ "a.txt": aWith(26) });
		await s.checkHead();
		const view = await s.viewHead(next);
		await startOn(s, view);
		const before = await ch.page();
		expect(emptiedOf(before)).toEqual([
			["The change", true],
			["The rest", false],
		]);
		await ch.place(
			{
				head: next,
				moves: [
					{
						chapter: before?.chapters[0]?.id ?? "",
						files: [{ path: "a.txt", old: [[20, 30]], new: [[20, 30]] }],
					},
				],
			},
			ai,
		);
		const stored = await ch.page();
		expect(stored?.chapters[0]?.files.length).toBeGreaterThan(0);
		expect(emptiedOf(stored)).toEqual([
			["The change", false],
			["The rest", false],
		]);
		expect(await ch.page({ patchset: 2 })).toEqual(stored);
		expect(await ch.page({ head: next })).toEqual(stored);
	});

	it("a parent whose leaves the push emptied: the leaves say it, the parent doesn't (CAR-538)", async () => {
		const { s, ch } = await open();
		await nested(ch);
		const next = pr.moveHead({ "a.txt": aWith(2), "new.txt": null });
		await s.checkHead();
		const view = await s.viewHead(next);
		const want = [
			["The change", false],
			["Two parts", false, ["Line 26", true], ["New", true]],
		];
		expect(emptiedOf(await ch.page({ head: next }))).toEqual(want);
		await startOn(s, view);
		expect(emptiedOf(await ch.page())).toEqual(want);
		expect(emptiedOf(await ch.page({ patchset: 2 }))).toEqual(want);
	});

	it("the review's reads say whether their snapshot has a split", async () => {
		const { s, ch } = await open();
		expect((await s.review()).chapters).toEqual({ rev: "", split: false });
		await setTwo(ch, pr.head());
		const tip = crbRefs(s)[chaptersRefOf(s) ?? ""];
		expect((await s.review()).chapters).toEqual({ rev: tip, split: true });
		expect((await s.reviewAt(1)).chapters).toEqual({ rev: tip, split: true });
		const first = pr.head();
		const next = pr.moveHead({ "added.txt": "added\n" });
		await s.checkHead();
		// A viewed head that is no patch set: the carry gives it one.
		expect((await s.viewHead(next)).chapters).toEqual({
			rev: tip,
			split: true,
		});
		// Removed: none.
		await ch.set(
			{ head: first, overview: "", flow: [], chapters: [], replace: true },
			ai,
		);
		expect((await s.review()).chapters?.split).toBe(false);
	});
});

describe("the review's answers say whether their snapshot has a split", () => {
	/** PS1 split in two; PS2 pushed with a new file, viewed, not yet a patch set. */
	async function pushed() {
		const { s, ch } = await open();
		await setTwo(ch, pr.head());
		const first = pr.head();
		const next = pr.moveHead({ "added.txt": "added\n" });
		await s.checkHead();
		const view = await s.viewHead(next);
		return { s, ch, first, next, view };
	}
	const addedKey = (view: ReviewView) =>
		view.files.find((f) => f.path === "added.txt")?.clusters[0]?.key ?? "";

	it("a mark's and a layout edit's answers carry what the review read after them says", async () => {
		const { s, ch } = await open();
		await setTwo(ch, pr.head());
		const view = await s.review();
		const key = view.files[0]?.clusters[0]?.key ?? "";
		const marked = await s.setStates(view.revision, [
			{ key, state: "reviewed" },
		]);
		expect(marked.chapters).toMatchObject({ split: true });
		expect(marked.chapters).toEqual((await s.review()).chapters);
		const file = s.snapshot().files.find((f) => f.path === "a.txt");
		const row = file && orderedRows(file.clusters).rows[0];
		if (!row) throw new Error("no a.txt row");
		const edited = await s.editLayout(
			view.revision,
			"a.txt",
			{ op: "split", from: row, to: row },
			{ by: "human" },
		);
		expect(edited.chapters).toMatchObject({ split: true });
		expect(edited.chapters).toEqual((await s.review()).chapters);
	});

	it("the mark that starts patch set 2 answers after the carry is stored: its rev is the next read's", async () => {
		const { s, view } = await pushed();
		const before = crbRefs(s)[chaptersRefOf(s) ?? ""];
		const marked = await s.setStates(view.revision, [
			{ key: addedKey(view), state: "reviewed" },
		]);
		expect(marked.patchset).toBe(2);
		expect((await typesOf(s)).at(-1)).toBe("chapters-carried auto");
		const tip = crbRefs(s)[chaptersRefOf(s) ?? ""];
		expect(tip).not.toBe(before);
		expect(marked.chapters).toEqual({ rev: tip, split: true });
		expect((await s.review()).chapters).toEqual(marked.chapters);
	});

	it("after a removal on patch set 2, each read says its own snapshot's", async () => {
		const { s, ch, first, next, view } = await pushed();
		await s.setStates(view.revision, [
			{ key: addedKey(view), state: "reviewed" },
		]);
		await ch.set(
			{ head: next, overview: "", flow: [], chapters: [], replace: true },
			ai,
		);
		expect((await s.review()).chapters?.split).toBe(false);
		expect((await s.reviewAt(1)).chapters?.split).toBe(true);
		expect((await s.reviewAt(2)).chapters?.split).toBe(false);
		expect((await s.viewHead(first)).chapters?.split).toBe(true);
		expect((await s.viewHead(next)).chapters?.split).toBe(false);
	});

	it("a review read that a start and a removal pass answers the snapshot it began on", async () => {
		const { s, ch, next, view } = await pushed();
		// The first read of the ref (the review read's) waits until let go.
		const read = ChaptersStore.prototype.read;
		let arrived = () => {};
		const reached = new Promise<void>((r) => {
			arrived = r;
		});
		let release = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		let calls = 0;
		const spy = vi
			.spyOn(ChaptersStore.prototype, "read")
			.mockImplementation(function (this: ChaptersStore) {
				calls++;
				if (calls === 1) {
					arrived();
					return gate.then(() => read.call(this));
				}
				return read.call(this);
			});
		try {
			const pending = s.review();
			await reached;
			await s.setStates(view.revision, [
				{ key: addedKey(view), state: "reviewed" },
			]);
			await ch.set(
				{ head: next, overview: "", flow: [], chapters: [], replace: true },
				ai,
			);
			release();
			const answer = await pending;
			expect(answer.patchset).toBe(1);
			expect(answer.chapters?.split).toBe(true);
		} finally {
			spy.mockRestore();
		}
		expect((await s.review()).chapters?.split).toBe(false);
	});

	it("says the agent is splitting while its turn is a chapters turn", async () => {
		const { s, ch } = await open();
		await setTwo(ch, pr.head());
		const agent = s.agent;
		if (!agent) throw new Error("no agent");
		expect((await s.review()).chapters?.splitting).toBeUndefined();
		const splitting = vi.spyOn(agent, "splitting").mockReturnValue(true);
		try {
			expect((await s.review()).chapters).toMatchObject({
				split: true,
				splitting: true,
			});
			expect((await s.reviewAt(1)).chapters?.splitting).toBe(true);
		} finally {
			splitting.mockRestore();
		}
	});

	it("viewHead runs the processes it runs without a chapters ref", async () => {
		const { s, ch } = await open();
		const head = pr.head();
		const count = async (run: () => Promise<unknown>) => {
			const spawns = countSpawns();
			try {
				await run();
			} finally {
				spawns.stop();
			}
			return spawns.shapes;
		};
		await s.viewHead(head);
		const without = await count(() => s.viewHead(head));
		await setTwo(ch, head);
		// The first read after a write reads the ref's new events once.
		await s.viewHead(head);
		expect(await count(() => s.viewHead(head))).toEqual(without);
		expect(without).toEqual(["git merge-base"]);
		// A pushed head, warm: the same one process.
		const next = pr.moveHead({ "added.txt": "added\n" });
		await s.checkHead();
		await s.viewHead(next);
		expect(await count(() => s.viewHead(next))).toEqual(without);
	});

	it("a write's answer on a review with no chapters ref runs no process for it", async () => {
		const { s } = await open();
		const view = await s.review();
		const key = view.files[0]?.clusters[0]?.key ?? "";
		const mark = (state: "reviewed" | "unreviewed") => async () => {
			const spawns = countSpawns();
			try {
				await s.setStates(view.revision, [{ key, state }]);
			} finally {
				spawns.stop();
			}
			return spawns.shapes;
		};
		// Patch set 1 started; then two marks, the second with the chapters
		// read stubbed out: the same processes.
		await mark("reviewed")();
		const withInfo = await mark("unreviewed")();
		const info = vi
			.spyOn(ReviewChapters.prototype, "info")
			.mockResolvedValue({ rev: "", split: false });
		let without: string[];
		try {
			without = await mark("reviewed")();
		} finally {
			info.mockRestore();
		}
		expect(withInfo).toEqual(without);
		expect(chaptersRefOf(s)).toBeUndefined();
	});
});
