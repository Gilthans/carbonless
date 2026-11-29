import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Session } from "../src/server/session";
import {
	prView,
	reviewThread,
	type Scenario,
	threadComment,
} from "../test/fake-gh/scenario";
import { GIT_TEST_TIMEOUTS } from "../test/git-fixture";
import { createPrFixture, type PrFixture } from "../test/pr-fixture";
import {
	compareThread,
	compareThreads,
	githubCell,
	main,
	placedInto,
	placementAgreement,
	placementCell,
	placementKind,
	renderMarkdown,
} from "./compare-threads";

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

/** a.txt's two changes (pr-fixture.ts): line 2 and line 26. */
const HUNK_2 = "@@ -1,2 +1,2 @@\n line 1\n-line 2\n+line 2 changed";
const HUNK_26 =
	"@@ -23,4 +23,4 @@\n line 23\n line 24\n line 25\n-line 26\n+line 26 changed";

describe("compare-threads", () => {
	let pr: PrFixture;
	let out: string;

	/** One thread per kind of anchor: right, left, a range, a file comment. */
	const scenario = (over: Partial<Scenario> = {}) => {
		const head = pr.head();
		const on = (i: number, diffHunk: string) => [
			threadComment({
				login: "rev1",
				text: `Thread ${i}`,
				commit: head,
				createdAt: `2099-01-0${i + 1}T09:00:00Z`,
				diffHunk,
			}),
			threadComment({
				login: "octo-author",
				text: "Reply",
				createdAt: `2099-01-0${i + 1}T10:00:00Z`,
			}),
		];
		pr.scenario({
			prs: {
				12: {
					view: prView({ headRefOid: head, baseRefName: "main" }),
					graphql: {
						// The comments' dates are after the clone's commits: their base is known.
						commits: [
							{ commit: { oid: head, committedDate: "2099-01-01T00:00:00Z" } },
						],
						reviewThreads: [
							reviewThread({ path: "a.txt", line: 2 }, on(0, HUNK_2)),
							reviewThread(
								{ path: "a.txt", line: 2, diffSide: "LEFT" },
								on(1, "@@ -1,2 +1,2 @@\n line 1\n-line 2"),
							),
							reviewThread(
								{
									path: "a.txt",
									line: 26,
									originalStartLine: 25,
									startDiffSide: "RIGHT",
								},
								on(2, HUNK_26),
							),
							reviewThread(
								{
									path: "new.txt",
									subjectType: "FILE",
									line: null,
									originalLine: null,
								},
								on(3, ""),
							),
						],
					},
				},
			},
			...over,
		});
	};

	beforeEach(() => {
		pr = createPrFixture();
		out = mkdtempSync(join(tmpdir(), "crb-compare-"));
	});
	afterEach(async () => {
		await pr.cleanup();
		rmSync(out, { recursive: true, force: true });
	});

	it("finds every thread matching GitHub, and main exits 0", async () => {
		scenario();
		const c = await compareThreads(pr.arg);
		expect(c.threads.map((t) => [t.github, t.match, t.causes])).toEqual([
			["file", true, []],
			["RIGHT 25-26", true, []],
			["LEFT 2", true, []],
			["RIGHT 2", true, []],
		]);
		expect(c.counts).toMatchObject({
			total: 4,
			matching: 4,
			mismatches: 0,
			fileComments: 1,
			clone: 3,
			snapshotSame: 3,
		});

		const xdg = process.env.XDG_CACHE_HOME;
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const err = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			expect(await main([pr.arg, "--out", out])).toBe(0);
		} finally {
			log.mockRestore();
			err.mockRestore();
		}
		expect(readFileSync(join(out, "compare.md"), "utf8")).toContain(
			"4/4 match, 0 mismatches",
		);
		expect(JSON.parse(readFileSync(join(out, "compare.json"), "utf8"))).toEqual(
			JSON.parse(JSON.stringify(c)),
		);
		// Its own cache under --out, never the reviewer's.
		expect(existsSync(join(out, "xdg", "carbonless"))).toBe(true);
		// ...set for the run only.
		expect(process.env.XDG_CACHE_HOME).toBe(xdg);
		// Read-only on GitHub: REST reads only.
		expect(pr.ghLog()).toContain("api repos/acme/widget/pulls/12/comments");
		expect(pr.ghLog()).not.toMatch(/\s(-X|--method)\s|\bmutation\b/);
	});

	it("reports GitHub's range off by one as a mismatch, and main exits 1", async () => {
		// Thread 0's opener: GitHub's line one below what the hunk ends at.
		scenario({ restEdits: { "C12-0": { original_line: 3, line: 3 } } });
		const c = await compareThreads(pr.arg);
		const off = c.threads.find((t) => t.id === "T12-0");
		expect(off).toMatchObject({
			github: "RIGHT 3",
			ours: "RIGHT 2 (1 marked)",
		});
		expect(off?.match).toBe(false);
		expect(off?.causes).toContain("end line");
		expect(c.counts).toMatchObject({ total: 4, matching: 3, mismatches: 1 });

		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const err = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			expect(await main([pr.arg, "--out", out])).toBe(1);
		} finally {
			log.mockRestore();
			err.mockRestore();
		}
		expect(readFileSync(join(out, "compare.md"), "utf8")).toMatch(
			/\| RIGHT 3 \| RIGHT 2 \(1 marked\) \| clone \| same \| NO \| end line/,
		);
	});

	it("reports a thread not served only if a second read misses it too", async () => {
		scenario();
		const real = Session.prototype.threads;
		let reads = 0;
		let always = false;
		// carbonless's read missing thread 0: the first time, or every time.
		const spy = vi
			.spyOn(Session.prototype, "threads")
			.mockImplementation(async function (this: Session, id, stage) {
				const view = await real.call(this, id, stage);
				reads++;
				if (reads > 1 && !always) return view;
				return {
					...view,
					threads: view.threads.filter((t) => t.id !== "T12-0"),
				};
			});
		try {
			const once = await compareThreads(pr.arg);
			expect(reads).toBe(2);
			expect(once.counts).toMatchObject({ total: 4, matching: 4 });

			always = true;
			const twice = await compareThreads(pr.arg);
			expect(twice.threads.find((t) => t.id === "T12-0")).toMatchObject({
				ours: "not served",
				match: false,
				causes: ["not served"],
				notes: ["also when read again"],
			});
			expect(twice.counts.mismatches).toBe(1);
		} finally {
			spy.mockRestore();
		}
	});

	it("compares a merged PR as of now, at its last head", async () => {
		scenario({ commits: { [pr.head()]: { contexts: [] } } });
		const s = JSON.parse(
			readFileSync(process.env.CRB_FAKE_GH ?? "", "utf8"),
		) as Scenario;
		const twelve = s.prs[12];
		if (!twelve) throw new Error("no PR 12");
		const view = { ...twelve.view, state: "MERGED" };
		pr.scenario({ ...s, prs: { 12: { ...twelve, view } } });
		// Now: after the threads' (future) dates.
		vi.useFakeTimers({
			toFake: ["Date"],
			now: new Date("2099-02-01T00:00:00Z"),
		});
		try {
			const c = await compareThreads(pr.arg);
			expect(c.over).toBe("MERGED");
			expect(c.asOf).toBe("2099-02-01T00:00:00Z");
			expect(c.counts).toMatchObject({ total: 4, matching: 4 });
		} finally {
			vi.useRealTimers();
		}
	});

	it("as of a cutoff, compares only the threads opened by then", async () => {
		scenario({ commits: { [pr.head()]: { contexts: [] } } });
		const c = await compareThreads(pr.arg, { asOf: "2099-01-02T12:00:00Z" });
		expect(c.asOf).toBe("2099-01-02T12:00:00Z");
		expect(c.threads.map((t) => [t.id, t.match])).toEqual([
			["T12-1", true],
			["T12-0", true],
		]);
	});
});

