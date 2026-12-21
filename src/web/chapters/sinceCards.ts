/**
 * A chapter's since page's cards (CAR-538): one per since part, in the
 * page's order, and the card that draws a line. A card draws a line when
 * its body (partBody over sinceRuns, as DiffBody draws it) has the line's
 * hunk and the line is a context row there or in one of its "here" runs.
 * A file's second card on the page is a card as any other.
 */
import type { SincePiece } from "../../shared/pieces";
import type { ClusterView, DiffLine, DisplayHunk } from "../../shared/types";
import type { CardId, PageCards } from "../files/cards";
import type { HitPos } from "../files/find/findInPr";
import { partCard } from "./pageCards";
import { type BodyItem, type PartRun, partBody } from "./partRuns";
import type { SincePart } from "./sinceModel";
import { sinceRuns } from "./sinceRuns";

/** A since page's card. */
export interface SinceCard {
	id: CardId;
	index: number;
	part: SincePart;
	/** Its part's chapter (a subchapter's, under the page's). */
	section: string;
	/** A gone file's (past the snapshot's files). */
	gone: boolean;
}

/** A file's since hunks, as the hunks read gives them (with `from`). */
export interface SinceHunks {
	hunks: readonly Pick<DisplayHunk, "lines">[];
	pieces?: readonly SincePiece[];
}

export interface SinceCardsInput {
	/** The page's parts (SinceModel.parts), in its order. */
	parts: readonly SincePart[];
	/** The snapshot's file indexes: a part of any other is a gone file's. */
	files: ReadonlySet<number>;
	/** Every part of a file (SinceModel.partsOf). */
	partsOf(index: number): readonly SincePart[];
	/** A file's clusters (none for a gone file). */
	clustersOf(index: number): readonly ClusterView[];
	/** A file's since hunks once read, else undefined. */
	hunksOf(index: number): SinceHunks | undefined;
}

export interface SinceCards extends PageCards {
	cards: SinceCard[];
	/**
	 * The card that draws a Find hit: a path's on the file's first card; a
	 * line by the since view's own numbers (a removed line's `oldNo`).
	 */
	cardOfHit(hit: HitPos): CardId | undefined;
}

/** What one card draws of its file's since hunks. */
interface Draw {
	runs: Map<DiffLine, PartRun>[];
	drawn: Set<number>;
}

/**
 * The page's cards. `cardFor` answers by GitHub's numbers (a removed
 * line by its base row, `baseNo`; an added or context line by `newNo`):
 * without a line, the file's first card; while the file's hunks are
 * unread, its first card too (the landing reads them first); a line no
 * hunk holds, or one no card draws, undefined (All shows it).
 */
export function sinceCards(input: SinceCardsInput): SinceCards {
	const cards: SinceCard[] = input.parts.map((part) => ({
		id: partCard(part.chapter, part.index),
		index: part.index,
		part,
		section: part.chapter,
		gone: !input.files.has(part.index),
	}));
	const byId = new Map(cards.map((c) => [c.id as string, c]));
	const byFile = new Map<number, SinceCard[]>();
	for (const c of cards) {
		const list = byFile.get(c.index);
		if (list) list.push(c);
		else byFile.set(c.index, [c]);
	}
	// Each card's draw, per hunks read (a new read draws anew).
	const draws = new WeakMap<SinceHunks, Map<string, Draw>>();
	const drawOf = (card: SinceCard, h: SinceHunks): Draw => {
		let of = draws.get(h);
		if (!of) {
			of = new Map();
			draws.set(h, of);
		}
		const had = of.get(card.id);
		if (had) return had;
		const clusters = input.clustersOf(card.index);
		const all = input.partsOf(card.index);
		const runs = h.hunks.map(
			(hunk, i) =>
				sinceRuns(hunk, i, clusters, h.pieces ?? [], all, card.part.chapter)
					.runs,
		);
		const body: BodyItem[] = partBody(h.hunks, (i) => runs[i] ?? new Map());
		const drawn = new Set<number>();
		for (const item of body) if (item.kind === "hunk") drawn.add(item.index);
		const draw = { runs, drawn };
		of.set(card.id, draw);
		return draw;
	};
	const cardOfLine = (
		index: number,
		pick: (l: DiffLine) => boolean,
	): CardId | undefined => {
		const list = byFile.get(index);
		const first = list?.[0];
		if (!list || !first) return undefined;
		const h = input.hunksOf(index);
		if (!h) return first.id;
		let at: { hunk: number; line: DiffLine } | undefined;
		h.hunks.some((hunk, i) => {
			const line = hunk.lines.find(pick);
			if (line) at = { hunk: i, line };
			return line !== undefined;
		});
		if (!at) return undefined;
		const { hunk, line } = at;
		for (const card of list) {
			const draw = drawOf(card, h);
			if (!draw.drawn.has(hunk)) continue;
			if (line.kind === "context") return card.id;
			// The run the line is in: the last one started since a context row.
			const map = draw.runs[hunk];
			let run: PartRun | undefined;
			for (const l of h.hunks[hunk]?.lines ?? []) {
				if (l.kind === "context") run = undefined;
				else run = map?.get(l) ?? run;
				if (l === line) break;
			}
			if (run?.kind === "here") return card.id;
		}
		return undefined;
	};
	const cardFor: PageCards["cardFor"] = (index, side, line) => {
		if (side === undefined || line === undefined)
			return byFile.get(index)?.[0]?.id;
		return side === "LEFT"
			? cardOfLine(index, (l) => l.kind === "del" && l.baseNo === line)
			: cardOfLine(index, (l) => l.kind !== "del" && l.newNo === line);
	};
	return {
		cards,
		cardFor,
		cardOfHit(hit) {
			if (hit.side === "path" || hit.side === "oldPath")
				return byFile.get(hit.index)?.[0]?.id;
			if (hit.side === "LEFT") {
				// A removed line: by its base row (baseNo), as a link names it;
				// one only an earlier patch set had (no baseNo) by the line itself.
				const h = input.hunksOf(hit.index);
				const del = h?.hunks
					.flatMap((x) => x.lines)
					.find((l) => l.kind === "del" && l.oldNo === hit.line);
				return del?.baseNo != null
					? cardFor(hit.index, "LEFT", del.baseNo)
					: cardOfLine(
							hit.index,
							(l) => l.kind === "del" && l.oldNo === hit.line,
						);
			}
			return cardFor(hit.index, "RIGHT", hit.line);
		},
		fileOf: (card) => byId.get(card)?.index,
	};
}
