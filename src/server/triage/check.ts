/**
 * What crb checks of an analysis before it stores it (CAR-604, spec
 * "Writing", `set_triage`): the texts cleaned and the ids minted once
 * (`draftOf`), then, on the events it would follow, its ids, what the
 * reviewer edited and whether it changes anything (`checkOn`). Pure: the
 * sources are looked up between the two (sources.ts).
 */
import { isDeepStrictEqual } from "node:util";
import { monotonicFactory } from "ulid";
import { cleanDefinition, cleanName, quoted } from "../../shared/text.js";
import type {
	Analysis,
	AnalysisInput,
	Dimension,
	Evidence,
	Score,
	Sent,
	Source,
	Target,
} from "../../shared/triage.js";
import { cleanValue } from "../../shared/triageLimits.js";
import {
	type CrbEvent,
	type EventOf,
	validateForWrite,
} from "../review/events.js";
import type { StoredAnalysis, TriageFold } from "./fold.js";
import { idsOf, pageAsksProblem, saidOf, sameTarget } from "./items.js";

/** `set_triage`'s input: an item with an earlier one's id keeps it. */
export interface SetTriageInput extends AnalysisInput {
	head: string;
	/** The merge base its diff was read over, as `triage` gave it. */
	base: string;
	/** Checks all the same, and stores nothing. */
	dryRun?: boolean;
}

/** What `set_triage` answers. One with a `refused` or `needReason` entry stored nothing. */
export interface TriageCheck {
	stored: boolean;
	/** The analysis's id, once stored. */
	analysis?: string;
	/** What can't be stored, by its place in the input ("value 2"), and why. */
	refused: { item: string; why: string }[];
	/** Evidence with no source: stored, and flagged on the page. */
	unsourced: string[];
	/**
	 * Values that differ from the reviewer's with no `suggestions` entry
	 * saying why. `presence`: an item they removed, included again (`yours`
	 * true, `reviewers` "removed").
	 */
	needReason: {
		target: Target;
		field: string;
		yours: string | number | true;
		reviewers: string | number;
	}[];
	/** What the reviewer edited and it leaves out: it stays on the page, as an older push's. */
	leftOut: Target[];
}

/** An analysis ready to check: texts cleaned, every item with an id. */
export interface Draft {
	analysis: Analysis;
	/** The ids minted here; every other one is the agent's to have kept. */
	minted: ReadonlySet<string>;
	/** The asks `previousAsks` may be of where nothing was sent back (a preset's). */
	asked?: ReadonlySet<string>;
}

const nextUlid = monotonicFactory();

export function draftOf(input: SetTriageInput): Draft {
	const minted = new Set<string>();
	const idOf = (id: string | undefined): string => {
		if (id !== undefined) return id;
		const next = nextUlid().toLowerCase();
		minted.add(next);
		return next;
	};
	const evidence = (e: Sent<Evidence>): Evidence => ({
		id: idOf(e.id),
		title: cleanName(e.title),
		details: cleanDefinition(e.details),
		sources: e.sources.map(cleanSource),
	});
	const { suggestions, previousAsks } = input;
	const analysis: Analysis = {
		head: input.head,
		base: input.base,
		summary: cleanDefinition(input.summary),
		dimensions: input.dimensions.map(cleanDimension),
		value: input.value.map(evidence),
		safety: input.safety.map(evidence),
		asks: input.asks.map((k) => {
			const why = cleanName(k.why ?? "");
			return {
				id: idOf(k.id),
				text: cleanName(k.text),
				...(why ? { why } : {}),
				...(k.dimension !== undefined ? { dimension: k.dimension } : {}),
			};
		}),
		recommendation: {
			path: input.recommendation.path,
			reason: cleanName(input.recommendation.reason),
		},
		...(suggestions?.length
			? {
					suggestions: suggestions.map((s) => ({
						target: s.target,
						field: s.field,
						why: cleanName(s.why),
					})),
				}
			: {}),
		...(previousAsks?.length
			? {
					previousAsks: previousAsks.map((p) => ({
						ask: p.ask,
						status: p.status,
						why: cleanName(p.why),
						sources: p.sources.map(cleanSource),
					})),
				}
			: {}),
	};
	return { analysis, minted };
}

