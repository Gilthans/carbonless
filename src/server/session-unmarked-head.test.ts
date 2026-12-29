import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prView } from "../../test/fake-gh/scenario";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../test/pr-fixture";
import { Session } from "./session";

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

/**
 * A question asked on a head no patch set has (nobody marked on it yet,
 * CAR-576): the agent gets the comparison the reviewer saw, in next's
 * envelope and in every tool that reads code for it (diff, progress,
 * file, open), and asking marks nothing and starts no patch set.
 */
describe("a question on a head no patch set has (CAR-576)", () => {
	let pr: PrFixture;
	beforeEach(() => {
		pr = createPrFixture();
	});
	afterEach(() => pr.cleanup());

	const numbered = (edit: (lines: string[]) => void) => {
		const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
		edit(lines);
		return `${lines.join("\n")}\n`;
	};
	const originGit = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: pr.repo.path,
			encoding: "utf8",
			env: testGitEnv(),
		}).trim();
	/** A commit on origin with a.txt as `text` on `parent`'s tree. */
	const commitOnOrigin = (parent: string, text: string, msg: string) => {
		const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
			cwd: pr.repo.path,
			encoding: "utf8",
			env: testGitEnv(),
			input: text,
		}).trim();
		const entries = originGit("ls-tree", parent)
			.split("\n")
			.filter((l) => !l.endsWith("\ta.txt"));
		const tree = execFileSync("git", ["mktree"], {
			cwd: pr.repo.path,
			encoding: "utf8",
			env: testGitEnv(),
			input: `${[...entries, `100644 blob ${blob}\ta.txt`].join("\n")}\n`,
		}).trim();
		return originGit("commit-tree", tree, "-p", parent, "-m", msg);
	};
	/** A session's patch sets and where it is. */
	const where = (s: Session) => ({
		patchset: s.info().patchset,
		patchsets: s.info().patchsets.map((p) => ({
			number: p.number,
			head: p.head,
			mergeBase: p.mergeBase,
			revision: p.revision,
		})),
		revision: s.snapshot().revision,
	});

	/**
	 * Patch set 1 marked on H1 (merge base M1), then a head H2 nobody
	 * marked: `push` a new push on the same base; `rebase` the PR rebased
	 * onto a moved main (its merge base M2); `earlier` H2 pushed, then H3
	 * on top (H2 an earlier commit, no longer GitHub's head).
	 */
	const setUp = async (
		how: "push" | "rebase" | "earlier",
		/** More edits to H2's a.txt, after the others (CAR-590). */
		extra: (lines: string[]) => void = () => {},
	) => {
		const s = await Session.open(pr.arg, process.cwd());
		const key = s.snapshot().files[0]?.clusters[0]?.key;
		if (!key) throw new Error("no cluster");
		await s.setStates((await s.review()).revision, [
			{ key, state: "reviewed" },
		]);
		const h1 = pr.head();
		const m1 = pr.mergeBase;
		let h2: string;
		let m2 = m1;
		let line2: string;
		if (how === "rebase") {
			m2 = commitOnOrigin(
				m1,
				numbered((l) => {
					l[5] = "line 6 from main";
				}),
				"main moves",
			);
			pr.moveMain(m2);
			line2 = "line 2 rebased";
			h2 = commitOnOrigin(
				m2,
				numbered((l) => {
					l[1] = line2;
					l[5] = "line 6 from main";
					l[25] = "line 26 changed";
					extra(l);
				}),
				"PR rebased",
			);
			originGit("update-ref", "refs/pull/12/head", h2);
			pr.scenario({
				prs: {
					12: { view: prView({ headRefOid: h2, baseRefName: "main" }) },
				},
			});
		} else {
			line2 = "line 2 again";
			h2 = pr.moveHead({
				"a.txt": numbered((l) => {
					l[1] = line2;
					l[25] = "line 26 changed";
					extra(l);
				}),
				"only-h2.txt": "new in H2\n",
			});
			if (how === "earlier") pr.moveHead({ "new.txt": "newer\n" });
		}
		await s.checkHead();
		// The page shows H2: its own merge base, no patch set.
		await s.viewHead(h2);
		expect(s.info().patchsets.map((p) => p.head)).toEqual([h1]);
		const host = s.agent;
		if (!host) throw new Error("no agent");
		const { request } = host.join.request({ name: "buddy", machine: "box" });
		await host.join.answer(request, true);
		const token = ((await host.join.outcome(request, 0)) as { token: string })
			.token;
		return { s, host, token, h1, m1, h2, m2, line2 };
	};

	const cases = [
		["a new push nobody marked", "push"],
		["a rebase onto a moved base", "rebase"],
		["an earlier commit that isn't GitHub's head", "earlier"],
	] as const;
	describe.each(cases)("%s", (_, how) => {
		it.each([
			["the full view", false],
			["the since view from patch set 1", true],
		] as const)(
			"%s: next, diff, progress, file and open read the comparison the reviewer saw",
			async (_v, since) => {
				const { s, host, token, h1, m1, h2, m2, line2 } = await setUp(how);
				const view = {
					target: { head: h2 },
					from: since ? { patchset: 1 } : { branch: true as const },
				};
				// A removed range (lines 1-2) and an added line.
				const left = await host.open({
					clientId: "q-left",
					text: "Why removed?",
					span: {
						subject: "line",
						path: "a.txt",
						commit: h2,
						side: "LEFT",
						line: 2,
						startSide: "LEFT",
						startLine: 1,
					},
					view,
				});
				const right = await host.open({
					clientId: "q-right",
					text: "Why added?",
					span: {
						subject: "line",
						path: "a.txt",
						commit: h2,
						side: "RIGHT",
						line: 2,
						startSide: "RIGHT",
						startLine: 2,
					},
					view,
				});
				const before = where(s);
				// The comparison the page showed: H2 against its own merge base,
				// or since patch set 1 (left H1, LEFT lines in M2's numbers).
				const seen = { left: since ? h1 : m2, right: h2, base: m2 };
				const comparison = {
					base: since ? h1 : m2,
					head: h2,
					from: since ? 1 : null,
				};
				for (const [x, side] of [
					[left, "LEFT"],
					[right, "RIGHT"],
				] as const) {
					const q = await host.sessionNext(token);
					expect(q?.thread).toBe(x.id);
					const env = q?.envelope as {
						review: { head: { commit: string }; mergeBase: string };
						thread: { anchor: { commit: string; side: string } };
						view?: Record<string, unknown>;
						notice?: string;
					};
					// The envelope: the anchor on the side's commit, the view the
					// reviewer saw, and that its head is no patch set yet.
					expect(env.thread.anchor).toMatchObject({
						commit: side === "LEFT" ? m2 : h2,
						side,
					});
					expect(env.view).toMatchObject({ ...view, ...seen });
					expect(env.view?.targetPatchset).toBeUndefined();
					expect(env.view?.fromPatchset).toBe(since ? 1 : undefined);
					expect(env.notice).toContain(
						`viewing ${h2}, which isn't a patch set yet`,
					);
					// Only base line 2 asked in the since view falls back, said
					// so: PS1 replaced it and H2 replaced it again, so the since
					// view can't place it (never "didn't change", CAR-590).
					expect(
						(env.notice ?? "").includes(
							"These lines can't be placed in the since view from patch set 1",
						),
					).toBe(since && side === "LEFT");
					expect(env.notice ?? "").not.toContain("didn't change");
					expect(q?.anchoredFile?.commit).toBe(side === "LEFT" ? m2 : h2);
					// The since view's hunk for the added line (CAR-590); base
					// line 2, which the since view doesn't show, the full diff's.
					expect(q?.hunk?.split("\n")).toEqual([
						"@@ -1,5 +1,5 @@",
						" line 1",
						since && side === "RIGHT" ? "-line 2 changed" : "-line 2",
						`+${line2}`,
						" line 3",
						" line 4",
						" line 5",
					]);

					// diff without from/to: that comparison, never patch set 1's.
					const d = await host.sessionDiff(token, { path: "a.txt" });
					expect(d.comparison).toEqual({
						...comparison,
						to: null,
						source: "message",
					});
					expect(d.files[0]?.diff).toContain(`+${line2}`);
					if (!since) expect(d.files[0]?.diff).not.toContain("line 6");
					if (how !== "earlier") {
						// The same comparison the explicit request names (H2 is
						// GitHub's head here).
						const named = await host.sessionDiff(token, {
							path: "a.txt",
							to: "head",
							...(since ? { from: 1 } : {}),
						});
						expect(d.files).toEqual(named.files);
					}
					// progress without from/to: the same comparison.
					const p = await host.sessionProgress(token);
					expect(p.comparison).toMatchObject({
						kind: since ? "since" : "full",
						...comparison,
						patchset: null,
						source: "message",
					});
					// file: the viewed head by default; its merge base and left side too.
					const f = await host.sessionFile(token, {
						path: "a.txt",
						startLine: 2,
						endLine: 2,
					});
					expect(f).toMatchObject({ commit: h2, text: line2 });
					for (const commit of [m2, seen.left]) {
						await expect(
							host.sessionFile(token, { path: "a.txt", commit }),
						).resolves.toMatchObject({ commit });
					}
					// open: on the head the question showed (and its files), a
					// LEFT line in its merge base's numbers.
					const opened = await host.sessionOpen(token, {
						code: { path: "a.txt", side: "RIGHT", line: 2 },
						text: "Here.",
						key: `${side}-r`,
					});
					const openedLeft = await host.sessionOpen(token, {
						code: { path: "a.txt", side: "LEFT", line: 6 },
						text: "And here.",
						key: `${side}-l`,
					});
					const threads = await host.threads();
					expect(
						threads.find((t) => t.id === opened.thread)?.anchor,
					).toMatchObject({ commit: h2, side: "RIGHT", line: 2 });
					expect(
						threads.find((t) => t.id === openedLeft.thread)?.anchor,
					).toMatchObject({ commit: h2, side: "LEFT", line: 6 });
					if (how !== "rebase") {
						await expect(
							host.sessionOpen(token, {
								code: { path: "only-h2.txt" },
								text: "New file.",
								key: `${side}-f`,
							}),
						).resolves.toMatchObject({ created: true });
					}
					await host.sessionReply(token, {
						thread: x.id,
						replyTo: q?.replyTo as string,
						text: "Because.",
					});
				}
				// The agent's reads marked nothing and started no patch set.
				expect(where(s)).toEqual(before);
				expect(s.info().patchsets.map((p) => p.head)).toEqual([h1]);
				expect(m1).toBe(s.snapshot().base);
				await s.close();
			},
		);
	});

	it("a question on patch set 1 while a newer push waits unmarked: its view names patch set 1, no notice, and diff and file read patch set 1", async () => {
		const { s, host, token, h1, m1 } = await setUp("push");
		const x = await host.open({
			clientId: "q1",
			text: "Why?",
			span: {
				subject: "line",
				path: "a.txt",
				commit: h1,
				side: "RIGHT",
				line: 2,
				startSide: "RIGHT",
				startLine: 2,
			},
			view: { target: { patchset: 1 }, from: { branch: true } },
		});
		const q = await host.sessionNext(token);
		expect(q?.thread).toBe(x.id);
		const env = q?.envelope as {
			view?: Record<string, unknown>;
			notice?: string;
		};
		expect(env.view).toMatchObject({
			left: m1,
			right: h1,
			targetPatchset: 1,
		});
		expect(env.notice ?? "").not.toContain("isn't a patch set yet");
		const d = await host.sessionDiff(token, { path: "a.txt" });
		expect(d.comparison).toEqual({
			base: m1,
			head: h1,
			from: null,
			to: 1,
			source: "message",
		});
		expect(d.files[0]?.diff).toContain("+line 2 changed");
		await expect(
			host.sessionFile(token, { path: "a.txt", startLine: 2, endLine: 2 }),
		).resolves.toMatchObject({ commit: h1, text: "line 2 changed" });
		await s.close();
	});
	/**
	 * A question asked in the since view from patch set 1 gets that since
	 * view's hunk (CAR-590), with the page's numbers: H2 changes line 2
	 * again (PS1 changed it), keeps PS1's line 26 and removes base line 28,
	 * which PS1 kept. `patchset`: H2 is patch set 2 (marked), else no
	 * patch set yet.
	 */
	const sinceCases = [...cases, ["a newer patch set", "patchset"]] as const;
	describe.each(sinceCases)("CAR-590, the since view's hunk: %s", (_, how) => {
		it("the first turn and a follow-up get the since view's hunk, for a RIGHT line, a base line removed since, a line only patch set 1 had, and the full diff's, said so, for lines unchanged since", async () => {
			const { s, host, token, h1, h2, line2 } = await setUp(
				how === "patchset" ? "push" : how,
				(l) => {
					// PS1 changed line 26: H2 changes it again.
					l[25] = "line 26 again";
					l.splice(27, 1);
				},
			);
			if (how === "patchset") {
				const shown = await s.viewHead(h2);
				const key = shown.files.find((f) => f.path === "only-h2.txt")
					?.clusters[0]?.key;
				if (!key) throw new Error("no cluster");
				await s.setStates(shown.revision, [{ key, state: "reviewed" }]);
				expect(s.info().patchsets.map((p) => p.head)).toEqual([h1, h2]);
			}
			const view = {
				target: how === "patchset" ? { patchset: 2 } : { head: h2 },
				from: { patchset: 1 },
			};
			const line = (
				commit: string,
				side: "LEFT" | "RIGHT",
				from: number,
				to = from,
			) => ({
				subject: "line" as const,
				path: "a.txt",
				commit,
				side,
				line: to,
				startSide: side,
				startLine: from,
			});
			const sinceLine2 = [
				"@@ -1,5 +1,5 @@",
				" line 1",
				"-line 2 changed",
				`+${line2}`,
				" line 3",
				" line 4",
				" line 5",
			];
			const since28 = [
				"@@ -23,8 +23,7 @@",
				" line 23",
				" line 24",
				" line 25",
				"-line 26 changed",
				"+line 26 again",
				" line 27",
				"-line 28",
				" line 29",
				" line 30",
			];
			const asks = [
				// An added line, and a range over it.
				{ span: line(h2, "RIGHT", 2), hunk: sinceLine2 },
				{ span: line(h2, "RIGHT", 1, 3), hunk: sinceLine2 },
				// A base line removed since, by its base number, and a LEFT
				// range ending on it.
				{ span: line(h2, "LEFT", 28), hunk: since28 },
				{ span: line(h2, "LEFT", 27, 28), hunk: since28 },
				// From the removed line to the next added-side row (RIGHT 28,
				// "line 29"): its own hunk, never line 2's.
				{
					span: { ...line(h2, "RIGHT", 28), startSide: "LEFT" as const },
					hunk: since28,
				},
				// A line only patch set 1 had, on its commit (CAR-233).
				{ span: line(h1, "RIGHT", 2), hunk: sinceLine2 },
				// A line patch set 1 kept that H2 removes, on H1: by its
				// number there when no rebase is between them.
				...(how === "rebase"
					? []
					: [{ span: line(h1, "RIGHT", 28), hunk: since28 }]),
			];
			const before = where(s);
			for (const [i, ask] of asks.entries()) {
				const x = await host.open({
					clientId: `since-${i}`,
					text: "Why?",
					span: ask.span,
					view,
				});
				for (const turn of ["first", "follow-up"]) {
					if (turn === "follow-up") {
						await host.message(x.id, {
							clientId: `since-${i}-again`,
							text: "And?",
							view,
						});
					}
					const q = await host.sessionNext(token);
					expect(q?.thread).toBe(x.id);
					expect(q?.hunk?.split("\n"), `${i} ${turn}`).toEqual(ask.hunk);
					const notice =
						(q?.envelope as { notice?: string } | undefined)?.notice ?? "";
					expect(notice).not.toContain("full diff's");
					await host.sessionReply(token, {
						thread: x.id,
						replyTo: q?.replyTo as string,
						text: "Because.",
					});
				}
			}
			// Lines the since view can't place: the earlier head's LEFT
			// side, and after a rebase a line patch set 1 kept: the full
			// diff's hunk, said neutrally (never "didn't change").
			const unplaced = [
				{ span: line(h1, "LEFT", 26), has: "-line 26\n+line 26 changed" },
				...(how === "rebase"
					? [{ span: line(h1, "RIGHT", 28), has: "+line 26 changed" }]
					: []),
			];
			for (const [i, u] of unplaced.entries()) {
				const x = await host.open({
					clientId: `unplaced-${i}`,
					text: "Why?",
					span: u.span,
					view,
				});
				const q = await host.sessionNext(token);
				expect(q?.thread).toBe(x.id);
				const notice =
					(q?.envelope as { notice?: string } | undefined)?.notice ?? "";
				expect(notice).toContain(
					"These lines can't be placed in the since view from patch set 1",
				);
				expect(notice).not.toContain("didn't change");
				expect(q?.hunk).toContain(u.has);
				await host.sessionReply(token, {
					thread: x.id,
					replyTo: q?.replyTo as string,
					text: "Because.",
				});
			}
			// Base line 26, which PS1 changed and H2 changed again: the since
			// view shows only PS1's line there, so it can't place base 26;
			// the full diff's hunk, said neutrally, never "didn't change".
			const again = await host.open({
				clientId: "since-again",
				text: "Why?",
				span: line(h2, "LEFT", 26),
				view,
			});
			const q = await host.sessionNext(token);
			expect(q?.thread).toBe(again.id);
			const notice =
				(q?.envelope as { notice?: string } | undefined)?.notice ?? "";
			expect(notice).toContain(
				"These lines can't be placed in the since view from patch set 1",
			);
			expect(notice).not.toContain("didn't change");
			expect(q?.hunk).toContain("-line 26\n+line 26 again");
			expect(q?.hunk).toContain("-line 28");
			await host.sessionReply(token, {
				thread: again.id,
				replyTo: q?.replyTo as string,
				text: "Because.",
			});
			// The same line asked in the full view: the full diff's, no notice.
			await host.message(again.id, {
				clientId: "since-again-full",
				text: "And in the full view?",
				view: { target: view.target, from: { branch: true } },
			});
			const full = await host.sessionNext(token);
			expect(full?.hunk).toBe(q?.hunk);
			expect(
				(full?.envelope as { notice?: string } | undefined)?.notice ?? "",
			).not.toContain("since view");
			await host.sessionReply(token, {
				thread: again.id,
				replyTo: full?.replyTo as string,
				text: "Because.",
			});
			// A head line nothing changed (line 15): the since view proves it
			// unchanged since, and says so (the full diff has no hunk there).
			const kept = await host.open({
				clientId: "since-kept",
				text: "Why?",
				span: line(h2, "RIGHT", 15),
				view,
			});
			const k = await host.sessionNext(token);
			expect(k?.thread).toBe(kept.id);
			expect(
				(k?.envelope as { notice?: string } | undefined)?.notice,
			).toContain("The anchored lines didn't change since patch set 1");
			expect(k?.hunk).toBeNull();
			// Asking marked nothing and started no patch set.
			expect(where(s)).toEqual(before);
			await s.close();
		});
	});
	it("CAR-590: a file renamed since patch set 1: an anchor on its old path at patch set 1 and on its new path at the head get the same since hunk; the new path at patch set 1 can't be placed", async () => {
		const { s, host, token, h1, h2 } = await setUp("push");
		// H3 renames a.txt (as H2 had it) to b.txt and changes line 10.
		const text = numbered((l) => {
			l[1] = "line 2 again";
			l[9] = "line 10 renamed";
			l[25] = "line 26 changed";
		});
		const h3 = pr.moveHead({ "a.txt": null, "b.txt": text });
		expect(h3).not.toBe(h2);
		await s.checkHead();
		await s.viewHead(h3);
		const view = { target: { head: h3 }, from: { patchset: 1 } };
		const at = (path: string, commit: string) => ({
			subject: "line" as const,
			path,
			commit,
			side: "RIGHT" as const,
			line: 2,
			startSide: "RIGHT" as const,
			startLine: 2,
		});
		const sinceLine2 = [
			"@@ -1,5 +1,5 @@",
			" line 1",
			"-line 2 changed",
			"+line 2 again",
			" line 3",
			" line 4",
			" line 5",
		];
		const before = where(s);
		const asks = [
			{ span: at("a.txt", h1), hunk: sinceLine2 },
			{ span: at("b.txt", h3), hunk: sinceLine2 },
			{ span: at("b.txt", h1), hunk: null },
		];
		for (const [i, a] of asks.entries()) {
			const x = await host.open({
				clientId: `rename-${i}`,
				text: "Why?",
				span: a.span,
				view,
			});
			const q = await host.sessionNext(token);
			expect(q?.thread).toBe(x.id);
			const notice =
				(q?.envelope as { notice?: string } | undefined)?.notice ?? "";
			if (a.hunk) {
				expect(q?.hunk?.split("\n"), `${i}`).toEqual(a.hunk);
				expect(notice).not.toContain("full diff's");
			} else {
				expect(notice).toContain(
					"These lines can't be placed in the since view from patch set 1",
				);
			}
			await host.sessionReply(token, {
				thread: x.id,
				replyTo: q?.replyTo as string,
				text: "Because.",
			});
		}
		expect(where(s)).toEqual(before);
		await s.close();
	});
});
