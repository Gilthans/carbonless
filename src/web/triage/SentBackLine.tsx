import { ReplyIcon } from "@primer/octicons-react";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { TriageView } from "../../shared/triage";
import { overviewQuery } from "../api";
import { RelativeTime } from "../RelativeTime";
import { SkeletonBar } from "../Spinner";
import { safeHref } from "../ui";
import { postStands } from "../verdict/standing";

/** As tall loading as loaded: the link's 40px and the border. */
const LINE =
	"flex min-h-10.5 flex-wrap items-center gap-x-2 rounded-lg border border-line bg-surface px-4 text-sm text-muted";

/**
 * That the reviewer sent this push back (CAR-604, call 4), with the review on
 * GitHub where there is one (a preset's Send Back posted none); nothing once
 * the PR moved on (SinceSentBack then), or they said or chose something else.
 */
export function SentBackLine({ view }: { view: TriageView }): ReactNode {
	const { path, sentBack } = view;
	const { data: overview, isPending } = useQuery({
		...overviewQuery,
		enabled: false,
	});
	if (path?.path !== "send-back") return null;
	if (path.post && path.post.state !== "posted") return null;
	if (sentBack) return null;
	if (isPending) {
		// Whether another verdict took its place isn't known yet: its slot.
		return (
			<div aria-busy="true" className={LINE}>
				<span className="sr-only">Loading what you sent back</span>
				<SkeletonBar className="w-40" />
			</div>
		);
	}
	if (!postStands(path, overview)) return null;
	const url = safeHref(path.post?.url);
	return (
		<p data-testid="sent-back" className={LINE}>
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
