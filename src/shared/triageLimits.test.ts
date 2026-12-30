import { describe, expect, it } from "vitest";
import {
	analysis,
	ask,
	dimension,
	evidence,
	itemId,
} from "../../test/triage.js";
import type { Analysis, Source, Target } from "./triage.js";
import {
	analysisProblem,
	cleanValue,
	editProblem,
	TRIAGE_LIMITS as L,
	sourceProblem,
} from "./triageLimits.js";

const HEAD = "a".repeat(40);
const x = (n: number) => "x".repeat(n);
const with_ = (extra: Partial<Analysis>) =>
	analysisProblem(analysis(HEAD, extra));
const list = <T>(n: number, of: (i: number) => T): T[] =>
	Array.from({ length: n }, (_, i) => of(i));

it("the limits are the spec's table", () => {
	expect(L).toEqual({
		summary: 600,
		dimensions: 8,
		name: 40,
		question: 200,
		headline: 140,
		details: 2000,
		example: 100,
		evidence: 5,
		title: 120,
		sources: 4,
		path: 1024,
		check: 200,
		quote: 500,
		comment: 200,
		link: 2000,
		asks: 10,
		pageAsks: 20,
		ask: 500,
		askWhy: 300,
		reason: 140,
		suggestions: 40,
		suggestionWhy: 300,
		previousAsks: 20,
		previousAskWhy: 500,
		failure: 300,
		eventBytes: 256 * 1024,
	});
});

