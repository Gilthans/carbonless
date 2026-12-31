// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentStatus } from "../../shared/agent";
import {
	checkQuestions,
	DEFAULT_QUESTIONS,
	QUESTION_LISTS,
} from "../../shared/quickQuestions";
import type { PrOverview } from "../../shared/types";
import { agentStatusQuery } from "../agent/api";
import {
	chaptersAskPage,
	dropChaptersAsk,
	takeChaptersAsk,
	useChaptersAskPage,
} from "../agent/chaptersAsk";
import {
	closeReviewDrawer,
	isReviewDrawerOpen,
	takeComposerCaret,
} from "../agent/drawerStore";
import { DRAFT_KEY } from "../agent/ReviewConversationDrawer";
import {
	closeAgentSetup,
	isAgentSetupOpen,
	resetSetupReturnFocus,
} from "../agent/setupStore";
import {
	agentDraftText,
	resetAgentDrafts,
	setAgentDraft,
} from "../agent/threadAgent";
import { overviewQuery } from "../api";
import {
	askInConversation,
	placeAsk,
	splitAgainAsk,
	splitAsk,
	splitAskOf,
	useAsk,
} from "./asks";
import type { ChaptersState } from "./useChapters";

afterEach(() => {
	cleanup();
	dropChaptersAsk();
	resetAgentDrafts();
	closeReviewDrawer();
	takeComposerCaret();
	closeAgentSetup();
	resetSetupReturnFocus();
});

