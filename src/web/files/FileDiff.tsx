import { CommentIcon, DatabaseIcon, UndoIcon } from "@primer/octicons-react";
import { useQuery } from "@tanstack/react-query";
import {
	type CSSProperties,
	type MouseEvent,
	type ReactNode,
	type RefObject,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { layoutViews, unitClusters } from "../../shared/layoutMarks";
import type { LineRanges } from "../../shared/lineRanges";
import {
	crossOffChange,
	markRest,
	ownedPieces,
	partFinishes,
	partReset,
	restLeft,
	type SinceFileAction,
	type SincePiece,
	settleSinceMark,
	sinceFileChange,
	sinceMarkChanges,
	sinceMarkRest,
	sinceMarkSides,
	sinceToggleChange,
	toggleChange,
} from "../../shared/pieces";
import { fileFlags } from "../../shared/progress";
import type {
	ClusterView,
	DiffLine,
	FileHunks,
	FileView,
	SinceMark,
	StateChange,
} from "../../shared/types";
import { AgentBubble } from "../agent/AgentBubble";
import { AgentComposer, headFacts } from "../agent/AgentComposer";
import { useAgentWrites } from "../agent/agentWrites";
import { agentThreadsQuery } from "../agent/api";
import { useAgentComposers } from "../agent/askAgentAction";
import { onHeadMove } from "../agent/commentOnGithub";
import {
	PendingPosted,
	shownOutsideCard,
	useHeldByCard,
} from "../agent/pendingThread";
import {
	agentWaiting,
	earlierAgentPending,
	shownAgentPlaceables,
	useAgentPlacing,
} from "../agent/placeable";
import { hunksQuery, overviewQuery, sessionQuery } from "../api";
import { FileBloom } from "../brand/Bloom";
import { SkullGlyph } from "../brand/Calavera";
import { Splash } from "../brand/Splash";
import { type FilePart, pieceView } from "../chapters/model";
import {
	type PartShown,
	partBody,
	partMayShow,
	partRuns,
	partShown,
	type RunStart,
	sincePartPlaces,
} from "../chapters/partRuns";
import type { SincePart } from "../chapters/sinceModel";
import {
	type SincePartFile,
	sincePartFinishes,
	sincePartMarks,
	sincePartReset,
	sinceRuns,
} from "../chapters/sinceRuns";
import type { FindMark } from "../code/Invisibles";
import { ARMED_TONE, UNDO_ARM_MS } from "../confirmArm";
import { ClippedFade, usePinnedRight } from "../pinnedRight";
import { Spinner, SpinnerIcon } from "../Spinner";
import { useHeight } from "../sticky";
import { Tooltip, TooltipPath, type TooltipTriggerProps } from "../Tooltip";
import { newThreadKey, useDrafts } from "../threads/drafts";
import { NewThread } from "../threads/NewThread";
import {
	closeComposer,
	type NewThreadItem,
	newThreadItems,
	openComposer,
	useComposers,
} from "../threads/newThreads";
import { OrphanDraft } from "../threads/OrphanDraft";
import { useThreadWriter } from "../threads/threadWrites";
import {
	advanced,
	ignoreWhitespace,
	imageMode,
	sideBySide,
} from "../viewSettings";
import { FAILED_TIP, WAITING_TIP } from "./ClusterControls";
import { type CardId, cardDomId, fileCard } from "./cards";
import { ChangeKindIcon, changeKindLabel } from "./changeKind";
import {
	DiffBody,
	type DiffFind,
	type DiffThreads,
	type FileLead,
	READ_ONLY_TIP,
} from "./DiffBody";
import { finishes, resetChanges, type SinceOnly } from "./fileFinish";
import { MarkedText } from "./find/MarkedText";
import { displayPath } from "./find/pathMarks";
import { KindChip } from "./KindChip";
import type { Landing } from "./landing";
import { PicadoMeter } from "./PicadoMeter";
import { WhitespaceLeftOut, whitespaceLeftOutLabel } from "./ProgressBar";
import {
	type RendererFile,
	type RendererId,
	rendererChoices,
	rendererFileIn,
	rendererPicks,
	resolveRenderer,
} from "./renderers";
import {
	ImageParts,
	type ImageState,
	ViewBox,
} from "./renderers/image/ImageView";
import { agentKey, draftKey } from "./renderers/image/regions";
import {
	useRegionComments,
	type Written,
} from "./renderers/image/useRegionComments";
import { keepPlace } from "./renderers/keepPlace";
import type { ImageFile } from "./renderers/markdown/images";
import {
	documentContextQuery,
	MarkdownView,
} from "./renderers/markdown/MarkdownView";
import { MermaidParts } from "./renderers/mermaid/MermaidView";
import {
	TableContext,
	TableHeader,
	type TableState,
} from "./renderers/table/TableCells";
import { useTableState } from "./renderers/table/useTable";
import {
	imageModesOf,
	pressedView,
	VIEW_BAR,
	type ViewId,
	type ViewOption,
	ViewSwitch,
	viewOptions,
} from "./renderers/ViewSwitch";
import { useResolveCollapse } from "./resolveCollapse";
import { type CodeSpan, commentAvailable } from "./selectionActions";
import { type FileSince, goneFileView } from "./since";
import { useReviewSource } from "./source";
import { isStale } from "./stateSync";
import { ChangeCount, fileProgress as fileStatus, lineCount } from "./status";
import { bubbleSlotsOf, ThreadBubble } from "./ThreadBubble";
import { UnplacedThreads, WaitingThreads } from "./ThreadFate";
import {
	AgentThreadCards,
	AgentThreadRow,
	TailRow,
	ThreadBlock,
} from "./ThreadRow";
import { useFocusAmong } from "./threadFocus";
import {
	type FilePlacement,
	fileThreads,
	type Placeable,
	type Placements,
	placeThreads,
	sinceEarlier,
	sinceLeft,
	threadsOnLines,
} from "./threadPlacement";
import {
	countedFile,
	describeFileProgress,
	fileUnitProgress,
	formatFileProgress,
	type Unit,
} from "./unit";
import { useLayoutEdit } from "./useLayoutEdit";
import { useSetStates } from "./useSetStates";

const tones = {
	purple: {
		idle: "border-crossed text-done group-[:enabled:hover]:bg-crossed/20",
		pressed:
			"border-crossed bg-crossed-strong text-ink group-[:enabled:hover]:border-crossed-light group-[:enabled:hover]:bg-crossed",
	},
	green: {
		idle: "border-ok-fill text-ok group-[:enabled:hover]:bg-ok/15",
		pressed:
			"border-ok-fill bg-ok-fill/35 text-ink group-[:enabled:hover]:bg-ok-fill/50",
	},
};

/** Whether any of `el` lies within the viewport. */
function onScreen(el: Element | null): boolean {
	if (!el) return false;
	const r = el.getBoundingClientRect();
	return r.bottom >= 0 && r.top <= window.innerHeight;
}

/**
 * A file-wide action shown as an outlined icon, named by `label` and
 * explained by `tooltip` (a tooltip, also its accessible description).
 * 40×40 on touch and in a narrow header.
 *
 * With `confirm` it asks first: the first click shows the question (as its
 * name and an open tooltip), a second click acts. Escape, leaving it
 * (blur) or a press anywhere else drops the question.
 */
function HeaderIconButton(props: {
	label: string;
	tooltip: ReactNode;
	icon: string;
	tone: keyof typeof tones;
	pressed?: boolean;
	disabled: boolean;
	onClick: () => void;
	confirm?: string;
	/** Clicks before this `performance.now()` time are ignored. */
	ignoreClicksUntil?: number;
	/** What it would do is on its way: off, a spinner in its icon's place. */
	busy?: string;
}) {
	const tone = tones[props.tone];
	const button = useRef<HTMLButtonElement | null>(null);
	// A reset swapped in (under the pointer, on the mark's own click: the UI
	// doesn't wait for the save): ignore clicks a moment. The wait is the
	// reset's alone: once another action is back in its place (the reset's
	// marks undone elsewhere, e.g. a cluster's box), it takes clicks at
	// once (CAR-257). Likewise the action a reset's own confirming click
	// brings back: that click's double was meant for the reset (CAR-272).
	// The button knows its own click (`resetFrom`, the label it reset from);
	// a reset made elsewhere leaves the action taking clicks at once.
	const lastLabel = useRef(props.label);
	const swappedUntil = useRef(0);
	const resetFrom = useRef<string | null>(null);
	if (lastLabel.current !== props.label) {
		const ownReset = resetFrom.current === lastLabel.current;
		resetFrom.current = null;
		lastLabel.current = props.label;
		swappedUntil.current =
			props.pressed || ownReset ? performance.now() + UNDO_ARM_MS : 0;
	}
	// The question asked, for this action. Another action in its place, or
	// none to ask (the file isn't finished, e.g. after another tab's write),
	// drops it: coming back, it asks afresh.
	const [askedFor, setAskedFor] = useState<string | null>(null);
	const askedAt = useRef(0);
	const question =
		props.confirm !== undefined && !props.disabled ? props.confirm : null;
	const asking = question === null ? null : `${props.label}\n${question}`;
	if (askedFor !== null && askedFor !== asking) setAskedFor(null);
	const armed = asking !== null && askedFor === asking;
	const shown = armed && question !== null ? question : null;
	// When it takes clicks again (`performance.now()`), for tests to wait on.
	const clicksFrom = Math.max(
		swappedUntil.current,
		props.ignoreClicksUntil ?? 0,
		armed ? askedAt.current + UNDO_ARM_MS : 0,
	);
	useEffect(() => {
		if (!armed) return;
		const outside = (event: Event) => {
			if (!button.current?.contains(event.target as Node)) setAskedFor(null);
		};
		document.addEventListener("pointerdown", outside, true);
		return () => document.removeEventListener("pointerdown", outside, true);
	}, [armed]);
	const onClick = () => {
		const now = performance.now();
		if (now < swappedUntil.current || now < (props.ignoreClicksUntil ?? 0)) {
			return;
		}
		if (question === null) {
			props.onClick();
			return;
		}
		if (!armed) {
			askedAt.current = now;
			setAskedFor(asking);
			return;
		}
		if (now < askedAt.current + UNDO_ARM_MS) return;
		setAskedFor(null);
		resetFrom.current = props.label;
		props.onClick();
	};
	return (
		<Tooltip
			content={shown ?? props.busy ?? props.tooltip}
			describe={!armed}
			forceOpen={armed}
			onDismiss={() => setAskedFor(null)}
		>
			{({ ref, onMouseEnter, onMouseLeave, onBlur, onKeyDown, ...rest }) => (
				// The wrapper takes the hover so a disabled button still explains
				// itself; focus (and so tap) goes to the button.
				// biome-ignore lint/a11y/noStaticElementInteractions: hover only; the button inside is the control.
				<span
					ref={ref}
					onMouseEnter={onMouseEnter}
					onMouseLeave={onMouseLeave}
					className="flex shrink-0 [&>button:disabled]:pointer-events-none"
				>
					<button
						ref={button}
						type="button"
						{...rest}
						onBlur={() => {
							setAskedFor(null);
							onBlur();
						}}
						onKeyDown={(event) => {
							if (event.key === "Escape") setAskedFor(null);
							onKeyDown(event);
						}}
						aria-label={shown ?? props.label}
						aria-pressed={props.pressed}
						aria-busy={props.busy !== undefined || undefined}
						disabled={props.disabled || props.busy !== undefined}
						data-armed={armed || undefined}
						data-clicks-from={
							clicksFrom > 0 ? Math.ceil(clicksFrom) : undefined
						}
						onClick={onClick}
						className="group flex h-10 w-10 shrink-0 items-center justify-center rounded-md focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed @lg:h-8 @lg:w-8 pointer-coarse:@lg:h-10 pointer-coarse:@lg:w-10"
					>
						<span
							aria-hidden
							className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-md border-2 font-sans text-base leading-none transition-colors group-disabled:border-line group-disabled:bg-transparent group-disabled:text-faint motion-reduce:transition-none ${
								armed ? ARMED_TONE : props.pressed ? tone.pressed : tone.idle
							}`}
						>
							{props.busy !== undefined ? (
								<SpinnerIcon size={14} />
							) : (
								props.icon
							)}
						</span>
					</button>
				</span>
			)}
		</Tooltip>
	);
}

/** A tooltip saying there is nothing to do, after the empty-state skull. */
function emptyTip(text: string) {
	return (
		<>
			<SkullGlyph className="mr-1" />
			{text}
		</>
	);
}

/**
 * Whether this session can start a comment on the whole file: true, or why
 * not.
 */
function useFileComment(file: FileView, commit: string, readOnly = false) {
	const read = useQuery({ ...overviewQuery, enabled: false });
	const overview = read.data;
	const span: CodeSpan = { path: file.path, commit, subject: "file" };
	const ok = overview
		? commentAvailable(span, {
				writes: overview.writes,
				commentLeft: overview.commentLeft !== false,
				file,
				readOnly,
			})
		: "Comment on file";
	return { span, ok, loaded: overview !== undefined, failed: read.isError };
}

/**
 * "Comment on file": opens a new thread on the whole file (any kind of
 * file), in the composer of the file bubble's row; disabled with the
 * reason when this session can't comment.
 */
function FileCommentButton(props: {
	file: FileView;
	commit: string;
	readOnly?: boolean;
	/** On an image: Comment's own start there (CAR-165); false, it isn't one now. */
	start: () => boolean;
}) {
	const { span, ok } = useFileComment(props.file, props.commit, props.readOnly);
	return (
		<Tooltip content={ok === true ? "Comment on file" : ok}>
			{(trigger) => (
				<button
					type="button"
					{...trigger}
					data-testid="file-comment"
					aria-label="Comment on file"
					aria-disabled={ok !== true || undefined}
					onClick={() => {
						if (ok === true && props.commit && !props.start())
							openComposer(span);
					}}
					className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md border border-line text-muted hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent aria-disabled:cursor-not-allowed aria-disabled:text-faint aria-disabled:hover:bg-transparent"
				>
					<CommentIcon size={16} aria-hidden />
				</button>
			)}
		</Tooltip>
	);
}

/**
 * The file bubble's row (on the diff's first row): the file's threads, the
 * file comments being written and Comment on file, across the table's
 * `columns` (both views) at the diff's visible width like a line's ThreadRow.
 */
function FileThreadsRow(props: {
	id: string;
	columns: number;
	rail?: string;
	threads: ReactNode;
	composers: ReactNode;
	comment: ReactNode;
}) {
	return (
		<TailRow
			testId="file-threads"
			id={props.id}
			place={{ columns: props.columns }}
			rail={props.rail}
		>
			{props.threads}
			{props.composers}
			{props.comment}
		</TailRow>
	);
}

/**
 * The path in its own horizontal scroller, kept scrolled fully right so the
 * file name shows; scrolling left reveals the rest. Re-pinned when the path
 * or the available width changes.
 */
function PathScroller({
	text,
	kind,
	marks = [],
	className = "",
	fade = "from-raised",
}: {
	text: string;
	/** The find's hits on the text. */
	marks?: readonly FindMark[];
	/** The fade's start color: the header's background. */
	fade?: string;
	/** The kind of change, first in the tooltip (touch and keyboard get it here). */
	kind: string;
	className?: string;
}) {
	// More of the path sits to the left: the left edge fades to say so.
	const { box, inner, clipped, onScroll } = usePinnedRight(text);
	return (
		<div className={`relative min-w-0 flex-1 ${className}`}>
			<Tooltip
				content={
					<>
						{kind} · <TooltipPath>{text}</TooltipPath>
					</>
				}
				describe={false}
			>
				{(trigger) => (
					// biome-ignore lint/a11y/useSemanticElements: a named group; a fieldset is for form controls, not a path.
					<div
						{...trigger}
						ref={(el) => {
							box.current = el;
							trigger.ref(el);
						}}
						role="group"
						aria-label={`Path: ${text}`}
						// A scroll box must be reachable by keyboard to scroll it (WCAG 2.1.1).
						// biome-ignore lint/a11y/noNoninteractiveTabindex: see above.
						tabIndex={0}
						data-testid="file-path"
						onScroll={onScroll}
						className="overflow-x-auto rounded font-mono text-sm whitespace-nowrap text-ink [scrollbar-width:thin] focus-visible:outline-2 focus-visible:outline-accent"
					>
						<span ref={inner} className="inline-block py-1">
							<MarkedText text={text} marks={marks} />
						</span>
					</div>
				)}
			</Tooltip>
			<ClippedFade clipped={clipped} fade={fade} />
		</div>
	);
}

/**
 * The header's chips for a comparison: "reworked", "new", "carried",
 * "gone" and "conflict" when any (KindChip, each with its tooltip). No
 * counts: a count of clusters isn't shown (CAR-532).
 */
function SinceChips(props: { info?: FileSince; since?: number }) {
	const { info } = props;
	if (!info) return null;
	const { counts } = info;
	return (
		<>
			{info.conflict && <KindChip kind="conflict" />}
			{counts.reworked > 0 && <KindChip kind="reworked" from={props.since} />}
			{counts.new > 0 && <KindChip kind="new" from={props.since} />}
			{counts.gone > 0 && <KindChip kind="gone" from={props.since} />}
			{counts.reverted > 0 && <KindChip kind="reverted" from={props.since} />}
			{counts.removed > 0 && <KindChip kind="removed" from={props.since} />}
			{counts.carried > 0 && <KindChip kind="carried" from={props.since} />}
		</>
	);
}

/**
 * The file's progress in the unit: fixed size, pinned right, so headers line
 * up. It is the header's one focusable summary (status, count and progress in
 * one tooltip sentence), so keyboard and tap users get it in a single stop.
 */
function FileProgress(props: {
	file: FileView;
	unit: Unit;
	summary: string;
	trigger: TooltipTriggerProps;
}) {
	const { file, unit, summary, trigger } = props;
	const p = fileUnitProgress(file, unit);
	const { counts } = p;
	// The since view's count of a file it has nothing of (all carried):
	// its own state, never the snapshot's numbers.
	if (file.clusters.length === 0) {
		return (
			<div
				{...trigger}
				role="progressbar"
				aria-label="File progress"
				aria-valuetext="Nothing to read"
				data-state="empty"
				// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
				tabIndex={0}
				className="flex h-9 w-28 shrink-0 items-center justify-end gap-1 rounded-sm text-xs text-muted focus-visible:outline-2 focus-visible:outline-accent @lg:order-6 @2xl:w-48"
			>
				<SkullGlyph />
				Nothing to read
			</div>
		);
	}
	return (
		<div
			{...trigger}
			role="progressbar"
			aria-label="File progress"
			aria-valuenow={p.percent}
			aria-valuemin={0}
			aria-valuemax={100}
			aria-valuetext={summary}
			// Focusable so keyboard and touch users can read the tooltip.
			// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
			tabIndex={0}
			className="flex h-9 w-28 shrink-0 flex-col justify-center gap-1 rounded-sm focus-visible:outline-2 focus-visible:outline-accent @lg:order-6 @2xl:w-48"
		>
			<span className="truncate text-right text-xs text-muted tabular-nums">
				<span className="@2xl:hidden">
					{formatFileProgress(p, unit, { short: true })}
				</span>
				<span className="hidden @2xl:inline">
					{formatFileProgress(p, unit, { withUnit: true })}
				</span>
			</span>
			<PicadoMeter
				counts={counts}
				incomplete={p.clustersLeft > 0}
				size="file"
			/>
		</div>
	);
}

const LFS_LABEL = "Git LFS pointer";

/** Beside the path: the file is a Git LFS pointer, shown as its text. */
function LfsIcon() {
	return (
		<Tooltip content={LFS_LABEL} describe={false}>
			{({ ref, onMouseEnter, onMouseLeave }) => (
				// Hover only: on touch and keyboard the path's tooltip says it.
				<span
					ref={ref}
					onMouseEnter={onMouseEnter}
					onMouseLeave={onMouseLeave}
					role="img"
					aria-label={LFS_LABEL}
					data-testid="lfs-pointer"
					className="inline-flex shrink-0 cursor-help items-center text-muted"
				>
					<DatabaseIcon size={12} aria-hidden className="block" />
				</span>
			)}
		</Tooltip>
	);
}

/**
 * One file of the diff: header with review status and bulk actions, and the
 * diff once expanded. Every file starts collapsed; collapsing is only a view
 * setting. The owner may control it (`expanded`, `onExpandedChange`). An open
 * file's header sticks below the app header and the page's progress bar
 * (`--app-header`, `--files-bar`) while
 * its diff scrolls. State actions show at once; useSetStates syncs them.
 */
/**
 * A click on a closed file's header opens it, unless it was on one of its
 * controls (they do their own thing; the thread count opens it too) or
 * ended a text selection of the path.
 */
function opensFile(event: MouseEvent<HTMLElement>): boolean {
	const target = event.target as Element | null;
	// The `~` is a control of its own: its tooltip.
	if (
		target?.closest(
			'button, a, input, select, textarea, label, [data-testid="ws-left-out"]',
		)
	) {
		return false;
	}
	const selection = window.getSelection();
	return (
		!selection ||
		selection.isCollapsed ||
		!event.currentTarget.contains(selection.anchorNode)
	);
}

export function FileDiff(props: {
	file: FileView;
	/** Which card of the page this is (its section's id); the file's only one by default. */
	card?: CardId;
	/**
	 * A card that shows one chapter's part of the file (CAR-537): its
	 * header counts, marks, resets and finishes the part's own lines (and
	 * the file-level changes it names) only, and it shows the threads on
	 * the rows it draws. Never in the since view (`since`): there the card
	 * is the whole file, as without it.
	 */
	part?: FilePart;
	/**
	 * The since view's card that shows one chapter's part of the file
	 * (CAR-538): its header marks, resets and finishes the part alone
	 * (sinceRuns.ts), its body draws the part's lines. With `sinceParts`,
	 * every part of the file (SinceModel.partsOf); `sinceAfter` places
	 * them again under other marks (SinceModel.partsAfter): what the card
	 * judges finished by, as the bar counts.
	 */
	sincePart?: SincePart;
	sinceParts?: readonly SincePart[];
	sinceAfter?: SincePartFile["after"];
	/**
	 * With `sincePart`: the header's +n −m, the part's (its chapter's
	 * lines of the file, as step 2's card counts them), not the file's.
	 */
	sinceCount?: { additions: number; deletions: number };
	/** All in the since view with a split (CAR-538): a since piece's chapters (DiffBody's). */
	sinceChaptersOf?: (piece: number) => readonly string[];
	/** With `part`, or on All for a cut file (its run chips): a changed row's chapter (DiffBody's). */
	chapterOf?: (side: "old" | "new", line: number) => string | undefined;
	/** With `chapterOf`: a chapter's number and title (DiffBody's). */
	chapterLabel?: (chapter: string) => { number?: string; title: string };
	/** With `chapterOf`: a row or chip that names a chapter opens it (DiffBody's). */
	onChapter?: (chapter: string, first: RunStart) => void;
	revision: string;
	unit: Unit;
	expanded?: boolean;
	/**
	 * `auto`: not the reviewer's doing (a failed save reopening the file), so
	 * it doesn't count as opening it.
	 */
	onExpandedChange?: (expanded: boolean, auto?: boolean) => void;
	/**
	 * Another file is open (FilesPage keeps one open at a time). Read only to
	 * decide whether a failed file-wide save may reopen this file.
	 */
	otherOpen?: boolean;
	/** A thread link landing in this file (FilesPage). */
	landing?: Landing;
	/**
	 * A link's landing waits for the file's hunks to know its card
	 * (CAR-537): the card is busy, the toggle spins in place.
	 */
	landingBusy?: boolean;
	/** The PR's review threads, placed on this file's diff. */
	threads?: DiffThreads;
	/** The threads are still on their way: the file's bubble spins. */
	threadsLoading?: boolean;
	/** The diff shown is the viewed head's (useHeadSure). */
	headSure?: boolean;
	/** The find's hits on the header's path (headerPathMarks). */
	pathFind?: readonly FindMark[];
	/** The find's view of this file's diff (DiffBody). */
	find?: DiffFind;
	/**
	 * A comparison the engine answers (since.ts): what happened to the
	 * file's clusters, for the header's chips; with `since`, the since
	 * view: the interdiff from that patch set is what the body shows.
	 */
	since?: number;
	sinceInfo?: FileSince;
	/** The patch set's marks on since-only pieces (ReviewView.sinceMarks). */
	sinceMarks?: SinceMark[];
	/**
	 * The since view: the file's pieces (the engine's answer), so the
	 * header's actions mark those no cluster owns with the clusters.
	 */
	sincePieces?: readonly SincePiece[];
	/**
	 * The since view: the file as its units count it (since.ts unitsFile),
	 * for the header's meter and sentence; the full diff counts clusters.
	 */
	counted?: FileView;
	/**
	 * The since view, "Ignore whitespace" on: how many whitespace-only
	 * units `counted` leaves out (since.ts countedFileUnits).
	 */
	countedLeftOut?: number;
	/** The engine is still computing: the chips' slot spins. */
	sincePending?: boolean;
	/**
	 * A viewed head's engine answer not in yet (FilesPage): on its way
	 * ("pending"), or failed so far ("failed", asked again by its poll).
	 * The review shown lacks its carries, so no mark is taken until it is
	 * in; the boxes wait in place (CAR-488).
	 */
	carriesWait?: "pending" | "failed";
	/** The engine's answer failed (the page's banner says why). */
	sinceFailed?: boolean;
	/**
	 * The since view: whether the engine's answer has the interdiff
	 * (`RereviewAnswer.interdiff`); undefined until it is in. Without one
	 * the view shows every line as new and nothing is line-carried.
	 */
	sinceInterdiff?: "available" | "unavailable";
	/** An earlier patch set, as reviewed: the marks are locked. */
	readOnly?: boolean;
	/**
	 * The since view: whether marks finish the file, by its units as its
	 * header counts them (since.ts unitsFinish); undefined for a file the
	 * engine didn't answer, judged by its clusters.
	 */
	unitsFinish?: (changes: readonly StateChange[]) => boolean | undefined;
	/**
	 * The reviewer's own mark just finished this open file (nothing left
	 * unreviewed): the owner closes it and moves on (FilesPage opens the
	 * next file). Without it, the file just closes.
	 */
	onFinished?: () => void;
	/**
	 * Marks (the header's actions, the clusters' boxes and cross-offs) are
	 * ignored before this `performance.now()` time: the file just opened
	 * under the pointer as the one before it finished, so a double click's
	 * second click was meant for that one (principle 2). Its lines arriving
	 * later restart the wait (UNDO_ARM_MS from then).
	 */
	ignoreMarksUntil?: number;
	/** The review's files: a Markdown file's relative images load from them. */
	files?: readonly ImageFile[];
	/**
	 * Small icons the header adds beside the path (a review artifact's:
	 * who attached it, "Possibly outdated"; ArtifactIcons).
	 */
	extra?: ReactNode;
	/**
	 * What a review artifact adds above its open diff (the outdated
	 * warnings, ArtifactOutdatedNotes): told whether the diff is side by side.
	 */
	notes?: (sideBySide: boolean) => ReactNode;
}) {
	const { file, revision, readOnly } = props;
	const card = props.card ?? fileCard(file.index);
	// A card that shows a part (CAR-537): never in the since view, which
	// shows the whole file as it does without one.
	// Its pieces as the part really owns them (ownedPieces: fail closed
	// against a wrong or forged split): everything the card does with the
	// part reads these, never the pieces as sent. Not again on a mark: the
	// keys stand for the clusters' lines.
	const sentPart = props.since === undefined ? props.part : undefined;
	// A since page's card (CAR-538): the part it shows, with every part of
	// the file and the placement again after marks.
	const sinceSent =
		props.since !== undefined && props.sinceAfter && props.sinceParts
			? props.sincePart
			: undefined;
	// A since page's card of a file cut over chapters: Rendered can't be cut
	// by part, so it shows the code view, as a cut full-diff part does.
	const sinceCut =
		sinceSent !== undefined && (props.sinceParts?.length ?? 0) > 1;
	// Only a card that shows a part pays for its clusters' keys.
	const partClusterKeys =
		sentPart || sinceSent ? file.clusters.map((c) => c.key).join("\n") : "";
	const partClusters = useRef(file.clusters);
	partClusters.current = file.clusters;
	// biome-ignore lint/correctness/useExhaustiveDependencies: `partClusterKeys` stands for the clusters' lines (read through the ref).
	const part = useMemo<FilePart | undefined>(
		() =>
			sentPart && {
				...sentPart,
				pieces: ownedPieces(partClusters.current, sentPart.pieces),
			},
		[sentPart, partClusterKeys],
	);
	// The part as a file to count, read from the clusters shown (the
	// pending marks overlaid): each piece's state from its own lines alone
	// (pieceView, as the model's `counted`), then the file-level clusters
	// it names.
	const partFile = useMemo(() => {
		if (!part) return undefined;
		const byKey = new Map(file.clusters.map((c) => [c.key, c]));
		const clusters: ClusterView[] = [];
		for (const p of part.pieces) {
			const c = byKey.get(p.key);
			if (c?.kind === "lines") clusters.push(pieceView(c, p.owns));
		}
		for (const c of file.clusters) {
			if (c.kind === "file" && part.whole.includes(c.key)) clusters.push(c);
		}
		const { layout: _, ...plain } = file;
		const counted: FileView = { ...plain, clusters, ...fileFlags(clusters) };
		return counted;
	}, [part, file]);
	// Whose file it is: its section's id, and whether threads exist at all
	// (source.tsx: off, none show and none can start).
	const source = useReviewSource();
	const threadsOn = source.threads;
	// The Advanced setting's reset (CAR-240; its split is the selection
	// bar's, which also merges what it spans): on the
	// latest patch set's diff once it is the viewed head's, for a file with
	// lines.
	const advancedOn = advanced.use();
	const layoutEdit = useLayoutEdit(revision, file.path);
	const layoutEditable =
		advancedOn &&
		!part &&
		!readOnly &&
		props.headSure !== false &&
		file.clusters.some((c) => c.kind === "lines");
	const [ownExpanded, setOwnExpanded] = useState(false);
	const expanded = props.expanded ?? ownExpanded;
	const setExpanded = (next: boolean, auto = false) => {
		if (props.expanded === undefined) setOwnExpanded(next);
		props.onExpandedChange?.(next, auto);
	};
	// Read after an await: the reviewer may have reopened this file, or opened
	// another, while a file-wide save ran.
	const expandedNow = useRef(expanded);
	expandedNow.current = expanded;
	const headerEl = useRef<HTMLElement>(null);
	const sectionEl = useRef<HTMLElement>(null);
	// The open header's height, for the view bar pinned under it
	// (`--file-head`: VIEW_BAR).
	const headHeight = useHeight(() => headerEl.current, expanded);
	const toggleButton = useRef<HTMLButtonElement>(null);
	const otherOpenNow = useRef(props.otherOpen ?? false);
	otherOpenNow.current = props.otherOpen ?? false;
	// How the body shows the file, and its view switch (useFileView):
	// in the since view, Rendered goes by the since answer's flag.
	const view = useFileView({
		file: rendererFileIn(
			(part && !part.entire) || sinceCut ? { ...file, partOnly: true } : file,
			props.since === undefined ? undefined : props.sinceInfo,
		),
		section: sectionEl,
		find: props.find,
		landing: props.landing,
	});
	const { viewed, renderer, asText, viewSwitch } = view;
	// The Table view's document (CAR-437), parsed; Text when it can't be.
	const table = useTableState({
		enabled: expanded && renderer === "table",
		revision,
		index: file.index,
		path: file.path,
		from: props.since,
	});
	useTableFallback(table.failed, view.onTableFailed);
	// The image view's state, for its box (ViewBox).
	const [imageState, setImageState] = useState<ImageState>();
	// The image renderer reads no lines: its review rows and threads are
	// DiffBody's, with the lines hidden. The Markdown one shows the lines'
	// clusters on its blocks, and leaves the file's rows and threads to
	// DiffBody the same way.
	const markdown = renderer === "markdown";
	// A Mermaid file's Rendered view is the diagram alone (CAR-436).
	const linesHidden =
		renderer === "image" || markdown || renderer === "mermaid";
	// The since view's answer still on its way or failed: the bodies'
	// notes wait for it, never "Nothing to read" (principle 8).
	const sinceAnswer =
		props.since === undefined
			? undefined
			: props.sincePending
				? ("pending" as const)
				: props.sinceFailed
					? ("failed" as const)
					: undefined;
	// The image view's layout follows Settings' "Side by side", as code does.
	const sideBySideOn = sideBySide.use();
	// Whether Image compares two versions on one stage (Slider and Fade
	// apply): decided once from the file's facts, so the switch keeps its
	// shape in every view and state (principle 8: nothing moves).
	const imageModes = imageModesOf(file, sideBySideOn);
	const switchRow = !linesHidden && viewOptions(viewed, imageModes).length > 0;
	const hunks = useQuery({
		...hunksQuery(revision, file.index, props.since),
		enabled: expanded && renderer !== "image",
	});
	// The Rendered view reads the same hunks, then the file's unchanged
	// lines (its document): its boxes arriving restart the wait for marks as
	// lines do.
	const documentLength = hunks.data?.newLineCount ?? 0;
	const documentLines = useQuery({
		...documentContextQuery(revision, file.index, documentLength, props.since),
		enabled: expanded && markdown && hunks.isSuccess && documentLength > 0,
	});
	const hunksPending = bodyPending({
		renderer,
		hunks,
		documentLength,
		documentLines,
		table: table.state,
	});
	const hunkData = linesHidden ? null : (hunks.data ?? null);
	// A card that shows a part (CAR-537): which rows it draws, for its
	// threads, once the hunks are in (DiffBody draws the same). Not again
	// on a mark: the runs read the clusters' lines, not their marks.
	const partHunks = part ? hunkData?.hunks : undefined;
	// biome-ignore lint/correctness/useExhaustiveDependencies: `partClusterKeys` stands for the clusters' lines (read through the ref).
	const partSeen = useMemo<PartShown | null>(() => {
		if (!part || !partHunks) return null;
		const cs = partClusters.current;
		const runs = partHunks.map((h) => partRuns(h, cs, part, () => undefined));
		const of = (i: number) => runs[i] ?? new Map();
		return partShown(partHunks, of, partBody(partHunks, of));
	}, [part, partHunks, partClusterKeys]);
	// A since page's card: the rows it draws (sinceRuns, as DiffBody draws
	// them), once the hunks are in and their pieces are the answer's (else
	// DiffBody draws the whole file, and so every thread shows).
	const sinceHunks =
		sinceSent &&
		hunkData &&
		(hunkData.pieces?.length ?? 0) === (props.sincePieces?.length ?? 0)
			? hunkData
			: undefined;
	const sinceAllParts = props.sinceParts;
	// biome-ignore lint/correctness/useExhaustiveDependencies: `partClusterKeys` stands for the clusters' lines (read through the ref).
	const sinceSeen = useMemo<PartShown | null>(() => {
		if (!sinceSent || !sinceHunks || !sinceAllParts) return null;
		const cs = partClusters.current;
		const all = sinceHunks.pieces ?? [];
		const list = sinceHunks.hunks;
		const runs = list.map(
			(h, i) => sinceRuns(h, i, cs, all, sinceAllParts, sinceSent.chapter).runs,
		);
		const of = (i: number) => runs[i] ?? new Map();
		return partShown(list, of, partBody(list, of));
	}, [sinceSent, sinceHunks, sinceAllParts, partClusterKeys]);
	// Opened by a move-on, its lines (or what shows instead) arrive under the
	// pointer once read: just as unseen, so they restart the wait for marks.
	const bodyIn = expanded && !hunksPending;
	const ignoreMarksUntil = useMarksWait(props.ignoreMarksUntil, bodyIn);
	const { save: saveStates } = useSetStates();
	const save = (changes: StateChange[]) =>
		saveStates(revision, file.path, changes);
	// The file as its state reads (status, finished, closing): with "Ignore
	// whitespace" on, without its whitespace-only clusters (countedFile),
	// in the since view too (its meter counts its units: `counted`).
	const ignoreWs = ignoreWhitespace.use();
	const byClusters = countedFile(partFile ?? file, ignoreWs);
	// The since view: the header follows its units (CAR-218), not the
	// snapshot's clusters, so its state, meter and `~` agree. With units to
	// count, their state is the file's; with none, nothing is left to read.
	const shown: FileView =
		props.counted !== undefined && props.counted.clusters.length > 0
			? {
					...byClusters,
					done: props.counted.done,
					reviewed: props.counted.reviewed,
					crossedOff: props.counted.crossedOff,
				}
			: byClusters;
	// How many whitespace-only changes the header's counts leave out: its
	// `~`. In the since view its units' count alone (countedFileUnits).
	const leftOut =
		props.counted !== undefined
			? (props.countedLeftOut ?? 0)
			: unitClusters(partFile ?? file).length - unitClusters(byClusters).length;
	/**
	 * A mark that leaves nothing unreviewed (a cluster's, or the rest of the
	 * file's) finishes the file: an open one closes at once and the page
	 * moves on (`onFinished`), or it just closes, like "Collapse file" does
	 * (its header stays where it is, the next file below). Only a finished
	 * file closes (principle 2). A save that fails for good (the error
	 * notice, not a transient retry) reopens it, unless the reviewer has
	 * moved on (another file open, or its header scrolled off screen). A
	 * stale refusal doesn't reopen it: the page is reloading a new snapshot.
	 */
	const marksIgnored = () => performance.now() < (ignoreMarksUntil ?? 0);
	// A viewed head's engine answer not in (on its way, or failed so far):
	// which lines carry isn't known, so a mark computed now could save
	// fewer marks than the view will show (a piece's tick dropping the
	// carried lines, CAR-488). Every mark and reset waits, its box spinning
	// or showing the failure in place (principle 8).
	const carriesWait = props.carriesWait;
	// The since view's answer on its way: what the header would mark isn't
	// known yet, so its marks wait, spinning in place (principle 8).
	const marksPending =
		carriesWait === "pending" ||
		(props.since !== undefined &&
			props.sinceInterdiff === undefined &&
			props.sincePending === true);
	const mark = (changes: StateChange[]) => {
		if (
			marksRefused({
				readOnly: readOnly === true,
				carriesWait,
				ignored: marksIgnored(),
			})
		) {
			return;
		}
		// The since view judges by the file's units, as its header's state
		// does (CAR-218): it never closes while a counted unit is unmarked.
		// A card that shows a part closes when the mark finishes the part
		// (its own lines, read from the clusters shown), not the file.
		// With "Ignore whitespace" on, as its header counts it (byClusters):
		// whitespace-only pieces left don't keep it open, as without a part.
		const closing =
			expanded &&
			(sinceCard
				? !sinceCardFinishes([]) && sinceCardFinishes(changes)
				: part
					? partCloses(changes)
					: (props.unitsFinish?.(changes) ??
						finishes(shown.clusters, changes, sinceOnly)));
		if (closing) {
			// The clicked control is gone or swaps; keep focus in the header.
			toggleButton.current?.focus({ preventScroll: true });
			if (props.onFinished) props.onFinished();
			else setExpanded(false);
		}
		save(changes).catch((error: unknown) => {
			if (
				closing &&
				!isStale(error) &&
				!expandedNow.current &&
				!otherOpenNow.current &&
				onScreen(headerEl.current)
			) {
				setExpanded(true, true);
			}
		});
	};
	// Only an unreviewed cluster's box marks it reviewed: unchecking a reviewed
	// one or undoing a cross-off makes it unreviewed (R21).
	// The whole cluster (mixed or unreviewed → reviewed, reviewed →
	// unreviewed), or in the since view one piece of it (pieces.ts). A
	// piece's change keeps the cluster unreviewed until every line is
	// marked, so only the last piece finishes the file (fileFinish.ts).
	const toggle = (cluster: ClusterView, piece?: LineRanges) => {
		mark([toggleChange(cluster, piece)]);
	};
	// Crossing off a cluster (or a piece of it), or undoing it to
	// unreviewed (never reviewed).
	const crossOff = (cluster: ClusterView, piece?: LineRanges) => {
		mark([crossOffChange(cluster, piece)]);
	};
	// A since-view piece that owns no line of this snapshot: its own mark,
	// never a cluster's; like one, the last thing left finishes the file.
	const sinceMark = (piece: SincePiece, cross: boolean) => {
		if (props.since === undefined) return;
		// A piece of a cluster that also shows lines none of its own
		// (CAR-429): its lines on the cluster and the rest on the since mark,
		// as one.
		mark(
			sinceMarkChanges(
				file.clusters,
				piece,
				props.sinceMarks,
				props.since,
				file.path,
				cross,
			),
		);
	};
	const unreviewed = file.clusters.filter((c) => c.state === "unreviewed");
	// The since view's card that shows a part (CAR-538): what it marks,
	// finishes and resets is the part's alone.
	const sinceCard =
		props.since !== undefined && props.sinceAfter && props.sinceParts
			? props.sincePart
			: undefined;
	const sinceCardFile: SincePartFile | undefined =
		props.since !== undefined && props.sinceAfter && props.sinceParts
			? {
					clusters: file.clusters,
					pieces: props.sincePieces ?? [],
					marks: props.sinceMarks,
					since: props.since,
					path: file.path,
					interdiff: props.sinceInterdiff !== "unavailable",
					ignoreWs,
					parts: props.sinceParts,
					after: props.sinceAfter,
				}
			: undefined;
	const sinceCardFinishes = (changes: readonly StateChange[]) =>
		sinceCard !== undefined &&
		sinceCardFile !== undefined &&
		sincePartFinishes(sinceCardFile, sinceCard, changes);
	// A card that shows a part: something of the part is left (a line it
	// owns, or a file-level change it names, unmarked).
	const partLeftNow = () =>
		part !== undefined &&
		!partFinishes(file.clusters, part.pieces, part.whole, []);
	const partCloses = (changes: StateChange[]) => {
		if (!part) return false;
		const counted = new Set(byClusters.clusters.map((c) => c.key));
		const pieces = part.pieces.filter((p) => counted.has(p.key));
		const whole = part.whole.filter((k) => counted.has(k));
		return (
			!partFinishes(file.clusters, pieces, whole, []) &&
			partFinishes(file.clusters, pieces, whole, changes)
		);
	};
	// In the since view the file's pieces that own no line of its clusters
	// (gone, reverted, removed) are its too: the header's actions mark and
	// reset them with the clusters (CAR-155), on the file's since mark.
	const since = props.since;
	// ... and so are the rests of its clusters' pieces (lines none of the
	// cluster's, CAR-429), on the same since mark.
	const onlyPieces =
		since === undefined
			? []
			: sinceMarkSides(
					props.sincePieces ?? [],
					new Set(file.clusters.map((c) => c.key)),
				);
	// What finishing the file waits for besides its clusters (fileFinish.ts).
	const sinceOnly: SinceOnly | undefined =
		since === undefined
			? undefined
			: {
					marks: props.sinceMarks,
					since,
					path: file.path,
					pieces: onlyPieces,
				};
	const sinceChange = (action: SinceFileAction) =>
		since === undefined
			? []
			: [
					sinceFileChange(
						props.sinceMarks,
						since,
						file.path,
						onlyPieces,
						action,
					),
				].filter((c) => c !== null);
	// A piece with a rest that reads unreviewed (its owned lines and its
	// rest marked two ways, CAR-429) is left too, whatever its cluster says.
	const piecesLeft =
		sinceChange("reviewed").length > 0 ||
		(since !== undefined &&
			restLeft(
				file.clusters,
				props.sincePieces ?? [],
				props.sinceMarks,
				since,
				file.path,
			));
	const left = sinceCard
		? !sinceCardFinishes([])
		: part
			? partLeftNow()
			: unreviewed.length > 0 || piecesLeft;
	// Each action is a toggle: it marks what's unreviewed; once nothing is
	// (the file is finished: no cluster and no piece left), it resets its
	// own kind of mark, asking first; with none of its kind there is nothing
	// to do. A file finished by both kinds resets each kind from its own
	// button. Never a reset while anything is left (principle 2).
	// A since page's card resets its own share whenever any of it is marked
	// that kind, finished or not: a piece cut over two chapters, its shares
	// marked two ways, reads open on both cards, and the reset is how the
	// reviewer makes them agree (CAR-538). It shows while its mark has
	// nothing to do (sinceUndo).
	const resetOf = (kind: "reviewed" | "crossed-off") =>
		sinceCard && sinceCardFile
			? sincePartReset(sinceCardFile, sinceCard, kind)
			: left
				? []
				: part
					? partReset(file.clusters, part.pieces, part.whole, kind)
					: [
							...resetChanges(file.clusters, kind),
							...sinceChange(
								kind === "reviewed" ? "reset-reviewed" : "reset-crossed-off",
							),
						];
	const unCross = resetOf("crossed-off");
	const unReview = resetOf("reviewed");
	// What the reviewer already read stays reviewed, crossed off stays
	// crossed off (R21): only the unreviewed is marked. The since view
	// marks only what it shows (its pieces' lines): never a line the
	// reviewer can't see there, such as one the engine carried (CAR-333).
	// Without an interdiff, the since view shows every line (all new) and
	// nothing is line-carried: whole marks, as in the full diff.
	const wholeMarks =
		since === undefined || props.sinceInterdiff === "unavailable";
	// A file-level cluster (no lines) shows as its own row; in the since
	// view only when its change is new since (CAR-444), and then it is
	// marked whole with the rest.
	const levelSince =
		!wholeMarks && props.sinceInfo?.fileLevelSince === true
			? unreviewed.filter((c) => c.kind === "file")
			: [];
	// Mark remaining keeps every cross-off, carried or by hand (CAR-557);
	// Cross off file crosses off each cluster whole, as Undo cross-off resets.
	const wholeRest = (state: "reviewed" | "crossed-off"): StateChange[] =>
		state === "reviewed"
			? markRest(unreviewed)
			: unreviewed.map((c) => ({ key: c.key, state }));
	const markAll = (state: "reviewed" | "crossed-off"): StateChange[] => {
		// A card that shows a part: the lines the part owns, and the
		// file-level changes it names; never another line of a cluster, nor
		// another part's file-level change (spec's invariant, 6).
		if (sinceCard && sinceCardFile) {
			return sincePartMarks(sinceCardFile, sinceCard, state);
		}
		if (part) {
			return [
				...sinceMarkRest(unreviewed, part.pieces, state),
				...unreviewed
					.filter((c) => c.kind === "file" && part.whole.includes(c.key))
					.map((c) => ({ key: c.key, state })),
			];
		}
		const changes = [
			...(wholeMarks
				? wholeRest(state)
				: [
						...sinceMarkRest(unreviewed, props.sincePieces ?? [], state),
						...levelSince.map((c) => ({ key: c.key, state })),
					]),
			...sinceChange(state),
		];
		// Every piece left in one state, never its lines one way and its
		// rest another (CAR-429).
		return since === undefined || wholeMarks
			? changes
			: settleSinceMark(
					file.clusters,
					props.sincePieces ?? [],
					changes,
					props.sinceMarks,
					since,
					file.path,
					state,
				);
	};
	// Something left, but nothing the view shows (since view: lines only
	// the full diff shows): nothing to do here (CAR-333).
	// A since page's card without an interdiff draws none of its lines (the
	// since hunks are empty): its bulk marks would mark lines the reviewer
	// never saw, so they are off (the owner's rule: a bulk mark marks only
	// what the card shows).
	const drawsNothing =
		sinceCard !== undefined && props.sinceInterdiff === "unavailable";
	const markNone = (state: "reviewed" | "crossed-off") =>
		drawsNothing || (!marksPending && markAll(state).length === 0);
	// While something is left, a since card's reset shows only when its
	// mark has nothing to do: never both on one button. A card that draws
	// nothing resets nothing either: it offers no bulk control.
	const sinceUndo = (kind: "reviewed" | "crossed-off", un: StateChange[]) =>
		!drawsNothing &&
		un.length > 0 &&
		(!left || (!marksPending && markNone(kind)));
	const crossToggle = {
		undo: sinceCard ? sinceUndo("crossed-off", unCross) : unCross.length > 0,
		none:
			drawsNothing || (left ? markNone("crossed-off") : unCross.length === 0),
	};
	const reviewToggle = {
		undo: sinceCard ? sinceUndo("reviewed", unReview) : unReview.length > 0,
		none: drawsNothing || (left ? markNone("reviewed") : unReview.length === 0),
	};
	// A reset is never a finish: it only adds unreviewed clusters.
	const reset = (changes: StateChange[]) => {
		if (
			marksRefused({ readOnly: readOnly === true, carriesWait, ignored: false })
		)
			return;
		save(changes).catch(() => {});
	};
	const path = displayPath(file);
	// The header's +n −m: a card's part's, else the file's.
	const headCount = part
		? { additions: part.added, deletions: part.removed }
		: sinceSent && props.sinceCount
			? props.sinceCount
			: file;
	// One sentence for the header's status, counts and progress. The counts
	// are the same in every unit; only the progress follows it.
	const status = fileStatus(shown);
	const sentence = describeFileProgress(props.counted ?? shown, props.unit);
	const summary = [
		sentence.startsWith(status) ? null : status,
		lineCount(headCount),
		sentence,
		leftOut > 0 ? whitespaceLeftOutLabel() : null,
		file.lfs ? LFS_LABEL : null,
	]
		.filter(Boolean)
		.join(" · ");
	const idle = left
		? // The since view: nothing it shows is left (what is, unchanged
			// since, is the full diff's alone: CAR-444).
			emptyTip(`Nothing to read since PS${since}`)
		: emptyTip(
				(partFile ?? file).clusters.length === 0 && onlyPieces.length === 0
					? "No clusters in this file"
					: "Nothing unreviewed",
			);

	// Every thread of the file on the viewed head, hunks or not: a closed
	// file's header counts them all.
	const mine = props.threads
		? fileThreads(props.threads.threads, file.path, props.threads.snapshotHead)
		: [];
	// The header's threads: file comments, and lines the diff can't show,
	// never dropped. A closed file's hunks aren't read (first open stays
	// light): a binary or submodule file's line threads are flagged from the
	// file alone; a line past the end shows once the file is opened.
	// The since view's compared patch set's head (CAR-233: threads made
	// there on a line only it had show on its removed row).
	const sinceSession = useQuery({ ...sessionQuery, enabled: false }).data;
	const earlierHead =
		props.since === undefined
			? undefined
			: sinceSession?.patchsets.find((p) => p.number === props.since)?.head;
	// The Rendered view shows every line (its document: the hunks and the
	// file's unchanged lines), so its line threads are placed on them, each
	// shown under the block holding its line (MarkdownView); only what no
	// line of either side is stays in the header. Until the document is in,
	// none is placed (the view shows its skeleton).
	const documentIn =
		markdown && hunks.data && (documentLength === 0 || documentLines.data)
			? hunks.data
			: null;
	const placedHunks = markdown ? documentIn : hunkData;
	// Its document can't be read (the view shows the error): its line
	// threads go to the header, never dropped while it says so.
	const documentFailed = markdown && (hunks.isError || documentLines.isError);
	const placedContext =
		markdown && documentIn ? (documentLines.data ?? []) : [];
	const placedNoLines =
		file.binary ||
		file.submodule ||
		(linesHidden && (!markdown || documentFailed));
	const filePlacement = props.threads
		? placeOnView({
				threads: props.threads.threads,
				path: file.path,
				snapshotHead: props.threads.snapshotHead,
				placements: props.threads.placements,
				hunks: placedHunks,
				context: placedContext,
				noLines: placedNoLines,
				since: props.since,
				clusters: file.clusters,
				earlierHead,
				earlierPending: props.threads.earlierPending,
			})
		: null;
	const header = filePlacement?.header ?? [];
	// A Mermaid diagram shows no lines: the threads Text would place on a
	// line of this view (full diff or since), for its chip.
	const mermaidLineThreads =
		renderer === "mermaid" && props.threads && hunks.data
			? threadsOnLines(
					placeOnView({
						threads: props.threads.threads,
						path: file.path,
						snapshotHead: props.threads.snapshotHead,
						placements: props.threads.placements,
						hunks: hunks.data,
						context: [],
						noLines: false,
						since: props.since,
						clusters: file.clusters,
						earlierHead,
						earlierPending: props.threads.earlierPending,
					}),
				)
			: [];
	// The threads the tracer couldn't place here: listed under the header.
	const fates = filePlacement?.fates ?? [];
	// The file bubble's row is open (its threads and Comment on file).
	const [fileOpen, setFileOpen] = useState(false);
	// The closed header's count was used: once the file's hunks are in (and
	// with them which lines the diff can't show), open the file bubble if it
	// has threads, and focus it (the header's count is gone).
	const [fromHeader, setFromHeader] = useState(false);
	const [focusFile, setFocusFile] = useState(false);
	const hunksSettled = !expanded || !hunksPending;
	useEffect(() => {
		if (!fromHeader || !expanded || !hunksSettled) return;
		setFromHeader(false);
		if (header.length > 0) setFileOpen(true);
	}, [fromHeader, expanded, hunksSettled, header.length]);
	const fileThreadsId = useId();
	// The file bubble flags a line it holds that the diff can't show; the
	// closed header, any thread of the file that isn't on a line.
	const headerFlag = header.some((h) => h.reason === "unplaced");
	// A resolved thread asks for nothing (a quiet line): the closed header
	// flags unresolved ones only, wherever they ended up.
	const unplaced =
		header.some((h) => h.reason === "unplaced" && !h.thread.resolved) ||
		fates.some((f) => !f.thread.resolved);
	// Resolve closes a file thread to the file bubble (resolveCollapse.ts).
	const collapse = useResolveCollapse<"file">(props.threads?.threads, {
		open: () => setFileOpen(true),
		close: () => setFileOpen(false),
		focus: () => setFocusFile(true),
		element: () =>
			document.querySelector(`[aria-controls="${CSS.escape(fileThreadsId)}"]`),
	});
	// New comments on the whole file, open or closed: under the header,
	// where file threads show; on another head (gone): kept as orphans.
	const session = useQuery({ ...sessionQuery, enabled: false }).data;
	const snapshotHead =
		props.threads?.snapshotHead ?? session?.snapshotHead ?? "";
	const drafts = useDrafts();
	const composers = useComposers();
	const fileItems = useMemo(
		() =>
			threadsOn
				? newThreadItems(drafts, composers).filter(
						(i) => i.span.subject === "file" && i.span.path === file.path,
					)
				: [],
		[drafts, composers, file.path, threadsOn],
	);
	// One carrying an agent conversation whose card is on screen: drawn in
	// that card (pendingThread.ts), not again here.
	const heldByCard = useHeldByCard();
	// As DiffBody's: only one on the head shown (the one a card draws).
	const shownFileItems = fileItems.filter((i) =>
		shownOutsideCard(i, snapshotHead, heldByCard),
	);
	const writer = useThreadWriter();
	// The head moved under a file comment being written: it moves along (a
	// file comment doesn't depend on lines); one only opened just closes.
	// One carrying an agent conversation stays on its version while that
	// takes comments, else closes or stays an orphan (onHeadMove).
	useEffect(() => {
		if (!snapshotHead) return;
		for (const item of fileItems) {
			if (item.span.commit === snapshotHead || item.sending) continue;
			const typed = !!writer.drafts.newThread(item.clientId);
			// One carrying an agent conversation: onHeadMove (never moved).
			if (item.agentThread) {
				if (onHeadMove(session, item.span.commit, typed) === "close") {
					closeComposer(item.clientId);
				}
				continue;
			}
			if (typed) {
				writer.drafts.retarget(item.clientId, snapshotHead);
			} else closeComposer(item.clientId);
		}
	}, [fileItems, snapshotHead, writer, session]);

	const fileComment = useFileComment(file, snapshotHead, readOnly);
	const openFileThreads = useCallback(() => setFileOpen(true), []);

	// The reviewer's agent threads on the file (FilesPage reads them): those
	// on the whole file, and lines the diff can't show, beside the file's
	// comment threads with their own bubble; and Ask agent on the file.
	const agentRead = useQuery({ ...agentThreadsQuery, enabled: false }).data
		?.threads;
	const agentAll = threadsOn ? agentRead : undefined;
	// Each where the tracer put it in the viewed head (as GitHub's threads
	// are), else where it was asked.
	const agentPlacing = useAgentPlacing();
	const agentPlacements = agentPlacing.placements;
	const agentPlaceables = useMemo(
		() => shownAgentPlaceables(agentAll ?? [], snapshotHead, agentPlacing),
		[agentAll, snapshotHead, agentPlacing],
	);
	// Every agent thread on the file: those the tracer couldn't place in
	// it listed with their fate; those it has no place for (not in yet,
	// failed) and asked on an earlier head in the lead row, outdated.
	// One the tracer put outside the comparison is listed after the files
	// (AgentNotInComparison), never here.
	const agentEarlier = useMemo(
		() =>
			earlierAgentPending(
				agentAll ?? [],
				snapshotHead,
				agentPlacing,
				earlierHead,
			),
		[agentAll, snapshotHead, agentPlacing, earlierHead],
	);
	const agentMineP = agentPlaceables.filter(
		(p) =>
			p.path === file.path && agentPlacements?.get(p.id)?.kind !== "outside",
	);
	const agentMine = agentMineP.map((p) => p.thread);
	const agentOutdated = snapshotHead
		? agentMineP.filter((p) => p.commit !== snapshotHead).map((p) => p.thread)
		: [];
	const agentPlaced = snapshotHead
		? placeOnView({
				threads: agentPlaceables,
				path: file.path,
				snapshotHead,
				placements: agentPlacements,
				// As the review threads: a Rendered file's on its document.
				hunks: placedHunks,
				context: placedContext,
				noLines: placedNoLines,
				since: props.since,
				clusters: file.clusters,
				earlierHead,
				// As DiffBody: on the removed row of a line only that patch
				// set had, never in the header too.
				earlierPending: agentEarlier,
			})
		: null;
	const agentHeader = agentPlaced?.header ?? [];
	// A card that shows a part (CAR-537): the closed header counts the
	// threads this card shows. Once the hunks are in, a thread placed on a
	// line or hidden-lines row the card doesn't draw (partShown) is the
	// other card's; before, one on a changed line another part owns
	// (partMayShow). File threads, unplaced ones and those still placing
	// show on every card of the file, as today. A since page's card
	// (CAR-539) places a line by what the since model knows of its part's
	// lines (sincePartPlaces); a line that can't be placed so counts on the
	// file's first card alone, never on two cards and never on none.
	// The file's first card in the since view: its first part's.
	const sinceFirstCard =
		sinceSent !== undefined &&
		(props.sinceParts?.[0]?.chapter ?? sinceSent.chapter) === sinceSent.chapter;
	const partHere = <T extends Placeable & { id?: string }>(
		threads: T[],
		placed: FilePlacement<T> | null,
		placements: Placements | null | undefined,
	): T[] => {
		const shownPart = part && !part.entire ? part : sinceSent;
		if (!shownPart) return threads;
		const seen = part ? partSeen : sinceSeen;
		if (seen && placed && hunkData) {
			// By id: a placement may hold a re-anchored copy of a thread.
			const away = new Set<T | string>();
			const hide = (t: T) => away.add(t.id ?? t);
			for (const [key, list] of placed.end) {
				const [side, n] = key.split(":");
				if (!seen.line(side as "LEFT" | "RIGHT", Number(n))) {
					for (const t of list) hide(t);
				}
			}
			for (const [index, list] of placed.gaps) {
				if (!seen.gap(index)) for (const t of list) hide(t);
			}
			return threads.filter((t) => !away.has(t.id ?? t));
		}
		return threads.filter((t) => {
			const traced = t.id === undefined ? undefined : placements?.get(t.id);
			if (traced?.kind === "pending" || traced?.kind === "unplaced") {
				return true;
			}
			if (t.subject === "file" || !t.anchor) return true;
			if (sinceSent) {
				// Anchored on another commit: its line isn't the head's.
				const placed =
					t.commit === snapshotHead
						? sincePartPlaces(
								file.clusters,
								sinceSent,
								props.sincePieces ?? [],
								t.anchor.side,
								t.anchor.line,
							)
						: undefined;
				return placed ?? sinceFirstCard;
			}
			// Anchored on another commit (outdated, or an agent conversation
			// asked on an earlier one): its line number isn't the viewed
			// head's, so it counts on every card until the hunks place it.
			if (t.commit !== snapshotHead) return true;
			return partMayShow(
				file.clusters,
				shownPart,
				t.anchor.side,
				t.anchor.line,
			);
		});
	};
	const mineHere = partHere(mine, filePlacement, props.threads?.placements);
	const agentHere =
		part || sinceSent
			? partHere(agentMineP, agentPlaced, agentPlacements).map((p) => p.thread)
			: agentMine;
	// Resolved ones after the rest (shownAgentPlaceables' order), muted.
	const agentFates = new Map(
		(agentPlaced?.fates ?? []).map(
			(f) => [f.thread.thread, f.placement] as const,
		),
	);
	// The since view's word on each one whose line it has no row for (CAR-255).
	const agentNotHere = new Map(
		agentHeader.flatMap((h) =>
			h.notHere
				? [
						[
							h.thread.thread,
							{ notHere: h.notHere, since: props.since },
						] as const,
					]
				: [],
		),
	);
	const agentGroups = [
		{ reason: "fate" as const, threads: [...agentFates.keys()] },
		...(["file", "unplaced"] as const).map((reason) => ({
			reason,
			threads: agentHeader
				.filter((h) => h.reason === reason)
				.map((h) => h.thread.thread),
		})),
		{ reason: "outdated" as const, threads: agentOutdated },
	].filter((g) => g.threads.length > 0);
	const agentLead = agentGroups.flatMap((g) => g.threads);
	// While the placements load: this file's agent threads asked on
	// another head wait, and its agent bubble spins where they will show.
	const agentWaitingHere = useMemo(
		() =>
			agentPlacing.pending && snapshotHead
				? agentWaiting(agentAll ?? [], snapshotHead, agentPlacing).filter(
						(p) => p.path === file.path || p.path === file.oldPath,
					)
				: [],
		[agentPlacing, agentAll, snapshotHead, file.path, file.oldPath],
	);
	const agentLoading = agentWaitingHere.length > 0;
	const [agentOpen, setAgentOpen] = useState(false);
	const agentThreadsId = useId();
	const agentFileItems = useAgentComposers().filter(
		(c) => threadsOn && c.span.subject === "file" && c.span.path === file.path,
	);
	const agentPending = useAgentWrites().pending;
	// Comments over the image (CAR-165): the file's threads, open agent
	// questions and composers with a box it draws are its bubbles, any other
	// is in the lists below as on any file. The commit each side shows says
	// which image a box is on.
	const viewedSet = session?.patchsets?.find((p) => p.revision === revision);
	const written: Written[] = [
		...shownFileItems.map((i) => ({
			kind: "comment" as const,
			id: i.clientId,
			span: i.span,
			text: i.text,
			sending: i.sending,
		})),
		...agentFileItems.map((i) => {
			const write = agentPending.get(i.clientId);
			return {
				kind: "agent" as const,
				id: i.clientId,
				span: i.span,
				text: i.text,
				sending: write !== undefined && !write.error,
			};
		}),
	];
	const over = useRegionComments({
		section: sectionEl,
		threads: header.map((h) => h.thread),
		asked: agentLead.flatMap((t) =>
			!t.resolved && t.anchor.subject === "file" && t.anchor.region
				? [{ id: t.id, region: t.anchor.region }]
				: [],
		),
		written,
		commits: {
			old:
				props.since !== undefined
					? earlierHead
					: (viewedSet?.mergeBase ?? session?.snapshotBase),
			new: viewedSet?.head ?? (snapshotHead || undefined),
		},
		comment: fileComment,
		head: snapshotHead,
	});
	const listed = header.filter((h) => !over.drawn(h.thread.id));
	const agentListed = agentGroups
		.map((g) => ({
			...g,
			threads: g.threads.filter((t) => !over.drawn(agentKey(t.id))),
		}))
		.filter((g) => g.threads.length > 0);
	/** Where a composer is drawn when not in the lists: its bubble, or under the image's toolbar. */
	const placeOfWritten = new Map(
		written.flatMap((w) => {
			const boxed = w.span.region !== undefined && over.boxed(w.span.region);
			if (boxed) return [[w.id, draftKey(w.id)] as const];
			return over.inBar(w) ? [[w.id, "bar"] as const] : [];
		}),
	);
	const inLists = (id: string) => !placeOfWritten.has(id);
	// A card asked for among the file bubble's threads, or its agent
	// bubble's (threadFocus: a Threads tab row, a link to a conversation
	// held here, a whole file's, unplaced, outdated or gone): that bubble
	// opens, so the card shows and takes it. One held on a line of a file
	// shown without its lines (an SVG as Image): the file shows as Text for
	// the view (useLineTargetText), and the line's bubble takes the card, as
	// for a find step or a thread link.
	const onHiddenLine = (id: string) =>
		linesHidden &&
		!markdown &&
		asText.textable &&
		(header.some((h) => h.reason === "unplaced" && h.thread.id === id) ||
			agentHeader.some(
				(h) => h.reason === "unplaced" && h.thread.thread.id === id,
			));
	useFocusAmong(onHiddenLine, asText.show);
	useFocusAmong(
		(id) => !onHiddenLine(id) && listed.some((h) => h.thread.id === id),
		() => {
			collapse.toggled("file");
			setFileOpen(true);
		},
	);
	useFocusAmong(
		(id) =>
			!onHiddenLine(id) &&
			agentListed.some((g) => g.threads.some((t) => t.id === id)),
		() => setAgentOpen(true),
	);
	const agentComposer = (c: (typeof agentFileItems)[number]) => (
		<AgentComposer
			key={c.clientId}
			clientId={c.clientId}
			span={c.span}
			quote={file.path}
			comment={{ readOnly, ...headFacts(c.span, snapshotHead) }}
			picking={over.picking(c.clientId)}
		/>
	);
	const agentItemsListed = agentFileItems.filter((c) => inLists(c.clientId));
	const agentComposers = agentItemsListed.length > 0 && (
		<div data-testid="file-agent-composers" className="space-y-2">
			{agentItemsListed.map(agentComposer)}
		</div>
	);
	// File comments being written, and drafts from an earlier head.
	const newItem = (item: NewThreadItem) =>
		item.span.commit === snapshotHead ? (
			<NewThread
				key={item.clientId}
				item={item}
				quote={file.path}
				onPosted={() => {
					// Where it lands: over the image, or in the file's list.
					if (placeOfWritten.get(item.clientId) !== draftKey(item.clientId))
						setFileOpen(true);
				}}
				picking={over.picking(item.clientId)}
			/>
		) : (
			<OrphanDraft
				key={item.clientId}
				label="Written on an earlier version"
				text={item.text}
				onDiscard={() => writer.discard(newThreadKey(item.clientId))}
			/>
		);
	const itemsListed = shownFileItems.filter((i) => inLists(i.clientId));
	const newItems = (
		<div data-testid="file-new-threads" className="space-y-2">
			{itemsListed.map(newItem)}
		</div>
	);
	/** A comment over the image, drawn in its slot there (its bubble open), with the diff's own contexts. */
	const inSlot = (key: string, id: string, card: ReactNode) => {
		const el = over.slots.get(key);
		return el ? createPortal(card, el, id) : null;
	};
	const overImage = (
		<>
			{header.map((h) =>
				inSlot(
					h.thread.id,
					h.thread.id,
					over.drawn(h.thread.id) && (
						<ThreadBlock
							readId={props.threads?.readId ?? ""}
							thread={h.thread}
							region={over.numbered.get(h.thread.id)}
							onResolved={over.onResolved}
							closable
						/>
					),
				),
			)}
			<PendingPosted onPosted={openFileThreads}>
				{agentGroups.flatMap((g) =>
					g.threads.map((t) =>
						inSlot(
							agentKey(t.id),
							t.id,
							<AgentThreadCards
								threads={[t]}
								outdated={g.reason === "outdated"}
								closable
							/>,
						),
					),
				)}
			</PendingPosted>
			{shownFileItems.map((i) => {
				const at = placeOfWritten.get(i.clientId);
				return at && inSlot(at, i.clientId, newItem(i));
			})}
			{agentFileItems.map((c) => {
				const at = placeOfWritten.get(c.clientId);
				return at && inSlot(at, c.clientId, agentComposer(c));
			})}
		</>
	);
	/**
	 * The file bubble, on the diff's first row: file comments and lines the
	 * diff can't show. Opened, its row has their threads and Comment on
	 * file; with none it is an outline that starts a comment at once.
	 */
	const fileShown = listed.filter((h) => collapse.shows(h.thread));
	// Every thread it counts is over the image: nothing for its row to open.
	const allOver = header.length > 0 && listed.length === 0;
	const listOpen = fileOpen && !allOver;
	const overOpen = over.slots.size > (over.slots.has("bar") ? 1 : 0);
	const lead: FileLead = {
		// A lone file thread's Resolve beside its bubble takes a slot too.
		count:
			(agentLead.length > 0 || agentLoading ? 2 : 1) +
			bubbleSlotsOf(header.map((h) => h.thread)) -
			1,
		bubble: (
			<>
				<ThreadBubble
					inline
					file
					resolve
					threads={header.map((h) => h.thread)}
					// Its line threads wait for the hunks (which rows they're on): it
					// spins till then, never an outline that reads as none.
					loading={
						(props.threadsLoading && !props.threads) ||
						(expanded && hunksPending)
					}
					where="on this file"
					label={
						fileComment.ok === true
							? "Comment on file"
							: `Comment on file — ${fileComment.ok}`
					}
					flagged={headerFlag}
					focus={focusFile}
					onFocused={() => setFocusFile(false)}
					open={listOpen}
					controls={listOpen ? fileThreadsId : undefined}
					onToggle={() => {
						if (allOver) {
							const threads = header.map((h) => h.thread);
							const to = threads.find((t) => !t.resolved) ?? threads[0];
							if (to) over.show(to.id);
							return;
						}
						if (header.length === 0 && over.start()) return;
						if (!fileOpen && header.length === 0 && fileComment.ok === true) {
							openComposer(fileComment.span);
						}
						collapse.toggled("file");
						setFileOpen(!fileOpen);
					}}
				/>
				{(agentLead.length > 0 || agentLoading) && (
					<AgentBubble
						inline
						threads={agentLead}
						loading={agentLoading && agentLead.length === 0}
						where="on this file"
						open={agentOpen && agentListed.length > 0}
						controls={
							agentOpen && agentListed.length > 0 ? agentThreadsId : undefined
						}
						onToggle={() => {
							const first = agentLead[0];
							if (agentListed.length === 0 && first)
								over.show(agentKey(first.id));
							else setAgentOpen(!agentOpen);
						}}
					/>
				)}
			</>
		),
		// With no threads the bubble itself is the composer entry: the row's
		// button shows only beside threads, or to say why commenting is off.
		row: (columns, rail) => (
			<>
				{overImage}
				{(listOpen && (listed.length > 0 || fileComment.ok !== true)) ||
				itemsListed.length > 0 ? (
					<FileThreadsRow
						id={fileThreadsId}
						columns={columns}
						rail={rail}
						threads={
							listOpen && props.threads
								? fileShown.map((h, i) => (
										<ThreadBlock
											key={h.thread.id || `#${i}`}
											readId={props.threads?.readId ?? ""}
											thread={h.thread}
											region={over.numbered.get(h.thread.id)}
											unplaced={h.reason === "unplaced"}
											notHere={
												h.notHere && {
													notHere: h.notHere,
													since: props.since,
												}
											}
											onResolved={(t, from) =>
												collapse.resolved({
													key: "file",
													thread: t,
													shown: fileShown.map((s) => s.thread),
													from,
												})
											}
										/>
									))
								: null
						}
						composers={itemsListed.length > 0 ? newItems : null}
						comment={
							listOpen && shownFileItems.length === 0 ? (
								<FileCommentButton
									file={file}
									commit={snapshotHead}
									readOnly={readOnly}
									start={over.start}
								/>
							) : null
						}
					/>
				) : null}
				{agentOpen && (
					// Comment on a file conversation's card: its thread opens in the bubble.
					<PendingPosted onPosted={openFileThreads}>
						{agentListed.map((g, i) => (
							<AgentThreadRow
								key={g.reason}
								id={i === 0 ? agentThreadsId : undefined}
								threads={g.threads}
								place={{ columns }}
								rail={rail}
								unplaced={g.reason === "unplaced"}
								notHere={g.reason === "unplaced" ? agentNotHere : undefined}
								outdated={g.reason === "outdated"}
								fates={g.reason === "fate" ? agentFates : undefined}
							/>
						))}
					</PendingPosted>
				)}
				{agentComposers && (
					<TailRow testId="agent-composer-row" place={{ columns }} rail={rail}>
						{agentComposers}
					</TailRow>
				)}
			</>
		),
	};

	// Today's body (text, binary), or with its lines hidden (an image, a
	// rendered Markdown file).
	// In the Table view its rows show cells (TableContext, CAR-437). The
	// provider is always there, so a switch keeps the rows (CAR-345).
	const body = (linesHidden?: true) => (
		<TableContext.Provider value={table.state}>
			<DiffBody
				lead={threadsOn ? lead : undefined}
				file={file}
				revision={revision}
				// Hidden while the answer is on its way, too (CAR-503).
				fileLevelHidden={
					!wholeMarks && props.sinceInfo?.fileLevelSince !== true
				}
				onToggle={toggle}
				onCrossOff={crossOff}
				onMark={mark}
				part={part}
				sincePart={sinceCard}
				sinceParts={props.sinceParts}
				sinceChaptersOf={props.sinceChaptersOf}
				chapterOf={props.chapterOf}
				chapterLabel={props.chapterLabel}
				onChapter={props.onChapter}
				landing={props.landing}
				threads={props.threads}
				headSure={props.headSure}
				find={props.find}
				from={props.since}
				kinds={props.sinceInfo?.kinds}
				onSinceMark={sinceMark}
				sinceMarks={props.sinceMarks}
				readOnly={readOnly}
				linesHidden={linesHidden}
				linesElsewhere={linesHidden && markdown}
				sincePieces={props.sincePieces}
				sinceAnswer={sinceAnswer}
				marksWaiting={carriesWait}
			/>
		</TableContext.Provider>
	);

	return (
		<section
			ref={sectionEl}
			id={cardDomId(card)}
			style={{ "--file-head": `${headHeight}px` } as CSSProperties}
			data-card={card}
			data-file-index={file.index}
			aria-busy={props.landingBusy || undefined}
			// How the body shows it (renderers/), open or closed.
			data-renderer={renderer}
			data-path={file.path}
			// No threads in it (a review artifact): the selection bar offers none.
			data-no-threads={threadsOn ? undefined : ""}
			aria-label={file.path}
			// When it takes marks again (`performance.now()`), for tests to wait on.
			data-marks-from={marksFrom(ignoreMarksUntil, expanded && !bodyIn)}
			// A bubble over a small image runs past the file: over what follows,
			// under this file's own pinned bars (index.css).
			data-bubbles={overOpen || undefined}
			className={`rounded-lg border bg-surface ${overOpen ? "rounded-none" : "overflow-clip"} ${
				shown.done ? "border-ok-fill/50" : "border-line"
			}`}
		>
			{/* The ▸ button is the keyboard's way; a click anywhere else opens a closed file too. */}
			{/* biome-ignore lint/a11y/noStaticElementInteractions: see above. */}
			<header
				ref={headerEl}
				data-finished={shown.done || undefined}
				onClick={(event) => {
					if (expanded || !opensFile(event)) return;
					setExpanded(true);
				}}
				// Square corners: the section clips them at the top, and a stuck
				// header must not let lines show through. Finished (every cluster
				// reviewed or crossed off): an opaque green wash and a green left
				// edge, so unreviewed files stand out while scrolling.
				// The splash's band takes the header's background (--splash-bg) at
				// the state's strength (--splash-band); sticky or relative, the
				// header isolates so splash and band stay behind its content.
				className={`@container isolate border-b border-line px-1.5 ${
					shown.done
						? "bg-ok-wash shadow-[inset_3px_0_0_var(--color-ok-fill)] [--splash-band:var(--splash-band-finished)] [--splash-bg:var(--color-ok-wash)]"
						: "bg-raised [--splash-bg:var(--color-raised)]"
				} ${
					expanded
						? "sticky top-[calc(var(--app-header,0px)+var(--files-bar,0px))] z-10"
						: "relative"
				}`}
			>
				{/* Paint from the left, the same for a path every time, as a
				    tint under a band of the header's own colour across the
				    whole header (on a phone, across all its rows). Both start
				    past the finished header's 3px green edge, which is the
				    header's own shadow and would sit under them. */}
				<Splash
					seed={file.path}
					tint
					dried={shown.done}
					className="inset-y-0 right-0 left-[3px] @lg:right-auto @lg:w-[min(40%,520px)]"
					band="inset-y-0 right-0 left-[3px]"
				/>
				{/*
				 * DOM (and tab) order is the narrow layout's: the path and counts on
				 * their own row, everything else below it. Wide headers are one row, reordered
				 * to toggle, path and counts, actions, progress.
				 */}
				<Tooltip content={summary} describe={false}>
					{(summaryTrigger) => (
						<div className="flex min-h-11 flex-wrap items-center gap-x-1.5 pt-1 @lg:flex-nowrap @lg:pt-0 @2xl:gap-x-3">
							<div className="flex min-w-0 flex-1 basis-full items-center gap-1.5 @lg:order-3 @lg:basis-0">
								<ChangeKindIcon file={file} tooltip />
								<PathScroller
									text={path}
									marks={props.pathFind}
									fade={shown.done ? "from-ok-wash" : "from-raised"}
									kind={
										file.status === "renamed"
											? "Renamed"
											: changeKindLabel(file)
									}
								/>
								{file.lfs && <LfsIcon />}
								{props.extra && (
									<span
										data-testid="file-extra"
										className="flex shrink-0 items-center"
									>
										{props.extra}
									</span>
								)}
								{/* Beside the path, so a phone's second row keeps its room. */}
								<ChangeCount file={headCount} hover={summaryTrigger} />
							</div>
							{/* What happened since the compared patch set; a spinner
							    while the engine computes (never no chips that read as
							    nothing changed). A row of its own below @lg, so the path
							    keeps its width on a phone (principle 5). */}
							{(props.sinceInfo || props.sincePending) && (
								<span
									data-testid="since-chips"
									aria-busy={props.sincePending || undefined}
									className="flex min-h-5 basis-full flex-wrap items-center gap-1 @lg:order-4 @lg:basis-auto"
								>
									{props.sincePending && !props.sinceInfo ? (
										<Spinner label="Computing what changed" size={12} />
									) : (
										<SinceChips info={props.sinceInfo} since={props.since} />
									)}
								</span>
							)}
							<button
								ref={toggleButton}
								type="button"
								aria-expanded={expanded}
								aria-label={expanded ? "Collapse file" : "Expand file"}
								data-file-toggle
								onClick={() => {
									// Just opened by a move-on under the pointer: a double
									// click's second click mustn't close it unseen.
									if (expanded && marksIgnored()) return;
									setExpanded(!expanded);
								}}
								className="flex h-10 w-10 shrink-0 items-center justify-center rounded text-muted hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent @lg:order-1"
							>
								{props.landingBusy ? (
									<Spinner label="Finding the line" size={14} />
								) : expanded ? (
									"▾"
								) : (
									"▸"
								)}
							</button>
							{/* A finish blooms on the toggle (no status icon: CAR-533). */}
							<FileBloom
								done={shown.done}
								path={file.path}
								anchor={toggleButton}
								view={`${props.since ?? "full"}|${ignoreWs}`}
							/>
							<div className="ml-auto flex shrink-0 items-center gap-1.5 @lg:order-5">
								{!expanded && (agentHere.length > 0 || agentLoading) && (
									<AgentBubble
										threads={agentHere}
										loading={agentLoading && agentHere.length === 0}
										where="in this file"
										open={false}
										onToggle={() => {
											if (agentLead.length > 0) setAgentOpen(true);
											setExpanded(true);
										}}
									/>
								)}
								{!expanded && mineHere.length > 0 && (
									// Closed: every thread in the file (with a part, every
									// one this card shows); opening it shows them (the
									// file bubble's opened when it has some).
									<ThreadBubble
										threads={mineHere}
										where="in this file"
										flagged={unplaced}
										open={false}
										onToggle={() => {
											setFromHeader(true);
											setFocusFile(true);
											setExpanded(true);
										}}
									/>
								)}
								{layoutEditable && layoutViews(file) !== null && (
									<ResetLayout
										pending={layoutEdit.pending === "reset"}
										busy={layoutEdit.pending !== null}
										onReset={() => void layoutEdit.run({ op: "reset" })}
									/>
								)}
								<FileMarkActions
									cross={crossToggle}
									review={reviewToggle}
									readOnly={readOnly}
									// A card that draws nothing still has lines to read: no
									// "nothing to read" tip there, but why its marks are off
									// (CAR-539).
									idle={
										drawsNothing && left
											? `No interdiff from PS${since}: read these lines on the full diff`
											: idle
									}
									ignoreClicksUntil={ignoreMarksUntil}
									pending={marksPending}
									resetPending={carriesWait === "pending"}
									failed={carriesWait === "failed" ? FAILED_TIP : undefined}
									onMark={(state) => mark(markAll(state))}
									onReset={(kind) =>
										reset(kind === "reviewed" ? unReview : unCross)
									}
								/>
							</div>
							{leftOut > 0 && (
								// A slot as wide as its touch target on a phone, so the
								// target never lies over the buttons or the meter.
								<span
									data-testid="ws-left-out-slot"
									className="flex shrink-0 items-center justify-center pointer-coarse:size-10 @lg:order-6"
								>
									<WhitespaceLeftOut count={leftOut} slot />
								</span>
							)}
							<FileProgress
								file={props.counted ?? shown}
								unit={props.unit}
								summary={summary}
								trigger={summaryTrigger}
							/>
						</div>
					)}
				</Tooltip>
			</header>
			{!expanded && shownFileItems.length > 0 && (
				// Closed: a file comment being written stays in sight.
				<div className="border-b border-line bg-canvas p-2">{newItems}</div>
			)}
			{expanded && props.notes?.(sideBySideOn)}
			{expanded && props.threads && (
				<WaitingThreads waiting={filePlacement?.waiting ?? []} />
			)}
			{expanded && props.threads && (
				<UnplacedThreads
					fates={fates}
					readId={props.threads.readId}
					path={file.path}
					fileIndex={file.index}
				/>
			)}
			{!expanded && agentComposers && (
				<div className="border-b border-line bg-canvas p-2">
					{agentComposers}
				</div>
			)}
			{expanded &&
				(markdown ? (
					<MarkdownView
						file={file}
						revision={revision}
						sideBySide={sideBySideOn}
						readOnly={readOnly}
						marksWaiting={carriesWait}
						onToggle={toggle}
						onCrossOff={crossOff}
						onMark={mark}
						threads={props.threads}
						placement={filePlacement}
						headSure={props.headSure}
						find={props.find}
						landing={props.landing}
						view={viewSwitch(false)}
						head={body(true)}
						{...view.markdown}
						agentPlacement={agentPlaced}
						from={props.since}
						kinds={props.sinceInfo?.kinds}
						sinceAnswer={sinceAnswer}
						onSinceMark={sinceMark}
						sinceMarks={props.sinceMarks}
						files={props.files}
					/>
				) : renderer === "mermaid" ? (
					<ViewBox
						top={
							<MermaidParts
								file={file}
								revision={revision}
								from={props.since}
								view={viewSwitch(false)}
								inline={!sideBySideOn}
								onFailed={view.mermaid.onFailed}
								lineThreads={mermaidLineThreads}
							/>
						}
						below={body(true)}
					/>
				) : linesHidden ? (
					<ViewBox
						image={imageState}
						top={
							<ImageParts
								file={file}
								revision={revision}
								from={props.since}
								sideBySide={sideBySideOn}
								view={viewSwitch(imageModes)}
								onState={setImageState}
								regions={over.regions}
							/>
						}
						below={body(true)}
					/>
				) : (
					linesView(
						switchRow && (
							<>
								{viewSwitch(imageModes)}
								{table.state?.status === "ready" && (
									<TableHeader
										table={table.state.table}
										sideBySide={sideBySideOn}
									/>
								)}
							</>
						),
						body(),
					)
				))}
		</section>
	);
}

