import { describe, expect, it } from "vitest";
import { reviewProgress } from "../../shared/progress";
import type { ClusterView, FileView } from "../../shared/types";
import {
	type FilePart,
	nextUnread,
	pageParts,
	pageSections,
	splitModel,
	UNPLACED,
} from "./model";
import { chapter, file, fileLevel, ID, lines, split } from "./modelFixture";

const A = ID("a");
const B = ID("b");
const C = ID("c");
const A1 = ID("a1");
const A2 = ID("a2");
const H = ID("h");

// src/a.ts: c1 removes old 10-11 and adds new 10-12 (line index 0-1
// removed, 2-4 added); c2 adds new 31-32.
const a = (c1: Partial<ClusterView> = {}, c2: Partial<ClusterView> = {}) =>
	file(0, "src/a.ts", [
		lines("c1", 10, 2, 10, 3, c1),
		lines("c2", 30, 0, 31, 2, c2),
	]);
// src/b.ts: a rename (file-level) and c3 (old 5, new 5).
const b = (f1: Partial<ClusterView> = {}) =>
	file(1, "src/b.ts", [fileLevel("f1", f1), lines("c3", 5, 1, 5, 1)]);

const WHOLE_A = {
	path: "src/a.ts",
	old: [[10, 12]],
	new: [
		[10, 13],
		[31, 33],
	],
} as const;

const partOf = (parts: FilePart[], chapterId: string) =>
	parts.find((p) => p.chapter === chapterId);

const clone = <T>(v: T): T => structuredClone(v);

