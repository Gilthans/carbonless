import {
	AlertIcon,
	ArrowRightIcon,
	ChevronRightIcon,
	ClockIcon,
} from "@primer/octicons-react";
import { useEffect, useId, useRef, useState } from "react";
import type { HomeRow, HomeSection, SectionId } from "../../shared/home";
import { Flourish, SMALL_FLOURISH } from "../brand/Filigree";
import { SkeletonBar } from "../overview/parts";
import { SpinnerIcon } from "../Spinner";
import type { SortKey } from "./homeSort";
import { PrRow, Sign } from "./PrRow";
import { RowActions } from "./RowActions";

const SECTION_LABELS: Record<SectionId, string> = {
	turn: "Your turn",
	mine: "Mine",
	reviewing: "Reviewing",
	grabs: "Up for grabs",
	other: "Other open",
	closed: "Recently closed",
};

const HINTS: Partial<Record<SectionId, string>> = {
	reviewing: "requested or started",
	grabs: "ready, no reviewer yet",
	closed: "last 3 days",
};

/** "snoozed · hidden": the kinds hidden, no counts (while still loading). */
function hiddenKinds(rows: HomeRow[]): string {
	const kinds = new Set<string>(
		rows.map((r) => (r.hidden === "snoozed" ? r.hidden : "hidden")),
	);
	return ["snoozed", "hidden"].filter((k) => kinds.has(k)).join(" · ");
}

/** A section shows this many visible rows, then "show N more". */
const FOLD = 20;

/**
 * "2 snoozed · 1 hidden", only the parts that aren't zero; any other
 * reason the server sends (an old "waiting" too) counts as "N hidden", so
 * no hidden row goes uncounted.
 */
function hiddenSummary(rows: HomeRow[]): string {
	const snoozed = rows.filter((r) => r.hidden === "snoozed").length;
	const other = rows.filter(
		(r) => r.hidden !== null && r.hidden !== "snoozed",
	).length;
	return [snoozed ? `${snoozed} snoozed` : "", other ? `${other} hidden` : ""]
		.filter(Boolean)
		.join(" · ");
}

const footClass =
	"flex min-h-10 items-center gap-1.5 rounded-md px-3 text-xs text-muted hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent";

/** A row still on its way: grey bars where its title and meta will be. */
function SkeletonRow() {
	return (
		<li
			data-testid="row-skeleton"
			aria-hidden
			className="space-y-2 border-t border-line px-3 py-3 first:border-t-0"
		>
			<SkeletonBar className="w-2/3 max-w-md" />
			<SkeletonBar className="w-1/3 max-w-48" />
		</li>
	);
}

/** Home's labels are smaller than Overview's: so are their flourishes. */
const HOME_FLOURISH = `${SMALL_FLOURISH} self-center`;

/**
 * One section: its visible rows (20, then a fold), and its hidden ones
 * behind a footer that counts them and reveals them in place. Nothing is
 * dropped: the count in the heading is every visible row. While `loading`
 * (a view repo's first read isn't in) the count is a spinner and
 * placeholder rows stand where rows may still come, so a section still
 * loading never reads as empty (owner, 2026-11-01: "An empty result should
 * always be easily distinguishable for a still loading result"); loaded
 * and empty, it says none.
 */
