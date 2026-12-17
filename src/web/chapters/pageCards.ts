/**
 * A page's cards (CAR-537): on All one per file, as every page of today;
 * on a chapter's page one per part, section by section, in reading order.
 * A card's id comes from its section and its file, never from a position,
 * so the ids hold while a split grows (a chapter added before this one
 * names no card here anew). It only arranges the model's parts: every
 * part of the page is on exactly one card (principle 2).
 */
import type { DisplayHunk, FileView } from "../../shared/types";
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
export const partCard = (section: string, index: number): CardId =>
	`${section}:${index}` as CardId;

/** A hunk's extent on both sides, as the diff numbers its lines. */
export type HunkSpan = Pick<
	DisplayHunk,
	"oldStart" | "oldCount" | "newStart" | "newCount"
>;

/**
 * The page's cards in order: All (page null) is one per file,
 * `fileCard(index)`; a chapter's page is one per part, section by
 * section, `` `${section id}:${file index}` ``.
 *
 * On a chapter's page `cardFor` answers the card that shows the line: a
 * changed row, its part's card (undefined when another page holds it);
 * no line, the file's first card; any other line, the first card in
 * reading order whose part has a changed row in the hunk that holds the
 * line, undefined when none has (the page folds that hunk away) or when
 * no hunk holds it. `hunksOf` gives a file's hunks; while a file's are
 * unknown, such a line answers the file's first card. A file the page
 * shows nothing of answers undefined.
 */
export function pageCards(
	model: SplitModel | null,
	page: string | null,
	files: readonly FileView[],
	hunksOf?: (index: number) => readonly HunkSpan[] | undefined,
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
	// A hunk's chapters, by file index and the hunk's extent: the first ask
	// walks the hunk, later ones read this (rebuilt with the model).
	const hunkOwners = new Map<string, Set<string>>();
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
			// A changed row: its part's card, none when another page holds it.
			if (owner !== undefined) {
				return list.find((c) => c.part?.chapter === owner)?.id;
			}
			const hunks = hunksOf?.(index);
			if (!hunks) return first.id;
			const old = side === "LEFT";
			const hunk = hunks.find((h) => {
				const start = old ? h.oldStart : h.newStart;
				const count = old ? h.oldCount : h.newCount;
				return line >= start && line < start + count;
			});
			if (!hunk) return undefined;
			// The chapters a hunk shows, walked once per hunk (Find asks
			// this for every hit on an unchanged line, twice per search).
			const key = `${index}:${hunk.oldStart},${hunk.oldCount}:${hunk.newStart},${hunk.newCount}`;
			let owners = hunkOwners.get(key);
			if (!owners) {
				owners = new Set<string>();
				for (const [s, start, count] of [
					["old", hunk.oldStart, hunk.oldCount],
					["new", hunk.newStart, hunk.newCount],
				] as const) {
					for (let n = start; n < start + count; n++) {
						const o = model.chapterOf(index, s, n);
						if (o !== undefined) owners.add(o);
					}
				}
				hunkOwners.set(key, owners);
			}
			return list.find((c) => c.part && owners?.has(c.part.chapter))?.id;
		},
		fileOf: (card) => byId.get(card)?.index,
	};
}

/**
 * The first card with something left, or undefined. `left` says whether
 * a part has something left, as `nextUnread`'s (model.ts) does: by
 * default `fileLeft` of its counted clusters; the page passes its own
 * with "Ignore whitespace" on. A file on All is left by its clusters.
 */
export function firstUnread(
	cards: readonly PageCard[],
	files: readonly FileView[],
	left: (part: FilePart) => boolean = (part) => fileLeft(part.counted.clusters),
): PageCard | undefined {
	return cards.find((c) => {
		if (c.part) return left(c.part);
		const file = files.find((f) => f.index === c.index);
		return file !== undefined && fileLeft(file.clusters);
	});
}
