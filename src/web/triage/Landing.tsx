import { useQuery } from "@tanstack/react-query";
import { useMatch, useRouter, useSearch } from "@tanstack/react-router";
import { type ReactNode, useLayoutEffect } from "react";
import { landingQuery, triageQuery } from "../api";
import { PageLoading } from "../pages";
import { useReviewId } from "../reviewId";

const PAGE = {
	overview: "/r/$id/overview",
	files: "/r/$id/files",
	details: "/r/$id/details",
} as const;

const noSlash = (path: string) => path.replace(/\/$/, "");

/**
 * `/r/<id>`, the review's own address (CAR-604): goes on to the tab a
 * triage read here says, else landingQuery's, which never waits for the
 * review to open; the Overview when it can't be read. An old thread link (`?thread=`, from when
 * the threads were here) goes to its card on Details. The entry is
 * replaced, so Back leaves the review.
 */
export function Landing(): ReactNode {
	const id = useReviewId();
	const router = useRouter();
	const here = useMatch({ from: "/r/$id/", select: (m) => m.pathname });
	const search = useSearch({ from: "/r/$id/" });
	const linked = search.thread !== undefined;
	// Not asked for here: the page it goes on to asks, if it shows it.
	const read = useQuery({ ...triageQuery, enabled: false }).data?.landing;
	const asked = useQuery({
		...landingQuery,
		enabled: !linked && read === undefined,
	});
	const landing = linked
		? "details"
		: (read ?? asked.data ?? (asked.isPending ? null : "overview"));
	useLayoutEffect(() => {
		if (!landing) return;
		// The reviewer opened a tab meanwhile: the address moves at once, this
		// page goes a moment later. Their tab stays.
		if (noSlash(router.history.location.pathname) !== noSlash(here)) return;
		void router.navigate({
			to: PAGE[landing],
			params: { id },
			search: linked ? search : {},
			replace: true,
		});
	}, [landing, linked, search, here, id, router]);
	// Also as it leaves, until the page takes its place: never blank.
	return <PageLoading />;
}