describe("compare-threads --placed-from (placements across rounds)", () => {
	let pr: PrFixture;
	let out: string;
	const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);

	beforeEach(() => {
		pr = createPrFixture();
		out = mkdtempSync(join(tmpdir(), "crb-compare-"));
	});
	afterEach(async () => {
		await pr.cleanup();
		rmSync(out, { recursive: true, force: true });
	});

	/**
	 * Round 1 on head 1 (threads opened 2099-01-02), round 2 on head 2
	 * (pushed 2099-01-06): three lines on top of a.txt, line 2 rewritten,
	 * line 26 as it was (now 29). GitHub's REST `line` per thread on head 2.
	 */
	const twoRounds = (opts: { pushedAfter?: boolean } = {}) => {
		const first = pr.head();
		const next = [...lines];
		next[1] = "line 2 reworked";
		next[25] = "line 26 changed";
		const second = pr.moveHead({
			"a.txt": `top 1\ntop 2\ntop 3\n${next.join("\n")}\n`,
			"new.txt": "new\nmore\n",
		});
		// A third push after the second round's cutoff: GitHub's head now.
		const third = opts.pushedAfter
			? pr.moveHead({ "later.txt": "later\n" })
			: second;
		const opener = (i: number, at = "2099-01-02T09:00:00Z") => [
			threadComment({
				login: "rev1",
				text: `Thread ${i}`,
				commit: first,
				createdAt: at,
			}),
		];
		const on = (line: number, now: number | null) => ({
			path: "a.txt",
			originalLine: line,
			line: now,
		});
		pr.scenario({
			prs: {
				12: {
					view: prView({ headRefOid: third, baseRefName: "main" }),
					graphql: {
						commits: [
							{
								commit: { oid: first, committedDate: "2099-01-01T00:00:00Z" },
							},
							{
								commit: { oid: second, committedDate: "2099-01-06T00:00:00Z" },
							},
							...(third === second
								? []
								: [
										{
											commit: {
												oid: third,
												committedDate: "2099-02-01T00:00:00Z",
											},
										},
									]),
						],
						reviewThreads: [
							// Line 26 moved down by three: both say 29.
							reviewThread(on(26, 29), opener(0)),
							// Line 2 rewritten: GitHub outdated, carbonless changed.
							reviewThread(on(2, null), opener(1)),
							// GitHub one off: a line disagreement.
							reviewThread(on(26, 30), opener(2)),
							// GitHub outdated, carbonless on the same text.
							reviewThread(on(26, null), opener(3)),
							reviewThread(
								{
									path: "new.txt",
									subjectType: "FILE",
									line: null,
									originalLine: null,
								},
								opener(4),
							),
							// Opened in round 2: not in the table.
							reviewThread(on(26, 29), opener(5, "2099-01-07T09:00:00Z")),
							// Resolved since: as of a cutoff nothing reads resolved
							// (GitHub doesn't say when), so it is placed.
							reviewThread({ ...on(26, 29), isResolved: true }, opener(6)),
						],
					},
				},
			},
			commits: {
				[first]: { contexts: [] },
				[second]: { contexts: [] },
				[third]: { contexts: [] },
			},
		});
		return { first, second, third };
	};

	it("places each first-round thread into the later head and compares it with GitHub's line", async () => {
		const { first, second } = twoRounds();
		const c = await compareThreads(pr.arg, {
			asOf: "2099-01-20T00:00:00Z",
			placedFrom: "2099-01-05T00:00:00Z",
		});
		const p = c.placements;
		if (!p) throw new Error("no placements");
		expect(p).toMatchObject({
			placedFrom: "2099-01-05T00:00:00Z",
			fromHead: first,
			toHead: second,
			githubHead: second,
			unlisted: 0,
		});
		const byId = Object.fromEntries(
			p.rows.map((r) => [r.id, [r.github, r.ours, r.oursNow, r.kind]]),
		);
		expect(byId).toEqual({
			"T12-0": ["RIGHT 29", "placed RIGHT 29", "", "agree"],
			"T12-1": ["outdated", "changed RIGHT 5", "", "agree"],
			"T12-2": ["RIGHT 30", "placed RIGHT 29", "", "line"],
			"T12-3": ["outdated", "placed RIGHT 29", "", "we-place-outdated"],
			"T12-4": ["file", "file", "", "agree"],
			"T12-6": ["RIGHT 29", "placed RIGHT 29", "", "agree"],
		});
		expect(p.counts).toEqual({ total: 6, agree: 4, disagree: 2, outdated: 2 });
		// Strong agreements apart from the weak ones (GitHub's outdated).
		expect(p.agreements).toEqual({
			"line-exact": 2,
			file: 1,
			"outdated↔changed": 1,
		});
		expect(
			Object.fromEntries(p.rows.map((r) => [r.id, r.agreement ?? null])),
		).toEqual({
			"T12-0": "line-exact",
			"T12-1": "outdated↔changed",
			"T12-2": null,
			"T12-3": null,
			"T12-4": "file",
			"T12-6": "line-exact",
		});

		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const err = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await main([
				pr.arg,
				"--as-of",
				"2099-01-20T00:00:00Z",
				"--placed-from",
				"2099-01-05T00:00:00Z",
				"--out",
				out,
			]);
			expect(
				await main([
					pr.arg,
					"--as-of",
					"2099-01-04T00:00:00Z",
					"--placed-from",
					"2099-01-05T00:00:00Z",
				]),
			).toBe(2);
		} finally {
			log.mockRestore();
			err.mockRestore();
		}
		const md = readFileSync(join(out, "compare.md"), "utf8");
		expect(md).toContain("## Placements");
		expect(md).toContain(
			"4/6 agree (2 line-exact, 1 file, 1 outdated↔changed), 2 disagree",
		);
		expect(md).toContain(
			"GitHub's outdated agrees with every carbonless outcome except placed",
		);
		expect(md).toMatch(
			/\| a\.txt \| 2099-01-02T09:00:00Z \| RIGHT 30 \| placed RIGHT 29 \| line \|/,
		);
		// Read-only on GitHub.
		expect(pr.ghLog()).not.toMatch(/\s(-X|--method)\s|\bmutation\b/);
	});

	it("places into GitHub's head now too when the PR moved on after --as-of", async () => {
		const { second, third } = twoRounds({ pushedAfter: true });
		const c = await compareThreads(pr.arg, {
			asOf: "2099-01-20T00:00:00Z",
			placedFrom: "2099-01-05T00:00:00Z",
		});
		expect(c.placements).toMatchObject({ toHead: second, githubHead: third });
		// GitHub's REST describes its head now (third): only its line: null
		// threads (T12-1, T12-3) are outdated there, never the as-of head's.
		expect(c.counts.outdated).toBe(2);
		expect(c.placements?.counts.outdated).toBe(2);
		const row = c.placements?.rows.find((r) => r.id === "T12-0");
		expect(row).toMatchObject({
			ours: "placed RIGHT 29",
			oursNow: "placed RIGHT 29",
			kind: "agree",
		});
	});
});

