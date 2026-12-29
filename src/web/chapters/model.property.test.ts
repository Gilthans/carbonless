import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	type FileHold,
	isChapterId,
	type PageChapter,
} from "../../shared/chapters";
import { contains, fromIndexes, size, union } from "../../shared/lineRanges";
import {
	changeFor,
	marksOf,
	sinceMarkRest,
	toggleChange,
} from "../../shared/pieces";
import { reviewProgress } from "../../shared/progress";
import type {
	ClusterView,
	Counts,
	FileView,
	ReviewView,
	StateChange,
} from "../../shared/types";
import { overlayReview, type PendingChange } from "../files/stateSync";
import { pageSections, type SplitModel, splitModel, UNPLACED } from "./model";
import { chapter, file, fileLevel, ID, lines, split } from "./modelFixture";

/**
 * The invariant on the page (spec, "The invariant, and how it is
 * enforced"): whatever a split holds (rows in two holds, rows outside the
 * diff, unknown paths, holds on a chapter with subchapters, an empty
 * split), every changed line of every file is in exactly one part, and
 * the parts' counts add up to the whole PR's, for any marks.
 */

const PATHS = ["src/a.ts", "src/b.ts", "test/c.ts", "src/d.ts"];

type Mark = "n" | "r" | "x";

/** A cluster's shape and a mark per line; a whole mark sometimes. */
const clusterArb = fc.record({
	gap: fc.nat({ max: 4 }),
	removed: fc.nat({ max: 4 }),
	added: fc.nat({ max: 4 }),
	marks: fc.array(fc.constantFrom<Mark>("n", "n", "r", "x"), {
		minLength: 8,
		maxLength: 8,
	}),
	whole: fc.constantFrom("lines", "lines", "reviewed", "crossed", "reviewedX"),
	whitespaceOnly: fc.boolean(),
});

const fileArb = fc.record({
	fileLevel: fc.constantFrom("none", "none", "n", "r"),
	clusters: fc.array(clusterArb, { maxLength: 5 }),
});

/** Files of distinct paths, keys unique across the review. */
const filesArb = fc
	.array(fileArb, { minLength: 1, maxLength: PATHS.length })
	.map((specs) =>
		specs.map((spec, index): FileView => {
			const clusters: ClusterView[] = [];
			if (spec.fileLevel !== "none") {
				clusters.push(
					fileLevel(`f${index}`, {
						state: spec.fileLevel === "r" ? "reviewed" : "unreviewed",
					}),
				);
			}
			let old = 1;
			let fresh = 1;
			spec.clusters.forEach((c, k) => {
				old += c.gap;
				fresh += c.gap;
				const removed = c.added + c.removed === 0 ? 1 : c.removed;
				const n = removed + c.added;
				let view = lines(`c${index}.${k}`, old, removed, fresh, c.added, {
					...(c.whitespaceOnly ? { whitespaceOnly: true } : {}),
				});
				const marks = c.marks.slice(0, n);
				const idx = (m: Mark) =>
					fromIndexes(marks.flatMap((x, i) => (x === m ? [i] : [])));
				if (c.whole === "reviewed") view = { ...view, state: "reviewed" };
				else if (c.whole === "crossed") {
					view = { ...view, state: "crossed-off" };
				} else if (c.whole === "reviewedX" && size(idx("x")) < n) {
					const x = idx("x");
					view = {
						...view,
						state: "reviewed",
						...(x.length > 0 ? { crossedLines: x } : {}),
					};
				} else {
					const change = changeFor(view, idx("r"), idx("x"));
					view = {
						...view,
						state: change.state,
						...(change.reviewedLines
							? { reviewedLines: change.reviewedLines }
							: {}),
						...(change.crossedLines
							? { crossedLines: change.crossedLines }
							: {}),
					};
				}
				clusters.push(view);
				old += removed;
				fresh += c.added;
			});
			return file(index, PATHS[index] as string, clusters);
		}),
	);

/**
 * Ranges as a forged event might carry them: any order, overlapping, out
 * of range, and some no range at all (fractional, reversed, huge).
 */