/**
 * A file's threads placed on the rows its view shows (`hunks`, and for a
 * Rendered document its unchanged lines, `context`), FileDiff's and
 * GoneFile's alike: in the since view, LEFT through the full diff's
 * clusters (`sinceLeft`) and the compared patch set's own lines on their
 * removed rows (`sinceEarlier`, CAR-233), so the header holds what no row
 * can.
 */
function placeOnView<T extends Placeable>(args: {
	threads: T[];
	path: string;
	snapshotHead: string;
	placements?: Placements | null;
	hunks: FileHunks | null;
	context: DiffLine[];
	noLines: boolean;
	since: number | undefined;
	clusters: FileView["clusters"];
	earlierHead: string | undefined;
	earlierPending?: readonly T[];
}): FilePlacement<T> {
	return placeThreads({
		threads: args.threads,
		path: args.path,
		snapshotHead: args.snapshotHead,
		hunks: args.hunks,
		loadedContext: args.context,
		noLines: args.noLines,
		placements: args.placements,
		...(args.since === undefined
			? {}
			: {
					sinceLeft: sinceLeft(args.clusters, args.hunks?.hunks),
					...(args.earlierHead === undefined
						? {}
						: {
								sinceEarlier: sinceEarlier(args.earlierHead, args.hunks?.hunks),
								earlierPending: args.earlierPending,
							}),
				}),
	});
}

