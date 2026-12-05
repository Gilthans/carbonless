import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prView } from "../../test/fake-gh/scenario";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../test/pr-fixture";
import {
	pieceState,
	type SincePiece,
	sinceOnlyPieces,
	sinceOnlyState,
	sinceToggleChange,
	sinceUnits,
	toggleChange,
} from "../shared/pieces";
import type { DiffLine, RereviewAnswer, ReviewView } from "../shared/types";
import { analyse, hunkText, orphanRanges } from "./agent/reads";
import { Session } from "./session";

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

/*
 * CAR-332 / CAR-331: the since view's old side is the compared patch
 * set's file, line for line. A file PS2 left unreviewed (every line of it
 * "not reviewed in PS2") whose PS3 renames its class (two one-line edits)
 * and rewrites the methods below: the lines unchanged since PS2 are
 * context on both sides, so they anchor the alignment, and the two
 * renamed lines pair as git pairs them. They still read as not reviewed
 * in PS2 (principle 2).
 */
const file = (...body: string[]) => `${body.join("\n")}\n`;
const PATH = "src/shop/billing.py";
const HEAD = [
	"import dataclasses",
	"from typing import (",
	"    Iterable,",
	"    Optional,",
];
const IMPORTS = [
	"    Sequence,",
	")",
	"",
	"from shop import Item",
	"",
	"",
	"@dataclasses.dataclass(frozen=True)",
];
const FIELDS = [
	"    order_id: str",
	"    items: Sequence[Item]",
	"    lines: Sequence[Item]",
	"    currency: Optional[str]",
	"",
	"    @classmethod",
	"    def from_row(",
	"        cls,",
	"        row: object,",
	"        lines: Iterable[Item],",
	"        currency: Optional[str],",
];
const BODY = [
	"        return cls(",
	"            order_id=row.id,",
	"            items=row.items,",
	"            lines=list(lines),",
	"            currency=currency,",
	"        )",
	"",
];
const PS2 = file(
	...HEAD,
	...IMPORTS,
	"class Order:",
	...FIELDS,
	'    ) -> "Order":',
	...BODY,
	"    def hits(self, threshold: float) -> int:",
	"        return sum(1 for i in self.lines if i.price >= threshold)",
	"",
	"    def misses(self, threshold: float) -> int:",
	"        return len(self.items) - self.hits(threshold)",
);
const PS3 = file(
	...HEAD,
	"    Sized,",
	...IMPORTS,
	"class Invoice:",
	...FIELDS,
	'    ) -> "Invoice":',
	...BODY,
	'    def results(self, thresholds: Sequence[float]) -> "Totals":',
	"        return Totals(hits=[self.count(t) for t in thresholds])",
	"",
	"    def count(self, threshold: float) -> int:",
	"        matched = [i for i in self.lines if i.price >= threshold]",
	"        return len(matched)",
);

