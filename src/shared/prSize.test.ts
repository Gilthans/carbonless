import { describe, expect, it } from "vitest";
import { prSize } from "./prSize.js";

const file = (additions: number, deletions: number) => ({
	additions,
	deletions,
});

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
