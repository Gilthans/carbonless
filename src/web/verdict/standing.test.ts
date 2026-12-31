import { describe, expect, it } from "vitest";
import type { TriageView } from "../../shared/triage";
import type { PrOverview } from "../../shared/types";
import { postStands } from "./standing";

const AT = "2026-01-05T11:00:00Z";
const EARLIER = "2026-01-05T10:00:00Z";
const LATER = "2026-01-05T11:30:00Z";
const path = (to: "send-back" | "prepare", state = "posted") =>
	({
		path: to,
		head: "a",
		at: AT,
		post: { state, clientId: "tri.x" },
	}) as TriageView["path"];
type Review = PrOverview["reviews"][number];
/** The PR as GitHub lists it, with the viewer's latest review. */
const seen = (
	submittedAt: string,
	state: Review["state"],
	opinion?: Review["opinion"],
) =>
	({
		reviews: [
			{ author: "bob", state: "APPROVED", submittedAt: LATER, you: false },
			{
				author: "me",
				state,
				submittedAt,
				you: true,
				...(opinion ? { opinion } : {}),
			},
		],
	}) as unknown as PrOverview;

describe("postStands", () => {
	it.each([
		[
			"send-back",
			"itself",
			LATER,
			"CHANGES_REQUESTED",
			"CHANGES_REQUESTED",
			true,
		],
		[
			"send-back",
			"a comment since",
			LATER,
			"COMMENTED",
			"CHANGES_REQUESTED",
			true,
		],
		["send-back", "an approval since", LATER, "APPROVED", "APPROVED", false],
		["send-back", "dismissed since", LATER, "DISMISSED", "DISMISSED", false],
		[
			"send-back",
			"withdrawn by a comment",
			LATER,
			"COMMENTED",
			undefined,
			false,
		],
		[
			"send-back",
			"an approval before: the list is behind",
			EARLIER,
			"APPROVED",
			"APPROVED",
			true,
		],
		["prepare", "itself", LATER, "COMMENTED", undefined, true],
		[
			"prepare",
			"itself, over an opinion it couldn't dismiss",
			LATER,
			"COMMENTED",
			"APPROVED",
			true,
		],
		["prepare", "an approval since", LATER, "APPROVED", "APPROVED", false],
	] as const)("%s, %s", (to, _, at, state, opinion, stands) => {
		expect(postStands(path(to), seen(at, state, opinion))).toBe(stands);
	});

	it("one the read doesn't have yet stands; one that isn't posted doesn't", () => {
		const none = { reviews: [] } as unknown as PrOverview;
		expect(postStands(path("send-back"), none)).toBe(true);
		expect(postStands(path("send-back"), undefined)).toBe(true);
		expect(postStands(path("send-back", "posting"), none)).toBe(false);
		expect(postStands(null, none)).toBe(false);
	});
});
