/**
 * The Triage button's ask in the review conversation's box (CAR-604), as
 * chaptersAsk.ts: the button marks its prompt with the head the page
 * shows; the box's send takes the mark, and carries the head while the
 * text still holds the prompt's first line, so crb records which head a
 * triage was asked for.
 */
import type { TriageAsk } from "../../shared/agent";

/** The last triage ask put in the box: its prompt's first line and the head. */
let marked: { line: string; head: string } | null = null;

export function markTriageAsk(text: string, head: string): void {
	const [line = ""] = text.trim().split("\n");
	marked = { line: line.trim(), head };
}

/** Forgets the mark: the reviewer left the review it was made in. */
export function dropTriageAsk(): void {
	marked = null;
}

/** At a send of the box: the triage ask `sent` still holds, if any. The mark is taken either way. */
export function takeTriageAsk(sent: string): TriageAsk | undefined {
	const ask = marked;
	marked = null;
	return ask?.line && sent.includes(ask.line) ? { head: ask.head } : undefined;
}