describe("splitModel", () => {
	it("a file whole in one chapter is one entire part that counts as the file", () => {
		const files = [a({ state: "reviewed" }), b()];
		const m = splitModel(split([chapter(A, [clone(WHOLE_A) as never])]), files);
		const parts = m.partsOf(0);
		expect(parts).toHaveLength(1);
		const [part] = parts as [FilePart];
		expect(part.chapter).toBe(A);
		expect(part.entire).toBe(true);
		expect(part.lines).toBe(7);
		expect(part.others).toEqual([]);
		expect(reviewProgress([part.counted])).toEqual(
			reviewProgress([files[0] as FileView]),
		);
		expect(part.pieces.map((p) => p.key)).toEqual(["c1", "c2"]);
		expect(part.pieces[0]?.owns).toEqual([[0, 5]]);
	});

	it("a cluster cut between two chapters gives two pieces whose lines add up, each with its own state", () => {
		const m = splitModel(
			split([
				chapter(A, [{ path: "src/a.ts", new: [[10, 12]] }]),
				chapter(B, [
					{
						path: "src/a.ts",
						old: [[10, 12]],
						new: [
							[12, 13],
							[31, 33],
						],
					},
				]),
			]),
			[a({ reviewedLines: [[2, 4]] }), b()],
		);
		const pa = partOf(m.partsOf(0), A) as FilePart;
		const pb = partOf(m.partsOf(0), B) as FilePart;
		expect(pa.pieces).toEqual([{ key: "c1", owns: [[2, 4]] }]);
		expect(pb.pieces).toEqual([
			{
				key: "c1",
				owns: [
					[0, 2],
					[4, 5],
				],
			},
			{ key: "c2", owns: [[0, 2]] },
		]);
		expect(pa.lines + pb.lines).toBe(7);
		expect(pa.counted.clusters[0]?.state).toBe("reviewed");
		expect(pb.counted.clusters[0]?.state).toBe("unreviewed");
		expect(pa.entire).toBe(false);
		expect(pa.others).toEqual([{ chapter: B, lines: 5 }]);
		expect(pb.others).toEqual([{ chapter: A, lines: 2 }]);
	});

	it("a partly marked cluster's marks land in the right piece, re-indexed", () => {
		const m = splitModel(
			split([
				chapter(A, [{ path: "src/a.ts", new: [[10, 12]] }]),
				chapter(B, [{ path: "src/a.ts", old: [[10, 12]], new: [[12, 13]] }]),
			]),
			[a({ reviewedLines: [[1, 3]], crossedLines: [[4, 5]] }), b()],
		);
		const pa = partOf(m.partsOf(0), A) as FilePart;
		const pb = partOf(m.partsOf(0), B) as FilePart;
		// A owns c1's 2, 3: 2 is reviewed.
		expect(pa.counted.clusters[0]).toMatchObject({
			key: "c1",
			lines: 2,
			state: "unreviewed",
			reviewedLines: [[0, 1]],
		});
		expect(pa.counted.clusters[0]?.crossedLines).toBeUndefined();
		// B owns c1's 0, 1, 4: 1 reviewed, 4 crossed off.
		expect(pb.counted.clusters[0]).toMatchObject({
			key: "c1",
			lines: 3,
			state: "unreviewed",
			reviewedLines: [[1, 2]],
			crossedLines: [[2, 3]],
		});
	});

	it("a reviewed cluster with lines crossed off keeps them crossed off in each part", () => {
		const files = [a({ state: "reviewed", crossedLines: [[0, 1]] }), b()];
		const m = splitModel(
			split([
				chapter(A, [{ path: "src/a.ts", new: [[10, 12]] }]),
				chapter(B, [{ path: "src/a.ts", old: [[10, 12]], new: [[12, 13]] }]),
			]),
			files,
		);
		const pa = partOf(m.partsOf(0), A) as FilePart;
		const pb = partOf(m.partsOf(0), B) as FilePart;
		expect(pa.counted.clusters[0]?.state).toBe("reviewed");
		expect(pa.counted.clusters[0]?.crossedLines).toBeUndefined();
		expect(pb.counted.clusters[0]).toMatchObject({
			state: "reviewed",
			crossedLines: [[0, 1]],
		});
		const sum = m.partsOf(0).reduce(
			(n, p) => {
				const l = reviewProgress([p.counted]).lines;
				return {
					total: n.total + l.total,
					reviewed: n.reviewed + l.reviewed,
					crossedOff: n.crossedOff + l.crossedOff,
				};
			},
			{ total: 0, reviewed: 0, crossedOff: 0 },
		);
		expect(sum).toEqual(reviewProgress([files[0] as FileView]).lines);
	});

	it("a piece whose lines are all crossed off on a reviewed cluster is crossed off", () => {
		const m = splitModel(
			split([chapter(B, [{ path: "src/a.ts", old: [[10, 12]] }])]),
			[a({ state: "reviewed", crossedLines: [[0, 2]] }), b()],
		);
		const pb = partOf(m.partsOf(0), B) as FilePart;
		expect(pb.counted.clusters[0]?.state).toBe("crossed-off");
	});

	it("a file-level cluster goes with the part that holds old line 0", () => {
		const m = splitModel(
			split([
				chapter(A, [{ path: "src/b.ts", old: [[0, 1]] }]),
				chapter(B, [{ path: "src/b.ts", old: [[5, 6]], new: [[5, 6]] }]),
			]),
			[a(), b({ state: "reviewed" })],
		);
		const pa = partOf(m.partsOf(1), A) as FilePart;
		expect(pa.whole).toEqual(["f1"]);
		expect(pa.pieces).toEqual([]);
		expect(pa.lines).toBe(0);
		expect(pa.counted.clusters).toHaveLength(1);
		expect(pa.counted.done).toBe(true);
		expect(partOf(m.partsOf(1), B)?.whole).toEqual([]);
	});

	it("a file-level row no hold names is Unplaced's", () => {
		const m = splitModel(
			split([chapter(B, [{ path: "src/b.ts", old: [[5, 6]], new: [[5, 6]] }])]),
			[b()],
		);
		const u = partOf(m.partsOf(1), UNPLACED) as FilePart;
		expect(u.whole).toEqual(["f1"]);
		expect(m.unplaced?.parts).toEqual([u]);
		expect(m.chapterOf(1, "old", 0)).toBe(UNPLACED);
	});

	it("a row in no hold is in Unplaced; Unplaced is null when every row is held", () => {
		const m = splitModel(
			split([chapter(A, [{ path: "src/a.ts", new: [[10, 13]] }])]),
			[a()],
		);
		const u = m.unplaced?.parts[0] as FilePart;
		expect(u.chapter).toBe(UNPLACED);
		expect(u.pieces).toEqual([
			{ key: "c1", owns: [[0, 2]] },
			{ key: "c2", owns: [[0, 2]] },
		]);
		expect(m.chapterOf(0, "new", 31)).toBe(UNPLACED);
		expect(m.chapterOf(0, "new", 11)).toBe(A);
		expect(m.chapterOf(0, "new", 20)).toBeUndefined();
		expect(m.chapterOf(0, "new", 10.5)).toBeUndefined();
		expect(m.chapterOf(7, "new", 10)).toBeUndefined();

		const whole = splitModel(split([chapter(A, [clone(WHOLE_A) as never])]), [
			a(),
		]);
		expect(whole.unplaced).toBeNull();
	});

	it("a row in two holds is the first's and counted once", () => {
		const files = [a()];
		const m = splitModel(
			split([
				chapter(A, [{ path: "src/a.ts", new: [[10, 13]] }]),
				chapter(B, [
					{
						path: "src/a.ts",
						new: [
							[10, 13],
							[31, 33],
						],
					},
				]),
				chapter(C, [{ path: "src/a.ts", old: [[0, 100]] }]),
			]),
			files,
		);
		expect(partOf(m.partsOf(0), A)?.lines).toBe(3);
		expect(partOf(m.partsOf(0), B)?.pieces).toEqual([
			{ key: "c2", owns: [[0, 2]] },
		]);
		expect(m.partsOf(0).reduce((n, p) => n + p.lines, 0)).toBe(7);
		expect(m.unplaced).toBeNull();
	});

	it("a hold for a path not in the diff, or rows not changed, changes nothing", () => {
		const files = [a()];
		const plain = splitModel(split([chapter(A, [])]), files);
		const m = splitModel(
			split([
				chapter(A, [
					{ path: "src/nope.ts", new: [[1, 100]] },
					{
						path: "src/a.ts",
						new: [
							[100, 200],
							[-5, 0],
							[3, 3],
						],
					},
				]),
			]),
			files,
		);
		expect(m.partsOf(0)).toEqual(plain.partsOf(0));
		expect(m.chapters[0]?.sections).toEqual([]);
		expect(m.unplaced?.parts).toHaveLength(1);
	});

	it("others lists the file's other chapters in the split's order, Unplaced last", () => {
		const m = splitModel(
			split([
				chapter(A, [{ path: "src/a.ts", new: [[31, 32]] }]),
				chapter(B, [{ path: "src/a.ts", new: [[10, 13]] }]),
			]),
			[a()],
		);
		expect(partOf(m.partsOf(0), A)?.others).toEqual([
			{ chapter: B, lines: 3 },
			{ chapter: UNPLACED, lines: 3 },
		]);
		expect(m.partsOf(0).map((p) => p.chapter)).toEqual([A, B, UNPLACED]);
	});

	it("a chapter with its own rows and subchapters has its own section first", () => {
		const m = splitModel(
			split([
				chapter(A, [{ path: "src/b.ts", old: [[5, 6]] }], {
					chapters: [
						chapter(A1, [{ path: "src/a.ts", new: [[10, 13]] }]),
						chapter(A2, [{ path: "src/a.ts", old: [[10, 12]] }]),
					],
				}),
			]),
			[a(), b()],
		);
		const sections = pageSections(m, A);
		expect(sections.map((s) => s.id)).toEqual([A, A1, A2]);
		expect(sections[1]?.chapter?.id).toBe(A1);
		expect(m.pageOf(A1)).toBe(A);
		expect(m.pageOf(A)).toBe(A);
		expect(m.pageOf(UNPLACED)).toBe(UNPLACED);
		expect(m.pageOf("nope")).toBeUndefined();
		expect(m.chapterOf(0, "new", 10)).toBe(A1);
	});

	it("a page with one file in two subchapters has that file's two parts, one per section", () => {
		const m = splitModel(
			split([
				chapter(A, [], {
					chapters: [
						chapter(A1, [{ path: "src/a.ts", new: [[10, 13]] }]),
						chapter(A2, [
							{ path: "src/a.ts", old: [[10, 12]], new: [[31, 33]] },
						]),
					],
				}),
			]),
			[a({ reviewedLines: [[2, 5]] })],
		);
		const sections = pageSections(m, A);
		expect(sections.map((s) => s.id)).toEqual([A1, A2]);
		expect(
			sections.map((s) => s.parts.map((p) => [p.index, p.chapter])),
		).toEqual([[[0, A1]], [[0, A2]]]);
		expect(sections[0]?.progress.lines).toEqual({
			total: 3,
			reviewed: 3,
			crossedOff: 0,
		});
		expect(m.chapters[0]?.progress.lines).toEqual({
			total: 7,
			reviewed: 3,
			crossedOff: 0,
		});
		// A file cut between two sections counts once in each.
		expect(m.chapters[0]?.progress.files.total).toBe(2);
		expect(pageSections(m, A1)).toEqual([]);
		expect(pageSections(m, UNPLACED)).toEqual([]);
	});

	it("a page's parts are every section's: a chapter whose lines are all in subchapters still has them (its top card's size)", () => {
		const m = splitModel(
			split([
				chapter(A, [], {
					chapters: [
						chapter(A1, [{ path: "src/a.ts", new: [[10, 13]] }]),
						chapter(A2, [
							{ path: "src/a.ts", old: [[10, 12]], new: [[31, 33]] },
						]),
					],
				}),
			]),
			[a()],
		);
		const parts = pageParts(m, A);
		expect(parts.map((p) => p.chapter)).toEqual([A1, A2]);
		expect(parts.reduce((n, p) => n + p.lines, 0)).toBe(
			m.chapters[0]?.progress.lines.total,
		);
		expect(pageParts(m, A1)).toEqual([]);
	});

	it("a subchapter's parts never show on another chapter's page; housekeeping is last", () => {
		const m = splitModel(
			split([
				chapter(H, [{ path: "src/b.ts", old: [[0, 1]] }], {
					housekeeping: true,
				}),
				chapter(A, [], {
					chapters: [chapter(A1, [{ path: "src/a.ts", new: [[10, 13]] }])],
				}),
				chapter(B, [{ path: "src/a.ts", new: [[31, 33]] }]),
			]),
			[a(), b()],
		);
		expect(m.chapters.map((c) => c.chapter.id)).toEqual([A, B, H]);
		expect(
			pageSections(m, B).flatMap((s) => s.parts.map((p) => p.chapter)),
		).toEqual([B]);
	});

	it("a repeated chapter id, or one that is Unplaced's, places nothing", () => {
		const m = splitModel(
			split([
				chapter(A, [{ path: "src/a.ts", new: [[10, 11]] }]),
				chapter(A, [{ path: "src/a.ts", new: [[11, 13]] }]),
				chapter(UNPLACED, [{ path: "src/a.ts", new: [[31, 33]] }]),
			]),
			[a()],
		);
		expect(m.chapters.map((c) => c.chapter.id)).toEqual([A]);
		expect(partOf(m.partsOf(0), A)?.lines).toBe(1);
		expect(partOf(m.partsOf(0), UNPLACED)?.lines).toBe(6);
	});

	it("counts a chapter's added, removed and test lines", () => {
		const m = splitModel(
			split([
				chapter(A, [
					{ path: "src/a.ts", old: [[10, 12]], new: [[10, 11]] },
					{ path: "test/t.ts", new: [[1, 5]], test: true },
				]),
			]),
			[a(), file(2, "test/t.ts", [lines("t1", 0, 0, 1, 4)])],
		);
		const c = m.chapters[0];
		expect(c?.added).toBe(5);
		expect(c?.removed).toBe(2);
		expect(c?.testLines).toBe(4);
		expect(partOf(m.partsOf(2), A)?.test).toBe(true);
		expect(partOf(m.partsOf(0), A)?.test).toBeUndefined();
	});

	it("parts follow the chapter's reading order of files", () => {
		const m = splitModel(
			split([
				chapter(A, [
					{ path: "src/b.ts", old: [[5, 6]] },
					{ path: "src/a.ts", new: [[10, 11]] },
				]),
			]),
			[a(), b()],
		);
		expect(m.chapters[0]?.sections[0]?.parts.map((p) => p.index)).toEqual([
			1, 0,
		]);
		expect(m.unplaced?.parts.map((p) => p.index)).toEqual([0, 1]);
	});

	it("a whitespace-only cluster's part is whitespace-only", () => {
		const m = splitModel(
			split([chapter(A, [{ path: "src/a.ts", new: [[10, 12]] }])]),
			[a({ whitespaceOnly: true })],
		);
		expect(partOf(m.partsOf(0), A)?.counted.clusters[0]?.whitespaceOnly).toBe(
			true,
		);
		expect(
			partOf(m.partsOf(0), UNPLACED)?.counted.clusters.map(
				(c) => c.whitespaceOnly,
			),
		).toEqual([true, undefined]);
	});

	it("a mark rebuilds only its file's parts", () => {
		const sp = split([chapter(A, [{ path: "src/a.ts", new: [[10, 13]] }])]);
		const files = [a(), b()];
		const before = splitModel(sp, files);
		const after = splitModel(sp, [
			a({ state: "reviewed" }),
			files[1] as FileView,
		]);
		expect(after.partsOf(1)[0]).toBe(before.partsOf(1)[0]);
		expect(after.partsOf(0)[0]).not.toBe(before.partsOf(0)[0]);
		expect(after.partsOf(0)[0]?.counted.done).toBe(true);
	});

	it("all is the whole PR's progress", () => {
		const files = [a({ state: "reviewed" }), b()];
		const m = splitModel(split([]), files);
		expect(m.all).toEqual(reviewProgress(files));
		expect(m.chapters).toEqual([]);
		expect(m.unplaced?.parts).toHaveLength(2);
	});
});

