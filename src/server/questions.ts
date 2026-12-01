import {
	checkQuestions,
	DEFAULT_QUESTIONS,
	isQuestionList,
	QUESTION_LISTS,
	type QuestionList,
	type QuestionsAnswer,
} from "../shared/quickQuestions.js";
import { type CrbConfig, readConfig, updateConfig } from "./config.js";

/**
 * The one-tap questions (CAR-204): this machine's config.json `questions`
 * section over the shared defaults. Shared by every repo and every page
 * that opens this crb; the routes are GET /api/questions, PUT and DELETE
 * /api/questions/<list>.
 */

/**
 * What the page gets: each list as it applies, and which are edited. A
 * list the file has but that doesn't read (a config problem: the defaults
 * show) counts as edited, so Settings offers Reset to clear it.
 */
function questionsOf(config: CrbConfig, problems: string[]): QuestionsAnswer {
	const lists = {} as QuestionsAnswer["lists"];
	const edited = {} as QuestionsAnswer["edited"];
	const sectionBad = problems.some((p) => p.startsWith("questions must"));
	for (const list of QUESTION_LISTS) {
		const own = config.questions?.[list];
		lists[list] = own ? [...own] : [...DEFAULT_QUESTIONS[list]];
		edited[list] =
			own !== undefined ||
			sectionBad ||
			problems.some((p) => p.startsWith(`questions.${list} `));
	}
	return { lists, edited };
}

export async function readQuestions(): Promise<QuestionsAnswer> {
	const { config, problems } = await readConfig();
	return questionsOf(config, problems);
}

/** A list's name from the URL, or a message why it isn't one. */
export function questionListParam(raw: string): QuestionList | null {
	return isQuestionList(raw) ? raw : null;
}

/**
 * Replaces `list` with `body.questions` (checked: the limits are the
 * server's, the page's checks are only quick feedback). A message on a
 * bad body.
 */
export async function saveQuestions(
	list: QuestionList,
	body: unknown,
): Promise<QuestionsAnswer | { error: string }> {
	const sent =
		typeof body === "object" && body !== null && !Array.isArray(body)
			? (body as { questions?: unknown }).questions
			: undefined;
	const checked = checkQuestions(sent);
	if ("error" in checked) return { error: `questions ${checked.error}` };
	// A file that doesn't read stays as written (ConfigUnreadableError,
	// CAR-376's rule for saves from Global settings), never the defaults.
	await updateConfig(
		(config) => ({
			...config,
			questions: { ...config.questions, [list]: checked.questions },
		}),
		{ keepUnreadable: true },
	);
	return readQuestions();
}

/** Reset: `list` is the defaults again (and follows later ones). */
export async function resetQuestions(
	list: QuestionList,
): Promise<QuestionsAnswer> {
	await updateConfig(
		(config) => {
			const { [list]: _gone, ...rest } = config.questions ?? {};
			return { ...config, questions: rest };
		},
		{ resetQuestions: list, keepUnreadable: true },
	);
	return readQuestions();
}
