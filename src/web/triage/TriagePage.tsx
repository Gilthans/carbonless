import type { ReactNode } from "react";
import { MergeBlock } from "../merge/MergeBlock";
import { OverviewStep } from "../overview/OverviewStep";
import { PresetBanner } from "../overview/PresetBanner";
import { PrHeader } from "../overview/PrHeader";
import { useOverview } from "../overview/useOverview";
import { SkeletonBar } from "../Spinner";
import { useThreads } from "../threads/useThreads";
import { ErrorMessage } from "../ui";
import { QuickReview } from "./QuickReview";
import { StatusRow } from "./StatusRow";

const CARD = "rounded-xl border border-line bg-surface px-4 py-3";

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
			{overview.isPending && <HeaderSkeleton />}
			{overview.isError && <ErrorMessage error={overview.error} onCanvas />}
			{updateError && <ErrorMessage error={updateError} onCanvas />}
			{pr && (
				<>
					<MergeBlock page="overview" />
					<div className={`space-y-1 ${CARD}`}>
						<PrHeader pr={pr} threads={threads.view} heading="h2" />
						<StatusRow
							pr={pr}
							threads={threads.view}
							threadsFailed={Boolean(threads.error)}
						/>
						{threads.error && <ErrorMessage error={threads.error} />}
					</div>
				</>
			)}
			<QuickReview />
		</section>
	);
}

/** The header card while GitHub is read: bars where its lines will be. */
function HeaderSkeleton() {
	return (
		<div aria-busy="true" className={`relative ${CARD}`}>
			<p className="sr-only">Loading the PR from GitHub…</p>
			<OverviewStep className="top-9" />
			<div className="flex h-7 items-center">
				<SkeletonBar className="w-2/3" />
			</div>
			<div className="mt-1 flex h-5 items-center">
				<SkeletonBar className="w-1/2" />
			</div>
			<div className="mt-1 flex h-10 items-center gap-2">
				<SkeletonBar className="w-1/6" />
				<SkeletonBar className="w-1/6" />
				<SkeletonBar className="w-1/4" />
			</div>
		</div>
	);
}
