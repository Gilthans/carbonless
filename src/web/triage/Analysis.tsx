import { useIsMutating } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { agentLabel } from "../../shared/agentHarnesses";
import type { ShownAnalysis, ShownAsk, TriageView } from "../../shared/triage";
import { PRESET_WRITE_KEY } from "../api";
import { SpinnerIcon } from "../Spinner";
import { ErrorWithRetry } from "../ui";
import { AnalysisLine } from "./AnalysisLine";
import { AnalysisSkeleton } from "./AnalysisSkeleton";
import { AskBox, AskBoxSkeleton } from "./AskBox";
import { Dimensions } from "./Dimensions";
import { EvidenceColumns } from "./EvidenceColumns";
import { unsavedOf, useFieldEdits } from "./fieldEdits";
import { NoTriage } from "./NoTriage";
import { NotTriaged } from "./NotTriaged";
import { AskAgent, Panel } from "./parts";
import { type Problem, RunProblem } from "./RunProblem";
import { SentBackLine } from "./SentBackLine";
import { SinceSentBack } from "./SinceSentBack";
import { SUGGESTION } from "./Suggestion";
import { Summary } from "./Summary";
import { suggestionsOf } from "./suggestions";
import { TriageLoading } from "./TriageLoading";
import { TriageUndoToast } from "./UndoToast";
import { useRefetchOnRead } from "./useRefetchOnRead";
import { useSourceFacts } from "./useSourceFacts";
import { type Triage, useTriage } from "./useTriage";
import { type RunView, useTriageRun, waitsFor } from "./useTriageRun";

/**
 * The agent's part of the Overview (CAR-604): its analysis with the line
 * about it, or what there is in its place: the read under way or failed,
 * a PR not triaged yet, a run waiting, under way or come to nothing. An
 * analysis stays readable whatever a new run does. First, after a push that
 * follows a Send Back, what became of its asks. Under it all, whatever it
 * is, what to ask the author. Where the review has no triage, why
 * (NoTriage).
 */
export function Analysis(): ReactNode {
	const { query, view, triage } = useTriage();
	const run = useTriageRun(query);
	useRefetchOnRead(query);
	const applying = useIsMutating({ mutationKey: PRESET_WRITE_KEY }) > 0;
	if (view?.landing === "details") return <NoTriage />;
	if (query.isPending) {
		return (
			<>
				<TriageLoading />
				<AskBoxSkeleton />
			</>
		);
	}
	const retry = query.error && (
		<ErrorWithRetry
			error={query.error}
			onRetry={() => void query.refetch()}
			onCanvas={view !== undefined}
		/>
	);
	if (!view) return <Panel>{retry}</Panel>;
	const problem: Problem | null =
		run.run?.state === "failed" || run.run?.state === "unfinished"
			? run.run
			: null;
	return (
		<>
			{/* A later read that failed: what was read before stays under it. */}
			{retry}
			<SentBackLine view={view} />
			{view.sentBack && !view.analysis && (
				<SinceSentBack sentBack={view.sentBack} head={view.head} />
			)}
			{view.analysis ? (
				<Analyzed
					analysis={view.analysis}
					asks={view.asks}
					run={run}
					problem={problem}
					triage={triage}
					view={view}
				/>
			) : problem ? (
				<RunProblem problem={problem} run={run} over={false} />
			) : run.run?.state === "running" ? (
				<div aria-busy="true" className="space-y-4">
					<AnalysisLine
						analysis={null}
						run={run}
						suggestions={0}
						onSuggestions={() => {}}
					/>
					<AnalysisSkeleton />
				</div>
			) : run.run ? (
				<Panel busy>
					<p
						role="status"
						className="flex items-center gap-2.5 text-lg font-semibold text-ink"
					>
						<SpinnerIcon size={20} />
						{waitsFor(run.run.state)}
					</p>
					{run.ask && <AskAgent ask={run.ask} />}
				</Panel>
			) : applying ? (
				<TriageLoading />
			) : (
				<NotTriaged run={run} />
			)}
			<AskBox view={view} triage={triage} />
			{triage && <TriageUndoToast triage={triage} />}
		</>
	);
}

function Analyzed(props: {
	analysis: ShownAnalysis;
	asks: readonly ShownAsk[];
	run: RunView;
	problem: Problem | null;
	triage: Triage | null;
	view: TriageView;
}): ReactNode {
	const { analysis, run, triage } = props;
	const store = useFieldEdits();
	// Back on the page: on what waits on the reviewer, if anything does.
	const [open, setOpen] = useState<string | null>(
		() =>
			[...store.seen.keys()].find((id) => unsavedOf(store, id).waits) ?? null,
	);
	const suggestions = suggestionsOf(analysis, props.asks);
	const facts = useSourceFacts(analysis, props.view);
	/** Counts the presses of the suggestions chip: each goes to the first. */
	const [jumps, setJumps] = useState(0);
	const toFirst = () => {
		const first = suggestions[0];
		// An item's suggestion is always on the page; a dimension's is in its tile.
		if (first && "dimension" in first) setOpen(first.dimension);
		if (first && "ask" in first) store.preview(false);
		setJumps((n) => n + 1);
	};
	useEffect(() => {
		if (jumps === 0) return;
		const rows = document.querySelectorAll<HTMLElement>(SUGGESTION);
		const first = [...rows].find((row) => !row.closest("[hidden]"));
		first?.focus({ preventScroll: true });
		first?.scrollIntoView?.({ block: "center" });
	}, [jumps]);
	return (
		<div className="space-y-4">
			<AnalysisLine
				analysis={analysis}
				run={run}
				suggestions={suggestions.length}
				onSuggestions={toFirst}
			/>
			{props.problem && <RunProblem problem={props.problem} run={run} over />}
			{props.view.sentBack && (
				<SinceSentBack
					sentBack={props.view.sentBack}
					head={props.view.head}
					chips={{ analysis, facts }}
				/>
			)}
			<Summary
				summary={analysis.summary}
				head={analysis.head}
				triage={triage}
			/>
			<Dimensions
				dimensions={analysis.dimensions}
				head={analysis.head}
				agent={agentLabel(analysis.agent.name)}
				triage={triage}
				open={open}
				onOpen={setOpen}
			/>
			<EvidenceColumns analysis={analysis} triage={triage} facts={facts} />
		</div>
	);
}
