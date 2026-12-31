import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { VerdictFacts } from "../../shared/types";
import {
	MERGE_COMPUTING_MS,
	MERGE_COMPUTING_TRIES,
	mergeQuery,
	verdictOutdated,
	verdictQuery,
} from "../api";
import { useThreadWrites } from "../threads/threadWrites";

/**
 * GitHub's verdict facts, kept in step with the merge facts (CAR-573).
 * The merge facts are read again on focus, every 5 minutes, after a
 * resolve and while GitHub works out whether it can merge. When a later
 * one says another merge state, review decision, draft, head or number of
 * checks in a state, the verdict facts are old: read again, once per merge
 * read, their merge state unknown until they are back.
 */
export function useVerdictFacts(enabled = true): {
	/** The facts to show; undefined while none were read. */
	facts: VerdictFacts | undefined;
	/** GitHub's merge state is on its way: a new read, or GitHub computing. */
	checking: boolean;
	/** A resolve, or the merge read after a write, is on its way. */
	settling: boolean;
	error: Error | null;
	isPending: boolean;
} {
	const client = useQueryClient();
	const { data, error, isPending, isFetching } = useQuery({
		...verdictQuery,
		enabled,
	});
	const merge = useQuery({ ...mergeQuery, enabled: false });
	const facts = merge.data;
	const outdated = verdictOutdated(data, facts);

	/** The merge read the verdict facts were last asked again for. */
	const [askedFor, setAskedFor] = useState<string>();
	const readAt = facts?.readAt;
	const ask = enabled && outdated && askedFor !== readAt;
	useEffect(() => {
		if (!ask) return;
		setAskedFor(readAt);
		void client.invalidateQueries({ queryKey: verdictQuery.queryKey });
	}, [client, ask, readAt]);
	const reading = outdated && !error && (ask || isFetching);

	// The verdict read says UNKNOWN though the merge read had settled (the
	// base moved in between): the merge facts are asked again, at once and
	// then at their computing pace, a few times (GitHub may never settle).
	const unknown = data?.mergeStateStatus === "UNKNOWN";
	const [tries, setTries] = useState(0);
	const stuck =
		enabled &&
		unknown &&
		!reading &&
		!!(facts?.signal || facts?.error) &&
		!facts.computing &&
		tries < MERGE_COMPUTING_TRIES;
	const askMerge = stuck && !merge.isFetching;
	useEffect(() => {
		if (!unknown) setTries(0);
	}, [unknown]);
	useEffect(() => {
		if (!askMerge) return;
		const timer = setTimeout(
			() => {
				setTries(tries + 1);
				void client.invalidateQueries({ queryKey: mergeQuery.queryKey });
			},
			tries === 0 ? 0 : MERGE_COMPUTING_MS,
		);
		return () => clearTimeout(timer);
	}, [client, askMerge, tries]);

	const writes = useThreadWrites();
	const resolving = [...writes.threads.values()].some(
		(t) =>
			t.resolved !== undefined &&
			!t.refused.some((f) => f.resolved !== undefined && !f.retrying),
	);
	// `isStale` and `isFetching` are read for their renders: an invalidated
	// query is stale until its read lands.
	const rereading =
		(merge.isStale || merge.isFetching) &&
		!merge.isError &&
		client.getQueryState(mergeQuery.queryKey)?.isInvalidated === true;
	return {
		facts: data && reading ? { ...data, mergeStateStatus: "UNKNOWN" } : data,
		checking:
			reading ||
			(unknown &&
				(stuck ||
					(facts ? facts.computing : !merge.isError) ||
					merge.isFetching)),
		settling: resolving || rereading,
		error,
		isPending,
	};
}
