/**
 * A chapters button's ask in the review conversation's box (CAR-539,
 * design call 10): the button marks its sentence with the page's
 * revision; the box's send takes the mark, and carries the revision when
 * the text still holds the sentence, so crb starts that head's patch set
 * before the agent is handed the question.
 */
import { useEffect } from "react";
import type { ChaptersAsk } from "../../shared/agent";
import { usePageActive } from "../pageActive";

/** The last chapters ask put in the box: its sentence and the page's revision. */
let marked: { text: string; revision: string } | null = null;

/** The revisions of the pages on screen that may make an ask, the shown one last. */
const pages: string[] = [];

export function markChaptersAsk(text: string, revision: string): void {
	marked = { text, revision };
}

/** Forgets the mark: the reviewer left the review it was made in. */
export function dropChaptersAsk(): void {
	marked = null;
}

/**
 * A page that makes chapters asks (Files changed, Details) says which
 * revision it shows while it is on screen: a send starts a patch set only
 * for the page the reviewer is on (CAR-539). A visited page stays mounted
 * while another shows (KeptPages): hidden, it isn't on screen.
 */
export function useChaptersAskPage(revision: string | undefined): void {
	const active = usePageActive();
	useEffect(() => {
		if (!revision || !active) return;
		pages.push(revision);
		return () => {
			const at = pages.lastIndexOf(revision);
			if (at >= 0) pages.splice(at, 1);
		};
	}, [revision, active]);
}

/** The revision of the page on screen, if it is one that makes asks. */
export const chaptersAskPage = (): string | undefined => pages.at(-1);

/**
 * At a send of the review conversation's box: the chapters ask it still
 * holds (the ask's sentence is in `sent`) when it was made on the page
 * still on screen (`page`, its revision), else none; the mark is taken
 * either way. A box the reviewer edited so the sentence is gone, a
 * question typed without a button, or a send from another page (another
 * head, Details after Files changed's ?head=) starts nothing.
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
