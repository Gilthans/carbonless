import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	anyPaired,
	type FenceItem,
	fencePairs,
	sameDiagram,
} from "./fencePairs";

/** Small diagrams, as a Markdown file's fences hold them. */
const LOGIN = "graph TD\n  Login --> Auth\n  Auth --> Home\n";
const LOGIN_X = "graph TD\n  Login --> Verify\n  Verify --> Home\n";
const CART = "graph TD\n  Cart --> Pay\n  Pay --> Receipt\n";
const CART_X = "graph TD\n  Cart --> Pay\n  Pay --> Invoice\n";
const SHIP = "graph TD\n  Pack --> Ship\n  Ship --> Track\n";
const TALK =
	"sequenceDiagram\n  Shop->>Bank: Charge\n  Bank-->>Shop: Approved\n";
const TALK_X =
	"sequenceDiagram\n  Shop->>Bank: Authorize\n  Bank-->>Shop: Approved\n";

describe("sameDiagram (CAR-511)", () => {
	it("one diagram edited: a renamed step keeps most of its words", () => {
		expect(sameDiagram(LOGIN, LOGIN_X)).toBe(true);
		expect(sameDiagram(CART, CART_X)).toBe(true);
		expect(sameDiagram(TALK, TALK_X)).toBe(true);
		expect(sameDiagram("graph TD\n  A --> B", "graph TD\n  A --> C")).toBe(
			true,
		);
	});

	it("graph and flowchart are one type, as are stateDiagram and stateDiagram-v2; comments and front matter don't count", () => {
		expect(sameDiagram(LOGIN, LOGIN_X.replace("graph", "flowchart"))).toBe(
			true,
		);
		expect(
			sameDiagram(
				"stateDiagram\n  [*] --> Placed\n  Placed --> Paid",
				"%% states\nstateDiagram-v2\n  [*] --> Placed\n  Placed --> Shipped",
			),
		).toBe(true);
		expect(
			sameDiagram(`---\ntitle: Login\n---\n${LOGIN}`, `%% edited\n${LOGIN_X}`),
		).toBe(true);
	});

	it("unrelated diagrams, or another type, aren't one diagram", () => {
		expect(sameDiagram(LOGIN, CART_X)).toBe(false);
		expect(sameDiagram(CART, SHIP)).toBe(false);
		expect(
			sameDiagram(TALK, "graph TD\n  Shop --> Bank\n  Bank --> Approved"),
		).toBe(false);
		expect(sameDiagram("", "")).toBe(false);
	});
});

describe("fencePairs (CAR-511)", () => {
	it("one changed fence: old paired with new", () => {
		expect(fencePairs([LOGIN], [LOGIN_X])).toEqual([
			{ kind: "pair", before: LOGIN, after: LOGIN_X },
		]);
	});

	it("identical fences are the same, never a pair", () => {
		const items = fencePairs([LOGIN], [LOGIN]);
		expect(items).toEqual([{ kind: "same", source: LOGIN }]);
		expect(anyPaired(items)).toBe(false);
	});

	it("unchanged fences anchor; the changed ones between them pair in order", () => {
		expect(
			fencePairs([SHIP, LOGIN, TALK, CART], [SHIP, LOGIN_X, TALK, CART_X]),
		).toEqual([
			{ kind: "same", source: SHIP },
			{ kind: "pair", before: LOGIN, after: LOGIN_X },
			{ kind: "same", source: TALK },
			{ kind: "pair", before: CART, after: CART_X },
		]);
	});

	it("one removed, one edited, one appended (as many on each side): the unrelated ones are never merged, each drawn alone", () => {
		const items = fencePairs([LOGIN, CART], [CART_X, SHIP]);
		expect(anyPaired(items)).toBe(false);
		expect(items).toEqual([
			{ kind: "old", source: LOGIN },
			{ kind: "old", source: CART },
			{ kind: "new", source: CART_X },
			{ kind: "new", source: SHIP },
		]);
	});

	it("two fences swapped and both edited: neither merged into the other", () => {
		const items = fencePairs([LOGIN, CART], [CART_X, LOGIN_X]);
		expect(anyPaired(items)).toBe(false);
		expect(items).toHaveLength(4);
	});

	it("a type changed: not merged", () => {
		expect(
			fencePairs([TALK], ["graph TD\n  Shop --> Bank\n  Bank --> Approved"]),
		).toEqual([
			{ kind: "old", source: TALK },
			{
				kind: "new",
				source: "graph TD\n  Shop --> Bank\n  Bank --> Approved",
			},
		]);
	});

	it("a fence added next to a changed one: nothing pairs there (which is which can't be told), each drawn alone", () => {
		expect(fencePairs([LOGIN], [LOGIN_X, SHIP])).toEqual([
			{ kind: "old", source: LOGIN },
			{ kind: "new", source: LOGIN_X },
			{ kind: "new", source: SHIP },
		]);
		expect(fencePairs([LOGIN, CART], [CART])).toEqual([
			{ kind: "old", source: LOGIN },
			{ kind: "same", source: CART },
		]);
	});

	it("only one side has fences: no pairs", () => {
		expect(fencePairs([], [SHIP])).toEqual([{ kind: "new", source: SHIP }]);
		expect(fencePairs([SHIP], [])).toEqual([{ kind: "old", source: SHIP }]);
		expect(fencePairs([], [])).toEqual([]);
	});

	it("a swapped order pairs nothing wrongly as the same", () => {
		const items = fencePairs([LOGIN, CART], [CART, LOGIN]);
		// One anchors; the other is removed on one side and added on the other.
		expect(items.filter((f) => f.kind === "same")).toHaveLength(1);
		expect(anyPaired(items)).toBe(false);
	});

	it("property: every fence of each side shows exactly once, in order; same only for identical text", () => {
		const fence = fc.constantFrom(LOGIN, LOGIN_X, CART, CART_X, SHIP, TALK);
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
					if (f.kind === "pair") {
						expect(f.before).not.toBe(f.after);
						expect(sameDiagram(f.before, f.after)).toBe(true);
					}
			}),
		);
	});
});
