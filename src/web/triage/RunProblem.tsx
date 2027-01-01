import { AlertIcon } from "@primer/octicons-react";
import type { ReactNode } from "react";
import type { TriageRun } from "../../shared/triage";
import { ErrorMessage } from "../ui";
import { AnalyzeAgain, AskAgent, Panel } from "./parts";
import type { RunView } from "./useTriageRun";

export type Problem = Extract<TriageRun, { state: "failed" | "unfinished" }>;

/**
 * A run that came to nothing (CAR-604): why the agent's turn failed, or
 * that it ended with no analysis stored. In the panel's place with Analyze
 * again and the way to the conversation; over an analysis, whose line has
 * both, the message alone.
 */
export function RunProblem(props: {
	problem: Problem;
	run: RunView;
	/** An analysis shows under it. */
	over: boolean;
}): ReactNode {
	const { problem, run } = props;
	const failed = problem.state === "failed";
	const message = (
		<p
			role="alert"
			className={`flex min-w-0 max-w-full items-start gap-2 rounded-md border px-3 py-2 text-left text-sm ${
				failed
					? "canvas-tint-bad border-bad/40 text-bad"
					: "canvas-tint-warn border-warn/40 text-warn"
			}`}
		>
			<AlertIcon size={16} aria-hidden className="mt-0.5 shrink-0" />
			<span className="min-w-0 break-words">
				{failed ? problem.error : `${run.agent} finished without an analysis`}
			</span>
		</p>
	);
	if (props.over) return message;
	return (
		<Panel>
			{message}
			<div className="flex flex-wrap justify-center gap-2">
				{run.analyze && (
					<AnalyzeAgain analyze={run.analyze} waiting={run.waiting} />
				)}
				{run.ask && <AskAgent ask={run.ask} />}
			</div>
			{run.error && <ErrorMessage error={run.error} />}
		</Panel>
	);
}
