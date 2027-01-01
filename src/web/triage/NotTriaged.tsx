import { SparkleFillIcon } from "@primer/octicons-react";
import type { ReactNode } from "react";
import { Spinner } from "../Spinner";
import { ErrorMessage } from "../ui";
import { Panel } from "./parts";
import type { RunView } from "./useTriageRun";

/**
 * The Overview of a PR nobody has triaged (CAR-604): says so, large, with
 * Triage, which works as the chapters' "Place them" does: it fills the
 * review conversation's box with the reviewer's triage prompt and opens it
 * (the agent setup over it with no agent connected); the reviewer sends
 * it. No Triage where nothing could be stored (a review pinned on a head).
 */
export function NotTriaged({ run }: { run: RunView }): ReactNode {
	return (
		<Panel>
			<h3 className="text-2xl font-semibold text-ink">PR not yet triaged</h3>
			{run.analyze && (
				<button
					type="button"
					onClick={run.analyze}
					aria-busy={run.waiting !== null || undefined}
					className="inline-flex h-12 items-center gap-2 rounded-lg border border-agent-edge bg-agent px-6 text-base font-semibold text-ink hover:border-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
				>
					{run.waiting !== null ? (
						<Spinner label={run.waiting} size={18} />
					) : (
						<SparkleFillIcon
							size={18}
							aria-hidden
							className="shrink-0 text-agent-ink"
						/>
					)}
					Triage
				</button>
			)}
			{run.error && <ErrorMessage error={run.error} />}
		</Panel>
	);
}