export function Section(props: {
	section: HomeSection;
	viewer: string;
	loading?: boolean;
	/**
	 * Repos never read (their first read failed), with why: the count
	 * leaves them out, so it says so, and never "none".
	 */
	missing?: string;
	/**
	 * Repos a save is still adding, not read yet: the count leaves them
	 * out too, so it says so, and never "none".
	 */
	waiting?: string;
	/**
	 * Home's filters left none of this section's rows (CAR-453): it says
	 * so, never the plain "none" (it has some).
	 */
	filteredOut?: boolean;
	/** Home's sort column, for the rows (a stacked row shows Created then). */
	sortKey?: SortKey;
}) {
	const loading = props.loading ?? false;
	const missing = loading ? undefined : props.missing;
	const waiting = loading ? undefined : props.waiting;
	const { id, rows } = props.section;
	const headingId = useId();
	const hiddenId = useId();
	const [all, setAll] = useState(false);
	const [reveal, setReveal] = useState(false);
	const visible = rows.filter((r) => r.hidden === null);
	const hidden = rows.filter((r) => r.hidden !== null);
	const shown = all ? visible : visible.slice(0, FOLD);
	const more = visible.length - shown.length;
	// Counts only once every repo has answered (no partial numbers).
	const summary = loading ? hiddenKinds(hidden) : hiddenSummary(hidden);
	const anyHidden = hidden.length > 0;
	// A row the reviewer just hid: focus follows it to the footer.
	const foot = useRef<HTMLButtonElement>(null);
	const [focusFoot, setFocusFoot] = useState(false);
	useEffect(() => {
		if (!focusFoot || !anyHidden || !foot.current) return;
		foot.current.focus();
		setFocusFoot(false);
		// The footer may first appear with the row's answer, a render later.
	}, [focusFoot, anyHidden]);
	const onHidden = () => setFocusFoot(true);
	const key = (r: HomeRow) => `${r.owner}/${r.repo}#${r.number}`;
	const compact = id === "turn" && loading && rows.length === 0;
	return (
		// A panel like Overview's regions (overview/parts Section): solid over
		// the canvas pattern, its heading in a raised band (CAR-400).
		<section
			aria-labelledby={headingId}
			data-section={id}
			className="rounded-xl border border-line bg-surface"
		>
			<div className="flex flex-wrap items-baseline gap-x-2 rounded-t-xl border-b border-line bg-raised px-3 py-2">
				<h2
					id={headingId}
					className="flex min-w-0 items-baseline gap-2 text-xs font-bold tracking-[0.14em] text-label uppercase"
				>
					<Flourish mirror size={HOME_FLOURISH} />
					{id === "turn" && (
						<ArrowRightIcon
							size={12}
							aria-hidden
							className="self-center text-accent"
						/>
					)}
					<span className="whitespace-nowrap">{SECTION_LABELS[id]}</span>
					{/* The spinner and the count share one place, as wide as a
					    two-digit count: one replacing the other moves nothing. */}
					{loading ? (
						<Sign label="Loading" className="min-w-4 self-center text-faint">
							<SpinnerIcon size={12} />
						</Sign>
					) : (
						<span className="inline-block min-w-4 font-semibold tracking-normal text-faint tabular-nums">
							{visible.length}
						</span>
					)}
					{missing && (
						// Focusable: a tap on a phone shows why.
						<Sign label={missing} focusable className="self-center text-bad">
							<AlertIcon size={12} aria-hidden />
						</Sign>
					)}
					{waiting && (
						<Sign label={waiting} focusable className="self-center text-faint">
							<ClockIcon size={12} aria-hidden />
						</Sign>
					)}
					<Flourish size={HOME_FLOURISH} />
				</h2>
				{HINTS[id] && <p className="text-xs text-faint">{HINTS[id]}</p>}
			</div>
			{rows.length === 0 && !loading && !missing && !waiting && (
				<div className="px-2 py-2">
					{props.filteredOut ? (
						<p
							data-testid="section-filtered-none"
							className="px-1 text-xs text-faint italic"
						>
							None match the filters
						</p>
					) : (
						<p
							data-testid="section-none"
							className="px-1 text-xs text-faint italic"
						>
							none
						</p>
					)}
				</div>
			)}
			{/* Your turn is first: still loading with no rows, it keeps the
			    room "none" will take (a bar where it will be), so an empty
			    answer moves nothing below it. Rows that come push down. */}
			{compact && (
				<div className="px-2 py-2">
					<div
						data-testid="row-skeleton"
						aria-hidden
						className="relative px-1 text-xs italic"
					>
						<span className="invisible">none</span>
						<div className="absolute inset-x-1 top-0.5">
							<SkeletonBar className="w-16" />
						</div>
					</div>
				</div>
			)}
			{(rows.length > 0 || (loading && !compact)) && (
				<div>
					<ul>
						{loading && rows.length === 0 && (
							<>
								<SkeletonRow />
								<SkeletonRow />
							</>
						)}
						{shown.map((row) => (
							<PrRow
								key={key(row)}
								row={row}
								section={id}
								viewer={props.viewer}
								sortKey={props.sortKey}
								actions={
									<RowActions
										row={row}
										viewer={props.viewer}
										onHidden={onHidden}
									/>
								}
							/>
						))}
						{loading && rows.length > 0 && <SkeletonRow />}
					</ul>
					{(more > 0 || anyHidden) && (
						<div className="flex flex-wrap items-center gap-x-2 border-t border-line px-1 py-0.5">
							{more > 0 && (
								<button
									type="button"
									onClick={() => setAll(true)}
									className={footClass}
								>
									{loading ? "show more" : `show ${more} more`}
								</button>
							)}
							{anyHidden && (
								<button
									ref={foot}
									type="button"
									aria-expanded={reveal}
									aria-controls={hiddenId}
									onClick={() => setReveal((r) => !r)}
									className={footClass}
								>
									<ChevronRightIcon
										size={12}
										aria-hidden
										className={`transition-transform motion-reduce:transition-none ${reveal ? "rotate-90" : ""}`}
									/>
									{summary}
								</button>
							)}
						</div>
					)}
					{anyHidden && (
						<ul id={hiddenId} hidden={!reveal} className="border-t border-line">
							{reveal &&
								hidden.map((row) => (
									<PrRow
										key={key(row)}
										row={row}
										section={id}
										viewer={props.viewer}
										sortKey={props.sortKey}
										actions={<RowActions row={row} viewer={props.viewer} />}
									/>
								))}
						</ul>
					)}
				</div>
			)}
		</section>
	);
}