/**
 * Text or Binary, with the view switch in a row of its own over it when
 * the file has another view: the same box and slot as Image's, so a switch
 * keeps the rows (FileDiff, GoneFile). Called, not mounted as a component
 * of its own: the tree stays Image's `ViewBox`, so its rows (and a thread
 * open in them) live through the switch (CAR-345).
 */
function linesView(view: ReactNode, body: ReactNode) {
	return (
		<ViewBox
			top={
				view && (
					<div data-testid="view-bar" data-view-bar className={VIEW_BAR}>
						{view}
					</div>
				)
			}
			below={body}
		/>
	);
}

/**
 * How a file's body shows it (renderers/), shared by FileDiff and
 * GoneFile: the reviewer's pick for its path, else the renderer that
 * claims `file` (as the view reads it: `rendererFileIn`); Text for the view
 * while a line target needs it (useLineTargetText) or Rendered can't show
 * the document whole. Its switch (`viewSwitch`) keeps the reader's place
 * across a pick (keepPlace.ts, CAR-317). Only the view: never a review state.
 */
function useFileView(props: {
	file: RendererFile;
	/** The file's section: what a pick keeps in place. */
	section: RefObject<HTMLElement | null>;
	find?: DiffFind;
	landing?: Landing;
}) {
	const { file } = props;
	// A pick's wait for its view to keep the reader's place (keepPlace.ts).
	const placeWait = useRef<(() => void) | null>(null);
	useEffect(() => () => placeWait.current?.(), []);
	const resolved = resolveRenderer(file, rendererPicks.use(file.path));
	// A line target (a find's step, a thread link) shows the file as Text
	// for the view: Image has no lines. The Rendered view takes a find's
	// step on its block itself, and asks for Text (`onShowText`) only for a
	// hit its rendered text doesn't show (a link's URL); a thread link
	// still lands on its exact line in Text, as does a document Rendered
	// can't show whole.
	// The Table view (CAR-437) shows every line as Text's rows do, a find's
	// hits drawn in its cells: a find's step and a thread link land there.
	const asText = useLineTargetText(
		(resolved === "image" ||
			resolved === "markdown" ||
			resolved === "mermaid") &&
			rendererChoices(file).includes("text"),
		resolved === "markdown" ? undefined : props.find,
		props.landing,
	);
	// Table gave way to Text by itself (the file can't be read or parsed
	// whole): Text, and the Table button says why, for this file's mount.
	const [tableFailed, setTableFailed] = useState<string>();
	const renderer =
		asText.on || (resolved === "table" && tableFailed !== undefined)
			? "text"
			: resolved;
	// The Rendered view's find steps: the one this file was mounted with
	// (a new snapshot's remount) and the one it sent to Text are spent, so
	// Rendered picked again after that switch never bounces back; a fresh
	// step (into a file it opens, too) is not.
	const findStep = props.find?.current ? props.find.stepSeq : 0;
	const [spentFindStep, setSpentFindStep] = useState(findStep);
	// Rendered fell back to Text by itself (it can't show this document
	// whole): its button says so until another pick.
	const [renderFailed, setRenderFailed] = useState(false);
	// A Mermaid file's diagram couldn't be drawn (MermaidParts): Rendered
	// stays shown, with Mermaid's message, and its button warns.
	const [drawFailed, setDrawFailed] = useState(false);
	const mode = imageMode.use();
	const pickView = (option: ViewOption) => {
		// Mid-file, what the reader is on stays where it is (CAR-317).
		placeWait.current?.();
		placeWait.current = null;
		const section = props.section.current;
		const follow = section ? keepPlace(section) : null;
		if (follow) placeWait.current = follow(option.renderer);
		asText.clear();
		setRenderFailed(false);
		// Kept per path only when it differs from what the file shows
		// without a line target's Text: Image again after one writes nothing.
		if (option.renderer !== resolved)
			rendererPicks.set(file.path, option.renderer);
		if (option.mode) imageMode.set(option.mode);
	};
	const warn: Partial<Record<ViewId, string>> = {};
	if (renderFailed && renderer === "text")
		warn.markdown = "Couldn't render this file";
	if (renderer === "mermaid" && drawFailed)
		warn.mermaid = "Couldn't draw this diagram";
	// The view switch (renderers/ViewSwitch): in the image toolbar, or a
	// row of its own over Text and Binary, for a file with more than one
	// renderer. A pick only changes the view: never a review state.
	const viewSwitch = (modes: boolean) => (
		<ViewSwitch
			options={viewOptions(file, modes).map((o) =>
				o.renderer === "table" && tableFailed !== undefined
					? { ...o, disabled: tableFailed }
					: o,
			)}
			pressed={pressedView(renderer, mode, modes)}
			onPick={pickView}
			warn={Object.keys(warn).length > 0 ? warn : undefined}
		/>
	);
	return {
		viewed: file,
		resolved,
		renderer,
		asText,
		viewSwitch,
		/** The Table view couldn't show the file: Text, saying why. */
		onTableFailed: setTableFailed,
		/**
		 * MermaidParts' mode (Inline, or Side by side), and its reports: a
		 * diagram that couldn't be drawn, Inline that fell back (the reason).
		 */
		mermaid: { onFailed: setDrawFailed },

		/** MarkdownView's ways back to Text, and its find step's state. */
		markdown: {
			onShowText: () => {
				// Rendered can't show it whole: Text, and Rendered says why.
				setRenderFailed(true);
				asText.show();
			},
			findSpent: findStep === spentFindStep,
			onFindText: () => {
				setSpentFindStep(findStep);
				asText.show();
			},
		},
	};
}

