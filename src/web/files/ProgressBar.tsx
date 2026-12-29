import { AlertIcon } from "@primer/octicons-react";
import { type ReactNode, type Ref, useRef } from "react";
import type { Counts, Progress } from "../../shared/types";
import { ReviewBloom } from "../brand/Bloom";
import { SkullGlyph } from "../brand/Calavera";
import { SkeletonBar, Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { NOT_PHONE, useMedia } from "../useMedia";
import { meterWidths } from "./meterWidths";
import { PicadoMeter } from "./PicadoMeter";
import {
	clustersLeft,
	filesLeft,
	nothingLeft,
	pageCounts,
	pagePercent,
	UNITS,
	type Unit,
	unitWord,
} from "./unit";

/**
 * The bar's one line (%, meter, counts; or the spinner, skeleton and "to
 * read" spinner; or a state of its own), 24px tall. On a phone it
 * takes a full-width row under the unit picker: beside the picker, counts
 * landing ("0 / 80 · 40 to read") wrapped onto a row of their own and
 * moved the page down 24px (CAR-523). Last, so the page's spinner slot
 * (children) stays beside the picker. Beside the picker on wider screens.
 */
const ROW =
	"order-last flex min-h-6 min-w-0 basis-full items-center gap-x-3 sm:order-none sm:flex-1 sm:basis-0";

/** Crossed off: violet stripes (the `hatch` utility, index.css). */
const HATCH = "hatch";

/** The meter `meterWidths` describes, as two segments over a grey track. */
export function Meter({
	ref,
	counts,
	incomplete = false,
	className = "",
}: {
	ref?: Ref<HTMLSpanElement>;
	counts: Counts;
	incomplete?: boolean;
	className?: string;
}) {
	const widths = meterWidths(counts, incomplete);
	// Spans, so a meter can sit inside a button (a tree row).
	return (
		<span
			ref={ref}
			aria-hidden
			className={`relative block overflow-hidden rounded-full bg-overlay ${className}`}
		>
			<span
				className="absolute inset-y-0 left-0 block rounded-r-full bg-ok-fill transition-[width] duration-300 ease-out motion-reduce:transition-none"
				data-part="reviewed"
				style={{ width: `${widths.reviewed}%` }}
			/>
			<span
				className={`absolute inset-y-0 right-0 block ${HATCH} transition-[width] duration-300 ease-out motion-reduce:transition-none`}
				data-part="crossed-off"
				style={{ width: `${widths.crossed}%` }}
			/>
		</span>
	);
}

/**
 * The unit, one compact choice (a native select: keyboard, screen readers
 * and a phone's own picker for free). Its width is its widest option's, so
 * switching never moves the bar; 40px tall on touch, 16px text there so
 * iOS doesn't zoom in on focus.
 *
 * Picked with a mouse or a tap, it lets go of focus: a focused select is a
 * typing target, which would swallow the page's single-key shortcuts and
 * let a letter switch the unit (its typeahead). Picked from the keyboard,
 * focus stays for the next arrow.
 */
function UnitPicker(props: { unit: Unit; onChange: (unit: Unit) => void }) {
	const byPointer = useRef(false);
	return (
		<select
			aria-label="Count progress in"
			value={props.unit}
			onPointerDown={() => {
				byPointer.current = true;
			}}
			onKeyDown={() => {
				byPointer.current = false;
			}}
			onChange={(e) => {
				props.onChange(e.target.value as Unit);
				if (byPointer.current) e.currentTarget.blur();
				byPointer.current = false;
			}}
			className="h-7 shrink-0 cursor-pointer rounded-lg border border-line-strong bg-surface px-2 text-xs font-medium text-ink hover:border-accent focus-visible:outline-2 focus-visible:outline-accent pointer-coarse:h-10 pointer-coarse:text-base"
		>
			{UNITS.map((u) => (
				<option key={u.id} value={u.id}>
					{u.label}
				</option>
			))}
		</select>
	);
}

/**
 * What the `~` says: whitespace-only changes are left out of the counts.
 * No number: the counts are lines and files, never clusters (CAR-532).
 */
export const whitespaceLeftOutLabel = () =>
	"Whitespace-only changes not counted";

/**
 * The `~` after the counts while "Ignore whitespace" leaves whitespace-only
 * clusters out of them (`count` of them, any above 0): its name and
 * tooltip say so.
 */
export function WhitespaceLeftOut({
	count,
	slot,
}: {
	count: number;
	/** In a slot of its own (a file header's): no margin of its own. */
	slot?: boolean;
}) {
	const label = whitespaceLeftOutLabel();
	return (
		<Tooltip content={label} describe={false}>
			{(trigger) => (
				<span
					{...trigger}
					role="img"
					aria-label={label}
					data-testid="ws-left-out"
					// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
					tabIndex={0}
					// Its box never grows the bar (a phone's would wrap a line and
					// move the rows being read): on touch, an invisible 40px target
					// is laid over it instead.
					className={`relative ${slot ? "" : "ml-1.5 "}inline-flex h-5 w-4 items-center justify-center rounded font-mono text-faint focus-visible:outline-2 focus-visible:outline-accent pointer-coarse:before:absolute pointer-coarse:before:top-1/2 pointer-coarse:before:left-1/2 pointer-coarse:before:size-10 pointer-coarse:before:-translate-x-1/2 pointer-coarse:before:-translate-y-1/2 pointer-coarse:before:content-['']`}
				>
					~
				</span>
			)}
		</Tooltip>
	);
}

/** 1234 → "1.2k": a phone's counts stay on one line (CAR-523). */
const compactFormat = new Intl.NumberFormat("en", {
	notation: "compact",
	maximumFractionDigits: 1,
});
export const compactCount = (n: number) =>
	n < 1000 ? String(n) : compactFormat.format(n).toLowerCase();

/**
 * The bar's count in its unit: "reviewed / shown" (crossed-off left out),
 * compact when asked (a phone's bar; the chapters' strip, CAR-539).
 */
export function barCount(
	progress: Progress,
	unit: Unit,
	compact: boolean,
): string {
	const counts = pageCounts(progress, unit);
	const fmt = (n: number) => (compact ? compactCount(n) : String(n));
	return `${fmt(counts.reviewed)} / ${fmt(counts.total - counts.crossedOff)}`;
}

/**
 * Counts shown compact (a phone's "1.2k / 5.7k"): the exact text in a
 * tooltip, on tap or focus. Exact counts are shown as they are.
 */
function ExactOnTap(props: {
	compact: boolean;
	exact: string;
	children: ReactNode;
}) {
	if (!props.compact) return <>{props.children}</>;
	return (
		<Tooltip content={props.exact} describe={false}>
			{(trigger) => (
				<span
					{...trigger}
					data-compact
					// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
					tabIndex={0}
					className="rounded focus-visible:outline-2 focus-visible:outline-accent"
				>
					{props.children}
				</span>
			)}
		</Tooltip>
	);
}

/**
 * The counts leave out changes that weigh nothing in lines (a rename, a
 * mode change): a warning sign in the bar's line, its name and tooltip
 * saying how many files they leave unfinished. In the line, not under it:
 * it never grows the bar.
 */
export function HiddenLeft({ label }: { label: string }) {
	return (
		<Tooltip content={label} describe={false}>
			{(trigger) => (
				<span
					{...trigger}
					role="img"
					aria-label={label}
					data-testid="hidden-left"
					// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
					tabIndex={0}
					// As the `~`: an invisible 40px target laid over it on touch.
					className="relative ml-1.5 inline-flex h-5 w-4 items-center justify-center rounded text-warn focus-visible:outline-2 focus-visible:outline-accent pointer-coarse:before:absolute pointer-coarse:before:top-1/2 pointer-coarse:before:left-1/2 pointer-coarse:before:size-10 pointer-coarse:before:-translate-x-1/2 pointer-coarse:before:-translate-y-1/2 pointer-coarse:before:content-['']"
				>
					<AlertIcon size={12} aria-hidden />
				</span>
			)}
		</Tooltip>
	);
}

/**
 * What HiddenLeft says, or null when nothing is left that the counts can't
 * see. In lines, a rename or mode change weighs nothing: with every line
 * marked, each file not done holds only changes without lines, so it is
 * said in files (CAR-532): "1 file left". Shared with the chapter cards.
 */
export function hiddenLeftNote(progress: Progress, unit: Unit): string | null {
	const counts = pageCounts(progress, unit);
	const hidden =
		unit === "lines" &&
		counts.total - counts.reviewed - counts.crossedOff === 0 &&
		clustersLeft(progress) > 0;
	if (!hidden) return null;
	const files = filesLeft(progress);
	return `${files} ${unitWord("files", files)} left`;
}

/**
 * Sticky review progress in the selected unit: one bar, reviewed out of what
 * isn't crossed off.
 */
export function ProgressBar(props: {
	ref?: Ref<HTMLDivElement>;
	progress: Progress;
	unit: Unit;
	onUnitChange: (unit: Unit) => void;
	/** At the row's end: what is still loading for the page (a Spinner). */
	children?: ReactNode;
	/**
	 * Before the unit picker, in its group (the chapter chip, CAR-537): as
	 * tall as the picker, so the bar's height is the same with it or not.
	 */
	lead?: ReactNode;
	/**
	 * In a comparison the engine answers: how much of the unit still needs
	 * eyes ("5 to read"); null while it computes (a spinner in the slot).
	 */
	toRead?: number | null;
	/** A second row under the counts (an earlier patch set's read-only note). */
	note?: ReactNode;
	/**
	 * The counts wait on the engine (the since view counts its pieces): a
	 * spinner where the numbers go, never 0 (principle 8).
	 */
	pending?: boolean;
	/**
	 * Instead of counts, a state of its own (the since view): nothing to
	 * count there, or its count failed. Never another view's numbers.
	 * `pending` comes first: a refetch over an earlier empty answer spins.
	 */
	instead?: "empty" | "failed";
	/**
	 * "Ignore whitespace" on: how many whitespace-only clusters the counts
	 * leave out. A quiet `~` after the counts says so while any are.
	 */
	whitespaceLeftOut?: number;
	/**
	 * What the counts are of (the since view, Ignore whitespace): switching
	 * it never blooms the review (ReviewBloom).
	 */
	view?: string;
}) {
	const { progress, unit } = props;
	// A phone's line has no room to wrap into: its counts go compact.
	const phone = !useMedia(NOT_PHONE);
	const fmt = (n: number) => (phone ? compactCount(n) : String(n));
	const toRead =
		props.toRead === undefined
			? null
			: props.toRead === null
				? "pending"
				: `${props.toRead} to read`;
	const counts = pageCounts(progress, unit);
	const value = pagePercent(progress, unit);
	const shown = counts.total - counts.crossedOff;
	const word = unitWord(unit, shown);
	// Everything the unit counts was crossed off: no bare 100%.
	const empty = nothingLeft(progress, unit);
	const summary = empty
		? `${counts.crossedOff} ${unitWord(unit, counts.crossedOff)} crossed off, ${counts.reviewed} reviewed`
		: `${counts.reviewed} / ${shown} ${word} reviewed`;
	const left = clustersLeft(progress);
	const note = hiddenLeftNote(progress, unit);
	// Nothing left unreviewed, counted (not pending, not another state):
	// the reviewer's own mark getting here blooms (ReviewBloom).
	const complete =
		!props.pending &&
		props.instead === undefined &&
		progress.clusters.total > 0 &&
		left === 0;
	const meter = useRef<HTMLSpanElement>(null);
	return (
		<div
			ref={props.ref}
			// Its controls never scroll the page when focused (index.css).
			data-page-bar
			className="sticky top-[var(--app-header,0px)] z-20 border-b border-line bg-canvas py-2"
		>
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1 sm:gap-y-2">
				<div
					data-testid="progress-bar-picker"
					// It may shrink: a lead's chapter chip truncates before the bar wraps.
					className="flex min-w-0 shrink items-center gap-2"
				>
					{props.lead}
					<UnitPicker unit={unit} onChange={props.onUnitChange} />
				</div>
				{props.pending ? (
					<div
						role="progressbar"
						aria-label="Review progress"
						aria-busy="true"
						aria-valuetext="Counting the comparison"
						// Laid out as the counted bar is (ROW), so nothing moves when
						// counts land.
						className={ROW}
					>
						<span className="flex h-6 w-11 shrink-0 items-center justify-end">
							<Spinner label="Counting the comparison" size={14} />
						</span>
						<div
							data-testid="meter-skeleton"
							className="flex h-5 min-w-12 flex-1 items-center"
						>
							<SkeletonBar className="h-2.5 w-full" />
						</div>
						{toRead !== null && (
							<span
								data-testid="to-read"
								className="inline-flex items-center gap-1 text-sm text-warn"
							>
								{toRead === "pending" ? (
									<Spinner label="Counting what is to read" size={12} />
								) : (
									toRead
								)}
							</span>
						)}
					</div>
				) : props.instead ? (
					<div
						role="progressbar"
						aria-label="Review progress"
						aria-valuetext={
							props.instead === "empty" ? "Nothing to read" : "Not counted"
						}
						data-state={props.instead}
						className={ROW}
					>
						<span
							className={`font-display text-base font-semibold ${props.instead === "failed" ? "text-bad" : ""}`}
						>
							{props.instead === "empty" ? (
								<>
									<SkullGlyph className="mr-1.5" />
									Nothing to read
								</>
							) : (
								"Not counted"
							)}
						</span>
						{(props.whitespaceLeftOut ?? 0) > 0 && (
							<WhitespaceLeftOut count={props.whitespaceLeftOut ?? 0} />
						)}
					</div>
				) : (
					<div
						role="progressbar"
						aria-label="Review progress"
						aria-valuenow={value}
						aria-valuemin={0}
						aria-valuemax={100}
						aria-valuetext={
							empty
								? `Nothing left to review: ${summary}`
								: `${value}%, ${summary}${note !== null ? `, ${note}` : ""}${
										typeof toRead === "string" && toRead !== "pending"
											? `, ${toRead}`
											: ""
									}`
						}
						className={ROW}
					>
						{empty ? (
							<span className="shrink-0 font-display text-base font-semibold">
								Nothing left to review
							</span>
						) : (
							<span className="w-11 shrink-0 text-right font-display text-base font-semibold tabular-nums">
								{value}%
							</span>
						)}
						<PicadoMeter
							ref={meter}
							counts={counts}
							incomplete={left > 0}
							// On a phone it gives up its width before the counts do.
							className="min-w-6 flex-1 sm:min-w-12"
						/>
						<span className="min-w-0 text-sm text-muted tabular-nums max-sm:shrink-0 max-sm:whitespace-nowrap">
							{empty ? (
								phone ? (
									// The heading says it all: the summary's short form.
									<ExactOnTap compact exact={summary}>
										{fmt(counts.crossedOff)} crossed off
									</ExactOnTap>
								) : (
									summary
								)
							) : (
								<ExactOnTap
									compact={
										fmt(counts.reviewed) !== String(counts.reviewed) ||
										fmt(shown) !== String(shown)
									}
									exact={summary}
								>
									{barCount(progress, unit, phone)}
									{/* The picker beside it names the unit on a phone. */}
									<span className="hidden sm:inline"> {word} reviewed</span>
								</ExactOnTap>
							)}
							{(props.whitespaceLeftOut ?? 0) > 0 && (
								<WhitespaceLeftOut count={props.whitespaceLeftOut ?? 0} />
							)}
							{note !== null && <HiddenLeft label={note} />}
							{toRead !== null && (
								<span
									data-testid="to-read"
									className="ml-1 inline-flex items-center gap-1 text-warn"
								>
									{" · "}
									{toRead === "pending" ? (
										<Spinner label="Counting what is to read" size={12} />
									) : (
										<ExactOnTap
											compact={fmt(props.toRead ?? 0) !== String(props.toRead)}
											exact={toRead}
										>
											{fmt(props.toRead ?? 0)} to read
										</ExactOnTap>
									)}
								</span>
							)}
						</span>
					</div>
				)}
				{props.children}
			</div>
			{props.note}
			<ReviewBloom complete={complete} anchor={meter} view={props.view} />
		</div>
	);
}
