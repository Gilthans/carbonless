import { describe, expect, it } from "vitest";
import { authorsOf, filtering, filterRows, NO_FILTERS } from "./homeFilter";
import { person, row } from "./testing";

const rows = [
	row({ number: 1, author: person("dan"), draft: false }),
	row({ number: 2, author: person("Alice"), draft: true }),
	row({ number: 3, author: person("alice"), draft: false }),
	row({ number: 4, author: person("bob"), draft: true }),
];
const nums = (list: { number: number }[]) => list.map((r) => r.number);

describe("filterRows", () => {
	it("no filter keeps every row, in order", () => {
		expect(nums(filterRows(rows, NO_FILTERS))).toEqual([1, 2, 3, 4]);
	});
	it('an author of "" (no viewer login read) is no filter, never one that hides every row', () => {
		const none = { author: "", draft: null };
		expect(nums(filterRows(rows, none))).toEqual([1, 2, 3, 4]);
		expect(filtering(none)).toBe(false);
	});
	it("by author, any case; drafts or non-drafts; combined", () => {
		expect(nums(filterRows(rows, { author: "ALICE", draft: null }))).toEqual([
			2, 3,
		]);
		expect(nums(filterRows(rows, { author: null, draft: "draft" }))).toEqual([
			2, 4,
		]);
		expect(nums(filterRows(rows, { author: null, draft: "ready" }))).toEqual([
			1, 3,
		]);
		expect(nums(filterRows(rows, { author: "alice", draft: "ready" }))).toEqual(
			[3],
		);
	});
});

describe("authorsOf", () => {
	it("each author once, the viewer first, then by login", () => {
		expect(authorsOf(rows, "dan").map((p) => p.login)).toEqual([
			"dan",
			"Alice",
			"bob",
		]);
	});
	it("narrows by plain text in the login, never a pattern", () => {
		const odd = [
			...rows,
			row({ number: 5, author: person("a.b") }),
			row({ number: 6, author: person("axb") }),
		];
		expect(authorsOf(odd, "dan", "LI").map((p) => p.login)).toEqual(["Alice"]);
		// "." matches only a dot; "(" doesn't throw.
		expect(authorsOf(odd, "dan", "a.").map((p) => p.login)).toEqual(["a.b"]);
		expect(authorsOf(odd, "dan", "(")).toEqual([]);
	});
});
