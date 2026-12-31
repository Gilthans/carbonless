import {
	type UseQueryResult,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useRef, useState } from "react";
import { agentLabel } from "../../shared/agentHarnesses";
import type { TriageRun, TriageView } from "../../shared/triage";
import { agentStatusQuery, postAgentCancel, useAgentOn } from "../agent/api";
import { useReviewConversation } from "../agent/reviewConversation";
import { markTriageAsk } from "../agent/triageAsk";
import { sessionQuery, triageQuery } from "../api";
import { ASK_WAIT_LABEL, openConversation, useAsk } from "../chapters/asks";
import { overviewSettingsQuery } from "./overviewSettingsApi";
import { triageHead } from "./triageHead";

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
const WAITING = "Waiting for your agent";
/** What a run that hasn't begun waits for: others go first (`queued`, asked for on Home), or an agent. */
export const waitsFor = (state: TriageRun["state"]): string =>
	state === "queued" ? "Queued" : WAITING;

/**
 * Whether a turn that was triaging has just ended and the triage hasn't
 * been read since: what it stored isn't known yet. One asked for in the
 * reviewer's own words has no request to say so. The agent chip's sync
 * reads the triage as the mark goes; that read's end, whatever it says or
 * if it fails, ends this.
 */
function useSettling(triaging: boolean, fetching: boolean): boolean {
	const client = useQueryClient();
	const state = client.getQueryState(triageQuery.queryKey);
	const reads = (state?.dataUpdateCount ?? 0) + (state?.errorUpdateCount ?? 0);
	const [was, setWas] = useState(triaging);
	/** The reads that had ended when the mark went; null with none awaited. */
	const [since, setSince] = useState<number | null>(null);
	if (was !== triaging) {
		setWas(triaging);
		setSince(triaging ? null : reads);
	}
	const settling = since !== null && (reads === since || fetching);
	// Over for good: a later read is about something else.
	if (since !== null && !settling && was === triaging) setSince(null);
	return settling;
}

/**
 * A run is what the triage says of its request, or a turn that is triaging
 * with none (the reviewer asked in their own words). The agent's status
 * says `triaging` from a turn's first triage call until its analysis is
 * stored, and never for a preparation, so nothing else is asked here.
 */
export function useTriageRun(query: UseQueryResult<TriageView>): RunView {
	const view = query.data;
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
				const head = triageHead(
					client.getQueryData(triageQuery.queryKey),
					client.getQueryData(sessionQuery.queryKey),
				);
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
	const settling = useSettling(triaging, query.isFetching);
	const run: TriageRun | null =
		triaging || settling ? { state: "running" } : (view?.run ?? null);
	// Its question, or one after it, answered in the same turn (the ids are
	// ULIDs, in order): never one asked before it, which Stop would end.
	const question = view?.run && "message" in view.run && view.run.message;
	const { thread, asked } = status?.answering ?? {};
	const ours =
		triaging ||
		(thread !== undefined &&
			thread === conversation &&
			Boolean(question && asked && asked >= question));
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
