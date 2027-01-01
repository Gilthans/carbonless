/**
 * The reviewer's edits and decisions as events (CAR-604, spec "Storage",
 * "Targets and fields", "Suggestions"), checked on the events they follow:
 * one that names nothing there, or passes a limit, is refused; one that
 * changes nothing is null, and no commit is made for it. Pure.
 */
import { monotonicFactory } from "ulid";
import { quoted } from "../../shared/text.js";
import type { DecideInput, EditInput, Target } from "../../shared/triage.js";
import {
	cleanValue,
	editProblem,
	isRemovable,
	suggestionProblem,
	targetProblem,
} from "../../shared/triageLimits.js";
import {
	type CrbEvent,
	type EventPayload,
	newEvent,
	type TriageEvent,
} from "../review/events.js";
import { foldTriage, type TriageFold } from "./fold.js";
import { idsOf, pageAsksProblem, saidOf, standing } from "./items.js";

/** A write the triage doesn't take; the message is the reviewer's to read (HTTP 400). */
export class TriageRefusedError extends Error {
	override name = "TriageRefusedError";
}

/** What a write is made on: the reviewer, the ref's events and the review's commits. */
export interface EditContext {
	slug: string;
	events: readonly CrbEvent[];
	at: { head: string; base: string };
}

const nextUlid = monotonicFactory();

/** A new id for an ask of the reviewer's. */
export const mintAsk = (): string => nextUlid().toLowerCase();

const refuse = (problem: string | null): void => {
	if (problem) throw new TriageRefusedError(`Not saved: ${problem}`);
};

/** `input` as the event it stores; `minted`: the id of an ask it adds. */
export function editEvent(
	input: EditInput,
	minted: string,
	{ slug, events, at }: EditContext,
): TriageEvent | null {
	const fold = foldTriage(events);
	const { head, analysis } = input;
	if (analysis !== null && !fold.analyses.has(analysis)) {
		refuse("the analysis it is made on isn't this review's");
	}
	const make = (
		change: Omit<EventPayload<"triage-edit">, "head" | "analysis">,
	) => newEvent("triage-edit", slug, { head, analysis, ...change });
	if ("added" in input) {
		const target: Target = { kind: "ask", id: minted };
		refuse(editProblem(target, "text", input.value));
		const value = cleanValue(target, "text", input.value);
		const event = make({ target, field: "text", value, added: true });
		refuse(pageAsksProblem(events, event, at));
		return event;
	}
	const { target } = input;
	refuse(targetProblem(target) ?? missing(target, fold));
	const stands = standing(fold, target, at);
	const own = "id" in target && idsOf(fold).own.has(target.id);
	if ("removed" in input || "restored" in input) {
		if (!isRemovable(target.kind)) {
			refuse(`a ${target.kind} can't be removed`);
		}
		const removes = "removed" in input;
		// Their own ask, once removed, stands for nothing (foldTriage).
		const gone = own ? stands.length === 0 : stands.some((h) => h.removed);
		if (removes === gone) return null;
		const event = make({
			target,
			...(removes ? { removed: true } : { restored: true }),
		});
		refuse(pageAsksProblem(events, event, at));
		return event;
	}
	const { field } = input;
	const hand = stands.find((h) => h.field === field)?.value;
	if ("cleared" in input) {
		refuse(suggestionProblem(target, field));
		if (own) refuse("your own ask has no text of the agent's");
		return hand === undefined ? null : make({ target, field, cleared: true });
	}
	refuse(editProblem(target, field, input.value));
	const value = cleanValue(target, field, input.value);
	return value === hand ? null : make({ target, field, value });
}

/** Why `target` names nothing in this review, or null. */
function missing(target: Target, fold: TriageFold): string | null {
	if (target.kind === "summary") {
		return fold.analyses.size > 0 ? null : "there is no summary yet";
	}
	const { dimensions, evidence, asks, own } = idsOf(fold);
	const { kind, id } = target;
	const known =
		kind === "dimension"
			? dimensions.has(id)
			: kind === "ask"
				? asks.has(id) || own.has(id)
				: evidence.has(id);
	return known ? null : `there is no ${kind} ${quoted(id)}`;
}

/** `input` as the event it stores; null when it is decided already. */
export function decisionEvent(
	input: DecideInput,
	{ slug, events, at }: EditContext,
): TriageEvent | null {
	const { analysis, target, field, decision } = input;
	refuse(suggestionProblem(target, field));
	const fold = foldTriage(events);
	const made = fold.analyses.get(analysis);
	const said = made && saidOf(made, target)?.of(field);
	const value =
		input.value === true ? true : cleanValue(target, field, input.value);
	if (said === undefined || said !== value) {
		refuse("the agent's analysis doesn't suggest that");
	}
	// Nothing of the reviewer's to give up, or to keep.
	const hand = standing(fold, target, at).find((h) => h.field === field);
	if (!hand) return null;
	if (decision === "dismissed") {
		if (hand.dismissed?.includes(value)) return null;
	} else if (fold.shown(at.head, at.base).analysis?.id !== analysis) {
		// It gives the field back to the agent, whose value is the newer one's now.
		refuse("a newer analysis is in: look at what it says first");
	}
	const event = newEvent("triage-suggestion", slug, {
		analysis,
		target,
		field,
		decision,
		value,
	});
	refuse(pageAsksProblem(events, event, at));
	return event;
}
