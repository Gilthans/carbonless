import type { Shown, ShownAnalysis } from "../../shared/triage";

/** Where an open suggestion shows: the summary, or a dimension's tile. */
export type Place = { summary: true } | { dimension: string };

const open = (...fields: Shown<unknown>[]) =>
	fields.filter((f) => f.suggestion !== undefined);

/**
 * The open suggestions the page shows, in its order. What the evidence and
 * the asks add shows with them: a count never leads to nothing.
 */
export const suggestionsOf = (a: ShownAnalysis): Place[] => [
	...open(a.summary).map(() => ({ summary: true }) as const),
	...a.dimensions.flatMap((d) =>
		open(d.score, d.headline, d.details).map(() => ({ dimension: d.id })),
	),
];
