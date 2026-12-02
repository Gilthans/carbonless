import { describe, expect, it } from "vitest";
import { bestCpuRatio } from "../../test/cpu.js";
import {
	buildGlossaryIndex,
	type GlossaryEntry,
	type GlossaryIndex,
	matchText,
} from "./glossary.js";

/**
 * Matching costs time in proportion to the line, not to the glossary
 * (spec, "Performance"): the browser runs it per rendered line.
 */

const WORDS = [
	"enrichment",
	"worker",
	"role",
	"map",
	"entity",
	"shard",
	"backfill",
	"queue",
	"ingest",
	"cache",
];

/** A made-up name of 1–3 words, distinct per `i`. */
const termOf = (i: number) => {
	const parts = [WORDS[i % 10], WORDS[Math.floor(i / 10) % 10]];
	if (i >= 100) parts.push(`x${Math.floor(i / 100)}`);
	return parts.join("_");
};

const glossary = (n: number): GlossaryIndex =>
	buildGlossaryIndex(
		Array.from(
			{ length: n },
			(_, i): GlossaryEntry => ({
				id: `e${i}`,
				term: termOf(i),
				synonyms: [`${termOf(i)}Alias`],
				definition: "",
				by: "human",
				books: [],
			}),
		),
	);

/** Code-like lines mentioning the glossary's words often. */
const lines = (n: number) =>
	Array.from(
		{ length: n },
		(_, i) =>
			`  const ${WORDS[i % 10]}${WORDS[(i * 7) % 10]}Map = new ${WORDS[(i * 3) % 10]}Worker(${WORDS[(i * 5) % 10]}_queue, "the ${WORDS[i % 10]} ${WORDS[(i + 1) % 10]}"); // ${i}`,
	);

const matchAll = (index: GlossaryIndex, text: readonly string[]) => () => {
	for (const line of text) matchText(index, line);
};

describe("matchText CPU", () => {
	const file = lines(4000);

	it("a 500-entry glossary costs about a 5-entry one", () => {
		const { ratio } = bestCpuRatio(
			matchAll(glossary(500), file),
			matchAll(glossary(5), file),
		);
		expect(ratio).toBeLessThan(2);
	});

	// A review's composed glossary with books holds up to 2,000 (CAR-377).
	it("a 2000-entry glossary costs about a 5-entry one", () => {
		const { ratio } = bestCpuRatio(
			matchAll(glossary(2000), file),
			matchAll(glossary(5), file),
		);
		expect(ratio).toBeLessThan(2);
	});

	it("scales linearly with the lines", () => {
		const index = glossary(500);
		const quarter = file.slice(0, 1000);
		const { ratio } = bestCpuRatio(matchAll(index, file), () => {
			for (let k = 0; k < 4; k++) matchAll(index, quarter)();
		});
		expect(ratio).toBeLessThan(2);
	});

	it("one very long line scales linearly too", () => {
		const index = glossary(500);
		const long = [file.slice(0, 400).join(" ")];
		const quarterLong = [file.slice(0, 100).join(" ")];
		expect(long[0]?.length).toBeGreaterThan(10_000);
		const { ratio } = bestCpuRatio(matchAll(index, long), () => {
			for (let k = 0; k < 4; k++) matchAll(index, quarterLong)();
		});
		expect(ratio).toBeLessThan(2);
	});
});