describe("splitModel: a part's state is read from its own lines", () => {
	// A holds c1's new 10-11 (index 2, 3); B holds its old 10-11 (0, 1)
	// and new 12 (4), and c2.
	const cut = () =>
		split([
			chapter(A, [{ path: "src/a.ts", new: [[10, 12]] }]),
			chapter(B, [
				{
					path: "src/a.ts",
					old: [[10, 12]],
					new: [
						[12, 13],
						[31, 33],
					],
				},
			]),
		]);

	it("a part whose lines are all marked, some crossed off, is done while another chapter's lines of the cluster are open", () => {
		const m = splitModel(cut(), [
			a(
				{ reviewedLines: [[4, 5]], crossedLines: [[0, 2]] },
				{ state: "reviewed" },
			),
		]);
		const pb = partOf(m.partsOf(0), B) as FilePart;
		expect(pb.counted.clusters[0]).toMatchObject({
			key: "c1",
			state: "reviewed",
			crossedLines: [[0, 2]],
		});
		expect(pb.counted.done).toBe(true);
		expect(partOf(m.partsOf(0), A)?.counted.done).toBe(false);
		expect(nextUnread(m, A)).toBe(A);
		expect(nextUnread(m, B)).toBe(A);
	});

	it("a line marked both ways counts once: a part with a line unmarked is not done", () => {
		// B owns c1's lines 0, 1 and 4: line 0 reviewed and crossed off,
		// line 4 reviewed, line 1 unmarked. Three marks on three lines, one
		// of them still unread.
		const m = splitModel(cut(), [
			a(
				{
					reviewedLines: [
						[0, 1],
						[4, 5],
					],
					crossedLines: [[0, 1]],
				},
				{ state: "reviewed" },
			),
		]);
		const pb = partOf(m.partsOf(0), B) as FilePart;
		expect(pb.counted.clusters[0]?.state).toBe("unreviewed");
		expect(pb.counted.done).toBe(false);
	});
});

