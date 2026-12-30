import { describe, expect, it } from "vitest";
import { sizeText } from "./size";

describe("sizeText", () => {
	it("one file is singular", () => {
		expect(sizeText({ files: 1, additions: 2, deletions: 0 })).toBe(
			"1 file +2 \u22120",
		);
	});

	it("uses U+2212 for the minus", () => {
		expect(sizeText({ files: 14, additions: 612, deletions: 95 })).toBe(
			"14 files +612 \u221295",
		);
	});

	it("a PR that changes no file says so", () => {
		expect(sizeText({ files: 0, additions: 0, deletions: 0 })).toBe(
			"No files changed",
		);
	});
});
