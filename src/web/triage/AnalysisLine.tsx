import {
	HistoryIcon,
	SparkleFillIcon,
	SquareFillIcon,
	SyncIcon,
} from "@primer/octicons-react";
import type { ReactNode } from "react";
import { agentLabel } from "../../shared/agentHarnesses";
import type { ShownAnalysis } from "../../shared/triage";
import { Chip, plural } from "../overview/parts";
import { RelativeTime } from "../RelativeTime";
import { Spinner, SpinnerIcon } from "../Spinner";
import { ErrorMessage } from "../ui";
import { AnalyzeAgain, AskAgent, LineButton, OLDER } from "./parts";
import { ANALYZING, type RunView, waitsFor } from "./useTriageRun";

/** Words that show only where the line has the room (its container). */
const WORDS = "hidden @xl:inline";

/**
 * Whose analysis this is (CAR-604): the agent, when, the push it read, an
 * "Older push" chip once another came, how many suggestions wait on the
 * reviewer, then Analyze again and Ask. While a run is out the spinner
 * takes the sparkle's place and Stop takes Analyze again's: nothing moves.
 * With no analysis yet, that the agent is analyzing.
 */
export function AnalysisLine(props: {
	analysis: ShownAnalysis | null;
	run: RunView;
	suggestions: number;
	/** Scrolls to the first suggestion. */
	onSuggestions: () => void;
}): ReactNode {
	const { analysis, run, suggestions } = props;
	const state = run.run?.state;
	const out =
		state === "running"
			? ANALYZING(run.agent)
			: state === "waiting" || state === "queued"
				? waitsFor(state)
				: null;
	return (
		<div className="space-y-2">
			{/* biome-ignore lint/a11y/useSemanticElements: a fieldset is for a form's fields. */}
			<div
				role="group"
				aria-label="Analysis"
				className="@container rounded-lg bg-canvas"
			>
				<div className="flex min-h-10 min-w-0 items-center gap-1 text-sm text-muted">
					{analysis ? (
						<div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 pl-1">
							<span className="flex min-w-0 items-center gap-1.5 font-semibold text-agent-ink">
								<span className="flex w-4 shrink-0 justify-center">
									{out ? (
										<Spinner label={out} size={16} />
									) : (
										<SparkleFillIcon size={16} aria-hidden />
									)}
								</span>
								<span className="min-w-0 truncate">
									{agentLabel(analysis.agent.name)}
								</span>
							</span>
							<RelativeTime iso={analysis.at} />
							<span className="font-mono text-xs">
								{analysis.patchset !== null && (
									<>
										<span>PS{analysis.patchset}</span>
										<span aria-hidden className={WORDS}>
											{" · "}
										</span>
									</>
								)}
								<span className={analysis.patchset === null ? "" : WORDS}>
									{analysis.head.slice(0, 7)}
								</span>
							</span>
							{analysis.older && (
								<Chip
									tone="yellow"
									icon={HistoryIcon}
									tip="The PR moved on after this analysis"
								>
									{OLDER}
								</Chip>
							)}
							{suggestions > 0 && (
								<button
									type="button"
									onClick={props.onSuggestions}
									className="inline-flex min-h-10 items-center rounded-full focus-visible:outline-2 focus-visible:outline-accent"
								>
									<span className="inline-flex items-center gap-1 rounded-full border border-agent-edge bg-agent px-2 py-0.5 text-xs font-medium text-agent-ink hover:border-accent">
										<SparkleFillIcon size={12} aria-hidden />
										{plural(suggestions, "suggestion")}
									</span>
								</button>
							)}
						</div>
					) : (
						<p
							role="status"
							className="flex min-w-0 flex-1 items-center gap-1.5 pl-1 font-semibold text-agent-ink"
						>
							<SpinnerIcon size={16} />
							<span className="min-w-0 break-words">{out}</span>
						</p>
					)}
					{/* One slot, as wide as Analyze again: Stop takes its place. */}
					{(run.analyze || run.stop) && (
						<span className="grid shrink-0 items-center justify-items-end">
							{run.stop ? (
								<span className="col-start-1 row-start-1">
									<LineButton
										label="Stop"
										icon={SquareFillIcon}
										onPress={run.stop}
										disabled={run.stopping}
										words={WORDS}
										className="border border-line-strong"
									/>
								</span>
							) : (
								out === null &&
								run.analyze && (
									<span className="col-start-1 row-start-1">
										<AnalyzeAgain
											analyze={run.analyze}
											waiting={run.waiting}
											words={WORDS}
										/>
									</span>
								)
							)}
							{analysis && (
								<span
									aria-hidden
									className="invisible col-start-1 row-start-1 inline-flex h-10 min-w-10 items-center justify-center gap-1.5 px-2 text-sm font-semibold"
								>
									<SyncIcon size={16} />
									<span className={WORDS}>Analyze again</span>
								</span>
							)}
						</span>
					)}
					{run.ask && <AskAgent ask={run.ask} words={WORDS} />}
				</div>
			</div>
			{run.error && <ErrorMessage error={run.error} onCanvas />}
		</div>
	);
}
