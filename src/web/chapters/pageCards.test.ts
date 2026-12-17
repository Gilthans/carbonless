import { describe, expect, it } from "vitest";
import type { ClusterView } from "../../shared/types";
import { fileCard, ONE_CARD_PER_FILE } from "../files/cards";
import { pageSections, splitModel, UNPLACED } from "./model";
import { chapter, file, ID, lines, split } from "./modelFixture";
import { firstUnread, pageCards } from "./pageCards";

const A = ID("a");
const A1 = ID("a1");
const A2 = ID("a2");
const B = ID("b");
const C = ID("c");

// src/a.ts: c1 removes old 10-11 and adds new 10-12; c2 adds new 31-32.
// src/b.ts: c3 changes line 5. src/c.ts: c4 adds new 1-2 (no chapter's).
const files = (c1: Partial<ClusterView> = {}) => [
	file(0, "src/a.ts", [
		lines("c1", 10, 2, 10, 3, c1),
		lines("c2", 30, 0, 31, 2),
	]),
	file(1, "src/b.ts", [lines("c3", 5, 1, 5, 1)]),
	file(2, "src/c.ts", [lines("c4", 0, 0, 1, 2)]),
];

// A's page: src/a.ts cut between its two subchapters.
const chapterA = chapter(A, [], {
	chapters: [
		chapter(A1, [{ path: "src/a.ts", old: [[10, 12]], new: [[10, 13]] }]),
		chapter(A2, [{ path: "src/a.ts", new: [[31, 33]] }]),
	],
});
const chapterB = chapter(B, [
	{ path: "src/b.ts", old: [[5, 6]], new: [[5, 6]] },
]);

const model = (c1: Partial<ClusterView> = {}) =>
	splitModel(split([chapterA, chapterB]), files(c1));

