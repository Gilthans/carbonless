/**
 * The triage ref's fold (CAR-604, spec "Storage", "Fold"). Step 1 reads
 * the path the reviewer chose and what it means for the landing.
 */
import type { TriageView } from "../../shared/triage.js";
import { type CrbEvent, isTriageEvent } from "../review/events.js";

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Events apply by `(ts, id)`, then by JSON text where two different events
 * share both; the first of each id is kept. Events of other refs' types
 * are dropped before the ids are compared, so one forged into this ref
 * with a triage event's id can't take its place.
 */
export function foldTriage(events: readonly CrbEvent[]): TriageView {
	const keyed = events
		.filter(isTriageEvent)
		.map((e) => ({ e, json: JSON.stringify(e) }));
	keyed.sort(
		(a, b) =>
			a.e.ts - b.e.ts || compare(a.e.id, b.e.id) || compare(a.json, b.json),
	);
	const seen = new Set<string>();
	let path: TriageView["path"] = null;
	for (const { e } of keyed) {
		if (seen.has(e.id)) continue;
		seen.add(e.id);
		if (e.type === "triage-path") {
			path = {
				path: e.path,
				head: e.head,
				at: new Date(e.ts).toISOString(),
			};
		}
	}
	// The head doesn't matter: a new push after Quick still opens Files
	// changed (owner decision 22).
	const landing = path?.path === "send-back" || !path ? "overview" : "files";
	return { landing, path };
}