const rangesArb = fc.array(
	fc.oneof(
		{
			weight: 8,
			arbitrary: fc
				.tuple(
					fc.integer({ min: -2, max: 40 }),
					fc.integer({ min: 0, max: 12 }),
				)
				.map(([s, n]): [number, number] => [s, s + n]),
		},
		{
			weight: 1,
			arbitrary: fc
				.integer({ min: 0, max: 40 })
				.map((s): [number, number] => [s + 0.5, s + 2]),
		},
		{
			weight: 1,
			arbitrary: fc
				.integer({ min: 1, max: 40 })
				.map((s): [number, number] => [s + 3, s]),
		},
		{
			weight: 1,
			arbitrary: fc
				.integer({ min: 0, max: 40 })
				.map((s): [number, number] => [s, 2 ** 53 + 2]),
		},
	),
	{ maxLength: 4 },
);

const holdArb: fc.Arbitrary<FileHold> = fc.record(
	{
		path: fc.constantFrom(...PATHS, "src/unknown.ts"),
		old: rangesArb,
		new: rangesArb,
		test: fc.constant(true as const),
	},
	{ requiredKeys: ["path"] },
);

const leafArb = fc.array(holdArb, { maxLength: 4 });

const splitArb = fc
	.array(
		fc.record({
			files: leafArb,
			subs: fc.array(
				fc.record({
					files: leafArb,
					bad: fc.constantFrom(false, false, false, true),
				}),
				{ maxLength: 2 },
			),
			housekeeping: fc.boolean(),
			repeat: fc.constantFrom(false, false, false, true),
			bad: fc.constantFrom(false, false, false, false, false, true),
		}),
		{ maxLength: 4 },
	)
	.map((specs) => {
		let n = 0;
		let housekept = false;
		const chapters = specs.map((s): PageChapter => {
			// A repeated id: the first chapter's again; a bad one: upper case.
			const id = s.repeat && n > 0 ? ID("ch0") : ID(`ch${n}`);
			n++;
			const subs = s.subs.map((sub) => {
				const sid = ID(`ch${n++}`);
				return chapter(sub.bad ? sid.toUpperCase() : sid, sub.files);
			});
			const hk = s.housekeeping && !housekept;
			housekept ||= hk;
			return chapter(s.bad ? id.toUpperCase() : id, s.files, {
				...(subs.length > 0 ? { chapters: subs } : {}),
				...(hk ? { housekeeping: true } : {}),
			});
		});
		return split(chapters);
	});

/** Every section of the model, chapters' then Unplaced's. */
const sections = (m: SplitModel) => [
	...m.chapters.flatMap((c) => c.sections),
	...(m.unplaced ? [m.unplaced] : []),
];

const add = (a: Counts, b: Counts): Counts => ({
	total: a.total + b.total,
	reviewed: a.reviewed + b.reviewed,
	crossedOff: a.crossedOff + b.crossedOff,
});
const ZERO: Counts = { total: 0, reviewed: 0, crossedOff: 0 };

/** Each cluster line's owners, "key:index" (a file-level cluster: "key:file"). */
function owners(m: SplitModel): Map<string, string[]> {
	const out = new Map<string, string[]>();
	const note = (id: string, chapterId: string) =>
		out.set(id, [...(out.get(id) ?? []), chapterId]);
	for (const s of sections(m)) {
		for (const part of s.parts) {
			expect(part.chapter).toBe(s.id);
			for (const p of part.pieces) {
				for (const [a, b] of p.owns) {
					for (let i = a; i < b; i++) note(`${p.key}:${i}`, part.chapter);
				}
			}
			for (const k of part.whole) note(`${k}:file`, part.chapter);
		}
	}
	return out;
}

const RUNS = { numRuns: 300, seed: 537 };

