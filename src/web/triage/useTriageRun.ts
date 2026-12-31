import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import { agentLabel } from "../../shared/agentHarnesses";
import type { TriageRun, TriageView } from "../../shared/triage";
import { agentStatusQuery, postAgentCancel, useAgentOn } from "../agent/api";
import { useReviewConversation } from "../agent/reviewConversation";
import { markTriageAsk } from "../agent/triageAsk";
import { sessionQuery } from "../api";
import { ASK_WAIT_LABEL, openConversation, useAsk } from "../chapters/asks";
import { overviewSettingsQuery } from "./overviewSettingsApi";

/** The run as the page shows it, and what the reviewer can do about it. */
export interface RunView {
	run: TriageRun | null;
	/** The agent's name, or "Your agent". */
	agent: string;
	/** Fills the conversation's box with the triage prompt; absent where nothing can be stored. */
	analyze?: () => void;
	/** The press is waiting, and on what: the button's spinner. */
	waiting: string | null;
	/** The prompt couldn't be read at the last press. */
	error: Error | null;
	/** Opens the review conversation; absent in a review with no agent. */
	ask?: () => void;
	/** Stops the turn under way, when it is this one. */
	stop?: () => void;
	stopping: boolean;
}

export const ANALYZING = (agent: string) => `${agent} is analyzing`;
export const WAITING = "Waiting for your agent";

/**
 * A run is what the triage says of its request, or a turn that is triaging
 * with none (the reviewer asked in their own words). The agent's status
 * says `triaging` from a turn's first triage call until its analysis is
 * stored, and never for a preparation, so nothing else is asked here.
 */
export function useTriageRun(view: TriageView | undefined): RunView {
	const client = useQueryClient();
	const status = useQuery({ ...agentStatusQuery, enabled: false }).data;
	const on = useAgentOn();
	const conversation = useReviewConversation().thread?.id;
	const asking = useAsk();
	const { ask } = asking;
	const latestAsk = useRef(ask);
	latestAsk.current = ask;
	// Read at each press: a prompt saved since, here or in another tab, is
	// the one sent.
	const prompt = useMutation({
		mutationFn: () =>
			client.fetchQuery({ ...overviewSettingsQuery, staleTime: 0 }),
	});
	const analyze = () => {
		if (prompt.isPending || asking.waiting) return;
		prompt.mutate(undefined, {
			onSuccess: ({ analysisPrompt }) => {
				const head = client.getQueryData(sessionQuery.queryKey)?.snapshotHead;
				if (head) markTriageAsk(analysisPrompt, head);
				latestAsk.current(analysisPrompt);
			},
		});
	};
	const stop = useMutation({
		mutationFn: postAgentCancel,
		onSettled: () =>
			client.invalidateQueries({ queryKey: agentStatusQuery.queryKey }),
	});
	const triaging = status?.triaging === true;
	const run: TriageRun | null = triaging
		? { state: "running" }
		: (view?.run ?? null);
	const answering = status?.answering?.thread;
	const ours =
		triaging || (answering !== undefined && answering === conversation);
	return {
		run,
		agent: status?.agent ? agentLabel(status.agent.name) : "Your agent",
		...(view?.writable ? { analyze } : {}),
		waiting: prompt.isPending
			? "Loading your prompt"
			: asking.waiting
				? ASK_WAIT_LABEL
				: null,
		error: prompt.error,
		...(on ? { ask: () => openConversation(status) } : {}),
		...(run?.state === "running" && ours ? { stop: () => stop.mutate() } : {}),
		stopping: stop.isPending,
	};
}