describe("splitModel: what a split can't do", () => {
	it("a range that is not of integers names no row", () => {
		const m = splitModel(
			split([
				chapter(A, [{ path: "src/a.ts", old: [[10, 11.5]] }]),
				chapter(B, [{ path: "src/a.ts", old: [[10, 12]] }]),
			]),
			[a()],
		);
		expect(partOf(m.partsOf(0), A)).toBeUndefined();
		expect(partOf(m.partsOf(0), B)?.pieces).toEqual([
			{ key: "c1", owns: [[0, 2]] },
		]);
	});

	it("an unchanged row a hold names is no changed row", () => {
		const m = splitModel(
			split([
				chapter(A, [{ path: "src/a.ts", new: [[1, 100]], old: [[1, 100]] }]),
			]),
			[a()],
		);
		expect(m.chapterOf(0, "new", 5)).toBeUndefined();
		expect(m.chapterOf(0, "old", 20)).toBeUndefined();
		expect(m.chapterOf(0, "new", 31)).toBe(A);
	});

	it("a subchapter with no rows still has its section", () => {
		const m = splitModel(
			split([
				chapter(A, [], {
					chapters: [
						chapter(A1, [{ path: "src/a.ts", new: [[10, 13]] }]),
						chapter(A2, []),
					],
				}),
			]),
			[a()],
		);
		const sections = pageSections(m, A);
		expect(sections.map((s) => s.id)).toEqual([A1, A2]);
		expect(sections[1]?.parts).toEqual([]);
		expect(m.pageOf(A2)).toBe(A);
	});

	it("a chapter whose id is not a lowercase ULID holds nothing: its rows go to the next holder, else Unplaced", () => {
		const m = splitModel(
			split([
				chapter(
					"Ch-1",
					[
						{
							path: "src/a.ts",
							new: [
								[10, 13],
								[31, 33],
							],
						},
					],
					{
						chapters: [
							chapter(ID("s1"), [{ path: "src/a.ts", old: [[10, 12]] }]),
						],
					},
				),
				chapter(ID("i0"), [{ path: "src/a.ts", old: [[10, 12]] }]),
				chapter(B, [{ path: "src/a.ts", new: [[31, 33]] }]),
			]),
			[a()],
		);
		expect(m.chapters.map((c) => c.chapter.id)).toEqual([B]);
		expect(m.pageOf("Ch-1")).toBeUndefined();
		expect(partOf(m.partsOf(0), B)?.lines).toBe(2);
		expect(partOf(m.partsOf(0), UNPLACED)?.lines).toBe(5);
	});
});

