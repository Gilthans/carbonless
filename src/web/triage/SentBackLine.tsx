import { ReplyIcon } from "@primer/octicons-react";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { TriageView } from "../../shared/triage";
import { overviewQuery } from "../api";
import { RelativeTime } from "../RelativeTime";
import { safeHref } from "../ui";
import { postStands } from "../verdict/standing";

/** That the reviewer sent this push back (CAR-604, call 4), with the review on GitHub; nothing once the PR moved on, or they said or chose something else. */
export function SentBackLine({ view }: { view: TriageView }): ReactNode {
	const { path, sentBack } = view;
	const overview = useQuery({ ...overviewQuery, enabled: false }).data;
	if (path?.path !== "send-back" || path.post?.state !== "posted") return null;
	// Another verdict since took its place.
	if (sentBack || !postStands(path, overview)) return null;
	const url = safeHref(path.post.url);
	return (
		<p
			data-testid="sent-back"
			className="flex min-h-10 flex-wrap items-center gap-x-2 rounded-lg border border-line bg-surface px-4 text-sm text-muted"
		>
			<ReplyIcon size={16} aria-hidden className="shrink-0 text-ink-soft" />
			<b className="font-semibold text-ink">Sent back</b>
			<RelativeTime iso={path.at} />
			{url && (
				<a
					href={url}
					target="_blank"
					rel="noreferrer"
					className="inline-flex min-h-10 items-center text-link underline focus-visible:outline-2 focus-visible:outline-accent"
				>
					View on GitHub
				</a>
			)}
		</p>
	);
}
