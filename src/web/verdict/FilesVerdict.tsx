import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { ReviewThread } from "../../shared/types";
import { overviewQuery, sessionQuery } from "../api";
import { SkeletonBar, Spinner } from "../Spinner";
import { mergeView } from "./blockers";
import { useMergedOverview } from "./mergedOverview";
import { useVerdictFacts } from "./useVerdictFacts";
import { VerdictCard } from "./VerdictCard";

/**
 * The verdict card after the last file in Files changed, with a link to
 * the blockers instead of their list. GitHub's merge facts (for "Blockers:
 * N" and the reviewer's verdict's commit) are read only once the page's
 * first open has settled (`settled`: its files and threads are in) and the
 * card is on screen, never competing with the first open's reads; until
 * then it says "Blockers" and shows the overview's verdict.
 */
export function FilesVerdict(props: {
	threads: readonly ReviewThread[] | undefined;
	settled: boolean;
	/** VerdictCard's: clicks before this `performance.now()` are ignored. */
	ignoreClicksUntil?: number;
}) {
	const sessionRead = useQuery({ ...sessionQuery, enabled: false });
	const overviewRead = useQuery({ ...overviewQuery, enabled: false });
	const session = sessionRead.data;
	// Merged at once from the merge's answer (CAR-572).
	const overview = useMergedOverview(overviewRead.data);
	// A read that failed is no read on its way: nothing then, as before
	// the frame (the session's error and Retry are the header's), never a
	// spinner for good (CAR-600).
	const failed =
		(!session && sessionRead.isError) || (!overview && overviewRead.isError);
	const box = useRef<HTMLDivElement>(null);
	const [near, setNear] = useState(false);
	const { settled } = props;
	useEffect(() => {
		const el = box.current;
		if (
			near ||
			!settled ||
			!el ||
			typeof IntersectionObserver === "undefined"
		) {
			return;
		}
		const observer = new IntersectionObserver((entries) => {
			if (entries.some((e) => e.isIntersecting)) setNear(true);
		});
		observer.observe(el);
		return () => observer.disconnect();
	}, [near, settled]);
	const { facts, checking, settling } = useVerdictFacts(near);
	const count =
		facts && overview && session
			? mergeView({
					facts,
					overview,
					threads: props.threads,
					viewer: session.viewer,
					checking,
					settling,
				}).count
			: null;
	return (
		<div ref={box} id="files-verdict">
			{overview && session ? (
				<VerdictCard
					place="files"
					facts={facts}
					overview={overview}
					session={session}
					threads={props.threads}
					blockers={overview.state === "OPEN" ? count : 0}
					ignoreClicksUntil={props.ignoreClicksUntil}
				/>
			) : failed ? null : (
				<VerdictCardLoading
					ended={
						overview ? overview.state !== "OPEN" : session?.ended !== undefined
					}
				/>
			)}
		</div>
	);
}

/**
 * The card's frame while the PR's overview or session loads (CAR-600):
 * the card as most reviewers see it (the title and its subtitle's row,
 * the counts' line, the Next line unless the PR has ended, Include a
 * message, the three buttons), so its coming moves little under it, and
 * a short page's footer doesn't come up only to drop away.
 */
function VerdictCardLoading(props: {
	/** Merged or closed: the card has no Next line. */
	ended: boolean;
}) {
	return (
		<section
			aria-label="Final verdict"
			aria-busy="true"
			data-testid="verdict-card-loading"
			className="mx-auto mt-6 max-w-3xl space-y-3 rounded-xl border border-line-strong bg-surface p-4"
		>
			<div className="-mx-4 -mt-4 rounded-t-xl border-b border-line bg-raised px-4 py-3">
				<div className="flex h-[1.21875rem] items-center justify-center text-[0.8125rem]">
					<SkeletonBar className="w-28" />
				</div>
				<div className="mt-1 flex min-h-10 items-center justify-center">
					<Spinner label="Loading the verdict" size={16} />
				</div>
			</div>
			<div aria-hidden className="flex h-4 items-center">
				<SkeletonBar className="h-2.5 w-48" />
			</div>
			{!props.ended && (
				<div aria-hidden className="flex min-h-10 items-center gap-1.5">
					<SkeletonBar className="w-10" />
					<SkeletonBar className="h-8 w-24 rounded-full" />
				</div>
			)}
			<div aria-hidden className="flex min-h-10 items-center gap-2.5">
				<SkeletonBar className="h-4.5 w-4.5" />
				<SkeletonBar className="w-28" />
			</div>
			<div aria-hidden className="grid grid-cols-3 gap-2 sm:flex sm:flex-wrap">
				{[0, 1, 2].map((i) => (
					<div
						key={i}
						className="min-h-14 rounded-lg border border-line sm:min-h-11 sm:w-32"
					/>
				))}
			</div>
		</section>
	);
}
