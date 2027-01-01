import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prView } from "../../../test/fake-gh/scenario.js";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../../test/git-fixture.js";
import { createPrFixture, type PrFixture } from "../../../test/pr-fixture.js";
import { countSpawns } from "../../../test/spawn-count.js";
import { dimension } from "../../../test/triage.js";
import type { TriageView } from "../../shared/triage.js";
import { snapshotId } from "../diff/snapshot.js";
import { ReviewService } from "../review/reviews.js";
import { Session } from "../session.js";
import type { SetTriageInput } from "./review.js";

/** The snapshots built (`base..head`), and whether the next one fails. */
const builds = vi.hoisted(() => ({
	made: [] as string[],
	fail: false,
	/** Heads whose build waits. */
	held: new Map<string, Promise<void>>(),
}));
vi.mock("../diff/snapshot.js", async (original) => {
	const real = await original<typeof import("../diff/snapshot.js")>();
	return {
		...real,
		buildSnapshot: async (repo: string, base: string, head: string) => {
			builds.made.push(`${base}..${head}`);
			if (builds.fail) throw new Error("git diff failed");
			await builds.held.get(head);
			return real.buildSnapshot(repo, base, head);
		},
	};
});

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const AGENT = { name: "claude", version: "1.0.0" };

/** Which head the triage is of (CAR-604): the PR's, whatever patch set the review is on. */
describe("the triage follows the PR's head", () => {
	let pr: PrFixture;
	let s: Session;
	let first: string;

	beforeEach(async () => {
		builds.fail = false;
		builds.held.clear();
		pr = createPrFixture();
		first = pr.head();
		s = await Session.open(pr.arg, process.cwd());
		builds.made = [];
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await pr.cleanup();
	});

	const triage = () => {
		if (!s.triage) throw new Error("no triage");
		return s.triage;
	};
	const origin = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: pr.repo.path,
			encoding: "utf8",
			env: testGitEnv(),
		}).trim();
	/** A commit on `parent`, on no branch yet. */
	const commitOn = (parent: string, name: string, text: string): string => {
		const dir = mkdtempSync(join(tmpdir(), "crb-head-"));
		try {
			const work = join(dir, "w");
			origin("worktree", "add", "--quiet", "--detach", work, parent);
			writeFileSync(join(work, name), text);
			origin("-C", work, "add", "--all");
			origin("-C", work, "commit", "--quiet", "-m", name);
			const sha = origin("-C", work, "rev-parse", "HEAD");
			origin("worktree", "remove", "--force", work);
			return sha;
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};
	/** GitHub's PR at `head`, its base branch at `base`. */
	const github = (head: string, base = pr.mergeBase, state = "OPEN") => {
		pr.scenario({
			prs: {
				12: {
					view: prView({
						headRefOid: head,
						baseRefName: "main",
						baseRefOid: base,
						state,
					} as never),
				},
			},
		});
	};
	const pushed = (head: string, base?: string) => {
		origin("update-ref", "refs/pull/12/head", head);
		github(head, base);
	};
	const input = (
		head: string,
		extra: Partial<SetTriageInput> = {},
	): SetTriageInput => ({
		head,
		// As `triage` gives it, unless a test says another.
		base: s.info().head?.mergeBase ?? s.snapshot().base,
		summary: `Of ${head.slice(0, 7)}.`,
		dimensions: [dimension("blast-radius", 4)],
		value: [],
		safety: [],
		asks: [],
		recommendation: { path: "prepare", reason: "It is large" },
		...extra,
	});
	const analyze = async (head: string, extra?: Partial<SetTriageInput>) => {
		const check = await triage().set(input(head, extra), AGENT);
		expect(check, JSON.stringify(check)).toMatchObject({ stored: true });
	};
	/** Patch set 1, by a mark on its first cluster. */
	const start = async () => {
		const { revision } = s.snapshot();
		const key = (await s.review()).files[0]?.clusters[0]?.key ?? "";
		await s.setStates(revision, [{ key, state: "reviewed" }]);
		expect(s.info().patchset).toBe(1);
	};
	/** What the page shows of the analysis. */
	const says = ({ head, analysis }: TriageView) => ({
		head,
		of: analysis?.head,
		older: analysis?.older,
		patchset: analysis?.patchset,
	});
	/** All that the triage may not move: the patch sets, Files changed, the marks and the since view. */
	const standing = async () => {
		const { patchset, patchsets, snapshotHead, snapshotBase } = s.info();
		return {
			patchset,
			patchsets: patchsets.map(({ commits: _, ...p }) => p),
			snapshotHead,
			snapshotBase,
			progress: await s.progressTip(),
			review: await s.review(),
			marked: (await s.coverage()).view.progress,
		};
	};

	it("on patch set 1, a push the session heard of: the older analysis says so, a new one is of the push, and nothing else moves", async () => {
		await start();
		await analyze(first);
		expect(says(await triage().read())).toEqual({
			head: first,
			of: first,
			older: false,
			patchset: 1,
		});
		const before = await standing();
		const head = pr.moveHead({ "later.txt": "later\nmore\n" });
		// Not heard of yet: the triage stays as it was.
		expect((await triage().read()).head).toBe(first);
		await s.checkHead();

		expect(says(await triage().read())).toEqual({
			head,
			of: first,
			older: true,
			patchset: 1,
		});
		expect(await triage().standing()).toMatchObject({ head, analyzed: false });
		expect(await triage().forAgent()).toMatchObject({
			head,
			size: { files: 3 },
		});
		// The agent's diff, whatever it is by default.
		const diff = await s.agentDiff({ to: "triage" });
		expect(diff).toMatchObject({ head, base: pr.mergeBase, to: null });
		expect(diff.files.map((f) => f.path)).toContain("later.txt");
		expect((await s.agentDiff({})).head).toBe(first);
		await expect(s.agentDiff({ from: "last", to: "triage" })).rejects.toThrow(
			/leave from out/,
		);
		// Its sources are looked up in the push's own diff.
		const source = { file: "later.txt", range: [1, 2] as [number, number] };
		const value = [{ title: "It is new", details: "", sources: [source] }];
		await analyze(head, { value });
		const view = await triage().read();
		expect(says(view)).toEqual({
			head,
			of: head,
			older: false,
			patchset: null,
		});
		expect(view.sourceFiles).toEqual(["later.txt"]);
		expect(view.size?.files).toBe(3);
		expect(await triage().standing()).toMatchObject({ head, analyzed: true });

		// An edit and a path of the push, neither a verdict.
		const edited = await triage().edit({
			head,
			analysis: view.analysis?.id ?? "",
			target: { kind: "dimension", id: "blast-radius" },
			field: "score",
			value: 2,
		});
		expect(edited.analysis?.dimensions[0]?.score.value).toBe(2);
		await triage().choose({ head, path: "quick" });
		expect(await standing()).toEqual(before);
		expect(before.patchsets).toHaveLength(1);
	});

	it("with no patch set, the review stays on what it shows and starts none", async () => {
		await analyze(first);
		const before = await standing();
		const head = pr.moveHead({ "later.txt": "later\n" });
		await s.checkHead();
		expect(says(await triage().read())).toMatchObject({ head, older: true });
		await analyze(head);
		expect(says(await triage().read())).toMatchObject({
			head,
			of: head,
			older: false,
			patchset: null,
		});
		expect(await standing()).toEqual(before);
		expect(before.patchset).toBeNull();
	});

	it("a write on the head before the push is refused, naming the new one, and stores nothing", async () => {
		await start();
		await analyze(first);
		const head = pr.moveHead({ "later.txt": "later\n" });
		await s.checkHead();
		const { rev } = await triage().read();
		const refused = { name: "TriageHeadError", head };
		const ask = { target: { kind: "ask" as const }, value: "Mine" };
		await expect(
			triage().edit({ head: first, analysis: null, added: true, ...ask }),
		).rejects.toMatchObject(refused);
		await expect(
			triage().choose({ head: first, path: "quick" }),
		).rejects.toMatchObject(refused);
		await expect(triage().set(input(first), AGENT)).rejects.toMatchObject(
			refused,
		);
		expect((await triage().read()).rev).toBe(rev);
	});

	it("a push whose commits can't be fetched: the triage stays whole on the head it has, and moves on once they can", async () => {
		await start();
		await analyze(first);
		const gone = "9".repeat(40);
		github(gone);
		await expect(s.checkHead()).rejects.toThrow();
		expect(s.info().currentHead).toBe(gone);
		expect(says(await triage().read())).toMatchObject({
			head: first,
			older: false,
		});
		expect(await triage().forAgent()).toMatchObject({
			head: first,
			size: { files: 2 },
		});
		await triage().choose({ head: first, path: "quick" });

		const head = pr.moveHead({ "later.txt": "later\n" });
		await s.checkHead();
		expect(says(await triage().read())).toMatchObject({ head, older: true });
	});

	it("a push whose diff can't be made: whole on the head it has, not tried again at every read", async () => {
		const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
		await start();
		await analyze(first);
		const head = pr.moveHead({ "later.txt": "later\n" });
		await s.checkHead();
		builds.fail = true;
		for (let i = 0; i < 3; i++) {
			const view = await triage().read();
			expect(says(view)).toMatchObject({ head: first, older: false });
			expect(view.size?.files).toBe(2);
		}
		expect(builds.made).toHaveLength(1);
		expect(warned).toHaveBeenCalledTimes(1);
		builds.fail = false;
		const now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now + 10 * 60_000);
		expect(says(await triage().read())).toMatchObject({ head, older: true });
	});

	it("a rebase and a push with the base merged in: each is the head, with its own merge base and files", async () => {
		await start();
		await analyze(first);
		const main = commitOn(pr.mergeBase, "main.txt", "main\n");
		pr.moveMain(main);
		const rebased = commitOn(main, "a.txt", "rebased\n");
		pushed(rebased, main);
		await s.checkHead();
		expect(says(await triage().read())).toMatchObject({
			head: rebased,
			older: true,
		});
		await analyze(rebased);
		const view = await triage().read();
		expect(view.analysis).toMatchObject({ base: main, older: false });
		// main.txt is the base's, never the PR's.
		expect(view.size?.files).toBe(1);

		const merged = origin(
			"commit-tree",
			`${first}^{tree}`,
			"-p",
			first,
			"-p",
			main,
			"-m",
			"merge main",
		);
		pushed(merged, main);
		await s.checkHead();
		expect(says(await triage().read())).toMatchObject({
			head: merged,
			of: rebased,
			older: true,
		});
		expect(await triage().forAgent()).toMatchObject({ head: merged });
	});

	it("a base that took in the PR's first commit, the head as it was: the analysis is older, and a new one has the new base", async () => {
		const h2 = pr.moveHead({ "later.txt": "later\n" });
		github(h2);
		await s.refresh();
		await start();
		await analyze(h2);
		pr.moveMain(first);
		github(h2, first);
		await s.checkHead();
		expect(says(await triage().read())).toMatchObject({
			head: h2,
			of: h2,
			older: true,
		});
		expect(await triage().forAgent()).toMatchObject({ size: { files: 1 } });
		// The agent's way to that diff, which the reviewer's patch set isn't.
		const diff = await s.agentDiff({ to: "triage" });
		expect(diff.base).toBe(first);
		await analyze(h2);
		expect((await triage().read()).analysis).toMatchObject({
			base: first,
			older: false,
		});
		expect(s.info()).toMatchObject({ patchset: 1, snapshotBase: pr.mergeBase });
	});

	it("a force-push back to patch set 1's head: its analysis is the head's again", async () => {
		await start();
		await analyze(first);
		const head = pr.moveHead({ "later.txt": "later\n" });
		await s.checkHead();
		await analyze(head);
		pushed(first);
		await s.checkHead();
		expect(says(await triage().read())).toEqual({
			head: first,
			of: first,
			older: false,
			patchset: 1,
		});
	});

	it("once merged, the last analysis stays, whatever patch set the review is on", async () => {
		await start();
		await analyze(first);
		const head = pr.moveHead({ "later.txt": "later\n" });
		await s.checkHead();
		await analyze(head);
		github(head, pr.mergeBase, "MERGED");
		await s.checkHead();
		expect((await triage().read()).analysis).toMatchObject({
			head,
			older: false,
		});
		// And one of a push before the last says that it is.
		github("9".repeat(40), pr.mergeBase, "MERGED");
		await s.checkHead();
		expect((await triage().read()).analysis).toMatchObject({
			head,
			older: true,
		});
	});

	/** Sends the page's asks back, or prepares with them, on `head`. */
	const post = async (
		path: "send-back" | "prepare",
		head: string,
		text = "Please split it",
	) => {
		const { asks } = await triage().edit({
			head,
			analysis: null,
			target: { kind: "ask" },
			added: true,
			value: text,
		});
		return triage().choose({
			head,
			path,
			asks: asks.map((k) => ({ id: k.id, text: k.text.value })),
			clientId: `tri.${asks.at(-1)?.id}`,
		});
	};

	it("the base moves between the agent's read and its write: refused as a moved head is, dry too, and nothing is stored", async () => {
		const head = pr.moveHead({ "later.txt": "later\n" });
		await s.refresh();
		const read = await triage().forAgent();
		expect(read).toMatchObject({
			head,
			base: pr.mergeBase,
			size: { files: 3 },
		});
		pr.moveMain(first);
		github(head, first);
		await s.checkHead();
		const { rev } = await triage().read();
		for (const dryRun of [true, false]) {
			await expect(
				triage().set(input(head, { base: read.base, dryRun }), AGENT),
			).rejects.toMatchObject({ name: "TriageHeadError", head, base: first });
		}
		expect((await triage().read()).rev).toBe(rev);
		const again = await triage().forAgent();
		expect(again).toMatchObject({ head, base: first, size: { files: 1 } });
		await analyze(head, { base: again.base });
	});

	describe("once merged, on patch set 1, with the last analysis of the push", () => {
		const evidence = (file: string) => ({
			value: [{ title: file, details: "", sources: [{ file }] }],
		});
		/** Sent back at patch set 1, pushed, analyzed, merged. */
		const merged = async (base = pr.mergeBase) => {
			await start();
			await analyze(first);
			const head = pr.moveHead({ "later.txt": "later\n", "new.txt": null });
			await s.checkHead();
			await analyze(head, evidence("later.txt"));
			github(head, base, "MERGED");
			await s.checkHead();
			return head;
		};

		it("its evidence is looked up in the push's files, never patch set 1's", async () => {
			const head = await merged();
			const view = await triage().read();
			expect(view.head).toBe(first);
			expect(view.analysis).toMatchObject({ head, older: false });
			expect(view).toMatchObject({
				sourcesHead: head,
				sourceFiles: ["later.txt"],
			});
			// So is it in a session that never read the push.
			await s.close();
			s = await Session.open(pr.arg, process.cwd());
			expect(await triage().read()).toMatchObject({
				sourcesHead: head,
				sourceFiles: ["later.txt"],
			});
		});

		it("merged by a merge commit, Files changed still has the push's diff, against the base GitHub recorded", async () => {
			const head = await merged();
			pr.moveMain(head);
			await s.refresh();
			expect(await triage().read()).toMatchObject({
				sourcesHead: head,
				sourceFiles: ["later.txt"],
			});
		});

		it("merged by a merge commit whose base GitHub doesn't name, Files changed has no diff at that head: no file is said to be in one", async () => {
			const head = await merged("");
			// Until a Refresh fetches the base, Files changed has it still.
			expect((await triage().read()).sourceFiles).toEqual(["later.txt"]);
			pr.moveMain(head);
			await s.refresh();
			expect(await triage().read()).toMatchObject({
				sourcesHead: head,
				sourceFiles: [],
			});
		});

		it("files that couldn't be read are said to be unknown, never none; read again later", async () => {
			vi.spyOn(console, "warn").mockImplementation(() => {});
			const head = await merged();
			await s.close();
			s = await Session.open(pr.arg, process.cwd());
			builds.fail = true;
			expect(await triage().read()).toMatchObject({
				sourcesHead: head,
				sourceFiles: [],
				sourceFilesFailed: true,
			});
			builds.fail = false;
			const now = Date.now();
			vi.spyOn(Date, "now").mockImplementation(() => now + 10 * 60_000);
			const view = await triage().read();
			expect(view.sourceFiles).toEqual(["later.txt"]);
			expect(view).not.toHaveProperty("sourceFilesFailed");
		});

		it("the agent's head, base, analysis and diff are one head's", async () => {
			await merged();
			const read = await triage().forAgent();
			expect(read).toMatchObject({ head: first, base: pr.mergeBase });
			expect(read.analysis).toMatchObject({ head: first, older: false });
			expect((await s.agentDiff({ to: "triage" })).head).toBe(first);
		});
	});

	it("once merged, a Send Back on its last push still reads as one, with no analysis of that push", async () => {
		await start();
		await analyze(first);
		const head = pr.moveHead({ "later.txt": "later\n" });
		await s.checkHead();
		await post("send-back", head);
		expect((await triage().read()).sentBack).toBeNull();
		github(head, pr.mergeBase, "MERGED");
		await s.checkHead();
		const view = await triage().read();
		expect(view.path).toMatchObject({ path: "send-back", head });
		expect(view.sentBack).toBeNull();
		expect(view.analysis).toMatchObject({ head: first, older: true });
	});

	it("merged past a Send Back before the review moved on: the agent, on the Send Back's own head, is asked for no report", async () => {
		await start();
		await analyze(first);
		await post("send-back", first);
		const head = pr.moveHead({ "later.txt": "later\n" });
		github(head, pr.mergeBase, "MERGED");
		await s.checkHead();
		// The page is of the PR's last push; the agent's analysis isn't.
		expect((await triage().read()).sentBack).toMatchObject({ head: first });
		const read = await triage().forAgent();
		expect(read).toMatchObject({ head: first, sentBack: null });
		await analyze(first, { summary: "Read again." });
		expect((await triage().forAgent()).analysis).toMatchObject({
			head: first,
			summary: { value: "Read again." },
		});
	});

	it("merged after a force-push back: the analysis of the last push is shown, not the one stored last", async () => {
		await start();
		await analyze(first);
		const head = pr.moveHead({ "later.txt": "later\n" });
		await s.checkHead();
		await analyze(head);
		pushed(first);
		await s.checkHead();
		github(first, pr.mergeBase, "MERGED");
		await s.checkHead();
		expect((await triage().read()).analysis).toMatchObject({
			head: first,
			older: false,
		});
	});

	it("a push read by the triage alone is let go once the next one comes; one that was viewed is kept", async () => {
		await start();
		const lines = (head: string) =>
			s.fileHunks(snapshotId(pr.mergeBase, head), 0);
		const second = pr.moveHead({ "b.txt": "b\n" });
		await s.checkHead();
		await triage().read();
		const third = pr.moveHead({ "c.txt": "c\n" });
		await s.checkHead();
		await triage().read();
		await expect(lines(second)).rejects.toThrow(/another snapshot/);
		// Viewed: it isn't made again, and stays.
		builds.made = [];
		await s.viewHead(third);
		expect(builds.made).toEqual([]);
		pr.moveHead({ "d.txt": "d\n" });
		await s.checkHead();
		await triage().read();
		expect((await lines(third)).hunks.length).toBeGreaterThan(0);
		expect((await lines(first)).hunks.length).toBeGreaterThan(0);
	});

	it("Prepare after a push is of the push, with asks or without: the same patch set, the same marks", async () => {
		const outcome = async (prepare: (head: string) => Promise<unknown>) => {
			await start();
			const head = pr.moveHead({ "later.txt": "later\n" });
			await s.checkHead();
			expect(await prepare(head)).toMatchObject({ asked: true });
			const { patchset, snapshotHead, patchsets, headMoved } = s.info();
			expect(snapshotHead).toBe(head);
			const { files, progress } = await s.review();
			return {
				patchset,
				headMoved,
				patchsets: patchsets.map((p) => [p.number, p.since, p.shape]),
				progress,
				files: files.map((f) => [
					f.path,
					f.clusters.map((c) => [c.key, c.state]),
				]),
			};
		};
		const none = await outcome((head) =>
			triage().choose({ head, path: "prepare" }),
		);
		expect(none).toMatchObject({ patchset: 2, headMoved: false });
		expect(none.progress.clusters.reviewed).toBe(1);
		await pr.cleanup();
		pr = createPrFixture();
		s = await Session.open(pr.arg, process.cwd());
		expect(await outcome((head) => post("prepare", head))).toEqual(none);
	});

	it("Prepare on the head before a push is refused, and starts nothing", async () => {
		await start();
		const head = pr.moveHead({ "later.txt": "later\n" });
		await s.checkHead();
		await expect(
			triage().choose({ head: first, path: "prepare" }),
		).rejects.toMatchObject({ name: "TriageHeadError", head });
		expect(s.info()).toMatchObject({ patchset: 1, snapshotHead: first });
		expect(await s.agent?.threads()).toEqual([]);
	});

	it("an earlier push's diff that is ready after the newest one's never takes the triage back", async () => {
		const second = pr.moveHead({ "b.txt": "b\n" });
		let release = () => {};
		builds.held.set(second, new Promise((r) => (release = r)));
		await s.checkHead();
		const slow = triage().read();
		await vi.waitFor(() => expect(builds.made).toHaveLength(1));
		const third = pr.moveHead({ "c.txt": "c\n" });
		await s.checkHead();
		expect((await triage().read()).head).toBe(third);
		release();
		expect(await slow).toMatchObject({ head: third, size: { files: 4 } });
		await triage().read();
		expect(builds.made).toHaveLength(2);
	});

	describe("Prepare with the review not on the head shown: nothing is asked, and why", () => {
		const nothingAsked = async () =>
			expect(await s.agent?.threads()).toEqual([]);

		it("the PR is back on an earlier patch set's head: that one is read-only", async () => {
			await start();
			const head = pr.moveHead({ "later.txt": "later\n" });
			await s.checkHead();
			await post("send-back", head);
			expect(s.info()).toMatchObject({ patchset: 2 });
			pushed(first);
			await s.checkHead();
			const answer = await triage().choose({ head: first, path: "prepare" });
			expect(answer).not.toHaveProperty("asked");
			expect(answer.askFailed).toBe(
				"Patch set 1 is read-only, as patch set 2 is the latest",
			);
			// Pressing again says the same: the page doesn't ask for it.
			expect(answer.askOver).toBe(true);
			expect(s.info()).toMatchObject({ patchset: 2, snapshotHead: head });
			await nothingAsked();

			// With asks the Comment stands, and the agent isn't asked either.
			const posted = await post("prepare", first, "And this");
			expect(posted.review?.url).toContain("#pullrequestreview-");
			expect(posted).not.toHaveProperty("asked");
			expect(posted.askFailed).toBe(answer.askFailed);
			await nothingAsked();
		});

		it("its patch set can't be started; pressed again, it is asked", async () => {
			await start();
			const head = pr.moveHead({ "later.txt": "later\n" });
			await s.checkHead();
			const fails = vi
				.spyOn(ReviewService.prototype, "ensurePatchset")
				.mockRejectedValue(new Error("No space left on device"));
			const answer = await triage().choose({ head, path: "prepare" });
			expect(answer).not.toHaveProperty("asked");
			expect(answer.askFailed).toBe(
				"This push's patch set couldn't be started: No space left on device",
			);
			expect(answer).not.toHaveProperty("askOver");
			expect(s.info()).toMatchObject({ patchset: 1, snapshotHead: first });
			await nothingAsked();
			fails.mockRestore();
			const again = await triage().choose({ head, path: "prepare" });
			expect(again).toMatchObject({ asked: true });
			expect(s.info()).toMatchObject({ patchset: 2, snapshotHead: head });
		});
	});

	it("the push's diff is made once, and only for who reads the triage", async () => {
		await start();
		await analyze(first);
		const reads = async () => {
			const spawns = countSpawns();
			try {
				for (let i = 0; i < 3; i++) await triage().read();
				return [...spawns.shapes].sort();
			} finally {
				spawns.stop();
			}
		};
		await triage().read();
		const usual = await reads();
		const head = pr.moveHead({ "later.txt": "later\n" });
		await s.checkHead();
		await s.review();
		await triage().landing();
		await triage().revision();
		expect(builds.made).toEqual([]);
		await Promise.all([triage().read(), triage().read()]);
		expect(builds.made).toEqual([`${pr.mergeBase}..${head}`]);
		expect(await reads()).toEqual(usual);
		expect(builds.made).toHaveLength(1);
	});

	it("a Send Back on the push starts its patch set, with the marks and Files changed as a verdict from Final Verdict leaves them", async () => {
		const marks = async () => {
			const { revision, files, progress } = await s.review();
			return {
				revision,
				progress,
				files: files.map((f) => [
					f.path,
					f.clusters.map((c) => [c.key, c.state]),
				]),
			};
		};
		const outcome = async (send: (head: string) => Promise<unknown>) => {
			await start();
			const head = pr.moveHead({ "later.txt": "later\n" });
			await s.checkHead();
			await send(head);
			const { patchset, snapshotHead, patchsets, headMoved } = s.info();
			expect(snapshotHead).toBe(head);
			return {
				patchset,
				headMoved,
				patchsets: patchsets.map((p) => [p.number, p.since, p.shape]),
				...(await marks()),
			};
		};
		const sentBack = await outcome(async (head) => {
			const { asks } = await triage().edit({
				head,
				analysis: null,
				target: { kind: "ask" },
				added: true,
				value: "Please split it",
			});
			await triage().choose({
				head,
				path: "send-back",
				asks: asks.map(({ id, text }) => ({ id, text: text.value })),
				clientId: `tri.${asks[0]?.id}`,
			});
			expect(says(await triage().read()).head).toBe(head);
		});
		await pr.cleanup();
		pr = createPrFixture();
		s = await Session.open(pr.arg, process.cwd());
		const verdict = await outcome((commit) =>
			s.submitVerdict({
				clientId: "v1",
				event: "REQUEST_CHANGES",
				body: "1. Please split it",
				commit,
				attemptedAt: new Date().toISOString(),
				retry: false,
			}),
		);
		const plain = ({ revision: _, ...rest }: typeof verdict) => rest;
		expect(plain(sentBack)).toEqual(plain(verdict));
		expect(sentBack).toMatchObject({ patchset: 2, headMoved: false });
		// The mark on patch set 1 is carried, as the lines didn't change.
		expect(sentBack.progress.clusters.reviewed).toBe(1);
	});
});
