import type { ReactNode } from "react";
import { SkeletonBar } from "../Spinner";
import { CARD, SECTION_LABEL, TILES } from "./Dimensions";

/** The default dimensions: as many tiles as an analysis most likely has. */
const TILE_COUNT = 5;

/** Where the summary and the dimensions will be, while the agent analyzes (CAR-604). */
export function AnalysisSkeleton(): ReactNode {
	return (
		<div data-testid="analysis-skeleton" className="space-y-4">
			<div className={`${CARD} space-y-3 py-4`}>
				<SkeletonBar className="w-11/12" />
				<SkeletonBar className="w-3/4" />
				<SkeletonBar className="w-2/5" />
			</div>
			<div className={`${CARD} @container`}>
				<p className={`mb-2 ${SECTION_LABEL}`}>Dimensions</p>
				<div className={TILES}>
					{Array.from({ length: TILE_COUNT }, (_, i) => (
						<div
							// biome-ignore lint/suspicious/noArrayIndexKey: alike, and never reordered.
							key={i}
							aria-hidden
							className="skeleton-sweep aspect-square rounded-lg border border-t-4 border-line border-t-overlay bg-raised"
						/>
					))}
				</div>
			</div>
			<div className="@container">
				<div className="grid grid-cols-1 gap-4 @2xl:grid-cols-2">
					{["Valuable", "Safe"].map((label) => (
						<div key={label} className={`${CARD} space-y-3`}>
							<p className={SECTION_LABEL}>{label}</p>
							<SkeletonBar className="w-11/12" />
							<SkeletonBar className="w-2/3" />
						</div>
					))}
				</div>
			</div>
		</div>
	);
}
