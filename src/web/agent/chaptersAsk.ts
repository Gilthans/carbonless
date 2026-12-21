/**
 * A chapters button's ask in the review conversation's box (CAR-539,
 * design call 10): the button marks its sentence with the page's
 * revision; the box's send takes the mark, and carries the revision when
 * the text still holds the sentence, so crb starts that head's patch set
 * before the agent is handed the question.
 */
import type { ChaptersAsk } from "../../shared/agent";

/** The last chapters ask put in the box: its sentence and the page's revision. */
let marked: { text: string; revision: string } | null = null;

export function markChaptersAsk(text: string, revision: string): void {
	marked = { text, revision };
}

/**
 * At a send of the review conversation's box: the chapters ask it still
 * holds (the ask's sentence is in `sent`), else none; the mark is taken
 * either way. A box the reviewer edited so the sentence is gone, or a
 * question typed without a button, starts nothing.
 */
export function takeChaptersAsk(sent: string): ChaptersAsk | undefined {
	const ask = marked;
	marked = null;
	return ask && sent.includes(ask.text)
		? { revision: ask.revision }
		: undefined;
}
