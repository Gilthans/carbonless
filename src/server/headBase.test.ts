import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { letThrough, prView, release } from "../../test/fake-gh/scenario";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../test/pr-fixture";
import { settleGh } from "../../test/settle-gh";
import {
	clonePath,
	ensureCommit,
	fetchPr,
	forgetFetchHistory,
	pendingPrAsks,
} from "./clone";
import { Session } from "./session";

/*
 * CAR-646: a head opened by its commit is diffed against a base branch no
 * older than it. crb fetched the commit alone, so a head that took in a
 * newer base was compared with an old one: the base's changes shown as the
 * PR's, a base change the PR undoes left out.
 */

const calls = vi.hoisted(() => ({
	log: [] as string[][],
	gate: null as Promise<void> | null,
	/** Fetches fail so, without running, while it is set. */
	fail: null as string | null,
}));
vi.mock("./git", async (original) => {
	const real = await original<typeof import("./git")>();
	const wrap =
		<F extends (repo: string, args: string[], ...rest: never[]) => unknown>(
			f: F,
		) =>
		async (repo: string, args: string[], ...rest: never[]) => {
			calls.log.push(args);
			if (args.includes("fetch")) {
				// The PR's refs only: a commit fetched by OID goes on.
				if (calls.gate && args.some((a) => a.startsWith("refs/pull/"))) {
					await calls.gate;
				}
				if (calls.fail) {
					return { code: 128, stdout: Buffer.alloc(0), stderr: calls.fail };
				}
			}
			return f(repo, args, ...rest);
		};
	return {
		...real,
		runGit: wrap(real.runGit),
		runGitFull: wrap(real.runGitFull),
	};
});

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const fetches = () => calls.log.filter((a) => a.includes("fetch"));

