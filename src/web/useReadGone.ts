import { useQuery } from "@tanstack/react-query";
import { overviewQuery, readGone } from "./api";

/**
 * The error a query of read `readId` shows. A read gone (410) shows none
 * while it is being replaced: the overview is read again (the query asked
 * for it) or has brought a newer read, which the query follows. Once that
 * re-read failed, or brought no newer read, the overview's failure (else
 * the 410) shows, distinct from loading (principle 8, CAR-446). Any other
 * error shows as it is.
 */
export function useShownError(
	error: Error | null,
	readId: string | undefined,
): Error | null {
	const overview = useQuery({
		...overviewQuery,
		notifyOnChangeProps: ["data", "error", "isFetching"],
	});
	if (!readGone(error)) return error;
	if (overview.isFetching) return null;
	if (overview.data && overview.data.readId !== readId) return null;
	return overview.error ?? error;
}
