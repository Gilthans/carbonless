import { describe, expect, it } from "vitest";
import { type CrbEvent, newEvent } from "../review/events.js";
import { presetTag, presetTags } from "./status.js";

const T = "case@1234567";
const start = (n: number, details?: Record<string, unknown>) =>
	newEvent(
		"patchset-started",
		"dan",
		{ patchset: n, revision: `r${n}`, mergeBase: "b", head: "h" },
		"human",
		1000 + n,
		details,
	) as CrbEvent;
const marks = (actor: string, details?: Record<string, unknown>) =>
	newEvent(
		"line-marks",
		actor,
		{ patchset: "r1", files: [] },
		"human",
		2000,
		details,
	) as CrbEvent;

describe("presetTags", () => {
	it("makes the tag from the branch's case and the commit's short OID", () => {
		expect(presetTag("crb-preset/case", "1234567abcdef")).toBe(T);
	});

	it("tagged start and tagged marks: applied, unchanged", () => {
		expect(
			presetTags(
				[
					start(1, { preset: T, presetPatchsets: 1 }),
					marks("dan", { preset: T }),
				],
				"dan",
			),
		).toEqual({
			tag: T,
			of: 1,
			applied: 1,
			appliedAt: 1001,
			changed: false,
			started: true,
		});
	});

	it("an untagged mark, even one that restores the same state: changed", () => {
		expect(
			presetTags(
				[
					start(1, { preset: T, presetPatchsets: 1 }),
					marks("dan", { preset: T }),
					marks("dan"),
				],
				"dan",
			).changed,
		).toBe(true);
	});

	it("an untagged patch set start after the preset's: changed", () => {
		expect(
			presetTags([start(1, { preset: T, presetPatchsets: 1 }), start(2)], "dan")
				.changed,
		).toBe(true);
	});

	it("two tagged starts of four: applied in part", () => {
		expect(
			presetTags(
				[
					start(1, { preset: T, presetPatchsets: 4 }),
					start(2, { preset: T, presetPatchsets: 4 }),
				],
				"dan",
			),
		).toMatchObject({ applied: 2, of: 4 });
	});

	it("untagged starts only: started without the preset", () => {
		expect(presetTags([start(1), marks("dan")], "dan")).toMatchObject({
			tag: null,
			started: true,
		});
	});

	it("another reviewer's untagged marks don't count", () => {
		expect(
			presetTags(
				[start(1, { preset: T, presetPatchsets: 1 }), marks("bob")],
				"dan",
			).changed,
		).toBe(false);
	});
});