describe("splitModel: the chapter id rule", () => {
	it("a subchapter with a bad id under a good parent holds nothing; the parent keeps its own rows", () => {
		const m = splitModel(
			split([
				chapter(A, [{ path: "src/a.ts", old: [[10, 12]] }], {
					chapters: [chapter("Sub-1", [{ path: "src/a.ts", new: [[10, 13]] }])],
				}),
				chapter(B, [{ path: "src/a.ts", new: [[10, 11]] }]),
			]),
			[a()],
		);
		expect(m.chapters.map((c) => c.sections.map((s) => s.id))).toEqual([
			[A],
			[B],
		]);
		expect(partOf(m.partsOf(0), A)?.lines).toBe(2);
		expect(partOf(m.partsOf(0), B)?.lines).toBe(1);
		expect(partOf(m.partsOf(0), UNPLACED)?.lines).toBe(4);
		expect(m.pageOf("Sub-1")).toBeUndefined();
	});

	for (const [what, id] of [
		["upper case", A.toUpperCase()],
		["25 characters", A.slice(0, 25)],
		["27 characters", `${A}z`],
		["a good id and more", `${A}/x`],
		["a good id and a line break", `${A}\n`],
		["no string (an array holding a good id)", [A] as unknown as string],
	] as const) {
		it(`${what} is no chapter id`, () => {
			const m = splitModel(
				split([chapter(id, [{ path: "src/a.ts", old: [[10, 12]] }])]),
				[a()],
			);
			expect(m.chapters).toEqual([]);
			expect(partOf(m.partsOf(0), UNPLACED)?.lines).toBe(7);
		});
	}
});

