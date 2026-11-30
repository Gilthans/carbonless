import { queryOptions } from "@tanstack/react-query";
import {
	type LatestSkills,
	QUESTION_LISTS,
	type QuestionList,
	type QuestionsAnswer,
} from "../../shared/quickQuestions";
import { fetchJson } from "../api";

/**
 * The one-tap questions (CAR-204): one read for every chip row on the
 * page, and Settings' writes. Read again when the tab comes back into
 * focus, so a list saved in another tab (or on Settings) reaches the chips.
 */
export const QUESTIONS_KEY = ["questions"] as const;

export const questionsQuery = queryOptions({
	queryKey: QUESTIONS_KEY,
	queryFn: async () => {
		const answer = await fetchJson<QuestionsAnswer>("/api/questions");
		// Never a crash on an answer of another shape: an error, with Retry.
		if (!QUESTION_LISTS.every((l) => Array.isArray(answer?.lists?.[l]))) {
			throw new Error("Unexpected answer");
		}
		return answer;
	},
	refetchOnWindowFocus: true,
	retry: false,
});

/** Replaces one list; the answer is every list as saved. */
export const putQuestions = (list: QuestionList, questions: string[]) =>
	fetchJson<QuestionsAnswer>(`/api/questions/${list}`, {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ questions }),
	});

/** Reset: one list back to the defaults. */
export const deleteQuestions = (list: QuestionList) =>
	fetchJson<QuestionsAnswer>(`/api/questions/${list}`, { method: "DELETE" });

/** The latest skill list crb has from any agent (Settings' `/` picker). */
export const latestSkillsQuery = queryOptions({
	queryKey: ["skills", "latest"],
	queryFn: async () =>
		(await fetchJson<{ latest?: LatestSkills }>("/api/skills/latest"))
			?.latest ?? null,
	refetchOnWindowFocus: true,
	retry: false,
});