describe("the asks' words", () => {
	it("are the plan's", () => {
		expect(splitAsk()).toBe("Split this PR into chapters.");
		expect(placeAsk()).toBe("Place the unplaced lines into chapters.");
	});

	it("are crb's default one-tap questions (CAR-540): Split under First review, Place under Re-review", () => {
		expect(DEFAULT_QUESTIONS.newPr).toContain(splitAsk());
		expect(DEFAULT_QUESTIONS.rereview).toContain(placeAsk());
		expect(DEFAULT_QUESTIONS.newPr).not.toContain(placeAsk());
		expect(DEFAULT_QUESTIONS.rereview).not.toContain(splitAsk());
		expect(DEFAULT_QUESTIONS.span).not.toContain(splitAsk());
		// Each list still saves as it is (the limits, no question twice).
		for (const list of QUESTION_LISTS) {
			expect(checkQuestions([...DEFAULT_QUESTIONS[list]])).toEqual({
				questions: [...DEFAULT_QUESTIONS[list]],
			});
		}
	});

	it("a page's split ask follows its split (CAR-540): none, Split; a split, Split again with its corrections; unknown, nothing", () => {
		expect(splitAskOf({ kind: "none", splitting: false })).toBe(splitAsk());
		const ready = {
			kind: "ready",
			splitting: false,
			model: { split: { corrections: 4 } },
		} as unknown as ChaptersState;
		expect(splitAskOf(ready)).toBe(splitAgainAsk(4));
		expect(splitAskOf({ kind: "loading", splitting: false })).toBeUndefined();
		expect(splitAskOf({ kind: "off" })).toBeUndefined();
		expect(splitAskOf({ kind: "failed" })).toBeUndefined();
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

	it("with the page's revision, marks the ask: a send that still holds its sentence carries the revision, once", () => {
		setAgentDraft(DRAFT_KEY, "migrations first");
		askInConversation(splitAsk(), undefined, "rev-2");
		expect(takeChaptersAsk(agentDraftText(DRAFT_KEY), "rev-2")).toEqual({
			revision: "rev-2",
		});
		expect(takeChaptersAsk(agentDraftText(DRAFT_KEY), "rev-2")).toBeUndefined();
	});

	it("a send whose sentence the reviewer deleted, and a question typed without a button, carry none", () => {
		askInConversation(placeAsk(), undefined, "rev-2");
		expect(takeChaptersAsk("Something else entirely", "rev-2")).toBeUndefined();
		// The mark is gone with that send: the ask's words typed later start nothing.
		expect(takeChaptersAsk(placeAsk(), "rev-2")).toBeUndefined();
		askInConversation(placeAsk());
		expect(takeChaptersAsk(placeAsk(), "rev-2")).toBeUndefined();
	});

	it("a send from a page other than the one the ask was made on starts nothing, and takes the mark (CAR-539)", () => {
		askInConversation(splitAsk(), undefined, "rev-B");
		// The reviewer went on to another head's page (or Overview) and sent there.
		expect(takeChaptersAsk(splitAsk(), "rev-C")).toBeUndefined();
		expect(takeChaptersAsk(splitAsk(), "rev-B")).toBeUndefined();
		// No page that makes asks on screen (another tab): nothing starts.
		askInConversation(splitAsk(), undefined, "rev-B");
		expect(takeChaptersAsk(splitAsk(), undefined)).toBeUndefined();
	});

	it("the page on screen is the last one mounted, until it leaves; leaving the review drops the mark", () => {
		const files = renderHook(({ rev }) => useChaptersAskPage(rev), {
			initialProps: { rev: "rev-B" as string | undefined },
		});
		expect(chaptersAskPage()).toBe("rev-B");
		files.rerender({ rev: "rev-C" });
		expect(chaptersAskPage()).toBe("rev-C");
		files.unmount();
		expect(chaptersAskPage()).toBeUndefined();
		askInConversation(splitAsk(), undefined, "rev-B");
		dropChaptersAsk();
		expect(takeChaptersAsk(splitAsk(), "rev-B")).toBeUndefined();
	});

	it("leaves another thread's draft alone", () => {
		setAgentDraft("PRRT_1", "about this line");
		askInConversation(splitAsk());
		expect(agentDraftText("PRRT_1")).toBe("about this line");
	});
});

/** No agent connected: the chip would open the setup with the drawer. */
const noAgent = { state: "off", configured: false, waiting: 0 } as AgentStatus;

function harness(
	writes: PrOverview["writes"] | null = "on",
	status?: AgentStatus,
) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	if (status) client.setQueryData(agentStatusQuery.queryKey, status);
	if (writes) {
		client.setQueryData(overviewQuery.queryKey, { writes } as PrOverview);
	}
	const wrapper = ({ children }: { children: ReactNode }) =>
		createElement(QueryClientProvider, { client }, children);
	const hook = renderHook(() => useAsk(), { wrapper });
	return { client, hook };
}

describe("useAsk", () => {
	it("before the agent status is read, holds the press (waiting), then opens what the status says: the setup over the drawer with no agent", async () => {
		const { client, hook } = harness();
		let went = true;
		act(() => {
			went = hook.result.current.ask(splitAsk());
		});
		expect(went).toBe(false);
		expect(hook.result.current.waiting).toBe(true);
		expect(isReviewDrawerOpen()).toBe(false);
		expect(isAgentSetupOpen()).toBe(false);
		act(() => {
			client.setQueryData(agentStatusQuery.queryKey, noAgent);
		});
		await waitFor(() => expect(hook.result.current.waiting).toBe(false));
		expect(isReviewDrawerOpen()).toBe(true);
		expect(isAgentSetupOpen()).toBe(true);
		expect(agentDraftText(DRAFT_KEY)).toBe(splitAsk());
	});

	it("a held press keeps the page's revision for the send", async () => {
		const { client, hook } = harness();
		act(() => {
			hook.result.current.ask(splitAsk(), "rev-3");
		});
		act(() => {
			client.setQueryData(agentStatusQuery.queryKey, noAgent);
		});
		await waitFor(() => expect(hook.result.current.waiting).toBe(false));
		expect(takeChaptersAsk(agentDraftText(DRAFT_KEY), "rev-3")).toEqual({
			revision: "rev-3",
		});
	});

	it("once the status is read, goes at once", () => {
		const { hook } = harness("on", noAgent);
		let went = false;
		act(() => {
			went = hook.result.current.ask(placeAsk());
		});
		expect(went).toBe(true);
		expect(hook.result.current.waiting).toBe(false);
		expect(isAgentSetupOpen()).toBe(true);
		expect(agentDraftText(DRAFT_KEY)).toBe(placeAsk());
	});

	it("a failed status read opens the drawer with the ask, no setup", async () => {
		const { client, hook } = harness();
		act(() => {
			hook.result.current.ask(placeAsk());
		});
		await act(() =>
			client
				.fetchQuery({
					queryKey: agentStatusQuery.queryKey,
					queryFn: () => Promise.reject(new Error("down")),
				})
				.catch(() => {}),
		);
		await waitFor(() => expect(hook.result.current.waiting).toBe(false));
		expect(isReviewDrawerOpen()).toBe(true);
		expect(isAgentSetupOpen()).toBe(false);
		expect(agentDraftText(DRAFT_KEY)).toBe(placeAsk());
	});

	it("with no agent for this review (writes not on) nothing is waited for", () => {
		const { hook } = harness("as-of");
		let went = false;
		act(() => {
			went = hook.result.current.ask(splitAsk());
		});
		expect(went).toBe(true);
		expect(hook.result.current.waiting).toBe(false);
	});
});
