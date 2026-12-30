/**
 * What the chapter pieces (CAR-537) say about a page: its name, its short
 * label and its progress in words, one reading for the strip, the chip,
 * the list, the foot and the file chips. Pure.
 */
import type { PageChapter } from "../../shared/chapters";
import type { Progress } from "../../shared/types";
import {
	clustersLeft,
	nothingLeft,
	pageCounts,
	pagePercent,
	type Unit,
} from "../files/unit";
import { type ModelChapter, type SplitModel, UNPLACED } from "./model";

/** A page of the strip and the list: All is not one. */
export interface PageItem {
	/** A top-level chapter's id, or UNPLACED. */
	id: string;
	chapter: PageChapter | null;
	progress: Progress;
	/** Changed lines on the page (Unplaced's count). */
	lines: number;
	model: ModelChapter | null;
}

/** The pages in the strip's order: the chapters (Housekeeping last, as the split has it), then Unplaced when the model has one. */
export function pageItems(model: SplitModel): PageItem[] {
	const out: PageItem[] = model.chapters.map((c) => ({
		id: c.chapter.id,
		chapter: c.chapter,
		progress: c.progress,
		lines: c.sections.reduce(
			(sum, s) => sum + s.parts.reduce((t, p) => t + p.lines, 0),
			0,
		),
		model: c,
	}));
	if (model.unplaced)
		out.push({
			id: UNPLACED,
			chapter: null,
			progress: model.unplaced.progress,
			lines: model.unplaced.parts.reduce((t, p) => t + p.lines, 0),
			model: null,
		});
	return out;
}

/** "3 Routes and agent tools", "Housekeeping", "Unplaced" (null). */
export function chapterName(chapter: PageChapter | null): string {
	if (!chapter) return "Unplaced";
	return chapter.number ? `${chapter.number} ${chapter.title}` : chapter.title;
}

/**
 * Unplaced is drawn in the warning colour whenever the model has it (spec:
 * "in the warning colour, only when it is not empty"; an empty Unplaced is
 * no page at all), read or not: read, it also gets the tick, like any
 * chapter. One rule for the strip, the list, the file chips and the card.
 */
export const warns = (id: string): boolean => id === UNPLACED;

/** The chapter of an id anywhere in the split (top level or a subchapter). */
export function findChapter(
	model: SplitModel,
	id: string,
): PageChapter | undefined {
	for (const top of model.split.chapters) {
		if (top.id === id) return top;
		const sub = top.chapters?.find((c) => c.id === id);
		if (sub) return sub;
	}
	return undefined;
}

/** Every changed row of the page is reviewed or crossed off (and it has one). */
export const finished = (progress: Progress): boolean =>
	progress.clusters.total > 0 && clustersLeft(progress) === 0;

/** The page's progress in words: "40% reviewed", "reviewed", "nothing left", "nothing to read" (a page with no change). */
export function progressWords(progress: Progress, unit: Unit): string {
	if (progress.clusters.total === 0) return "nothing to read";
	if (nothingLeft(progress, unit)) return "nothing left";
	if (finished(progress)) return "reviewed";
	return `${pagePercent(progress, unit)}% reviewed`;
}

/** A count as the page writes it: "9,766". */
export const count = (value: number): string => value.toLocaleString("en-US");

/** "2,140 of 9,766 lines placed": how far a split in the making is. */
export function placedWords(model: SplitModel): string {
	const total = model.all.lines.total;
	const out = model.unplaced
		? model.unplaced.parts.reduce((t, p) => t + p.lines, 0)
		: 0;
	return `${count(total - out)} of ${count(total)} lines placed`;
}

/**
 * The push emptied it (CAR-538), as SinceModel.emptied reads it: a leaf
 * the read marks emptied; a parent whose subchapters are all emptied (at
 * least one), and itself too when it holds rows of its own.
 */
export function emptiedChapter(chapter: PageChapter): boolean {
	const subs = chapter.chapters ?? [];
	if (subs.length === 0) return chapter.emptied === true;
	return (
		subs.every((s) => s.emptied === true) &&
		(chapter.files.length === 0 || chapter.emptied === true)
	);
}

/** What is left to read of a page's progress, in `unit`. */
export function leftOf(progress: Progress, unit: Unit): number {
	const c = pageCounts(progress, unit);
	return Math.max(0, c.total - c.reviewed - c.crossedOff);
}
