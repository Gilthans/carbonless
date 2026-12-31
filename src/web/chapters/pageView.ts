/**
 * What Files changed does on a chapter's page (CAR-537), as pure rules:
 * what the bar counts, what opens on arriving and after a finished card,
 * and what the foot names. The page (FilesPage) only wires them.
 */

import type { SinceUnit } from "../../shared/pieces";
import { countedProgress, reviewProgress } from "../../shared/progress";
import { sinceProgress } from "../../shared/rereview/sinceProgress";
import type { FileView, Progress, RereviewAnswer } from "../../shared/types";
import type { CardId } from "../files/cards";
import { fileLeft, nextFile } from "../files/fileFinish";
import { countedUnits, goneFileView, gonePartCount } from "../files/since";
import type { Unit } from "../files/unit";
import type { FootNext } from "./ChapterFoot";
import {
	type FilePart,
	nextUnread,
	pageSections,
	type Section,
	type SplitModel,
	UNPLACED,
} from "./model";
import { chapterName, findChapter, pageItems, progressWords } from "./names";
import { firstUnread, type PageCard } from "./pageCards";
import type { SinceModel, SincePart } from "./sinceModel";

/**
 * Whether a part has something left, as the bar counts: with "Ignore
 * whitespace" on, its whitespace-only clusters aren't left (CAR-218).
 */
export const partLeft =
	(ignoreWs: boolean) =>
	(part: FilePart): boolean =>
		fileLeft(
			ignoreWs
				? part.counted.clusters.filter((c) => !c.whitespaceOnly)
				: part.counted.clusters,
		);

/**
 * The page's progress, as the bar counts it: its parts as files, the
 * whitespace-only clusters left out with "Ignore whitespace" on (and how
 * many). A page with no part counts nothing.
 */
export function pageProgress(
	model: SplitModel,
	page: string,
	ignoreWs: boolean,
): { progress: Progress; leftOut: number } {
	const parts = pageSections(model, page).flatMap((s) => s.parts);
	const files: FileView[] = parts.map((p) => p.counted);
	return ignoreWs
		? countedProgress(files)
		: { progress: reviewProgress(files), leftOut: 0 };
}

/**
 * The card to open on arriving at a page: its first unread one, and
 * whether it is the page's first card (then the chapter's card stays in
 * view); none when nothing is unread or its section starts folded.
 */
export function arrivalCard(
	cards: readonly PageCard[],
	files: readonly FileView[],
	left: (part: FilePart) => boolean,
	startsFolded: (section: string | null) => boolean,
): { card: CardId; first: boolean } | null {
	const card = firstUnread(cards, files, left);
	if (!card || startsFolded(card.section)) return null;
	return { card: card.id, first: card === cards[0] };
}

/** What a finished card leads to on a chapter's page. */
export type AfterFinish =
	| { kind: "open"; card: CardId }
	/** Nothing is left on the page: the foot comes into view. */
	| { kind: "foot" }
	/** A card of a section that starts folded: nothing opens. */
	| { kind: "nothing" };

/**
 * After `card` is finished: the next card of the page with something left
 * (in the page's order, wrapping; `nextFile`'s rule over the cards), the
 * foot when none is, nothing after a card of a section that starts
 * folded. A card whose section is folded now is no candidate.
 */
export function afterFinish(
	cards: readonly PageCard[],
	card: CardId,
	left: (part: FilePart) => boolean,
	startsFolded: (section: string | null) => boolean,
	folded: (section: string | null) => boolean,
): AfterFinish {
	const at = cards.find((c) => c.id === card);
	if (!at) return { kind: "nothing" };
	if (startsFolded(at.section)) return { kind: "nothing" };
	const candidates = cards
		.filter((c) => c === at || !folded(c.section))
		.map((c, index) => ({
			index,
			clusters: c.part?.counted.clusters ?? [],
			card: c,
		}));
	const from = candidates.find((c) => c.card === at)?.index ?? -1;
	const next = nextFile(candidates, from, (c) =>
		c.card.part ? left(c.card.part) : false,
	);
	return next ? { kind: "open", card: next.card.id } : { kind: "foot" };
}