const cleanDimension = (d: Dimension): Dimension => ({
	id: d.id,
	name: cleanName(d.name),
	question: cleanName(d.question),
	score: d.score,
	headline: cleanName(d.headline),
	details: cleanDefinition(d.details),
	...(d.examples
		? {
				examples: {
					low: cleanName(d.examples.low),
					mid: cleanName(d.examples.mid),
					high: cleanName(d.examples.high),
				},
			}
		: {}),
});

/** A quote is a text; the others are names, kept as sent (sourceProblem refuses hidden characters in them). */
const cleanSource = (s: Source): Source =>
	"description" in s
		? { ...s, description: cleanDefinition(s.description) }
		: s;

/** A limit's problem by the item it names: "value 2: a title of…". */
export function limitRefusal(problem: string): TriageCheck["refused"][number] {
	const [, item, why] = /^([a-z ]+ \d+): (.*)$/s.exec(problem) ?? [];
	return item && why ? { item, why } : { item: "analysis", why: problem };
}

/** The refusal of an analysis that says what the head's stored one does. */
export const NOTHING_TO_CHANGE = "Nothing to change";

/** The analysis's sources, by the item that has them. */
export function sourcedItems({ value, safety, previousAsks }: Analysis) {
	const of =
		(what: string, evidence: boolean) =>
		({ sources }: { sources: Source[] }, i: number) => ({
			item: `${what} ${i + 1}`,
			evidence,
			sources,
		});
	return [
		...value.map(of("value", true)),
		...safety.map(of("safety", true)),
		...(previousAsks ?? []).map(of("previous ask", false)),
	];
}

/**
 * The check of `event`, the draft's, as the next one after `events`, whose
 * fold is `fold`, its limits all kept. `before`: what its sources were
 * refused for; the analysis as a whole is looked at only when nothing in
 * it was.
 */
export function checkOn(
	{ analysis, minted, asked }: Draft,
	event: EventOf<"triage-set">,
	events: readonly CrbEvent[],
	fold: TriageFold,
	before: TriageCheck["refused"],
): Pick<TriageCheck, "refused" | "needReason" | "leftOut"> {
	const refused = [
		...before,
		...idRefusals(analysis, minted, fold),
		...suggestionRefusals(analysis),
		...previousAskRefusals(analysis, fold, asked),
	];
	const { needReason, leftOut } = againstEdits(analysis, fold);
	if (refused.length === 0) {
		const asks = pageAsksProblem(events, event, analysis);
		if (asks) refused.push({ item: "asks", why: asks });
	}
	if (refused.length === 0 && needReason.length === 0) {
		const why = changesNothing(analysis, minted, fold)
			? NOTHING_TO_CHANGE
			: writeProblem(event);
		if (why) refused.push({ item: "analysis", why });
	}
	return { refused, needReason, leftOut };
}

/** Ids no earlier analysis holds, or holds as something else. */
function idRefusals(
	{ value, safety, asks }: Analysis,
	minted: ReadonlySet<string>,
	fold: TriageFold,
): TriageCheck["refused"] {
	const known = idsOf(fold);
	const problems = (
		what: string,
		items: readonly { id: string }[],
		mine: ReadonlySet<string>,
	) =>
		items.flatMap(({ id }, i) => {
			if (minted.has(id) || mine.has(id)) return [];
			const is = known.own.has(id)
				? `the id ${quoted(id)} is the reviewer's own ask's, which stays on the page by itself`
				: known.asks.has(id)
					? `the id ${quoted(id)} is an ask's`
					: known.evidence.has(id)
						? `the id ${quoted(id)} is an evidence item's`
						: `no earlier analysis has the id ${quoted(id)}`;
			const why = `${is}: leave the id out for a new item`;
			return [{ item: `${what} ${i + 1}`, why }];
		});
	return [
		...problems("value", value, known.evidence),
		...problems("safety", safety, known.evidence),
		...problems("ask", asks, known.asks),
	];
}

/** Suggestions about an item the analysis doesn't hold: there is no value to suggest. */
const suggestionRefusals = (analysis: Analysis): TriageCheck["refused"] =>
	(analysis.suggestions ?? []).flatMap(({ target }, i) => {
		if (saidOf(analysis, target)) return [];
		const id = "id" in target ? ` ${quoted(target.id)}` : "";
		return [
			{
				item: `suggestion ${i + 1}`,
				why: `the analysis has no ${target.kind}${id}`,
			},
		];
	});

/**
 * Previous asks that are none of the last Send Back's, a second report on
 * one, and, on a push after it, those of its asks that none reports, all in
 * one refusal; each by the text it was sent with.
 */
