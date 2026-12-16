/**
 * A page's cards (CAR-537): on All one per file, as every page of today;
 * on a chapter's page one per part, section by section, in reading order.
 * A card's id comes from its section and its file, never from a position,
 * so the ids hold while a split grows (a chapter added before this one
 * names no card here anew). It only arranges the model's parts: every
 * part of the page is on exactly one card (principle 2).
 */
import type { FileView } from "../../shared/types";
import {
	type CardId,
	fileCard,
	ONE_CARD_PER_FILE,
	type PageCards,
} from "../files/cards";
import { fileLeft } from "../files/fileFinish";
import { type FilePart, pageSections, type SplitModel } from "./model";

/** A card of the page: a file on All, a part on a chapter's page. */
export interface PageCard {
	id: CardId;
	/** The file's index in the comparison. */
	index: number;
	/** Its section's id (a chapter's, or UNPLACED); null on All. */
	section: string | null;
	/** The part it shows; null on All (the whole file). */
	part: FilePart | null;
}

/** A part's card id: its section's id and its file's index. */
const partCard = (section: string, index: number): CardId =>
	`${section}:${index}` as CardId;

/**
 * The page's cards in order: All (page null) is one per file,
 * `fileCard(index)`; a chapter's page is one per part, section by
 * section, `` `${section id}:${file index}` ``.
 */
export function pageCards(
	model: SplitModel | null,
	page: string | null,
	files: readonly FileView[],
): { cards: PageCard[] } & PageCards {
	if (!model || page === null) {
		return {
			cards: files.map((f) => ({
				id: fileCard(f.index),
				index: f.index,
				section: null,
				part: null,
			})),
			...ONE_CARD_PER_FILE,
		};
	}
	const cards: PageCard[] = pageSections(model, page).flatMap((s) =>
		s.parts.map((part) => ({
			id: partCard(s.id, part.index),
			index: part.index,
			section: s.id,
			part,
		})),
	);
	const byId = new Map(cards.map((c) => [c.id as string, c]));
	const byFile = new Map<number, PageCard[]>();
	for (const c of cards) {
		const list = byFile.get(c.index);
		if (list) list.push(c);
		else byFile.set(c.index, [c]);
	}
	return {
		cards,
		cardFor(index, side, line) {
			const list = byFile.get(index);
			const first = list?.[0];
			if (!list || !first) return undefined;
			if (side === undefined || line === undefined) return first.id;
			const owner = model.chapterOf(
				index,
				side === "LEFT" ? "old" : "new",
				line,
			);
			// A context line (no changed row): the file's first card.
			if (owner === undefined) return first.id;
			// A changed row another page holds: none here.
			return list.find((c) => c.part?.chapter === owner)?.id;
		},
		fileOf: (card) => byId.get(card)?.index,
	};
}

/** The first card with something left, or undefined. */
export function firstUnread(
	cards: readonly PageCard[],
	files: readonly FileView[],
): PageCard | undefined {
	return cards.find((c) => {
		if (c.part) return fileLeft(c.part.counted.clusters);
		const file = files.find((f) => f.index === c.index);
		return file !== undefined && fileLeft(file.clusters);
	});
}
