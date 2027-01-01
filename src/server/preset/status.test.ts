import { describe, expect, it } from "vitest";
import { analysis } from "../../../test/triage.js";
import { type CrbEvent, newEvent } from "../review/events.js";
import { presetTag, presetTags, triageChanged } from "./status.js";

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

	describe("the triage (CAR-604)", () => {
		const HEAD = "a".repeat(40);
		const tagged = { preset: T };
		const path = (actor: string, details?: Record<string, unknown>) =>
			newEvent(
				"triage-path",
				actor,
				{ head: HEAD, path: "quick" },
				"human",
				3000,
				details,
			) as CrbEvent;
		const edit = newEvent("triage-edit", "dan", {
			head: HEAD,
			analysis: null,
			target: { kind: "summary" },
			field: "text",
			value: "Mine",
		}) as CrbEvent;
		const decision = newEvent("triage-suggestion", "dan", {
			analysis: "0".repeat(26),
			target: { kind: "summary" },
			field: "text",
			decision: "accepted",
			value: "Yours",
		}) as CrbEvent;
		const set = newEvent(
			"triage-set",
			"dan",
			{ ...analysis(HEAD), agent: { name: "claude", version: "1" } },
			"ai",
		) as CrbEvent;
		const posted = newEvent("triage-posted", "dan", {
			clientId: `tri.${"0".repeat(26)}`,
			failed: "GitHub is down",
		}) as CrbEvent;
		const asked = newEvent("triage-requested", "dan", {
			head: HEAD,
			thread: "0".repeat(26),
			message: "1".repeat(26),
		}) as CrbEvent;

		it("the preset's own: unchanged", () => {
			expect(triageChanged([path("dan", tagged)], "dan")).toBe(false);
		});

		it.each([
			["an edit", edit],
			["a decision", decision],
			["a path", path("dan")],
			["an analysis of their agent's", set],
			["what a path of theirs posted", posted],
		])("%s made since: changed", (_, e) => {
			expect(triageChanged([path("dan", tagged), e], "dan")).toBe(true);
		});

		it("a request alone, or another reviewer's: unchanged", () => {
			expect(triageChanged([asked, path("bob")], "dan")).toBe(false);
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
