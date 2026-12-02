import { describe, expect, it } from "vitest";
import {
	buildGlossaryIndex,
	collision,
	GLOSSARY_LIMITS,
	type GlossaryEntry,
	glossaryProblem,
	matchText,
	normalizeTerm,
	similarEntries,
	words,
} from "./glossary.js";

let next = 0;
const entry = (
	term: string,
	synonyms: string[] = [],
	extra: Partial<GlossaryEntry> = {},
): GlossaryEntry => ({
	id: `e${next++}-${term}`,
	term,
	synonyms,
	definition: "",
	by: "human",
	books: [],
	...extra,
});

/** The matched text of each match, with its entry's term. */
const matched = (entries: GlossaryEntry[], text: string) => {
	const terms = new Map(entries.map((e) => [e.id, e.term]));
	return matchText(buildGlossaryIndex(entries), text).map((m) => [
		text.slice(m.from, m.to),
		terms.get(m.entry),
	]);
};

describe("words", () => {
	it("splits identifiers into lowercase words with offsets", () => {
		const text = "EnrichmentWorker roleMap_cache HTTPServer v2Api";
		expect(words(text)).toEqual([
			{ word: "enrichment", from: 0, to: 10 },
			{ word: "worker", from: 10, to: 16 },
			{ word: "role", from: 17, to: 21 },
			{ word: "map", from: 21, to: 24 },
			{ word: "cache", from: 25, to: 30 },
			{ word: "http", from: 31, to: 35 },
			{ word: "server", from: 35, to: 41 },
			{ word: "v", from: 42, to: 43 },
			{ word: "2", from: 43, to: 44 },
			{ word: "api", from: 44, to: 47 },
		]);
	});

	it("no words in punctuation or whitespace", () => {
		expect(words("  ++ -- \t\n")).toEqual([]);
	});

	it("an acronym's plural s stays on the acronym", () => {
		expect(
			words("userIDs getURLs IDsMap HTTPServer APIs").map((w) => w.word),
		).toEqual([
			"user",
			"ids",
			"get",
			"urls",
			"ids",
			"map",
			"http",
			"server",
			"apis",
		]);
		expect(normalizeTerm("URLs")).toBe("urls");
	});

	it("letters beyond ASCII are letters", () => {
		expect(words("größeWert").map((w) => w.word)).toEqual(["größe", "wert"]);
	});
});

describe("normalizeTerm", () => {
	it("every spelling of one name normalizes the same", () => {
		for (const spelling of [
			"EnrichmentWorker",
			"enrichment_worker",
			"ENRICHMENT_WORKER",
			"enrichment worker",
			"enrichment-worker",
		])
			expect(normalizeTerm(spelling)).toBe("enrichment worker");
	});

	it("specials drop out", () => {
		expect(normalizeTerm("<T>")).toBe("t");
		expect(normalizeTerm("C++")).toBe("c");
		expect(normalizeTerm("++")).toBe("");
	});
});