/**
 * A since page's move on (CAR-538): after `card` is finished, the next of
 * the page's own cards (in page order, wrapping, a file's second card on
 * the page as any other) whose part `left` says has something left.
 * Undefined when none has, or when `card` isn't the page's. A card of a
 * folded section is no candidate. The since page has no foot yet: the
 * caller just closes the card then.
 */
export function afterSinceFinish<C extends { id: CardId; section: string }>(
	cards: readonly C[],
	card: CardId,
	left: (card: C) => boolean,
	folded: (section: string) => boolean,
): CardId | undefined {
	const at = cards.findIndex((c) => c.id === card);
	if (at === -1) return undefined;
	for (let step = 1; step < cards.length; step++) {
		const next = cards[(at + step) % cards.length] as C;
		if (!folded(next.section) && left(next)) return next.id;
	}
	return undefined;
}

/**
 * A since page's cards the page shows (CAR-538): those of the files the
 * list shows (its "needs eyes" filter, as step 2's page follows it) and
 * of the gone files shown, in the page's order.
 */
export function sinceCardsShown<C extends { index: number; gone: boolean }>(
	cards: readonly C[],
	files: readonly { index: number }[],
	gone: readonly { index: number }[],
): C[] {
	const shown = new Set(files.map((f) => f.index));
	const goneShown = new Set(gone.map((g) => g.index));
	return cards.filter((c) =>
		c.gone ? goneShown.has(c.index) : shown.has(c.index),
	);
}

/**
 * A since page's bar note (CAR-538): how many whitespace-only units its
 * chapter leaves out with "Ignore whitespace" on, as its progress counts
 * them (the chapter's units alone, never the whole view's); undefined
 * with no chapters.
 */
export function sinceChapterLeftOut(
	parts: readonly { units: readonly SinceUnit[] }[],
	ignoreWs: boolean,
): number | undefined {
	return ignoreWs
		? countedUnits(
				parts.flatMap((p) => p.units),
				true,
			).leftOut
		: undefined;
}

/**
 * The foot's "Next": the next page with something left (`nextUnread`'s
 * id), named and counted; null when nothing is left in the PR.
 */
export function footNext(
	model: SplitModel,
	next: string | undefined,
	unit: Unit,
): FootNext | null {
	if (next === undefined) return null;
	const item = pageItems(model).find((i) => i.id === next);
	if (!item) return null;
	const words = progressWords(item.progress, unit);
	return item.chapter
		? {
				...(item.chapter.number ? { number: item.chapter.number } : {}),
				title: item.chapter.title,
				words,
			}
		: { title: chapterName(null), words };
}

/**
 * Whether a since part has something left to read, as the since bar
 * counts (with "Ignore whitespace" on, its whitespace-only units aren't
 * left) (CAR-538).
 */
export const sincePartLeft =
	(ignoreWs: boolean) =>
	(part: Pick<SincePart, "units">): boolean =>
		countedUnits(part.units, ignoreWs).units.some(
			(u) => u.state === "unreviewed",
		);

/**
 * A since page's "Next" (CAR-538): after `page`, the next chapter in
 * reading order (wrapping) whose since parts have something left
 * (`left`): one with nothing new, or emptied with nothing to read, is
 * passed over; then Unplaced when it has a part; undefined when nothing
 * is left (Final Verdict). `readOnly` (an earlier patch set): never
 * undefined while the split has another page.
 */