describe("a head opened by its commit is compared with a base no older than it (CAR-646)", () => {
	let pr: PrFixture;
	let s: Session;
	beforeEach(async () => {
		forgetFetchHistory();
		calls.gate = null;
		calls.fail = null;
		pr = createPrFixture();
		// As on GitHub: any commit can be fetched by its OID.
		origin("config", "uploadpack.allowAnySHA1InWant", "true");
		s = await Session.open(pr.arg, process.cwd());
		calls.log.length = 0;
	});
	afterEach(async () => {
		calls.gate = null;
		await pr.cleanup();
	});

	const run = (args: string[], input?: string) =>
		execFileSync("git", args, {
			cwd: pr.repo.path,
			encoding: "utf8",
			env: testGitEnv(),
			...(input === undefined ? {} : { input }),
		}).trim();
	const origin = (...args: string[]) => run(args);
	const clone = () => clonePath("acme", "widget");
	const inClone = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: clone(),
			encoding: "utf8",
			env: testGitEnv(),
		}).trim();

	/** a.txt with these 1-based lines changed. */
	const aTxt = (changes: Record<number, string>) =>
		`${Array.from({ length: 30 }, (_, i) => changes[i + 1] ?? `line ${i + 1}`).join("\n")}\n`;
	const PR_LINES = { 2: "line 2 changed", 26: "line 26 changed" };
	const BASE_LINE = { 12: "line 12 from main" };
	/** A commit in origin of exactly `files` on `parents`. */
	const commit = (
		files: Record<string, string>,
		parents: string[],
		msg: string,
	) => {
		const entries = Object.entries(files).map(
			([name, text]) =>
				`100644 blob ${run(["hash-object", "-w", "--stdin"], text)}\t${name}`,
		);
		const tree = run(["mktree"], `${entries.join("\n")}\n`);
		return origin(
			"commit-tree",
			tree,
			...parents.flatMap((p) => ["-p", p]),
			"-m",
			msg,
		);
	};
	/** main moves on `onto` (its fork point): line 12 and base.txt. */
	const moveBase = (
		onto = pr.mergeBase,
		line: Record<number, string> = BASE_LINE,
	) => {
		const base = commit(
			{ "a.txt": aTxt(line), "base.txt": "base\n" },
			[onto],
			"main moves",
		);
		pr.moveMain(base);
		return base;
	};
	/** `head` becomes the PR's on GitHub; crb isn't told. */
	const push = (head: string, base?: string) => {
		origin("update-ref", "refs/pull/12/head", head);
		pr.scenario({
			prs: {
				12: {
					view: prView({
						headRefOid: head,
						baseRefName: "main",
						...(base ? { baseRefOid: base } : {}),
					}),
				},
			},
		});
		return head;
	};
	const WITH_BASE = {
		"a.txt": aTxt({ ...PR_LINES, ...BASE_LINE }),
		"base.txt": "base\n",
		"new.txt": "new\n",
	};
	const WITH_BASE_LESS = { "a.txt": aTxt(PR_LINES), "new.txt": "new\n" };
	const updates: Record<
		| "the base merged in"
		| "the PR rebased onto it"
		| "the base force-pushed, the PR rebased onto it",
		() => Promise<{ base: string; head: string }>
	> = {
		"the base merged in": async () => {
			const base = moveBase();
			return { base, head: commit(WITH_BASE, [pr.head(), base], "merge") };
		},
		"the PR rebased onto it": async () => {
			const base = moveBase();
			return { base, head: commit(WITH_BASE, [base], "rebased") };
		},
		"the base force-pushed, the PR rebased onto it": async () => {
			// main as crb knows it is no ancestor of the new one.
			const gone = moveBase(pr.mergeBase, { 12: "line 12, then dropped" });
			push(pr.head(), gone);
			await s.checkHead();
			expect(inClone("rev-parse", "refs/remotes/origin/main")).toBe(gone);
			calls.log.length = 0;
			const base = moveBase();
			return { base, head: commit(WITH_BASE, [base], "rebased") };
		},
	};

	/** What a view shows changed: `<path> -old +new` per row, in order. */
	const shown = async (revision: string, paths: string[]) => {
		const rows: string[] = [];
		for (const [i, path] of paths.entries()) {
			const { hunks } = await s.fileHunks(revision, i);
			for (const h of hunks) {
				for (const l of h.lines) {
					if (l.kind !== "context") rows.push(`${path} ${l.kind} ${l.text}`);
				}
			}
		}
		return rows;
	};
	const view = async (head: string) => {
		const v = await s.viewHead(head);
		const paths = v.files.map((f) => f.path);
		return { v, paths, rows: await shown(v.revision, paths) };
	};
	const OWN = [
		"a.txt del line 2",
		"a.txt add line 2 changed",
		"a.txt del line 26",
		"a.txt add line 26 changed",
		"new.txt add new",
	];

	describe.each(Object.entries(updates))("%s", (_, update) => {
		it("the diff is the PR's own; its first mark starts one patch set, on the new base", async () => {
			const { base, head } = await update();
			push(head, base);
			const { v, rows } = await view(head);
			expect(rows).toEqual(OWN);
			// One fetch of the PR's refs brought both.
			expect(fetches()).toHaveLength(1);
			const key = v.files[0]?.clusters[0]?.key ?? "";
			await s.setStates(v.revision, [{ key, state: "reviewed" }]);
			const sets = () =>
				s.info().patchsets.map((p) => [p.number, p.head, p.mergeBase]);
			expect(sets()).toEqual([[1, head, base]]);
			// GitHub's own news of the head changes nothing.
			await s.checkHead();
			const again = await s.viewHead(head);
			expect([again.revision, again.patchset]).toEqual([v.revision, 1]);
			expect(sets()).toEqual([[1, head, base]]);
		});

		it("the commit in the clone already, fetched by OID, its base not", async () => {
			const { base, head } = await update();
			push(head, base);
			expect(await ensureCommit(clone(), head)).toBe(true);
			expect(inClone("rev-parse", "refs/remotes/origin/main")).not.toBe(base);
			expect((await view(head)).rows).toEqual(OWN);
		});

		it("the since view from an earlier patch set has none of the base's lines", async () => {
			const first = s.snapshot();
			const key = first.files[0]?.clusters[0]?.key ?? "";
			await s.setStates(first.revision, [{ key, state: "reviewed" }]);
			const { base, head } = await update();
			push(head, base);
			const answer = await vi.waitFor(async () => {
				const a = await s.rereview(1, { head });
				if ("pending" in a) throw new Error("pending");
				return a;
			}, 30_000);
			const v = await s.viewHead(head);
			expect(answer.toRevision).toBe(v.revision);
			expect(answer.interdiff).toBe("available");
			// Nothing of the PR's changed since: only its base did.
			expect(v.files.map((f) => f.path)).toEqual(["a.txt", "new.txt"]);
			for (const [i] of v.files.entries()) {
				const { hunks } = await s.interdiffHunks(1, v.revision, i);
				expect(hunks).toEqual([]);
			}
			expect(s.info().patchsets.map((p) => p.mergeBase)).toEqual([
				pr.mergeBase,
			]);
		});

		it("the agent reads a removed line against the same base", async () => {
			const { base, head } = await update();
			push(head, base);
			const host = s.agent;
			if (!host) throw new Error("no agent");
			const x = await host.open({
				clientId: "q1",
				text: "Why?",
				span: {
					subject: "line",
					path: "a.txt",
					commit: head,
					side: "LEFT",
					line: 2,
					startSide: "LEFT",
					startLine: 2,
				},
			});
			const { request } = host.join.request({ name: "buddy", machine: "box" });
			await host.join.answer(request, true);
			const { token } = (await host.join.outcome(request, 0)) as {
				token: string;
			};
			const q = await host.sessionNext(token);
			expect(q?.thread).toBe(x.id);
			expect(q?.envelope).toMatchObject({
				thread: { anchor: { commit: base, side: "LEFT", line: 2 } },
			});
		});
	});

	it("a base change the PR undoes is in the diff", async () => {
		const base = moveBase();
		const head = push(
			commit(
				{ ...WITH_BASE, "a.txt": aTxt(PR_LINES) },
				[pr.head(), base],
				"merge, line 12 put back",
			),
			base,
		);
		const { rows } = await view(head);
		expect(rows).toContain("a.txt del line 12 from main");
		expect(rows).toContain("a.txt add line 12");
		expect(rows.some((r) => r.startsWith("base.txt"))).toBe(false);
	});

	it("the view waits for the fetch of its base; the head check beside it shares that fetch", async () => {
		const { base, head } = await updates["the base merged in"]();
		push(head, base);
		await ensureCommit(clone(), head);
		let open = () => {};
		calls.gate = new Promise<void>((r) => {
			open = r;
		});
		calls.log.length = 0;
		let answered = false;
		const seen = view(head).then((r) => {
			answered = true;
			return r;
		});
		// Asked for beside GitHub's answer, and again once that is in.
		await expect.poll(() => pendingPrAsks(clone())).toBe(2);
		// A second reader (the head check) shares that fetch.
		const check = s.checkHead();
		await expect.poll(() => pendingPrAsks(clone())).toBe(3);
		expect(answered).toBe(false);
		open();
		expect((await seen).rows).toEqual(OWN);
		expect((await check).head).toMatchObject({ oid: head, mergeBase: base });
		expect(fetches()).toHaveLength(1);
	});

	it("the base can't be fetched: no diff and no patch set, the commit there or not; it heals once GitHub answers", async () => {
		const { base, head } = await updates["the base merged in"]();
		push(head, base);
		calls.fail = "fatal: unable to access GitHub (test)";
		await expect(s.viewHead(head)).rejects.toThrow(/unable to access/);
		calls.fail = null;
		await ensureCommit(clone(), head);
		calls.fail = "fatal: unable to access GitHub (test)";
		await expect(s.viewHead(head)).rejects.toThrow(/unable to access/);
		await expect(s.checkHead()).rejects.toThrow(/unable to access/);
		// GitHub named the head and its base by now: still no old base.
		await expect(s.viewHead(head)).rejects.toThrow(/unable to access/);
		expect(s.info().patchsets).toEqual([]);
		// A head shown before is as right as it was.
		await expect(s.viewHead(pr.head())).resolves.toBeDefined();
		calls.fail = null;
		expect((await view(head)).rows).toEqual(OWN);
	});

	it("a head crb has with its base costs no fetch and no question to GitHub; one viewed before, no git", async () => {
		const first = pr.head();
		await s.viewHead(first);
		expect(calls.log).toEqual([]);
		// A new push the head check brought; then the earlier commit again,
		// and one never viewed that came with it.
		const middle = commit(
			{ "a.txt": aTxt(PR_LINES), "new.txt": "newer\n" },
			[first],
			"more",
		);
		const last = push(
			commit(
				{ "a.txt": aTxt(PR_LINES), "new.txt": "newest\n" },
				[middle],
				"more yet",
			),
		);
		await s.checkHead();
		calls.log.length = 0;
		const views = prViews();
		for (const head of [last, first, middle]) await s.viewHead(head);
		expect(fetches()).toEqual([]);
		// The one never viewed: whether GitHub's answer knew it, its merge base.
		expect(
			calls.log.filter((a) => a[0] === "merge-base").map((a) => a[1]),
		).toEqual(["--is-ancestor", pr.mergeBase]);
		expect(prViews()).toBe(views);
	});

	it("a commit a force-push dropped, its base moved: the base first, then the commit by OID", async () => {
		const { base, head } = await updates["the PR rebased onto it"]();
		// GitHub's head is another one by now.
		push(commit(WITH_BASE, [base], "rebased again"), base);
		expect((await view(head)).rows).toEqual(OWN);
		expect(fetches()).toHaveLength(2);
	});

	it("a commit GitHub doesn't have is an error, not an empty diff", async () => {
		await expect(s.viewHead("7".repeat(40))).rejects.toThrow(
			/can't be fetched/,
		);
	});

	const prViews = () =>
		pr
			.ghLog()
			.split("\n")
			.filter((l) => /\bpr view\b/.test(l)).length;
	/** Asks the agent about base line 2 of a.txt at `head`; its anchor's commit. */
	const agentBase = async (head: string) => {
		const host = s.agent;
		if (!host) throw new Error("no agent");
		await host.open({
			clientId: "q1",
			text: "Why?",
			span: {
				subject: "line",
				path: "a.txt",
				commit: head,
				side: "LEFT",
				line: 2,
				startSide: "LEFT",
				startLine: 2,
			},
		});
		const { request } = host.join.request({ name: "buddy", machine: "box" });
		await host.join.answer(request, true);
		const { token } = (await host.join.outcome(request, 0)) as {
			token: string;
		};
		return async () => {
			const q = await host.sessionNext(token);
			return (q?.envelope as { thread?: { anchor?: { commit?: string } } })
				?.thread?.anchor?.commit;
		};
	};

	describe("merged on GitHub", () => {
		const FILES = {
			"a.txt": aTxt(PR_LINES),
			"new.txt": "newer\n",
		};
		const ROWS = [...OWN.slice(0, -1), "new.txt add newer"];
		/** How `head` lands on `base`: main after it. */
		const landings = {
			"a merge commit": (head: string, base: string) =>
				commit(FILES, [base, head], "Merge PR"),
			"a squash": (_head: string, base: string) =>
				commit(FILES, [base], "PR (squashed)"),
			"a rebase": (_head: string, base: string) =>
				commit(
					FILES,
					[
						commit(
							{ "a.txt": aTxt(PR_LINES), "new.txt": "new\n" },
							[base],
							"1",
						),
					],
					"2",
				),
		};
		type Land = (typeof landings)[keyof typeof landings];
		/** GitHub's main and its answer once `head` landed; the session isn't told. */
		const merge = (head: string, land: Land, base = pr.mergeBase) => {
			pr.moveMain(land(head, base));
			origin("update-ref", "refs/pull/12/head", head);
			answer(head, base);
		};
		const answer = (head: string, base?: string, state = "MERGED") =>
			pr.scenario({
				prs: {
					12: {
						view: prView({
							headRefOid: head,
							baseRefName: "main",
							state,
							...(base ? { baseRefOid: base } : {}),
						}),
					},
				},
			});
		const more = () => commit(FILES, [pr.head()], "more");

		describe.each(Object.entries(landings))("by %s", (_, land) => {
			it("a head pushed, then merged, the session not told or told: its own diff; the same for the earlier head", async () => {
				const head = more();
				merge(head, land);
				expect((await view(head)).rows).toEqual(ROWS);
				await s.checkHead();
				expect((await view(head)).rows).toEqual(ROWS);
				expect((await view(pr.head())).rows).toEqual(OWN);
			});

			it("the session told first, and opened afresh", async () => {
				const head = more();
				merge(head, land);
				await s.checkHead();
				expect((await view(head)).rows).toEqual(ROWS);
				await s.close();
				forgetFetchHistory();
				s = await Session.open(pr.arg, process.cwd());
				expect((await view(head)).rows).toEqual(ROWS);
				expect((await view(pr.head())).rows).toEqual(OWN);
			});

			it("a merge that lands once GitHub said open, while its base is fetched: a head check and an open", async () => {
				const head = more();
				origin("update-ref", "refs/pull/12/head", head);
				for (const how of ["check", "open"] as const) {
					pr.moveMain(pr.mergeBase);
					answer(head, pr.mergeBase, "OPEN");
					if (how === "open") {
						await s.close();
						forgetFetchHistory();
					}
					let open = () => {};
					calls.gate = new Promise<void>((r) => {
						open = r;
					});
					const views = prViews();
					const run =
						how === "check"
							? s.checkHead()
							: Session.open(pr.arg, process.cwd()).then((x) => {
									s = x;
								});
					// GitHub's answer is in before the merge: a second read is
					// the check for it.
					await expect.poll(prViews).toBe(views + 1);
					await expect.poll(() => pendingPrAsks(clone())).toBeGreaterThan(0);
					await settled();
					merge(head, land);
					open();
					calls.gate = null;
					await run;
					expect((await view(head)).rows, how).toEqual(ROWS);
				}
				expect(s.snapshot().base).toBe(pr.mergeBase);
			});

			it("the since view and the agent take the same base", async () => {
				const first = s.snapshot();
				const key = first.files[0]?.clusters[0]?.key ?? "";
				await s.setStates(first.revision, [{ key, state: "reviewed" }]);
				const head = more();
				merge(head, land);
				const asked = await agentBase(head);
				expect(await asked()).toBe(pr.mergeBase);
				const answered = await vi.waitFor(async () => {
					const a = await s.rereview(1, { head });
					if ("pending" in a) throw new Error("pending");
					return a;
				}, 30_000);
				const v = await s.viewHead(head);
				expect(answered.toRevision).toBe(v.revision);
				const i = v.files.findIndex((f) => f.path === "new.txt");
				const { hunks } = await s.interdiffHunks(1, v.revision, i);
				expect(
					hunks.flatMap((h) =>
						h.lines.filter((l) => l.kind !== "context").map((l) => l.text),
					),
				).toEqual(["new", "newer"]);
			});

			it("another PR's fetch brings the merged base: an earlier head never viewed keeps its diff", async () => {
				const middle = commit(FILES, [pr.head()], "middle");
				const head = commit(
					{ ...FILES, "late.txt": "late\n" },
					[middle],
					"late",
				);
				push(head, pr.mergeBase);
				await s.checkHead();
				merge(head, land);
				const other = commit({ "a.txt": aTxt({}) }, [pr.mergeBase], "other");
				origin("update-ref", "refs/pull/13/head", other);
				await fetchPr(clone(), {
					owner: "acme",
					repo: "widget",
					number: 13,
					url: "",
					title: "",
					baseBranch: "main",
					headBranch: "other",
					headRepo: "acme/widget",
					headOid: other,
					state: "OPEN",
				});
				expect((await view(middle)).rows).toEqual(ROWS);
			});
		});

		it("a head viewed before keeps its diff when GitHub's base moved with the merge", async () => {
			const head = pr.head();
			expect((await view(head)).rows).toEqual(OWN);
			const base = moveBase();
			pr.moveMain(commit(WITH_BASE, [base, head], "Merge PR"));
			answer(head, base);
			await s.checkHead();
			expect((await view(head)).rows).toEqual(OWN);
		});

		it("GitHub says merged only a moment after the branch holds it: a head opened by its commit has its diff all along", async () => {
			const head = more();
			merge(head, landings["a merge commit"]);
			answer(head, pr.mergeBase, "OPEN");
			expect((await view(head)).rows).toEqual(ROWS);
			// A head check and a Refresh compare with the branch, as an open does.
			await s.checkHead();
			expect((await view(head)).rows).toEqual(ROWS);
			await s.refresh();
			const v = (await view(head)).v;
			expect(v.files.map((f) => f.path)).toEqual(["a.txt", "new.txt"]);
			answer(head, pr.mergeBase);
			await s.checkHead();
			expect((await view(head)).v.revision).toBe(v.revision);
		});

		it("opened in that moment the review is empty, as GitHub shows it; a mark by its commit starts the one patch set, which later opens show", async () => {
			const head = more();
			merge(head, landings["a merge commit"]);
			answer(head, pr.mergeBase, "OPEN");
			await s.close();
			forgetFetchHistory();
			s = await Session.open(pr.arg, process.cwd());
			expect(s.snapshot().files).toEqual([]);
			const { v, rows } = await view(head);
			expect(rows).toEqual(ROWS);
			const key = v.files[0]?.clusters[0]?.key ?? "";
			await s.setStates(v.revision, [{ key, state: "reviewed" }]);
			answer(head, pr.mergeBase);
			await s.checkHead();
			await s.close();
			s = await Session.open(pr.arg, process.cwd());
			expect(
				s.info().patchsets.map((p) => [p.number, p.head, p.mergeBase]),
			).toEqual([[1, head, pr.mergeBase]]);
			expect(s.snapshot().files).toHaveLength(2);
		});

		it("GitHub's base can't be had: an error, never the branch that holds the PR", async () => {
			const head = more();
			merge(head, landings["a merge commit"]);
			for (const base of [undefined, "7".repeat(40)]) {
				answer(head, base);
				await expect(s.viewHead(head)).rejects.toThrow(
					/This PR is merged, and the base .* can't be fetched/,
				);
			}
			expect(s.info().patchsets).toEqual([]);
		});

		it("closed, opened again and pushed on a newer base, the session still told closed", async () => {
			answer(pr.head(), pr.mergeBase, "CLOSED");
			await s.checkHead();
			const { base, head } = await updates["the base merged in"]();
			push(head, base);
			expect((await view(head)).rows).toEqual(OWN);
		});
	});

	/** GitHub's answer has reached the session (its process ended). */
	const settled = () => settleGh(process.env.CRB_FAKE_GH);

	it("GitHub is asked again only when its base and the branch disagree", async () => {
		const before = prViews();
		// A plain push: nothing to doubt.
		const plain = commit(
			{ "a.txt": aTxt(PR_LINES), "new.txt": "newer\n" },
			[pr.head()],
			"more",
		);
		push(plain, pr.mergeBase);
		await s.checkHead();
		await s.viewHead(plain);
		await s.viewHead(pr.head());
		expect(prViews() - before).toBe(1);
		// The base merged in, the head opened before any check: once.
		const { base, head } = await updates["the base merged in"]();
		push(head, base);
		await s.viewHead(head);
		expect(prViews() - before).toBe(2);
		await s.viewHead(head);
		await s.checkHead();
		expect(prViews() - before).toBe(3);
	});

	it("offline after a thread's commit was fetched: an earlier commit still opens; one that fetch brought doesn't", async () => {
		const first = pr.head();
		const text = (t: string) => ({ "a.txt": aTxt(PR_LINES), "new.txt": t });
		const middle = commit(text("newer\n"), [first], "more");
		push(commit(text("newest\n"), [middle], "yet"), pr.mergeBase);
		await s.checkHead();
		const { base, head } = await updates["the base merged in"]();
		const above = commit(WITH_BASE, [head], "above");
		await ensureCommit(clone(), above);
		calls.log.length = 0;
		calls.fail = "fatal: offline (test)";
		await expect(s.viewHead(middle)).resolves.toBeDefined();
		expect(fetches()).toEqual([]);
		// `head` came with it: its base is newer than the clone's.
		await expect(s.viewHead(head)).rejects.toThrow(/offline/);
		calls.fail = null;
		push(above, base);
		expect((await view(head)).rows).toEqual(OWN);
	});

	it("a base GitHub names that a force-push dropped is fetched once: later opens cost one fetch", async () => {
		const gone = moveBase(pr.mergeBase, { 12: "dropped" });
		const base = moveBase();
		const head = commit(WITH_BASE, [pr.head(), base], "merge");
		push(head, gone);
		const costs: number[] = [];
		for (let i = 0; i < 3; i++) {
			await s.close();
			forgetFetchHistory();
			calls.log.length = 0;
			s = await Session.open(pr.arg, process.cwd());
			costs.push(fetches().length);
			expect((await view(head)).rows).toEqual(OWN);
		}
		expect(costs).toEqual([2, 1, 1]);
	});

	it("the agent reads a head's base again as soon as the page has it", async () => {
		const { base, head } = await updates["the base merged in"]();
		push(head, base);
		const asked = await agentBase(head);
		calls.fail = "fatal: unable to access GitHub (test)";
		expect(await asked()).not.toBe(base);
		calls.fail = null;
		await s.viewHead(head);
		expect(await asked()).toBe(base);
	});

	describe("a stack: the parent squashed, the child retargeted to main, rebased and pushed, the session not told", () => {
		const PARENT = { 5: "line 5 parent" };
		/** The child on its parent as crb knows it, then GitHub after the push. */
		const stack = async (branch: "kept" | "deleted") => {
			const parent = commit(
				{ "a.txt": aTxt(PARENT) },
				[pr.mergeBase],
				"parent",
			);
			origin("update-ref", "refs/heads/parent", parent);
			const on = (head: string, base: string, name: string) => {
				origin("update-ref", "refs/pull/12/head", head);
				pr.scenario({
					prs: {
						12: {
							view: prView({
								headRefOid: head,
								baseRefName: name,
								baseRefOid: base,
							}),
						},
					},
				});
			};
			const child = { "a.txt": aTxt(PARENT), "child.txt": "child\n" };
			const first = commit(child, [parent], "child");
			on(first, parent, "parent");
			await s.checkHead();
			await s.viewHead(first);
			const main = commit(
				{ "a.txt": aTxt({ ...PARENT, ...BASE_LINE }), "base.txt": "base\n" },
				[pr.mergeBase],
				"parent (squashed), and more",
			);
			pr.moveMain(main);
			if (branch === "deleted") origin("update-ref", "-d", "refs/heads/parent");
			// main's line 12 put back.
			const head = commit(
				{ ...child, "base.txt": "base\n" },
				[main],
				"rebased",
			);
			on(head, main, "main");
			return { main, head };
		};

		it.each(["kept", "deleted"] as const)(
			"the parent's branch %s: the child's own diff, the line it puts back included; one patch set, on main",
			async (branch) => {
				const { main, head } = await stack(branch);
				const views = prViews();
				const { v, rows } = await view(head);
				expect(rows).toEqual([
					"a.txt del line 12 from main",
					"a.txt add line 12",
					"child.txt add child",
				]);
				expect(prViews() - views).toBe(1);
				await view(head);
				expect(prViews() - views).toBe(1);
				const key = v.files[0]?.clusters[0]?.key ?? "";
				await s.setStates(v.revision, [{ key, state: "reviewed" }]);
				await s.checkHead();
				expect((await view(head)).v.revision).toBe(v.revision);
				expect(
					s.info().patchsets.map((p) => [p.head, p.mergeBase, p.baseBranch]),
				).toEqual([[head, main, "main"]]);
			},
		);
	});

	it("a patch set's head opens by its commit without GitHub, though a force-push dropped it and crb restarted", async () => {
		const first = s.snapshot();
		const key = first.files[0]?.clusters[0]?.key ?? "";
		await s.setStates(first.revision, [{ key, state: "reviewed" }]);
		const { base, head } = await updates["the PR rebased onto it"]();
		push(head, base);
		await s.close();
		forgetFetchHistory();
		s = await Session.open(pr.arg, process.cwd());
		const views = prViews();
		calls.fail = "fatal: offline (test)";
		expect((await view(first.head)).v.revision).toBe(first.revision);
		expect(prViews()).toBe(views);
	});

	it.each([
		["the same answer", false],
		["one from before the push", true],
	])(
		"a head check overtaken by a link's own read of GitHub still tells the head: %s",
		async (_, before) => {
			const head = commit(
				{ "a.txt": aTxt(PR_LINES), "new.txt": "newer\n" },
				[pr.head()],
				"more",
			);
			const scenario = () => process.env.CRB_FAKE_GH as string;
			const hold = () => {
				const x = JSON.parse(readFileSync(scenario(), "utf8"));
				writeFileSync(scenario(), JSON.stringify({ ...x, hold: ["prView"] }));
			};
			if (!before) push(head, pr.mergeBase);
			hold();
			const views = prViews();
			const check = s.checkHead();
			await expect.poll(prViews).toBe(views + 1);
			// The held call answers what GitHub said when it was asked.
			if (before) {
				push(head, pr.mergeBase);
				hold();
			}
			letThrough(scenario(), "prView");
			await s.viewHead(head);
			expect(prViews()).toBe(views + 2);
			release(scenario(), "prView");
			expect((await check).head).toMatchObject({
				oid: head,
				mergeBase: pr.mergeBase,
				commits: 1,
			});
		},
	);

	it("GitHub can't be asked: an error, no diff and no patch set; the next try works", async () => {
		const { base, head } = await updates["the base merged in"]();
		push(head, base);
		pr.scenario({ loggedOut: true });
		await expect(s.viewHead(head)).rejects.toThrow(/not logged in/);
		expect(s.info().patchsets).toEqual([]);
		pr.scenario({ loggedOut: false });
		push(head, base);
		expect((await view(head)).rows).toEqual(OWN);
	});

	it("an open whose base branch moved on runs one more git: a second merge base", async () => {
		const processes = async () => {
			await s.close();
			forgetFetchHistory();
			calls.log.length = 0;
			s = await Session.open(pr.arg, process.cwd());
			return calls.log
				.map((a) => a.join(" "))
				.filter((a) => /^(merge-base|cat-file|rev-list)\b/.test(a))
				.map((a) => a.split(" ")[0]);
		};
		push(pr.head(), pr.mergeBase);
		const still = await processes();
		moveBase();
		const moved = await processes();
		expect(moved.filter((x) => x === "merge-base")).toHaveLength(2);
		expect(moved).toHaveLength(still.length + 1);
	});

	describe("as of a date", () => {
		/** `files` on `parents`, committed at `at`. */
		const commitAt = (
			at: string,
			files: Record<string, string>,
			parents: string[],
		) => {
			const raw = run(["cat-file", "commit", commit(files, parents, "x")]);
			return run(
				["hash-object", "-t", "commit", "-w", "--stdin"],
				`${raw.replace(/^((?:author|committer) .*) \d+ (\+\d+)$/gm, `$1 ${Date.parse(at) / 1000} $2`)}\n`,
			);
		};

		it("its own head by its commit is the view's own snapshot; a commit made later is refused", async () => {
			const day = (d: number) => `2098-01-0${d}T00:00:00Z`;
			const then = commitAt(day(1), WITH_BASE_LESS, [pr.mergeBase]);
			const base = commitAt(
				day(3),
				{ "a.txt": aTxt(BASE_LINE), "base.txt": "base\n" },
				[pr.mergeBase],
			);
			const now = commitAt(day(4), WITH_BASE, [then, base]);
			pr.moveMain(base);
			origin("update-ref", "refs/pull/12/head", now);
			pr.scenario({
				prs: {
					12: {
						view: prView({
							headRefOid: now,
							baseRefName: "main",
							baseRefOid: base,
						}),
						graphql: {
							commits: [
								{ commit: { oid: then, committedDate: day(1) } },
								{ commit: { oid: now, committedDate: day(4) } },
							],
							reviews: [],
						},
					},
				},
			});
			await s.close();
			s = await Session.open(pr.arg, process.cwd(), () => {}, {
				asOf: day(2).replace("Z", ".000Z"),
			});
			expect(s.snapshot().head).toBe(then);
			expect((await s.viewHead(then)).revision).toBe(s.snapshot().revision);
			await expect(s.viewHead(now)).rejects.toThrow(
				/was made after 2098-01-02.*, the date this review is shown as of/,
			);
			// One a force-push dropped by then, signed, though the reviewer's git
			// shows signatures: what gpg says comes before the date.
			const plain = commitAt(day(1), WITH_BASE_LESS, [pr.mergeBase]);
			const signed = run(["cat-file", "commit", plain]).replace(
				/^(committer .*)$/m,
				"$1\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n none\n -----END PGP SIGNATURE-----",
			);
			const dropped = run(
				["hash-object", "-t", "commit", "-w", "--stdin"],
				`${signed}\n`,
			);
			inClone("config", "log.showSignature", "true");
			const gpg = join(clone(), "test-gpg.sh");
			writeFileSync(gpg, "#!/bin/sh\necho 'gpg: checked' >&2\nexit 1\n", {
				mode: 0o755,
			});
			inClone("config", "gpg.program", gpg);
			expect((await s.viewHead(dropped)).files.map((f) => f.path)).toEqual([
				"a.txt",
				"new.txt",
			]);
		});
	});
});
