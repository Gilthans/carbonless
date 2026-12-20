/**
 * A chapter page's foot (CAR-537, spec "A chapter's page", mockups section
 * 1): "Next: 2 …" for the next page with something unread, beside "All
 * chapters" (the list); with nothing unread in the PR, Final Verdict.
 * Finishing the last file brings it into view under the pointer, so a
 * click before `ignoreClicksUntil` (`performance.now()`) is the double
 * click's second half and is ignored, as the verdict's is.
 */
import { ArrowLeftIcon, ArrowRightIcon } from "@primer/octicons-react";

/** The next page with something unread, as the foot names it. */
export interface FootNext {
	/** A chapter's number; none for Housekeeping and Unplaced. */
	number?: string;
	title: string;
	/** Its progress in words ("40% reviewed"). */
	words: string;
}

export function ChapterFoot(props: {
	/** Null: nothing is unread in the PR, the foot points to Final Verdict. */
	next: FootNext | null;
	/** Opens `next`'s page, or Final Verdict when `next` is null. */
	onNext: () => void;
	/** Opens the chapter list. */
	onList: () => void;
	ignoreClicksUntil?: number;
}) {
	const early = () => performance.now() < (props.ignoreClicksUntil ?? 0);
	const { next } = props;
	const label = next
		? `${next.number ? `${next.number} ` : ""}${next.title}`
		: "Final Verdict";
	return (
		<nav
			aria-label="Chapter foot"
			data-testid="chapter-foot"
			data-clicks-from={
				props.ignoreClicksUntil === undefined
					? undefined
					: Math.ceil(props.ignoreClicksUntil)
			}
			className="mt-4 flex flex-wrap items-center gap-2 border-t border-line pt-3"
		>
			<button
				type="button"
				onClick={() => {
					if (!early()) props.onList();
				}}
				className="flex h-10 items-center gap-1 rounded-md px-2 text-sm text-link hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
			>
				<ArrowLeftIcon size={14} aria-hidden />
				All chapters
			</button>
			<span className="flex-1" />
			<button
				type="button"
				data-testid="chapter-foot-next"
				aria-label={next ? `Next: ${label}, ${next.words}` : "Final Verdict"}
				onClick={() => {
					if (!early()) props.onNext();
				}}
				className="flex h-10 min-w-0 items-center gap-2 rounded-lg bg-gradient-to-r from-cta-from to-cta-to px-3 text-sm font-medium text-ink focus-visible:outline-2 focus-visible:outline-accent"
			>
				<span className="min-w-0 truncate">
					{next ? (
						<>
							Next: {next.number && <>{next.number} · </>}
							{next.title}
						</>
					) : (
						"Final Verdict"
					)}
				</span>
				<ArrowRightIcon size={14} aria-hidden className="shrink-0" />
			</button>
		</nav>
	);
}
