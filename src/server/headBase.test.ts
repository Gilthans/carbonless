import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prView } from "../../test/fake-gh/scenario";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../test/pr-fixture";
import {
	clonePath,
	ensureCommit,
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
		await expect.poll(() => pendingPrAsks(clone())).toBe(1);
		// A second reader (the head check) shares that fetch.
		const check = s.checkHead();
		await expect.poll(() => pendingPrAsks(clone())).toBe(2);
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

	it("a head crb has with its base costs no fetch, and one git at most: its merge base", async () => {
		const first = pr.head();
		await s.viewHead(first);
		expect(calls.log.map((a) => a[0])).toEqual(["merge-base"]);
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
		for (const head of [last, first, middle]) await s.viewHead(head);
		expect(fetches()).toEqual([]);
		expect(calls.log.filter((a) => a[0] === "merge-base")).toHaveLength(3);
		expect(calls.log.some((a) => a.includes("--is-ancestor"))).toBe(false);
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
});