/** The Table view's document can't be shown whole: Text, saying why (once). */
function useTableFallback(
	failed: string | undefined,
	onFailed: (why: string) => void,
) {
	useEffect(() => {
		if (failed !== undefined) onFailed(failed);
	}, [failed, onFailed]);
}

/**
 * A find's step or a thread link onto a line of a file shown without its
 * lines (an SVG as Image: `textable`) shows that file as Text, for this
 * view only: its lines are read, and DiffBody scrolls to the line as it
 * does for any file. The stored pick (`rendererPicks`) doesn't change, so a
 * reload shows the image again; `clear` (a pick in the view switch) ends it.
 * `show` is a Threads tab row's or a conversation link's (threadFocus) onto
 * such a line. Each
 * step (`stepSeq`) and each landing (`seq`) that arrives after mount
 * switches once: marks changing as the reviewer types never do.
 */
function useLineTargetText(
	textable: boolean,
	find: DiffFind | undefined,
	landing: Landing | undefined,
): { on: boolean; textable: boolean; show: () => void; clear: () => void } {
	const step = find?.current ? find.stepSeq : 0;
	const landed = landing?.line !== undefined ? landing.seq : 0;
	// What it was mounted with is spent: a new snapshot remounts the file
	// with the page's last step or landing, which mustn't switch it again.
	const [seen, setSeen] = useState({ step, landed });
	const [on, setOn] = useState(false);
	// Ended once the file isn't one Text can take over (another pick, from
	// this tab or another): a later Image pick shows the image.
	if (on && !textable) setOn(false);
	if (step !== seen.step || landed !== seen.landed) {
		const fresh =
			(step !== 0 && step !== seen.step) ||
			(landed !== 0 && landed !== seen.landed);
		setSeen({ step, landed });
		if (fresh && textable) setOn(true);
	}
	return {
		on: on && textable,
		textable,
		show: () => setOn(true),
		clear: () => setOn(false),
	};
}