describe("analysisProblem", () => {
	it("null for a plain analysis", () => {
		expect(with_({})).toBeNull();
	});

	const dim = (extra: object) => ({
		dimensions: [dimension("d", 1, extra)],
	});
	const target: Target = { kind: "dimension", id: "d" };
	/** [what, the analysis with `n` of it, the limit]. */
	const counted: [string, (n: number) => Partial<Analysis>, number][] = [
		["the summary", (n) => ({ summary: x(n) }), L.summary],
		[
			"dimensions",
			(n) => ({ dimensions: list(n, (i) => dimension(`d${i}`, 1)) }),
			L.dimensions,
		],
		["a name", (n) => dim({ name: x(n) }), L.name],
		["a question", (n) => dim({ question: x(n) }), L.question],
		["a headline", (n) => dim({ headline: x(n) }), L.headline],
		["dimension details", (n) => dim({ details: x(n) }), L.details],
		[
			"an example of a 1",
			(n) => dim({ examples: { low: x(n), mid: "m", high: "h" } }),
			L.example,
		],
		[
			"an example of a 3",
			(n) => dim({ examples: { low: "l", mid: x(n), high: "h" } }),
			L.example,
		],
		[
			"an example of a 5",
			(n) => dim({ examples: { low: "l", mid: "m", high: x(n) } }),
			L.example,
		],
		["value items", (n) => ({ value: list(n, evidence) }), L.evidence],
		["safety items", (n) => ({ safety: list(n, evidence) }), L.evidence],
		["a title", (n) => ({ value: [evidence(1, { title: x(n) })] }), L.title],
		[
			"evidence details",
			(n) => ({ safety: [evidence(1, { details: x(n) })] }),
			L.details,
		],
		[
			"sources",
			(n) => ({
				value: [evidence(1, { sources: list(n, () => ({ check: "ci" })) })],
			}),
			L.sources,
		],
		["asks", (n) => ({ asks: list(n, (i) => ask(i)) }), L.asks],
		["an ask", (n) => ({ asks: [ask(1, { text: x(n) })] }), L.ask],
		["an ask's why", (n) => ({ asks: [ask(1, { why: x(n) })] }), L.askWhy],
		[
			"the reason",
			(n) => ({ recommendation: { path: "quick", reason: x(n) } }),
			L.reason,
		],
		[
			"suggestions",
			(n) => ({
				suggestions: list(n, () => ({ target, field: "score", why: "w" })),
			}),
			L.suggestions,
		],
		[
			"a suggestion's why",
			(n) => ({ suggestions: [{ target, field: "score", why: x(n) }] }),
			L.suggestionWhy,
		],
		[
			"previous asks",
			(n) => ({
				previousAsks: list(n, (i) => ({
					ask: itemId(i),
					status: "open",
					why: "",
					sources: [],
				})),
			}),
			L.previousAsks,
		],
		[
			"a previous ask's why",
			(n) => ({
				previousAsks: [
					{ ask: itemId(1), status: "open", why: x(n), sources: [] },
				],
			}),
			L.previousAskWhy,
		],
		[
			"a previous ask's sources",
			(n) => ({
				previousAsks: [
					{
						ask: itemId(1),
						status: "partly",
						why: "",
						sources: list(n, () => ({ check: "ci" })),
					},
				],
			}),
			L.sources,
		],
	];
	for (const [what, make, max] of counted) {
		it(`${what}: ${max} is fine, ${max + 1} is refused naming both`, () => {
			expect(with_(make(max))).toBeNull();
			const n = (v: number) => v.toLocaleString("en-US");
			const problem = with_(make(max + 1));
			expect(problem).toContain(n(max));
			expect(problem).toContain(n(max + 1));
		});
	}

	it("refuses what must hold something and doesn't", () => {
		for (const extra of [
			{ summary: " " },
			{ dimensions: [] },
			dim({ name: "" }),
			dim({ question: "\u200b" }),
			dim({ headline: "\u202e" }),
			dim({ examples: { low: "l", mid: " ", high: "h" } }),
			{ value: [evidence(1, { title: "" })] },
			{ asks: [ask(1, { text: "\n" })] },
			{ recommendation: { path: "quick" as const, reason: "" } },
			{ suggestions: [{ target, field: "score" as const, why: "" }] },
		]) {
			expect(with_(extra), JSON.stringify(extra)).toMatch(/empty|no dim/);
		}
	});

	it("measures a text once cleaned", () => {
		expect(with_({ summary: `  ${x(600)}\u202e\n` })).toBeNull();
	});

	it("refuses a bad id, a repeated one and a score off the scale", () => {
		expect(with_({ dimensions: [dimension("Blast Radius", 1)] })).toMatch(
			/Blast Radius/,
		);
		expect(with_({ dimensions: [dimension(x(41), 1)] })).not.toBeNull();
		expect(
			with_({ dimensions: [dimension("d", 1), dimension("d", 2)] }),
		).toMatch(/twice/);
		expect(with_({ value: [evidence(1)], safety: [evidence(1)] })).toMatch(
			/twice/,
		);
		expect(with_({ asks: [ask(1), ask(1)] })).toMatch(/twice/);
		expect(with_({ asks: [ask(1, { id: "a1" })] })).toMatch(/ULID/);
		for (const score of [0, 6, 2.5]) {
			expect(with_(dim({ score }))).toMatch(new RegExp(`score of ${score}`));
		}
	});

	it("refuses an ask for a dimension the analysis doesn't have", () => {
		const names = (id: string) =>
			with_({
				dimensions: [dimension("d", 5)],
				asks: [ask(1), ask(2, { dimension: id })],
			});
		expect(names("d")).toBeNull();
		expect(names("other")).toMatch(/ask 2: .*"other"/);
		expect(names("")).not.toBeNull();
	});

	it("refuses a suggestion whose field its target doesn't have", () => {
		const s = (t: Target, field: string) =>
			with_({ suggestions: [{ target: t, field: field as never, why: "w" }] });
		const item: Target = { kind: "value", id: itemId(1) };
		expect(s(item, "presence")).toBeNull();
		expect(s(item, "title")).toBeNull();
		expect(s(item, "headline")).toMatch(/headline/);
		expect(s(target, "presence")).toMatch(/presence/);
		expect(s({ kind: "summary" }, "text")).toBeNull();
		expect(s({ kind: "summary" }, "constructor")).not.toBeNull();
	});

	it("names the item whose source is bad", () => {
		expect(
			with_({
				safety: [evidence(1), evidence(2, { sources: [{ file: "" }] })],
			}),
		).toMatch(/safety 2/);
	});
});