describe("matchText", () => {
	const role = entry("Role");
	const roleMap = entry("RoleMap");

	it("longest match first", () => {
		const idx = buildGlossaryIndex([role, roleMap]);
		expect(matchText(idx, "roleMapCache")).toEqual([
			{ from: 0, to: 7, entry: roleMap.id },
		]);
		expect(matchText(idx, "role map")).toEqual([
			{ from: 0, to: 8, entry: roleMap.id },
		]);
		expect(matchText(idx, "role, map")).toEqual([
			{ from: 0, to: 4, entry: role.id },
		]);
		expect(matchText(idx, "Role roleMap")).toEqual([
			{ from: 0, to: 4, entry: role.id },
			{ from: 5, to: 12, entry: roleMap.id },
		]);
	});

	it("matches never overlap", () => {
		const ab = entry("a b");
		const bc = entry("b c");
		expect(matched([ab, bc], "a b c")).toEqual([["a b", "a b"]]);
	});

	it("plural of the last word", () => {
		const entity = entry("Entity");
		const cls = entry("Class");
		expect(
			matched([entity, role, cls], "Entities entities Roles Classes"),
		).toEqual([
			["Entities", "Entity"],
			["entities", "Entity"],
			["Roles", "Role"],
			["Classes", "Class"],
		]);
		expect(matched([role], "Roley")).toEqual([]);
		// Only the last word takes a plural.
		expect(matched([roleMap], "rolesMap")).toEqual([]);
		expect(matched([roleMap], "roleMaps")).toEqual([["roleMaps", "RoleMap"]]);
	});

	it("an exact term beats another's plural", () => {
		const roles = entry("Roles");
		expect(matched([role, roles], "roles")).toEqual([["roles", "Roles"]]);
	});

	it("whole words only", () => {
		expect(matched([entry("map")], "bitmap")).toEqual([]);
		expect(matched([role], "controller")).toEqual([]);
		expect(matched([entry("map")], "bitMap")).toEqual([["Map", "map"]]);
	});

	it("multi-word terms in prose, never across two spaces or a line", () => {
		const ew = entry("enrichment worker");
		expect(matched([ew], "// the enrichment worker runs")).toEqual([
			["enrichment worker", "enrichment worker"],
		]);
		expect(matched([ew], "enrichment  worker")).toEqual([]);
		expect(matched([ew], "enrichment\nworker")).toEqual([]);
	});

	it("consecutive words: one token, or one space between tokens", () => {
		const ab = entry("a b");
		for (const text of ["a.b", "a_b", "aB", "a b", "a-b", "a/b"])
			expect(matched([ab], text), text).toEqual([[text, "a b"]]);
		for (const text of ["a  b", "a, b", "a\tb"])
			expect(matched([ab], text), text).toEqual([]);
	});

	it("punctuation other than the joiners _ - . / never joins words", () => {
		const ab = entry("a b");
		for (const text of ["a,b", "a(b", "a=b", "a);b", 'a"+"b', "a:b"])
			expect(matched([ab], text), text).toEqual([]);
		const roleMap = entry("RoleMap");
		const role = entry("Role");
		expect(matched([roleMap, role], "f(role,map)")).toEqual([["role", "Role"]]);
		expect(matched([roleMap], "role=map")).toEqual([]);
		expect(matched([roleMap], "role._map")).toEqual([["role._map", "RoleMap"]]);
	});

	it("acronyms match their plural, in code and in prose", () => {
		const id = entry("ID");
		const url = entry("URL");
		const api = entry("API");
		expect(matched([id, url, api], "userIDs getURLs APIs urls")).toEqual([
			["IDs", "ID"],
			["URLs", "URL"],
			["APIs", "API"],
			["urls", "URL"],
		]);
		// A term typed as the plural matches the lowercase spelling.
		expect(matched([entry("URLs")], "the urls and getURLs")).toEqual([
			["urls", "URLs"],
			["URLs", "URLs"],
		]);
	});

	it("terms with regex or HTML characters match as words", () => {
		const t = entry("<T>");
		const c = entry("C++");
		const dot = entry("a.b");
		expect(matched([t], "List<T>")).toEqual([["T", "<T>"]]);
		expect(matched([c], "use C++ here")).toEqual([["C", "C++"]]);
		expect(matched([dot], "axb a.b")).toEqual([["a.b", "a.b"]]);
	});

	it("synonyms match for their entry", () => {
		const ew = entry("EnrichmentWorker", ["enricher"]);
		expect(matchText(buildGlossaryIndex([ew]), "the enrichers")).toEqual([
			{ from: 4, to: 13, entry: ew.id },
		]);
	});

	it("exclude never matches that entry", () => {
		const idx = buildGlossaryIndex([role, roleMap]);
		expect(matchText(idx, "roleMap", { exclude: roleMap.id })).toEqual([
			{ from: 0, to: 4, entry: role.id },
		]);
		expect(matchText(idx, "role", { exclude: role.id })).toEqual([]);
	});

	it("an empty glossary matches nothing", () => {
		expect(matchText(buildGlossaryIndex([]), "anything at all")).toEqual([]);
	});
});

