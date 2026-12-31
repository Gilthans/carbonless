import { describe, expect, it } from "vitest";
import type { SincePiece, SinceUnit } from "../../shared/pieces";
import { reviewProgress } from "../../shared/progress";
import type { ClusterView } from "../../shared/types";
import type { CardId } from "../files/cards";
import { type FilePart, nextUnread, splitModel, UNPLACED } from "./model";
import { chapter, file, ID, lines, split } from "./modelFixture";
import { pageCards } from "./pageCards";
import {
	afterFinish,
	afterSinceFinish,
	arrivalCard,
	footNext,
	pageProgress,
	partLeft,
	sinceCardsShown,
	sinceChapterLeftOut,
	sinceFootNext,
	sinceNextUnread,
	sinceOutlineSections,
	sincePartLeft,
} from "./pageView";
import type { SincePart } from "./sinceModel";

const A = ID("a");
const A1 = ID("a1");
const A2 = ID("a2");
const B = ID("b");

const reviewed: Partial<ClusterView> = { state: "reviewed" };

// src/a.ts: c1 (old 10-11, new 10-12) and c2 (new 31-32), cut between A1 and A2.
// src/b.ts: c3 in B. src/c.ts: c4 in no chapter.
const files = (
	over: { c1?: Partial<ClusterView>; c2?: Partial<ClusterView> } = {},
) => [
	file(0, "src/a.ts", [
		lines("c1", 10, 2, 10, 3, over.c1),
		lines("c2", 30, 0, 31, 2, over.c2),
	]),
	file(1, "src/b.ts", [lines("c3", 5, 1, 5, 1)]),
	file(2, "src/c.ts", [lines("c4", 0, 0, 1, 2)]),
];

const theSplit = (closed = false) =>
	split([
		chapter(A, [], {
			chapters: [
				chapter(A1, [{ path: "src/a.ts", old: [[10, 12]], new: [[10, 13]] }]),
				chapter(A2, [{ path: "src/a.ts", new: [[31, 33]] }], {
					...(closed ? { closed: true } : {}),
				}),
			],
		}),
		chapter(B, [{ path: "src/b.ts", old: [[5, 6]], new: [[5, 6]] }], {
			number: "2",
			title: "The b file",
		}),
	]);

const never = () => false;

