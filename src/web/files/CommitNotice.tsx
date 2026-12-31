import { AlertIcon, CheckIcon } from "@primer/octicons-react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type {
	CommitStanding,
	ReviewView,
	SessionInfo,
} from "../../shared/types";
import { commitQuery } from "../api";
import { Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";

/**
 * Whether the commit viewed is one of the PR's: as the view said, then as
 * the server knows since, asked again while it can't tell.
 */
export function useCommitStanding(
	view: ReviewView | undefined,
): CommitStanding | undefined {
	const said = view?.commit;
	const later = useQuery({
		...commitQuery(said?.oid ?? ""),
		enabled: said !== undefined && said.of !== true,
	}).data;
	return later && later.oid === said?.oid ? later : said;
}

/**
 * The commit viewed isn't one of the PR's, or crb couldn't tell (CAR-267:
 * a link can name any commit). It comes with the view itself, so it is
 * said before anything can be marked: the first mark would start a patch
 * set of this PR on that commit. While crb still checks, only that. One
 * that turns out to be the PR's says so in the same place: the page never
 * moves under the reader.
 */
export function CommitNotice(props: {
	pr: SessionInfo["pr"];
	commit: CommitStanding | undefined;
}) {
	const { pr, commit } = props;
	const [told, setTold] = useState<string | null>(null);
	const doubted = commit !== undefined && commit.of !== true;
	const id = commit?.oid ?? null;
	useEffect(() => {
		if (doubted) setTold(id);
	}, [doubted, id]);
	if (!commit || (!doubted && told !== commit.oid)) return null;
	const oid = commit.oid.slice(0, 7);
	const state =
		commit.of === true
			? "known"
			: commit.of === false
				? "foreign"
				: commit.pending
					? "checking"
					: "unknown";
	const calm = state === "known" || state === "checking";
	return (
		<Tooltip
			content={
				calm
					? `Whether ${oid} is one of #${pr.number}'s commits`
					: `Marks here start a patch set of #${pr.number} on this commit`
			}
		>
			{(trigger) => (
				<p
					{...trigger}
					role={calm ? "status" : "alert"}
					data-testid="commit-notice"
					data-state={state}
					// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
					tabIndex={0}
					className={`mt-3 flex min-h-10 items-center gap-2 rounded-md border px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-accent ${
						calm
							? "border-line bg-band text-muted"
							: "border-warn/30 bg-warn/10 text-ink"
					}`}
				>
					{state === "checking" ? (
						<Spinner label={`Checking ${oid}`} size={16} />
					) : state === "known" ? (
						<CheckIcon aria-hidden className="shrink-0 text-ok" />
					) : (
						<AlertIcon aria-hidden className="shrink-0 text-warn" />
					)}
					<span className="min-w-0">
						{state === "checking"
							? `Checking ${oid}`
							: state === "known"
								? `${oid} is a commit of #${pr.number}`
								: state === "foreign"
									? `${oid} isn't a commit of #${pr.number}`
									: `Couldn't check that ${oid} is a commit of #${pr.number}`}
					</span>
				</p>
			)}
		</Tooltip>
	);
}