describe("pageCards", () => {
	it("All is one card per file, ONE_CARD_PER_FILE's, with a model or without", () => {
		for (const m of [null, model()]) {
			const all = pageCards(m, null, files());
			expect(all.cards.map((c) => c.id)).toEqual([
				fileCard(0),
				fileCard(1),
				fileCard(2),
			]);
			expect(
				all.cards.every((c) => c.part === null && c.section === null),
			).toBe(true);
			expect(all.cardFor(1, "RIGHT", 5)).toBe(ONE_CARD_PER_FILE.cardFor(1));
			expect(all.fileOf(fileCard(2))).toBe(2);
		}
	});

	it("a page with one file in two sections has two cards with different ids, and cardFor picks by the line", () => {
		const page = pageCards(model(), A, files());
		expect(page.cards.map((c) => c.id)).toEqual([`${A1}:0`, `${A2}:0`]);
		expect(page.cards.map((c) => c.section)).toEqual([A1, A2]);
		const [first, second] = page.cards;
		if (!first || !second) throw new Error("two cards");
		expect(page.cardFor(0, "RIGHT", 31)).toBe(second.id);
		expect(page.cardFor(0, "RIGHT", 11)).toBe(first.id);
		expect(page.cardFor(0, "LEFT", 10)).toBe(first.id);
		// No line: the file's first card.
		expect(page.cardFor(0)).toBe(first.id);
		expect(page.fileOf(first.id)).toBe(0);
		expect(page.fileOf(second.id)).toBe(0);
		expect(page.fileOf(fileCard(0))).toBeUndefined();
		// A file the page shows nothing of.
		expect(page.cardFor(1)).toBeUndefined();
		expect(page.cardFor(1, "RIGHT", 5)).toBeUndefined();
	});

	it("while a file's hunks are unknown, a context line's card is the file's first", () => {
		const page = pageCards(model(), A, files());
		expect(page.cardFor(0, "RIGHT", 20)).toBe(`${A1}:0`);
		expect(page.cardFor(0, "LEFT", 1)).toBe(`${A1}:0`);
	});

	// src/a.ts's hunks: c1 with context (old 7-14, new 7-15), c2 with
	// context (old 28-33, new 28-35).
	const HUNKS = [
		{ oldStart: 7, oldCount: 8, newStart: 7, newCount: 9 },
		{ oldStart: 28, oldCount: 6, newStart: 28, newCount: 8 },
	];
	const hunksOf = (index: number) => (index === 0 ? HUNKS : undefined);

	it("a context line answers the card whose rows its hunk holds; a line in no hunk, none", () => {
		const page = pageCards(model(), A, files(), hunksOf);
		// Beside the second card's rows.
		expect(page.cardFor(0, "RIGHT", 29)).toBe(`${A2}:0`);
		expect(page.cardFor(0, "LEFT", 29)).toBe(`${A2}:0`);
		// Beside the first's.
		expect(page.cardFor(0, "RIGHT", 8)).toBe(`${A1}:0`);
		// Outside every hunk.
		expect(page.cardFor(0, "RIGHT", 20)).toBeUndefined();
		expect(page.cardFor(0, "LEFT", 1)).toBeUndefined();
		// Changed rows and no line: as before.
		expect(page.cardFor(0, "RIGHT", 31)).toBe(`${A2}:0`);
		expect(page.cardFor(0)).toBe(`${A1}:0`);
	});

	it("a context line in a hunk only another page's rows are in answers none (the page folds that hunk)", () => {
		const m = splitModel(
			split([
				chapter(A1, [{ path: "src/a.ts", old: [[10, 12]], new: [[10, 13]] }]),
				chapter(A2, [{ path: "src/a.ts", new: [[31, 33]] }]),
			]),
			files(),
		);
		const page = pageCards(m, A1, files(), hunksOf);
		expect(page.cardFor(0, "RIGHT", 29)).toBeUndefined();
		expect(page.cardFor(0, "RIGHT", 8)).toBe(`${A1}:0`);
	});

	it("many asks on unchanged lines of one hunk walk the hunk once", () => {
		const m = model();
		let calls = 0;
		const counted = {
			...m,
			chapterOf: (...args: Parameters<typeof m.chapterOf>) => {
				calls++;
				return m.chapterOf(...args);
			},
		};
		const page = pageCards(counted, A, files(), hunksOf);
		const hunk = HUNKS[1];
		if (!hunk) throw new Error("no hunk");
		const walk = hunk.oldCount + hunk.newCount;
		for (let i = 0; i < 10; i++) {
			expect(page.cardFor(0, "RIGHT", 29)).toBe(`${A2}:0`);
			expect(page.cardFor(0, "LEFT", 28)).toBe(`${A2}:0`);
		}
		// Each ask asks for its own line once; the hunk is walked once.
		expect(calls).toBe(20 + walk);
	});

	it("Unplaced's page has its own cards, named by UNPLACED", () => {
		const page = pageCards(model(), UNPLACED, files());
		expect(page.cards.map((c) => c.id)).toEqual([`${UNPLACED}:2`]);
		expect(page.cardFor(2, "RIGHT", 1)).toBe(`${UNPLACED}:2`);
	});

	it("the ids are the same after a chapter is added before the page's", () => {
		const before = pageCards(model(), A, files()).cards.map((c) => c.id);
		const grown = splitModel(
			split([
				chapter(C, [{ path: "src/c.ts", new: [[1, 3]] }]),
				chapterA,
				chapterB,
			]),
			files(),
		);
		expect(pageCards(grown, A, files()).cards.map((c) => c.id)).toEqual(before);
		expect(pageCards(grown, B, files()).cards.map((c) => c.id)).toEqual(
			pageCards(model(), B, files()).cards.map((c) => c.id),
		);
	});

	it("arranges the model's parts only: a page's cards hold exactly its sections' parts, each once, and every part of the PR is on one page", () => {
		const m = model();
		const pages = [A, B, UNPLACED];
		const seen = [];
		for (const page of pages) {
			const cards = pageCards(m, page, files()).cards;
			const parts = pageSections(m, page).flatMap((s) => s.parts);
			expect(cards.map((c) => c.part)).toEqual(parts);
			expect(new Set(cards.map((c) => c.part)).size).toBe(parts.length);
			expect(new Set(cards.map((c) => c.id)).size).toBe(cards.length);
			seen.push(...cards.map((c) => c.part));
		}
		const all = files().flatMap((f) => m.partsOf(f.index));
		expect(new Set(seen)).toEqual(new Set(all));
		expect(seen).toHaveLength(all.length);
	});

	it("firstUnread takes the page's own `left`, as nextUnread does", () => {
		const page = pageCards(model(), A, files());
		expect(firstUnread(page.cards, files())?.id).toBe(`${A1}:0`);
		expect(
			firstUnread(page.cards, files(), (part) => part.chapter !== A1)?.id,
		).toBe(`${A2}:0`);
	});

	it("firstUnread skips finished parts", () => {
		const m = model({ state: "reviewed" });
		const page = pageCards(m, A, files({ state: "reviewed" }));
		expect(firstUnread(page.cards, files())?.id).toBe(`${A2}:0`);
		const done = model({ state: "reviewed" });
		const b = pageCards(done, B, files());
		expect(firstUnread(b.cards, files())?.id).toBe(`${B}:1`);
		// On All, by the files' own clusters.
		const reviewed = files({ state: "reviewed" }).map((f) =>
			f.index === 0
				? {
						...f,
						clusters: f.clusters.map((c) => ({
							...c,
							state: "reviewed" as const,
						})),
					}
				: f,
		);
		const all = pageCards(null, null, reviewed);
		expect(firstUnread(all.cards, reviewed)?.id).toBe(fileCard(1));
	});
});