/**
 * The Advanced setting's reset (CAR-240): the file back to its default
 * clusters, for a custom layout only. No mark changes. While it is on its
 * way, a spinner in its icon's place.
 */
function ResetLayout(props: {
	pending: boolean;
	/** Another layout edit is on its way. */
	busy: boolean;
	onReset: () => void;
}) {
	return (
		<Tooltip content="Reset clusters" describe={false}>
			{(trigger) => (
				<button
					type="button"
					{...trigger}
					aria-label="Reset clusters"
					aria-busy={props.pending || undefined}
					disabled={props.busy}
					onClick={props.onReset}
					className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-muted hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed @lg:h-8 @lg:w-8 pointer-coarse:@lg:h-10 pointer-coarse:@lg:w-10"
				>
					{props.pending ? (
						<Spinner label="Resetting clusters" size={14} />
					) : (
						<UndoIcon size={16} aria-hidden />
					)}
				</button>
			)}
		</Tooltip>
	);
}

/**
 * Whether FileDiff refuses a mark or a reset: an earlier patch set (read
 * only), a viewed head whose engine answer isn't in (its carries unknown:
 * a mark could drop them, CAR-488), or clicks still ignored (a move-on).
 */
export function marksRefused(at: {
	readOnly: boolean;
	carriesWait: "pending" | "failed" | undefined;
	ignored: boolean;
}): boolean {
	return at.readOnly || at.carriesWait !== undefined || at.ignored;
}