function previousAskRefusals(
	{ head, previousAsks = [] }: Analysis,
	fold: TriageFold,
	asked: ReadonlySet<string> = new Set(),
): TriageCheck["refused"] {
	const sent = fold.sent();
	const known = sent ? new Set(sent.asks.map((k) => k.id)) : asked;
	const texts = new Map(sent?.asks.map((k) => [k.id, k.text]));
	const name = (id: string) => {
		const text = texts.get(id);
		return `${quoted(id)}${text === undefined ? "" : ` (${quoted(text)})`}`;
	};
	const told = new Set<string>();
	const refused = previousAsks.flatMap(({ ask }, i) => {
		const why = !known.has(ask)
			? `the last Send Back has no ask ${quoted(ask)}`
			: told.has(ask)
				? `the ask ${name(ask)} has a report already: one each`
				: null;
		told.add(ask);
		return why ? [{ item: `previous ask ${i + 1}`, why }] : [];
	});
	if (!sent || sent.head === head) return refused;
	const missing = sent.asks.filter((k) => !told.has(k.id));
	if (missing.length > 0) {
		const named = missing.map((k) => name(k.id));
		refused.push({
			item: "previous asks",
			why: `each ask last sent back needs its report, and these have none: ${named.join(", ")}`,
		});
	}
	return refused;
}

/** The analysis beside what stands of the reviewer's edits (decision 11). */
function againstEdits(
	analysis: Analysis,
	fold: TriageFold,
): Pick<TriageCheck, "needReason" | "leftOut"> {
	const needReason: TriageCheck["needReason"] = [];
	const leftOut: Target[] = [];
	const edits = fold.handEdits(analysis.head, analysis.base);
	const removed = edits.filter((h) => h.removed).map((h) => h.target);
	for (const { target, field, value, added } of edits) {
		// The reviewer's own ask: no analysis can hold it.
		if (added) continue;
		const said = saidOf(analysis, target);
		if (!said) {
			// One they removed is left out as they wanted.
			const named = [...removed, ...leftOut];
			if (!named.some((t) => sameTarget(t, target))) leftOut.push(target);
			continue;
		}
		const yours = said.of(field);
		if (yours === undefined) continue;
		// `presence` has no value: included again, it always differs.
		const same =
			value !== undefined && cleanValue(target, field, value) === yours;
		const reasoned = analysis.suggestions?.some(
			(s) => s.field === field && sameTarget(s.target, target),
		);
		if (same || reasoned) continue;
		const reviewers: string | Score = value ?? "removed";
		needReason.push({ target: said.target, field, yours, reviewers });
	}
	return { needReason, leftOut };
}

/**
 * Whether the head's analysis says all this already, an item sent with no
 * id being the one in its place. Never while a request is out: the
 * reviewer asked anew, and "the same as before" is its answer; refused,
 * the run would read as finished without an analysis. Nor once a Send Back
 * on another head came after it: its reports are of an earlier one.
 */
function changesNothing(
	analysis: Analysis,
	minted: ReadonlySet<string>,
	fold: TriageFold,
): boolean {
	if (fold.asked) return false;
	const now = [...fold.analyses.values()].findLast(
		(a) => a.head === analysis.head,
	);
	if (!now) return false;
	const sent = fold.sent();
	if (sent && sent.head !== analysis.head && now.at <= sent.at) return false;
	const placed = <T extends { id: string }>(
		items: readonly T[],
		was: readonly T[],
	) =>
		items.map((x, i) =>
			minted.has(x.id) ? { ...x, id: was[i]?.id ?? x.id } : x,
		);
	return isDeepStrictEqual(contentOf(now), {
		...contentOf(analysis),
		value: placed(analysis.value, now.value),
		safety: placed(analysis.safety, now.safety),
		asks: placed(analysis.asks, now.asks),
	});
}

/** What an analysis says, without who said it and when. */
const contentOf = (a: Analysis | StoredAnalysis) => ({
	base: a.base,
	summary: a.summary,
	dimensions: a.dimensions,
	value: a.value,
	safety: a.safety,
	asks: a.asks,
	recommendation: a.recommendation,
	suggestions: a.suggestions ?? [],
	previousAsks: a.previousAsks ?? [],
});

/** Why the ref wouldn't take `event` (a mark's key, the byte cap): said dry too. */
function writeProblem(event: EventOf<"triage-set">): string | null {
	try {
		validateForWrite(event);
		return null;
	} catch (error) {
		return (error as Error).message;
	}
}
