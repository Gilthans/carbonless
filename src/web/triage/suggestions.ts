import type { Shown, ShownAnalysis, ShownAsk } from "../../shared/triage";

/** Where an open suggestion shows: the summary, a dimension's tile, an evidence item or an ask. */
export type Place =
	| { summary: true }
	| { dimension: string }
	| { evidence: string }
	| { ask: string };

const open = (...fields: Shown<unknown>[]) =>
	fields.filter((f) => f.suggestion !== undefined);

/**
 * The open suggestions the page shows, in its order. An item to add back counts once.
 */
export const suggestionsOf = (
	a: ShownAnalysis,
	asks: readonly ShownAsk[],
): Place[] => [
	...open(a.summary).map(() => ({ summary: true }) as const),
	...a.dimensions.flatMap((d) =>
		open(d.score, d.headline, d.details).map(() => ({ dimension: d.id })),
	),
	...[...a.value, ...a.safety].flatMap((e) =>
		e.addBack
			? [{ evidence: e.id }]
			: open(e.title, e.details).map(() => ({ evidence: e.id })),
	),
	...asks.flatMap((k) =>
		(k.addBack ? [k] : open(k.text)).map(() => ({ ask: k.id })),
	),
];
