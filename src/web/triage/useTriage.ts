import {
	notifyManager,
	type UseQueryResult,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useMemo } from "react";
import type {
	DecideInput,
	EditInput,
	Score,
	Shown,
	Target,
	TargetField,
	TriageView,
} from "../../shared/triage";
import { decideTriage, editTriage, sessionQuery, triageQuery } from "../api";
import { hasPendingLinks } from "./sourceTarget";
import { triageHead } from "./triageHead";
import { offerTriageUndo } from "./undoOffer";
import { trackWrite } from "./writesOut";

type Without<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** What an edit changes: useTriage adds the head and the analysis on screen. */
export type Change = Without<EditInput, "head" | "analysis">;
/** What the reviewer decides on a suggestion, as Change. */
export type Decision = Without<DecideInput, "head" | "analysis">;
/** What Undo puts back once a write is in, and what it is about ("the summary"). */
export interface Undoable {
	/** The text it brings back, whatever the agent says by then. */
	reads?: string;
	what: string;
	change: Change;
}

export type EditTriage = (
	change: Change,
	/** What Undo puts back, offered once the write is in. */
	undo?: Undoable,
	/** What the text reads after an Undo (Undoable). */
	reads?: string,
) => Promise<TriageView>;

/** The reviewer's writes to the triage. A refused one rejects, with a sentence for them to read. */
export interface Triage {
	edit: EditTriage;
	decide: (decision: Decision, undo?: Undoable) => Promise<TriageView>;
}

/** The writes, on the head and the analysis the page shows now. */
function useTriageWrites(): Triage {
	const client = useQueryClient();
	return useMemo(() => {
		const on = () => {
			const view = client.getQueryData(triageQuery.queryKey);
			const session = client.getQueryData(sessionQuery.queryKey);
			const head = triageHead(view, session);
			if (!head) throw new Error("Not saved: the review is still loading");
			return { head, analysis: view?.analysis?.id ?? null };
		};
		const done = async (
			what: Change | Decision,
			write: Promise<TriageView>,
			undo?: Undoable,
			reads?: string,
		) => {
			trackWrite(client, {
				what,
				answer: write,
				...(reads === undefined ? {} : { reads }),
			});
			const view = await write;
			// Once the page shows the answer: a box that lets go of its text
			// earlier would flash the old one.
			await new Promise<void>((shown) => notifyManager.schedule(shown));
			if (undo) offerTriageUndo(undo);
			return view;
		};
		return {
			edit: async (change, undo, reads) =>
				done(change, editTriage(client, { ...on(), ...change }), undo, reads),
			decide: async (decision, undo) => {
				const { head, analysis } = on();
				if (!analysis) throw new Error("Not saved: there is no analysis");
				return done(
					decision,
					decideTriage(client, { head, analysis, ...decision }),
					undo,
				);
			},
		};
	}, [client]);
}

/** The triage as the page shows it, and the writes; null where the reviewer can't write (a review pinned on a head). */
export function useTriage(): {
	query: UseQueryResult<TriageView>;
	view: TriageView | undefined;
	triage: Triage | null;
} {
	// What the server hasn't read of the PR yet (a source's check, comment
	// or image) is asked for again until it has.
	const query = useQuery({
		...triageQuery,
		refetchInterval: (q) => (hasPendingLinks(q.state.data) ? 2000 : false),
	});
	const triage = useTriageWrites();
	const view = query.data;
	return { query, view, triage: view?.writable ? triage : null };
}

/** The agent's own value of a field, if the analysis shown has one. */
const agentsOf = <T>(shown: Shown<T>): T | undefined =>
	shown.by === "ai" ? shown.value : shown.agent;

/** Setting a field to `value`: the agent's own value makes it the agent's again. */
export const changeTo = <T extends string | Score>(
	target: Target,
	field: TargetField,
	shown: Shown<T>,
	value: T,
): Change =>
	value === agentsOf(shown)
		? { target, field, cleared: true }
		: { target, field, value };

/** What puts a field back as `shown` has it. */
export const backTo = <T extends string | Score>(
	target: Target,
	field: TargetField,
	shown: Shown<T>,
): Change =>
	shown.by === "ai"
		? { target, field, cleared: true }
		: { target, field, value: shown.value };
