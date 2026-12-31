import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { SessionInfo } from "../../shared/types";
import { sessionQuery } from "../api";
import { useAttention } from "../attention/attentionApi";
import { OverviewStep } from "../overview/OverviewStep";
import {
	PrAuthor,
	PrBranches,
	PrMetaLine,
	PrTitle,
} from "../overview/PrHeader";
import { SkeletonBar } from "../Spinner";
import { STATUS_HEIGHT } from "./StatusRow";

/**
 * The header card's content while the PR is read from GitHub: what the page
 * already knows (the session's title and branches) as it will show, bars for
 * the rest, wrapping as the loaded header does. So the card keeps its height
 * and what is under it stays where it is.
 */
export function HeaderSkeleton(): ReactNode {
	const session = useQuery(sessionQuery).data;
	const pr = session?.pr;
	return (
		<div aria-busy="true" className="space-y-1">
			<p className="sr-only">Loading the PR from GitHub…</p>
			<div>
				{pr ? (
					<PrTitle title={pr.title} url={pr.url} heading="h2" />
				) : (
					<div className="flex h-7 items-center">
						<SkeletonBar className="w-2/3" />
					</div>
				)}
				<PrMetaLine>
					{pr ? <KnownAuthor pr={pr} /> : <Bar className="w-20" />}
					{pr?.baseBranch && pr.headBranch ? (
						<PrBranches base={pr.baseBranch} head={pr.headBranch} />
					) : (
						<Bar className="w-40" />
					)}
					{/* "opened 3 days ago", "updated 2 hours ago" */}
					<Bar className="w-28" />
					<Bar className="w-28" />
				</PrMetaLine>
			</div>
			<div className={`relative -mx-4 px-4 ${STATUS_HEIGHT}`}>
				<OverviewStep className="top-1.5" />
				<div className="flex h-10 items-center gap-2">
					<SkeletonBar className="w-1/6" />
					<SkeletonBar className="w-1/6" />
					<SkeletonBar className="w-1/4" />
				</div>
			</div>
		</div>
	);
}

/** The author, once the page header's read of who has the turn says it. */
function KnownAuthor({ pr }: { pr: SessionInfo["pr"] }) {
	// Not asked for here: the header asks, except as of a cutoff.
	const author = useAttention(pr.owner, pr.repo, pr.number, false).data?.author;
	return author ? <PrAuthor login={author} /> : <Bar className="w-20" />;
}

/** One item of the second line, a text line tall. */
function Bar(props: { className: string }) {
	return (
		<span className="inline-flex h-5 items-center">
			<SkeletonBar className={props.className} />
		</span>
	);
}
