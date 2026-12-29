/**
 * A small split for the chapter pieces' tests (Strip, the chip, the list,
 * the card, the outline, the file chips): invented files and chapters.
 *
 * - 0 `src/api.ts`: k1 (new 1-10) in chapter 1, k2 (old 20-21, new 20-22) in 2: cut.
 * - 1 `src/api.test.ts`: t1 (new 1-4), a test, in 1.1.
 * - 2 `src/ui.ts`: u1 (new 1-6) in 2.
 * - 3 `docs/notes.md`: a rename alone: Unplaced, no line.
 * - 4 `src/left.ts`: x1 (new 1-3): Unplaced.
 * - Housekeeping: holds nothing.
 */
import type { PageChapter } from "../../shared/chapters";
import type { FileView } from "../../shared/types";
import { type SplitModel, splitModel } from "./model";
import { chapter, file, fileLevel, ID, lines, split } from "./modelFixture";

export const CH1 = ID("ch1");
export const SUB = ID("s1");
export const CH2 = ID("ch2");
const HK = ID("hk");

export function piecesFiles(reviewed: readonly string[] = []): FileView[] {
	const state = (key: string) =>
		reviewed.includes(key) ? { state: "reviewed" as const } : {};
	return [
		file(0, "src/api.ts", [
			lines("k1", 0, 0, 1, 10, state("k1")),
			lines("k2", 20, 2, 20, 3, state("k2")),
		]),
		file(1, "src/api.test.ts", [lines("t1", 0, 0, 1, 4, state("t1"))]),
		file(2, "src/ui.ts", [lines("u1", 0, 0, 1, 6, state("u1"))]),
		file(3, "docs/notes.md", [fileLevel("n1", state("n1"))]),
		file(4, "src/left.ts", [lines("x1", 0, 0, 1, 3, state("x1"))]),
	];
}

export function piecesChapters(
	extra: { ch1?: Partial<PageChapter>; hold?: "all" } = {},
): PageChapter[] {
	return [
		chapter(CH1, [{ path: "src/api.ts", new: [[1, 11]] }], {
			number: "1",
			title: "Routes",
			intro: {
				text: "First paragraph.\n\nSecond paragraph.",
				by: "ai",
				patchset: 1,
			},
			chapters: [
				chapter(SUB, [{ path: "src/api.test.ts", new: [[1, 5]], test: true }], {
					number: "1.1",
					title: "Tools",
				}),
			],
			...extra.ch1,
		}),
		chapter(
			CH2,
			[
				{ path: "src/api.ts", old: [[20, 22]], new: [[20, 23]] },
				{ path: "src/ui.ts", new: [[1, 7]] },
				...(extra.hold === "all"
					? [{ path: "src/left.ts", new: [[1, 4]] as [number, number][] }]
					: []),
			],
			{ number: "2", title: "Panel" },
		),
		chapter(HK, [], { title: "Housekeeping", housekeeping: true }),
	];
}

export function piecesModel(
	opts: {
		reviewed?: readonly string[];
		ch1?: Partial<PageChapter>;
		/** "all": chapter 2 also holds src/left.ts, so Unplaced is the rename alone. */
		hold?: "all";
	} = {},
): SplitModel {
	return splitModel(
		split(piecesChapters({ ch1: opts.ch1, hold: opts.hold })),
		piecesFiles(opts.reviewed),
	);
}