describe("compare-threads: a stale GitHub line (CAR-207)", () => {
	let pr: PrFixture;

	beforeEach(() => {
		pr = createPrFixture();
	});
	afterEach(async () => {
		await pr.cleanup();
	});

	/**
	 * Round 1 on head 1, round 2 on head 2 (three lines on top of a.txt,
	 * new.txt deleted). GitHub still gives a `line` for two comments it
	 * stopped placing: on head 1 (`commit_id`), not on the head.
	 */
	const staleRounds = (opts: { pushedAfter?: boolean } = {}) => {
		const first = pr.head();
		const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
		lines[1] = "line 2 changed";
		lines[25] = "line 26 changed";
		const second = pr.moveHead({
			"a.txt": `top 1\ntop 2\ntop 3\n${lines.join("\n")}\n`,
			"new.txt": null,
		});
		// A push after an --as-of cutoff: GitHub's head now.
		const third = opts.pushedAfter
			? pr.moveHead({ "later.txt": "later\n" })
			: second;
		const opener = (i: number) => [
			threadComment({
				login: "rev1",
				text: `Thread ${i}`,
				commit: first,
				createdAt: "2099-01-02T09:00:00Z",
				diffHunk: i === 1 ? "@@ -0,0 +1 @@\n+new" : HUNK_26,
			}),
		];
		pr.scenario({
			prs: {
				12: {
					view: prView({ headRefOid: third, baseRefName: "main" }),
					graphql: {
						commits: [
							{
								commit: { oid: first, committedDate: "2099-01-01T00:00:00Z" },
							},
							{
								commit: { oid: second, committedDate: "2099-01-06T00:00:00Z" },
							},
							...(third === second
								? []
								: [
										{
											commit: {
												oid: third,
												committedDate: "2099-02-01T00:00:00Z",
											},
										},
									]),
						],
						reviewThreads: [
							// GitHub's line 47 off, on head 1.
							reviewThread(
								{ path: "a.txt", originalLine: 26, line: 76 },
								opener(0),
							),
							// In a file the head no longer has.
							reviewThread(
								{ path: "new.txt", originalLine: 1, line: 1 },
								opener(1),
							),
							// Placed on the head: compared.
							reviewThread(
								{ path: "a.txt", originalLine: 26, line: 29 },
								opener(2),
							),
						],
					},
				},
			},
			restEdits: {
				"C12-0": { commit_id: first },
				"C12-1": { commit_id: first },
			},
			commits: {
				[first]: { contexts: [] },
				[second]: { contexts: [] },
				[third]: { contexts: [] },
			},
		});
		return { first, second, third };
	};

	it("reads a line on an older commit as GitHub's outdated, like line: null, and counts it", async () => {
		const { first } = staleRounds();
		const c = await compareThreads(pr.arg, {
			placedFrom: "2099-01-05T00:00:00Z",
		});
		// Each is still checked where it was written (original_*).
		expect(c.counts).toMatchObject({ total: 3, mismatches: 0, outdated: 2 });
		const p = c.placements;
		if (!p) throw new Error("no placements");
		const byId = Object.fromEntries(
			p.rows.map((r) => [r.id, [r.github, r.ours, r.kind]]),
		);
		// Compared as GitHub's outdated: carbonless placing it on the same
		// text disagrees, any other outcome agrees by the rule only.
		expect(byId).toEqual({
			"T12-0": [
				`outdated (RIGHT 76 on ${first.slice(0, 7)})`,
				"placed RIGHT 29",
				"we-place-outdated",
			],
			"T12-1": [
				`outdated (RIGHT 1 on ${first.slice(0, 7)})`,
				expect.stringMatching(/^(unplaced|outside) /),
				"agree",
			],
			"T12-2": ["RIGHT 29", "placed RIGHT 29", "agree"],
		});
		expect(p.rows.find((r) => r.id === "T12-1")?.agreement).toMatch(
			/^outdated↔/,
		);
		expect(p.counts).toEqual({ total: 3, agree: 2, disagree: 1, outdated: 2 });
		const md = renderMarkdown(c);
		expect(md).toMatch(/2\/3 agree \(.*\), 1 disagree, 2 outdated on GitHub/);
		expect(md).toMatch(/GitHub outdated: 2/);
	});

	it("judges outdated against GitHub's head now, also with --as-of on a PR that moved on", async () => {
		staleRounds({ pushedAfter: true });
		const c = await compareThreads(pr.arg, {
			asOf: "2099-01-20T00:00:00Z",
			placedFrom: "2099-01-05T00:00:00Z",
		});
		// T12-2 is on GitHub's head now (third), not on the as-of head.
		expect(c.counts).toMatchObject({ total: 3, mismatches: 0, outdated: 2 });
		expect(c.placements?.counts).toMatchObject({ outdated: 2 });
		expect(c.placements?.rows.find((r) => r.id === "T12-2")?.github).toBe(
			"RIGHT 29",
		);
	});
});

