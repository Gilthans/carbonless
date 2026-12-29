import { type UseQueryResult, useQuery } from "@tanstack/react-query";
import type { PrOverview } from "../../shared/types";
import {
	OVERVIEW_FRESH_MS,
	overviewAge,
	overviewQuery,
	revalidateOverviewQuery,
} from "../api";

/**
 * The PR as GitHub has it, for the Overview and Details (one read, however
 * many of them are mounted).
 */
export function useOverview(): {
	overview: UseQueryResult<PrOverview>;
	/** The overview shown couldn't be brought up to date. */
	updateError: Error | null;
} {
	const overview = useQuery(overviewQuery);
	const data = overview.data;
	// The server keeps its last read: an old one shows at once and is read
	// again meanwhile (the header's Refresh spins). Not as of a cutoff,
	// where nothing changes. The age is by the server's clock.
	const stale = !!data && !data.asOf && overviewAge(data) > OVERVIEW_FRESH_MS;
	const revalidate = useQuery({
		...revalidateOverviewQuery(data?.fetchedAt ?? "", OVERVIEW_FRESH_MS),
		enabled: stale,
	});
	return {
		overview,
		updateError: revalidate.isError ? revalidate.error : null,
	};
}