describe("editProblem", () => {
	const dim: Target = { kind: "dimension", id: "d" };
	const item: Target = { kind: "safety", id: itemId(1) };
	const anAsk: Target = { kind: "ask", id: itemId(1) };

	it("each field at its limit and one over", () => {
		const cases: [Target, string, number][] = [
			[{ kind: "summary" }, "text", 600],
			[dim, "headline", 140],
			[dim, "details", 2000],
			[item, "title", 120],
			[item, "details", 2000],
			[anAsk, "text", 500],
		];
		for (const [t, field, max] of cases) {
			expect(editProblem(t, field, x(max))).toBeNull();
			expect(editProblem(t, field, x(max + 1))).toContain(
				(max + 1).toLocaleString("en-US"),
			);
		}
	});

	it("a score is 1 to 5", () => {
		for (const s of [1, 5]) expect(editProblem(dim, "score", s)).toBeNull();
		for (const s of [0, 6, 1.5, "3", null, Number.NaN]) {
			expect(editProblem(dim, "score", s)).toMatch(/1 to 5/);
		}
	});

	it("details may be empty, a headline may not", () => {
		expect(editProblem(dim, "details", "")).toBeNull();
		expect(editProblem(dim, "headline", "")).toMatch(/empty/);
	});

	it("refuses a pair not in the table, and a bad target", () => {
		for (const [t, field] of [
			[{ kind: "summary" }, "score"],
			[dim, "name"],
			[dim, "question"],
			[dim, "presence"],
			[item, "sources"],
			[anAsk, "why"],
			[{ kind: "summary", id: "d" }, "text"],
			[{ kind: "ask", id: "not-a-ulid" }, "text"],
			[{ kind: "value" }, "title"],
			[{ kind: "toString", id: "d" }, "text"],
		] as [Target, string][]) {
			expect(editProblem(t, field, "text")).not.toBeNull();
		}
		expect(editProblem(dim, "headline", 3)).not.toBeNull();
	});
});

describe("sourceProblem", () => {
	it("takes every kind, at its limit", () => {
		const fine: Source[] = [
			{ artifact: "shots/after.png", side: "head" },
			{ file: "src/a.ts" },
			{ file: x(1024), range: [1, 1] },
			{ check: x(200) },
			{ description: x(500) },
			{ comment: x(200) },
			{ link: "http://example.com/a" },
			{ link: `https://e.com/${x(1986)}` },
		];
		for (const s of fine)
			expect(sourceProblem(s), JSON.stringify(s)).toBeNull();
	});

	it("refuses one over each limit, naming it", () => {
		for (const [s, limit] of [
			[{ file: x(1025) }, "1,024"],
			[{ artifact: x(1025) }, "1,024"],
			[{ check: x(201) }, "200"],
			[{ description: x(501) }, "500"],
			[{ comment: x(201) }, "200"],
			[{ link: `https://e.com/${x(1987)}` }, "2,000"],
		] as [Source, string][]) {
			expect(sourceProblem(s)).toContain(limit);
		}
	});

	it("refuses a path that leaves the tree", () => {
		for (const path of [
			"",
			"/etc/passwd",
			"../x",
			"a/../../x",
			"a//b",
			"./a",
			"a\\b",
			"a\u0000b",
			"a\u202eb",
		]) {
			expect(sourceProblem({ file: path }), path).not.toBeNull();
			expect(sourceProblem({ artifact: path }), path).not.toBeNull();
		}
	});

	it("refuses a range that isn't one", () => {
		for (const range of [
			[0, 3],
			[5, 4],
			[1.5, 2],
			[-1, 2],
		] as [number, number][]) {
			expect(sourceProblem({ file: "a", range })).toMatch(/line/);
		}
	});

	it("refuses any link but http and https", () => {
		for (const link of [
			"javascript:alert(1)",
			"JaVaScRiPt:alert(1)",
			"data:text/html,x",
			"file:///etc/passwd",
			"//example.com",
			"example.com",
			"",
		]) {
			expect(sourceProblem({ link }), link).toMatch(/http/);
		}
	});

	it("refuses none or two kinds at once", () => {
		expect(sourceProblem({} as Source)).not.toBeNull();
		expect(
			sourceProblem({ check: "ci", link: "https://e.com" } as Source),
		).not.toBeNull();
	});
});

it("cleanValue: one line for a headline, lines kept for details, a score as it is", () => {
	const dim: Target = { kind: "dimension", id: "d" };
	expect(cleanValue(dim, "headline", " a\nb\u202e ")).toBe("a b");
	expect(cleanValue(dim, "details", " a\r\nb\u202e ")).toBe("a\nb");
	expect(cleanValue({ kind: "summary" }, "text", "a\nb")).toBe("a\nb");
	expect(cleanValue({ kind: "ask", id: itemId(1) }, "text", "a\nb")).toBe(
		"a b",
	);
	expect(cleanValue(dim, "score", 3)).toBe(3);
});
