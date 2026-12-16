/**
 * The chip on the progress bar (CAR-537, spec "The chip", mockups section
 * 2): the number and title of the page the bar counts, or "All"; the
 * number alone on a phone. It opens the chapter list. Its height is the
 * unit picker's, so the bar's height never changes for it.
 */
import { AlertIcon, BookIcon, TriangleDownIcon } from "@primer/octicons-react";
import type { Progress } from "../../shared/types";
import type { Unit } from "../files/unit";
import { Tooltip } from "../Tooltip";
import { NOT_PHONE, useMedia } from "../useMedia";
import { type SplitModel, UNPLACED } from "./model";
import { chapterName, progressWords } from "./names";

/** The picker's own height (ProgressBar's UnitPicker): the chip adds none. */
export const CHIP_HEIGHT = "h-7 pointer-coarse:h-10";

export function ChapterChip(props: {
	model: SplitModel;
	/** A top-level chapter's id, UNPLACED, or null for All. */
	page: string | null;
	onOpen: () => void;
	/** The bar's unit, for the chip's accessible name (lines by default). */
	unit?: Unit;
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
					className={`flex ${CHIP_HEIGHT} max-w-64 min-w-0 shrink sm:max-w-[min(16rem,20vw)] items-center gap-1 rounded-lg border border-agent-edge bg-agent px-2 text-xs font-medium text-ink hover:border-accent focus-visible:outline-2 focus-visible:outline-accent pointer-coarse:min-w-10 pointer-coarse:text-base`}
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
					{!(phone && chapter?.number) && (
						<span data-testid="chapter-chip-title" className="min-w-0 truncate">
							{chapter ? chapter.title : name}
						</span>
					)}
					<TriangleDownIcon size={14} aria-hidden className="shrink-0" />
				</button>
			)}
		</Tooltip>
	);
}

const EMPTY: Progress = {
	clusters: { total: 0, reviewed: 0, crossedOff: 0 },
	lines: { total: 0, reviewed: 0, crossedOff: 0 },
	files: { total: 0, reviewed: 0, crossedOff: 0, done: 0 },
};
