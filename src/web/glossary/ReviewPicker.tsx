/**
 * "Use in another review…" (CAR-377): the reviewer's started reviews, from
 * Home's own queries (the view's started repos, each repo's rows), open
 * PRs first, from every repo, with a search over repo, number and title.
 * Picking one adds the book to that review; nothing is copied. Skeleton
 * rows while any repo is still on its way, never "No reviews" before the
 * answers (principle 8).
 */
import { AlertIcon } from "@primer/octicons-react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { HomeRow, RowReview } from "../../shared/home";
import { boundReviewId } from "../api";
import { homeQuery, repoQuery } from "../home/homeApi";
import { Spinner } from "../Spinner";
import {
	PICK_ROW,
	PICKER_SEARCH_AT,
	PickerSearch,
	PickerShell,
} from "./BookPicker";
import { SkeletonRows } from "./panes/parts";

export interface ReviewChoice {
	review: RowReview;
	row: HomeRow;
}

/** Open PRs first, then newest activity; one choice per started review. */
export function reviewChoices(
	rows: readonly HomeRow[],
	exclude: string | null,
): ReviewChoice[] {
	const out: ReviewChoice[] = [];
	for (const row of rows)
		for (const review of row.reviews)
			if (review.id !== exclude) out.push({ review, row });
	const open = (c: ReviewChoice) => (c.row.state === "OPEN" ? 0 : 1);
	return out.sort(
		(a, b) =>
			open(a) - open(b) ||
			b.review.lastActedAt.localeCompare(a.review.lastActedAt),
	);
}

/** Whether `query` (lowercased words) is in the choice's repo, number or title. */
export function choiceMatches(c: ReviewChoice, query: string): boolean {
	const q = query.trim().toLowerCase();
	if (!q) return true;
	const text =
		`${c.row.owner}/${c.row.repo} #${c.row.number} ${c.row.title}`.toLowerCase();
	return q.split(/\s+/).every((w) => text.includes(w));
}

export function ReviewPicker(props: {
	title: string;
	onPick: (review: string) => void;
	onClose: () => void;
	busy?: boolean;
	children?: React.ReactNode;
}) {
	const home = useQuery(homeQuery);
	const repos = home.data?.startedRepos ?? [];
	const minutes = home.data?.refreshMinutes ?? 5;
	const reads = useQueries({
		queries: repos.map((name) => repoQuery(name, minutes)),
	});
	const [query, setQuery] = useState("");
	const rows = reads.flatMap((r) => r.data?.rows ?? []);
	const choices = reviewChoices(rows, boundReviewId());
	const shown = choices.filter((c) => choiceMatches(c, query));
	// A repo whose read failed: its reviews are unknown, not none.
	const failed = reads.filter(
		(r) => r.isError || (r.data?.error && r.data.rows.length === 0),
	);
	// A repo still reading, or the view itself: more may come.
	const loading =
		home.isPending ||
		reads.some(
			(r) => r.isPending || (r.data?.complete === false && !r.data.error),
		);
	const error = home.isError || failed.length > 0;
	const retrying =
		(home.isError && home.isFetching) || failed.some((r) => r.isFetching);
	const retry = () => {
		if (home.isError) void home.refetch();
		for (const r of failed) void r.refetch();
	};
	return (
		<PickerShell
			title={props.title}
			onClose={props.onClose}
			testId="review-picker"
		>
			{choices.length > PICKER_SEARCH_AT && (
				<PickerSearch label="Find a review" value={query} onChange={setQuery} />
			)}
			{shown.length > 0 && (
				<ul aria-label="Your reviews" className="space-y-0.5">
					{shown.map((c) => (
						<li key={c.review.id}>
							<button
								type="button"
								data-testid="review-pick"
								data-review={c.review.id}
								disabled={props.busy}
								onClick={() => props.onPick(c.review.id)}
								className={`${PICK_ROW} w-full py-1`}
							>
								<span className="min-w-0 flex-1">
									<span className="block truncate text-xs text-muted">
										{c.row.owner}/{c.row.repo} #{c.row.number}
										{c.row.reviews.length > 1 && ` · ${c.review.label}`}
									</span>
									<span className="block truncate">{c.row.title}</span>
								</span>
							</button>
						</li>
					))}
				</ul>
			)}
			{loading ? (
				<SkeletonRows label="Loading your reviews" rows={2} />
			) : error ? (
				<p
					role="alert"
					data-testid="review-picker-failed"
					className="flex flex-wrap items-center gap-2 px-2.5 text-sm text-bad"
				>
					<AlertIcon size={14} aria-hidden />
					{shown.length > 0
						? "Couldn't read all your reviews"
						: "Couldn't read your reviews"}
					{retrying ? (
						<span className="flex h-10 w-16 items-center justify-center">
							<Spinner label="Reading your reviews" />
						</span>
					) : (
						<button
							type="button"
							onClick={retry}
							className="flex h-10 w-16 items-center justify-center rounded-md font-medium text-link hover:bg-pressed focus-visible:outline-2 focus-visible:outline-accent"
						>
							Retry
						</button>
					)}
				</p>
			) : (
				shown.length === 0 && (
					<p
						data-testid="review-picker-empty"
						className="px-2.5 py-2 text-sm text-muted"
					>
						{choices.length === 0 ? "No other reviews" : "No match"}
					</p>
				)
			)}
			{props.children}
		</PickerShell>
	);
}
