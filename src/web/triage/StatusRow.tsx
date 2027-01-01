import { CommentDiscussionIcon, FileDiffIcon } from "@primer/octicons-react";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import type { PrOverview, ThreadsView } from "../../shared/types";
import { CheckList, ConflictsChip, useCiChips } from "../overview/checks";
import { StateBadge } from "../overview/PrHeader";
import { Badge, Chip } from "../overview/parts";
import { useReviewId } from "../reviewId";
import { SkeletonBar } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { SizeLine, useHeadSize } from "./SizeLine";

/** A chip's place in the row: 40px tall, as the chips with a tooltip are. */
const SLOT = "inline-flex min-h-10 items-center gap-2";

/**
 * The row's height, loading or loaded: one line of chips, two on a phone.
 * More chips than fit make it taller.
 */
export const STATUS_HEIGHT = "min-h-20 sm:min-h-10";

/**
 * Where the PR stands, in one row of chips: draft, merged or closed; CI (a
 * chip opens the list of checks); conflicts, on an open PR; unresolved
 * threads; size.
 */
export function StatusRow({
	pr,
	threads,
	threadsFailed,
}: {
	pr: PrOverview;
	/** Undefined until every thread's summary is in. */
	threads: ThreadsView | undefined;
	/** They couldn't be read (the page says so): no chip. */
	threadsFailed: boolean;
}): ReactNode {
	const ci = useCiChips(pr.checks);
	const { size, error } = useHeadSize();
	return (
		<div>
			<ul
				aria-label="Status"
				className={`flex min-w-0 flex-wrap content-start items-center gap-x-2 ${STATUS_HEIGHT}`}
			>
				{(pr.isDraft || pr.state !== "OPEN") && (
					<li className={SLOT}>
						<StateBadge pr={pr} />
					</li>
				)}
				{ci.chips.map((chip, i) => (
					// Fixed order: failing, pending, passing.
					// biome-ignore lint/suspicious/noArrayIndexKey: see above.
					<li key={i}>{chip}</li>
				))}
				{/* Merged or closed (GitHub's state): nothing left to conflict. */}
				{pr.state === "OPEN" && (
					<li>
						<ConflictsChip pr={pr} />
					</li>
				)}
				{threads ? (
					<li>
						<UnresolvedChip
							count={threads.threads.filter((t) => !t.resolved).length}
							asOf={Boolean(pr.asOf)}
						/>
					</li>
				) : (
					!threadsFailed && (
						<li aria-busy="true" className={SLOT}>
							<span className="sr-only">Loading the threads</span>
							<SkeletonBar className="w-10 sm:w-26" />
						</li>
					)
				)}
				{(size || !error) && (
					<li className={SLOT}>
						{size ? (
							<Chip
								tone="gray"
								icon={FileDiffIcon}
								tip="Files and lines changed"
							>
								<SizeLine size={size} />
							</Chip>
						) : (
							// As wide as a large PR's chip: "128 files +12345 −6789".
							<SizeLine size={null} bar="w-50" />
						)}
					</li>
				)}
			</ul>
			{ci.open && (
				<CheckList id={ci.listId} checks={pr.checks} aria-label="Checks" />
			)}
		</div>
	);
}

/** The threads still open, on Details; the icon and the number on a phone. */
function UnresolvedChip({ count, asOf }: { count: number; asOf: boolean }) {
	const id = useReviewId();
	const label = `${count || "No"} unresolved ${count === 1 ? "thread" : "threads"}`;
	return (
		<Tooltip
			content={
				asOf
					? "Resolution history isn't known for a past moment: every thread counts as unresolved"
					: label
			}
			hoverDelay={400}
			describe={asOf}
		>
			{(trigger) => (
				<Link
					{...trigger}
					to="/r/$id/details"
					params={{ id }}
					aria-label={label}
					className="inline-flex min-h-10 min-w-10 items-center justify-center rounded-full hover:brightness-125 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
				>
					{/* Yellow and grey, as Details' count of them. */}
					<Badge tone={count ? "yellow" : "gray"} icon={CommentDiscussionIcon}>
						<span className="sm:hidden">{count}</span>
						<span className="max-sm:hidden">{count || "No"} unresolved</span>
					</Badge>
				</Link>
			)}
		</Tooltip>
	);
}
