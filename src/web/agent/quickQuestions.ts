import type { AgentViewTarget } from "../../shared/agent";
import type { QuestionList } from "../../shared/quickQuestions";
import { splitCall } from "./skills";

/**
 * The one-tap questions that fill an Ask agent box (CAR-203): the
 * reviewer's, read from crb (CAR-204; the defaults are in
 * src/shared/quickQuestions.ts).
 */

/**
 * The box's text once a question is tapped. A question: alone in an empty
 * (or blank) box, else on a new line after what was typed. A skill call
 * (`/name …`): first, the typed text after it on the same line, as the
 * skill's input; a box that already starts with a call has that call
 * replaced, its rest kept (the owner, 2026-11-30, option a).
 */
export function withQuestion(text: string, question: string): string {
	const typed = text.trimEnd();
	if (!typed.trim()) return question;
	if (splitCall(question)) {
		const call = splitCall(typed.trimStart());
		const rest = (call ? call.rest : typed).trim();
		return rest ? `${question} ${rest}` : question;
	}
	return `${typed}\n${question}`;
}

/** A question as a chip shows it: one line, its newlines as spaces. */
export const chipText = (question: string): string =>
	question.replace(/\r?\n/g, " ");

/**
 * The number of the patch set being looked at (the comparison target the
 * patch set graph shows): a patch set's own; the head, which is none yet,
 * the next one after the reviewer's (`patchsets`, their count; undefined
 * while the session isn't known). Undefined while unknown.
 */
export function viewedPatchset(
	target: AgentViewTarget,
	patchsets: number | undefined,
): number | undefined {
	if ("patchset" in target) return target.patchset;
	return patchsets === undefined ? undefined : patchsets + 1;
}

/**
 * The review conversation's list: the re-review's when the patch set
 * looked at is PS2 or later (the owner, 2026-11-18: "Re-review means
 * we're looking at Patch Set > 1"), else the new PR's; null while its
 * number isn't known.
 */
export function reviewQuestionList(
	viewed: number | undefined,
): QuestionList | null {
	if (viewed === undefined) return null;
	return viewed > 1 ? "rereview" : "newPr";
}