describe("placement cells and kinds", () => {
	const rest = (
		more: Partial<Parameters<typeof placementKind>[1]> = {},
	): Parameters<typeof placementKind>[1] => ({
		node_id: "C1",
		path: "a.ts",
		line: 10,
		original_line: 8,
		start_line: null,
		original_start_line: null,
		side: "RIGHT",
		start_side: null,
		original_commit_id: null,
		commit_id: "H",
		diff_hunk: "",
		...more,
	});
	const anchor = (line: number, path = "a.ts", side = "RIGHT" as const) => ({
		path,
		startSide: side,
		startLine: line,
		side,
		line,
	});
	const placed = (line: number, path?: string) => ({
		kind: "placed" as const,
		anchor: anchor(line, path),
		changed: false as const,
	});

	it("agrees on the same path, side and end line; says which differs", () => {
		expect(placementKind(placed(10), rest(), "H")).toBe("agree");
		expect(placementKind(placed(11), rest(), "H")).toBe("line");
		expect(placementKind(placed(10, "b.ts"), rest(), "H")).toBe("path");
		expect(
			placementKind(
				{
					kind: "changed",
					anchor: { ...anchor(10), side: "LEFT", startSide: "LEFT" },
					old: { side: "RIGHT", startLine: 8, line: 8, text: [] },
					now: [],
				},
				rest(),
				"H",
			),
		).toBe("side");
	});

	it("an outdated GitHub line agrees with anything but placed; a fate where GitHub places is we-unplace", () => {
		const gone = {
			kind: "unplaced" as const,
			fate: "deleted" as const,
			path: "a.ts",
			nearest: null,
		};
		expect(placementKind(placed(10), rest({ line: null }), "H")).toBe(
			"we-place-outdated",
		);
		expect(placementKind(gone, rest({ line: null }), "H")).toBe("agree");
		expect(placementKind(gone, rest(), "H")).toBe("we-unplace");
		expect(
			placementKind(
				{ kind: "outside", path: "a.ts", fate: "file-gone" },
				rest({ subject_type: "file", line: null }),
				"H",
			),
		).toBe("we-unplace");
		expect(
			placementKind(
				{ kind: "file", path: "a.ts" },
				rest({ subject_type: "file", line: null }),
				"H",
			),
		).toBe("agree");
	});

	it("labels each agreement strong (line-exact, file) or weak (GitHub outdated against a fate)", () => {
		const gone = {
			kind: "unplaced" as const,
			fate: "deleted" as const,
			path: "a.ts",
			nearest: null,
		};
		expect(placementAgreement(placed(10), rest(), "H")).toBe("line-exact");
		expect(
			placementAgreement(
				{ kind: "file", path: "a.ts" },
				rest({ subject_type: "file", line: null }),
				"H",
			),
		).toBe("file");
		expect(
			placementAgreement(
				{
					kind: "changed",
					anchor: anchor(10),
					old: { side: "RIGHT", startLine: 8, line: 8, text: [] },
					now: [],
				},
				rest({ line: null }),
				"H",
			),
		).toBe("outdated↔changed");
		expect(placementAgreement(gone, rest({ line: null }), "H")).toBe(
			"outdated↔unplaced",
		);
		expect(
			placementAgreement(
				{ kind: "outside", path: "a.ts", fate: "reverted" },
				rest({ line: null }),
				"H",
			),
		).toBe("outdated↔outside");
		// A disagreement has no label.
		expect(placementAgreement(placed(11), rest(), "H")).toBeNull();
		expect(
			placementAgreement(placed(10), rest({ line: null }), "H"),
		).toBeNull();
	});

	it("line stands in for original_line only on the commit it was written on (CAR-207)", () => {
		const thread = { id: "T", path: "a.ts" } as unknown as Parameters<
			typeof compareThread
		>[0];
		const check = (more: Parameters<typeof rest>[0]) =>
			compareThread(
				thread,
				rest({ original_line: null, ...more }),
				() => null,
				"H",
			);
		// A line on an older commit, or on the head: neither is where it was written.
		for (const commit_id of ["old", "H"]) {
			const r = check({ commit_id, original_commit_id: "W" });
			expect(r.github).toBe("no line");
			expect(r.causes).toContain("GitHub gives no line");
		}
		expect(check({ commit_id: "old" }).outdated).toBe(true);
		expect(check({ commit_id: "H" }).outdated).toBe(false);
		// Still on the commit it was written on.
		expect(check({ commit_id: "W", original_commit_id: "W" }).github).toBe(
			"RIGHT 10 (no hunk)",
		);
	});

	it("names each placement and GitHub's place in one cell", () => {
		expect(placementCell(placed(10))).toBe("placed RIGHT 10");
		expect(
			placementCell({
				kind: "unplaced",
				fate: "moved",
				path: "a.ts",
				nearest: null,
				movedTo: "b.ts",
			}),
		).toBe("unplaced moved → b.ts");
		expect(
			placementCell({ kind: "outside", path: "x", fate: "reverted" }),
		).toBe("outside reverted");
		expect(githubCell(rest({ start_line: 8 }), "H")).toBe("RIGHT 8-10");
		expect(githubCell(rest({ line: null }), "H")).toBe("outdated");
		expect(githubCell(rest({ subject_type: "file" }), "H")).toBe("file");
		// GitHub's line on an older commit: outdated on the head (CAR-207).
		expect(githubCell(rest({ commit_id: "0123456789" }), "H")).toBe(
			"outdated (RIGHT 10 on 0123456)",
		);
		// ...and read like line: null.
		expect(placementKind(placed(10), rest({ commit_id: "old" }), "H")).toBe(
			"we-place-outdated",
		);
		expect(
			placementAgreement(placed(10), rest({ commit_id: "old" }), "H"),
		).toBeNull();
		expect(
			placementAgreement(
				{ kind: "unplaced", fate: "deleted", path: "a.ts", nearest: null },
				rest({ commit_id: "old" }),
				"H",
			),
		).toBe("outdated↔unplaced");
	});
});

