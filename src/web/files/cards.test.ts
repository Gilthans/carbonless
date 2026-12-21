import { describe, expect, it } from "vitest";
import { type CardId, cardDomId, fileCard, ONE_CARD_PER_FILE } from "./cards";

describe("cards", () => {
	it("a file's only card is its index", () => {
		expect(fileCard(7)).toBe("7");
	});

	it("a card's section's id is file- and the card, as today's file-<index>", () => {
		expect(cardDomId(fileCard(3))).toBe("file-3");
		expect(cardDomId("01j0:3" as CardId)).toBe("file-01j0:3");
	});

	it("one card per file: the line doesn't matter", () => {
		expect(ONE_CARD_PER_FILE.cardFor(7, "RIGHT", 3)).toBe(fileCard(7));
		expect(ONE_CARD_PER_FILE.cardFor(7)).toBe(fileCard(7));
	});

	it("a card's file is its index back", () => {
		expect(ONE_CARD_PER_FILE.fileOf(fileCard(7))).toBe(7);
		expect(ONE_CARD_PER_FILE.fileOf(fileCard(0))).toBe(0);
	});

	it("a string that is no card of the page has no file", () => {
		for (const s of ["", "x", "07", "-1", "1.5", "01J:3", " 3"]) {
			expect(ONE_CARD_PER_FILE.fileOf(s as CardId)).toBeUndefined();
		}
	});
});
