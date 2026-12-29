import {
	GitMergeIcon,
	GitPullRequestClosedIcon,
	GitPullRequestDraftIcon,
} from "@primer/octicons-react";
import type { ReactNode } from "react";
import type { PrOverview, ThreadsView } from "../../shared/types";
import { RelativeTime } from "../RelativeTime";
import { Tooltip } from "../Tooltip";
import { Badge, GithubLink } from "./parts";

/*
 * The PR's header, on the Overview and on Details ("What it does"): a file
 * of its own, so the Overview doesn't load the whole of Details.
 */

const STATE_BADGE = {
	MERGED: { tone: "purple", icon: GitMergeIcon, label: "Merged" },
	CLOSED: { tone: "red", icon: GitPullRequestClosedIcon, label: "Closed" },
} as const;

/** Draft, merged or closed, as GitHub says; nothing for an open PR. */
export function StateBadge({ pr }: { pr: PrOverview }): ReactNode {
	const stateBadge = pr.state === "OPEN" ? undefined : STATE_BADGE[pr.state];
	return (
		<>
			{pr.isDraft && (
				<Badge tone="gray" icon={GitPullRequestDraftIcon}>
					Draft
				</Badge>
			)}
			{stateBadge && (
				<Badge tone={stateBadge.tone} icon={stateBadge.icon}>
					{stateBadge.label}
				</Badge>
			)}
		</>
	);
}

/**
 * When the PR was last updated: GitHub's time, or as of a cutoff the last
 * activity seen by then, the review threads' too once they are in.
 */
function lastUpdate(pr: PrOverview, threads: ThreadsView | undefined): string {
	if (!pr.asOf) return pr.updatedAt;
	return (threads?.threads ?? []).reduce(
		(latest, t) =>
			Date.parse(t.lastActivityAt) > Date.parse(latest)
				? t.lastActivityAt
				: latest,
		pr.updatedAt,
	);
}

/** The PR's title and its GitHub link, then who, which branches and when. */
export function PrHeader({
	pr,
	threads,
	heading: Title,
	state = false,
}: {
	pr: PrOverview;
	threads: ThreadsView | undefined;
	/** The title's level on its page. */
	heading: "h2" | "h3";
	/** The state badge leads the second line (the Overview's status row has it). */
	state?: boolean;
}): ReactNode {
	const updatedAt = lastUpdate(pr, threads);
	return (
		<div>
			<div className="flex items-start gap-2">
				<Title className="min-w-0 flex-1 font-display text-lg font-semibold break-words">
					{pr.title}
				</Title>
				<GithubLink url={pr.url} />
			</div>
			<p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted">
				{state && <StateBadge pr={pr} />}
				<span className="font-medium text-ink">{pr.author}</span>
				<Tooltip
					content={`Merge ${pr.headBranch} into ${pr.baseBranch}`}
					describe={false}
				>
					{(trigger) => (
						<code
							{...trigger}
							// Focusable so keyboard and touch users can read the tooltip.
							// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
							tabIndex={0}
							className="rounded bg-overlay px-1 text-ink-soft [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:outline-accent"
						>
							{pr.baseBranch} ← {pr.headBranch}
						</code>
					)}
				</Tooltip>
				<span>
					opened <RelativeTime iso={pr.createdAt} />
				</span>
				{updatedAt && updatedAt !== pr.createdAt && (
					<span>
						updated <RelativeTime iso={updatedAt} />
					</span>
				)}
			</p>
		</div>
	);
}
