/**
 * "Use in another review…" (CAR-377): with nothing typed, the reviewer's
 * started reviews, from Home's own queries (the view's started repos, each
 * repo's rows), open PRs first, from every repo; skeleton rows while any
 * repo is still on its way, never "No reviews" before the answers
 * (principle 8). Typing searches GitHub's PRs as Home's open box does
 * (prSearch.tsx: titles, `owner/repo words`, `#123`, `owner/repo#n`, PR
 * URLs), PRs only, never repos, and never this review's PR. Picking a
 * started review adds the book to it; picking a PR opens its review the
 * way Home's open does (POST /api/reviews: found, or started), then adds
 * the book. Nothing is copied.
 */
import { AlertIcon, SearchIcon } from "@primer/octicons-react";
import { useMutation, useQueries, useQuery } from "@tanstack/react-query";
import { type KeyboardEvent, useId, useState } from "react";
import type { HomeRow, RowReview } from "../../shared/home";
import { ApiError, boundReviewId, fetchJson, sessionQuery } from "../api";
import { SkullGlyph } from "../brand/Calavera";
import { homeQuery, repoQuery } from "../home/homeApi";
import {
	Marked,
	type SearchOption,
	STATE_ICON,
	useKeepHighlight,
	usePrSearch,
} from "../home/prSearch";
import { SuggestionList, useSuggestionKeys } from "../home/Suggestions";
import { Spinner, SpinnerIcon } from "../Spinner";
import { PICK_ROW, PickerShell } from "./BookPicker";
import { SkeletonRows } from "./panes/parts";

type Pr = { owner: string; repo: string; number: number };

const samePr = (a: Pr, b: Pr) =>
	a.number === b.number &&
	a.owner.toLowerCase() === b.owner.toLowerCase() &&
	a.repo.toLowerCase() === b.repo.toLowerCase();

export interface ReviewChoice {
	review: RowReview;
	row: HomeRow;
}

/**
 * Open PRs first, then newest activity; one choice per started review.
 * Never review `exclude`, nor any review of PR `excludePr` (this review's:
 * its other reviews, e.g. one pinned to a head, are the same PR).
 */
export function reviewChoices(
	rows: readonly HomeRow[],
	exclude: string | null,
	excludePr?: Pr,
): ReviewChoice[] {
	const out: ReviewChoice[] = [];
	for (const row of rows) {
		if (excludePr && samePr(row, excludePr)) continue;
		for (const review of row.reviews)
			if (review.id !== exclude) out.push({ review, row });
	}
	const open = (c: ReviewChoice) => (c.row.state === "OPEN" ? 0 : 1);
	return out.sort(
		(a, b) =>
			open(a) - open(b) ||
			b.review.lastActedAt.localeCompare(a.review.lastActedAt),
	);
}

