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
import type { DiffLine, RereviewAnswer, ReviewView } from "../shared/types";
import { analyse, hunkText } from "./agent/reads";
import { Session } from "./session";

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

/*
 * CAR-332 / CAR-331 / CAR-444: the since view's old side is the compared
 * patch set's file, line for line, and it shows only what changed since.
 * A file PS2 left unreviewed whose PS3 renames its class (two one-line
 * edits) and rewrites the methods below: the lines unchanged since PS2
 * are context on both sides (or in the gaps), so they anchor the
 * alignment, and the two renamed lines pair as git pairs them. Those
 * lines are still to read in the full diff (principle 2), never here.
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

describe("the since view's old side is the compared patch set's file, and it shows only what changed since (CAR-332, CAR-444)", () => {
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
		return { s, view, since, answer, ps2, ps3 };
	}

	const oldLines = PS2.split("\n").slice(0, -1);
	const newLines = PS3.split("\n").slice(0, -1);
	const oldNo = (text: string) => oldLines.indexOf(text) + 1;
	const newNo = (text: string) => newLines.indexOf(text) + 1;

	it("every hunk's old side is PS2's lines, in order, none missing; its changed rows are git's diff of PS2 and PS3, nothing else", async () => {
		const { since, ps2, ps3 } = await since2();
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
		expect(changedOf(since.hunks)).toEqual(gitChanged(ps2, ps3, PATH));
		// The decorator, unchanged since PS2 and never reviewed there: an
		// unchanged row, on both sides.
		const deco = since.hunks
			.flatMap((h) => h.lines)
			.find((l) => l.text === "@dataclasses.dataclass(frozen=True)");
		expect(deco).toMatchObject({
			kind: "context",
			oldNo: oldNo("@dataclasses.dataclass(frozen=True)"),
			newNo: newNo("@dataclasses.dataclass(frozen=True)"),
		});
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

	const repoGit = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: pr.repo.path,
			encoding: "utf8",
			env: testGitEnv(),
		}).trim();
	/** git's diff of two commits' file, as changed lines: `-old` and `+new` numbers. */
	const gitChanged = (from: string, to: string, path: string) => {
		const out: string[] = [];
		const diff = repoGit("diff", "-U0", from, to, "--", path);
		for (const m of diff.matchAll(
			/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm,
		)) {
			const [o, oc = "1", n, nc = "1"] = m.slice(1);
			for (let i = 0; i < Number(oc); i++) out.push(`-${Number(o) + i}`);
			for (let i = 0; i < Number(nc); i++) out.push(`+${Number(n) + i}`);
		}
		return out.sort();
	};
	/** The since view's changed rows, as gitChanged names them. */
	const changedOf = (hunks: readonly { lines: DiffLine[] }[]) =>
		hunks
			.flatMap((h) => h.lines)
			.flatMap((l) =>
				l.kind === "del"
					? [`-${l.oldNo}`]
					: l.kind === "add"
						? [`+${l.newNo}`]
						: [],
			)
			.sort();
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

	it("rebased onto a moved base, an unchanged file and a changed one, both unreviewed at PS2: the unchanged one shows nothing, the changed one's left side is PS2's file, aligned, line for line (CAR-374, CAR-444)", async () => {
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
		expect(repoGit("rev-parse", `${ps3}:${PATH}`)).toBe(
			repoGit("rev-parse", `${ps2}:${PATH}`),
		);
		// The file byte-identical since PS2: nothing to show, nothing to count.
		const same = await s.interdiffHunks(
			2,
			view.revision,
			fileOf(view, PATH).index,
		);
		expect(same.hunks).toEqual([]);
		expect(same.pieces ?? []).toEqual([]);
		expect(openUnits(answer, view, PATH)).toEqual([]);
		// The changed file: PS2's lines on the left, every hunk's old span
		// whole, and only git's change of PS2 and PS3 (RATE) changed.
		const ps2Lines = TAX2.split("\n").slice(0, -1);
		const since = await s.interdiffHunks(
			2,
			view.revision,
			fileOf(view, TAX).index,
		);
		expect(since.hunks.length).toBeGreaterThan(0);
		for (const hunk of since.hunks) {
			const left = hunk.lines.filter(
				(l): l is DiffLine & { oldNo: number } => l.oldNo !== undefined,
			);
			expect(left.map((l) => l.oldNo)).toEqual(
				Array.from({ length: hunk.oldCount }, (_, i) => hunk.oldStart + i),
			);
			for (const l of left) expect(l.text).toBe(ps2Lines[l.oldNo - 1]);
		}
		expect(changedOf(since.hunks)).toEqual(["+1", "-1"]);
		expect(gitChanged(ps2, ps3, TAX)).toEqual(["+1", "-1"]);
		// Both files are still to read in the full diff (principle 2).
		for (const path of [PATH, TAX]) {
			expect(
				fileOf(view, path).clusters.some((c) => c.state === "unreviewed"),
			).toBe(true);
		}
	});

	it("the since view counts only its rows: ticking every box finishes it there, and the full diff still has the lines left unreviewed at PS2", async () => {
		const { s, view, since, answer } = await since2();
		expect(openUnits(answer, view).length).toBeGreaterThan(0);
		const after = await tickEveryPiece(s, view, since.pieces ?? []);
		expect(openUnits(answer, after)).toEqual([]);
		// Lines unchanged since PS2 were never reviewed: still to read there.
		expect(fileOf(after).clusters.some((c) => c.state === "unreviewed")).toBe(
			true,
		);
		expect(after.progress.lines.reviewed).toBeLessThan(
			after.progress.lines.total,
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
			if (
				sincePieceState(cluster, p, view.sinceMarks, 2, PATH) !== "unreviewed"
			) {
				continue;
			}
			// As the page does: a piece's rest with it (CAR-429).
			view = await s.setStates(
				view.revision,
				sincePieceChanges(cluster, p, view.sinceMarks, 2, PATH),
			);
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

	const openUnits = (answer: RereviewAnswer, view: ReviewView, path = PATH) =>
		sinceUnits(
			answer.files,
			2,
			(i) => view.files.find((f) => f.index === i)?.clusters ?? [],
			view.sinceMarks,
		).filter((u) => u.path === path && u.open > 0);
});