/** How often the generators drew each forged shape (each has a floor). */
function forged(
	sp: { chapters: PageChapter[] },
	drawn: Record<string, number>,
): void {
	const all = sp.chapters.flatMap((c) => [c, ...(c.chapters ?? [])]);
	const ranges = all.flatMap((c) =>
		c.files.flatMap((h) => [...(h.old ?? []), ...(h.new ?? [])]),
	);
	const count = (key: string, hit: boolean) => {
		if (hit) drawn[key] = (drawn[key] ?? 0) + 1;
	};
	count(
		"fractional",
		ranges.some(([a, b]) => !Number.isInteger(a) || !Number.isInteger(b)),
	);
	count(
		"reversed",
		ranges.some(([a, b]) => a > b),
	);
	count(
		"huge",
		ranges.some(([, b]) => b > Number.MAX_SAFE_INTEGER),
	);
	count("repeated id", new Set(all.map((c) => c.id)).size < all.length);
	count(
		"bad top-level id",
		sp.chapters.some((c) => !isChapterId(c.id)),
	);
	count(
		"bad subchapter id",
		sp.chapters.some((c) => (c.chapters ?? []).some((d) => !isChapterId(d.id))),
	);
}

describe("chapters model: every changed line in exactly one part", () => {
	it("whatever the split holds", () => {
		const drawn: Record<string, number> = {};
		fc.assert(
			fc.property(filesArb, splitArb, (files, sp) => {
				forged(sp, drawn);
				const m = splitModel(sp, files);
				const seen = owners(m);
				let expected = 0;
				for (const f of files) {
					for (const c of f.clusters) {
						if (c.kind === "file") {
							expected++;
							const o = seen.get(`${c.key}:file`);
							expect(o, `${c.key} file-level`).toHaveLength(1);
							expect(m.chapterOf(f.index, "old", 0)).toBe(o?.[0]);
							continue;
						}
						for (let i = 0; i < c.lines; i++) {
							expected++;
							const o = seen.get(`${c.key}:${i}`);
							expect(o, `${c.key}:${i}`).toHaveLength(1);
							const removed = c.removed.length;
							const row =
								i < removed
									? m.chapterOf(f.index, "old", c.oldStart + i)
									: m.chapterOf(f.index, "new", c.newStart + i - removed);
							expect(row).toBe(o?.[0]);
						}
					}
					// partsOf names the same parts the sections hold.
					const listed = m.partsOf(f.index);
					expect(new Set(listed.map((p) => p.chapter)).size).toBe(
						listed.length,
					);
					expect(listed.filter((p) => p.chapter === UNPLACED).length).toBe(
						sections(m)
							.find((s) => s.id === UNPLACED)
							?.parts.filter((p) => p.index === f.index).length ?? 0,
					);
				}
				expect(seen.size).toBe(expected);
				// Every section is on exactly one page.
				const paged = m.chapters.flatMap((c) =>
					pageSections(m, c.chapter.id).map((s) => s.id),
				);
				expect(new Set(paged).size).toBe(paged.length);
				// Nothing names a chapter outside the split but Unplaced.
				for (const p of sections(m).flatMap((s) => s.parts)) {
					expect(m.pageOf(p.chapter)).toBeDefined();
				}
			}),
			RUNS,
		);
		// Each forged shape was drawn often enough to matter.
		for (const key of [
			"fractional",
			"reversed",
			"huge",
			"repeated id",
			"bad top-level id",
			"bad subchapter id",
		]) {
			expect(drawn[key] ?? 0, key).toBeGreaterThanOrEqual(20);
		}
	});

	it("a part is done exactly when every line it owns is marked and its file-level clusters are", () => {
		fc.assert(
			fc.property(filesArb, splitArb, (files, sp) => {
				const m = splitModel(sp, files);
				const byKey = new Map(
					files.flatMap((f) => f.clusters.map((c) => [c.key, c] as const)),
				);
				for (const part of sections(m).flatMap((s) => s.parts)) {
					const marked =
						part.pieces.every((p) => {
							const { reviewed, crossed } = marksOf(
								byKey.get(p.key) as ClusterView,
							);
							return contains(union(reviewed, crossed), p.owns);
						}) &&
						part.whole.every(
							(k) => (byKey.get(k) as ClusterView).state !== "unreviewed",
						);
					expect(part.counted.done, `${part.chapter} of ${part.index}`).toBe(
						marked,
					);
				}
			}),
			RUNS,
		);
	});

	it("the sections' line counts add up to the whole PR's, for any marks", () => {
		fc.assert(
			fc.property(filesArb, splitArb, (files, sp) => {
				const m = splitModel(sp, files);
				const whole = reviewProgress(files);
				expect(m.all).toEqual(whole);
				const fromSections = sections(m).reduce(
					(n, s) => add(n, s.progress.lines),
					ZERO,
				);
				expect(fromSections).toEqual(whole.lines);
				const fromChapters = m.chapters.reduce(
					(n, c) => add(n, c.progress.lines),
					m.unplaced?.progress.lines ?? ZERO,
				);
				expect(fromChapters).toEqual(whole.lines);
				const fromParts = sections(m)
					.flatMap((s) => s.parts)
					.reduce((n, p) => n + p.lines, 0);
				expect(fromParts).toBe(whole.lines.total);
				// A done file's parts are done; a file with anything unmarked
				// has a part that is not (principle 2: never looks finished).
				for (const f of files) {
					const parts = m.partsOf(f.index);
					if (f.done) expect(parts.every((p) => p.counted.done)).toBe(true);
					const l = reviewProgress([f]).lines;
					const open =
						l.reviewed + l.crossedOff < l.total ||
						f.clusters.some(
							(c) => c.kind === "file" && c.state === "unreviewed",
						);
					if (open) expect(parts.some((p) => !p.counted.done)).toBe(true);
				}
			}),
			RUNS,
		);
	});
});

