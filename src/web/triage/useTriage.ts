import {
	notifyManager,
	type UseQueryResult,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import type {
	DecideInput,
	EditInput,
	Score,
	Shown,
	Target,
	TargetField,
	TriageView,
} from "../../shared/triage";
import {
	decideTriage,
	editTriage,
	sessionQuery,
	snapshotKey,
	triageQuery,
} from "../api";
import { offerTriageUndo } from "./UndoToast";

type Without<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** What an edit changes: useTriage adds the head and the analysis on screen. */
export type Change = Without<EditInput, "head" | "analysis">;
/** What the reviewer decides on a suggestion, as Change. */
type Decision = Without<DecideInput, "head" | "analysis">;
/** What Undo puts back once a write is in, and what it is about ("the summary"). */
export interface Undoable {
	what: string;
	change: Change;
}

export type EditTriage = (
	change: Change,
	undo?: Undoable,
) => Promise<TriageView>;

/** The reviewer's writes to the triage. A refused one rejects, with a sentence for them to read. */
export interface Triage {
	edit: EditTriage;
	decide: (decision: Decision, undo?: Undoable) => Promise<TriageView>;
}

/** The writes, on the review's head and the analysis the page shows now. */
function useTriageWrites(): Triage {
	const client = useQueryClient();
	return useMemo(() => {
		const on = () => {
			const head = client.getQueryData(sessionQuery.queryKey)?.snapshotHead;
			if (!head) throw new Error("Not saved: the review is still loading");
			const view = client.getQueryData(triageQuery.queryKey);
			return { head, analysis: view?.analysis?.id ?? null };
		};
		const done = async (write: Promise<TriageView>, undo?: Undoable) => {
			const view = await write;
			// Once the page shows the answer: a box that lets go of its text
			// earlier would flash the old one.
			await new Promise<void>((shown) => notifyManager.schedule(shown));
			if (undo) offerTriageUndo(undo);
			return view;
		};
		return {
			edit: async (change, undo) =>
				done(editTriage(client, { ...on(), ...change }), undo),
			decide: async (decision, undo) => {
				const { head, analysis } = on();
				if (!analysis) throw new Error("Not saved: there is no analysis");
				return done(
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
	const client = useQueryClient();
	const query = useQuery(triageQuery);
	const triage = useTriageWrites();
	// Whether it is of an older push, and which run is out, go by the
	// review's commits, which move with no write to the triage.
	const session = useQuery({ ...sessionQuery, enabled: false }).data;
	const commits = session && snapshotKey(session);
	const last = useRef(commits);
	useEffect(() => {
		const was = last.current;
		if (commits === undefined || commits === was) return;
		last.current = commits;
		if (was === undefined) return;
		void client.invalidateQueries({
			queryKey: triageQuery.queryKey,
			exact: true,
		});
	}, [commits, client]);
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
