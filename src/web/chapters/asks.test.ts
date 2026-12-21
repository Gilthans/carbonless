// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
	closeReviewDrawer,
	isReviewDrawerOpen,
	takeComposerCaret,
} from "../agent/drawerStore";
import { DRAFT_KEY } from "../agent/ReviewConversationDrawer";
import {
	agentDraftText,
	resetAgentDrafts,
	setAgentDraft,
} from "../agent/threadAgent";
import { askInConversation, placeAsk, splitAgainAsk, splitAsk } from "./asks";

afterEach(() => {
	resetAgentDrafts();
	closeReviewDrawer();
	takeComposerCaret();
});

describe("the asks' words", () => {
	it("are the plan's", () => {
		expect(splitAsk()).toBe("Split this PR into chapters.");
		expect(placeAsk()).toBe("Place the unplaced lines into chapters.");
	});

	it("Split again counts the reviewer's corrections: none, one, four", () => {
		expect(splitAgainAsk(0)).toBe(
			"Split this PR into chapters again. This replaces the split.",
		);
		expect(splitAgainAsk(1)).toBe(
			"Split this PR into chapters again. This replaces the split and 1 correction of mine.",
		);
		expect(splitAgainAsk(4)).toBe(
			"Split this PR into chapters again. This replaces the split and 4 corrections of mine.",
		);
	});
});

describe("askInConversation", () => {
	it("opens the conversation with the ask in an empty box, the caret asked for, nothing else", () => {
		askInConversation(splitAsk());
		expect(isReviewDrawerOpen()).toBe(true);
		expect(agentDraftText(DRAFT_KEY)).toBe("Split this PR into chapters.");
		expect(takeComposerCaret()).toBe(true);
		expect(takeComposerCaret()).toBe(false);
	});

	it("keeps the reviewer's unsent text, the ask after it", () => {
		setAgentDraft(DRAFT_KEY, "migrations first");
		askInConversation(splitAsk());
		expect(agentDraftText(DRAFT_KEY)).toBe(
			"migrations first\nSplit this PR into chapters.",
		);
	});

	it("pressed twice, adds the ask once", () => {
		setAgentDraft(DRAFT_KEY, "migrations first");
		askInConversation(placeAsk());
		askInConversation(placeAsk());
		expect(agentDraftText(DRAFT_KEY)).toBe(
			"migrations first\nPlace the unplaced lines into chapters.",
		);
	});

	it("leaves another thread's draft alone", () => {
		setAgentDraft("PRRT_1", "about this line");
		askInConversation(splitAsk());
		expect(agentDraftText("PRRT_1")).toBe("about this line");
	});
});
