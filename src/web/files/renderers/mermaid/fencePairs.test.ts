import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { anyPaired, type FenceItem, fencePairs } from "./fencePairs";

describe("fencePairs (CAR-511)", () => {
	it("one changed fence: old paired with new", () => {
		expect(fencePairs(["graph TD\n A-->B"], ["graph TD\n A-->C"])).toEqual([
			{ kind: "pair", before: "graph TD\n A-->B", after: "graph TD\n A-->C" },
		]);
	});

	it("identical fences are the same, never a pair", () => {
		const items = fencePairs(["a"], ["a"]);
		expect(items).toEqual([{ kind: "same", source: "a" }]);
		expect(anyPaired(items)).toBe(false);
	});

	it("unchanged fences anchor; the changed ones between them pair in order", () => {
		expect(fencePairs(["x", "a", "y", "b"], ["x", "a2", "y", "b2"])).toEqual([
			{ kind: "same", source: "x" },
			{ kind: "pair", before: "a", after: "a2" },
			{ kind: "same", source: "y" },
			{ kind: "pair", before: "b", after: "b2" },
		]);
	});

	it("a fence added next to a changed one: nothing pairs there (which is which can't be told), each drawn alone", () => {
		expect(fencePairs(["a"], ["a2", "c"])).toEqual([
			{ kind: "old", source: "a" },
			{ kind: "new", source: "a2" },
			{ kind: "new", source: "c" },
		]);
		expect(fencePairs(["a", "b"], ["b"])).toEqual([
			{ kind: "old", source: "a" },
			{ kind: "same", source: "b" },
		]);
	});

	it("only one side has fences: no pairs", () => {
		expect(fencePairs([], ["n"])).toEqual([{ kind: "new", source: "n" }]);
		expect(fencePairs(["o"], [])).toEqual([{ kind: "old", source: "o" }]);
		expect(fencePairs([], [])).toEqual([]);
	});

	it("a swapped order pairs nothing wrongly as the same", () => {
		const items = fencePairs(["a", "b"], ["b", "a"]);
		// One anchors; the other is removed on one side and added on the other.
		expect(items.filter((f) => f.kind === "same")).toHaveLength(1);
		expect(anyPaired(items)).toBe(false);
	});

	it("property: every fence of each side shows exactly once, in order; same only for identical text", () => {
		const fence = fc.constantFrom("a", "b", "c", "d");
		fc.assert(
			fc.property(fc.array(fence), fc.array(fence), (old, nu) => {
				const items = fencePairs(old, nu);
				const oldOf = (f: FenceItem) =>
					f.kind === "same" || f.kind === "old"
						? [f.source]
						: f.kind === "pair"
							? [f.before]
							: [];
				const newOf = (f: FenceItem) =>
					f.kind === "same" || f.kind === "new"
						? [f.source]
						: f.kind === "pair"
							? [f.after]
							: [];
				expect(items.flatMap(oldOf)).toEqual(old);
				expect(items.flatMap(newOf)).toEqual(nu);
				for (const f of items)
					if (f.kind === "pair") expect(f.before).not.toBe(f.after);
			}),
		);
	});
});
