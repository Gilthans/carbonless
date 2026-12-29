import { ZapIcon } from "@primer/octicons-react";
import {
	type QueryClient,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { ApiError, recordPath, sessionQuery, triageQuery } from "../api";
import { useReviewId } from "../reviewId";
import { ErrorToast } from "../Toasts";
import { ErrorMessage } from "../ui";
import { SizeLine, useSize } from "./SizeLine";

/**
 * Records that the reviewer took the PR on as a quick review. Nothing where
 * the review can't write: as of a cutoff, as another viewer or an earlier
 * review (its landing is Details), or pinned on a head.
 *
 * Files changed opens without waiting for it, so the landing is kept as
 * Files changed from the start. A failed write may have landed all the
 * same (its answer lost): the landing is then read again, never guessed.
 */
async function recordQuick(client: QueryClient): Promise<void> {
	const session = await client.ensureQueryData(sessionQuery).catch(() => null);
	// No session: no head to record on, and the page's header says why.
	if (!session || session.pinnedHead !== null || session.asOf !== null) return;
	const triage = await client.ensureQueryData(triageQuery).catch(() => null);
	if (triage?.landing === "details") return;
	client.setQueryData(triageQuery.queryKey, {
		landing: "files",
		path: triage?.path ?? null,
	});
	try {
		await recordPath(client, { head: session.snapshotHead, path: "quick" });
	} catch (error) {
		void client.resetQueries({ queryKey: triageQuery.queryKey });
		// It can't write after all, which the failed landing read didn't say.
		if (!noTriage(error)) throw error;
	}
}

/** The server's refusal of a write to a review with no triage. */
const noTriage = (error: unknown) =>
	error instanceof ApiError &&
	(error.body as { code?: unknown } | null)?.code === "no-triage";

/** Quick Review: opens Files changed, where the review opens from then on. */
export function QuickReview(): ReactNode {
	const id = useReviewId();
	const client = useQueryClient();
	const { size, error } = useSize();
	// Read ahead of the click, which needs to know whether it may record.
	useQuery(triageQuery);
	const record = useMutation({ mutationFn: () => recordQuick(client) });
	return (
		<div className="space-y-3">
			<Link
				to="/r/$id/files"
				params={{ id }}
				onClick={() => record.mutate()}
				// A middle click opens it in a new tab, as Ctrl-click does.
				onAuxClick={(e) => {
					if (e.button === 1) record.mutate();
				}}
				className="flex min-h-16 w-full items-center gap-3 rounded-xl border border-line-strong bg-surface px-4 py-2.5 text-ink transition-colors hover:bg-overlay focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent motion-reduce:transition-none sm:w-64"
			>
				<ZapIcon size={20} aria-hidden className="shrink-0 text-ink-soft" />
				<span className="flex min-w-0 flex-col">
					<span className="font-semibold">Quick Review</span>{" "}
					{(size || !error) && (
						<span className="text-muted">
							<SizeLine size={size} />
						</span>
					)}
				</span>
			</Link>
			{error && <ErrorMessage error={error} onCanvas />}
			{record.error && (
				<ErrorToast
					testId="quick-review-failed"
					text={`Quick Review wasn't saved: ${record.error.message}`}
					onDismiss={record.reset}
				/>
			)}
		</div>
	);
}
