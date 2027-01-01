import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { overviewQuery, sessionQuery } from "../api";
import { SkeletonBar } from "../Spinner";

/** The panel's place in a review that has no triage. */
const LINE =
	"flex min-h-10 items-center justify-center rounded-lg bg-canvas px-4 text-center text-sm text-muted";

/** Why there is no analysis here: the review is as of a past moment, an earlier one, or another reviewer's view (CAR-604). */
export function NoTriage(): ReactNode {
	const overview = useQuery({ ...overviewQuery, enabled: false });
	const session = useQuery({ ...sessionQuery, enabled: false }).data;
	const writes = overview.data?.writes;
	if (session?.asOf || writes === "as-of" || writes === "old-review") {
		return <p className={LINE}>No analysis for an earlier moment</p>;
	}
	if (writes === "viewer") {
		return <p className={LINE}>No analysis for another reviewer's view</p>;
	}
	if (overview.isPending) {
		return (
			<div aria-busy="true" className={LINE}>
				<span className="sr-only">Loading the triage</span>
				<SkeletonBar className="w-56" />
			</div>
		);
	}
	return null;
}
