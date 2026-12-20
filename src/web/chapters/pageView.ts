/**
 * What Files changed does on a chapter's page (CAR-537), as pure rules:
 * what the bar counts, what opens on arriving and after a finished card,
 * and what the foot names. The page (FilesPage) only wires them.
 */

import type { SinceUnit } from "../../shared/pieces";
import { countedProgress, reviewProgress } from "../../shared/progress";
import type { FileView, Progress } from "../../shared/types";
import type { CardId } from "../files/cards";
import { fileLeft, nextFile } from "../files/fileFinish";
import { countedUnits } from "../files/since";
import type { Unit } from "../files/unit";
import type { FootNext } from "./ChapterFoot";
import { type FilePart, pageSections, type SplitModel } from "./model";
import { chapterName, pageItems, progressWords } from "./names";
import { firstUnread, type PageCard } from "./pageCards";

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
 * with the switch off.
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
