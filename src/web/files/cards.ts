/**
 * Which card of Files changed: a file as the page shows it. Every page of
 * today has one card per file. A chapter's page can show one file on two
 * cards (CAR-537), so the page's state names cards, never files.
 */
export type CardId = string & { readonly __card: unique symbol };

/** A file's only card, on a page that shows each file once. */
export const fileCard = (index: number): CardId => String(index) as CardId;

/** A card's section's DOM id (`getElementById`; never a raw selector). */
export const cardDomId = (card: CardId) => `file-${card}`;

/** What the page knows of its cards: today the identity both ways. */
export interface PageCards {
	/**
	 * The card that shows this line of this file (the file's first card
	 * without a line), or undefined when the page shows none.
	 */
	cardFor(
		index: number,
		side?: "LEFT" | "RIGHT",
		line?: number,
	): CardId | undefined;
	/** The file's index in the comparison (a gone file's, its place after the files). */
	fileOf(card: CardId): number | undefined;
}

/** Each file on one card, whose id is its index. */
export const ONE_CARD_PER_FILE: PageCards = {
	cardFor: (index) => fileCard(index),
	fileOf: (card) => (/^(0|[1-9]\d*)$/.test(card) ? Number(card) : undefined),
};
