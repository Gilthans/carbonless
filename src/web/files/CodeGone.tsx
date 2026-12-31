import { LinkExternalIcon } from "@primer/octicons-react";
import { useRouterState } from "@tanstack/react-router";
import { githubPermalink } from "../../shared/codeRef";
import { isSafePath } from "../../shared/repoPath";
import type { SessionInfo } from "../../shared/types";
import { ApiError } from "../api";
import { parseFilesSearch } from "./landing";

/** Whether a review's read failed because GitHub no longer has its commit. */
export const isCommitGone = (error: Error | null): boolean =>
	error instanceof ApiError &&
	(error.body as { code?: unknown } | null)?.code === "commit-gone";

/** A path GitHub's link can hold: no climb out of the repo, nothing it can't encode. */
const linkable = (path: string | undefined): path is string => {
	if (path === undefined || !isSafePath(path)) return false;
	if (path.split("/").includes(".")) return false;
	try {
		encodeURIComponent(path);
		return true;
	} catch {
		return false;
	}
};

/**
 * A comparison whose commit GitHub no longer has (CAR-267): crb says so,
 * and never shows other code in its place. GitHub's own link to the lines
 * asked for may still find them (it keeps some commits it won't serve).
 */
export function CodeGone(props: { pr: SessionInfo["pr"]; commit: string }) {
	const { pr, commit } = props;
	const { path, line, end, side, base } = parseFilesSearch(
		useRouterState({ select: (s) => s.location.search }) as Record<
			string,
			unknown
		>,
	);
	// The page's address is anyone's: only a path of a tree goes in the link.
	const href = linkable(path)
		? githubPermalink({
				owner: pr.owner,
				repo: pr.repo,
				number: pr.number,
				commit,
				path,
				start: line ?? 1,
				end: end ?? line ?? 1,
				side: side === "LEFT" && base ? "LEFT" : "RIGHT",
				...(base ? { base } : {}),
			})
		: `https://github.com/${pr.owner}/${pr.repo}/commit/${commit}`;
	return (
		<div
			role="alert"
			data-testid="code-gone"
			className="flex w-fit max-w-full flex-wrap items-center gap-x-3 rounded-md border border-line bg-band px-3 py-1 text-sm text-ink"
		>
			<span>This code is no longer available</span>
			<a
				href={href}
				target="_blank"
				rel="noopener noreferrer"
				className="inline-flex min-h-10 items-center gap-1 rounded-sm text-link hover:underline focus-visible:outline-2 focus-visible:outline-accent"
			>
				Try on GitHub
				<LinkExternalIcon size={12} aria-hidden />
			</a>
		</div>
	);
}
