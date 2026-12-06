import type { QueryClient } from "@tanstack/react-query";
import {
	DEFAULT_QUESTIONS,
	type QuestionsAnswer,
} from "../src/shared/quickQuestions";
import { questionsQuery } from "../src/web/agent/questionsApi";

/** GET /api/questions with every list at its defaults (CAR-204). */
export const defaultQuestions = (): QuestionsAnswer => ({
	lists: {
		span: [...DEFAULT_QUESTIONS.span],
		newPr: [...DEFAULT_QUESTIONS.newPr],
		rereview: [...DEFAULT_QUESTIONS.rereview],
	},
	edited: { span: false, newPr: false, rereview: false },
});

/** A page's client with the one-tap lists already read (the defaults). */
export function seedQuestions(client: QueryClient): void {
	client.setQueryData(questionsQuery.queryKey, defaultQuestions());
}
