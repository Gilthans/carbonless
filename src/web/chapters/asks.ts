/**
 * The three asks of chapters (CAR-539, spec "Asking the agent"): a button
 * fills the review conversation's box with its text and opens the
 * conversation; the reviewer sends it (a split takes many minutes, so a
 * misclick costs nothing). Nothing here sends.
 */
import type { AgentStatus } from "../../shared/agent";
import { openForStatus } from "../agent/AgentChip";
import {
	isReviewDrawerOpen,
	openReviewDrawer,
	requestComposerCaret,
} from "../agent/drawerStore";
import { withQuestion } from "../agent/quickQuestions";
import { DRAFT_KEY } from "../agent/ReviewConversationDrawer";
import { agentDraftText, setAgentDraft } from "../agent/threadAgent";

/** Overview's ask with no split. */
export const splitAsk = (): string => "Split this PR into chapters.";

/** "Split again": what a new split replaces, the reviewer's corrections counted. */
export const splitAgainAsk = (corrections: number): string => {
	const n = Math.max(0, Math.floor(corrections));
	const mine =
		n === 0
			? ""
			: ` and ${n} ${n === 1 ? "correction" : "corrections"} of mine`;
	return `Split this PR into chapters again. This replaces the split${mine}.`;
};

/** Unplaced's ask. */
export const placeAsk = (): string => "Place the unplaced lines into chapters.";

/**
 * Opens the review conversation with `text` added to what the reviewer
 * had typed (once: a second press leaves the box as it is), the caret at
 * its end. With no agent connected the setup opens over it, as the
 * agent chip's press does; before the status is read, the drawer alone.
 * Sends nothing.
 */
export function askInConversation(text: string, status?: AgentStatus): void {
	const typed = agentDraftText(DRAFT_KEY);
	if (!typed.trimEnd().endsWith(text)) {
		setAgentDraft(DRAFT_KEY, withQuestion(typed, text));
	}
	requestComposerCaret();
	if (isReviewDrawerOpen()) return;
	if (status === undefined) openReviewDrawer();
	else openForStatus(status);
}
