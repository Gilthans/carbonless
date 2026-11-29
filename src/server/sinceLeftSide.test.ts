import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS } from "../../test/git-fixture";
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
const PATH = "src/stats/report.py";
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
	"from shapes import Box",
	"",
	"",
	"@dataclasses.dataclass(frozen=True)",
];
const FIELDS = [
	"    frame_id: str",
	"    expected: Sequence[Box]",
	"    found: Sequence[Box]",
	"    size: Optional[int]",
	"",
	"    @classmethod",
	"    def of_sample(",
	"        cls,",
	"        sample: object,",
	"        found: Iterable[Box],",
	"        size: Optional[int],",
];
const BODY = [
	"        return cls(",
	"            frame_id=sample.id,",
	"            expected=sample.boxes,",
	"            found=list(found),",
	"            size=size,",
	"        )",
	"",
];
const PS2 = file(
	...HEAD,
	...IMPORTS,
	"class FrameScore:",
	...FIELDS,
	'    ) -> "FrameScore":',
	...BODY,
	"    def hits(self, threshold: float) -> int:",
	"        return sum(1 for b in self.found if b.score >= threshold)",
	"",
	"    def misses(self, threshold: float) -> int:",
	"        return len(self.expected) - self.hits(threshold)",
);
const PS3 = file(
	...HEAD,
	"    Sized,",
	...IMPORTS,
	"class ImageScore:",
	...FIELDS,
	'    ) -> "ImageScore":',
	...BODY,
	'    def results(self, thresholds: Sequence[float]) -> "Results":',
	"        return Results(hits=[self.count(t) for t in thresholds])",
	"",
	"    def count(self, threshold: float) -> int:",
	"        matched = [b for b in self.found if b.score >= threshold]",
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
			oldNo("class FrameScore:"),
			newNo("class ImageScore:"),
		]);
		expect(pairs).toContainEqual([
			oldNo('    ) -> "FrameScore":'),
			newNo('    ) -> "ImageScore":'),
		]);
		const text = since.hunks.map(hunkText).join("\n");
		expect(text).toContain(
			[
				" @dataclasses.dataclass(frozen=True)",
				"-class FrameScore:",
				"+class ImageScore:",
				"     frame_id: str",
			].join("\n"),
		);
		expect(text).toContain(
			[
				"         size: Optional[int],",
				'-    ) -> "FrameScore":',
				'+    ) -> "ImageScore":',
				"         return cls(",
			].join("\n"),
		);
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