/**
 * A file header's whole-file actions: cross off (⊘) and mark reviewed (✓)
 * what's unreviewed; once nothing is, each resets its own kind of mark,
 * asking first (FileDiff, GoneFile).
 */
function FileMarkActions(props: {
	cross: { undo: boolean; none: boolean };
	review: { undo: boolean; none: boolean };
	readOnly?: boolean;
	/** The tooltip when there is nothing to do (undefined: the action's own). */
	idle?: ReactNode;
	ignoreClicksUntil?: number;
	/** What the marks would mark is on its way (the since view's answer). */
	pending?: boolean;
	/** A viewed head's answer on its way: the resets wait too (CAR-488). */
	resetPending?: boolean;
	/** A viewed head's answer failed so far: every action off, saying why. */
	failed?: string;
	onMark: (state: "reviewed" | "crossed-off") => void;
	onReset: (kind: "reviewed" | "crossed-off") => void;
}) {
	const busy = props.pending ? WAITING_TIP : undefined;
	const resetBusy = props.resetPending ? WAITING_TIP : undefined;
	const { cross, review, idle, failed } = props;
	// Off with the failure as its tooltip, as an earlier patch set is.
	const readOnly = props.readOnly === true || failed !== undefined;
	const lockedTip = failed ?? READ_ONLY_TIP;
	return (
		<>
			{cross.undo ? (
				<HeaderIconButton
					ignoreClicksUntil={props.ignoreClicksUntil}
					label="Undo cross-off"
					tooltip={
						readOnly ? lockedTip : "Set crossed-off clusters back to unreviewed"
					}
					confirm="Remove all crossed-off markings from this file?"
					icon="⊘"
					tone="purple"
					pressed
					busy={resetBusy}
					disabled={readOnly}
					// Back to unreviewed, never reviewed (R21).
					onClick={() => props.onReset("crossed-off")}
				/>
			) : (
				<HeaderIconButton
					ignoreClicksUntil={props.ignoreClicksUntil}
					label="Cross off file"
					tooltip={
						readOnly
							? lockedTip
							: cross.none && idle !== undefined
								? idle
								: "Mark all unreviewed clusters as not needing review"
					}
					icon="⊘"
					tone="purple"
					pressed={false}
					busy={busy}
					disabled={readOnly || cross.none}
					// What the reviewer already read stays reviewed (R21).
					onClick={() => props.onMark("crossed-off")}
				/>
			)}
			{review.undo ? (
				<HeaderIconButton
					ignoreClicksUntil={props.ignoreClicksUntil}
					label="Unmark reviewed"
					tooltip={
						readOnly ? lockedTip : "Set reviewed clusters back to unreviewed"
					}
					confirm="Remove all reviewed markings from this file?"
					icon="✓"
					tone="green"
					pressed
					busy={resetBusy}
					disabled={readOnly}
					onClick={() => props.onReset("reviewed")}
				/>
			) : (
				<HeaderIconButton
					ignoreClicksUntil={props.ignoreClicksUntil}
					label="Mark remaining reviewed"
					tooltip={
						readOnly
							? lockedTip
							: review.none && idle !== undefined
								? idle
								: "Mark all unreviewed clusters as reviewed"
					}
					icon="✓"
					tone="green"
					pressed={false}
					busy={busy}
					disabled={readOnly || review.none}
					onClick={() => props.onMark("reviewed")}
				/>
			)}
		</>
	);
}

