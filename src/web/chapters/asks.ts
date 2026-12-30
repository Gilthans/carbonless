/**
 * The three asks of chapters (CAR-539, spec "Asking the agent"): a button
 * fills the review conversation's box with its text and opens the
 * conversation; the reviewer sends it (a split takes many minutes, so a
 * misclick costs nothing). Nothing here sends; the send of a box that
 * still holds the ask's sentence carries the page's revision
 * (`takeChaptersAsk`), and crb starts that head's patch set first.
 */
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import type { AgentStatus } from "../../shared/agent";
import { PLACE_ASK, SPLIT_ASK } from "../../shared/quickQuestions";
import { openForStatus } from "../agent/AgentChip";
import { agentStatusQuery } from "../agent/api";
import { markChaptersAsk } from "../agent/chaptersAsk";
import {
	isReviewDrawerOpen,
	openReviewDrawer,
	requestComposerCaret,
} from "../agent/drawerStore";
import { withQuestion } from "../agent/quickQuestions";
import { DRAFT_KEY } from "../agent/ReviewConversationDrawer";
import { agentDraftText, setAgentDraft } from "../agent/threadAgent";
import { overviewQuery } from "../api";
import type { ChaptersState } from "./useChapters";

/** Overview's ask with no split (also a First review one-tap question). */
export const splitAsk = (): string => SPLIT_ASK;

/** "Split again": what a new split replaces, the reviewer's corrections counted. */
export const splitAgainAsk = (corrections: number): string => {
	const n = Math.max(0, Math.floor(corrections));
	const mine =
		n === 0
			? ""
			: ` and ${n} ${n === 1 ? "correction" : "corrections"} of mine`;
	return `Split this PR into chapters again. This replaces the split${mine}.`;
};

/**
 * The split ask a page's own button makes for `state` (CAR-540: a tapped
 * "Split this PR into chapters." becomes it): Overview's ask with no
 * split, "Split again" with the split's corrections once one exists;
 * undefined while the split isn't known.
 */
export function splitAskOf(state: ChaptersState): string | undefined {
	if (state.kind === "none") return splitAsk();
	if (state.kind === "ready")
		return splitAgainAsk(state.model.split.corrections);
	return undefined;
}

/** Unplaced's ask (also a Re-review one-tap question). */
export const placeAsk = (): string => PLACE_ASK;

/**
 * Opens the review conversation with `text` added to what the reviewer
 * had typed (once: a second press leaves the box as it is), the caret at
 * its end. With no agent connected the setup opens over it, as the
 * agent chip's press does; before the status is read, the drawer alone.
 * Sends nothing. `revision`: the page's snapshot, which the send starts
 * the patch set of (a chapters ask).
 */
export function askInConversation(
	text: string,
	status?: AgentStatus,
	revision?: string,
): void {
	if (revision) markChaptersAsk(text, revision);
	const typed = agentDraftText(DRAFT_KEY);
	if (!typed.trimEnd().endsWith(text)) {
		setAgentDraft(DRAFT_KEY, withQuestion(typed, text));
	}
	requestComposerCaret();
	if (isReviewDrawerOpen()) return;
	if (status === undefined) openReviewDrawer();
	else openForStatus(status);
}

/** The ask button's spinner while a press waits for the agent status. */
export const ASK_WAIT_LABEL = "Loading your agent";

/**
 * An ask button's press (CAR-539): before the agent status has been read,
 * the press is held (`waiting`, the button shows the spinner) and acted on
 * once it lands, so it opens the setup with the drawer when no agent is
 * connected, as the agent chip's held press does. A failed read opens the
 * drawer alone with the ask (the reviewer pressed; the box keeps it). With
 * no agent for this review (writes not on: as of a cutoff, as someone
 * else, an earlier review) nothing is waited for.
 */
export function useAsk(): {
	/** True when the ask went at once; false when it is held. `revision`: the page's snapshot. */
	ask: (text: string, revision?: string) => boolean;
	waiting: boolean;
} {
	const overview = useQuery({ ...overviewQuery, enabled: false }).data;
	const status = useQuery({ ...agentStatusQuery, enabled: false });
	const data = status.data;
	const failed = status.isError;
	// No agent here once the overview says so: the status never comes.
	const noAgent = overview !== undefined && overview.writes !== "on";
	const [held, setHeld] = useState<{ text: string; revision?: string } | null>(
		null,
	);
	useEffect(() => {
		if (held === null) return;
		if (data) {
			setHeld(null);
			askInConversation(held.text, data, held.revision);
		} else if (failed || noAgent) {
			setHeld(null);
			askInConversation(held.text, undefined, held.revision);
		}
	}, [held, data, failed, noAgent]);
	const ask = useCallback(
		(text: string, revision?: string) => {
			if (data || failed || noAgent) {
				askInConversation(text, data, revision);
				return true;
			}
			setHeld({ text, ...(revision ? { revision } : {}) });
			return false;
		},
		[data, failed, noAgent],
	);
	return { ask, waiting: held !== null };
}
