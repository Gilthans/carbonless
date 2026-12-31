import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useMemo } from "react";
import { asksBody, linksToFiles } from "../../shared/asksBody";
import { sessionQuery, triageFilesQuery } from "../api";
import { CommentHtml } from "../CommentPreview";
import { SkeletonBar } from "../Spinner";
import { ErrorWithRetry } from "../ui";

/**
 * The asks as the review they post as (CAR-604): the very text GitHub gets
 * on `head`. An ask that links to `path:line` waits for which files the PR
 * has there, so no link is shown that posts as plain text, or the other way.
 */
export function AsksPreview(props: {
	asks: readonly { text: string }[];
	/** The triage's head, which a press posts on. */
	head: string | undefined;
}): ReactNode {
	const { asks, head } = props;
	const pr = useQuery({ ...sessionQuery, enabled: false }).data?.pr;
	const needs = linksToFiles(asks);
	const { data, error, isFetching, refetch } = useQuery({
		...triageFilesQuery(head ?? ""),
		enabled: needs && head !== undefined,
	});
	const files = useMemo(() => new Set(data?.files), [data]);
	const waits = needs && !data;
	const failed = waits && !isFetching ? error : null;
	return (
		<div
			data-testid="asks-preview"
			aria-busy={(waits && !failed) || undefined}
			className="min-w-0 px-3 py-2.5"
		>
			{!waits ? (
				<CommentHtml
					text={asksBody(
						asks,
						pr && head ? { ...pr, commit: head, files } : null,
					)}
				/>
			) : failed ? (
				<ErrorWithRetry error={failed} onRetry={() => void refetch()} />
			) : (
				<div className="space-y-2.5 py-1">
					<p className="sr-only">Loading the preview</p>
					{asks.map(({ text }, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: bars with nothing of their own.
						<SkeletonBar key={i} className={text.length > 40 ? "" : "w-1/2"} />
					))}
				</div>
			)}
		</div>
	);
}