/**
 * Whether an open file's body (its lines, or what shows instead: the
 * Rendered view's document, the Table view's table) is still on its way.
 * Its arrival restarts a move-on's wait for marks (useMarksWait). One
 * check for FileDiff and GoneFile, so the two can't drift (CAR-564).
 */
function bodyPending(args: {
	renderer: RendererId;
	hunks: { isPending: boolean };
	documentLength: number;
	documentLines: { isPending: boolean };
	table: TableState | null;
}): boolean {
	if (args.renderer === "image") return false;
	return (
		args.hunks.isPending ||
		(args.renderer === "markdown" &&
			args.documentLength > 0 &&
			args.documentLines.isPending) ||
		args.table?.status === "pending"
	);
}

/**
 * `data-marks-from`, for tests to wait on: when the file takes marks
 * again, or "pending" while it's open with its body still on its way,
 * since the body's arrival restarts the wait (useMarksWait). Never a time
 * that has passed while a later one is still to come.
 */
function marksFrom(
	until: number | undefined,
	bodyPending: boolean,
): string | undefined {
	if (until === undefined) return undefined;
	return bodyPending ? "pending" : String(Math.ceil(until));
}

/**
 * When a file opened by a move-on takes marks again: `until`, or later
 * once its lines (or what shows instead: `bodyIn`) arrive under the
 * pointer, just as unseen, restarting the wait (UNDO_ARM_MS from then).
 * Undefined when it isn't guarded.
 */
function useMarksWait(
	until: number | undefined,
	bodyIn: boolean,
): number | undefined {
	const [bodyInAt, setBodyInAt] = useState<number | null>(null);
	const guarded = until !== undefined;
	useLayoutEffect(() => {
		if (!guarded) setBodyInAt(null);
		else if (bodyIn) setBodyInAt((at) => at ?? performance.now());
	}, [guarded, bodyIn]);
	return until === undefined
		? undefined
		: Math.max(until, bodyInAt === null ? 0 : bodyInAt + UNDO_ARM_MS);
}

/**
 * A file of the since view that the viewed snapshot no longer changes:
 * everything the reviewer saw of it on the compared patch set was undone,
 * so its clusters are gone. Its header names it; its body is the interdiff,
 * each piece marked on its own (since marks: pieces.ts). A Markdown file
 * the since answer cut at its blocks (`info.markdownBlocks`) is offered
 * Rendered and Text, as on any file of the since view (CAR-269).
 */