export function ReviewPicker(props: {
	title: string;
	onPick: (review: string) => void;
	onClose: () => void;
	busy?: boolean;
	children?: React.ReactNode;
}) {
	const [q, setQ] = useState("");
	const listId = useId();
	const optionId = useId();
	// This review's PR: never offered (its own review is this one).
	const self = useQuery({ ...sessionQuery, enabled: false }).data?.pr;
	const search = usePrSearch(q, {
		prsOnly: true,
		drop: (pr) => !!self && samePr(pr, self),
	});
	const searching = q.trim() !== "";
	const { groups, words, options, error, coming, pending, none } = search;
	// An answer to show (an older text's too, while the new one comes), or
	// the empty one; while the first answer is coming, skeletons.
	const listShown =
		searching &&
		(options.length > 0 || (!coming && (groups.length > 0 || !!error || none)));
	const keys = useSuggestionKeys({
		count: options.length,
		listOpen: false,
		onOpen: () => {},
		onClose: () => {},
	});
	useKeepHighlight(q, search, keys);
	const open = useMutation({
		mutationFn: async (pr: Pr) => {
			const { id } = await fetchJson<{ id: string }>("/api/reviews", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ pr: `${pr.owner}/${pr.repo}#${pr.number}` }),
			});
			if (id === boundReviewId()) throw new ApiError(409, "That's this review");
			return id;
		},
	});
	const busy = !!props.busy || open.isPending;
	const choose = (option: SearchOption | undefined) => {
		if (!option || busy) return;
		// The call's own onSuccess: it never fires once the picker is gone
		// (closed while the review opened), so a cancel adds nothing.
		if (option.kind === "repo") return;
		const pr = option.kind === "pr" ? option.pr : option;
		open.mutate(pr, { onSuccess: props.onPick });
	};
	const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
		if (keys.onKeyDown(e)) return;
		if (e.key === "Enter") {
			// The picker may sit inside a form: Enter never submits it.
			e.preventDefault();
			if (listShown) choose(options[keys.current]);
		}
	};
	return (
		<PickerShell
			title={props.title}
			onClose={props.onClose}
			testId="review-picker"
		>
			<search className="flex items-center rounded-md border border-line-strong bg-raised focus-within:border-accent focus-within:outline-2 focus-within:outline-accent">
				<SearchIcon aria-hidden className="ml-2.5 shrink-0 text-faint" />
				<input
					role="combobox"
					aria-label="Find a PR"
					aria-autocomplete="list"
					aria-expanded={listShown}
					aria-controls={listId}
					aria-activedescendant={
						listShown && options.length > 0
							? `${optionId}-${keys.current}`
							: undefined
					}
					placeholder="PR title, #123, URL..."
					value={q}
					onChange={(e) => {
						setQ(e.target.value);
						keys.reset();
						open.reset();
					}}
					onKeyDown={onKeyDown}
					autoComplete="off"
					spellCheck={false}
					className="h-10 min-w-0 flex-1 bg-transparent px-2 text-sm text-ink outline-none placeholder:text-faint"
				/>
				{/* Always mounted, so a screen reader hears it start; as wide
				    as its spinner, so the input never narrows when it spins. */}
				<span
					role="status"
					data-testid="review-picker-status"
					className="mr-2.5 flex w-3 shrink-0 items-center text-faint"
				>
					{busy || (searching && pending) ? (
						<>
							<SpinnerIcon size={12} />
							<span className="sr-only">
								{open.isPending
									? "Opening the review"
									: busy
										? "Adding the book"
										: "Searching"}
							</span>
						</>
					) : null}
				</span>
			</search>
			{open.error && (
				<p
					role="alert"
					data-testid="review-picker-open-failed"
					className="flex items-start gap-1.5 px-2.5 text-sm text-bad"
				>
					<AlertIcon size={14} aria-hidden className="mt-0.5 shrink-0" />
					{open.error instanceof ApiError
						? open.error.message
						: "Couldn't open the review"}
				</p>
			)}
			{searching ? (
				listShown ? (
					<SuggestionList
						bare
						listId={listId}
						optionId={optionId}
						groups={groups}
						current={keys.current}
						onChoose={choose}
						onHover={keys.setActive}
						error={error}
						empty="No matching PRs"
						render={(option) => <PrOption option={option} words={words} />}
					/>
				) : (
					<SkeletonRows label="Searching" rows={2} />
				)
			) : (
				<StartedReviews busy={busy} self={self} onPick={props.onPick} />
			)}
			{props.children}
		</PickerShell>
	);
}

/** A found PR: its repo and number over its title (the typed words bold). Text only. */
function PrOption(props: { option: SearchOption; words: string[] }) {
	const { option } = props;
	if (option.kind === "repo") return null;
	if (option.kind === "open") {
		return (
			<span data-testid="pr-pick" className="min-w-0 flex-1 truncate">
				{option.owner}/{option.repo}
				<span className="text-muted">#{option.number}</span>
			</span>
		);
	}
	const { pr } = option;
	return (
		<>
			<span data-testid="pr-pick" className="min-w-0 flex-1 py-1">
				<span className="block truncate text-xs text-muted">
					{pr.owner}/{pr.repo} #{pr.number}
				</span>
				<span className="block truncate">
					<Marked text={pr.title} words={props.words} />
				</span>
			</span>
			{STATE_ICON[pr.state]}
		</>
	);
}

/** The reviewer's started reviews, open PRs first; this review's PR left out. */
function StartedReviews(props: {
	busy: boolean;
	self: Pr | undefined;
	onPick: (review: string) => void;
}) {
	const home = useQuery(homeQuery);
	const repos = home.data?.startedRepos ?? [];
	const minutes = home.data?.refreshMinutes ?? 5;
	const reads = useQueries({
		queries: repos.map((name) => repoQuery(name, minutes)),
	});
	const rows = reads.flatMap((r) => r.data?.rows ?? []);
	const shown = reviewChoices(rows, boundReviewId(), props.self);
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
		<>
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
						<SkullGlyph className="mr-1.5" />
						No other reviews
					</p>
				)
			)}
		</>
	);
}
