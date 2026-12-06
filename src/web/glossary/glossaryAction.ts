/**
 * Glossary: a selection's third action (CAR-335), after Comment and Ask
 * agent. It opens the glossary panel on "add new term", prefilled with the
 * selected text (or on the entry it already names). Available on any line
 * (old, new, context, expanded), in the since view and on an earlier patch
 * set; off where the review has no glossary.
 */
import { BookIcon } from "@primer/octicons-react";
import { GLOSSARY_LIMITS, normalizeTerm } from "../../shared/glossary";
import type {
	CodeSpan,
	SelectionAction,
	SelectionContext,
} from "../files/selectionActions";
import { openGlossary } from "./drawerStore";

const WORD = "Select a word or name";

/** Why the selection can't be added to the glossary; true when it can. */
export function glossaryAvailable(
	span: CodeSpan,
	ctx: Pick<SelectionContext, "writes" | "text" | "readOnly" | "rendered">,
): true | string {
	if (ctx.writes === "as-of") return "Glossary is off as of a cutoff";
	if (ctx.writes === "old-review")
		return "Glossary is off in an earlier review";
	if (ctx.writes === "viewer") {
		return "Glossary is off when viewing as someone else";
	}
	if (span.subject === "file") return WORD;
	// The Rendered view's span is its blocks' lines (CAR-356): the text
	// alone says whether it is one line.
	if (
		!ctx.rendered &&
		((span.startLine ?? span.line) !== span.line ||
			(span.startSide ?? span.side) !== span.side)
	) {
		return "Select one line";
	}
	// Picked lines carry no text: a term is a word or a name in them.
	const text = ctx.text?.trim();
	if (text === undefined || text === "") return WORD;
	if (/[\r\n]/.test(text)) return "Select one line";
	if (text.length > GLOSSARY_LIMITS.term) {
		return `Select at most ${GLOSSARY_LIMITS.term} characters`;
	}
	if (normalizeTerm(text) === "") return WORD;
	return true;
}

export const GLOSSARY_ACTION: SelectionAction = {
	id: "glossary",
	icon: BookIcon,
	label: "Glossary",
	shortcut: "g",
	textOnly: true,
	available: glossaryAvailable,
	start: (_span, text) => {
		const term = text?.trim();
		if (!term) return;
		openGlossary({ kind: "add", text: term });
	},
};
