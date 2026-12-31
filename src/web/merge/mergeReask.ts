import type { UseQueryResult } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import type { MergeFacts } from "../../shared/merge";

/** What mergeFailedEarly reads of the merge query. */
export interface MergeReadState {
	isError: boolean;
	errorUpdatedAt: number;
	data?: Pick<MergeFacts, "error">;
	dataUpdatedAt: number;
}

/**
 * Whether the merge read's last answer was a failure that came before
 * the session's first answer (`sessionFirstAt`; 0: none yet), so it is
 * asked again once the session is in (CAR-594): the open it waited on
 * failed, then was retried. Either form of failure: an HTTP error, or a
 * reopening review's answer that carries `error` (reopenReads.ts). Only
 * the session's first answer counts: a read asked again answers after
 * it (once), and later session writes (the head check's, a Refresh)
 * never ask again.
 */
export function mergeFailedEarly(
	merge: MergeReadState,
	sessionFirstAt: number,
): boolean {
	if (sessionFirstAt === 0) return false;
	if (merge.isError) return merge.errorUpdatedAt < sessionFirstAt;
	return (
		merge.data?.error !== undefined &&
		merge.data.error !== "" &&
		merge.dataUpdatedAt < sessionFirstAt
	);
}

/**
 * Asks the merge read again, once, when it failed before the session's
 * first answer (mergeFailedEarly).
 */
export function useMergeReask(
	session: Pick<UseQueryResult, "isSuccess" | "dataUpdatedAt">,
	merge: MergeReadState & Pick<UseQueryResult, "refetch">,
) {
	const sessionFirstAt = useRef(0);
	if (session.isSuccess && sessionFirstAt.current === 0) {
		sessionFirstAt.current = session.dataUpdatedAt;
	}
	const failedEarly = mergeFailedEarly(merge, sessionFirstAt.current);
	const refetch = merge.refetch;
	useEffect(() => {
		// Joins an ask already out (a page opening asks too).
		if (failedEarly) void refetch({ cancelRefetch: false });
	}, [failedEarly, refetch]);
}
