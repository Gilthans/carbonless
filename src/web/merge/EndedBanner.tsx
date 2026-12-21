import { GitMergeIcon, GitPullRequestClosedIcon } from "@primer/octicons-react";
import { useQuery } from "@tanstack/react-query";
import type { SessionInfo } from "../../shared/types";
import { sessionQuery } from "../api";
import { RelativeTime } from "../RelativeTime";

/**
 * A merged or closed PR's banner (CAR-527; the owner, 2026-12-14: "A
 * merged PR should still be viewable, with a big banner (like the merge
 * one)"): at the top of every page of its review, in the page (it pushes
 * the page down, never covers the header), styled like the merge block.
 * It says Merged (by whom, when) or Closed (when), from GitHub's PR state,
 * never history; none while the PR is open, as of a cutoff, or before the
 * review's session answered (the header waits on it too).
 */
export function EndedBanner(props: { className?: string }) {
	const ended = useQuery(sessionQuery).data?.ended;
	if (!ended) return null;
	return <Banner ended={ended} className={props.className} />;
}

function Banner(props: {
	ended: NonNullable<SessionInfo["ended"]>;
	className?: string;
}) {
	const { state, at, by } = props.ended;
	const merged = state === "MERGED";
	const word = merged ? "Merged" : "Closed";
	const tone = merged ? "border-done text-done" : "border-bad text-bad";
	const Icon = merged ? GitMergeIcon : GitPullRequestClosedIcon;
	return (
		<section
			aria-label={`PR ${word.toLowerCase()}`}
			data-testid="pr-ended-banner"
			data-state={state}
			className={`flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border-2 bg-surface px-3 py-3 sm:px-4 ${tone} ${props.className ?? ""}`}
		>
			<Icon size={24} aria-hidden className="shrink-0" />
			<span className="text-lg font-bold">{word}</span>
			{(by || at) && (
				<span className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-sm text-muted">
					{by && (
						<span className="min-w-0 [overflow-wrap:anywhere]">
							by{" "}
							<span
								data-testid="pr-ended-by"
								className="font-semibold text-ink"
							>
								{by}
							</span>
						</span>
					)}
					{at && <RelativeTime iso={at} />}
				</span>
			)}
		</section>
	);
}
