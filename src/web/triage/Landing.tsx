import { useQuery } from "@tanstack/react-query";
import { Navigate, useSearch } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { triageQuery } from "../api";
import { PageLoading } from "../pages";
import { useReviewId } from "../reviewId";

const PAGE = {
	overview: "/r/$id/overview",
	files: "/r/$id/files",
	details: "/r/$id/details",
} as const;

/**
 * `/r/<id>`, the review's own address (CAR-604): goes on to the tab the
 * triage says, the Overview when it can't be read. An old thread link
 * (`?thread=`, from when the threads were here) goes to its card on
 * Details. The entry is replaced, so Back leaves the review.
 */
export function Landing(): ReactNode {
	const params = { id: useReviewId() };
	const search = useSearch({ from: "/r/$id/" });
	const linked = search.thread !== undefined;
	const triage = useQuery({ ...triageQuery, enabled: !linked });
	const landing = linked ? "details" : (triage.data?.landing ?? "overview");
	return (
		<>
			{/* Also as it leaves, until the page takes its place: never blank. */}
			<PageLoading />
			{(linked || !triage.isPending) && (
				<Navigate
					to={PAGE[landing]}
					params={params}
					search={linked ? search : {}}
					replace
				/>
			)}
		</>
	);
}
