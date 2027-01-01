import type { ReactNode } from "react";
import { SkeletonBar } from "../Spinner";
import { Panel } from "./parts";

/**
 * In NotTriaged's place, at its size, while whether the PR is triaged isn't
 * known (CAR-604): the triage is being read, or a preset that may bring one
 * is being applied.
 */
export function TriageLoading(): ReactNode {
	return (
		<Panel busy>
			<p className="sr-only">Loading the triage</p>
			<div className="flex h-8 w-full items-center justify-center">
				<SkeletonBar className="w-56" />
			</div>
			<div className="flex h-12 w-full items-center justify-center">
				<SkeletonBar className="w-28" />
			</div>
		</Panel>
	);
}