describe("glossaryProblem", () => {
	const ok = { term: "Role", synonyms: [], definition: "" };

	it("valid input has no problem", () => {
		expect(glossaryProblem(ok)).toBeNull();
		expect(
			glossaryProblem({
				term: "x".repeat(GLOSSARY_LIMITS.term),
				synonyms: Array.from(
					{ length: GLOSSARY_LIMITS.synonyms },
					(_, i) => `s${i}`,
				),
				definition: "d".repeat(GLOSSARY_LIMITS.definition),
			}),
		).toBeNull();
	});

	it("each limit names itself and the length sent", () => {
		expect(glossaryProblem({ ...ok, term: "" })).toContain("100");
		expect(glossaryProblem({ ...ok, term: "x".repeat(101) })).toMatch(
			/term is 101 characters.*100/,
		);
		expect(
			glossaryProblem({
				...ok,
				synonyms: Array.from({ length: 21 }, (_, i) => `s${i}`),
			}),
		).toMatch(/21 synonyms.*20/);
		expect(glossaryProblem({ ...ok, synonyms: ["y".repeat(101)] })).toMatch(
			/synonym is 101 characters.*100/,
		);
		expect(glossaryProblem({ ...ok, synonyms: [""] })).toContain("100");
		expect(glossaryProblem({ ...ok, definition: "d".repeat(2001) })).toBe(
			"definition is 2001 characters; the limit is 2000",
		);
	});

	it("a term or synonym needs a letter or digit", () => {
		expect(glossaryProblem({ ...ok, term: "++" })).toBe(
			"term has no letters or digits",
		);
		expect(glossaryProblem({ ...ok, synonyms: ["--"] })).toBe(
			"synonym has no letters or digits",
		);
	});
});

describe("collision", () => {
	it("a synonym equal to another entry's term collides with it", () => {
		const a = entry("EnrichmentWorker");
		const b = entry("Shard", ["piece"]);
		expect(
			collision([a, b], { term: "Enricher", synonyms: ["enrichment_worker"] }),
		).toBe(a);
		expect(collision([a, b], { term: "PIECE", synonyms: [] })).toBe(b);
		expect(collision([a, b], { term: "Other", synonyms: ["x"] })).toBeNull();
	});

	it("an entry never collides with itself", () => {
		const a = entry("Role", ["roles"]);
		expect(
			collision([a], { id: a.id, term: "role", synonyms: ["roles"] }),
		).toBeNull();
	});
});

describe("similarEntries", () => {
	it("ranks the closest first", () => {
		const shard = entry("Shard");
		const backfill = entry("Backfill");
		const worker = entry("BackfillWorker");
		const got = similarEntries([shard, backfill, worker], "backfiller");
		expect(got.indexOf(backfill)).toBeLessThan(got.indexOf(shard));
		expect(got.indexOf(worker)).toBeLessThan(got.indexOf(shard));
	});

	it("shared words rank above a shared prefix", () => {
		const roleMap = entry("RoleMap");
		const rolex = entry("Rolex");
		expect(similarEntries([rolex, roleMap], "role map")[0]).toBe(roleMap);
	});

	it("synonyms count", () => {
		const a = entry("EnrichmentWorker", ["enricher"]);
		const b = entry("Zeta");
		expect(similarEntries([b, a], "enricher job")[0]).toBe(a);
	});

	it("at most limit; none for an empty glossary", () => {
		const many = Array.from({ length: 9 }, (_, i) => entry(`Term${i}`));
		expect(similarEntries(many, "term")).toHaveLength(5);
		expect(similarEntries(many, "term", 2)).toHaveLength(2);
		expect(similarEntries([], "term")).toEqual([]);
	});
});