/** The review with `change` applied, as the page applies a pending one. */
function apply(view: ReviewView, change: StateChange): ReviewView {
	const pending = new Map<string, PendingChange>([
		[
			change.key,
			{ change, revision: view.revision, path: "", version: 1, since: 0 },
		],
	]);
	return overlayReview(view, pending);
}

const reviewOf = (files: FileView[]): ReviewView =>
	({
		revision: "r1",
		files,
		progress: reviewProgress(files),
	}) as unknown as ReviewView;

const unmarked = (files: FileView[]): FileView[] =>
	files.map((f) =>
		file(
			f.index,
			f.path,
			f.clusters.map(
				({ reviewedLines: _, crossedLines: __, ...c }): ClusterView => ({
					...c,
					state: "unreviewed",
				}),
			),
		),
	);

const clusterIn = (view: ReviewView, key: string): ClusterView =>
	view.files
		.flatMap((f) => f.clusters)
		.find((c) => c.key === key) as ClusterView;

describe("chapters model: marking every part", () => {
	it("ticking every piece of every part reviews every cluster, and only that", () => {
		fc.assert(
			fc.property(filesArb, splitArb, (marked, sp) => {
				const files = unmarked(marked);
				let view = reviewOf(files);
				const m = splitModel(sp, files);
				for (const s of sections(m)) {
					for (const part of s.parts) {
						for (const p of part.pieces) {
							view = apply(view, toggleChange(clusterIn(view, p.key), p.owns));
						}
						for (const k of part.whole) {
							view = apply(view, toggleChange(clusterIn(view, k)));
						}
					}
				}
				for (const f of view.files) {
					for (const c of f.clusters) {
						expect(c.state, c.key).toBe("reviewed");
						expect(c.reviewedLines).toBeUndefined();
						expect(c.crossedLines).toBeUndefined();
					}
				}
				expect(view.files.map((f) => f.path)).toEqual(files.map((f) => f.path));
			}),
			RUNS,
		);
	});

	it("marking the rest of every part marks every line and keeps what was crossed off", () => {
		fc.assert(
			fc.property(filesArb, splitArb, (files, sp) => {
				let view = reviewOf(files);
				const m = splitModel(sp, files);
				for (const s of sections(m)) {
					for (const part of s.parts) {
						const f = view.files.find(
							(x) => x.index === part.index,
						) as FileView;
						for (const change of sinceMarkRest(
							f.clusters,
							part.pieces,
							"reviewed",
						)) {
							view = apply(view, change);
						}
					}
				}
				const before = reviewProgress(files).lines;
				const after = reviewProgress(view.files).lines;
				expect(after.total).toBe(before.total);
				expect(after.crossedOff).toBe(before.crossedOff);
				expect(after.reviewed + after.crossedOff).toBe(after.total);
			}),
			RUNS,
		);
	});
});
