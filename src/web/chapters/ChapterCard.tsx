/**
 * A chapter's card (CAR-537, spec "A chapter's page", mockups sections 1,
 * 7 and 8): a header like a file's in the agent's colour (fold control,
 * number, title, added and removed lines, the share that is tests, the
 * progress), and under it the intro, rendered by ChapterText (the
 * sanitized path). No tick and no cross-off: marks are made on files,
 * clusters and lines. Folded, it keeps its intro's first paragraph. The
 * title is untrusted text, drawn as a text node.
 */
import {
	AlertIcon,
	BeakerIcon,
	ChevronDownIcon,
	ChevronRightIcon,
	IterationsIcon,
	SparkleFillIcon,
	ToolsIcon,
} from "@primer/octicons-react";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { meet } from "../../shared/chapterRows";
import type { PageChapter } from "../../shared/chapters";
import { size } from "../../shared/lineRanges";
import type { FileView, Progress } from "../../shared/types";
import { HiddenLeft, hiddenLeftNote, Meter } from "../files/ProgressBar";
import { clustersLeft, pageCounts, type Unit, unitWord } from "../files/unit";
import { Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { NOT_PHONE, useMedia } from "../useMedia";
import { ASK_WAIT_LABEL } from "./asks";
import { ChapterText } from "./ChapterText";
import { type FilePart, UNPLACED } from "./model";
import { chapterName, count, progressWords, warns } from "./names";

/** What a card counts of its parts. */
export interface CardSize {
	added: number;
	removed: number;
	/** Lines in parts of test files. */
	testLines: number;
	lines: number;
}

/** A card's sizes from its parts and the review's files (a part's piece owns a cluster's removed lines first, then its added). */
export function cardSize(
	parts: readonly FilePart[],
	files: readonly FileView[],
): CardSize {
	const byIndex = new Map(files.map((f) => [f.index, f]));
	const out: CardSize = { added: 0, removed: 0, testLines: 0, lines: 0 };
	for (const part of parts) {
		const file = byIndex.get(part.index);
		out.lines += part.lines;
		if (part.test) out.testLines += part.lines;
		for (const piece of part.pieces) {
			const cluster = file?.clusters.find((c) => c.key === piece.key);
			const removed = cluster?.removed.length ?? 0;
			const gone = removed > 0 ? size(meet(piece.owns, [[0, removed]])) : 0;
			out.removed += gone;
			out.added += size(piece.owns) - gone;
		}
	}
	return out;
}

/** The closed view starts folded (spec "Housekeeping and the closed view"). */
export const startsFolded = (chapter: PageChapter | null): boolean =>
	chapter?.closed === true;

const AT_WORK = "Your agent hasn't reached these lines yet";

const CLOSED_TIP =
	"One pattern, checked across every line · its files start closed";

/** An intro's first paragraph: what a folded card keeps. */
export const firstParagraph = (text: string): string =>
	text.trim().split(/\n\s*\n/)[0] ?? "";

export function ChapterCard(props: {
	/** The card's chapter (top level or a subchapter); null for Unplaced. */
	chapter: PageChapter | null;
	size: CardSize;
	/** What the card counts: the whole chapter on a top card, its own section on a subchapter's. */
	progress: Progress;
	unit: Unit;
	folded: boolean;
	onFold: () => void;
	/** As ChapterText's: the head the intro was written on, when not the one shown. */
	commit: string | undefined;
	/** A subchapter's card (a section of the page). */
	sub?: boolean;
	/** Unplaced: the patch set the split was made on, when it is not the one shown. */
	madeOn?: number;
	/** Unplaced: the agent is still at work on the split. */
	splitting?: boolean;
	/** Unplaced, where the review takes the reviewer's asks: "Place them" fills the conversation's box. */
	onPlace?: () => void;
	/** A press of "Place them" waits for the agent status: its spinner. */
	placing?: boolean;
}) {
	const { chapter, size: sz, progress, unit, folded } = props;
	const phone = !useMedia(NOT_PHONE);
	const name = chapterName(chapter);
	const words = progressWords(progress, unit);
	const counts = pageCounts(progress, unit);
	const shown = counts.total - counts.crossedOff;
	// Never "0 / 0": nothing in it says "nothing to read"; changes left
	// that weigh no lines (a rename) get the bar's own sign and words.
	const hidden = hiddenLeftNote(progress, unit);
	const warn = warns(chapter ? chapter.id : UNPLACED);
	const tests = sz.lines > 0 ? Math.round((sz.testLines / sz.lines) * 100) : 0;
	const intro = chapter?.intro;
	const text = intro
		? folded
			? { ...intro, text: firstParagraph(intro.text) }
			: intro
		: undefined;
	const Heading = props.sub ? "h3" : "h2";
	return (
		<section
			aria-label={name}
			data-testid="chapter-card"
			data-section={chapter ? chapter.id : UNPLACED}
			data-folded={folded || undefined}
			className="rounded-lg border border-agent-edge bg-surface"
		>
			<header className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-t-lg bg-agent px-1 py-1 text-sm text-ink">
				<button
					type="button"
					onClick={props.onFold}
					aria-expanded={!folded}
					aria-label={`${folded ? "Unfold" : "Fold"} ${name}, ${words}`}
					className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-ink-soft hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
				>
					{folded ? (
						<ChevronRightIcon aria-hidden />
					) : (
						<ChevronDownIcon aria-hidden />
					)}
				</button>
				{/* On a phone the title takes the first row after the fold
				    control (wrapping between words), the counts and the
				    progress the second; desktop keeps one row. */}
				<Heading
					className={`flex min-w-0 flex-1 items-center gap-2 font-semibold ${phone ? "basis-[calc(100%-3rem)]" : ""} ${warn ? "text-warn" : ""}`}
				>
					{!chapter && <AlertIcon size={14} aria-hidden />}
					{chapter?.housekeeping && <ToolsIcon size={14} aria-hidden />}
					{chapter?.number && (
						<span className="shrink-0 tabular-nums">{chapter.number}</span>
					)}
					<span
						data-testid="chapter-card-title"
						className="min-w-0 break-words"
					>
						{chapter ? chapter.title : "Unplaced"}
					</span>
					{chapter?.closed && (
						<Icon tip={CLOSED_TIP} testId="chapter-card-closed">
							<IterationsIcon size={14} aria-hidden />
						</Icon>
					)}
				</Heading>
				<span
					className={`flex shrink-0 items-center gap-2 text-xs tabular-nums ${phone ? "pl-12" : ""}`}
				>
					<span className="text-add-ink">+{count(sz.added)}</span>
					<span className="text-del-ink">−{count(sz.removed)}</span>
					{sz.testLines > 0 && (
						<Icon
							tip={`${tests}% of these lines are tests`}
							testId="chapter-card-tests"
						>
							<BeakerIcon size={14} aria-hidden />
							{tests}%
						</Icon>
					)}
				</span>
				<span
					role="progressbar"
					aria-label={`${name} progress`}
					aria-valuetext={words}
					className={`flex shrink-0 flex-col justify-center gap-1 pr-2 text-xs text-muted tabular-nums ${phone ? "min-w-32 flex-1" : "w-32"}`}
				>
					<span data-testid="chapter-card-count" className="flex items-center">
						{progress.clusters.total === 0 || shown === 0
							? (hidden ?? words)
							: `${count(counts.reviewed)} / ${count(shown)} ${unitWord(unit, shown)}`}
						{hidden !== null && <HiddenLeft label={hidden} />}
					</span>
					<Meter
						counts={counts}
						incomplete={clustersLeft(progress) > 0}
						className="h-1 w-full"
					/>
				</span>
			</header>
			<div className="space-y-1 px-3 py-2 text-sm">
				{!chapter && (
					<p data-testid="chapter-card-unplaced" className="text-ink-soft">
						In no chapter
						{props.madeOn !== undefined && (
							<> · The split is from PS {props.madeOn}</>
						)}
						{props.splitting && !props.onPlace && <> · {AT_WORK}</>}
					</p>
				)}
				{!chapter && props.onPlace && (
					// The ask, or while the agent works the line that says so,
					// in one slot of the button's height: nothing moves.
					<div className="flex min-h-10 items-center">
						{props.splitting ? (
							<Spinner label={AT_WORK} testId="chapter-card-placing">
								<span className="text-sm">{AT_WORK}</span>
							</Spinner>
						) : (
							<button
								type="button"
								onClick={props.onPlace}
								data-testid="chapter-card-place"
								aria-busy={props.placing || undefined}
								className="inline-flex h-10 items-center gap-2 rounded-lg border border-agent-edge bg-agent px-3 text-sm font-medium text-ink hover:border-accent focus-visible:outline-2 focus-visible:outline-accent"
							>
								{props.placing ? (
									<Spinner label={ASK_WAIT_LABEL} size={14} />
								) : (
									<SparkleFillIcon
										size={14}
										aria-hidden
										className="shrink-0 text-agent-ink"
									/>
								)}
								Place them
							</button>
						)}
					</div>
				)}
				{text && text.text.trim() !== "" && (
					<Intro
						key={folded ? "folded" : "open"}
						clamp={phone && !folded}
						text={text}
						commit={props.commit}
					/>
				)}
			</div>
		</section>
	);
}

/** The intro; on a phone, clamped to three lines with a control for the rest. */
function Intro(props: {
	text: PageChapter["intro"];
	commit: string | undefined;
	clamp: boolean;
}) {
	const box = useRef<HTMLDivElement>(null);
	const [long, setLong] = useState(false);
	const [open, setOpen] = useState(false);
	// Measured again when the text or the clamp changes, and whenever the
	// box's width does (a phone rotated, a window resized).
	// biome-ignore lint/correctness/useExhaustiveDependencies: the text is what is measured.
	useLayoutEffect(() => {
		const el = box.current;
		if (!el || !props.clamp) return setLong(false);
		const measure = () => setLong(el.scrollHeight > el.clientHeight + 1);
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		return () => observer.disconnect();
	}, [props.clamp, props.text.text]);
	const clamped = props.clamp && !open;
	return (
		<div>
			<div
				ref={box}
				data-testid="chapter-card-intro"
				data-clamped={clamped || undefined}
				className={clamped ? "line-clamp-3" : undefined}
			>
				<ChapterText text={props.text} commit={props.commit} />
			</div>
			{props.clamp && (long || open) && (
				<button
					type="button"
					aria-expanded={open}
					onClick={() => setOpen((o) => !o)}
					className="h-10 rounded-md px-2 text-xs font-medium text-link hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
				>
					{open ? "Show less" : "Show all"}
				</button>
			)}
		</div>
	);
}

function Icon(props: { tip: string; testId: string; children: ReactNode }) {
	return (
		<Tooltip content={props.tip} describe={false}>
			{(trigger) => (
				<span
					{...trigger}
					role="img"
					aria-label={props.tip}
					data-testid={props.testId}
					// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
					tabIndex={0}
					className="inline-flex items-center gap-1 rounded-sm focus-visible:outline-2 focus-visible:outline-accent"
				>
					{props.children}
				</span>
			)}
		</Tooltip>
	);
}
