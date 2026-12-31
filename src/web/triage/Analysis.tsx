import { type ReactNode, useEffect, useRef, useState } from "react";
import { agentLabel } from "../../shared/agentHarnesses";
import type { ShownAnalysis, TriageView } from "../../shared/triage";
import { SkeletonBar, SpinnerIcon } from "../Spinner";
import { ErrorWithRetry } from "../ui";
import { AnalysisLine } from "./AnalysisLine";
import { AnalysisSkeleton } from "./AnalysisSkeleton";
import { Dimensions } from "./Dimensions";
import { EvidenceColumns } from "./EvidenceColumns";
import { unsavedOf, useFieldEdits } from "./fieldEdits";
import { NoTriage } from "./NoTriage";
import { NotTriaged } from "./NotTriaged";
import { AskAgent, Panel } from "./parts";
import { type Problem, RunProblem } from "./RunProblem";
import { SUGGESTION } from "./Suggestion";
import { Summary } from "./Summary";
import { suggestionsOf } from "./suggestions";
import { TriageUndoToast } from "./UndoToast";
import { useRefetchOnRead } from "./useRefetchOnRead";
import { useSourceFacts } from "./useSourceFacts";
import { type Triage, useTriage } from "./useTriage";
import { type RunView, useTriageRun, WAITING } from "./useTriageRun";

/**
 * The agent's part of the Overview (CAR-604): its analysis with the line
 * about it, or what there is in its place: the read under way or failed,
 * a PR not triaged yet, a run waiting, under way or come to nothing. An
 * analysis stays readable whatever a new run does. Where the review has no
 * triage, why (NoTriage).
 */
export function Analysis(): ReactNode {
	const { query, view, triage } = useTriage();
	const run = useTriageRun(query);
	useRefetchOnRead(query);
	if (view?.landing === "details") return <NoTriage />;
	if (query.isPending) {
		return (
			<Panel busy>
				<p className="sr-only">Loading the triage</p>
				<div className="flex h-8 w-full items-center justify-center">
					<SkeletonBar className="w-56" />
				</div>
				<div className="flex h-12 w-full items-center justify-center">
					<SkeletonBar className="w-28" />
				</div>
			</Panel>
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
			{view.analysis ? (
				<Analyzed
					analysis={view.analysis}
					run={run}
					problem={problem}
					triage={triage}
					links={view.sourceLinks}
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
						{WAITING}
					</p>
					{run.ask && <AskAgent ask={run.ask} />}
				</Panel>
			) : (
				<NotTriaged run={run} />
			)}
			{triage && <TriageUndoToast triage={triage} />}
		</>
	);
}

function Analyzed(props: {
	analysis: ShownAnalysis;
	run: RunView;
	problem: Problem | null;
	triage: Triage | null;
	/** What the server read for the evidence's sources. */
	links: TriageView["sourceLinks"];
}): ReactNode {
	const { analysis, run, triage, links } = props;
	const root = useRef<HTMLDivElement>(null);
	const store = useFieldEdits();
	// Back on the page: on what waits on the reviewer, if anything does.
	const [open, setOpen] = useState<string | null>(
		() =>
			[...store.seen.keys()].find((id) => unsavedOf(store, id).waits) ?? null,
	);
	const suggestions = suggestionsOf(analysis);
	const facts = useSourceFacts(analysis, links);
	/** Counts the presses of the suggestions chip: each goes to the first. */
	const [jumps, setJumps] = useState(0);
	const toFirst = () => {
		const first = suggestions[0];
		// An item's suggestion is always on the page; a dimension's is in its tile.
		if (first && "dimension" in first) setOpen(first.dimension);
		setJumps((n) => n + 1);
	};
	useEffect(() => {
		if (jumps === 0) return;
		const rows = root.current?.querySelectorAll<HTMLElement>(SUGGESTION) ?? [];
		const first = [...rows].find((row) => !row.closest("[hidden]"));
		first?.focus({ preventScroll: true });
		first?.scrollIntoView?.({ block: "center" });
	}, [jumps]);
	return (
		<div ref={root} className="space-y-4">
			<AnalysisLine
				analysis={analysis}
				run={run}
				suggestions={suggestions.length}
				onSuggestions={toFirst}
			/>
			{props.problem && <RunProblem problem={props.problem} run={run} over />}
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
