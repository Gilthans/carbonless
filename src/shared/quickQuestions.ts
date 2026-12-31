import type { AgentSkill } from "./agent.js";

/**
 * The one-tap questions above every Ask agent box (CAR-203), the
 * reviewer's to edit on Global settings (CAR-204). One copy of the
 * defaults for the server and the page; config.json's `questions` holds
 * a list only once the reviewer edits it (absent: these defaults, so a
 * later crb's new defaults reach it).
 */

/** The three lists, by their config key. */
export const QUESTION_LISTS = ["span", "newPr", "rereview"] as const;
export type QuestionList = (typeof QUESTION_LISTS)[number];

export const isQuestionList = (v: unknown): v is QuestionList =>
	typeof v === "string" && (QUESTION_LISTS as readonly string[]).includes(v);

/** Each list's name, as Settings shows it. */
export const QUESTION_LIST_NAMES: Record<QuestionList, string> = {
	span: "Code selection",
	newPr: "First review",
	rereview: "Re-review",
};

/** The `#` a list's block has on /settings (the pen by the chips links it). */
export const questionListAnchor = (list: QuestionList): string =>
	`one-tap-${list}`;

/**
 * The asks of chapters (CAR-539, CAR-540): what Overview's "Split into
 * chapters" and Unplaced's "Place them" put in the review conversation's
 * box, and crb's default one-tap questions with the same text, so a
 * tapped one is the button's ask.
 */
export const SPLIT_ASK = "Split this PR into chapters.";
export const PLACE_ASK = "Place the unplaced lines into chapters.";
export const CHAPTERS_ASKS: readonly string[] = [SPLIT_ASK, PLACE_ASK];

export const DEFAULT_QUESTIONS: Readonly<
	Record<QuestionList, readonly string[]>
> = Object.freeze({
	/** On a code span (a line, a range, highlighted text, a file). */
	span: Object.freeze([
		"Explain this code please",
		"Why this change?",
		"What calls this?",
		"Is this tested?",
	]),
	/** The whole review conversation, on a first review of the PR. */
	newPr: Object.freeze([
		"Please summarize the changes",
		"Please highlight all decisions made in code that I might object to",
		"Please highlight all code that can't be tested directly",
		SPLIT_ASK,
	]),
	/** The whole review conversation, on a re-review (an earlier patch set reviewed). */
	rereview: Object.freeze([
		"Please summarize what changed",
		"Please confirm all comments I wrote have been addressed and highlight those that haven't",
		"Please highlight any change that isn't related to a comment I've made",
		PLACE_ASK,
	]),
});

export const QUESTION_LIMITS = {
	/** Characters (code points) in one question, once trimmed. */
	chars: 2000,
	/** Questions in one list. */
	entries: 12,
} as const;

/** A question's length as the limit counts it: code points, not UTF-16 units. */
const questionLength = (q: string): number => [...q].length;

/**
 * Why one question can't be saved in `others` (the rest of its list), or
 * null when it can. `q` is taken trimmed.
 */
export function questionProblem(
	q: string,
	others: readonly string[],
): "empty" | "long" | "duplicate" | null {
	const t = q.trim();
	if (!t) return "empty";
	if (questionLength(t) > QUESTION_LIMITS.chars) return "long";
	if (others.some((o) => o.trim() === t)) return "duplicate";
	return null;
}

/**
 * A list as saved: each question trimmed (newlines inside kept), or why
 * it can't be: not a list of strings, an empty or too long question, too
 * many, the same one twice. An empty list is a list.
 */
export function checkQuestions(
	raw: unknown,
): { questions: string[] } | { error: string } {
	if (!Array.isArray(raw) || !raw.every((q) => typeof q === "string")) {
		return { error: "must be a list of strings" };
	}
	if (raw.length > QUESTION_LIMITS.entries) {
		return { error: `has more than ${QUESTION_LIMITS.entries} questions` };
	}
	const questions: string[] = [];
	for (const q of raw as string[]) {
		const problem = questionProblem(q, questions);
		if (problem === "empty") return { error: "has an empty question" };
		if (problem === "long") {
			return {
				error: `has a question over ${QUESTION_LIMITS.chars} characters`,
			};
		}
		if (problem === "duplicate") return { error: "has a question twice" };
		questions.push(q.trim());
	}
	return { questions };
}

/** GET /api/questions: every list as it applies, and which the reviewer edited. */
export interface QuestionsAnswer {
	lists: Record<QuestionList, string[]>;
	edited: Record<QuestionList, boolean>;
}

/**
 * The latest skill list crb heard from any agent, in any review (CAR-204's
 * Settings picker): who reported it and when (ISO). Null before any.
 */
export type LatestSkills = {
	agent: string;
	at: string;
	skills: AgentSkill[];
} | null;
