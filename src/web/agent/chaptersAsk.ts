/**
 * A chapters button's ask in the review conversation's box (CAR-539,
 * design call 10): the button marks its sentence with the page's
 * revision; the box's send takes the mark, and carries the revision when
 * the text still holds the sentence, so crb starts that head's patch set
 * before the agent is handed the question.
 */
import { useEffect } from "react";
import type { ChaptersAsk } from "../../shared/agent";

/** The last chapters ask put in the box: its sentence and the page's revision. */
let marked: { text: string; revision: string } | null = null;

/**
 * The pages on screen that may make an ask, the shown one last: each
 * one's revision, and the split ask its own button would make now
 * (`splitAsk`: "Split again" with its count once a split exists; absent
 * while the split isn't known).
 */
const pages: { revision: string; splitAsk?: string }[] = [];

export function markChaptersAsk(text: string, revision: string): void {
	marked = { text, revision };
}

/** Forgets the mark: the reviewer left the review it was made in. */
export function dropChaptersAsk(): void {
	marked = null;
}

/**
 * A page that makes chapters asks (Files changed, Overview) says which
 * revision it shows while it is on screen: a send starts a patch set only
 * for the page the reviewer is on (CAR-539). Registered only where the
 * page's own buttons may ask (`revision` undefined elsewhere), so a
 * tapped one-tap ask can't do what the buttons can't. `splitAsk`: what a
 * tapped "Split this PR into chapters." becomes there (CAR-540), the
 * page's "Split again" ask once a split exists.
 */
export function useChaptersAskPage(
	revision: string | undefined,
	splitAsk?: string,
): void {
	useEffect(() => {
		if (!revision) return;
		const page = { revision, ...(splitAsk ? { splitAsk } : {}) };
		pages.push(page);
		return () => {
			const at = pages.lastIndexOf(page);
			if (at >= 0) pages.splice(at, 1);
		};
	}, [revision, splitAsk]);
}

/** The revision of the page on screen, if it is one that makes asks. */
export const chaptersAskPage = (): string | undefined => pages.at(-1)?.revision;

/** The split ask of the page on screen, when it knows its split. */
export const chaptersAskPageSplit = (): string | undefined =>
	pages.at(-1)?.splitAsk;

/**
 * At a send of the review conversation's box: the chapters ask it still
 * holds (the ask's sentence is in `sent`) when it was made on the page
 * still on screen (`page`, its revision), else none; the mark is taken
 * either way. A box the reviewer edited so the sentence is gone, a
 * question typed without a button, or a send from another page (another
 * head, Overview after Files changed's ?head=) starts nothing.
 */
export function takeChaptersAsk(
	sent: string,
	page: string | undefined,
): ChaptersAsk | undefined {
	const ask = marked;
	marked = null;
	return ask && ask.revision === page && sent.includes(ask.text)
		? { revision: ask.revision }
		: undefined;
}