describe("the since view's old side is the compared patch set's file (CAR-332)", () => {
	let pr: PrFixture;
	beforeEach(() => {
		pr = createPrFixture();
	});
	afterEach(() => pr.cleanup());

	const fileOf = (view: ReviewView, path = PATH) => {
		const f = view.files.find((f) => f.path === path);
		if (!f) throw new Error(`no ${path}`);
		return f;
	};
	const settled = async (s: Session, from: number, head: string) => {
		for (;;) {
			const answer = await s.rereview(from, { head });
			if (!("pending" in answer)) return answer;
			await new Promise((r) => setTimeout(r, 20));
		}
	};
	/** Marks every cluster of `path` reviewed on this snapshot (starts its patch set). */
	const review = (s: Session, view: ReviewView, path: string) =>
		s.setStates(
			view.revision,
			fileOf(view, path).clusters.map((c) => ({
				key: c.key,
				state: "reviewed" as const,
			})),
		);

	/**
	 * PS1 adds the file (and the fixture's own); only a.txt is reviewed.
	 * PS2 changes new.txt only, which is reviewed: the file is left
	 * unreviewed at PS2. PS3 renames the class and rewrites its methods.
	 */
	async function since2() {
		pr.moveHead({ [PATH]: PS2 });
		const s = await Session.open(pr.arg, process.cwd());
		await review(s, await s.review(), "a.txt");
		const ps2 = pr.moveHead({ "new.txt": "new.txt changed at PS2\n" });
		await s.checkHead();
		await review(s, await s.viewHead(ps2), "new.txt");
		const ps3 = pr.moveHead({ [PATH]: PS3 });
		await s.checkHead();
		const answer = await settled(s, 2, ps3);
		expect(answer.interdiff).toBe("available");
		const view = await s.viewHead(ps3);
		const since = await s.interdiffHunks(2, view.revision, fileOf(view).index);
		return { s, view, since, answer };
	}

	const oldLines = PS2.split("\n").slice(0, -1);
	const newLines = PS3.split("\n").slice(0, -1);
	const oldNo = (text: string) => oldLines.indexOf(text) + 1;
	const newNo = (text: string) => newLines.indexOf(text) + 1;

	it("every hunk's old side is PS2's lines, in order, none missing; the unchanged ones stay not reviewed in PS2 on the right", async () => {
		const { since } = await since2();
		expect(since.hunks.length).toBeGreaterThan(0);
		for (const hunk of since.hunks) {
			const left = hunk.lines.filter(
				(l): l is DiffLine & { oldNo: number } => l.oldNo !== undefined,
			);
			// The hunk's old span, line for line (none dropped, none twice).
			expect(left.map((l) => l.oldNo)).toEqual(
				Array.from({ length: hunk.oldCount }, (_, i) => hunk.oldStart + i),
			);
			expect(left.map((l) => l.text)).toEqual(
				left.map((l) => oldLines[l.oldNo - 1]),
			);
		}
		// The decorator, unchanged since PS2 and never reviewed there: on
		// both sides, still an orphan row (not reviewed in PS2) on the right.
		const deco = since.hunks
			.flatMap((h) => h.lines)
			.find((l) => l.text === "@dataclasses.dataclass(frozen=True)");
		expect(deco).toMatchObject({
			kind: "add",
			orphan: true,
			oldNo: oldNo("@dataclasses.dataclass(frozen=True)"),
			newNo: newNo("@dataclasses.dataclass(frozen=True)"),
		});
		const deco12 = newNo("@dataclasses.dataclass(frozen=True)");
		const notReviewed = orphanRanges(since.hunks);
		expect(
			notReviewed?.RIGHT.some(([a, b]) => a <= deco12 && deco12 <= b),
		).toBe(true);
	});

	it("the renamed lines pair as git pairs them, the unchanged lines between them context (CAR-331)", async () => {
		const { since } = await since2();
		const { pairs } = analyse(since.hunks);
		expect(pairs).toContainEqual([
			oldNo("class Order:"),
			newNo("class Invoice:"),
		]);
		expect(pairs).toContainEqual([
			oldNo('    ) -> "Order":'),
			newNo('    ) -> "Invoice":'),
		]);
		const text = since.hunks.map(hunkText).join("\n");
		expect(text).toContain(
			[
				" @dataclasses.dataclass(frozen=True)",
				"-class Order:",
				"+class Invoice:",
				"     order_id: str",
			].join("\n"),
		);
		expect(text).toContain(
			[
				"         currency: Optional[str],",
				'-    ) -> "Order":',
				'+    ) -> "Invoice":',
				"         return cls(",
			].join("\n"),
		);
	});

	/** Every hunk's old side is PS2's lines in order; no one-sided added row (CAR-332, CAR-374). */
	const expectPs2OnTheLeft = (
		hunks: { lines: DiffLine[]; oldStart: number; oldCount: number }[],
	) => {
		expect(hunks.length).toBeGreaterThan(0);
		for (const hunk of hunks) {
			const left = hunk.lines.filter(
				(l): l is DiffLine & { oldNo: number } => l.oldNo !== undefined,
			);
			expect(left.map((l) => l.oldNo)).toEqual(
				Array.from({ length: hunk.oldCount }, (_, i) => hunk.oldStart + i),
			);
			expect(left.map((l) => l.text)).toEqual(
				left.map((l) => oldLines[l.oldNo - 1]),
			);
			expect(
				hunk.lines.filter((l) => l.kind === "add" && l.oldNo === undefined),
			).toEqual([]);
		}
	};

	const repoGit = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: pr.repo.path,
			encoding: "utf8",
			env: testGitEnv(),
		}).trim();
	/** A commit on `parent` with these files (a worktree of the GitHub-side repo). */
	const commitOn = (parent: string, files: Record<string, string>) => {
		const dir = mkdtempSync(join(tmpdir(), "crb-since-left-"));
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

	it("rebased onto a moved base, a file byte-identical since PS2 and unreviewed there: PS2's file on the left, no one-sided rows (CAR-374)", async () => {
		pr.moveHead({ [PATH]: PS2 });
		const s = await Session.open(pr.arg, process.cwd());
		await review(s, await s.review(), "a.txt");
		const ps2 = pr.moveHead({ "new.txt": "new.txt changed at PS2\n" });
		await s.checkHead();
		await review(s, await s.viewHead(ps2), "new.txt");
		// Main moves on elsewhere; PS3 is PS2 rebased onto it: every PR
		// file as PS2 has it, the billing file byte for byte.
		const moved = commitOn(pr.mergeBase, {
			"docs/notes.txt": "main moved on\n",
		});
		pr.moveMain(moved);
		const prFiles = repoGit("diff", "--name-only", pr.mergeBase, ps2)
			.split("\n")
			.filter(Boolean);
		const ps3 = commitOn(
			moved,
			Object.fromEntries(
				prFiles.map((f) => [f, `${repoGit("show", `${ps2}:${f}`)}\n`]),
			),
		);
		expect(repoGit("rev-parse", `${ps3}:${PATH}`)).toBe(
			repoGit("rev-parse", `${ps2}:${PATH}`),
		);
		repoGit("update-ref", "refs/pull/12/head", ps3);
		pr.scenario({
			prs: { 12: { view: prView({ headRefOid: ps3, baseRefName: "main" }) } },
		});
		await s.checkHead();
		const answer = await settled(s, 2, ps3);
		expect(answer.interdiff).toBe("available");
		const view = await s.viewHead(ps3);
		const since = await s.interdiffHunks(2, view.revision, fileOf(view).index);
		expectPs2OnTheLeft(since.hunks);
		// The agent's diff text (what the buddy's diff tool reads): every
		// line unchanged, none a one-sided addition.
		const text = since.hunks.map(hunkText).join("\n").split("\n");
		expect(text.filter((l) => /^[+-]/.test(l))).toEqual([]);
		// Still not reviewed in PS2, on the right (principle 2).
		expect(since.hunks.flatMap((h) => h.lines).some((l) => l.orphan)).toBe(
			true,
		);
		const after = await tickEveryPiece(s, view, since.pieces ?? []);
		expect(openUnits(answer, after)).toEqual([]);
	});

	it("rebased onto a moved base, an unchanged file and a changed one, both unreviewed at PS2: each left side is PS2's file, line for line (CAR-374)", async () => {
		const TAX = "src/shop/tax.py";
		const TAX2 = file(
			"RATE = 0.17",
			"",
			"def tax(amount: float) -> float:",
			"    return amount * RATE",
			"",
			"def gross(amount: float) -> float:",
			"    return amount + tax(amount)",
		);
		const TAX3 = file(
			"RATE = 0.18",
			"",
			"def tax(amount: float) -> float:",
			"    return amount * RATE",
			"",
			"def gross(amount: float) -> float:",
			"    return amount + tax(amount)",
		);
		pr.moveHead({ [PATH]: PS2, [TAX]: TAX2 });
		const s = await Session.open(pr.arg, process.cwd());
		await review(s, await s.review(), "a.txt");
		const ps2 = pr.moveHead({ "new.txt": "new.txt changed at PS2\n" });
		await s.checkHead();
		await review(s, await s.viewHead(ps2), "new.txt");
		const moved = commitOn(pr.mergeBase, {
			"docs/notes.txt": "main moved on\n",
		});
		pr.moveMain(moved);
		const prFiles = repoGit("diff", "--name-only", pr.mergeBase, ps2)
			.split("\n")
			.filter(Boolean);
		const ps3 = commitOn(moved, {
			...Object.fromEntries(
				prFiles.map((f) => [f, `${repoGit("show", `${ps2}:${f}`)}\n`]),
			),
			[TAX]: TAX3,
		});
		repoGit("update-ref", "refs/pull/12/head", ps3);
		pr.scenario({
			prs: { 12: { view: prView({ headRefOid: ps3, baseRefName: "main" }) } },
		});
		await s.checkHead();
		const answer = await settled(s, 2, ps3);
		expect(answer.interdiff).toBe("available");
		const view = await s.viewHead(ps3);
		for (const [path, ps2Text] of [
			[PATH, PS2],
			[TAX, TAX2],
		] as const) {
			const ps2Lines = ps2Text.split("\n").slice(0, -1);
			const since = await s.interdiffHunks(
				2,
				view.revision,
				fileOf(view, path).index,
			);
			// Every left row, across the file's hunks: PS2's line at its number.
			const left = since.hunks
				.flatMap((h) => h.lines)
				.filter(
					(l): l is DiffLine & { oldNo: number } => l.oldNo !== undefined,
				);
			for (const l of left) expect(l.text).toBe(ps2Lines[l.oldNo - 1]);
			for (const hunk of since.hunks) {
				const own = hunk.lines.filter((l) => l.oldNo !== undefined);
				expect(own.map((l) => l.oldNo)).toEqual(
					Array.from({ length: hunk.oldCount }, (_, i) => hunk.oldStart + i),
				);
				// No line of PS2's file is drawn as a one-sided addition.
				expect(
					hunk.lines.filter(
						(l) =>
							l.kind === "add" &&
							l.oldNo === undefined &&
							ps2Lines[(l.newNo as number) - 1] === l.text,
					),
				).toEqual([]);
			}
		}
	});

	it("counts stay whole: ticking every box finishes the file", async () => {
		const { s, view, since, answer } = await since2();
		// The rows not reviewed in PS2 are still pieces of their own.
		expect((since.pieces ?? []).some((p) => p.orphan)).toBe(true);
		const after = await tickEveryPiece(s, view, since.pieces ?? []);
		expect(openUnits(answer, after)).toEqual([]);
		expect(fileOf(after).clusters.every((c) => c.state === "reviewed")).toBe(
			true,
		);
	});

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
			if (pieceState(cluster, p.owns) !== "unreviewed") continue;
			view = await s.setStates(view.revision, [toggleChange(cluster, p.owns)]);
		}
		const keys = new Set(fileOf(view).clusters.map((c) => c.key));
		for (const p of sinceOnlyPieces(pieces, keys)) {
			if (sinceOnlyState(view.sinceMarks, 2, PATH, p) !== "unreviewed") {
				continue;
			}
			view = await s.setStates(view.revision, [
				sinceToggleChange(view.sinceMarks, 2, PATH, p),
			]);
		}
		return view;
	}

	const openUnits = (answer: RereviewAnswer, view: ReviewView) =>
		sinceUnits(
			answer.files,
			2,
			(i) => view.files.find((f) => f.index === i)?.clusters ?? [],
			view.sinceMarks,
		).filter((u) => u.path === PATH && u.open > 0);
});
