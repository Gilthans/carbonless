/**
 * Triage events and analyses for tests (CAR-604): every text and id is
 * invented here.
 */
import type {
	Analysis,
	Ask,
	Dimension,
	Evidence,
	Path,
	Score,
} from "../src/shared/triage.js";

/** The `i`th item id: a lowercase ULID. */
export const itemId = (i: number) =>
	`01jt00000000000000000${String(i).padStart(5, "0")}`;

export const dimension = (
	id: string,
	score: Score,
	extra: Partial<Dimension> = {},
): Dimension => ({
	id,
	name: `Name of ${id}`,
	question: `What about ${id}?`,
	score,
	headline: `Headline of ${id}`,
	details: `Details of ${id}`,
	...extra,
});

export const evidence = (
	i: number,
	extra: Partial<Evidence> = {},
): Evidence => ({
	id: itemId(i),
	title: `Evidence ${i}`,
	details: "",
	sources: [{ file: `test/e${i}.test.ts`, range: [3, 9] }],
	...extra,
});

export const ask = (i: number, extra: Partial<Ask> = {}): Ask => ({
	id: itemId(i),
	text: `Please add ${i}`,
	...extra,
});

export const analysis = (
	head: string,
	extra: Partial<Analysis> = {},
): Analysis => ({
	head,
	base: "b".repeat(40),
	summary: "Adds a thing.",
	dimensions: [dimension("blast-radius", 4)],
	value: [],
	safety: [],
	asks: [],
	recommendation: { path: "prepare" satisfies Path, reason: "It is large" },
	...extra,
});
