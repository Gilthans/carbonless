import { describe, expect, it } from "vitest";
import type { FileSummary } from "../../shared/types";
import { prSize, sizeText } from "./size";

const file = (additions: number, deletions: number) =>
	({ additions, deletions }) as FileSummary;

describe("prSize", () => {
	it("sums files, additions and deletions", () => {
		expect(prSize([file(600, 90), file(12, 0), file(0, 5)])).toEqual({
			files: 3,
			additions: 612,
			deletions: 95,
		});
		expect(prSize([])).toEqual({ files: 0, additions: 0, deletions: 0 });
	});
});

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
