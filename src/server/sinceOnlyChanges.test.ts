import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prView } from "../../test/fake-gh/scenario";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../test/pr-fixture";
import {
	type SincePiece,
	sinceOnlyPieces,
	sinceOnlyState,
	sincePieceChanges,
	sincePieceState,
	sinceToggleChange,
	sinceUnits,
} from "../shared/pieces";
import type { FileHunks, RereviewAnswer, ReviewView } from "../shared/types";
import { Session } from "./session";

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

/*
 * CAR-444: the since view shows only what changed between the two patch
 * sets. A changed line of the viewed snapshot (against the base) that is
 * unchanged since PS1 but was left unreviewed there has no row in it:
 * the since view's counts, boxes and finishing leave it out, and the full
 * diff still has it to read (principle 2).
 *
 * The added case (gallery #58): the base's blank after `count: int` is
 * PS1's line 6 (context). PS2 inserts `Totals`, which starts like the old
 * `Result`; git matches the base's blank to PS2's line 3, so PS2's line 10
 * (PS1's line 6, unchanged since) is an added line, never reviewed.
 */
const file = (...body: string[]) => `${body.join("\n")}\n`;
const BASE = file(
	"class Result:",
	"    count: int",
	"",
	"    def total(self):",
	"        return self.count",
);
const PS1 = file(
	"class Result(Base):",
	"    count: int = 0",
	"",
	"    def add(self):",
	"        return 2",
	"",
	"    def total(self):",
	"        return self.count",
);
const PS2 = file(
	"class Totals:",
	"    count: int",
	"",
	"",
	"class Result(Base):",
	"    count: int = 0",
	"",
	"    def add(self):",
	"        return 3",
	"",
	"    def total(self):",
	"        return self.count",
);
const PATH = "src/result.py";
/** The same three files the other way round: a base line removed, not added. */
const REMOVED = { base: PS2, ps1: PS1, ps2: BASE };
describe("lines unchanged since PS1 but unreviewed there show only in the full diff (CAR-444)", () => {
	let pr: PrFixture;
	beforeEach(() => {
		pr = createPrFixture();
	});
	afterEach(() => pr.cleanup());

	const repoGit = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: pr.repo.path,
			encoding: "utf8",
			env: testGitEnv(),
		}).trim();
	/** A commit on `parent` with these files (a worktree of the GitHub-side repo). */
	const commitOn = (parent: string, files: Record<string, string>) => {
		const dir = mkdtempSync(join(tmpdir(), "crb-orphan-"));
		repoGit("worktree", "add", "--quiet", "--detach", dir, parent);
		const w = (...args: string[]) =>
			execFileSync("git", args, {
				cwd: dir,
				encoding: "utf8",
				env: testGitEnv(),
			}).trim();
		for (const [name, content] of Object.entries(files)) {
			mkdirSync(dirname(join(dir, name)), { recursive: true });
			writeFileSync(join(dir, name), content);
		}
		w("add", "--all");
		w("commit", "--quiet", "-m", "change");
		const sha = w("rev-parse", "HEAD");
		repoGit("worktree", "remove", "--force", dir);
		rmSync(dir, { recursive: true, force: true });
		return sha;
	};
	/** The PR's head is `head` (GitHub's ref and the fake gh's view). */
	const push = (head: string) => {
		repoGit("update-ref", "refs/pull/12/head", head);
		pr.scenario({
			prs: {
				12: { view: prView({ headRefOid: head, baseRefName: "main" }) },
			},
		});
		return head;
	};
	const settled = async (s: Session, head: string) => {
		for (;;) {
			const answer = await s.rereview(1, { head });
			if (!("pending" in answer)) return answer;
			await new Promise((r) => setTimeout(r, 20));
		}
	};
	const fileOf = (view: ReviewView) => {
		const f = view.files.find((f) => f.path === PATH);
		if (!f) throw new Error(`no ${PATH}`);
		return f;
	};

	/**
	 * Main gets `base`, PS1 (`ps1`) is pushed and reviewed whole, then PS2
	 * (`ps2`, built on PS1 unless `rebase` moves main first) is viewed since PS1.
	 */
	async function toPs2(
		texts: { base: string; ps1: string; ps2: string },
		rebase?: (text: string) => string,
	) {
		const base = commitOn(pr.mergeBase, { [PATH]: texts.base });
		pr.moveMain(base);
		const ps1 = push(commitOn(base, { [PATH]: texts.ps1 }));
		const s = await Session.open(pr.arg, process.cwd());
		const first = await s.review();
		await s.setStates(
			first.revision,
			first.files.flatMap((f) =>
				f.clusters.map((c) => ({ key: c.key, state: "reviewed" as const })),
			),
		);
		let parent = ps1;
		let ps2Text = texts.ps2;
		if (rebase) {
			const moved = commitOn(base, { [PATH]: rebase(texts.base) });
			pr.moveMain(moved);
			parent = moved;
			ps2Text = rebase(texts.ps2);
		}
		const head = push(commitOn(parent, { [PATH]: ps2Text }));
		await s.checkHead();
		const answer = await settled(s, head);
		expect(answer.interdiff).toBe("available");
		const view = await s.viewHead(head);
		const since = await s.interdiffHunks(1, view.revision, fileOf(view).index);
		return { s, view, since, answer };
	}

	/** Ticks every since-view piece of the file, as the page does. */
	async function tickEveryPiece(
		s: Session,
		start: ReviewView,
		pieces: readonly SincePiece[],
	): Promise<ReviewView> {
		let view = start;
		const clusterOf = (key: string | undefined) =>
			fileOf(view).clusters.find((c) => c.key === key);
		for (const p of pieces) {
			const cluster = clusterOf(p.key);
			if (!cluster || !p.owns) continue;
			if (
				sincePieceState(cluster, p, view.sinceMarks, 1, PATH) !== "unreviewed"
			) {
				continue;
			}
			// As the page does: a piece's rest with it (CAR-429).
			view = await s.setStates(
				view.revision,
				sincePieceChanges(cluster, p, view.sinceMarks, 1, PATH),
			);
		}
		const keys = new Set(fileOf(view).clusters.map((c) => c.key));
		for (const p of sinceOnlyPieces(pieces, keys)) {
			if (sinceOnlyState(view.sinceMarks, 1, PATH, p) !== "unreviewed") {
				continue;
			}
			view = await s.setStates(view.revision, [
				sinceToggleChange(view.sinceMarks, 1, PATH, p),
			]);
		}
		return view;
	}

	/** The since view's units of the file still to read. */
	const openUnits = (answer: RereviewAnswer, view: ReviewView) =>
		sinceUnits(
			answer.files,
			1,
			(i) => view.files.find((f) => f.index === i)?.clusters ?? [],
			view.sinceMarks,
		).filter((u) => u.path === PATH && u.open > 0);

	/** The since view's changed rows, as text: what changed since PS1, nothing else. */
	const changedRows = (since: FileHunks) =>
		since.hunks.flatMap((h) =>
			h.lines
				.filter((l) => l.kind !== "context")
				.map(
					(l) => `${l.kind} ${l.kind === "add" ? l.newNo : l.oldNo}: ${l.text}`,
				),
		);

	/** The full diff's lines of the file not marked yet. */
	const fullLeft = (view: ReviewView) =>
		fileOf(view).clusters.reduce(
			(n, c) =>
				n +
				c.lines -
				(c.reviewedLines ?? []).reduce((m, [a, b]) => m + b - a, 0),
			0,
		);

	it("an added line unchanged since PS1, never reviewed there: no row in the since view; ticking every box finishes the since view, the full diff still has it to read", async () => {
		const { s, view, since, answer } = await toPs2({
			base: BASE,
			ps1: PS1,
			ps2: PS2,
		});
		const cluster = fileOf(view).clusters.find((c) => c.newStart === 4);
		expect(cluster?.added).toHaveLength(7);
		// Only PS2's own changes: `Totals` added, `return 2` -> `return 3`.
		expect(changedRows(since)).toEqual([
			"add 1: class Totals:",
			"add 2:     count: int",
			"add 3: ",
			"add 4: ",
			"del 5:         return 2",
			"add 9:         return 3",
		]);
		// Line 10 is unchanged since PS1: a context row where a hunk shows it.
		for (const l of since.hunks.flatMap((h) => h.lines)) {
			if (l.newNo === 10) expect(l.kind).toBe("context");
		}
		// The answer's pieces are the hunks' (the counts go by them).
		expect(answer.files.find((f) => f.path === PATH)?.pieces).toEqual(
			since.pieces,
		);
		const after = await tickEveryPiece(s, view, since.pieces ?? []);
		// The since view counts only its rows: nothing left there...
		expect(openUnits(answer, after)).toEqual([]);
		// ...while the full diff still has line 10 to read (principle 2).
		const left = fileOf(after).clusters.find((c) => c.key === cluster?.key);
		expect(left?.state).toBe("unreviewed");
		expect(fullLeft(after)).toBeGreaterThan(0);
		expect(after.progress.lines.reviewed).toBeLessThan(
			after.progress.lines.total,
		);
	});

	it("a removed base line unchanged since PS1, never reviewed there: no row in the since view; the full diff still has it to read", async () => {
		const { s, view, since, answer } = await toPs2(REMOVED);
		// PS2's diff removes base lines 4-10; the last, a blank, is PS1's
		// line 6 (context there) and unchanged since.
		const cluster = fileOf(view).clusters.find((c) => c.oldStart === 4);
		expect(cluster?.removed).toHaveLength(7);
		// No removed row without a line of PS1's (a base line only).
		expect(
			since.hunks
				.flatMap((h) => h.lines)
				.filter((l) => l.kind === "del" && l.oldNo === undefined),
		).toEqual([]);
		const after = await tickEveryPiece(s, view, since.pieces ?? []);
		expect(openUnits(answer, after)).toEqual([]);
		expect(
			fileOf(after).clusters.find((c) => c.key === cluster?.key)?.state,
		).toBe("unreviewed");
		expect(after.progress.lines.reviewed).toBeLessThan(
			after.progress.lines.total,
		);
	});

	it("a file unchanged since an unreviewed PS1 shows nothing in the since view and counts nothing there; the full diff still has every line of it to read", async () => {
		const DOC = "docs/guide.md";
		const doc = file("# Guide", "", "Read this first.", "", "- one", "- two");
		const base = commitOn(pr.mergeBase, { [PATH]: BASE });
		pr.moveMain(base);
		const ps1 = push(commitOn(base, { [PATH]: PS1, [DOC]: doc }));
		const s = await Session.open(pr.arg, process.cwd());
		const first = await s.review();
		// PS1: the other file reviewed, the doc not; PS2 changes only the other.
		await s.setStates(
			first.revision,
			fileOf(first).clusters.map((c) => ({
				key: c.key,
				state: "reviewed" as const,
			})),
		);
		const head = push(commitOn(ps1, { [PATH]: PS2 }));
		await s.checkHead();
		const answer = await settled(s, head);
		const view = await s.viewHead(head);
		const index = view.files.find((f) => f.path === DOC)?.index as number;
		const since = await s.interdiffHunks(1, view.revision, index);
		expect(since.hunks).toEqual([]);
		expect(since.pieces ?? []).toEqual([]);
		const entry = answer.files.find((f) => f.path === DOC);
		expect(entry?.pieces ?? []).toEqual([]);
		// Its clusters are none of the since view's, nor its verdict line's.
		expect(entry?.clusters.every((c) => c.unchangedSince)).toBe(true);
		expect(
			sinceUnits(
				answer.files,
				1,
				(i) => view.files.find((f) => f.index === i)?.clusters ?? [],
				view.sinceMarks,
			).filter((u) => u.path === DOC),
		).toEqual([]);
		// The full diff: every line of it still to read.
		const full = view.files.find((f) => f.path === DOC);
		expect(full?.clusters.every((c) => c.state === "unreviewed")).toBe(true);
	});

	it("works across a rebase: the base moved on between PS1 and PS2", async () => {
		// Main moves on away from the PR's lines: PS2 is rebased onto it.
		const later = (text: string) => `${text}\n\ndef helper():\n    return 1\n`;
		const { s, view, since, answer } = await toPs2(
			{ base: BASE, ps1: PS1, ps2: PS2 },
			later,
		);
		expect(answer.shape.code).not.toBe("S1");
		for (const l of since.hunks.flatMap((h) => h.lines)) {
			if (l.newNo === 10) expect(l.kind).toBe("context");
		}
		const after = await tickEveryPiece(s, view, since.pieces ?? []);
		expect(openUnits(answer, after)).toEqual([]);
		expect(after.progress.lines.reviewed).toBeLessThan(
			after.progress.lines.total,
		);
	});
});
