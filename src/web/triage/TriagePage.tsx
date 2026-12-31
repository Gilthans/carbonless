import type { ReactNode } from "react";
import { MergeBlock } from "../merge/MergeBlock";
import { PresetBanner } from "../overview/PresetBanner";
import { PrHeader } from "../overview/PrHeader";
import { useOverview } from "../overview/useOverview";
import { useThreads } from "../threads/useThreads";
import { ErrorMessage } from "../ui";
import { HeaderSkeleton } from "./HeaderSkeleton";
import { NotTriaged } from "./NotTriaged";
import { QuickReview } from "./QuickReview";
import { StatusRow } from "./StatusRow";

/**
 * The review's Overview (CAR-604), at `/r/<id>/overview`: what the PR is,
 * where it stands and how big it is, then what to do with it.
 */
export function TriagePage(): ReactNode {
	const { overview, updateError } = useOverview();
	const pr = overview.data;
	const threads = useThreads(pr?.readId);
	return (
		<section aria-label="Overview" className="space-y-4">
			<PresetBanner />
			{/* Asked for at once, not after the PR's read: on the author's own PR
			    it pushes what is under it down as it comes. */}
			<MergeBlock page="overview" />
			{overview.isError && <ErrorMessage error={overview.error} onCanvas />}
			{updateError && <ErrorMessage error={updateError} onCanvas />}
			{(overview.isPending || pr) && (
				<div className="space-y-1 rounded-xl border border-line bg-surface px-4 py-3">
					{pr ? (
						<>
							<PrHeader pr={pr} threads={threads.view} heading="h2" />
							<StatusRow
								pr={pr}
								threads={threads.view}
								threadsFailed={Boolean(threads.error)}
							/>
							{threads.error && <ErrorMessage error={threads.error} />}
						</>
					) : (
						<HeaderSkeleton />
					)}
				</div>
			)}
			<NotTriaged />
			<QuickReview />
		</section>
	);
}
