/**
 * What a triage's targets name (CAR-604): the item of an analysis a target
 * is about, whichever side evidence is on, and which ids the review's
 * analyses hold. Shared by what checks an analysis (check.ts) and an edit
 * (edits.ts).
 */
import type {
	Analysis,
	Score,
	SuggestionField,
	Target,
} from "../../shared/triage.js";
import { TRIAGE_LIMITS } from "../../shared/triageLimits.js";
import type { CrbEvent } from "../review/events.js";
import { foldTriage, type HandEdit, type TriageFold } from "./fold.js";

/** Whether two targets are one item: evidence is by its id, on either side. */
export function sameTarget(a: Target, b: Target): boolean {
	if (a.kind === "summary" || b.kind === "summary") return a.kind === b.kind;
	return a.id === b.id && groupOf(a) === groupOf(b);
}

const groupOf = ({ kind }: Target) => (kind === "safety" ? "value" : kind);

/** What `analysis` says of a target. */
export interface Said {
	/** The target as this analysis has it (evidence may have changed sides). */
	target: Target;
	/** The field's value; true for `presence`; undefined for a field it hasn't. */
	of(field: SuggestionField): string | Score | true | undefined;
}

/** The item `target` names in `analysis`, or null when it holds none. */
export function saidOf(
	analysis: Omit<Analysis, "head" | "base">,
	target: Target,
): Said | null {
	const said = (at: Target, item: object): Said => ({
		target: at,
		of: (field) =>
			field === "presence"
				? true
				: (new Map(Object.entries(item)).get(field) as string | Score),
	});
	if (target.kind === "summary") {
		return said(target, { text: analysis.summary });
	}
	const { id } = target;
	const is = (x: { id: string }) => x.id === id;
	if (target.kind === "dimension") {
		const d = analysis.dimensions.find(is);
		return d ? said(target, d) : null;
	}
	if (target.kind === "ask") {
		const k = analysis.asks.find(is);
		return k ? said(target, k) : null;
	}
	for (const kind of ["value", "safety"] as const) {
		const e = analysis[kind].find(is);
		if (e) return said({ kind, id }, e);
	}
	return null;
}

/** The ids the review's analyses hold, and the reviewer's own asks'. */
export function idsOf(fold: TriageFold) {
	const dimensions = new Set<string>();
	const evidence = new Set<string>();
	const asks = new Set<string>();
	for (const a of fold.analyses.values()) {
		for (const d of a.dimensions) dimensions.add(d.id);
		for (const e of [...a.value, ...a.safety]) evidence.add(e.id);
		for (const k of a.asks) asks.add(k.id);
	}
	const own = new Set(
		[...fold.minted].filter((id) => !evidence.has(id) && !asks.has(id)),
	);
	return { dimensions, evidence, asks, own };
}

/** What stands of the reviewer's on `target`. */
export const standing = (
	fold: TriageFold,
	target: Target,
	at: { head: string; base: string },
): HandEdit[] =>
	fold.handEdits(at.head, at.base).filter((h) => sameTarget(h.target, target));

/** The asks on the page: all but those only suggested back. */
const asksOnPage = (
	events: readonly CrbEvent[],
	at: { head: string; base: string },
): number =>
	foldTriage(events)
		.shown(at.head, at.base)
		.asks.filter((k) => !k.addBack).length;

/**
 * Why `event` can't follow `events`: it puts more asks on the page than it
 * takes, the reviewer's and the agent's together. Null when it doesn't, or
 * leaves no more there than there were.
 */
export function pageAsksProblem(
	events: readonly CrbEvent[],
	event: CrbEvent,
	at: { head: string; base: string },
): string | null {
	const after = asksOnPage([...events, event], at);
	const max = TRIAGE_LIMITS.pageAsks;
	return after > max && after > asksOnPage(events, at)
		? `${after} asks on the page, the reviewer's own counted: at most ${max}`
		: null;
}