describe("pageView", () => {
	it("pageProgress counts the page's parts only", () => {
		const model = splitModel(theSplit(), files());
		const a = pageProgress(model, A, false).progress;
		expect(a.lines.total).toBe(7);
		const b = pageProgress(model, B, false).progress;
		expect(b.lines.total).toBe(2);
		expect(pageProgress(model, UNPLACED, false).progress.lines.total).toBe(2);
	});

	it("pageProgress leaves whitespace-only clusters out with Ignore whitespace on, and says how many", () => {
		const model = splitModel(
			theSplit(),
			files({ c2: { whitespaceOnly: true } }),
		);
		const counted = pageProgress(model, A, true);
		expect(counted.progress.lines.total).toBe(5);
		expect(counted.leftOut).toBe(1);
	});

	it("arrivalCard opens the first unread card, and says whether it is the page's first", () => {
		const model = splitModel(theSplit(), files());
		const page = pageCards(model, A, files());
		expect(arrivalCard(page.cards, files(), partLeft(false), never)).toEqual({
			card: `${A1}:0`,
			first: true,
		});
		const read = files({ c1: reviewed });
		const readModel = splitModel(theSplit(), read);
		const after = pageCards(readModel, A, read);
		expect(arrivalCard(after.cards, read, partLeft(false), never)).toEqual({
			card: `${A2}:0`,
			first: false,
		});
	});

	it("arrivalCard opens nothing in a section that starts folded, or when nothing is left", () => {
		const read = files({ c1: reviewed });
		const model = splitModel(theSplit(true), read);
		const page = pageCards(model, A, read);
		expect(
			arrivalCard(page.cards, read, partLeft(false), (s) => s === A2),
		).toBeNull();
		const done = files({ c1: reviewed, c2: reviewed });
		const doneModel = splitModel(theSplit(), done);
		expect(
			arrivalCard(
				pageCards(doneModel, A, done).cards,
				done,
				partLeft(false),
				never,
			),
		).toBeNull();
	});

	it("partLeft skips whitespace-only clusters with Ignore whitespace on", () => {
		const model = splitModel(
			theSplit(),
			files({ c1: reviewed, c2: { whitespaceOnly: true } }),
		);
		const [, second] = pageCards(model, A, files()).cards;
		expect(second?.part && partLeft(false)(second.part)).toBe(true);
		expect(second?.part && partLeft(true)(second.part)).toBe(false);
	});

	it("afterSinceFinish walks the since page's cards in page order, a file's second card included, wrapping, none at the end", () => {
		const card = (id: string, section: string) => ({
			id: id as CardId,
			section,
		});
		// b.ts in the parent's section and again in its subchapter's.
		const cards = [
			card("a", "P"),
			card("b1", "P"),
			card("b2", "S"),
			card("c", "S"),
		];
		const leftIn =
			(...ids: string[]) =>
			(c: { id: CardId }) =>
				ids.includes(c.id);
		const open = () => false;
		expect(
			afterSinceFinish(cards, "b1" as CardId, leftIn("a", "b2"), open),
		).toBe("b2");
		expect(afterSinceFinish(cards, "c" as CardId, leftIn("a"), open)).toBe("a");
		expect(
			afterSinceFinish(cards, "c" as CardId, leftIn("c"), open),
		).toBeUndefined();
		// A folded section's cards are no candidates.
		expect(
			afterSinceFinish(
				cards,
				"a" as CardId,
				leftIn("b2", "c"),
				(s) => s === "S",
			),
		).toBeUndefined();
		expect(
			afterSinceFinish(cards, "x" as CardId, leftIn("a"), open),
		).toBeUndefined();
	});

	it("afterFinish opens the next unread card of the page, one file's second card included", () => {
		const read = files({ c1: reviewed });
		const model = splitModel(theSplit(), read);
		const { cards } = pageCards(model, A, read);
		expect(
			afterFinish(cards, `${A1}:0` as never, partLeft(false), never, never),
		).toEqual({ kind: "open", card: `${A2}:0` });
	});

	it("afterFinish brings the foot when nothing is left, nothing after a section that starts folded, and skips folded sections", () => {
		const done = files({ c1: reviewed, c2: reviewed });
		const model = splitModel(theSplit(), done);
		const { cards } = pageCards(model, A, done);
		expect(
			afterFinish(cards, `${A2}:0` as never, partLeft(false), never, never),
		).toEqual({ kind: "foot" });
		expect(
			afterFinish(
				cards,
				`${A2}:0` as never,
				partLeft(false),
				(s) => s === A2,
				never,
			),
		).toEqual({ kind: "nothing" });
		const read = files({ c1: reviewed });
		const readModel = splitModel(theSplit(), read);
		const page = pageCards(readModel, A, read).cards;
		expect(
			afterFinish(
				page,
				`${A1}:0` as never,
				partLeft(false),
				never,
				(s) => s === A2,
			),
		).toEqual({ kind: "foot" });
	});

	it("footNext names the next page with something left, Unplaced included, and null when none is", () => {
		const model = splitModel(theSplit(), files());
		expect(footNext(model, nextUnread(model, A), "lines")).toEqual({
			number: "2",
			title: "The b file",
			words: "0% reviewed",
		});
		expect(footNext(model, nextUnread(model, B), "lines")).toEqual({
			title: "Unplaced",
			words: "0% reviewed",
		});
		expect(footNext(model, undefined, "lines")).toBeNull();
	});
});

describe("a since page's cards and bar note (CAR-538)", () => {
	const card = (index: number, gone = false) => ({ index, gone });
	it("follows the file list's filter: only the files it shows, and the gone files shown", () => {
		const cards = [card(0), card(1), card(2), card(5, true), card(6, true)];
		expect(
			sinceCardsShown(cards, [{ index: 2 }, { index: 0 }], [{ index: 6 }]),
		).toEqual([card(0), card(2), card(6, true)]);
	});

	it("the bar's whitespace note is the chapter's units alone, and only with Ignore whitespace on", () => {
		const unit = (whitespaceOnly: boolean): SinceUnit => ({
			index: 0,
			path: "a",
			kind: "reworked",
			lines: 1,
			state: "unreviewed",
			open: 1,
			cluster: whitespaceOnly ? "kw" : "kn",
			...(whitespaceOnly ? { whitespaceOnly: true as const } : {}),
		});
		const chapter = [{ units: [unit(true), unit(false)] }];
		expect(sinceChapterLeftOut(chapter, true)).toBe(1);
		expect(sinceChapterLeftOut(chapter, false)).toBeUndefined();
		expect(sinceChapterLeftOut([], true)).toBe(0);
	});
});