export function sinceNextUnread(
	model: SplitModel,
	since: Pick<SinceModel, "parts">,
	page: string,
	left: (part: SincePart) => boolean,
	readOnly = false,
): string | undefined {
	const order = [...model.chapters.map((c) => c.chapter.id), UNPLACED];
	const from = order.indexOf(page);
	for (let k = 1; k <= order.length; k++) {
		const id = order[(from + k) % order.length] as string;
		const parts = since.parts(id);
		if (parts.length > 0 && parts.some(left)) return id;
	}
	// An earlier patch set marks nothing: its foot goes on in the split's
	// order, as step 2's does, never to Final Verdict (even when no chapter
	// has since parts, a push that only rebased).
	if (readOnly) return nextUnread(model, page, () => true);
	return undefined;
}

/**
 * The since foot's "Next": `next` named as the full diff's foot names it,
 * counted by what is new in it (SinceModel.progress).
 */
export function sinceFootNext(
	model: SplitModel,
	since: Pick<SinceModel, "progress">,
	next: string | undefined,
	unit: Unit,
	ignoreWs: boolean,
): FootNext | null {
	if (next === undefined) return null;
	const words = progressWords(since.progress(next, unit, ignoreWs), unit);
	// Unplaced in the since view only (taken-back lines): named all the same.
	const named =
		footNext(model, next, unit) ??
		(next === UNPLACED ? { title: chapterName(null), words } : null);
	return named && { ...named, words };
}

/** An outline's row on a since page: the part, counted by what is new in it. */
type OutlinePart = FilePart & {
	progress?: Progress;
	/** A gone file whose change is the base's (the answer's `gone.base`, CAR-565). */
	byBase?: true;
};

/**
 * A since page's outline (CAR-538): its sections in the page's order
 * (each chapter as its parts first come, as the page draws its cards),
 * each counted by SinceModel.progress; a row per since part, its file's
 * kind, test flag, cut and +/− from the viewed split's part (step 2's
 * row), its lines and meter from the part's own units. A part the full
 * diff hasn't is a whole file's row: a gone file's (`gone`, the answer's)
 * with its kind and the +/− of its pieces here (CAR-565: one deleted
 * since reads deleted, as in the tree), and cut when other pieces of it
 * are in another chapter; taken-back lines' with none.
 */
export function sinceOutlineSections(
	model: SplitModel,
	since: Pick<SinceModel, "parts" | "progress">,
	page: string,
	files: readonly FileView[],
	unit: Unit,
	ignoreWs: boolean,
	gone: RereviewAnswer["files"] = [],
): Section[] {
	const out: (Section & { parts: OutlinePart[] })[] = [];
	for (const p of since.parts(page)) {
		let section = out.find((s) => s.id === p.chapter);
		if (!section) {
			section = {
				id: p.chapter,
				chapter:
					p.chapter === UNPLACED
						? null
						: (findChapter(model, p.chapter) ?? null),
				parts: [],
				progress: since.progress(p.chapter, unit, ignoreWs),
			};
			out.push(section);
		}
		const units = countedUnits(p.units, ignoreWs).units;
		const full = model.partsOf(p.index).find((x) => x.chapter === p.chapter);
		const own = files.find((f) => f.index === p.index);
		const goneFile = own ? undefined : gone.find((f) => f.index === p.index);
		const count = gonePartCount(goneFile?.pieces, p.whole);
		const base: FilePart = full ?? {
			chapter: p.chapter,
			index: p.index,
			pieces: [],
			whole: [],
			counted:
				own ?? goneFileView(goneFile ?? { index: p.index, path: p.path }),
			lines: 0,
			added: count.additions,
			removed: count.deletions,
			// A gone file cut over chapters: some of its pieces are elsewhere.
			entire: p.whole.length >= (goneFile?.pieces?.length ?? 0),
			others: [],
		};
		section.parts.push({
			...base,
			lines: units.reduce((t, u) => t + u.lines, 0),
			progress: sinceProgress(units),
			...(goneFile?.gone?.base ? { byBase: true as const } : {}),
		});
	}
	return out;
}