export function GoneFile(props: {
	index: number;
	/** Which card of the page this is (its section's id); the file's only one by default. */
	card?: CardId;
	path: string;
	revision: string;
	since: number;
	info?: FileSince;
	sinceMarks?: SinceMark[];
	/** Its pieces (the engine's answer): the header marks them all. */
	pieces?: readonly SincePiece[];
	/** An earlier patch set, as reviewed: the marks are locked. */
	readOnly?: boolean;
	/** Controlled open state (the page's open file: a find's step opens it). */
	expanded?: boolean;
	onExpandedChange?: (expanded: boolean) => void;
	/** The find's hits on the path, and in the lines (FilesPage). */
	pathFind?: readonly FindMark[];
	find?: DiffFind;
	/**
	 * The since view: whether marks finish the file, by its units as its
	 * header counts them (since.ts unitsFinish); undefined for a file the
	 * engine didn't answer, judged by its clusters.
	 */
	unitsFinish?: (changes: readonly StateChange[]) => boolean | undefined;
	/**
	 * The reviewer's own mark just finished this open file (no piece left):
	 * the owner closes it and moves on, as FileDiff's does. Without it, the
	 * file just closes.
	 */
	onFinished?: () => void;
	/** Opened by a move-on: marks are ignored before then (FileDiff's). */
	ignoreMarksUntil?: number;
	/** The review's files: a relative image in a Rendered .md loads from one. */
	files?: readonly ImageFile[];
	/**
	 * The PR's review threads, placed on its rows as on any file's (CAR-256):
	 * those made on the compared patch set's head on a line only it had,
	 * on the removed row that shows it (earlierPending).
	 */
	threads?: DiffThreads;
	/** The diff on screen is the viewed head's (FileDiff's). */
	headSure?: boolean;
	/** A link landing in this file (FilesPage): on its line, as any file's (CAR-515). */
	landing?: Landing;
	/**
	 * A chapter's since page (CAR-538): the card shows this part of the
	 * file alone. It draws, marks, finishes and resets only the part's
	 * pieces (`whole`: a gone file has no owning pieces); the rest fold
	 * behind a row naming their chapter. With `sinceParts` (every part of
	 * the file) and `sinceAfter` (FileDiff's).
	 */
	sincePart?: SincePart;
	sinceParts?: readonly SincePart[];
	sinceAfter?: SincePartFile["after"];
	/** With a part, or on All's since chips: a chapter's number and title, and opening it (FileDiff's). */
	chapterLabel?: (chapter: string) => { number?: string; title: string };
	onChapter?: (chapter: string, first: RunStart) => void;
	/** All in the since view with a split (CAR-539): a since piece's chapters (DiffBody's), as a kept file's. */
	sinceChaptersOf?: (piece: number) => readonly string[];
	/** Beside the path: the file's chapter chips (FilesPage), as a kept file's header has them. */
	extra?: ReactNode;
}) {
	const [ownExpanded, setOwnExpanded] = useState(false);
	const expanded = props.expanded ?? ownExpanded;
	const setExpanded = (next: boolean) => {
		if (props.expanded === undefined) setOwnExpanded(next);
		props.onExpandedChange?.(next);
	};
	const toggleButton = useRef<HTMLButtonElement>(null);
	const file = goneFileView(props);
	const card = props.card ?? fileCard(props.index);
	const sectionEl = useRef<HTMLElement>(null);
	// The open header sticks, as any file's does, and the view bar pins
	// under it (`--file-head`: VIEW_BAR); a switch keeps the place read
	// under both (keepPlace, stickyBottom).
	const headerEl = useRef<HTMLElement>(null);
	const headHeight = useHeight(() => headerEl.current, expanded);
	// How the body shows it, as FileDiff does (useFileView): Rendered by
	// the since answer's flag. Only lines otherwise: it has no image body
	// (`linesOnly`), so an image path shows its text as before (CAR-269).
	const view = useFileView({
		file: {
			...rendererFileIn(file, props.info ?? {}),
			linesOnly: true,
			// A chapter's since page, the file cut over chapters: Rendered
			// can't be cut by part, so the card shows its part as code.
			...(props.sincePart && (props.sinceParts?.length ?? 0) > 1
				? { partOnly: true as const }
				: {}),
		},
		section: sectionEl,
		find: props.find,
		landing: props.landing,
	});
	const { renderer, viewSwitch } = view;
	const markdown = renderer === "markdown";
	const table = useTableState({
		enabled: expanded && renderer === "table",
		revision: props.revision,
		index: props.index,
		path: props.path,
		from: props.since,
	});
	useTableFallback(table.failed, view.onTableFailed);
	const sideBySideOn = sideBySide.use();
	// The same read DiffBody makes (one query): its lines arriving restart
	// a move-on's wait for marks.
	const hunks = useQuery({
		...hunksQuery(props.revision, props.index, props.since),
		enabled: expanded,
	});
	// The Rendered view reads the file's unchanged lines too (its document).
	const documentLength = hunks.data?.newLineCount ?? 0;
	const documentLines = useQuery({
		...documentContextQuery(
			props.revision,
			props.index,
			documentLength,
			props.since,
		),
		enabled: expanded && markdown && hunks.isSuccess && documentLength > 0,
	});
	// The same check as FileDiff's: a Table view's table too (CAR-564).
	const bodyIn =
		expanded &&
		!bodyPending({
			renderer,
			hunks,
			documentLength,
			documentLines,
			table: table.state,
		});
	const ignoreMarksUntil = useMarksWait(props.ignoreMarksUntil, bodyIn);
	// Rendered places the file's threads itself, as FileDiff does: each
	// under the block holding its line (the hunks and the document), a line
	// only the compared patch set had on its removed block (CAR-256). Until
	// the document is in, none (the view shows its skeleton). What no block
	// takes (a document that can't be read) isn't listed here: a gone
	// file's threads are the tracer's `outside`, which "Not in this
	// comparison" lists after the files, as for Text.
	const session = useQuery({ ...sessionQuery, enabled: false }).data;
	const snapshotHead =
		props.threads?.snapshotHead ?? session?.snapshotHead ?? "";
	const earlierHead = session?.patchsets.find(
		(p) => p.number === props.since,
	)?.head;
	const agentAll = useQuery({ ...agentThreadsQuery, enabled: false }).data
		?.threads;
	const agentPlacing = useAgentPlacing();
	const agentPlaceables = useMemo(
		() => shownAgentPlaceables(agentAll ?? [], snapshotHead, agentPlacing),
		[agentAll, snapshotHead, agentPlacing],
	);
	const agentEarlier = useMemo(
		() =>
			earlierAgentPending(
				agentAll ?? [],
				snapshotHead,
				agentPlacing,
				earlierHead,
				true,
			),
		[agentAll, snapshotHead, agentPlacing, earlierHead],
	);
	const documentIn =
		markdown && hunks.data && (documentLength === 0 || documentLines.data)
			? hunks.data
			: null;
	const onDocument = {
		path: props.path,
		hunks: documentIn,
		context: documentIn ? (documentLines.data ?? []) : [],
		noLines: hunks.isError || documentLines.isError,
		since: props.since,
		clusters: file.clusters,
		earlierHead,
	};
	const placement =
		markdown && props.threads
			? placeOnView({
					...onDocument,
					threads: props.threads.threads,
					snapshotHead: props.threads.snapshotHead,
					placements: props.threads.placements,
					earlierPending: props.threads.earlierPending,
				})
			: null;
	// The agent's as Text places them in a gone file (DiffBody): by their
	// own anchors, without the tracer's placements, so the two views agree.
	const agentPlacement =
		markdown && snapshotHead
			? placeOnView({
					...onDocument,
					threads: agentPlaceables,
					snapshotHead,
					earlierPending: agentEarlier,
				})
			: null;
	// A Mermaid diagram shows no lines: the threads Text would place on a
	// line of this comparison, for its chip.
	const goneLineThreads =
		renderer === "mermaid" && props.threads && hunks.data
			? threadsOnLines(
					placeOnView({
						...onDocument,
						hunks: hunks.data,
						context: [],
						noLines: false,
						threads: props.threads.threads,
						snapshotHead: props.threads.snapshotHead,
						placements: props.threads.placements,
						earlierPending: props.threads.earlierPending,
					}),
				)
			: [];
	const { save } = useSetStates();
	// The header's whole-file actions, as on any file (CAR-155): every
	// piece is the file's, marked on its since mark alone.
	const pieces = props.pieces ?? [];
	const only: SinceOnly = {
		marks: props.sinceMarks,
		since: props.since,
		path: props.path,
		pieces,
	};
	// A chapter's since page: the part's pieces alone (sinceRuns), so a
	// file cut over two chapters never marks the other's on this card.
	const part =
		props.sincePart && props.sinceParts && props.sinceAfter
			? props.sincePart
			: undefined;
	const partFile: SincePartFile | undefined =
		part && props.sinceParts && props.sinceAfter
			? {
					clusters: file.clusters,
					pieces,
					marks: props.sinceMarks,
					since: props.since,
					path: props.path,
					interdiff: true,
					parts: props.sinceParts,
					after: props.sinceAfter,
				}
			: undefined;
	const partShown = part ? part.whole.length : pieces.length;
	const asList = (c: StateChange | null): StateChange[] => (c ? [c] : []);
	const change = (action: SinceFileAction): StateChange[] =>
		part && partFile
			? action === "reviewed" || action === "crossed-off"
				? sincePartMarks(partFile, part, action)
				: sincePartReset(
						partFile,
						part,
						action === "reset-reviewed" ? "reviewed" : "crossed-off",
					)
			: asList(
					sinceFileChange(
						props.sinceMarks,
						props.since,
						props.path,
						pieces,
						action,
					),
				);
	const left =
		part && partFile
			? !sincePartFinishes(partFile, part, [])
			: change("reviewed").length > 0;
	const unReview = left ? [] : change("reset-reviewed");
	const unCross = left ? [] : change("reset-crossed-off");
	const finishedBy = (cs: readonly StateChange[]) =>
		part && partFile
			? left && sincePartFinishes(partFile, part, cs)
			: (props.unitsFinish?.(cs) ?? finishes([], cs, only));
	// A mark that leaves no piece unmarked finishes the open file, as on any
	// file: it closes and the page moves on. Only a finished file closes.
	const sendAll = (cs: StateChange[]) => {
		if (cs.length === 0 || props.readOnly) return;
		if (performance.now() < (ignoreMarksUntil ?? 0)) return;
		if (expanded && finishedBy(cs)) {
			toggleButton.current?.focus({ preventScroll: true });
			if (props.onFinished) props.onFinished();
			else setExpanded(false);
		}
		save(props.revision, props.path, cs).catch(() => {});
	};
	const send = (c: StateChange | null) => sendAll(asList(c));
	const sinceMark = (piece: SincePiece, cross: boolean) =>
		send(
			sinceToggleChange(
				props.sinceMarks,
				props.since,
				props.path,
				piece,
				cross,
			),
		);
	// The interdiff's lines (Text), or with its lines hidden under the
	// Rendered view, which shows them on its blocks.
	// In the Table view its rows show cells (TableContext, CAR-437). The
	// provider is always there, so a switch keeps the rows (CAR-345).
	const body = (
		linesHidden?: true,
		elsewhere: boolean | undefined = linesHidden,
	) => (
		<TableContext.Provider value={table.state}>
			<DiffBody
				file={file}
				revision={props.revision}
				onToggle={() => {}}
				onCrossOff={() => {}}
				from={props.since}
				kinds={props.info?.kinds}
				onSinceMark={sinceMark}
				sinceMarks={props.sinceMarks}
				readOnly={props.readOnly}
				find={props.find}
				threads={props.threads}
				headSure={props.headSure}
				landing={props.landing}
				gone
				linesHidden={linesHidden}
				linesElsewhere={elsewhere}
				sincePart={part}
				sinceParts={part ? props.sinceParts : undefined}
				sincePieces={part ? pieces : undefined}
				sinceChaptersOf={part ? undefined : props.sinceChaptersOf}
				chapterLabel={props.chapterLabel}
				onChapter={props.onChapter}
			/>
		</TableContext.Provider>
	);
	return (
		<section
			ref={sectionEl}
			id={cardDomId(card)}
			style={{ "--file-head": `${headHeight}px` } as CSSProperties}
			data-card={card}
			// Its rows take a selection's actions as any file's (codeSpan.ts):
			// `data-gone-file` says none of them is in GitHub's diff on the head.
			data-path={props.path}
			data-gone-file={props.path}
			// How the body shows it (renderers/), open or closed.
			data-renderer={renderer}
			aria-label={props.path}
			// When it takes marks again (`performance.now()`), for tests to wait on.
			data-marks-from={marksFrom(ignoreMarksUntil, expanded && !bodyIn)}
			className="overflow-clip rounded-lg border border-bad/40 bg-surface"
		>
			{/* The full diff's header splash too (principle 9), same seed. */}
			<header
				ref={headerEl}
				className={`@container isolate flex min-h-11 flex-wrap items-center gap-1.5 border-b border-line bg-raised px-1.5 [--splash-bg:var(--color-raised)] ${
					expanded
						? "sticky top-[calc(var(--app-header,0px)+var(--files-bar,0px))] z-10"
						: "relative"
				}`}
			>
				<Splash
					seed={props.path}
					tint
					className="inset-y-0 right-0 left-[3px] @lg:right-auto @lg:w-[min(40%,520px)]"
					band="inset-y-0 right-0 left-[3px]"
				/>
				<button
					ref={toggleButton}
					type="button"
					aria-expanded={expanded}
					aria-label={expanded ? "Collapse file" : "Expand file"}
					data-file-toggle
					onClick={() => setExpanded(!expanded)}
					className="flex h-10 w-10 shrink-0 items-center justify-center rounded text-muted hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
				>
					{expanded ? "▾" : "▸"}
				</button>
				<PathScroller
					text={props.path}
					marks={props.pathFind}
					kind="Reviewed work gone"
				/>
				{props.extra && (
					<span data-testid="file-extra" className="flex shrink-0 items-center">
						{props.extra}
					</span>
				)}
				{/* A finish blooms on its toggle, as on a file's header. */}
				<FileBloom
					done={partShown > 0 && !left}
					path={props.path}
					anchor={toggleButton}
					view={`${props.since}`}
				/>
				<span data-testid="since-chips" className="flex items-center gap-1">
					{/* No count (CAR-532: it counts clusters); none at all for zero,
					    never "0 gone" (CAR-319). */}
					{props.info?.counts.gone !== 0 && (
						<KindChip kind="gone" from={props.since} />
					)}
				</span>
				{partShown > 0 && (
					<div className="ml-auto flex shrink-0 items-center gap-1.5">
						<FileMarkActions
							cross={{
								undo: unCross.length > 0,
								none: !left && unCross.length === 0,
							}}
							review={{
								undo: unReview.length > 0,
								none: !left && unReview.length === 0,
							}}
							readOnly={props.readOnly}
							idle={emptyTip("Nothing unreviewed")}
							ignoreClicksUntil={ignoreMarksUntil}
							onMark={(state) => sendAll(change(state))}
							onReset={(kind) =>
								sendAll(kind === "reviewed" ? unReview : unCross)
							}
						/>
					</div>
				)}
			</header>
			{expanded &&
				(markdown ? (
					<MarkdownView
						file={file}
						revision={props.revision}
						sideBySide={sideBySideOn}
						readOnly={props.readOnly}
						onToggle={() => {}}
						onCrossOff={() => {}}
						find={props.find}
						view={viewSwitch(false)}
						// The file's own rows (a file-level piece) above the document.
						head={body(true)}
						{...view.markdown}
						from={props.since}
						kinds={props.info?.kinds}
						onSinceMark={sinceMark}
						sinceMarks={props.sinceMarks}
						files={props.files}
						threads={props.threads}
						placement={placement}
						agentPlacement={agentPlacement}
						headSure={props.headSure}
						landing={props.landing}
						gone
					/>
				) : renderer === "mermaid" ? (
					<ViewBox
						top={
							<MermaidParts
								file={file}
								revision={props.revision}
								from={props.since}
								view={viewSwitch(false)}
								inline={!sideBySideOn}
								onFailed={view.mermaid.onFailed}
								lineThreads={goneLineThreads}
							/>
						}
						// The diagram alone: the file's own rows (a file-level piece) and
						// threads under it, its lines in Text.
						below={body(true, false)}
					/>
				) : (
					linesView(
						viewOptions(view.viewed, false).length > 0 && (
							<>
								{viewSwitch(false)}
								{table.state?.status === "ready" && (
									<TableHeader
										table={table.state.table}
										sideBySide={sideBySideOn}
									/>
								)}
							</>
						),
						body(),
					)
				))}
		</section>
	);
}
