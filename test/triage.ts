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
	Shown,
	ShownAnalysis,
	ShownAsk,
	ShownDimension,
	ShownEvidence,
	TriageView,
} from "../src/shared/triage.js";
import { emptyTriage } from "../src/shared/triage.js";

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

/** A value of the agent's, as the page shows it. */
export const byAgent = <T>(value: T): Shown<T> => ({ value, by: "ai" });

/** A value of the reviewer's over the agent's; `why`: the agent suggests its own again. */
export const byHand = <T>(value: T, agent: T, why?: string): Shown<T> => ({
	value,
	by: "human",
	agent,
	...(why ? { suggestion: { value: agent, why } } : {}),
});

export const shownDimension = (
	id: string,
	score: Score,
	extra: Partial<ShownDimension> = {},
): ShownDimension => {
	const { headline, details, score: _, ...rest } = dimension(id, score);
	return {
		...rest,
		score: byAgent(score),
		headline: byAgent(headline),
		details: byAgent(details),
		...extra,
	};
};

export const shownEvidence = (
	i: number,
	extra: Partial<ShownEvidence> = {},
): ShownEvidence => {
	const { title, details, sources } = evidence(i);
	return {
		id: itemId(i),
		title: byAgent(title),
		details: byAgent(details),
		sources,
		...extra,
	};
};

export const shownAsk = (
	i: number,
	extra: Partial<ShownAsk> = {},
): ShownAsk => ({
	id: itemId(i),
	text: byAgent(ask(i).text),
	...extra,
});

export const shownAnalysis = (
	head: string,
	extra: Partial<ShownAnalysis> = {},
): ShownAnalysis => ({
	id: itemId(900),
	head,
	base: "b".repeat(40),
	at: "2026-01-05T11:00:00Z",
	agent: { name: "claude-agent-acp", version: "1.0.0" },
	patchset: null,
	older: false,
	summary: byAgent("Adds a thing."),
	dimensions: [shownDimension("blast-radius", 4)],
	value: [],
	safety: [],
	recommendation: { path: "prepare", reason: "It is large" },
	...extra,
});

/** What `GET /triage` answers on a review the reviewer may write in. */
export const triageView = (extra: Partial<TriageView> = {}): TriageView => ({
	...emptyTriage("overview"),
	rev: "1".repeat(40),
	writable: true,
	...extra,
});
