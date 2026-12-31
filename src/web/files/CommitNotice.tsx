import { AlertIcon } from "@primer/octicons-react";
import type { ReviewView, SessionInfo } from "../../shared/types";
import { Tooltip } from "../Tooltip";

/**
 * The commit viewed isn't one of the PR's, or crb couldn't tell (CAR-267:
 * a link can name any commit). It comes with the view itself, so it is
 * said before anything can be marked: the first mark would start a patch
 * set of this PR on that commit.
 */
export function CommitNotice(props: {
	pr: SessionInfo["pr"];
	commit: ReviewView["commit"];
}) {
	const { pr, commit } = props;
	if (!commit || commit.of === true) return null;
	const oid = commit.oid.slice(0, 7);
	return (
		<Tooltip
			content={`Marks here start a patch set of #${pr.number} on this commit`}
		>
			{(trigger) => (
				<p
					{...trigger}
					role="alert"
					data-testid="commit-notice"
					// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
					tabIndex={0}
					className="mt-3 flex min-h-10 items-center gap-2 rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-sm text-ink focus-visible:outline-2 focus-visible:outline-accent"
				>
					<AlertIcon aria-hidden className="shrink-0 text-warn" />
					<span className="min-w-0">
						{commit.of === false
							? `${oid} isn't a commit of #${pr.number}`
							: `Couldn't check that ${oid} is a commit of #${pr.number}`}
					</span>
				</p>
			)}
		</Tooltip>
	);
}