describe("placedInto (CAR-8)", () => {
	it("waits for the complete answer: a partial one lacks the old-side threads still waiting for their hunks", async () => {
		const placed = {
			kind: "placed" as const,
			anchor: {
				path: "a.ts",
				startSide: "LEFT" as const,
				startLine: 3,
				side: "LEFT" as const,
				line: 3,
			},
			changed: false as const,
		};
		const answers = [
			{ pending: true as const },
			{
				readId: "r",
				revision: "x",
				patchset: null,
				threads: [{ id: "R", placement: placed }],
				complete: false,
			},
			{
				readId: "r",
				revision: "x",
				patchset: null,
				threads: [
					{ id: "R", placement: placed },
					{ id: "L", placement: placed },
				],
				complete: true,
			},
		];
		let asked = 0;
		const session = {
			placements: async () => answers[Math.min(asked++, answers.length - 1)],
		} as unknown as Parameters<typeof placedInto>[0];
		const got = await placedInto(session, "h", "r", { pause: async () => {} });
		expect(got.threads.map((t) => t.id)).toEqual(["R", "L"]);
		expect(asked).toBe(3);
	});

	it("gives up with a clear error when the answer never completes", async () => {
		const partial = {
			readId: "r",
			revision: "x",
			patchset: null,
			threads: [],
			complete: false,
		};
		const session = {
			placements: async () => partial,
		} as unknown as Parameters<typeof placedInto>[0];
		let t = 0;
		await expect(
			placedInto(session, "abcdef123", "r", {
				pause: async (ms) => {
					t += ms;
				},
				now: () => t,
				timeoutMs: 1000,
			}),
		).rejects.toThrow(/still incomplete after 1 s/);
	});
});
