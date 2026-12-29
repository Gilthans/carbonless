import { describe, expect, it } from "vitest";
import { guessMergeHint } from "./merge";

type Facts = Parameters<typeof guessMergeHint>[0];
const open: Facts = {
	state: "OPEN",
	isDraft: false,
	mergeable: "MERGEABLE",
	youAuthor: true,
	reviews: [{ opinion: "APPROVED" }],
	checks: [{ status: "passing" }],
};

describe("guessMergeHint: the merge block's place from the overview's facts (CAR-594)", () => {
	it("open, mergeable, approved and green: Merge", () => {
		expect(guessMergeHint(open)).toEqual({ offer: "merge", yours: true });
		expect(guessMergeHint({ ...open, checks: [] })).toEqual({
			offer: "merge",
			yours: true,
		});
		expect(guessMergeHint({ ...open, youAuthor: false })).toEqual({
			offer: "merge",
			yours: false,
		});
	});

	it.each<[string, Partial<Facts>]>([
		["a draft", { isDraft: true }],
		["conflicting", { mergeable: "CONFLICTING" }],
		["mergeability unknown", { mergeable: "UNKNOWN" }],
		["not approved", { reviews: [] }],
		[
			"a change request standing",
			{ reviews: [{ opinion: "APPROVED" }, { opinion: "CHANGES_REQUESTED" }] },
		],
		["a failing check", { checks: [{ status: "failing" }] }],
		["a pending check", { checks: [{ status: "pending" }] }],
		["closed", { state: "CLOSED" }],
		["merged (most branches go)", { state: "MERGED" }],
	])("%s: no block", (_, over) => {
		expect(guessMergeHint({ ...open, ...over }).offer).toBeNull();
	});
});
