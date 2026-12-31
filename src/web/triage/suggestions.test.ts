import { describe, expect, it } from "vitest";
import {
	byAgent,
	byHand,
	itemId,
	shownAnalysis,
	shownEvidence,
} from "../../../test/triage";
import { suggestionsOf } from "./suggestions";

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
		expect(suggestionsOf(a)).toEqual([
			{ evidence: itemId(1) },
			{ evidence: itemId(2) },
			{ evidence: itemId(3) },
		]);
	});
});
