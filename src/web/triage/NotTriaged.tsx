import { SparkleFillIcon } from "@primer/octicons-react";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { DEFAULT_ANALYSIS_PROMPT } from "../../shared/triage";
import { markTriageAsk } from "../agent/triageAsk";
import { sessionQuery, triageQuery } from "../api";
import { ASK_WAIT_LABEL, useAsk } from "../chapters/asks";
import { SkeletonBar, Spinner } from "../Spinner";
import { ErrorWithRetry } from "../ui";

/**
 * The Overview of a PR nobody has triaged (CAR-604): says so, large, with
 * Triage, which works as the chapters' "Place them" does: it fills the
 * review conversation's box with the request and opens it (the agent setup
 * over it with no agent connected); the reviewer sends it. The panel keeps
 * its height from the first paint. Nothing where the review has no triage:
 * as of a cutoff, as another viewer, or an earlier review.
 */
export function NotTriaged(): ReactNode {
	const triage = useQuery(triageQuery);
	const head = useQuery({ ...sessionQuery, enabled: false }).data?.snapshotHead;
	const { ask, waiting } = useAsk();
	const press = () => {
		if (head) markTriageAsk(DEFAULT_ANALYSIS_PROMPT, head);
		ask(DEFAULT_ANALYSIS_PROMPT);
	};
	if (triage.data?.landing === "details") return null;
	return (
		<div
			aria-busy={triage.isPending || undefined}
			className="flex min-h-44 flex-col items-center justify-center gap-4 rounded-xl border border-line bg-surface px-4 py-6 text-center"
		>
			{triage.isPending ? (
				<>
					<p className="sr-only">Loading the triage</p>
					<div className="flex h-8 w-full items-center justify-center">
						<SkeletonBar className="w-56" />
					</div>
					<div className="flex h-12 w-full items-center justify-center">
						<SkeletonBar className="w-28" />
					</div>
				</>
			) : triage.data ? (
				<>
					<h3 className="text-2xl font-semibold text-ink">
						PR not yet triaged
					</h3>
					<button
						type="button"
						onClick={press}
						aria-busy={waiting || undefined}
						className="inline-flex h-12 items-center gap-2 rounded-lg border border-agent-edge bg-agent px-6 text-base font-semibold text-ink hover:border-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
					>
						{waiting ? (
							<Spinner label={ASK_WAIT_LABEL} size={18} />
						) : (
							<SparkleFillIcon
								size={18}
								aria-hidden
								className="shrink-0 text-agent-ink"
							/>
						)}
						Triage
					</button>
				</>
			) : (
				<ErrorWithRetry
					error={triage.error}
					onRetry={() => void triage.refetch()}
				/>
			)}
		</div>
	);
}
