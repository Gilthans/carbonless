import { describe, expect, it } from "vitest";
import {
	byAgent,
	byHand,
	itemId,
	shownAnalysis,
	shownAsk,
	shownEvidence,
} from "../../../test/triage";
import { suggestionsOf } from "./suggestions";

describe("suggestionsOf: the asks", () => {
	it("counts another text and an ask to add back, after the rest, each once", () => {
		const a = shownAnalysis("a".repeat(40), {
			summary: byHand("Mine", "Theirs", "why"),
		});
		expect(
			suggestionsOf(a, [
				shownAsk(1),
				shownAsk(2, { text: byHand("Mine", "Theirs", "why") }),
				shownAsk(3, { addBack: { why: "Still untested" } }),
			]),
		).toEqual([{ summary: true }, { ask: itemId(2) }, { ask: itemId(3) }]);
	});
});

describe("suggestionsOf: the evidence", () => {
	it("counts a suggestion on an item's title or details, and an item to add back, each once", () => {
		const a = shownAnalysis("a".repeat(40), {
			value: [
				shownEvidence(1, { title: byHand("Mine", "Theirs", "why") }),
				shownEvidence(2, {
					title: byAgent("Back"),
					addBack: { why: "CI shows it" },
				}),
			],
			safety: [
				shownEvidence(3, { details: byHand("Mine", "Theirs", "why") }),
				shownEvidence(4),
			],
		});
		expect(suggestionsOf(a, [])).toEqual([
			{ evidence: itemId(1) },
			{ evidence: itemId(2) },
			{ evidence: itemId(3) },
		]);
	});
});