describe("nextUnread", () => {
	const bDone = () =>
		file(1, "src/b.ts", [
			fileLevel("f1", { state: "reviewed" }),
			lines("c3", 5, 1, 5, 1, { state: "reviewed" }),
		]);
	const holds = () =>
		split([
			chapter(A, [{ path: "src/a.ts", new: [[10, 13]] }]),
			chapter(B, [{ path: "src/a.ts", old: [[10, 12]] }]),
			chapter(C, [
				{
					path: "src/b.ts",
					old: [
						[0, 1],
						[5, 6],
					],
					new: [[5, 6]],
				},
			]),
		]);

	it("goes to the next page with something left, wrapping, Unplaced included", () => {
		// c2 (new 31-32) is Unplaced's; B's lines are reviewed.
		const m = splitModel(holds(), [a({ reviewedLines: [[0, 2]] }), b()]);
		expect(nextUnread(m, A)).toBe(C);
		expect(nextUnread(m, C)).toBe(UNPLACED);
		expect(nextUnread(m, UNPLACED)).toBe(A);
		expect(nextUnread(m, "nope")).toBe(A);
	});

	it("reads every section of a page: a subchapter's open part makes its page the next", () => {
		const sp = () =>
			split([
				chapter(A, [{ path: "src/a.ts", old: [[10, 12]] }], {
					chapters: [chapter(A1, [{ path: "src/a.ts", new: [[10, 13]] }])],
				}),
				chapter(B, [{ path: "src/a.ts", new: [[31, 33]] }]),
			]);
		// A's own rows (c1's removed lines) and B's (c2) reviewed; A1's open.
		const m = splitModel(sp(), [
			a({ reviewedLines: [[0, 2]] }, { state: "reviewed" }),
		]);
		expect(m.unplaced).toBeNull();
		expect(pageSections(m, A).map((s) => s.id)).toEqual([A, A1]);
		expect(nextUnread(m, B)).toBe(A);
		expect(nextUnread(m, A)).toBe(A);
		const done = splitModel(sp(), [
			a({ state: "reviewed" }, { state: "reviewed" }),
		]);
		expect(nextUnread(done, B)).toBeUndefined();
	});

	it("takes what counts as left: a whitespace-only cluster is left by default, not with a left that drops it", () => {
		const m = splitModel(split([chapter(A, [clone(WHOLE_A) as never])]), [
			a({ state: "reviewed" }, { whitespaceOnly: true }),
		]);
		expect(nextUnread(m, A)).toBe(A);
		const noWhitespace = (part: FilePart) =>
			part.counted.clusters.some(
				(c) => c.state === "unreviewed" && !c.whitespaceOnly,
			);
		expect(nextUnread(m, A, noWhitespace)).toBeUndefined();
	});

	it("is the page itself when only it has something left, undefined when nothing is", () => {
		const m = splitModel(holds(), [
			a({ reviewedLines: [[0, 2]] }, { state: "reviewed" }),
			bDone(),
		]);
		expect(nextUnread(m, A)).toBe(A);
		const done = splitModel(holds(), [
			a({ state: "reviewed" }, { state: "crossed-off" }),
			bDone(),
		]);
		expect(nextUnread(done, A)).toBeUndefined();
	});
});
