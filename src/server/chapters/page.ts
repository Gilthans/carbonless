/**
 * A split as the page reads it (CAR-537), beside `viewOf`: the tree, the
 * texts with who wrote each on which patch set, and each chapter's rows by
 * file, as `readSplit` kept them (changed rows of the snapshot, each in one
 * chapter, none for a chapter that has subchapters). No counts and no
 * Unplaced: the page computes both from the review's files, so the
 * invariant holds whatever is sent here (principle 2). Texts go as stored:
 * the page's renderer makes them safe.
 */
import type { PageChapter, SplitPage, TextOf } from "../../shared/chapters.js";
import type { CrbEvent } from "../review/events.js";
import type { ChapterState, TextBy } from "./fold.js";
import type { SplitContext } from "./types.js";
import { chapterNumbers, splitOf } from "./view.js";

const textOf = (text: string, by: TextBy): TextOf => ({
	text,
	by: by.by,
	patchset: by.patchset,
});

/** The split of `ctx.head` that `events` fold to, for the page; null for none. */
export function pageOf(
	ctx: SplitContext,
	events: readonly CrbEvent[],
): SplitPage | null {
	const split = splitOf(ctx, events);
	if (!split) return null;
	const { raw, read } = split;
	const numbers = chapterNumbers(read.chapters);
	const chapterOf = (c: ChapterState): PageChapter => {
		const number = numbers.get(c.id);
		return {
			id: c.id,
			...(number !== undefined ? { number } : {}),
			title: c.title,
			intro: textOf(c.intro, c.introBy),
			...(c.closed ? { closed: true as const } : {}),
			...(c.housekeeping ? { housekeeping: true as const } : {}),
			files: (read.holds.get(c.id) ?? []).map((h) => ({ ...h })),
		};
	};
	const chapters: PageChapter[] = [];
	for (const c of read.chapters) {
		if (c.parent !== null) continue;
		const subs = read.chapters.filter((s) => s.parent === c.id);
		const top = chapterOf(c);
		chapters.push(
			subs.length > 0
				? { ...top, files: [], chapters: subs.map(chapterOf) }
				: top,
		);
	}
	return {
		revision: ctx.head.revision,
		patchset: ctx.head.patchset,
		by: raw.setBy.by,
		madeOn: raw.setBy.patchset,
		at: raw.setBy.ts,
		overview: textOf(read.overview, read.overviewBy),
		flow: read.flow,
		chapters,
		corrections: read.corrections,
	};
}