describe("a since page's Next (CAR-538)", () => {
	const unit = (
		state: SinceUnit["state"],
		whitespaceOnly = false,
	): SinceUnit => ({
		index: 0,
		path: "a",
		kind: "reworked",
		lines: 1,
		state,
		open: state === "unreviewed" ? 1 : 0,
		cluster: "k",
		...(whitespaceOnly ? { whitespaceOnly: true as const } : {}),
	});
	const part = (units: SinceUnit[]) => ({ units }) as unknown as SincePart;
	const sinceOf = (by: Record<string, SincePart[]>) => ({
		parts: (id: string) => by[id] ?? [],
		progress: () => reviewProgress(files()),
	});
	const model = () => splitModel(theSplit(), files());
	const left = sincePartLeft(false);

	it("goes to the next chapter with something to read, passing over nothing new and emptied-and-read, then Unplaced, then none", () => {
		const m = model();
		// A: nothing new (no parts); B: emptied, its removed lines read.
		const since = sinceOf({
			[B]: [part([unit("reviewed")])],
			[UNPLACED]: [part([unit("unreviewed")])],
		});
		expect(sinceNextUnread(m, since, A, left)).toBe(UNPLACED);
		// Unplaced read too: nothing is left (Final Verdict).
		const done = sinceOf({ [B]: [part([unit("reviewed")])] });
		expect(sinceNextUnread(m, done, A, left)).toBeUndefined();
		// B has something: from A to B; from Unplaced, wrapping, to B.
		const b = sinceOf({ [B]: [part([unit("unreviewed")])] });
		expect(sinceNextUnread(m, b, A, left)).toBe(B);
		expect(sinceNextUnread(m, b, UNPLACED, left)).toBe(B);
	});

	it("with Ignore whitespace on a whitespace-only unit leaves nothing to read", () => {
		const since = sinceOf({ [B]: [part([unit("unreviewed", true)])] });
		expect(
			sinceNextUnread(model(), since, A, sincePartLeft(true)),
		).toBeUndefined();
		expect(sinceNextUnread(model(), since, A, sincePartLeft(false))).toBe(B);
	});

	it("an earlier patch set's foot (everything left) goes on in the split's order, never to Final Verdict", () => {
		const since = sinceOf({
			[A]: [part([unit("reviewed")])],
			[B]: [part([unit("reviewed")])],
		});
		expect(sinceNextUnread(model(), since, A, () => true)).toBe(B);
		expect(sinceNextUnread(model(), since, B, () => true)).toBe(A);
		// No chapter has since parts (a push that only rebased): still the
		// split's next page (review T5, 2).
		const empty = sinceOf({});
		expect(sinceNextUnread(model(), empty, A, () => true, true)).toBe(B);
		expect(sinceNextUnread(model(), empty, B, () => true, true)).toBe(UNPLACED);
		expect(sinceNextUnread(model(), empty, UNPLACED, () => true, true)).toBe(A);
		expect(sinceNextUnread(model(), empty, A, () => true)).toBeUndefined();
	});

	it("names Next as the full diff's foot does, counted by the since view; Unplaced named though the full diff has none", () => {
		const m = model();
		const since = sinceOf({});
		expect(sinceFootNext(m, since, B, "lines", false)).toEqual({
			number: "2",
			title: "The b file",
			words: "0% reviewed",
		});
		const placed = splitModel(
			split([
				chapter(A, [
					{
						path: "src/a.ts",
						old: [[10, 12]],
						new: [
							[10, 13],
							[31, 33],
						],
					},
					{ path: "src/b.ts", old: [[5, 6]], new: [[5, 6]] },
					{ path: "src/c.ts", new: [[1, 3]] },
				]),
			]),
			files(),
		);
		expect(placed.unplaced).toBeFalsy();
		expect(sinceFootNext(placed, since, UNPLACED, "lines", false)).toEqual({
			title: "Unplaced",
			words: "0% reviewed",
		});
		expect(sinceFootNext(m, since, undefined, "lines", false)).toBeNull();
	});
});

