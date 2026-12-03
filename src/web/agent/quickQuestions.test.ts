import { describe, expect, it } from "vitest";
import { DEFAULT_QUESTIONS } from "../../shared/quickQuestions";
import {
	chipText,
	reviewQuestionList,
	viewedPatchset,
	withQuestion,
} from "./quickQuestions";

describe("withQuestion", () => {
	it("replaces an empty or blank box", () => {
		expect(withQuestion("", "Why this change?")).toBe("Why this change?");
		expect(withQuestion("  \n ", "Why this change?")).toBe("Why this change?");
		expect(withQuestion(" ", "/rereview")).toBe("/rereview");
	});

	it("appends on a new line after typed text, its trailing space dropped", () => {
		expect(withQuestion("Look at x.", "Is this tested?")).toBe(
			"Look at x.\nIs this tested?",
		);
		expect(withQuestion("  Look at x. \n\n", "Is this tested?")).toBe(
			"  Look at x.\nIs this tested?",
		);
	});

	it("keeps a question's newlines", () => {
		expect(withQuestion("", "Line one\nline two")).toBe("Line one\nline two");
		expect(withQuestion("x", "Line one\nline two")).toBe(
			"x\nLine one\nline two",
		);
	});

	it("puts a skill call first, the typed text after it as its input (CAR-204, option a)", () => {
		expect(withQuestion("also check the tests", "/rereview")).toBe(
			"/rereview also check the tests",
		);
		expect(withQuestion("  two\nlines \n", "/rereview")).toBe(
			"/rereview two\nlines",
		);
		expect(withQuestion("mine", "/rereview focus on tests")).toBe(
			"/rereview focus on tests mine",
		);
	});

	it("a skill call replaces the box's own call, keeping its rest", () => {
		expect(withQuestion("/explain the retry", "/rereview")).toBe(
			"/rereview the retry",
		);
		expect(withQuestion("/explain", "/rereview")).toBe("/rereview");
		expect(withQuestion("/explain ", "/rereview x")).toBe("/rereview x");
	});

	it("a question after a call is a question (CAR-203's rule)", () => {
		expect(withQuestion("/rereview", "Why this change?")).toBe(
			"/rereview\nWhy this change?",
		);
	});

	it("a leading path is no call", () => {
		expect(withQuestion("/etc/hosts here", "/rereview")).toBe(
			"/rereview /etc/hosts here",
		);
	});
});

describe("chipText", () => {
	it("shows newlines as spaces", () => {
		expect(chipText("One\ntwo\r\nthree")).toBe("One two three");
		expect(chipText("Plain")).toBe("Plain");
	});
});

describe("viewedPatchset", () => {
	it("a patch set's own number; the head, the next after the reviewer's; unknown without the session", () => {
		expect(viewedPatchset({ patchset: 1 }, 3)).toBe(1);
		expect(viewedPatchset({ patchset: 2 }, undefined)).toBe(2);
		expect(viewedPatchset({ head: "h1" }, 0)).toBe(1);
		expect(viewedPatchset({ head: "h3" }, 2)).toBe(3);
		expect(viewedPatchset({ head: "" }, undefined)).toBeUndefined();
	});
});

describe("the lists", () => {
	it("the defaults are the owner's; the review list is the re-review's from PS2", () => {
		expect(DEFAULT_QUESTIONS.span).toEqual([
			"Explain this code please",
			"Why this change?",
			"What calls this?",
			"Is this tested?",
		]);
		expect(reviewQuestionList(undefined)).toBeNull();
		expect(reviewQuestionList(1)).toBe("newPr");
		expect(reviewQuestionList(2)).toBe("rereview");
		expect(reviewQuestionList(5)).toBe("rereview");
	});
});
