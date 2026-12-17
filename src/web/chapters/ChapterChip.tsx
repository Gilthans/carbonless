/**
 * The chip on the progress bar (CAR-537, spec "The chip", mockups section
 * 2): the number and title of the page the bar counts, or "All"; on a
 * phone the icon and the number alone (All its word, Unplaced and
 * Housekeeping their icon), with the whole name as its accessible name. It opens the chapter list. Its height is the
 * unit picker's, so the bar's height never changes for it.
 */
import { AlertIcon, BookIcon, TriangleDownIcon } from "@primer/octicons-react";
import type { ReactNode } from "react";
import type { Progress } from "../../shared/types";
import type { Unit } from "../files/unit";
import { Tooltip } from "../Tooltip";
import { NOT_PHONE, useMedia } from "../useMedia";
import { type SplitModel, UNPLACED } from "./model";
import { chapterName, progressWords } from "./names";

/** The picker's own height (ProgressBar's UnitPicker): the chip adds none. */
export const CHIP_HEIGHT = "h-7 pointer-coarse:h-10";

/**
 * The chip's slot, one width per breakpoint (the number's on a phone, the
 * chip's cap on desktop): the chip fills it, as its skeleton does, so
 * nothing on the bar moves when the split lands or the page changes.
 */
export const CHIP_SLOT = "w-20 shrink-0 sm:w-[min(16rem,20vw)]";

export function ChapterChip(props: {
	model: SplitModel;
	/** A top-level chapter's id, UNPLACED, or null for All. */
	page: string | null;
	onOpen: () => void;
	/** The bar's unit, for the chip's accessible name (lines by default). */
	unit?: Unit;
	/** Drawn under the chip (the chapter list it opened). */
	children?: ReactNode;
}) {
	const { model, page } = props;
	const phone = !useMedia(NOT_PHONE);
	const unit = props.unit ?? "lines";
	const top =
		page === null || page === UNPLACED
			? null
			: model.chapters.find((c) => c.chapter.id === page);
	const chapter = top?.chapter ?? null;
	let progress: Progress = model.all;
	let name = "All";
	if (page === UNPLACED) {
		progress = model.unplaced?.progress ?? EMPTY;
		name = "Unplaced";
	} else if (top) {
		progress = top.progress;
		name = chapterName(chapter);
	}
	// A page the model lacks (a section's id, a gone chapter) reads as All.
	if (page !== null && page !== UNPLACED && !top) name = "All";
	const label = `${name}, ${progressWords(progress, unit)} · all chapters`;
	const tip = `${name} · the bar counts this · all chapters`;
	return (
		<span className={`relative flex ${CHIP_SLOT}`}>
			<Tooltip content={tip} describe={false}>
				{(trigger) => (
					<button
						type="button"
						{...trigger}
						aria-label={label}
						aria-haspopup="dialog"
						data-chapter-chip
						data-testid="chapter-chip"
						onClick={props.onOpen}
						className={`flex ${CHIP_HEIGHT} w-full min-w-0 items-center gap-1 rounded-lg border border-agent-edge bg-agent px-2 text-xs font-medium text-ink hover:border-accent focus-visible:outline-2 focus-visible:outline-accent pointer-coarse:min-w-10 pointer-coarse:text-base`}
					>
						{page === UNPLACED ? (
							<AlertIcon size={14} aria-hidden className="shrink-0 text-warn" />
						) : (
							<BookIcon
								size={14}
								aria-hidden
								className="shrink-0 text-agent-ink"
							/>
						)}
						{chapter?.number && (
							<span className="shrink-0 font-semibold tabular-nums">
								{chapter.number}
							</span>
						)}
						{/* A phone's slot holds the number alone: only All keeps its word, Unplaced and Housekeeping their icon. */}
						{!(phone && name !== "All") && (
							<span
								data-testid="chapter-chip-title"
								className="min-w-0 truncate"
							>
								{chapter ? chapter.title : name}
							</span>
						)}
						<TriangleDownIcon
							size={14}
							aria-hidden
							className="ml-auto shrink-0"
						/>
					</button>
				)}
			</Tooltip>
			{props.children}
		</span>
	);
}

const EMPTY: Progress = {
	clusters: { total: 0, reviewed: 0, crossedOff: 0 },
	lines: { total: 0, reviewed: 0, crossedOff: 0 },
	files: { total: 0, reviewed: 0, crossedOff: 0, done: 0 },
};