describe("a since page's outline (CAR-538)", () => {
	const unit = (state: SinceUnit["state"], lines: number): SinceUnit => ({
		index: 0,
		path: "src/a.ts",
		kind: "reworked",
		lines,
		state,
		open: state === "unreviewed" ? lines : 0,
		cluster: "k",
	});
	const sp = (
		chapter: string,
		index: number,
		path: string,
		units: SinceUnit[],
	): SincePart => ({
		chapter,
		index,
		path,
		pieces: [],
		whole: [],
		rests: [],
		units,
	});
	it("lists the page's sections in its order, each row counted by its own units; a gone file is a whole file's row", () => {
		const m = splitModel(theSplit(), files());
		const parts = [
			sp(A1, 0, "src/a.ts", [unit("unreviewed", 2), unit("reviewed", 1)]),
			sp(A2, 0, "src/a.ts", [unit("unreviewed", 1)]),
			sp(A2, 9, "src/gone.ts", [unit("unreviewed", 4)]),
		];
		const since = {
			parts: (id: string) => (id === A ? parts : []),
			progress: () => reviewProgress([]),
		};
		const out = sinceOutlineSections(m, since, A, files(), "lines", false);
		expect(out.map((s) => s.id)).toEqual([A1, A2]);
		expect(out[0]?.chapter?.id).toBe(A1);
		const [a1] = out[0]?.parts ?? [];
		expect(a1?.lines).toBe(3);
		expect(a1?.entire).toBe(false);
		const rows = out[1]?.parts ?? [];
		expect(rows.map((r) => [r.index, r.lines])).toEqual([
			[0, 1],
			[9, 4],
		]);
		expect(rows[1]?.counted.path).toBe("src/gone.ts");
		expect(rows[1]?.added).toBe(0);
		// A row's meter counts its units: 2 of 3 lines left on A1's.
		const p = (a1 as { progress?: { lines: { total: number } } }).progress;
		expect(p?.lines.total).toBe(3);
	});

	it("a gone file's row says how it changed, with the +/− of its pieces here; the base's change is named so (CAR-565)", () => {
		const m = splitModel(theSplit(), files());
		const del = (from: number, to: number): SincePiece => ({
			hunk: 0,
			line: 0,
			owns: null,
			old: [[from, to]],
			new: [],
			kind: "reverted",
		});
		const gone = (index: number, path: string, base?: true) => ({
			index,
			path,
			conflict: false,
			clusters: [],
			pieces: [del(1, 3), del(8, 12)],
			gone: {
				status: "deleted" as const,
				additions: 0,
				deletions: 6,
				...(base ? { base } : {}),
			},
		});
		const parts = [
			// Cut over two chapters: each row counts its own piece.
			{ ...sp(A1, 9, "src/gone.ts", [unit("unreviewed", 2)]), whole: [0] },
			{ ...sp(A2, 9, "src/gone.ts", [unit("unreviewed", 4)]), whole: [1] },
			{
				...sp(A2, 10, "kb/head.go", [unit("unreviewed", 6)]),
				whole: [0, 1],
			},
		];
		const since = {
			parts: (id: string) => (id === A ? parts : []),
			progress: () => reviewProgress([]),
		};
		const rows = sinceOutlineSections(m, since, A, files(), "lines", false, [
			gone(9, "src/gone.ts"),
			gone(10, "kb/head.go", true),
		]).flatMap((s) => s.parts as (FilePart & { byBase?: true })[]);
		expect(
			rows.map((r) => [
				r.counted.path,
				r.counted.status,
				r.added,
				r.removed,
				r.byBase,
				r.entire,
			]),
		).toEqual([
			["src/gone.ts", "deleted", 0, 2, undefined, false],
			["src/gone.ts", "deleted", 0, 4, undefined, false],
			["kb/head.go", "deleted", 0, 6, true, true],
		]);
	});
});
