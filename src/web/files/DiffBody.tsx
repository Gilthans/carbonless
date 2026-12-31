import {
	AlertIcon,
	ChevronDownIcon,
	ChevronRightIcon,
	InfoIcon,
} from "@primer/octicons-react";
import {
	type UseQueryResult,
	useQueries,
	useQuery,
} from "@tanstack/react-query";
import {
	type CSSProperties,
	Fragment,
	type KeyboardEvent,
	type MouseEvent,
	type PointerEvent,
	type ReactNode,
	type RefObject,
	useCallback,
	useContext,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { SpanAgentThread } from "../../shared/agent";
import { inGitOrder } from "../../shared/diffHunk";
import {
	type LayoutView,
	layoutChanges,
	layoutViews,
} from "../../shared/layoutMarks";
import { has, type LineRanges, size } from "../../shared/lineRanges";
import {
	lineIndex,
	marksOf as lineMarksOf,
	type SincePiece,
} from "../../shared/pieces";
import { proseFile } from "../../shared/proseFile";
import type {
	ClusterView,
	DiffLine,
	DiffSide,
	DisplayHunk,
	FileHunks,
	FileView,
	ReviewThread,
	SinceMark,
	StateChange,
} from "../../shared/types";
import { AgentBubble } from "../agent/AgentBubble";
import {
	type AgentCommentContext,
	AgentComposer,
	headFacts,
} from "../agent/AgentComposer";
import { takeJustAsked } from "../agent/agentWrites";
import { agentThreadsQuery } from "../agent/api";
import {
	type AgentComposerItem,
	useAgentComposers,
} from "../agent/askAgentAction";
import {
	type CommentScope,
	CommentScopeProvider,
	earlierSpan,
	onHeadMove,
	spanInHunks,
	spanOffGithub,
} from "../agent/commentOnGithub";
import {
	type PendingComposers,
	PendingComposersProvider,
	shownOutsideCard,
	useHeldByCard,
} from "../agent/pendingThread";
import {
	type AgentPlaceable,
	earlierAgentPending,
	shownAgentPlaceables,
	useAgentPlacing,
} from "../agent/placeable";
import { contextQuery, hunksQuery, overviewQuery, sessionQuery } from "../api";
import { type FilePart, UNPLACED } from "../chapters/model";
import {
	type PartRun,
	partBody,
	partRuns,
	type RunStart,
} from "../chapters/partRuns";
import type { SincePart } from "../chapters/sinceModel";
import { sinceRuns } from "../chapters/sinceRuns";
import {
	CodeLine,
	type FindMark,
	type Mark,
	useShowInvisibles,
	type Words,
} from "../code/Invisibles";
import { DEFAULT_TAB_WIDTH } from "../code/invisibleChars";
import { useLineGlossary } from "../glossary/useGlossaryIndex";
import { useLongPress } from "../longPress";
import { SkeletonBar, Spinner, SpinnerIcon } from "../Spinner";
import {
	clickPointer,
	isTap,
	Tooltip,
	type TooltipTriggerProps,
} from "../Tooltip";
import { canMove, spanTexts } from "../threads/draftMove";
import { type LineTexts, useDrafts } from "../threads/drafts";
import { NewThread, quoteOf } from "../threads/NewThread";
import {
	closeComposer,
	type NewThreadItem,
	newThreadItems,
	useComposers,
} from "../threads/newThreads";
import { OrphanDraft } from "../threads/OrphanDraft";
import type { SpanRange } from "../threads/spanMarks";
import { useThreadWriter } from "../threads/threadWrites";
import { ErrorMessage } from "../ui";
import { NOT_PHONE, useMedia } from "../useMedia";
import { ignoreWhitespace, showInvisibles, sideBySide } from "../viewSettings";
import {
	ClusterControls,
	READ_ONLY_TIP,
	UNTICK_TO_CROSS,
} from "./ClusterControls";
import { type CellLine, CODE_CELL, cellLine, LINE_CELL } from "./codeSpan";
import { contextRanges, rangesKeyOf } from "./contextRanges";
import { FullDiffLink, type FullDiffTarget } from "./FullDiffLink";
import {
	type BracketAt,
	BracketPiece,
	GroupThrough,
	THROUGH_CELL,
	type Through,
	throughLeft,
	useGroupThrough,
} from "./GroupBracket";
import { EXPAND_STEP, fileGaps, type Gap, gapState } from "./gaps";
import type { GroupSpan } from "./groupSpans";
import { Labelled } from "./HunkHeading";
import { hiddenLines } from "./hiddenLines";
import { languageFor } from "./highlight";
import { hunkLayout, type LaidRun, piecesByFirstLine } from "./hunkLayout";
import { InconclusiveChip, KindChip } from "./KindChip";
import { earlierRow, type Landing, landingRow } from "./landing";
import { landingGaps } from "./landingGaps";
import {
	gapsInside,
	insideOf,
	type LayoutOf,
	layoutOf,
	seenBefore,
} from "./layoutRuns";
import {
	codeCellsIn,
	getPicks,
	type PickedLine,
	type Picks,
	picked,
	pickKey,
	pickRange,
	pickRecords,
	type RecordOf,
	samePicks,
	setPicks,
	usePicks,
	useSplitPreview,
} from "./linePicks";
import { partMark } from "./partMark";
import { type Marker, pieceMark } from "./pieceMark";
import { whenNotPressed } from "./press";
import {
	cellsOf,
	isHeaderLine,
	pairShowsChange,
	rowLines,
	rowName,
} from "./renderers/table/csv";
import {
	type LineAt,
	LineCellsView,
	PairCellsView,
	PendingCells,
	SubLine,
	TableContext,
	type TableState,
	TextValue,
} from "./renderers/table/TableCells";
import { type ResolveCollapse, useResolveCollapse } from "./resolveCollapse";
import { stickyBottom } from "./scrollAnchor";
import { type CodeSpan, describeSpan } from "./selectionActions";
import type { SideRow } from "./sideBySide";
import type { KindEntry } from "./since";
import { SinceNotes } from "./sinceNotes";
import { useThreadsOn } from "./source";
import { StackControls, useStickyControls } from "./stickyControls";
import { BubbleSlot, bubbleSlotsOf, ThreadBubble } from "./ThreadBubble";
import { notHereText } from "./ThreadFate";
import {
	AgentThreadRow,
	type CardPlace,
	SIDE_BY_SIDE_COLUMNS,
	TailRow,
	ThreadRow,
} from "./ThreadRow";
import { useFocusAmong } from "./threadFocus";
import {
	type FilePlacement,
	type LineKey,
	lineKey,
	type NotHere,
	notHereOf,
	onSinceRows,
	type Placeable,
	type Placements,
	placeThreads,
	type SinceEarlier,
	type SinceLeft,
	sinceEarlier,
	sinceLeft,
} from "./threadPlacement";
import { VIEW_KEYS } from "./viewShortcuts";
import type { DiffRow } from "./whitespace";
import { hunkWords, requestMarks } from "./wordWork";

/** Review threads to show in a file's diff (FilesPage), and the read they come from. */
export interface DiffThreads {
	readId: string;
	snapshotHead: string;
	/**
	 * The threads shown in the viewed snapshot (shownThreads: each on the
	 * viewed head, where the tracer put it); placeThreads picks this file's.
	 */
	threads: ReviewThread[];
	/** The tracer's placements by thread id; null (or none) until they are in. */
	placements?: Placements | null;
	/**
	 * The since view: threads on its compared patch set's head not placed
	 * yet (earlierPending, CAR-233), each on its removed row if it has one.
	 */
	earlierPending?: ReviewThread[];
}

/** The find's view of this file (FilesPage): marks per line, the current hit, and steps onto it. */
export interface DiffFind {
	/**
	 * The hits on the line a cell shows (codeCellOf's side and number).
	 * Called for every cell on every render: an O(1) lookup (a Map keyed by
	 * side and line), never a scan of the hits.
	 */
	marksOf: (side: DiffSide, line: number) => readonly FindMark[];
	/** The current hit's line, when it is in this file (painted current). */
	current: LineRef | null;
	/**
	 * A step has shown the current hit (Caret.shown): only then does it keep
	 * a collapsed whitespace-only cluster open (typing never moves the layout).
	 */
	shown: boolean;
	/** Bumped by each step onto a hit in this file: its row scrolls under the sticky stack. */
	stepSeq: number;
}

/**
 * The file's own bubble and its threads' row (FileDiff): on the diff's
 * first row, whatever kind it is (side by side, in a pair row's right cell),
 * and right under it, across the table's `columns`.
 */
export interface FileLead {
	bubble: ReactNode;
	/** How many bubbles `bubble` holds (the comment and agent ones): 1 if unset. */
	count?: number;
	/** The row of its threads, with the rail of the cluster it sits in. */
	row: (columns: number, rail?: string) => ReactNode;
}

/**
 * Where the file bubble sits in the unified view: centred on the diff's
 * visible width, sticky so it stays there as long lines scroll (a sticky
 * inset's percentage is of the scroller), taking no room from the row's
 * text. Only on rows that aren't code (a hunk header, a gap, a cluster's
 * label, a row of its own), so it never covers a line or its selection.
 * Side by side it sits at the right with the line bubbles, in the first
 * row's right cell when that is code (PairRow).
 */
function FileBubbleSlot(props: { children: ReactNode; count?: number }) {
	return (
		<span
			data-testid="file-bubble-slot"
			className={`sticky z-[4] float-left flex justify-center select-none ${
				(props.count ?? 1) > 2
					? "left-[calc(50%-3.75rem)] -mr-30 w-30"
					: (props.count ?? 1) > 1
						? "left-[calc(50%-2.5rem)] -mr-20 w-20"
						: "left-[calc(50%-1.25rem)] -mr-10 w-10"
			}`}
		>
			{props.children}
		</span>
	);
}

/**
 * A row's text beside the file bubble: on touch the bubble is 40px tall, so
 * the text's line is too, centring it on the bubble (`@@`, "N hidden lines").
 */
const LEAD_LINE = "pointer-coarse:leading-10";

/**
 * The file bubble's own row (no row to share; unified, also when the first
 * row is code), and its threads' row: centred unified, at the right side
 * by side.
 */
function LeadRow(props: { lead: FileLead; columns: number; centred: boolean }) {
	const { lead, columns, centred } = props;
	return (
		<>
			<tr>
				<td
					colSpan={columns}
					className={`${centred ? "px-2" : bubblePad(lead.count ?? 1)} h-5`}
				>
					<LeadSlot lead={lead} centred={centred} />
				</td>
			</tr>
			{lead.row(columns)}
		</>
	);
}

/** The file bubble on a row that isn't code: centred unified, at the right side by side. */
function LeadSlot(props: { lead: FileLead; centred: boolean }) {
	return props.centred ? (
		<FileBubbleSlot count={props.lead.count}>
			{props.lead.bubble}
		</FileBubbleSlot>
	) : (
		<BubbleSlot>{props.lead.bubble}</BubbleSlot>
	);
}

/**
 * A non-code row's text cell beside the file bubble: its padding and line.
 * No room kept for the bubbles at its end (bubblePad): its label keeps
 * clear of them itself (Labelled), and with none kept, the bubbles sit at
 * the visible right however far the diff scrolls. Kept, they'd rest that
 * far in from the table's end, over the pinned label (CAR-384).
 */
const leadText = (lead: FileLead | undefined, centred: boolean) =>
	`px-2 ${lead && centred ? LEAD_LINE : ""}`;

/**
 * Whether the file bubble takes a row of its own (LeadRow) above the label
 * row it would sit on mid-row (`centred`, unified): on a phone, when the
 * label carries a hunk's heading. Beside the centred bubble the label has
 * the left half only, and that leaves the name no room (CAR-558).
 */
const ownLead = (centred: boolean, wide: boolean, heading?: string) =>
	centred && !wide && !!heading;

/**
 * A file-level label ("Renamed from …", a mode change) and the file's
 * bubbles, when it is the diff's first row (CAR-152): one row as wide as
 * the diff's visible width (`--diff-w`) less what sits left of the label
 * (`--lead-l`, measured), the label wrapping in what the bubbles leave it,
 * whatever width they render at. Sticky at the left, so scrolling long
 * lines sideways keeps both in view. Centred, the bubble would cover the
 * label's text and taps.
 */
function FileLabel(props: { children: ReactNode; bubble?: ReactNode }) {
	const box = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const el = box.current;
		const cell = el?.parentElement;
		const table = cell?.closest("table");
		if (!el || !cell || !table) return;
		const set = () => {
			const pad = Number.parseFloat(getComputedStyle(cell).paddingLeft) || 0;
			const left =
				cell.getBoundingClientRect().left -
				table.getBoundingClientRect().left +
				pad;
			el.style.setProperty("--lead-l", `${left}px`);
		};
		set();
		if (typeof ResizeObserver === "undefined") return;
		// The controls beside it, or the table, change size: it moves.
		const observer = new ResizeObserver(set);
		observer.observe(table);
		if (cell.previousElementSibling) {
			observer.observe(cell.previousElementSibling);
		}
		return () => observer.disconnect();
	}, []);
	return (
		<div
			ref={box}
			data-testid="file-label"
			// Sticky right of where the row's controls float while the diff is
			// scrolled sideways (stickyControls.ts), so they never cover it.
			className="sticky left-[calc(var(--pair-w)+0.25rem)] z-[4] flex w-[calc(var(--diff-w,100%)-var(--lead-l,0px)-0.5rem)] items-start gap-2"
		>
			<span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
				{props.children}
			</span>
			{props.bubble && (
				<span className="flex shrink-0 select-none">{props.bubble}</span>
			)}
		</div>
	);
}

/**
 * A label whose paths may break after each "/" (`<wbr>`: nothing added to
 * copy), rather than mid-name; a name wider than the line still breaks
 * anywhere (FileLabel). Plain text: React escapes it.
 */
function breakablePath(text: string | undefined): ReactNode {
	if (!text) return null;
	const parts = text.split("/");
	return parts.map((part, i) =>
		i === parts.length - 1 ? (
			// biome-ignore lint/suspicious/noArrayIndexKey: the parts never reorder.
			<Fragment key={i}>{part}</Fragment>
		) : (
			// biome-ignore lint/suspicious/noArrayIndexKey: the parts never reorder.
			<Fragment key={i}>
				{part}/<wbr />
			</Fragment>
		),
	);
}

/** The cell padding that keeps `n` bubbles clear of the code. */
const bubblePad = (n: number) =>
	n === 0
		? "px-2"
		: n === 1
			? "pr-12 pl-2"
			: n === 2
				? "pr-24 pl-2"
				: n === 3
					? "pr-36 pl-2"
					: n === 4
						? "pr-48 pl-2"
						: "pr-60 pl-2";

/** What a row needs of the file's threads: the placement and which bubbles are open. */
interface RowThreads {
	readId: string;
	placement: FilePlacement;
	open: ReadonlySet<LineKey>;
	/** Opens the row's threads under `key` (the one they end on), or closes them (open under any of `keys`). */
	toggle: (key: LineKey, keys: LineKey[]) => void;
	idOf: (key: LineKey) => string;
	/** A row whose bubble takes focus once it shows (a gap thread opened). */
	focus: LineKey | null;
	onFocused: () => void;
	/** Resolve closes a thread to its bubble (resolveCollapse.ts). */
	collapse: ResolveCollapse<LineKey>;
}

/**
 * What a row needs of the file's agent threads (their own bubble, beside
 * the comment bubble, and their own open set) and of the Ask agent
 * composers ending on it.
 */
interface AgentRows {
	placement: FilePlacement<AgentPlaceable>;
	open: ReadonlySet<LineKey>;
	toggle: (key: LineKey, keys: LineKey[]) => void;
	idOf: (key: LineKey) => string;
	composersAt: (keys: LineKey[]) => AgentComposerItem[];
	quote: (span: CodeSpan) => string;
	/** Where a span is, by this view's row numbers (describeSpan). */
	where: (span: CodeSpan) => string;
	/** What an Ask agent composer's Comment button needs. */
	comment: (span: CodeSpan) => AgentCommentContext;
	/** Its first and last line's text (kept with a comment it turns into). */
	texts: (span: CodeSpan) => LineTexts | undefined;
}

/** A cell's agent threads: those ending on its keys, the key, whether open. */
function cellAgent(keys: LineKey[], agent: AgentRows | undefined) {
	const endKey = keys.find((k) => agent?.placement.end.has(k));
	const ending = keys.flatMap(
		(k) => agent?.placement.end.get(k)?.map((p) => p.thread) ?? [],
	);
	const open = keys.some((k) => agent?.open.has(k));
	return { endKey, ending, open };
}

/** An agent bubble for a cell's threads, when it has any. */
function agentBubbleOf(
	cell: ReturnType<typeof cellAgent>,
	keys: LineKey[],
	agent: AgentRows | undefined,
	where: string,
): ReactNode {
	const { endKey } = cell;
	if (!agent || !endKey) return undefined;
	return (
		<AgentBubble
			inline
			threads={cell.ending}
			where={where}
			open={cell.open}
			controls={cell.open ? agent.idOf(endKey) : undefined}
			onToggle={() => agent.toggle(endKey, keys)}
		/>
	);
}

/**
 * A whitespace-only row ("Ignore whitespace", see whitespace.ts): a removed
 * and an added line as one row with both numbers and the new side's text,
 * or one line whose twin is elsewhere, with its own number and text. Side
 * by side, each side's cell shows its own line this way.
 */
interface WsLine {
	kind: "ws";
	oldNo?: number;
	newNo?: number;
	text: string;
	noNewline?: boolean;
	/** Its removed line's, in the since view (DiffLine.baseNo). */
	baseNo?: number | null;
	/** Its removed line's, in the since view (DiffLine.psNo). */
	psNo?: number;
	/** Its removed line's, in the since view (DiffLine.psMoved). */
	psMoved?: true;
	/** Its added line's, in the since view (DiffLine.offGithub). */
	offGithub?: true;
}

/** What a diff row shows: a line as it is, or a whitespace-only pair. */
type RowLine = DiffLine | WsLine;

const rowLine = (row: DiffRow): RowLine => {
	if (row.kind === "line") return row.line;
	const shown = (row.add ?? row.del) as DiffLine;
	return {
		kind: "ws",
		oldNo: row.del?.oldNo,
		newNo: row.add?.newNo,
		text: shown.text,
		noNewline: shown.noNewline,
		...(row.del?.baseNo === undefined ? {} : { baseNo: row.del.baseNo }),
		...(row.del?.psNo === undefined ? {} : { psNo: row.del.psNo }),
		...(row.del?.psMoved ? { psMoved: true as const } : {}),
		...(row.add?.offGithub ? { offGithub: true as const } : {}),
	};
};

/** One side's line of a side-by-side row: as it is, or as its own whitespace-only line. */
const sideLine = (line: DiffLine, ws: boolean): RowLine =>
	ws
		? {
				kind: "ws",
				oldNo: line.oldNo,
				newNo: line.newNo,
				text: line.text,
				noNewline: line.noNewline,
				...(line.baseNo === undefined ? {} : { baseNo: line.baseNo }),
				...(line.psNo === undefined ? {} : { psNo: line.psNo }),
				...(line.psMoved ? { psMoved: true as const } : {}),
				...(line.offGithub ? { offGithub: true as const } : {}),
			}
		: line;

/**
 * A since-view removed row's `data-base-no` (codeSpan.ts cellLine): its
 * base number, empty for a line only the earlier patch set had; none on
 * any other row.
 */
const baseAttr = (baseNo: number | null | undefined) =>
	baseNo === undefined ? undefined : baseNo === null ? "" : baseNo;

/** A number cell's pick button. */
const NUMBER_BUTTON =
	"block w-full cursor-pointer text-right hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent";

/** Which side(s) a whitespace-only row shows (tests). */
const wsSide = (line: WsLine) =>
	line.oldNo !== undefined && line.newNo !== undefined
		? "pair"
		: line.oldNo !== undefined
			? "old"
			: "new";

/** The key a row's bubble (or highlight) is under: its number on either side. */
const rowKeys = (line: RowLine) =>
	[lineKey("RIGHT", line), lineKey("LEFT", line)].filter(
		(k): k is LineKey => k !== null,
	);

/**
 * The diff table's views ("Side by side" in Settings): one line per row, or
 * old-left / new-right pair rows (sideBySide.ts). The hunks are the same;
 * the view only lays their lines out.
 */
type View = "unified" | "side-by-side";

/**
 * The table's columns: rail, controls, old number, new number and code; side
 * by side, rail, controls, old number, old code, new number, new code. Every
 * row that spans the table takes this.
 */
const columnsOf = (view: View) =>
	view === "side-by-side" ? SIDE_BY_SIDE_COLUMNS : SIDE_BY_SIDE_COLUMNS - 1;

/** The table's shape, the same for every row. */
interface Shape {
	view: View;
	/**
	 * Side by side on a screen wide enough: an opened thread or a composer
	 * sits under its side, in that side's half (TailRow). On a phone it
	 * spans the table as in unified: half of 360px is unreadable.
	 */
	split: boolean;
}

/**
 * How many digits the file's number columns hold: its largest line number
 * on either side, three at least (the side-by-side spec's "Gutters").
 */
export function numberDigits(data: FileHunks | undefined): number {
	if (!data) return 3;
	// The old file's length: the new one's, less what the hunks added.
	let max = Math.max(
		data.newLineCount,
		data.hunks.reduce((n, h) => n + h.oldCount - h.newCount, data.newLineCount),
	);
	for (const h of data.hunks) {
		for (const l of h.lines) max = Math.max(max, l.oldNo ?? 0, l.newNo ?? 0);
	}
	return Math.max(3, String(max).length);
}

/**
 * The leading columns' widths, as CSS variables on the table (TABLE_VARS):
 * a number column is its digits and padding (`--num-w`, from numberDigits
 * and `--num-pad`), the controls column `--controls-w`, and `--gutter` the
 * rail and the controls together (a gap row's arrows span them), and
 * `--pair-w` the cluster's two controls side by side (where a file label
 * sticks right of them). On touch the controls column is one 40px target
 * wide while every cluster's controls stack (StackControls), two when any
 * lies side by side (a slot without `data-stacked`: CSS, no measuring), so
 * the side-by-side view's fixed `col`, the gap's label reserve and the min
 * widths all count the pair. Roomy when
 * the diff has room; cramped (`data-tight`, useTight: the diff's box under
 * TIGHT_BELOW, or a touch screen) with half the number padding, the
 * controls column at its content, and the sign closer to the code. On
 * touch the two controls stack in a 40px column (ClusterControls) and the
 * two numbers together are the pick's tap target. Each width is a minimum
 * too: a table wider than its box (a long line, what makes it scroll) lays
 * its columns out at their minimum widths, where a plain `width` is only a
 * wish, and the number pair's 40px tap target counts on them.
 */
const TABLE_VARS =
	"[--num-pad:1rem] [--controls-w:2.75rem] data-[tight]:[--num-pad:0.5rem] data-[tight]:pointer-fine:[--controls-w:2.375rem] pointer-coarse:[--controls-w:2.5rem] pointer-coarse:has-[[data-sticky-slot]:not([data-stacked])]:[--controls-w:5rem] [--gutter:calc(0.25rem+var(--controls-w))] [--pair-w:2.25rem] pointer-coarse:[--pair-w:5rem]";
/** The diff's box narrower than this is cramped (useTight). */
const TIGHT_BELOW = 640;
const NUMBER_W = "w-[var(--num-w,3rem)] min-w-[var(--num-w,3rem)]";
const NUMBER_PAD = "px-2 group-data-[tight]/diff:px-1";
const CONTROLS_W = "w-[var(--controls-w)] min-w-[var(--controls-w)]";
const CONTROLS_PAD =
	"px-1 group-data-[tight]/diff:pointer-fine:px-0.5 pointer-coarse:px-0";
/** The sign's room before the code: closer when cramped. */
const SIGN_MR = "mr-2 group-data-[tight]/diff:mr-1";

/**
 * On touch a cluster's two 40px targets stack in the 40px controls column
 * (the box over the cluster's first row, the cross-off under it, reaching
 * 70px down from the row's top) only where nothing else is there: the run
 * has at least four rows and none of its first three has anything under
 * it (a thread's card, a composer, a bubble row, "No newline"), so the
 * cross-off reaches only into its own cluster's empty controls cells.
 * Elsewhere they sit side by side (the column is 80px: TABLE_VARS). Decided from
 * the run's rows when they first render (StackControls), never by measuring,
 * and kept (DiffBody's latch): a comment box, a thread or the agent turning
 * up under those rows later never flips it, which would move every line
 * sideways mid-review; those rows keep clear of the controls column instead
 * (TailRow, BubbleRow). Chosen again only on a re-layout the reviewer asks
 * for: a view setting, another revision or since view.
 */
const STACK_ROWS = 4;
/**
 * Room under a cluster's first row for its side-by-side touch targets,
 * which reach 10px below it: a thread's card or a phone's bubble row right
 * under that row starts below them, so neither covers the other.
 */
const UNDER_CONTROLS =
	"pointer-coarse:[tr:has([data-sticky-slot])+tr>td>&]:mt-2.5";
/** A bubble row's cell in a stacking run: its bubbles start past the controls column. */
const CLEAR_OF_CONTROLS = "pointer-coarse:pl-[calc(var(--controls-w)+0.5rem)]";

const RAIL: Record<ClusterView["state"], string> = {
	unreviewed: "bg-unreviewed",
	reviewed: "bg-ok-fill",
	"crossed-off": "hatch",
};

/** What a piece's controls do (the since view): its own mark, not its cluster's. */
/** A line of a cluster marked one piece at a time: its own mark. */
function lineReviewedState(
	cluster: ClusterView,
	line: DiffLine,
): ClusterView["state"] {
	const i = lineIndex(cluster, line);
	if (i === undefined) return cluster.state;
	const { reviewed, crossed } = lineMarksOf(cluster);
	return has(reviewed, i)
		? "reviewed"
		: has(crossed, i)
			? "crossed-off"
			: "unreviewed";
}

/** A row's state from its lines' (reviewed only when every line on it is). */
function combined(
	lines: (DiffLine | undefined)[],
	lineState: (line: DiffLine | undefined) => ClusterView["state"] | undefined,
	state: ClusterView["state"] | undefined,
): ClusterView["state"] | undefined {
	const states = lines.filter((l) => l !== undefined).map(lineState);
	const [first] = states;
	if (first === undefined) return state;
	return states.every((s) => s === first) ? first : "unreviewed";
}

const rowState = (
	r: DiffRow,
	lineState: (line: DiffLine | undefined) => ClusterView["state"] | undefined,
	state: ClusterView["state"] | undefined,
) =>
	r.kind === "line"
		? lineState(r.line)
		: combined([r.del, r.add], lineState, state);

/**
 * A changed row's colour, for the seams between clusters (HunkRows): its
 * state and its kind (a pair row's two sides); a gone run's are red. Null
 * for a row with no cluster colour (context, no state).
 */
const toneOf = (
	state: ClusterView["state"] | undefined,
	kind: string,
	gone: boolean,
): string | null =>
	state === undefined || kind === "context"
		? null
		: `${state}:${kind}${gone ? ":gone" : ""}`;

const pairState = (
	r: SideRow,
	lineState: (line: DiffLine | undefined) => ClusterView["state"] | undefined,
	state: ClusterView["state"] | undefined,
) =>
	r.kind === "context"
		? lineState(r.line)
		: combined([r.del, r.add], lineState, state);

/**
 * A reviewed cluster's lines settle down: their added/deleted tint fades to
 * a quieter one, the text keeping full contrast (the green rail and checked
 * box say it's reviewed).
 */
const REVIEWED_ROW_BG: Record<RowLine["kind"], string> = {
	context: "",
	add: "bg-add-done",
	del: "bg-del-done",
	ws: "bg-band",
};
const REVIEWED_NUMBER_BG: Record<RowLine["kind"], string> = {
	context: "text-faint",
	add: "bg-add-done text-add-ink",
	del: "bg-del-done text-del-ink",
	ws: "text-faint",
};
// A whitespace-only row is still a change, only a quiet one: no add/del
// tint, a band behind it and a `~` sign.
const ROW_BG: Record<RowLine["kind"], string> = {
	context: "",
	add: "bg-add",
	del: "bg-del",
	ws: "bg-band",
};
const NUMBER_BG: Record<RowLine["kind"], string> = {
	context: "text-faint",
	add: "bg-add-gutter text-add-ink",
	del: "bg-del-gutter text-del-ink",
	ws: "text-faint",
};
const SIGN_COLOR: Record<RowLine["kind"], string> = {
	context: "text-faint",
	add: "text-add-ink",
	del: "text-del-ink",
	ws: "text-faint",
};
const SIGN: Record<RowLine["kind"], string> = {
	context: " ",
	add: "+",
	del: "−",
	ws: "~",
};

const NO_NEWLINE = "\\ No newline at end of file";

/**
 * The left rail: cluster state, the accent while the cluster has focus or
 * the pointer; red for a gone cluster (the compared patch set's, not in
 * this snapshot).
 */
function Rail({
	state,
	gone,
}: {
	state?: ClusterView["state"];
	gone?: boolean;
}) {
	const color = gone
		? "bg-bad"
		: state
			? `${RAIL[state]} group-hover:bg-accent group-hover:bg-none group-focus-within:bg-accent group-focus-within:bg-none`
			: "";
	return <td aria-hidden className={`w-1 min-w-1 p-0 ${color}`} />;
}

/**
 * The line GitHub numbers a row's code cell by (codeSpan.ts): added and
 * context rows by their new number, deleted rows by their old one, a
 * whitespace-only row by the side it shows (the new one for a pair). Side
 * by side, each cell's own line: a left cell's deleted line is LEFT, a
 * context line (shown twice) RIGHT in either cell.
 */
export function codeCellOf(line: RowLine): {
	side: "LEFT" | "RIGHT";
	line: number;
} {
	// A context line is one line, always RIGHT (the spec's cells contract).
	if (line.kind === "del" || line.newNo === undefined) {
		return { side: "LEFT", line: line.oldNo as number };
	}
	return { side: "RIGHT", line: line.newNo };
}

/** Picking lines by their numbers (DiffBody): the picked rows and the handlers. */
interface Picker {
	/** Picked rows, by pickKey. */
	keys: ReadonlySet<string>;
	/**
	 * Side by side, Advanced on: the lines Split cluster would also put in
	 * the new cluster (linePicks.ts SplitPreview: the picked rows' other
	 * column), by pickKey. Their own outline, never a pick: Comment acts on
	 * the picked lines alone.
	 */
	preview: ReadonlySet<string>;
	/** The number button in the tab order, by `stopOf`. */
	roving: string | null;
	onPointerDown: (e: PointerEvent<HTMLElement>) => void;
	onPointerEnter: (e: PointerEvent<HTMLElement>) => void;
	onClick: (e: MouseEvent<HTMLElement>) => void;
	onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => void;
	onFocus: (stop: string) => void;
}

/**
 * A number button's tab stop: its column and its pick's key (a context
 * row's two buttons pick one line, so the key alone names both).
 */
const stopOf = (column: DiffSide, key: string) => `${column} ${key}`;

/** New threads being written, by the row they end on, and how to show one. */
interface RowComposers {
	at: (keys: LineKey[]) => NewThreadItem[];
	quote: (item: NewThreadItem) => string;
	/** Where it is, by this view's row numbers (describeSpan). */
	where: (item: NewThreadItem) => string;
	/** Its first and last line's text as shown (kept with its draft). */
	texts: (item: NewThreadItem) => LineTexts | undefined;
	onPosted: (item: NewThreadItem) => void;
	/** The diff shown isn't yet the viewed head's (no Ask agent on a line). */
	headUnsure: boolean;
}

/**
 * What a number cell picks (linePicks.ts): the key of the code cell it
 * stands for, and whether it is that cell's own number (the one GitHub
 * knows the line by: it carries the pick's button and tab stop; the other
 * number of a unified row picks by pointer only). Side by side, both
 * numbers of a context row carry one, each picking its one RIGHT line.
 */
interface NumberPick {
	key: string;
	label: string;
	button: boolean;
	picked: boolean;
	/** Not picked, but in the cluster Split cluster would make (Picker.preview). */
	preview: boolean;
}

/** The pick a number makes for code cell `code`: its key, its name, whether it is picked. */
const pickOf = (
	code: ReturnType<typeof codeCellOf>,
	button: boolean,
	picker: Picker | undefined,
): NumberPick => {
	const key = pickKey(code);
	return {
		key,
		label: `${code.side === "LEFT" ? "Old line" : "Line"} ${code.line}`,
		button,
		picked: picker?.keys.has(key) ?? false,
		preview:
			(picker?.preview.has(key) ?? false) && !(picker?.keys.has(key) ?? false),
	};
};

/**
 * The cluster's controls column (empty but on a cluster's first row);
 * `className` adds to it (a taller row's padding). Out of a text
 * selection, like the numbers and signs: a copy of the code never carries
 * the ⊘.
 */
function ControlsCell(props: { children?: ReactNode; className?: string }) {
	return (
		<td
			className={`${CONTROLS_W} ${CONTROLS_PAD} align-top whitespace-nowrap select-none ${props.className ?? ""}`}
		>
			{props.children}
		</td>
	);
}

/**
 * What a row or cell's threads make of it: the commented mark, its bubble's
 * threads, the key they end on (what the opened row is kept under, the same
 * in both views: a unified `~` pair's old-side thread is under LEFT, where
 * the side-by-side left cell finds it) and whether its row is open.
 */
function cellThreads(keys: LineKey[], threads: RowThreads | undefined) {
	const commented = keys.some((k) => threads?.placement.covered.has(k));
	const endKey = keys.find((k) => threads?.placement.end.has(k));
	const ending = keys.flatMap((k) => threads?.placement.end.get(k) ?? []);
	const open = keys.some((k) => threads?.open.has(k));
	return { commented, ending, endKey, open };
}

/** The sign before a line's text: `+`, `−`, a space, or `~` named "Whitespace only". */
function Sign({ kind }: { kind: RowLine["kind"] }) {
	if (kind === "ws") {
		return (
			<Tooltip content="Whitespace only" describe={false} lazy>
				{(trigger) => (
					// Focusable without a tab stop, so a tap shows the name.
					<span
						{...trigger}
						role="img"
						aria-label="Whitespace only"
						tabIndex={-1}
						className={`${SIGN_MR} select-none ${SIGN_COLOR.ws} focus-visible:outline-2 focus-visible:outline-accent`}
					>
						{SIGN.ws}
					</span>
				)}
			</Tooltip>
		);
	}
	return (
		<span aria-hidden className={`${SIGN_MR} select-none ${SIGN_COLOR[kind]}`}>
			{SIGN[kind]}
		</span>
	);
}

/**
 * In the sign's place, on a paired line whose word marks are still being
 * computed off the render path (wordWork.ts): a spinner; or, when marking
 * them failed, a warning (the line is unmarked, but not because nothing
 * changed). As wide as the sign, so nothing moves when the marks come and
 * the sign is back. An image, not a live region: a block of hundreds of
 * pending lines mustn't flood a screen reader (the cell is `aria-busy`).
 */
function WordsSign({ failed }: { failed?: boolean }) {
	const label = failed ? FAILED_WORDS : PENDING_WORDS;
	return (
		<Tooltip content={label} describe={false} lazy>
			{(trigger) => (
				<span
					{...trigger}
					role="img"
					aria-label={label}
					tabIndex={-1}
					data-words-pending={failed ? undefined : ""}
					data-words-failed={failed ? "" : undefined}
					className={`${SIGN_MR} inline-flex w-[1ch] select-none justify-center align-[-1px] ${failed ? "text-bad" : "text-muted"} focus-visible:outline-2 focus-visible:outline-accent`}
				>
					{failed ? (
						<AlertIcon size={12} aria-hidden />
					) : (
						<SpinnerIcon size={12} />
					)}
				</span>
			)}
		</Tooltip>
	);
}

const PENDING_WORDS = "Marking changed words";
const FAILED_WORDS = "Couldn't mark changed words";

/**
 * Before a warning goes, moves focus it holds to its line: the line's number
 * button (its own side's first), else the code cell itself.
 */
function keepFocusOnLine(warning: HTMLElement) {
	if (document.activeElement !== warning) return;
	const cell = warning.closest("td");
	const row = cell?.closest("tr");
	const target =
		cell?.previousElementSibling?.querySelector<HTMLElement>("button") ??
		row?.querySelector<HTMLElement>(
			'td[data-testid="old"] button, td[data-testid="new"] button',
		) ??
		cell;
	if (!target) return;
	if (target === cell) cell.tabIndex = -1;
	target.focus({ preventScroll: true });
}

/**
 * The ⚠'s touch target: 40px square (`::before`), reaching into the rows
 * above and below, and over it its own line's 20px band (`::after`), so
 * where two warned rows' squares overlap the tap goes to the row it's on.
 * The button makes no stacking context: the two layers order across rows.
 */
const WARNING_TARGET =
	"pointer-coarse:before:absolute pointer-coarse:before:top-1/2 pointer-coarse:before:-left-2 pointer-coarse:before:z-[1] pointer-coarse:before:size-10 pointer-coarse:before:-translate-y-1/2 pointer-coarse:before:content-[''] pointer-coarse:after:absolute pointer-coarse:after:top-1/2 pointer-coarse:after:-left-2 pointer-coarse:after:z-[2] pointer-coarse:after:h-5 pointer-coarse:after:w-10 pointer-coarse:after:-translate-y-1/2 pointer-coarse:after:content-['']";

/**
 * In the sign's place, on a line whose change doesn't show while hidden
 * characters are off (hiddenChange.ts): a warning that turns them on. As
 * wide as the sign, so the code doesn't move; a finger gets 40px from the
 * cell's edge rightwards (never over the number). The sign comes back once
 * they show. Not a tab stop (a changed line ending can put one on every
 * line): the keyboard has `h`. A touch or pen tap only opens its tooltip,
 * which says where the switch is (owner, 2026-11-04: a tap shouldn't change
 * a setting the reader may not know); decided by the click's own pointer
 * (clickPointer), not the screen width, so a phone in landscape behaves the
 * same. On a screen without hover its name says where the switch is too (a
 * screen reader's activation there is a tap).
 */
function HiddenWarning({ kind }: { kind: RowLine["kind"] }) {
	const show = useShowInvisibles();
	const wide = useMedia(NOT_PHONE);
	const hover = useMedia("(hover: hover)");
	// The tooltip after a tap says where the switch is, until focus leaves.
	const [tapped, setTapped] = useState(false);
	if (show) return <Sign kind={kind} />;
	const turnOn = `Hidden characters changed. Turn on Show hidden characters${wide ? ` (${VIEW_KEYS.showInvisibles})` : ""}`;
	const inSettings =
		"Hidden characters changed. Turn on Show hidden characters in Settings";
	const label = hover ? turnOn : inSettings;
	return (
		<Tooltip content={tapped ? inSettings : label} describe={false} lazy>
			{(trigger) => (
				<button
					{...trigger}
					onBlur={() => {
						setTapped(false);
						trigger.onBlur();
					}}
					type="button"
					aria-label={label}
					tabIndex={-1}
					data-hidden-change=""
					onClick={(e) => {
						if (isTap(clickPointer(e))) {
							setTapped(true);
							// Focus opens the tooltip (and a tap elsewhere closes it).
							e.currentTarget.focus({ preventScroll: true });
							return;
						}
						keepFocusOnLine(e.currentTarget);
						showInvisibles.set(true);
					}}
					className={`relative ${SIGN_MR} inline-flex w-[1ch] cursor-pointer select-none justify-center align-[-1px] text-warn focus-visible:outline-2 focus-visible:outline-accent ${WARNING_TARGET}`}
				>
					<AlertIcon size={12} aria-hidden />
				</button>
			)}
		</Tooltip>
	);
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * Where a thread or a bubble is, as its row names it: in the Table view
 * by the row (CAR-437: "row 3", "header row"), else by the line.
 */
function whereOn(
	state: TableState | null,
	side: "old" | "new",
	n: number | undefined,
	line: string,
): string {
	const byRow =
		state?.status === "ready" && n !== undefined
			? rowName(state.table, side, n)
			: undefined;
	return byRow ? `on ${byRow.label}` : line;
}

/**
 * A line's number on one side (`old`/`new`), as wide as the file's numbers
 * need. With a picker, the pointer picks its row's line from it (the
 * number's own cell side by side, the code cell's line in unified), and the
 * cell's own number is a button for the keyboard (Enter or Space clicks it,
 * the click bubbles to the cell). In the Table view (CAR-437) it shows the
 * row instead (rowName): its number, `#` on the header, `↳` on a record's
 * later lines, and the button is named for it.
 */
function NumberCell(props: {
	side: DiffSide;
	n?: number;
	className: string;
	picker?: Picker;
	pick?: NumberPick;
	/**
	 * Its line's group label (a split or joined line, CAR-130): its pick
	 * button's description (from a `hidden` span, so it's read once) and
	 * tooltip (hover, focus, a long press); a cell without a button has it
	 * in its accessible name, and
	 * shows it as its own `title`.
	 */
	group?: string;
}) {
	const { picker, pick, n, group } = props;
	// The Table view numbers rows, not lines (CAR-437): none on the header
	// or on a record's later lines; its name says "row".
	const numbering = useContext(TableContext);
	const byRow =
		numbering?.status === "ready" && n !== undefined
			? rowName(numbering.table, props.side === "LEFT" ? "old" : "new", n)
			: undefined;
	const named = byRow && capitalize(byRow.label);
	const shown = byRow ? byRow.display || "\u00a0" : n;
	const groupId = useId();
	const picks = Boolean(picker && pick?.button);
	// A finger's long press on a group line's number holds its label open
	// (a tap picks the line, and the bar that brings can move the number,
	// closing a tap's tip); the next press anywhere closes it. The press is
	// timed (useLongPress: iOS sends no contextmenu for a finger), and
	// Android's contextmenu, when it comes first, holds it at once. The
	// click a fired press may leave is swallowed: a long press never picks.
	const [held, setHeld] = useState(false);
	const press = useLongPress(() => setHeld(true));
	useEffect(() => {
		if (!held) return;
		const close = () => setHeld(false);
		window.addEventListener("pointerdown", close, true);
		return () => window.removeEventListener("pointerdown", close, true);
	}, [held]);
	/** The pick's button, showing `shown`; a tooltip saying `tip` when given. */
	const button = (shown: ReactNode, tip?: ReactNode) => {
		if (!picker || !pick) return null;
		const stop = stopOf(props.side, pick.key);
		const render = (trigger?: TooltipTriggerProps) => (
			<button
				{...trigger}
				type="button"
				data-pick={pick.key}
				tabIndex={picker.roving === stop ? 0 : -1}
				aria-label={named ? named : pick.label}
				aria-describedby={group ? groupId : undefined}
				aria-pressed={pick.picked}
				onKeyDown={(e) => {
					trigger?.onKeyDown(e);
					picker.onKeyDown(e);
				}}
				onFocus={(e) => {
					trigger?.onFocus(e);
					picker.onFocus(stop);
				}}
				{...(group
					? {
							onPointerDown: press.onPointerDown,
							onPointerMove: press.onPointerMove,
							onPointerUp: press.onPointerUp,
							onPointerCancel: press.onPointerCancel,
							onClickCapture: press.onClickCapture,
							onContextMenu: (e: MouseEvent<HTMLElement>) => {
								// A finger's long press (Android's contextmenu): the
								// label, no menu. A mouse's right click keeps its menu.
								press.onContextMenu(e);
								if (e.defaultPrevented || !isTap(clickPointer(e))) return;
								e.preventDefault();
								setHeld(true);
							},
						}
					: {})}
				className={NUMBER_BUTTON}
			>
				{shown}
			</button>
		);
		return tip ? (
			<Tooltip
				content={tip}
				describe={false}
				lazy
				forceOpen={held}
				onDismiss={() => setHeld(false)}
			>
				{render}
			</Tooltip>
		) : (
			render()
		);
	};
	return (
		// biome-ignore lint/a11y/useKeyWithClickEvents: the keyboard uses the number button (see above).
		<td
			data-testid={props.side === "LEFT" ? "old" : "new"}
			data-side={props.side}
			data-picked={pick?.picked || undefined}
			title={group && !picks ? group : undefined}
			onPointerDown={picker?.onPointerDown}
			onPointerEnter={picker?.onPointerEnter}
			onClick={picker?.onClick}
			className={`${NUMBER_W} ${NUMBER_PAD} text-right align-top select-none ${props.className} ${picker ? "cursor-pointer" : ""}`}
		>
			{picks && n !== undefined ? button(shown, group) : shown}
			{group &&
				(picks ? (
					// The button's description: read with it, once (hidden, a
					// description still).
					<span id={groupId} hidden>
						{group}
					</span>
				) : (
					// No button: the cell's own name says it.
					<span className="sr-only">{group}</span>
				))}
		</td>
	);
}

/**
 * A line's code: its bubbles (the file's, `lead`, side by side on the diff's first row;
 * threads ending on it, `bubble`), sign and text, with the spans painted
 * over its characters (`marks`). Unified, the row carries the
 * paint and the line keeps its width (the table scrolls sideways); side by
 * side the cell is painted and wraps (tabs keep their width), so a long line
 * grows its row and the other side stays aligned. The cell is what a
 * selection maps to a span from (codeSpan.ts): its side, its length, the
 * hunk or gap it is in and its line's place in GitHub's order.
 */
function CodeCell(props: {
	side: DiffSide;
	line: RowLine;
	lang: string | null;
	tabWidth?: number;
	bubble?: ReactNode;
	/** The comment bubble's slots: two with its Resolve beside it (bubbleSlotsOf). */
	bubbleSlots?: number;
	/** Its agent threads' bubble, after the comment bubble. */
	agentBubble?: ReactNode;
	lead?: ReactNode;
	/** The file bubble's slot holds this many bubbles (FileLead.count). */
	leadCount?: number;
	/** The hunk (`h<i>`) or gap (`g<i>`) the cell is in (codeSpan.ts). */
	hunk: string;
	/** In a hunk: its line's index in GitHub's order of it. */
	order?: number;
	marks: readonly Mark[];
	/** A pair's changed tokens on the line, tinted (wordBlocks.ts). */
	words?: Words;
	/** The find's hits on the line's characters. */
	finds?: readonly FindMark[];
	/** Its piece of a group's bracket (GroupBracket.tsx), in its left padding. */
	bracket?: { at: BracketAt; label: string };
	/** Side by side, the Table view: the line on the row's other side (CAR-437). */
	tablePartner?: DiffLine;
	/** Side by side only: the cell's own paint, kind, landing, mark, pick and find. */
	cell?: {
		paint: string;
		landed: boolean;
		commented: boolean;
		picked: boolean;
		/** In the cluster Split cluster would make, not picked (Picker.preview). */
		preview?: boolean;
		current: boolean;
	};
}) {
	const { line, cell, bubble, lead, agentBubble } = props;
	// Glossary terms (CAR-335): the page's matcher, run on this line.
	const glossary = useLineGlossary(line.text);
	// The Table view (CAR-437): the line's cells, when its side's parse has
	// this very line; else its text, as Text shows it.
	// Side by side, each side's grid: the left one the old side's columns.
	const tableState = useContext(TableContext);
	const table = tableState?.status === "ready" ? tableState.table : null;
	const own = props.side === "LEFT" ? "old" : "new";
	const parsed = table ? cellsOf(table, line, own) : undefined;
	const partner =
		table && props.tablePartner
			? cellsOf(table, props.tablePartner, own === "old" ? "new" : "old")
			: undefined;
	const before =
		table &&
		parsed?.side === "new" &&
		line.kind === "context" &&
		line.oldNo !== undefined
			? table.old.get(line.oldNo)
			: undefined;
	// A pair whose cells are the same (only its quoting changed) shows its
	// text, with Text's word marks (pairShowsChange).
	const quotingOnly =
		table !== null &&
		parsed !== undefined &&
		partner !== undefined &&
		parsed.side !== partner.side &&
		!pairShowsChange(
			table,
			parsed.side === "old" ? parsed.cells : partner.cells,
			parsed.side === "old" ? partner.cells : parsed.cells,
		);
	const tableCells = quotingOnly ? undefined : parsed;
	const bubbles =
		(bubble ? (props.bubbleSlots ?? 1) : 0) +
		(lead ? (props.leadCount ?? 1) : 0) +
		(agentBubble ? 1 : 0);
	return (
		<td
			data-testid="code"
			// Cells aren't the line's characters: no text span is mapped from them.
			{...(tableCells || tableState?.status === "pending"
				? {}
				: { [CODE_CELL]: "" })}
			// Its line, as picks and the bar find it, in either view (LINE_CELL).
			data-line-cell=""
			data-side={props.side}
			data-len={line.text.length}
			data-hunk={props.hunk}
			data-order={props.order}
			// The Table view shows this row as text: only its quoting changed.
			data-csv-raw={parsed && !tableCells ? "" : undefined}
			data-kind={cell ? line.kind : undefined}
			data-landed={cell?.landed || undefined}
			data-commented={cell?.commented ? "" : undefined}
			data-picked={cell?.picked || undefined}
			data-split-preview={cell?.preview || undefined}
			data-find-current={cell?.current || undefined}
			aria-busy={props.words?.pending || undefined}
			// Top-aligned next to its number, however tall the other side makes the row.
			// Side by side, a grid keeps its row: never wrapped under its sign.
			className={`${cell ? (tableCells ? "align-top whitespace-pre" : "align-top whitespace-pre-wrap [overflow-wrap:anywhere]") : "whitespace-pre"} ${bubblePad(bubbles)} ${cell?.paint ?? ""} ${props.bracket ? "relative" : ""}`}
		>
			{props.bracket && (
				<BracketPiece at={props.bracket.at} label={props.bracket.label} />
			)}
			{bubbles > 0 && (
				<BubbleSlot>
					{lead}
					{bubble}
					{agentBubble}
				</BubbleSlot>
			)}
			{props.words?.hidden ? (
				<HiddenWarning kind={line.kind} />
			) : props.words?.failed ? (
				<WordsSign failed />
			) : props.words?.pending ? (
				<WordsSign />
			) : (
				<Sign kind={line.kind} />
			)}
			{tableState?.status === "pending" ? (
				<PendingCells />
			) : tableCells && tableState?.status === "ready" ? (
				<LineCellsView
					table={tableState.table}
					side={tableCells.side}
					cells={tableCells.cells}
					partner={partner?.cells}
					contextOld={before?.text === line.text ? before : undefined}
					finds={props.finds}
					spans={props.marks}
					at={{
						side: props.side,
						context: cell !== undefined && line.kind === "context",
						hunk: props.hunk,
						order: props.order,
						len: line.text.length,
					}}
					reviewed={props.words?.tone.endsWith("done")}
				/>
			) : (
				<CodeLine
					text={line.text}
					lang={props.lang}
					tabWidth={props.tabWidth}
					newline={!line.noNewline}
					marks={props.marks}
					finds={props.finds}
					words={props.words}
					glossary={glossary}
				/>
			)}
		</td>
	);
}

/** A side with no line: both its cells say so, in the band tone, with nothing in them. */
function BlankCells({ side }: { side: DiffSide }) {
	return (
		<>
			<td
				data-testid={side === "LEFT" ? "old" : "new"}
				data-blank=""
				className={`${NUMBER_W} bg-band`}
			/>
			<td data-testid="code" data-blank="" className="bg-band" />
		</>
	);
}

const NO_LINES: ReadonlySet<DiffLine> = new Set();

/** What every row of a line takes from its hunk and file. */
interface RowProps {
	shape: Shape;
	lang: string | null;
	tabWidth?: number;
	state?: ClusterView["state"];
	/** The run is a gone cluster's lines (since view): red rail, no controls. */
	gone?: boolean;
	checkbox?: ReactNode;
	landed: Landed | null;
	threads?: RowThreads;
	/** The hunk (`h<i>`) or gap (`g<i>`) the row is in (codeSpan.ts). */
	hunk: string;
	/** In a hunk: a line's index in GitHub's order of it. */
	orderOf?: (line: DiffLine) => number | undefined;
	picker?: Picker;
	composers?: RowComposers;
	find?: DiffFind;
	agent?: AgentRows;
	/** The hunk's paired lines' word marks (wordWork.ts hunkWords of hunkView's pairs), by line. */
	words?: ReadonlyMap<DiffLine, readonly Mark[]>;
	/** The marked lines whose change doesn't show with hidden characters off (hiddenLines). */
	hidden?: ReadonlySet<DiffLine>;
	/** The paired lines whose word marks are still being computed (wordWork.ts). */
	pendingWords?: ReadonlySet<DiffLine>;
	/** The paired lines whose word marks couldn't be computed (wordWork.ts). */
	failedWords?: ReadonlySet<DiffLine>;
	/** Each split or joined line's place in its group's rows as shown, and its label (groupSpans.ts). */
	groups?: ReadonlyMap<DiffLine, GroupSpan>;
	/**
	 * The row starts a cluster right under another of the same colour
	 * (HunkRows): a darker hairline at its top edge (`cluster-seam`).
	 */
	seam?: boolean;
	/**
	 * A context row inside a layout cluster's bar (between two of its
	 * segments, CAR-240): the rail in that cluster's colour.
	 */
	rail?: ClusterView["state"];
}

/** The spans painted over a cell's characters: those of the threads on its keys. */
const marksOf = (keys: LineKey[], threads: RowThreads | undefined): Mark[] =>
	threads ? keys.flatMap((k) => threads.placement.marks.get(k) ?? []) : [];

const NO_MARKS: readonly Mark[] = [];

/**
 * A line's word marks and their tint: its kind's, faded on a reviewed
 * cluster (as REVIEWED_ROW_BG fades the row). A whitespace-only row has none.
 */
function wordsOf(
	line: RowLine,
	props: Pick<RowProps, "words" | "hidden" | "pendingWords" | "failedWords">,
	reviewed: boolean,
): Words | undefined {
	if (line.kind !== "add" && line.kind !== "del") return undefined;
	const marks = props.words?.get(line);
	// A BOM may be hidden on a line without marks (hiddenLines).
	const hidden = props.hidden?.has(line) || undefined;
	const pending = props.pendingWords?.has(line) || undefined;
	const failed = props.failedWords?.has(line) || undefined;
	if (!marks && !hidden && !pending && !failed) return undefined;
	return {
		marks: marks ?? NO_MARKS,
		tone: reviewed ? `${line.kind}-done` : line.kind,
		hidden,
		pending,
		failed,
	};
}

/**
 * What follows a row of lines: the opened rows of the threads ending on it
 * (a pair row may open one per side, the left side's first), then the new
 * threads being written under it. When the shape splits them, each row
 * sits under its side, the composers a row per side with any (a context
 * line's are RIGHT: what is written on it goes to GitHub on RIGHT); else every row spans the table and
 * both sides' composers share one.
 */
function RowTail(props: {
	opened: {
		endKey: LineKey;
		/** The bubble's keys: what closes it. */
		keys: LineKey[];
		ending: ReviewThread[];
		side: DiffSide;
	}[];
	composing: { side: DiffSide; items: NewThreadItem[] }[];
	threads?: RowThreads;
	composers?: RowComposers;
	/** Opened agent threads ending on the row, and Ask agent composers. */
	agentOpened?: {
		endKey: LineKey;
		ending: SpanAgentThread[];
		side: DiffSide;
	}[];
	agentComposing?: { side: DiffSide; items: AgentComposerItem[] }[];
	agent?: AgentRows;
	shape: Shape;
	state?: ClusterView["state"];
}) {
	const { threads, shape, composers, agent } = props;
	const rail = props.state ? RAIL[props.state] : undefined;
	const place = (side: DiffSide): CardPlace =>
		shape.split ? { side } : { columns: columnsOf(shape.view) };
	// Across the table, both sides' composers share the one row.
	const composing = shape.split
		? props.composing
		: [
				{
					side: "RIGHT" as const,
					items: props.composing.flatMap(({ items }) => items),
				},
			];
	const asking = shape.split
		? (props.agentComposing ?? [])
		: [
				{
					side: "RIGHT" as const,
					items: (props.agentComposing ?? []).flatMap(({ items }) => items),
				},
			];
	return (
		<>
			{threads &&
				props.opened.map((cell) => {
					const shown = cell.ending.filter(threads.collapse.shows);
					return (
						<ThreadRow
							key={cell.endKey}
							id={threads.idOf(cell.endKey)}
							readId={threads.readId}
							threads={shown}
							place={place(cell.side)}
							rail={rail}
							onResolved={(t, from) =>
								threads.collapse.resolved({
									key: cell.endKey,
									keys: cell.keys,
									thread: t,
									shown,
									from,
								})
							}
						/>
					);
				})}
			{composers &&
				composing
					.filter(({ items }) => items.length > 0)
					.map(({ side, items }) => (
						<NewThreadRow
							key={side}
							items={items}
							composers={composers}
							place={place(side)}
							rail={rail}
						/>
					))}
			{agent &&
				(props.agentOpened ?? []).map((cell) => (
					<AgentThreadRow
						key={`agent:${cell.endKey}`}
						id={agent.idOf(cell.endKey)}
						threads={cell.ending}
						place={place(cell.side)}
						rail={rail}
					/>
				))}
			{agent &&
				asking
					.filter(({ items }) => items.length > 0)
					.map(({ side, items }) => (
						<TailRow
							key={`agent:${side}`}
							testId="agent-composer-row"
							place={place(side)}
							rail={rail}
						>
							{items.map((item) => (
								<AgentComposer
									key={item.clientId}
									clientId={item.clientId}
									span={item.span}
									quote={agent.quote(item.span)}
									where={agent.where(item.span)}
									comment={agent.comment(item.span)}
									lineTexts={agent.texts(item.span)}
								/>
							))}
						</TailRow>
					))}
		</>
	);
}

/** New threads being written under their span's last row, like a ThreadRow. */
function NewThreadRow(props: {
	items: NewThreadItem[];
	composers: RowComposers;
	place: CardPlace;
	rail?: string;
}) {
	return (
		<TailRow testId="new-thread-row" place={props.place} rail={props.rail}>
			{props.items.map((item) => (
				<NewThread
					key={item.clientId}
					item={item}
					quote={props.composers.quote(item)}
					where={props.composers.where(item)}
					lineTexts={props.composers.texts(item)}
					onPosted={() => props.composers.onPosted(item)}
					headUnsure={props.composers.headUnsure}
				/>
			))}
		</TailRow>
	);
}

/**
 * git's "No newline at end of file" under a line: unified, one note across
 * the row; side by side, the note in the cell of each side whose line lacks
 * it (a context line lacking it shows it on both). Not code, so not part of
 * a text selection.
 */
function NoNewlineRow(props: {
	shape: Shape;
	state?: ClusterView["state"];
	left?: boolean;
	right?: boolean;
}) {
	const columns = columnsOf(props.shape.view);
	// Inside a split or joined line's group: its bracket runs on past.
	const through = useGroupThrough();
	if (props.shape.view === "unified") {
		return (
			<tr data-testid="no-newline" className="select-none">
				<Rail state={props.state} />
				<td
					colSpan={columns - 1}
					className={`px-2 text-muted italic ${through ? THROUGH_CELL : ""}`}
				>
					{through && (
						<BracketPiece
							at="through"
							label={through.label}
							left={throughLeft("unified", through.side, "controls")}
						/>
					)}
					{NO_NEWLINE}
				</td>
			</tr>
		);
	}
	const piece = (side: DiffSide) =>
		through?.side === side && (
			<BracketPiece at="through" label={through.label} />
		);
	const cls = (side: DiffSide) =>
		`px-2 ${through?.side === side ? THROUGH_CELL : ""}`;
	return (
		<tr data-testid="no-newline" className="text-muted italic select-none">
			<Rail state={props.state} />
			<ControlsCell />
			<td />
			<td className={cls("LEFT")}>
				{piece("LEFT")}
				{props.left && NO_NEWLINE}
			</td>
			<td />
			<td className={cls("RIGHT")}>
				{piece("RIGHT")}
				{props.right && NO_NEWLINE}
			</td>
		</tr>
	);
}

/** One line as a unified row: its numbers on both sides and its code. */
function LineRow(props: RowProps & { line: RowLine; order?: number }) {
	const { line, state, threads, shape, picker } = props;
	const cell = codeCellOf(line);
	const isPicked = picker?.keys.has(pickKey(cell)) ?? false;
	const reviewed = state === "reviewed";
	const keys = threads ? rowKeys(line) : [];
	// A context row is two lines, RIGHT by its new number and LEFT by its
	// old one: threads ending on either share its bubble.
	const { commented, ending, endKey, open } = cellThreads(keys, threads);
	const landed = landedPhase(props.landed, line);
	// The find's current hit: on either of the row's numbers (a ws row's
	// other line lands here too), its wash over the row.
	const current = landingOn(props.find?.current ?? null, line);
	const rowBg = (reviewed ? REVIEWED_ROW_BG : ROW_BG)[line.kind];
	const numberBg = (reviewed ? REVIEWED_NUMBER_BG : NUMBER_BG)[line.kind];
	// A pair row has both numbers: a thread on its old side is named by it.
	const onOld =
		line.newNo === undefined ||
		(line.kind === "ws" &&
			ending.length > 0 &&
			ending.every((t) => t.anchor?.side === "LEFT"));
	const rowState = useContext(TableContext);
	const where = onOld
		? whereOn(rowState, "old", line.oldNo, `on old line ${line.oldNo}`)
		: whereOn(rowState, "new", line.newNo, `on line ${line.newNo}`);
	// The commented range: the accent stripe and tinted numbers (thread-mark),
	// unlike a landed line's tint and rail; not while it is landed on.
	const mark = commented && landed !== "on" ? "thread-mark" : "";
	const composing = props.composers?.at(keys) ?? [];
	// The agent's threads and composers, whether or not comments are in.
	const agentKeys = props.agent ? rowKeys(line) : [];
	const asked = cellAgent(agentKeys, props.agent);
	const asking = props.agent?.composersAt(agentKeys) ?? [];
	// The number GitHub knows the row by takes the pick's button (and its
	// tab stop); the other number picks the row too, by pointer.
	const pick = (side: DiffSide) => pickOf(cell, side === cell.side, picker);
	// A split or joined line (CAR-130): its piece of the bracket, its label
	// on its own number, and what's inserted under it inside the group.
	const group =
		line.kind === "ws" ? undefined : props.groups?.get(line as DiffLine);
	const through: Through | null =
		group && group.at !== "last"
			? { label: group.label, side: cell.side }
			: null;
	// The Table view (CAR-437): the file's header line is the grid's header.
	const csvHeader =
		rowState?.status === "ready" && isHeaderLine(rowState.table, line);
	return (
		<>
			<tr
				data-testid="diff-line"
				data-csv-header={csvHeader || undefined}
				data-kind={line.kind}
				data-ws={line.kind === "ws" ? wsSide(line) : undefined}
				data-reviewed={reviewed || undefined}
				data-crossed={state === "crossed-off" || undefined}
				data-old-no={line.oldNo}
				data-new-no={line.newNo}
				data-base-no={baseAttr(line.baseNo)}
				data-ps-no={line.psNo}
				data-ps-moved={line.psMoved || undefined}
				data-off-github={line.offGithub || undefined}
				data-landed={landed === "on" || undefined}
				data-commented={commented ? "" : undefined}
				data-picked={isPicked || undefined}
				data-find-current={current || undefined}
				data-seam={props.seam || undefined}
				data-rail={props.rail}
				className={`${rowBg} ${landed ? LANDED_CLASS[landed] : ""} ${mark} ${isPicked ? "line-picked" : ""} ${current ? "mark-tint" : ""} ${props.seam ? "cluster-seam" : ""}`}
			>
				<Rail state={state ?? props.rail} gone={props.gone} />
				<ControlsCell>{props.checkbox}</ControlsCell>
				<NumberCell
					side="LEFT"
					n={line.oldNo}
					className={numberBg}
					picker={picker}
					pick={pick("LEFT")}
					group={cell.side === "LEFT" ? group?.label : undefined}
				/>
				<NumberCell
					side="RIGHT"
					n={line.newNo}
					className={numberBg}
					picker={picker}
					pick={pick("RIGHT")}
					group={cell.side === "RIGHT" ? group?.label : undefined}
				/>
				<CodeCell
					side={cell.side}
					line={line}
					bracket={group && { at: group.at, label: group.label }}
					lang={props.lang}
					tabWidth={props.tabWidth}
					hunk={props.hunk}
					order={props.order}
					marks={marksOf(keys, threads)}
					finds={props.find?.marksOf(cell.side, cell.line)}
					words={wordsOf(line, props, reviewed)}
					bubbleSlots={bubbleSlotsOf(ending)}
					bubble={
						endKey &&
						threads && (
							<ThreadBubble
								inline
								resolve
								threads={ending}
								where={where}
								open={open}
								controls={open ? threads.idOf(endKey) : undefined}
								onToggle={() => threads.toggle(endKey, keys)}
								focus={threads.focus !== null && keys.includes(threads.focus)}
								onFocused={threads.onFocused}
							/>
						)
					}
					agentBubble={agentBubbleOf(asked, agentKeys, props.agent, where)}
				/>
			</tr>
			<GroupThrough.Provider value={through}>
				{line.noNewline && <NoNewlineRow shape={shape} state={state} />}
				<RowTail
					opened={
						open && endKey ? [{ endKey, keys, ending, side: cell.side }] : []
					}
					composing={[{ side: cell.side, items: composing }]}
					threads={threads}
					composers={props.composers}
					agentOpened={
						asked.open && asked.endKey
							? [
									{
										endKey: asked.endKey,
										ending: asked.ending,
										side: cell.side,
									},
								]
							: []
					}
					agentComposing={[{ side: cell.side, items: asking }]}
					agent={props.agent}
					shape={shape}
					state={state}
				/>
			</GroupThrough.Provider>
		</>
	);
}

/** A cell's bubbles: the file's (`lead`) and its line's threads'. */
interface Bubbles {
	lead?: ReactNode;
	bubble?: ReactNode;
	/** The comment bubble's slots: two with its Resolve beside it. */
	bubbleSlots?: number;
	agent?: ReactNode;
}

/**
 * One side's cell of a pair row: its line, what its threads make of it, its
 * landing, the spans painted over its characters, its line's place in
 * GitHub's order and the pick its number makes.
 */
interface Cell {
	line: RowLine;
	keys: LineKey[];
	commented: boolean;
	ending: ReviewThread[];
	endKey?: LineKey;
	open: boolean;
	landed?: Landed["phase"];
	where: string;
	marks: Mark[];
	/** The find's hits on the cell's line, and whether the current hit is on it. */
	finds?: readonly FindMark[];
	current: boolean;
	words?: Words;
	order?: number;
	pick: NumberPick;
	/** Its agent threads (a context line's: in the right cell only). */
	agentKeys: LineKey[];
	/**
	 * A context line's bubble, shown in both cells: the row's keys (what
	 * closes it), whether its threads are open under either cell, and
	 * whether this cell's bubble takes a focus asked of the line.
	 */
	shared?: { keys: LineKey[]; expanded?: LineKey; focus: boolean };
}

/**
 * One row of the side-by-side table: a context line on both sides, or a
 * pair with a line on each side that has one (sideBySide.ts). Each cell is
 * under its own side's key, with its own paint, mark, bubble, landing, pick
 * and opened thread row (the left side's first); a context line is one line
 * shown twice: its threads' bubble is in both cells (each opening them under
 * its own side), and its mark, spans, pick and landing paint both cells
 * (what is written on it is under the right cell; either cell, and
 * either number's button, picks or selects it as RIGHT, the cells contract). The file's bubble (`lead`, on
 * the diff's first row: a context row, with a cell on each side) sits in
 * the right cell beside the line's, its row right under the pair row. On a
 * phone (the shape that isn't `split`) a half is too narrow to keep room
 * for bubbles: they sit in a BubbleRow of their own right under the pair
 * row instead (a context line's once, on the right).
 */
function PairRow(
	props: RowProps & {
		row: SideRow;
		/** The file's bubble and its threads' row (the diff's first row). */
		lead?: FileLead;
	},
) {
	const { row, state, threads, shape, picker, lead, agent } = props;
	const tableState = useContext(TableContext);
	const reviewed = state === "reviewed";
	const cellOf = (
		line: RowLine,
		source: DiffLine,
		keys: LineKey[],
		where: string,
	): Cell => {
		const code = codeCellOf(line);
		return {
			line,
			keys,
			...cellThreads(keys, threads),
			landed: landedPhase(props.landed, line),
			where,
			marks: marksOf(keys, threads),
			finds: props.find?.marksOf(code.side, code.line),
			current: landingOn(props.find?.current ?? null, line),
			words: wordsOf(line, props, reviewed),
			order: props.orderOf?.(source),
			pick: pickOf(code, true, picker),
			agentKeys: agent ? rowKeys(line) : [],
		};
	};
	let left: Cell | undefined;
	let right: Cell | undefined;
	if (row.kind === "context") {
		const line = row.line;
		const keys = threads ? rowKeys(line) : [];
		const both = cellOf(
			line,
			line,
			keys,
			whereOn(tableState, "new", line.newNo, `on line ${line.newNo}`),
		);
		// One line shown twice, its threads' bubble in both cells: each
		// opens them under its own side's key, so under the side clicked.
		// Opened under both keys (a comment posted on it while open), the
		// first opened keeps them (the open set keeps the order they came in).
		const leftKey = lineKey("LEFT", line) ?? undefined;
		const rightKey = lineKey("RIGHT", line) ?? undefined;
		let firstOpen: LineKey | undefined;
		if (threads && both.endKey) {
			for (const k of threads.open) {
				if (k === leftKey || k === rightKey) {
					firstOpen = k;
					break;
				}
			}
		}
		const openLeft = Boolean(leftKey && firstOpen === leftKey);
		// The key the opened row is under (its id), for both bubbles.
		const expanded = both.open ? (openLeft ? leftKey : rightKey) : undefined;
		const shared = (focus: boolean) =>
			both.endKey ? { keys, expanded, focus } : undefined;
		right = {
			...both,
			endKey: both.endKey && rightKey,
			open: both.open && !openLeft,
			shared: shared(!shape.split || !openLeft),
		};
		// Each number a button for it, named by the number it shows; what
		// is written on it is under the right cell.
		left = {
			...both,
			keys: [],
			endKey: both.endKey && leftKey,
			open: openLeft,
			where: whereOn(
				tableState,
				"old",
				line.oldNo,
				`on old line ${line.oldNo}`,
			),
			pick: { ...both.pick, label: `Old line ${line.oldNo}` },
			shared: shared(openLeft),
			agentKeys: [],
		};
	} else {
		if (row.del) {
			const line = sideLine(row.del, row.ws);
			left = cellOf(
				line,
				row.del,
				threads ? rowKeys(line) : [],
				whereOn(tableState, "old", line.oldNo, `on old line ${line.oldNo}`),
			);
		}
		if (row.add) {
			const line = sideLine(row.add, row.ws);
			right = cellOf(
				line,
				row.add,
				threads ? rowKeys(line) : [],
				whereOn(tableState, "new", line.newNo, `on line ${line.newNo}`),
			);
		}
	}
	const phase = left?.landed ?? right?.landed;
	const commented = Boolean(left?.commented || right?.commented);
	const isPicked = Boolean(left?.pick.picked || right?.pick.picked);
	// Each side's cell, left first: what its threads open and what is being
	// written on its keys follows it (a context line's keys are all in its
	// right cell, so what is written on it is on the right).
	const sides: [DiffSide, Cell | undefined][] = [
		["LEFT", left],
		["RIGHT", right],
	];
	// A cell's bubbles: the file's (right, first row) then its threads'.
	const bubblesOf = (side: DiffSide, cell: Cell | undefined): Bubbles => {
		const fileBubble = side === "RIGHT" ? lead?.bubble : undefined;
		const endKey = cell?.endKey;
		const shared = cell?.shared;
		// A context line's: open under either cell, the row's keys.
		const expanded = shared ? shared.expanded : cell?.open && endKey;
		const keys = shared?.keys ?? cell?.keys ?? [];
		const lineBubble = cell && endKey && threads && (
			<ThreadBubble
				inline
				resolve
				threads={cell.ending}
				where={cell.where}
				open={Boolean(expanded)}
				controls={expanded ? threads.idOf(expanded) : undefined}
				onToggle={() => threads.toggle(endKey, keys)}
				focus={
					threads.focus !== null &&
					keys.includes(threads.focus) &&
					(shared?.focus ?? true)
				}
				onFocused={threads.onFocused}
			/>
		);
		const agentKeys = cell?.agentKeys ?? [];
		return {
			lead: fileBubble,
			bubble: lineBubble || undefined,
			bubbleSlots: lineBubble ? bubbleSlotsOf(cell.ending) : 0,
			agent: cell
				? agentBubbleOf(
						cellAgent(agentKeys, agent),
						agentKeys,
						agent,
						cell.where,
					)
				: undefined,
		};
	};
	// The unified Table view (CAR-437): the pair on one row, each column
	// once, a changed cell holding its old and new value (PairCellsView).
	const merged = tableState !== null && shape.view === "unified";
	const own = !shape.split && !merged;
	// A split or joined line's group (CAR-130): each side's line's place
	// in it; the bracket runs down the run's side.
	const sourceOf = (side: DiffSide) =>
		row.kind === "context" ? undefined : side === "LEFT" ? row.del : row.add;
	const groupOf = (side: DiffSide) => {
		const source = sourceOf(side);
		return source ? props.groups?.get(source) : undefined;
	};
	const runSide = (["LEFT", "RIGHT"] as const).find((side) => {
		const g = groupOf(side);
		return g && g.group.one !== sourceOf(side);
	});
	const runGroup = runSide && groupOf(runSide);
	const through: Through | null =
		runSide && runGroup && runGroup.at !== "last"
			? { label: runGroup.label, side: runSide }
			: null;
	const cells = (side: DiffSide, cell: Cell | undefined) => {
		if (!cell) return <BlankCells side={side} />;
		const { line } = cell;
		const bubbles: Bubbles = own ? {} : bubblesOf(side, cell);
		// The landing's tint (or the find's current hit's), else the
		// commented range's stripe and numbers; a pick's wash over either.
		const mark = `${
			cell.landed === "on" || cell.current
				? "mark-tint-cell"
				: cell.commented
					? "thread-mark-cell"
					: ""
		} ${cell.pick.picked ? "line-picked-cell" : ""} ${cell.pick.preview ? "line-split-cell" : ""}`;
		const numberBg = (reviewed ? REVIEWED_NUMBER_BG : NUMBER_BG)[line.kind];
		const bg = (reviewed ? REVIEWED_ROW_BG : ROW_BG)[line.kind];
		return (
			<>
				<NumberCell
					side={side}
					n={side === "LEFT" ? line.oldNo : line.newNo}
					className={`${numberBg} ${mark}`}
					picker={picker}
					pick={cell.pick}
					group={groupOf(side)?.label}
				/>
				<CodeCell
					side={side}
					line={line}
					bracket={
						side === runSide && runGroup
							? { at: runGroup.at, label: runGroup.label }
							: undefined
					}
					lang={props.lang}
					tabWidth={props.tabWidth}
					tablePartner={
						row.kind === "pair"
							? side === "LEFT"
								? row.add
								: row.del
							: undefined
					}
					hunk={props.hunk}
					order={cell.order}
					marks={cell.marks}
					finds={cell.finds}
					words={cell.words}
					lead={bubbles.lead}
					leadCount={lead?.count}
					agentBubble={bubbles.agent}
					bubbleSlots={bubbles.bubbleSlots}
					cell={{
						paint: `${bg} ${mark}`,
						landed: cell.landed === "on",
						commented: cell.commented,
						picked: cell.pick.picked,
						preview: cell.pick.preview,
						current: cell.current,
					}}
					bubble={bubbles.bubble}
				/>
			</>
		);
	};
	const noNewline = {
		left: Boolean(left?.line.noNewline),
		right: Boolean(right?.line.noNewline),
	};
	// The Table view (CAR-437): the file's header line is the grid's header.
	const csvHeader =
		tableState?.status === "ready" &&
		[
			row.kind === "context" ? row.line : undefined,
			row.kind === "pair" ? row.del : undefined,
			row.kind === "pair" ? row.add : undefined,
		].some((l) => l !== undefined && isHeaderLine(tableState.table, l));
	return (
		<>
			<tr
				data-testid="diff-line"
				data-csv-header={csvHeader || undefined}
				data-kind={
					merged && row.kind === "pair"
						? row.del && row.add
							? "pair"
							: row.del
								? "del"
								: "add"
						: row.kind
				}
				data-reviewed={reviewed || undefined}
				data-old-no={left?.line.oldNo}
				data-new-no={right?.line.newNo}
				data-base-no={baseAttr(left?.line.baseNo)}
				data-ps-no={left?.line.psNo}
				data-ps-moved={left?.line.psMoved || undefined}
				data-off-github={right?.line.offGithub || undefined}
				data-landed={phase === "on" || undefined}
				data-commented={commented ? "" : undefined}
				data-picked={isPicked || undefined}
				data-seam={props.seam || undefined}
				data-rail={props.rail}
				className={`${phase ? LANDED_ROW[phase] : ""} ${props.seam ? "cluster-seam" : ""}`}
			>
				<Rail state={state ?? props.rail} gone={props.gone} />
				<ControlsCell>{props.checkbox}</ControlsCell>
				{merged ? (
					<MergedCells
						row={row}
						left={left}
						right={right}
						state={tableState}
						reviewed={reviewed}
						// A context line's threads once (its right cell's), as BubbleRow does.
						bubbles={[
							row.kind === "context" ? {} : bubblesOf("LEFT", left),
							bubblesOf("RIGHT", right),
						]}
						leadCount={lead?.count}
						picker={picker}
						hunk={props.hunk}
					/>
				) : (
					<>
						{cells("LEFT", left)}
						{cells("RIGHT", right)}
					</>
				)}
			</tr>
			<GroupThrough.Provider value={through}>
				{own && (
					<BubbleRow
						// A context line's bubble once, on the right.
						left={row.kind === "context" ? {} : bubblesOf("LEFT", left)}
						right={bubblesOf("RIGHT", right)}
						state={state}
					/>
				)}
				{lead?.row(columnsOf(shape.view), state ? RAIL[state] : undefined)}
				{(noNewline.left || noNewline.right) && (
					<NoNewlineRow shape={shape} state={state} {...noNewline} />
				)}
				<RowTail
					opened={sides.flatMap(([side, cell]) =>
						cell?.open && cell.endKey
							? [
									{
										endKey: cell.endKey,
										keys: cell.shared?.keys ?? cell.keys,
										ending: cell.ending,
										side,
									},
								]
							: [],
					)}
					composing={sides.map(([side, cell]) => ({
						side,
						items: props.composers?.at(cell?.keys ?? []) ?? [],
					}))}
					threads={threads}
					composers={props.composers}
					agentOpened={sides.flatMap(([side, cell]) => {
						const asked = cellAgent(cell?.agentKeys ?? [], agent);
						return asked.open && asked.endKey
							? [{ endKey: asked.endKey, ending: asked.ending, side }]
							: [];
					})}
					agentComposing={sides.map(([side, cell]) => ({
						side,
						items: agent?.composersAt(cell?.agentKeys ?? []) ?? [],
					}))}
					agent={agent}
					shape={shape}
					state={state}
				/>
			</GroupThrough.Provider>
		</>
	);
}

/**
 * The unified Table view's row (CAR-437): both numbers, then one code cell
 * holding the row's cells. A removed and an added line paired on it show
 * each column once (PairCellsView); a lone removed or added line its own
 * cells, the row red or green with its `-`/`+`; an unchanged line its
 * cells, a removed column's from its old line. A line the parse doesn't
 * have as it is (or a pair whose cells are the same: only its quoting
 * changed) shows its text, as Text does, with Text's word marks: never a
 * changed line that looks unchanged (principle 2).
 */
function MergedCells(props: {
	row: SideRow;
	left?: Cell;
	right?: Cell;
	state: TableState | null;
	reviewed: boolean;
	bubbles: [Bubbles, Bubbles];
	leadCount?: number;
	picker?: Picker;
	/** The hunk (`h<i>`) or gap (`g<i>`) the row is in (codeSpan.ts). */
	hunk: string;
}) {
	const { row, left, right, reviewed, picker } = props;
	const one = row.kind === "context" ? row.line : undefined;
	const kind: RowLine["kind"] =
		row.kind === "context"
			? "context"
			: left && right
				? "context"
				: left
					? "del"
					: "add";
	const lineKind = one
		? "context"
		: left && !right
			? "del"
			: right && !left
				? "add"
				: "pair";
	const bg =
		lineKind === "del" || lineKind === "add"
			? (reviewed ? REVIEWED_ROW_BG : ROW_BG)[lineKind]
			: "";
	const numberBg = (line?: RowLine) =>
		line
			? (reviewed ? REVIEWED_NUMBER_BG : NUMBER_BG)[
					line.kind === "ws" ? "ws" : line.kind
				]
			: "";
	const mark = `${
		left?.landed === "on" ||
		right?.landed === "on" ||
		left?.current ||
		right?.current
			? "mark-tint-cell"
			: left?.commented || right?.commented
				? "thread-mark-cell"
				: ""
	} ${left?.pick.picked || right?.pick.picked ? "line-picked-cell" : ""}`;
	const [lb, rb] = props.bubbles;
	const parts = [rb.lead, lb.bubble, rb.bubble, lb.agent, rb.agent].filter(
		Boolean,
	);
	// A comment bubble with its Resolve beside it takes two slots.
	const count =
		parts.length +
		(rb.lead ? (props.leadCount ?? 1) - 1 : 0) +
		(lb.bubble ? (lb.bubbleSlots ?? 1) - 1 : 0) +
		(rb.bubble ? (rb.bubbleSlots ?? 1) - 1 : 0);
	const table = props.state?.status === "ready" ? props.state.table : null;
	const found = (line?: RowLine) =>
		table && line ? cellsOf(table, line) : undefined;
	// The line a side's characters are of: what a selection in them maps
	// back to (codeSpan.ts). An unchanged line's is RIGHT.
	const atOf = (cell: Cell | undefined, side: DiffSide): LineAt | undefined =>
		cell && {
			side: one ? "RIGHT" : side,
			hunk: props.hunk,
			order: cell.order,
			len: cell.line.text.length,
		};
	const leftAt = atOf(left, "LEFT");
	const rightAt = atOf(right, "RIGHT");
	// A line as Text draws it (its word marks, its threads' spans, its find
	// hits, its glossary terms), the line's own characters.
	const line = (cell: Cell, side: DiffSide) => (
		<TextValue
			text={cell.line.text}
			newline={!cell.line.noNewline}
			marks={cell.marks}
			finds={cell.finds}
			words={cell.words}
			at={side === "LEFT" ? leftAt : rightAt}
		/>
	);
	const raw = (cell: Cell | undefined, side: "old" | "new") =>
		cell ? (
			<span data-sub={side}>
				{line(cell, side === "old" ? "LEFT" : "RIGHT")}
			</span>
		) : null;
	let content: ReactNode;
	let asText = false;
	if (props.state?.status === "pending") content = <PendingCells />;
	else if (!table) content = raw(right ?? left, right ? "new" : "old");
	else if (one) {
		const c = found(one);
		const before =
			one.oldNo === undefined ? undefined : table.old.get(one.oldNo);
		if (c)
			content = (
				<LineCellsView
					table={table}
					side={c.side}
					cells={c.cells}
					contextOld={
						c.side === "new" && before?.text === one.text ? before : undefined
					}
					finds={right?.finds}
					spans={right?.marks}
					at={rightAt}
					reviewed={reviewed}
				/>
			);
		else {
			asText = true;
			content = raw(right ?? left, "new");
		}
	} else if (left && right) {
		const o = found(left.line);
		const n = found(right.line);
		if (
			o?.side === "old" &&
			n?.side === "new" &&
			pairShowsChange(table, o.cells, n.cells)
		)
			content = (
				<PairCellsView
					table={table}
					del={o.cells}
					add={n.cells}
					header={
						isHeaderLine(table, left.line) || isHeaderLine(table, right.line)
					}
					oldFinds={left.finds}
					newFinds={right.finds}
					oldSpans={left.marks}
					newSpans={right.marks}
					oldAt={leftAt}
					newAt={rightAt}
					reviewed={reviewed}
				/>
			);
		else {
			asText = true;
			// The pair's two lines, a red `-` and a green `+`, beside the sign.
			content = (
				<span className="inline-block align-top">
					<SubLine side="old" reviewed={reviewed}>
						{line(left, "LEFT")}
					</SubLine>
					<SubLine side="new" reviewed={reviewed}>
						{line(right, "RIGHT")}
					</SubLine>
				</span>
			);
		}
	} else {
		const cell = (left ?? right) as Cell;
		const c = found(cell.line);
		if (c)
			content = (
				<LineCellsView
					table={table}
					side={c.side}
					cells={c.cells}
					finds={cell.finds}
					spans={cell.marks}
					at={left ? leftAt : rightAt}
					reviewed={reviewed}
				/>
			);
		else {
			asText = true;
			content = raw(cell, left ? "old" : "new");
		}
	}
	return (
		<>
			<NumberCell
				side="LEFT"
				n={left?.line.oldNo ?? one?.oldNo}
				className={`${numberBg(left?.line ?? one)} ${mark}`}
				picker={picker}
				pick={left?.pick}
			/>
			<NumberCell
				side="RIGHT"
				n={right?.line.newNo ?? one?.newNo}
				className={`${numberBg(right?.line ?? one)} ${mark}`}
				picker={picker}
				pick={right?.pick}
			/>
			<td
				data-testid="code"
				data-side={right ? "RIGHT" : "LEFT"}
				// The row's line, as picks and the bar find it (LINE_CELL,
				// CAR-516): a pair's or an unchanged line's RIGHT one, as Text.
				data-line-cell=""
				data-hunk={props.hunk}
				data-order={(right ?? left)?.order}
				data-len={(right ?? left)?.line.text.length}
				data-pair={lineKind === "pair" ? "" : undefined}
				data-csv-raw={asText && table ? "" : undefined}
				className={`whitespace-pre ${bubblePad(count)} ${bg} ${mark}`}
			>
				{lineKind === "pair" && left && (
					// The pair's removed line, for picks (CAR-516): a pick of the
					// row takes both its lines, as Split and the rest need.
					<span
						hidden
						data-line-cell=""
						data-pair=""
						data-side="LEFT"
						data-hunk={props.hunk}
						data-order={left.order}
						data-len={left.line.text.length}
					/>
				)}
				{count > 0 && (
					<BubbleSlot>
						{rb.lead}
						{lb.bubble}
						{rb.bubble}
						{lb.agent}
						{rb.agent}
					</BubbleSlot>
				)}
				<Sign kind={kind} />
				{content}
			</td>
		</>
	);
}

/**
 * Side by side on a phone: a pair row's bubbles in a slim row of their own
 * right under it, so its narrow code cells keep their width. A left cell's
 * bubbles sit at the left, a right cell's at the right; the cluster's rail
 * carries on beside them. Not a line (no `diff-line`, numbers or code
 * cells) and not a thread row: the scroll anchor, the line picks and the
 * floating cluster controls pass it by, and so does a text selection
 * (select-none). None when neither cell has any.
 */
function BubbleRow(props: {
	left: Bubbles;
	right: Bubbles;
	state?: ClusterView["state"];
}) {
	const { left, right } = props;
	// In a run whose touch controls stack, clear of the controls column.
	const clear = useContext(StackControls);
	const through = useGroupThrough();
	const has = (b: Bubbles) => Boolean(b.lead || b.bubble || b.agent);
	if (!has(left) && !has(right)) return null;
	const group = (side: DiffSide, b: Bubbles) => (
		<div
			data-bubbles={side}
			className={`flex ${side === "RIGHT" ? "justify-end" : ""}`}
		>
			{b.lead}
			{b.bubble}
			{b.agent}
		</div>
	);
	return (
		<tr
			data-testid="bubble-row"
			data-clear-of-controls={clear || undefined}
			className="select-none"
		>
			<Rail state={props.state} />
			<td
				colSpan={columnsOf("side-by-side") - 1}
				className={`px-2 py-0 ${clear ? CLEAR_OF_CONTROLS : ""} ${through ? THROUGH_CELL : ""}`}
			>
				{through && (
					<BracketPiece
						at="through"
						label={through.label}
						left={throughLeft("side-by-side", through.side, "controls")}
					/>
				)}
				<div className={`grid grid-cols-2 ${UNDER_CONTROLS}`}>
					{group("LEFT", left)}
					{group("RIGHT", right)}
				</div>
			</td>
		</tr>
	);
}

/**
 * A row above a cluster's lines saying what happened to it since the
 * compared patch set (KindChip): reworked, new, gone, or carried.
 */
/** A cluster's chip kind on its KindRow: gone, reworked, new or carried. */
const kindOf = (
	entry: KindEntry | undefined,
	carried: ClusterView["carried"],
) =>
	entry?.kind === "gone"
		? "gone"
		: entry?.kind === "reworked" || entry?.kind === "new"
			? entry.kind
			: carried
				? "carried"
				: null;

/** Whether KindRow draws a row (HunkRows' seams: a band row between two runs). */
const kindRowShows = (props: {
	entry?: KindEntry;
	carried?: ClusterView["carried"];
	linesCarried?: ClusterView["linesCarried"];
	sinceOnly?: string;
	inconclusive?: Inconclusive;
}) =>
	kindOf(props.entry, props.carried) !== null ||
	props.sinceOnly !== undefined ||
	props.inconclusive !== undefined ||
	(props.linesCarried ? size(props.linesCarried.lines) : 0) > 0;

/**
 * Review artifacts' carried mark on a cluster (ClusterView.inconclusiveLines):
 * its chip marks the cluster reviewed (InconclusiveChip).
 */
interface Inconclusive {
	onReview: () => void;
	readOnly?: boolean;
	/** Some of its lines only: how many. */
	lines?: number;
}

/** A cluster's inconclusive chip, when it has carried lines (Review artifacts). */
function inconclusiveOf(
	cluster: ClusterView | undefined,
	onToggle: ((c: ClusterView) => void) | undefined,
	readOnly: boolean | undefined,
): Inconclusive | undefined {
	const lines = cluster?.inconclusiveLines;
	if (!cluster || !lines || lines.length === 0 || !onToggle) return undefined;
	const n = size(lines);
	return {
		onReview: () => onToggle(cluster),
		readOnly,
		...(cluster.kind === "lines" && n < cluster.lines ? { lines: n } : {}),
	};
}

function KindRow(props: {
	columns: number;
	state?: ClusterView["state"];
	gone?: boolean;
	entry?: KindEntry;
	carried?: ClusterView["carried"];
	/** Lines whose mark the engine carried (CAR-195): a chip of their own. */
	linesCarried?: ClusterView["linesCarried"];
	/** A piece that owns no line of this snapshot: reverted, or removed. */
	sinceOnly?: "reverted" | "removed";
	from?: number;
	/** Review artifacts' carried mark: a yellow chip that marks it. */
	inconclusive?: Inconclusive;
}) {
	const kind = kindOf(props.entry, props.carried);
	const lines = props.linesCarried ? size(props.linesCarried.lines) : 0;
	if (!kindRowShows(props)) return null;
	return (
		<tr
			data-testid="cluster-kind"
			data-kind={
				kind ?? props.sinceOnly ?? (props.inconclusive && "inconclusive")
			}
			data-inconclusive={props.inconclusive ? "" : undefined}
			className="bg-band"
		>
			{props.inconclusive ? (
				<td aria-hidden className="w-1 min-w-1 bg-warn p-0" />
			) : (
				<Rail state={props.state} gone={props.gone} />
			)}
			<td
				colSpan={props.columns - 1}
				// On touch, Inconclusive's chip is a button: its row leaves room
				// for its 44px tap area, clear of the mark below (principle 5).
				className={`px-2 py-0.5 ${props.inconclusive ? "pointer-coarse:py-5" : ""}`}
			>
				<span className="flex items-center gap-1">
					{kind && (
						<KindChip
							kind={kind}
							from={
								kind === "carried" ? props.carried?.from : props.entry?.from
							}
							rule={props.carried?.rule}
						/>
					)}
					{props.sinceOnly && (
						<KindChip kind={props.sinceOnly} from={props.from} />
					)}
					{lines > 0 && (
						<KindChip
							kind="carried"
							count={lines}
							testId="lines-carried"
							tip={`${lines} line${lines === 1 ? "" : "s"} unchanged since PS${props.linesCarried?.from}: your marks carried over`}
						/>
					)}
					{props.inconclusive && (
						<InconclusiveChip
							onReview={props.inconclusive.onReview}
							readOnly={props.inconclusive.readOnly}
							lines={props.inconclusive.lines}
						/>
					)}
				</span>
			</td>
		</tr>
	);
}

function CrossedOffNote(props: { cluster: ClusterView; id?: string }) {
	if (props.cluster.state !== "crossed-off") return null;
	return (
		<span
			id={props.id}
			className="ml-2 rounded bg-crossed/20 px-1 font-sans text-done select-none"
		>
			{props.cluster.reason
				? `Crossed off: ${props.cluster.reason}`
				: "Crossed off"}
		</span>
	);
}

/**
 * The runs of a gap's lines that aren't loaded, top down (lines on their way
 * or failed are in them: their run's row says so).
 */
function hiddenRuns(
	gap: Gap,
	loaded: ReadonlyMap<number, DiffLine>,
): { from: number; to: number }[] {
	const runs: { from: number; to: number }[] = [];
	for (let n = gap.from; n <= gap.to; n++) {
		if (loaded.has(n)) continue;
		const last = runs[runs.length - 1];
		if (last && last.to === n - 1) last.to = n;
		else runs.push({ from: n, to: n });
	}
	return runs;
}

/** One click's worth of lines for each way a gap can grow. */
function expansions(gap: Gap, top: number, bottom: number, remaining: number) {
	const start = gap.from + top;
	const end = gap.to - bottom;
	const plural = (n: number) => `${n} ${n === 1 ? "line" : "lines"}`;
	if (gap.above && gap.below && remaining <= EXPAND_STEP) {
		return [
			{
				glyph: "↕" as const,
				label: `Load all ${plural(remaining)}`,
				from: start,
				to: end,
			},
		];
	}
	const step = Math.min(EXPAND_STEP, remaining);
	const result = [];
	if (gap.above) {
		result.push({
			glyph: "↓" as const,
			label: `Load ${plural(step)} below`,
			from: start,
			to: start + step - 1,
		});
	}
	if (gap.below) {
		result.push({
			glyph: "↑" as const,
			label: `Load ${plural(step)} above`,
			from: end - step + 1,
			to: end,
		});
	}
	return result;
}

/**
 * Each arrow's name on its gap row while the pointer is where a click would
 * press it (`data-hot`), and how the arrow lights up then: as when hovered.
 */
const HOT = {
	"↓": {
		name: "down",
		lit: "group-data-[hot=down]/gap:bg-pressed group-data-[hot=down]/gap:text-ink",
	},
	"↑": {
		name: "up",
		lit: "group-data-[hot=up]/gap:bg-pressed group-data-[hot=up]/gap:text-ink",
	},
	"↕": {
		name: "all",
		lit: "group-data-[hot=all]/gap:bg-pressed group-data-[hot=all]/gap:text-ink",
	},
} as const;

type Glyph = keyof typeof HOT;

/**
 * A hidden-lines row that is its arrows' pointer target (gapRowTarget): a
 * click anywhere presses the arrow under the pointer, which is lit while
 * the pointer is there (`data-hot`, set on the element: no re-render per
 * move). When the arrows change under a still pointer (↑ turned ↓ ↑ into
 * ↕), the light follows at once. A pointer convenience only: the
 * keyboard has the buttons, and the row is never focusable.
 */
function GapRowTr(props: {
	glyphs: Glyph[];
	onPress: (index: number) => void;
	className: string;
	/** Inside a layout cluster's bar (CAR-240). */
	rail?: ClusterView["state"];
	children: ReactNode;
}) {
	const row = useRef<HTMLTableRowElement>(null);
	const pointer = useRef<{ target: EventTarget | null; clientY: number }>(null);
	const glyphs = props.glyphs.join("");
	// biome-ignore lint/correctness/useExhaustiveDependencies: the arrows, by their glyphs.
	const light = useCallback(() => {
		const el = row.current;
		if (!el) return;
		const at = pointer.current;
		if (!at || props.glyphs.length === 0) {
			delete el.dataset.hot;
			return;
		}
		const index = gapRowTarget(
			{ ...at, currentTarget: el },
			props.glyphs.length,
		);
		const glyph = index === null ? undefined : props.glyphs[index];
		el.dataset.hot = glyph ? HOT[glyph].name : "";
	}, [glyphs]);
	useLayoutEffect(light, [light]);
	const reactive = props.glyphs.length > 0;
	return (
		<tr
			ref={row}
			data-testid="gap-row"
			data-rail={props.rail}
			onPointerMove={(e) => {
				pointer.current = { target: e.target, clientY: e.clientY };
				light();
			}}
			onPointerLeave={() => {
				pointer.current = null;
				light();
			}}
			onClick={
				reactive
					? (e) => {
							const index = gapRowTarget(e, props.glyphs.length);
							if (index !== null) props.onPress(index);
						}
					: undefined
			}
			className={`${props.className} ${reactive ? "cursor-pointer" : ""}`}
		>
			{props.children}
		</tr>
	);
}

/** What a pointer on a gap row can't press through: its own controls. */
const OWN_CONTROLS = "button, a, input, textarea, select, [role=button]";

/**
 * Which of a gap row's `count` arrows a pointer event at this point presses:
 * the one arrow anywhere on the row; with two (↓ above ↑, like GitHub's), ↓
 * on the row's top half and ↑ on its bottom half. None over the row's other
 * controls (a bubble, Retry), which keep their own clicks.
 */
function gapRowTarget(
	e: { target: EventTarget | null; currentTarget: Element; clientY: number },
	count: number,
): number | null {
	if (count === 0) return null;
	const own =
		e.target instanceof Element ? e.target.closest(OWN_CONTROLS) : null;
	if (own && e.currentTarget.contains(own) && !own.hasAttribute("data-glyph")) {
		return null;
	}
	if (count === 1) return 0;
	const box = e.currentTarget.getBoundingClientRect();
	return e.clientY < box.top + box.height / 2 ? 0 : 1;
}

/** What DiffBody reads of its hunks' query. */
type HunksRead = Pick<
	UseQueryResult<FileHunks>,
	"data" | "isSuccess" | "isPending" | "isError" | "error"
>;

/**
 * What Comment on an Ask-agent composer can do with its span here: its
 * head's facts, and whether GitHub's diff has both ends of the rows it is
 * on (`rowsOf`: in the since view, a removed line by its own row,
 * CAR-217; `hunkKeys`: the hunks' lines by side, null until they are in),
 * and whether either end is a since-view line GitHub's diff hasn't
 * (`offKeys`, CAR-293: it reads as the base there). The line view's and
 * the Rendered view's composers both ask it.
 */
export function agentCommentOn(
	span: CodeSpan,
	at: {
		rowsOf: (range: SpanRange & { earlier?: boolean }) => SpanRange | null;
		hunkKeys: ReadonlySet<string> | null;
		offKeys: ReadonlySet<string>;
		head: string | undefined;
		file: Pick<FileView, "binary" | "submodule">;
		headUnsure: boolean;
		readOnly: boolean;
		/** A since-view file the full diff doesn't have (GoneFile, CAR-256). */
		gone?: boolean;
	},
): AgentCommentContext {
	const rows =
		span.subject === "line" && span.side && span.line !== undefined
			? at.rowsOf({
					// Lines only the compared patch set had (CAR-233): its RIGHT
					// lines there, on the removed rows that show them.
					earlier: span.earlier,
					startSide: span.startSide ?? span.side,
					startLine: span.startLine ?? span.line,
					side: span.side,
					line: span.line,
				})
			: null;
	return {
		// Its comment would open on that head: an orphan draft at once.
		...headFacts(span, at.head),
		file: { binary: at.file.binary, submodule: at.file.submodule },
		// A gone file's head lines are never GitHub's on the head (CAR-256).
		inDiff:
			at.gone && !span.earlier
				? false
				: at.hunkKeys && rows
					? at.hunkKeys.has(`${rows.startSide}:${rows.startLine}`) &&
						at.hunkKeys.has(`${rows.side}:${rows.line}`)
					: undefined,
		sameAsBase:
			!!rows &&
			(at.offKeys.has(`${rows.startSide}:${rows.startLine}`) ||
				at.offKeys.has(`${rows.side}:${rows.line}`)),
		headUnsure: at.headUnsure,
		readOnly: at.readOnly,
		gone: at.gone === true,
	};
}

/** `linesHidden`: no lines, settled at once (never a spinner or "nothing"). */
const HIDDEN_HUNKS: HunksRead = {
	data: { hunks: [], newLineCount: 0 },
	isSuccess: true,
	isPending: false,
	isError: false,
	error: null,
};

const hunkHeader = (h: DisplayHunk) =>
	`@@ -${h.oldStart},${h.oldCount} +${h.newStart},${h.newCount} @@`;

/** A row's old side in its React key. */
const oldKeyOf = (line?: DiffLine) => line?.oldNo ?? "";

/** The expanded file: file-level clusters, then hunks with loadable context between them. */
export function DiffBody(props: {
	file: FileView;
	revision: string;
	/**
	 * The since view with no hunks read (an image or a diagram: lines hidden): the
	 * engine's answer doesn't say yet that the file's file-level clusters
	 * changed since the compared patch set, so they have no row here
	 * (CAR-444: the full diff's alone, even left unreviewed). With hunks
	 * read, the hunks say it (FileHunks.fileLevelShown, CAR-503).
	 */
	fileLevelHidden?: boolean;
	/** A cluster's checkbox; in the since view, one piece of it (`piece`, pieces.ts). */
	onToggle: (cluster: ClusterView, piece?: LineRanges) => void;
	/**
	 * Line marks to save at once: a layout cluster's box (CAR-240), one
	 * change per cluster under it, each within its own lines. Without it a
	 * stored layout isn't drawn (each git cluster keeps its own box).
	 */
	onMark?: (changes: StateChange[]) => void;
	onCrossOff: (cluster: ClusterView, piece?: LineRanges) => void;
	/** The since view: a piece that owns no line of this snapshot ticked (or `cross`ed off). */
	onSinceMark?: (piece: SincePiece, cross: boolean) => void;
	/** The patch set's marks on such pieces (ReviewView.sinceMarks). */
	sinceMarks?: SinceMark[];
	landing?: Landing;
	/** Told while the landing's hidden lines load, and once they are in (or it goes). */
	onLandingLoads?: (loading: boolean) => void;
	/** Review threads to place on the lines (annotations only: they change no review state). */
	threads?: DiffThreads;
	/** These hunks are the viewed head's (not a Refresh's moment of the old ones). */
	headSure?: boolean;
	/** The file's bubble and its threads' row (FileDiff). */
	lead?: FileLead;
	/**
	 * The since view: the interdiff from patch set `from` (hunksQuery), with
	 * `kinds` saying what happened to each cluster (a gone key is the
	 * compared patch set's: red, not markable).
	 */
	from?: number;
	kinds?: Map<string, KindEntry>;
	/** An earlier patch set, as reviewed: the marks are locked. */
	readOnly?: boolean;
	/** The engine's answer on its way, or failed: the boxes wait (ClusterControls' `waiting`). */
	marksWaiting?: "pending" | "failed";
	/** The find's hits in this file and its current one (FilesPage). */
	find?: DiffFind;
	/**
	 * Another renderer shows the file (an image): no lines are read or
	 * shown. The file-level clusters' rows and the file's threads stay,
	 * its line threads listed under the header as a binary file's are.
	 */
	linesHidden?: boolean;
	/**
	 * A since-view file the full diff doesn't have (GoneFile): GitHub's diff
	 * has none of its lines on the head, only those on the compared patch
	 * set's commit (CAR-256).
	 */
	gone?: boolean;
	/**
	 * With `linesHidden`: another renderer shows the lines (Markdown's
	 * Rendered view), and says itself what the since view has to read; it
	 * shows the line comments being written too. The since view's
	 * file-level pieces (no block to sit on) stay rows of this body's.
	 */
	linesElsewhere?: boolean;
	/**
	 * The since view: the file's pieces as the engine's answer has them
	 * (FileDiff's `sincePieces`). With the lines hidden and not shown
	 * elsewhere (an image), no hunks are read: the file-level ones among
	 * them are this body's rows (CAR-343).
	 */
	sincePieces?: readonly SincePiece[];
	/**
	 * The since view: the engine's answer (its kinds, its pieces) still on
	 * its way, or failed. Its notes wait for it (SinceNotes `answer`).
	 */
	sinceAnswer?: "pending" | "failed";
	/**
	 * A card that shows one chapter's part of the file (CAR-537): only the
	 * part's lines are drawn, each run with a box of its own (partRuns.ts);
	 * every other changed line is counted in a row that names its chapter.
	 * The full diff only; no custom layout is drawn with it.
	 */
	part?: FilePart;
	/** With `part`, or on All in a cut file (its run chips): a changed row's chapter (the model's chapterOf for this file). */
	chapterOf?: (side: "old" | "new", line: number) => string | undefined;
	/** With `part`: a chapter's number and title, for the rows that name it. */
	chapterLabel?: (chapter: string) => { number?: string; title: string };
	/** With `part`: a row that names a chapter opens it at its first line there. */
	onChapter?: (chapter: string, first: RunStart) => void;
	/**
	 * The since view's card that shows one chapter's part of the file
	 * (CAR-538): its pieces' lines drawn (sinceRuns.ts), every other
	 * changed line counted in a row that names its chapter. With
	 * `sinceParts`, every part of the file (SinceModel.partsOf).
	 */
	sincePart?: SincePart;
	sinceParts?: readonly SincePart[];
	/**
	 * All in the since view with a split (CAR-538): the chapters of the
	 * file's `piece`th since piece (SinceModel.chapterOfPiece), in reading
	 * order; each piece carries their chips, or Unplaced's when none.
	 */
	sinceChaptersOf?: (piece: number) => readonly string[];
}) {
	const { file, revision, find, linesHidden } = props;
	// Markdown's Rendered view in the since view reads these same hunks:
	// their file-level pieces (CAR-297) are rows of this body's, above the
	// document (CAR-318).
	const elsewhereSince =
		props.linesElsewhere === true && props.from !== undefined;
	const read = useQuery({
		...hunksQuery(revision, file.index, props.from),
		enabled: !linesHidden || elsewhereSince,
	});
	const hunks: HunksRead = linesHidden ? HIDDEN_HUNKS : read;
	const ignoreWs = ignoreWhitespace.use();
	const view: View = sideBySide.use() ? "side-by-side" : "unified";
	const wide = useMedia(NOT_PHONE);
	// The Table view (CAR-437): its row numbers pin while cells scroll.
	const csvView = useContext(TableContext) ? view : undefined;
	const shape = useMemo<Shape>(
		() => ({ view, split: view === "side-by-side" && wide }),
		[view, wide],
	);
	const columns = columnsOf(view);
	// Unified, the file bubble is centred on rows that aren't code (FileBubbleSlot).
	const centred = view === "unified";
	// The since view's expanded context is its own (the interdiff's gaps,
	// not the full diff's): kept apart from the full diff's; the search
	// reads the comparison's own.
	const rangesKey = rangesKeyOf(revision, props.from);
	// Each cluster run's touch-controls stacking, chosen when its rows first
	// render and kept (STACK_ROWS): what opens or arrives under them later
	// never flips it. A re-layout the reviewer asks for (a view setting,
	// another revision or since view, the phone/desktop shape) chooses again.
	const layout = `${view}|${shape.split}|${ignoreWs}|${revision}|${props.from ?? ""}`;
	const stackLatch = useRef({ layout, runs: new Map<string, boolean>() });
	if (stackLatch.current.layout !== layout) {
		stackLatch.current = { layout, runs: new Map() };
	}
	const stackOf = (runKey: string, choose: () => boolean) => {
		const runs = stackLatch.current.runs;
		const kept = runs.get(runKey);
		if (kept !== undefined) return kept;
		const chosen = choose();
		runs.set(runKey, chosen);
		return chosen;
	};
	const ranges = contextRanges.use(rangesKey, file.index);
	const contexts = useQueries({
		queries: ranges.map(([from, to]) =>
			contextQuery(revision, file.index, from, to, props.from),
		),
	});
	const lang = languageFor(file.path);
	const prose = proseFile(file.path);
	const clusters = new Map(file.clusters.map((c) => [c.key, c]));
	// The since view: every run of changed lines is a piece (pieces.ts,
	// the engine's), marked on its own, by the run's first line.
	const pieces = useMemo(() => {
		if (props.from === undefined || !hunks.data?.pieces) return null;
		return piecesByFirstLine(hunks.data.hunks, hunks.data.pieces);
	}, [props.from, hunks.data]);
	/** A piece as a cluster of its own, and what its controls do. */
	const markOf = (
		piece: SincePiece,
	): { cluster: ClusterView; marker: Marker } | undefined =>
		props.from === undefined
			? undefined
			: pieceMark(piece, {
					clusters,
					since: props.from,
					path: file.path,
					sinceMarks: props.sinceMarks,
					onToggle: props.onToggle,
					onCrossOff: props.onCrossOff,
					onSinceMark: props.onSinceMark,
				});
	// The full diff under a custom cluster layout (CAR-240): a box per
	// layout cluster, drawn over the hunks' runs (layoutRuns.ts). Null under
	// the default layout, which draws as it always did.
	// A card that shows a part (CAR-537): never in the since view, which
	// draws the whole file (every line, every file-level change).
	const part = props.from === undefined ? props.part : undefined;
	const chapterOf = part ? props.chapterOf : undefined;
	// The since view's card that shows a part (CAR-538): only when the
	// hunks' pieces are the answer's the model placed (the same count),
	// else the whole file, as without one (fail closed: nothing hidden).
	const sincePart =
		props.from !== undefined &&
		props.sincePart &&
		props.sinceParts &&
		(hunks.data?.pieces?.length ?? 0) === (props.sincePieces?.length ?? 0)
			? props.sincePart
			: undefined;
	const sinceParts = props.sinceParts;
	const views =
		props.from === undefined && props.onMark && !part
			? layoutViews(file)
			: null;
	const lineLayout = useMemo(() => (views ? layoutOf(views) : null), [views]);
	const onMark = props.onMark;
	const layoutDraw = useMemo(() => {
		const list = hunks.data?.hunks;
		if (!lineLayout || !list || !onMark) return null;
		return {
			of: lineLayout,
			inside: insideOf(list, lineLayout),
			gaps: gapsInside(list, lineLayout),
			before: seenBefore(list, lineLayout),
			mark: (lv: LayoutView, action: "toggle" | "crossOff") =>
				onMark(layoutChanges(lv, action)),
		};
	}, [lineLayout, hunks.data, onMark]);
	// A card that shows a part (CAR-537): each hunk's runs, and which hunks
	// are drawn; computed once per hunks and part, never without a part.
	// Not again on a mark: the runs read the clusters' lines, not their
	// marks, so they follow the clusters' keys (their lines), not the view.
	const clusterKeys = file.clusters.map((c) => c.key).join("\n");
	const clustersNow = useRef(file.clusters);
	clustersNow.current = file.clusters;
	// biome-ignore lint/correctness/useExhaustiveDependencies: `clusterKeys` stands for the clusters' lines (read through the ref).
	const partDraw = useMemo(() => {
		const list = hunks.data?.hunks;
		if (sincePart && sinceParts && list) {
			const cs = clustersNow.current;
			const all = hunks.data?.pieces ?? [];
			const draws = list.map((h, i) =>
				sinceRuns(h, i, cs, all, sinceParts, sincePart.chapter),
			);
			const runs = draws.map((d) => d.runs);
			const drawn = new Map<DiffLine, SincePiece>();
			for (const d of draws) for (const [l, p] of d.pieces) drawn.set(l, p);
			return {
				runs,
				pieces: drawn,
				body: partBody(list, (i) => runs[i] ?? new Map()),
			};
		}
		if (!part || !list) return null;
		const of = chapterOf ?? (() => undefined);
		const cs = clustersNow.current;
		const runs = list.map((h) => partRuns(h, cs, part, of));
		return {
			runs,
			pieces: null,
			body: partBody(list, (i) => runs[i] ?? new Map()),
		};
	}, [part, chapterOf, hunks.data, clusterKeys, sincePart, sinceParts]);
	// All with a split, a cut file (CAR-537: `chapterOf` without `part`):
	// a cluster whose chapter differs from the one before it carries chips
	// above it, one per chapter its rows start (the first one's first).
	// Never in the since view. Draws only: no row, box or count changes.
	const cutOf = !part && props.from === undefined ? props.chapterOf : undefined;
	const runChips = useMemo(() => {
		const list = hunks.data?.hunks;
		if (!cutOf || !list) return null;
		const out = new Map<string, { chapter: string; first: RunStart }[]>();
		let last: string | undefined;
		for (const h of list) {
			for (const l of h.lines) {
				if (l.kind === "context" || l.clusterKey === undefined) continue;
				const old = l.kind === "del";
				const line = old ? l.oldNo : l.newNo;
				if (line === undefined) continue;
				const chapter = cutOf(old ? "old" : "new", line) ?? UNPLACED;
				if (chapter === last) continue;
				last = chapter;
				const at = out.get(l.clusterKey) ?? [];
				if (!at.some((c) => c.chapter === chapter))
					at.push({ chapter, first: { side: old ? "LEFT" : "RIGHT", line } });
				out.set(l.clusterKey, at);
			}
		}
		return out;
	}, [cutOf, hunks.data]);
	const runChip = runChips
		? (key: string) => {
				const at = runChips.get(key);
				return at ? (
					<RunChips
						where={at}
						columns={columns}
						label={props.chapterLabel}
						onChapter={props.onChapter}
					/>
				) : null;
			}
		: undefined;
	// All in the since view with a split (CAR-538): each since piece
	// carries its chapters' chips (Unplaced's when none), each opening
	// that chapter's since page at the piece's first line. Draws only.
	const chaptersOfPiece = sincePart ? undefined : props.sinceChaptersOf;
	const allPieces = hunks.data?.pieces;
	const pieceChip =
		chaptersOfPiece && allPieces && props.from !== undefined
			? (piece: SincePiece) => {
					const k = allPieces.indexOf(piece);
					if (k === -1) return null;
					const named = chaptersOfPiece(k);
					const first: RunStart =
						piece.new[0] !== undefined
							? { side: "RIGHT", line: piece.new[0][0] }
							: { side: "LEFT", line: piece.old[0]?.[0] ?? 1 };
					return (
						<RunChips
							where={(named.length > 0 ? named : [UNPLACED]).map((chapter) => ({
								chapter,
								first,
							}))}
							columns={columns}
							label={props.chapterLabel}
							onChapter={props.onChapter}
						/>
					);
				}
			: undefined;
	// Marks only through onMark: without it a here run has no box.
	const partMarkOf = (here: { key: string; owns: LineRanges }) => {
		const whole = clusters.get(here.key);
		return whole && onMark ? partMark(whole, here.owns, onMark) : undefined;
	};
	const chapterRow = (
		key: string,
		where: { chapter: string; lines: number; first: RunStart }[],
	) => (
		<ElsewhereRows
			key={key}
			where={where}
			columns={columns}
			label={part || sincePart ? props.chapterLabel : undefined}
			onChapter={part || sincePart ? props.onChapter : undefined}
		/>
	);
	const idBase = useId();
	const noteIds = new Map(
		file.clusters.map((c, i) => [c.key, `${idBase}-note-${i}`]),
	);
	const noteId = (cluster: ClusterView) => noteIds.get(cluster.key);
	// The since view's file-level rows: only for a change new since
	// (CAR-444). As the hunks say, so they come with the hunks, under the
	// same spinner, never shown and then taken away when the answer lands
	// (CAR-503, principle 8); with none read (an image or a diagram), as the
	// answer says.
	const fileLevelHidden =
		props.from !== undefined &&
		(linesHidden && !props.linesElsewhere
			? props.fileLevelHidden === true
			: read.data?.fileLevelShown !== true);
	const fileClusters = fileLevelHidden
		? []
		: file.clusters.filter(
				(c) =>
					c.kind === "file" &&
					// A card that shows a part: only the part's file-level change.
					(!part || part.whole.includes(c.key)) &&
					(!sincePart || sincePart.units.some((u) => u.cluster === c.key)),
			);
	// The since view's file-level pieces (a mode or binary put back since,
	// CAR-297): the hunks' own; with the lines hidden in Image view, which
	// reads no hunks, the answer's (the same pieces, CAR-343).
	const filePieces =
		props.from === undefined
			? []
			: (
					(linesHidden && !props.linesElsewhere
						? props.sincePieces
						: (elsewhereSince ? read.data : hunks.data)?.pieces) ?? []
				).filter(
					(p, k) =>
						p.file !== undefined &&
						// A since page's card: only the part's whole pieces.
						(!sincePart || sincePart.whole.includes(k)),
				);
	const root = useRef<HTMLDivElement>(null);
	const scroller = useRef<HTMLDivElement>(null);
	const table = useRef<HTMLTableElement>(null);
	useStickyControls(root, scroller);
	useVisibleWidth(scroller);
	const tight = useTight(scroller);
	const proxy = useRef<HTMLDivElement>(null);
	const overflow = useScrollbarProxy(scroller, table, proxy);
	useBubbleFocusKept(scroller, wide);
	const onPointerDown = useOneSideSelection(table, view);
	useCardSelection(table);
	// With its lines hidden (an image) no line is shown to land on: a
	// thread link to a line, or a find's step, neither scrolls nor hints.
	// Their file shows as Text to take them (FileDiff); a remount back to
	// Image, or a reopen there, must not replay them as "not in this diff".
	// A link to the file alone still brings it into view.
	const lineLanding =
		linesHidden && props.landing?.line !== undefined
			? undefined
			: props.landing;
	// The since view numbers its old side in the compared patch set; a
	// LEFT anchor, span or landing counts in the base, so it goes to the
	// removed row that shows it (the row's base number), else through the
	// full diff (its clusters) to the head line it became
	// (threadPlacement.ts).
	const left = useMemo(
		() =>
			props.from === undefined
				? undefined
				: sinceLeft(file.clusters, hunks.data?.hunks),
		[props.from, file.clusters, hunks.data],
	);
	// The since view's compared patch set's head: a comment on a line
	// only it had goes there (CAR-233), shown on that line's removed row.
	const sessionData = useQuery({ ...sessionQuery, enabled: false }).data;
	const earlierHead =
		props.from === undefined
			? undefined
			: sessionData?.patchsets.find((p) => p.number === props.from)?.head;
	const early = useMemo(
		() =>
			earlierHead === undefined
				? undefined
				: sinceEarlier(earlierHead, hunks.data?.hunks),
		[earlierHead, hunks.data],
	);
	// Why a base line the since view has no row for isn't in it (CAR-255).
	const notHere = useMemo(() => {
		const data = hunks.data;
		if (props.from === undefined || !left || !data) return undefined;
		return {
			at: (n: number) => (left(n) === null ? notHereOf(data, n, left) : null),
			since: props.from,
		};
	}, [props.from, left, hunks.data]);
	// The landing's lines no hunk shows (CAR-267): loaded first, as the
	// expand buttons load them (a view of the file: no mark or count reads
	// them), then landed on.
	const gaps = useMemo(
		() =>
			hunks.data
				? fileGaps(
						hunks.data.hunks,
						hunks.data.newLineCount,
						hunks.data.wholeGap,
					)
				: [],
		[hunks.data],
	);
	const needed = useMemo(
		() => landingGaps(lineLanding, gaps, hunks.data?.hunks ?? [], left),
		[lineLanding, gaps, hunks.data, left],
	);
	const covering = needed.map(([from, to]) =>
		ranges.findIndex(([f, t]) => f <= from && t >= to),
	);
	const landingLoads = covering.some(
		(i) => i === -1 || contexts[i]?.isPending !== false,
	);
	const landingFailed = covering.some((i) => contexts[i]?.isError);
	useEffect(() => {
		for (const [from, to] of needed) {
			const have = contextRanges.get(rangesKey, file.index);
			if (!have.some(([f, t]) => f <= from && t >= to)) {
				contextRanges.add(rangesKey, file.index, from, to);
			}
		}
	}, [needed, rangesKey, file.index]);
	const onLandingLoads = props.onLandingLoads;
	useEffect(() => {
		onLandingLoads?.(landingLoads);
		return () => onLandingLoads?.(false);
	}, [landingLoads, onLandingLoads]);
	const { hint, landed, pending } = useLanding(
		root,
		lineLanding,
		hunks.isSuccess && !landingLoads,
		landingFailed,
		left,
		early,
		notHere,
	);
	useFindStep(root, linesHidden ? undefined : find, hunks.isSuccess);
	// The line a thread link is about to land on (so a collapsed cluster
	// holding it is open by the time the landing looks); once it has
	// landed, `landed` keeps the cluster open while the highlight lasts.
	const landingLine: LineRef | null =
		!pending || lineLanding?.line === undefined
			? null
			: lineLanding.moved
				? earlierRow(lineLanding, early)
				: landingRow(lineLanding.side ?? "RIGHT", lineLanding.line, left);

	const loaded = new Map<number, DiffLine>();
	for (const result of contexts) {
		for (const line of result.data ?? []) {
			if (line.newNo !== undefined) loaded.set(line.newNo, line);
		}
	}
	/**
	 * Lines that are shown, on their way, or failed (and wait for Retry). A
	 * line a finished range didn't return stays hidden, so it can be loaded
	 * again instead of waiting forever.
	 */
	const taken = new Set(loaded.keys());
	const loadedRanges = ranges.map(([from, to], i) => ({
		from,
		to,
		result: contexts[i],
	}));
	for (const { from, to, result } of loadedRanges) {
		if (result && !result.isSuccess) {
			for (let n = from; n <= to; n++) taken.add(n);
		}
	}
	const addRange = (from: number, to: number) =>
		contextRanges.add(rangesKey, file.index, from, to);

	// New threads being written on this file's lines, on the viewed head;
	// those on another head are orphans (their lines are gone).
	const snapshotHead = props.threads?.snapshotHead;
	const drafts = useDrafts();
	const composerList = useComposers();
	const allItems = useMemo(
		() => newThreadItems(drafts, composerList),
		[drafts, composerList],
	);
	// A page without threads (source.tsx) draws none, nor any composer.
	const threadsOn = useThreadsOn();
	const mineNew = threadsOn
		? allItems.filter(
				(i) => i.span.path === file.path && i.span.subject === "line",
			)
		: [];
	const onEarlier = (span: CodeSpan) =>
		span.earlier === true &&
		earlierHead !== undefined &&
		span.commit === earlierHead;
	// One carrying an agent conversation whose card is on screen: drawn
	// in that card (pendingThread.ts), not again here.
	const heldByCard = useHeldByCard();
	const lineItems = mineNew.filter(
		(i) =>
			(i.span.commit === snapshotHead || onEarlier(i.span)) &&
			shownOutsideCard(i, snapshotHead, heldByCard),
	);
	const orphanItems = snapshotHead
		? mineNew.filter(
				(i) => i.span.commit !== snapshotHead && !onEarlier(i.span),
			)
		: [];
	const writer = useThreadWriter();

	// The agent's side: its threads (their own read) and open composers.
	const sessionNow = sessionData;
	const sessionHead = sessionNow?.snapshotHead;
	// FilesPage reads them (and the tree counts them); here, from the cache.
	const agentRead = useQuery({ ...agentThreadsQuery, enabled: false }).data
		?.threads;
	const agentThreads = threadsOn ? agentRead : undefined;
	const agentComposersAll = useAgentComposers();
	const agentComposerList = threadsOn ? agentComposersAll : [];
	const agentHeadNow = snapshotHead ?? sessionHead;
	// Each where the tracer put it in the viewed head (or where it was asked).
	const agentPlacing = useAgentPlacing();
	const agentPlaceables = useMemo(
		() =>
			shownAgentPlaceables(
				agentThreads ?? [],
				agentHeadNow ?? "",
				agentPlacing,
			),
		[agentThreads, agentHeadNow, agentPlacing],
	);
	// Asked on the compared patch set's head on a line only it had (or a
	// gone file's line it left alone): on that row, as review threads are
	// (earlierPending, CAR-256).
	const agentEarlier = useMemo(
		() =>
			earlierAgentPending(
				agentThreads ?? [],
				agentHeadNow ?? "",
				agentPlacing,
				earlierHead,
				props.gone === true,
			),
		[agentThreads, agentHeadNow, agentPlacing, earlierHead, props.gone],
	);
	const agentMine = agentComposerList.filter(
		(c) => c.span.path === file.path && c.span.subject === "line",
	);
	const agentLineItems = agentMine.filter(
		(c) => c.span.commit === agentHeadNow || onEarlier(c.span),
	);
	const agentOrphans = agentHeadNow
		? agentMine.filter(
				(c) => c.span.commit !== agentHeadNow && !onEarlier(c.span),
			)
		: [];

	/** A span (GitHub's numbers) on this view's rows; null when none shows it. */
	const onRows = <A extends SpanRange & { earlier?: boolean }>(
		span: A,
	): A | null => onSinceRows(span, left, early);
	/** The key of the row a span ends on, as this view numbers it. */
	const endKey = (span: CodeSpan): LineKey | null => {
		if (span.side === undefined || span.line === undefined) return null;
		const rows = onRows({
			earlier: span.earlier,
			startSide: span.startSide ?? span.side,
			startLine: span.startLine ?? span.line,
			side: span.side,
			line: span.line,
		});
		return rows && `${rows.side}:${rows.line}`;
	};
	// Where the file's threads sit (all start closed). Opening one only
	// shows it: no review state changes.
	const placement = props.threads
		? placeThreads({
				threads: props.threads.threads,
				path: file.path,
				snapshotHead: props.threads.snapshotHead,
				hunks: hunks.data ?? null,
				loadedContext: [...loaded.values()],
				noLines: file.binary || file.submodule || linesHidden,
				spans: lineItems.map((i) => i.span as SpanRange),
				placements: props.threads.placements,
				sinceLeft: left,
				sinceEarlier: early,
				earlierPending: props.threads.earlierPending,
			})
		: null;
	// Written on a row that isn't shown (a gap): above the diff, never lost.
	// With the lines shown elsewhere (Markdown's Rendered view), that view
	// shows them, under the block holding their line.
	const unshown =
		hunks.data && !props.linesElsewhere
			? lineItems.filter((_, i) => !placement?.spansShown.has(i))
			: [];
	const [openThreads, setOpenThreads] = useState<ReadonlySet<LineKey>>(
		() => new Set(),
	);
	const [focusThread, setFocusThread] = useState<LineKey | null>(null);
	/**
	 * Each thread key on a hidden-lines row, to the key its bubble goes by
	 * (the run's first thread's): filled as the gap rows are drawn.
	 */
	const runBubbleOf = useRef(new Map<LineKey, LineKey>());
	runBubbleOf.current = new Map();
	// Resolve closes the thread to its bubble (resolveCollapse.ts): under
	// every key of its row, as the bubble closes it (a context line's is
	// open under either side's).
	const collapse = useResolveCollapse<LineKey>(props.threads?.threads, {
		open: (key) => setOpenThreads((open) => new Set(open).add(key)),
		close: (key, keys) =>
			setOpenThreads((open) => {
				const next = new Set(open);
				for (const k of [key, ...keys]) next.delete(k);
				return next;
			}),
		focus: setFocusThread,
		// A thread of a hidden-lines row is under that row's bubble.
		element: (key) =>
			scroller.current?.querySelector(
				`[aria-controls="${CSS.escape(`${idBase}-thread-${runBubbleOf.current.get(key) ?? key}`)}"]`,
			) ?? null,
	});
	const toggleThreads = (key: LineKey, keys: LineKey[]) => {
		setFocusThread(null);
		for (const k of keys) collapse.toggled(k);
		collapse.toggled(key);
		setOpenThreads((open) => {
			const next = new Set(open);
			if (keys.some((k) => next.has(k))) for (const k of keys) next.delete(k);
			else next.add(key);
			return next;
		});
	};
	/**
	 * A hidden-lines row's bubble: opens (or closes) its threads under the
	 * keys of the rows they end on, every one, so each is open on its line
	 * once the reviewer shows it.
	 */
	const openRun = (keys: LineKey[], open: boolean) => {
		setFocusThread(null);
		for (const k of keys) collapse.toggled(k);
		setOpenThreads((was) => {
			const next = new Set(was);
			for (const k of keys) {
				if (open) next.add(k);
				else next.delete(k);
			}
			return next;
		});
	};
	// Each line's text by both keys, to quote a span above its composer.
	const textAt = new Map<LineKey, string>();
	// GitHub's diff's own lines (a hunk's), where it takes a comment; the
	// since view's lines GitHub's diff hasn't (CAR-293) are left out.
	const hunkKeys = new Set<string>();
	const offKeys = new Set<string>();
	for (const [lines, inHunk] of [
		[hunks.data?.hunks.flatMap((h) => h.lines) ?? [], true],
		[[...loaded.values()], false],
	] as const) {
		for (const l of lines) {
			for (const side of ["LEFT", "RIGHT"] as const) {
				const k = lineKey(side, l);
				if (!k) continue;
				textAt.set(k, l.text);
				if (inHunk && side === "RIGHT" && l.offGithub) offKeys.add(k);
				else if (inHunk) hunkKeys.add(k);
			}
		}
	}
	/** A span's quote, from the texts of the rows it is on here. */
	const quoteSpan = (span: CodeSpan) => {
		const rows =
			span.subject === "line" && span.side && span.line !== undefined
				? onRows({
						earlier: span.earlier,
						startSide: span.startSide ?? span.side,
						startLine: span.startLine ?? span.line,
						side: span.side,
						line: span.line,
					})
				: null;
		const start = rows && textAt.get(`${rows.startSide}:${rows.startLine}`);
		const end = rows && textAt.get(`${rows.side}:${rows.line}`);
		const same =
			!rows || (rows.startSide === rows.side && rows.startLine === rows.line);
		return quoteOf(span, same ? [end ?? ""] : [start ?? "", end ?? ""]);
	};
	/** A span's lines in the hunks, on the rows it is on here (draftMove.ts). */
	const textsOf = (span: SpanRange) => {
		const rows = hunks.data && onRows(span);
		return hunks.data && rows ? spanTexts(hunks.data.hunks, rows) : null;
	};
	/**
	 * Where a span is, as this view numbers its rows: in the since view a
	 * removed line by its own old number there, not GitHub's base number
	 * (the span keeps that one, CAR-217).
	 */
	const whereSpan = (span: CodeSpan) => {
		if (span.subject !== "line" || !span.side || span.line === undefined) {
			return describeSpan(span);
		}
		const rows = onRows({
			earlier: span.earlier,
			startSide: span.startSide ?? span.side,
			startLine: span.startLine ?? span.line,
			side: span.side,
			line: span.line,
		});
		return describeSpan(rows ? { ...span, ...rows } : span);
	};
	/** A span's first and last line's text, on the rows it is on here (kept with a draft). */
	const spanLineTexts = (span: CodeSpan): LineTexts | undefined =>
		textsOf(span as SpanRange) ?? undefined;
	const composers: RowComposers = {
		where: (item) => whereSpan(item.span),
		at: (keys) =>
			lineItems.filter((i) => {
				const k = endKey(i.span);
				return k !== null && keys.includes(k);
			}),
		quote: (item) => quoteSpan(item.span),
		texts: (item) => textsOf(item.span as SpanRange) ?? undefined,
		// The thread opens where it lands.
		onPosted: (item) => {
			const key = endKey(item.span);
			if (key) setOpenThreads((open) => new Set(open).add(key));
		},
		headUnsure: props.headSure === false,
	};

	const picker = usePicker(
		scroller,
		file.path,
		hunks.data?.hunks[0],
		view,
		ignoreWs,
	);

	// The head moved under a draft: it moves along when its lines and the
	// lines around them read the same at the same numbers, in GitHub's diff
	// (draftMove.ts; a file comment always moves, FileDiff), and Comment can
	// go there; else it stays an orphan, its text kept. Never a guess at a
	// nearby line. Only against hunks known to be this head's (`headSure`:
	// a Refresh shows the new head before its diff).
	const commentLeft = useQuery({ ...overviewQuery, enabled: false }).data
		?.commentLeft;
	useEffect(() => {
		if (!snapshotHead || !hunks.data || !props.headSure) return;
		for (const item of orphanItems) {
			if (item.sending) continue;
			const draft = writer.drafts.newThread(item.clientId);
			// One carrying an agent conversation: onHeadMove (never moved).
			if (item.agentThread) {
				const fate = onHeadMove(sessionNow, item.span.commit, !!draft);
				if (fate === "close") closeComposer(item.clientId);
				continue;
			}
			// Opened on the earlier head and never typed in: nothing to keep.
			if (!draft) {
				closeComposer(item.clientId);
				continue;
			}
			const span = item.span as SpanRange;
			const left = span.startSide === "LEFT" || span.side === "LEFT";
			if (left && commentLeft === false) continue;
			if (canMove(draft.create?.texts, textsOf(span))) {
				writer.drafts.retarget(item.clientId, snapshotHead);
			}
		}
	});
	/** An orphan's line isn't in the file any more (past its end). */
	const gone = (item: NewThreadItem) =>
		hunks.data !== undefined &&
		item.span.side === "RIGHT" &&
		(item.span.line ?? 0) > hunks.data.newLineCount;

	const rowThreads: RowThreads | undefined =
		placement && props.threads
			? {
					readId: props.threads.readId,
					placement,
					open: openThreads,
					toggle: toggleThreads,
					idOf: (key) => `${idBase}-thread-${key}`,
					focus: focusThread,
					onFocused: () => setFocusThread(null),
					collapse,
				}
			: undefined;

	// The reviewer's agent threads on this file, with their own bubbles and
	// open set; the Ask agent composers under their span's last row. Apart
	// from GitHub's threads: they show while those are still on their way.
	const agentHead = snapshotHead ?? sessionHead;
	const agentPlacement = agentHead
		? placeThreads<AgentPlaceable>({
				threads: agentPlaceables,
				path: file.path,
				snapshotHead: agentHead,
				hunks: hunks.data ?? null,
				loadedContext: [...loaded.values()],
				noLines: file.binary || file.submodule || linesHidden,
				spans: agentLineItems.map((c) => c.span as SpanRange),
				sinceLeft: left,
				sinceEarlier: early,
				earlierPending: agentEarlier,
			})
		: null;
	const [openAgent, setOpenAgent] = useState<ReadonlySet<LineKey>>(
		() => new Set(),
	);
	const toggleAgent = (key: LineKey, keys: LineKey[]) =>
		setOpenAgent((open) => {
			const next = new Set(open);
			if (keys.some((k) => next.has(k))) for (const k of keys) next.delete(k);
			else next.add(key);
			return next;
		});
	// GitHub's diff takes a comment on the rows a span is on here (in the
	// since view, a removed line by its own row: CAR-217).
	const commentOn = (span: CodeSpan): AgentCommentContext =>
		agentCommentOn(span, {
			rowsOf: onRows,
			hunkKeys: hunks.data ? hunkKeys : null,
			offKeys,
			head: snapshotHead ?? sessionHead,
			file,
			headUnsure: props.headSure === false,
			readOnly: props.readOnly === true,
			gone: props.gone === true,
		});
	const agentRows: AgentRows | undefined = agentPlacement
		? {
				placement: agentPlacement,
				open: openAgent,
				toggle: toggleAgent,
				idOf: (key) => `${idBase}-agent-${key}`,
				composersAt: (keys) =>
					agentLineItems.filter((c) => {
						const k = endKey(c.span);
						return k !== null && keys.includes(k);
					}),
				quote: quoteSpan,
				where: whereSpan,
				comment: commentOn,
				texts: spanLineTexts,
			}
		: undefined;
	// Asked on a row that isn't shown (a gap), or on an earlier head: above
	// the diff, never lost.
	// With the lines shown elsewhere (Markdown's Rendered view), that view
	// shows those on lines, under the block holding their line.
	const agentUnshown = [
		...(hunks.data && !props.linesElsewhere
			? agentLineItems.filter((_, i) => !agentPlacement?.spansShown.has(i))
			: []),
		...agentOrphans,
	];
	// A thread just asked from this page opens where it lands.
	const agentEnded = agentPlacement?.end;
	useEffect(() => {
		if (!agentEnded) return;
		const fresh: LineKey[] = [];
		for (const [key, list] of agentEnded) {
			if (list.some((p) => takeJustAsked(p.thread.id))) fresh.push(key);
		}
		if (fresh.length) {
			setOpenAgent((open) => {
				const next = new Set(open);
				for (const k of fresh) next.add(k);
				return next;
			});
		}
	}, [agentEnded]);
	// A card asked for in this file (threadFocus: a Threads tab row, a
	// link to a conversation): its line's bubble opens, or its hidden
	// run's (the lines stay hidden), so the card shows and takes it.
	useFocusAmong(
		(id) => focusKey(placement, (t) => t.id, id) !== undefined,
		(f) => {
			const key = focusKey(placement, (t) => t.id, f.id);
			if (!key) return;
			collapse.toggled(key);
			setOpenThreads((open) => (open.has(key) ? open : new Set(open).add(key)));
		},
	);
	useFocusAmong(
		(id) => focusKey(agentPlacement, (p) => p.thread.id, id) !== undefined,
		(f) => {
			const key = focusKey(agentPlacement, (p) => p.thread.id, f.id);
			if (!key) return;
			setOpenAgent((open) => (open.has(key) ? open : new Set(open).add(key)));
		},
	);

	const checkbox = (cluster: ClusterView, marker?: Marker) => (
		<ClusterControls
			cluster={cluster}
			noteId={noteId(cluster)}
			onToggle={(c) => (marker ? marker.toggle() : props.onToggle(c))}
			onCrossOff={(c) => (marker ? marker.crossOff() : props.onCrossOff(c))}
			readOnly={props.readOnly}
			waiting={props.marksWaiting}
		/>
	);

	const hunkOf = (n: number) =>
		`g${gaps.find((g) => g.from <= n && n <= g.to)?.index ?? ""}`;
	const contextRows = (
		from: number,
		to: number,
		lead?: () => FileLead | undefined,
		rail?: ClusterView["state"],
	) => {
		const rows: ReactNode[] = [];
		for (let n = from; n <= to; n++) {
			const line = loaded.get(n);
			if (line) {
				// First in the table: the file bubble. Unified, a row of its
				// own above it, never over code; side by side, in its right cell.
				const first = rows.length === 0 ? lead?.() : undefined;
				if (first && centred) {
					rows.push(
						<LeadRow
							key={`c${n}:file`}
							lead={first}
							columns={columns}
							centred
						/>,
					);
				}
				const row = {
					shape,
					lang,
					tabWidth: file.tabWidth,
					landed,
					threads: rowThreads,
					hunk: hunkOf(n),
					picker,
					composers,
					find,
					agent: agentRows,
					rail,
				};
				rows.push(
					view === "side-by-side" ? (
						<PairRow
							key={`c${n}`}
							row={{ kind: "context", line }}
							lead={first}
							{...row}
						/>
					) : (
						<LineRow key={`c${n}`} line={line} {...row} />
					),
				);
			}
		}
		return rows;
	};

	/**
	 * A gap: its loaded lines, and a row for each run still hidden between
	 * them (its ↑/↓ buttons, "N hidden lines", loading or Retry, and a bubble
	 * for the threads whose line is in it).
	 */
	const hunkAt = (index: number) => hunks.data?.hunks[index];
	/** Hunks whose heading went on the hidden-lines row above them, this render. */
	const headedOnGap = new Set<number>();
	const gapRows = (gap: Gap | undefined, lead?: () => FileLead | undefined) => {
		if (!gap) return null;
		const gapThreads = placement?.gaps.get(gap.index) ?? [];
		const runs = hiddenRuns(gap, loaded);
		const targetOf = (t: ReviewThread) => placement?.gapTargets.get(t);
		// Each thread goes on the run holding its line (the nearest one if
		// none does; a run of its own if the gap has none left).
		const threadsOf = new Map<number, ReviewThread[]>();
		for (const t of gapThreads) {
			const n = targetOf(t)?.show[1] ?? gap.from;
			let at = runs.findIndex((r) => r.from <= n && n <= r.to);
			if (at < 0 && runs.length === 0) {
				// Every line is loaded: an empty run after them carries it.
				runs.push({ from: gap.to + 1, to: gap.to });
				at = 0;
			}
			if (at < 0) {
				at = runs.reduce(
					(best, r, i) =>
						Math.abs(r.from - n) < Math.abs((runs[best]?.from ?? 0) - n)
							? i
							: best,
					0,
				);
			}
			threadsOf.set(at, [...(threadsOf.get(at) ?? []), t]);
		}
		// The agent's threads in the gap, on runs the same way.
		const agentTargetOf = (p: AgentPlaceable) =>
			agentPlacement?.gapTargets.get(p);
		const agentOf = new Map<number, AgentPlaceable[]>();
		for (const p of agentPlacement?.gaps.get(gap.index) ?? []) {
			const n = agentTargetOf(p)?.show[1] ?? gap.from;
			let at = runs.findIndex((r) => r.from <= n && n <= r.to);
			if (at < 0 && runs.length === 0) {
				runs.push({ from: gap.to + 1, to: gap.to });
				at = 0;
			}
			if (at < 0) at = 0;
			agentOf.set(at, [...(agentOf.get(at) ?? []), p]);
		}
		const rows: ReactNode[] = [];
		let next = gap.from;
		// Inside a layout cluster that spans the gap: its rail (CAR-240).
		const rail = layoutDraw?.gaps.get(gap.index)?.view.state;
		runs.forEach((run, i) => {
			rows.push(...contextRows(next, run.from - 1, lead, rail));
			next = run.to + 1;
			const part: Gap = {
				index: gap.index,
				from: run.from,
				to: run.to,
				above: run.from > gap.from || gap.above,
				below: run.to < gap.to || gap.below,
			};
			const { top, bottom, remaining } = gapState(part, taken);
			const inRun = loadedRanges.filter(
				(r) => r.from <= run.to && r.to >= run.from,
			);
			const failed = inRun.flatMap((r) =>
				r.result?.isError ? [r.result] : [],
			);
			// Answered, yet lines it asked for are still in this run (a run's
			// lines are the unloaded ones): a failure too, never "N hidden
			// lines" forever.
			const short = inRun.flatMap((r) =>
				r.result?.isSuccess && !r.result.isFetching ? [r.result] : [],
			);
			const pending = inRun.some(
				(r) => r.result?.isPending || r.result?.isFetching,
			);
			const buttons =
				remaining > 0 ? expansions(part, top, bottom, remaining) : [];
			const runThreads = threadsOf.get(i) ?? [];
			const runAgent = agentOf.get(i) ?? [];
			if (
				remaining === 0 &&
				!pending &&
				failed.length === 0 &&
				short.length === 0 &&
				runThreads.length === 0 &&
				runAgent.length === 0
			) {
				return;
			}
			// The run's bubbles open its threads right under the row, its
			// lines left hidden (the owner, 2026-11-14: "opening a comment
			// inside a hidden row opens the row - it shouldn't, just open the
			// bubble"). They open under the keys of the rows they end on, so
			// once the reviewer shows those lines by the row's own controls,
			// they are open there.
			const runKeys = runThreads.flatMap((t) => {
				const key = targetOf(t)?.key;
				return key ? [key] : [];
			});
			const runKey = runKeys[0];
			if (runKey) for (const k of runKeys) runBubbleOf.current.set(k, runKey);
			const runOpen = runKeys.some((k) => openThreads.has(k));
			const runShown = runOpen
				? runThreads.filter(rowThreads?.collapse.shows ?? (() => true))
				: [];
			const agentKeys = runAgent.flatMap((p) => {
				const key = agentTargetOf(p)?.key;
				return key ? [key] : [];
			});
			const agentKey = agentKeys[0];
			const agentOpen = agentKeys.some((k) => openAgent.has(k));
			const lead0 = lead?.();
			const where =
				run.from === run.to
					? `on hidden line ${run.from}`
					: `on hidden lines ${run.from}–${run.to}`;
			// The heading of the hunk below, once per hunk: here when this row
			// sits right above the hunk (its run ends at the gap's end, so no
			// loaded line comes between) and shows its count or its loading;
			// else on the hunk's @@ row (headedOnGap).
			const heading =
				run.to === gap.to && failed.length === 0 && (pending || remaining > 0)
					? hunkAt(gap.index)?.heading
					: undefined;
			if (heading) headedOnGap.add(gap.index);
			// On a phone, a heading needs the room: the file bubble takes a
			// row of its own above (ownLead). By the hunk's heading, not the
			// row's: kept through a partial load or a failed one, so the row
			// never jumps under the finger, and the full load's code-first
			// LeadRow takes its place at the same height.
			const own = lead0 && ownLead(centred, wide, hunkAt(gap.index)?.heading);
			if (lead0 && own) {
				rows.push(
					<LeadRow
						key={`gap${gap.index}:${run.from}:lead`}
						lead={lead0}
						columns={columns}
						centred
					/>,
				);
			}
			const runLead = own ? undefined : lead0;
			const bubbles =
				(runThreads.length > 0 ? bubbleSlotsOf(runThreads) : 0) +
				(runAgent.length > 0 ? 1 : 0);
			rows.push(
				<GapRowTr
					key={`gap${gap.index}:${run.from}`}
					glyphs={buttons.map((b) => b.glyph)}
					onPress={(at) => {
						const b = buttons[at];
						if (b) addRange(b.from, b.to);
					}}
					// Not code: a selection across it leaves it out.
					className="group/gap bg-hunk text-hunk-ink select-none"
					rail={rail}
				>
					{rail && <Rail state={rail} />}
					<td colSpan={rail ? 1 : 2} className="px-1 pointer-coarse:px-0.5">
						<div
							className={`flex ${buttons.length > 1 ? "flex-col items-start" : ""}`}
						>
							{buttons.map((b) => (
								<Tooltip key={b.glyph} content={b.label} describe={false}>
									{(trigger) => (
										<button
											type="button"
											{...trigger}
											aria-label={b.label}
											data-glyph={b.glyph}
											onClick={(e) => {
												// The row's own click would load it again.
												e.stopPropagation();
												addRange(b.from, b.to);
											}}
											className={`rounded px-1 hover:bg-pressed hover:text-ink focus-visible:outline-2 focus-visible:outline-accent pointer-coarse:min-h-10 pointer-coarse:min-w-10 ${HOT[b.glyph].lit}`}
										>
											{b.glyph}
										</button>
									)}
								</Tooltip>
							))}
						</div>
					</td>
					<td
						colSpan={columns - 2}
						className={`font-sans ${leadText(runLead, centred)}`}
					>
						{runLead && centred && (
							<FileBubbleSlot count={runLead.count}>
								{runLead.bubble}
							</FileBubbleSlot>
						)}
						{(runThreads.length > 0 ||
							runAgent.length > 0 ||
							(runLead && !centred)) && (
							<BubbleSlot>
								{!centred && runLead?.bubble}
								{runThreads.length > 0 && (
									<ThreadBubble
										inline
										resolve
										threads={runThreads}
										where={where}
										open={runOpen}
										controls={
											runOpen && runKey
												? `${idBase}-thread-${runKey}`
												: undefined
										}
										focus={
											focusThread !== null && runKeys.includes(focusThread)
										}
										onFocused={() => setFocusThread(null)}
										onToggle={() => openRun(runKeys, !runOpen)}
									/>
								)}
								{runAgent.length > 0 && (
									<AgentBubble
										inline
										threads={runAgent.map((p) => p.thread)}
										where={where}
										open={agentOpen}
										controls={
											agentOpen && agentKey
												? `${idBase}-agent-${agentKey}`
												: undefined
										}
										onToggle={() =>
											setOpenAgent((was) => {
												const next = new Set(was);
												for (const k of agentKeys) {
													if (agentOpen) next.delete(k);
													else next.add(k);
												}
												return next;
											})
										}
									/>
								)}
							</BubbleSlot>
						)}
						{failed.length > 0 || short.length > 0 ? (
							// Sticky where the label would be, so a wide diff scrolled
							// sideways keeps it and Retry in view (CAR-384).
							<span
								role="alert"
								className="sticky left-[calc(var(--gutter)+0.5rem)] text-bad"
							>
								{failed[0]?.error?.message ?? "Lines didn't load"}{" "}
								<button
									type="button"
									onClick={() => {
										for (const f of [...failed, ...short]) void f.refetch();
									}}
									className="rounded border border-bad/60 px-1.5 text-xs hover:bg-bad/15 focus-visible:outline-2 focus-visible:outline-accent"
								>
									Retry
								</button>
							</span>
						) : pending || remaining > 0 ? (
							<Labelled
								label={
									pending ? (
										<Spinner label="Loading lines" size={14} />
									) : (
										`${remaining} hidden ${remaining === 1 ? "line" : "lines"}`
									)
								}
								heading={heading}
								left="var(--gutter) + 0.5rem"
								bubbles={
									bubbles + (runLead && !centred ? (runLead.count ?? 1) : 0)
								}
								centred={
									runLead && centred ? { count: runLead.count ?? 1 } : undefined
								}
							/>
						) : null}
					</td>
				</GapRowTr>,
			);
			if (runKey && runOpen && props.threads) {
				const readId = props.threads.readId;
				rows.push(
					<ThreadRow
						// By its first thread's line: stays mounted as lines
						// load around it and the run shrinks.
						key={`gap${gap.index}:${runKey}:threads`}
						id={`${idBase}-thread-${runKey}`}
						readId={readId}
						threads={runShown}
						place={{ columns }}
						onResolved={(t, from) => {
							// Under the thread's own line, where it shows once
							// that line loads: hidden or brought back there.
							const own = targetOf(t)?.key ?? runKey;
							const did = collapse.resolved({
								key: own,
								keys: runKeys,
								thread: t,
								shown: runShown,
								from,
							});
							// Hidden while others show: its line's bubble is
							// closed, unless another shown thread ends there.
							const shared = runShown.some(
								(o) => o !== t && targetOf(o)?.key === own,
							);
							if (did === "hidden" && !shared) {
								setOpenThreads((open) => {
									const next = new Set(open);
									next.delete(own);
									return next;
								});
							}
						}}
					/>,
				);
			}
			if (agentKey && agentOpen) {
				rows.push(
					<AgentThreadRow
						key={`gap${gap.index}:${agentKey}:agent`}
						id={`${idBase}-agent-${agentKey}`}
						threads={runAgent.map((p) => p.thread)}
						place={{ columns }}
					/>,
				);
			}
			if (runLead) {
				rows.push(
					<Fragment key={`gap${gap.index}:${run.from}:file`}>
						{runLead.row(columns)}
					</Fragment>,
				);
			}
		});
		rows.push(...contextRows(next, gap.to, lead, rail));
		return <tbody key={`gap${gap.index}`}>{rows}</tbody>;
	};

	const gapAt = (index: number) => gaps.find((g) => g.index === index);

	// The file's bubble goes on the first row shown, whichever it is: the
	// rows below are built in the table's order, and the first to ask takes it.
	let leadLeft = props.lead;
	const takeLead = () => {
		const lead = leadLeft;
		leadLeft = undefined;
		return lead;
	};
	const clusterRows = fileClusters.map((cluster) => {
		const lead = takeLead();
		const inconclusive = inconclusiveOf(
			cluster,
			props.onToggle,
			props.readOnly,
		);
		return (
			// data-file-level: a file-level change's row (old row 0), which
			// tests count as a changed row.
			<tbody key={cluster.key} className="group" data-file-level="">
				{inconclusive && (
					<KindRow
						columns={columns}
						state={cluster.state}
						inconclusive={inconclusive}
					/>
				)}
				<tr className={cluster.state === "reviewed" ? "text-muted" : ""}>
					<Rail state={cluster.state} />
					<ControlsCell className="py-1">{checkbox(cluster)}</ControlsCell>
					<td colSpan={columns - 2} className="px-2 py-1 font-sans text-sm">
						<FileLabel bubble={lead?.bubble}>
							{breakablePath(cluster.label)}
							<CrossedOffNote cluster={cluster} id={noteId(cluster)} />
						</FileLabel>
					</td>
				</tr>
				{lead?.row(columns, RAIL[cluster.state])}
			</tbody>
		);
	});
	// The since view's file-level change no cluster of this snapshot shows
	// (SincePiece.file, CAR-297: a mode or binary reverted since): its label,
	// its chip, and a box of its own, on its since mark.
	const filePieceRows = filePieces.map((piece) => {
		const marked = markOf(piece);
		if (!marked) return null;
		const { cluster, marker } = marked;
		const entry =
			piece.key === undefined ? undefined : props.kinds?.get(piece.key);
		const gone = entry?.kind === "gone";
		const lead = takeLead();
		return (
			<tbody
				key={`file-level:${piece.key ?? ""}`}
				className="group"
				data-testid="since-file-level"
				{...(gone ? { "data-gone": "" } : {})}
			>
				<KindRow
					columns={columns}
					state={cluster.state}
					gone={gone && cluster.state === "unreviewed"}
					entry={gone ? entry : undefined}
					sinceOnly={gone ? undefined : piece.kind}
					from={props.from}
				/>
				<tr className={cluster.state === "reviewed" ? "text-muted" : ""}>
					<Rail state={cluster.state} />
					<ControlsCell className="py-1">
						{checkbox(cluster, marker)}
					</ControlsCell>
					<td colSpan={columns - 2} className="px-2 py-1 font-sans text-sm">
						<FileLabel bubble={lead?.bubble}>
							{breakablePath(piece.file ?? "")}
						</FileLabel>
					</td>
				</tr>
				{lead?.row(columns, RAIL[cluster.state])}
			</tbody>
		);
	});
	const hunkRow = (hunk: DisplayHunk, index: number) => (
		<Fragment key={hunkHeader(hunk)}>
			{gapRows(gapAt(index), takeLead)}
			<HunkRows
				hunk={hunk}
				stackOf={stackOf}
				// Once per hunk: not here when its hidden-lines row has it.
				heading={headedOnGap.has(index) ? undefined : hunk.heading}
				clusters={clusters}
				kinds={props.kinds}
				lang={lang}
				prose={prose}
				tabWidth={file.tabWidth}
				checkbox={checkbox}
				onInconclusive={props.onToggle}
				readOnly={props.readOnly}
				pieces={partDraw?.pieces ?? pieces}
				markOf={markOf}
				part={partDraw?.runs[index]}
				partMark={partMarkOf}
				awayRow={(run, key) => chapterRow(key, [run])}
				runChip={runChip}
				pieceChip={pieceChip}
				from={props.from}
				noteId={noteId}
				landed={landed}
				landingLine={landingLine}
				find={find}
				threads={rowThreads}
				ignoreWhitespace={ignoreWs}
				shape={shape}
				hunkId={`h${index}`}
				picker={picker}
				composers={composers}
				agent={agentRows}
				lead={takeLead()}
				layout={
					layoutDraw
						? {
								of: layoutDraw.of,
								before: layoutDraw.before[index] ?? new Set(),
								inside: layoutDraw.inside,
								above: layoutDraw.gaps.get(index)?.view.state,
								mark: layoutDraw.mark,
							}
						: undefined
				}
			/>
		</Fragment>
	);
	const hunkList0 = hunks.data?.hunks;
	// A card that shows a part: a stretch of hunks with nothing here is one
	// row; the hidden-lines rows between its hunks aren't drawn (context
	// never expands across a hunk that isn't), those before and after are.
	const hunkRows = partDraw
		? partDraw.body.map((item) => {
				if (item.kind === "hunk") {
					const hunk = hunkList0?.[item.index];
					return hunk ? hunkRow(hunk, item.index) : null;
				}
				return (
					<Fragment key={`stretch${item.from}`}>
						{gapRows(gapAt(item.from), takeLead)}
						{chapterRow(`stretch-row${item.from}`, item.where)}
					</Fragment>
				);
			})
		: hunkList0?.map(hunkRow);
	const tailRows =
		hunks.data && gapRows(gapAt(hunks.data.hunks.length), takeLead);
	// Nothing to show it on (no rows, or they failed to load): a row of its own.
	const lead = hunks.isPending ? undefined : takeLead();
	// Comment on an agent card here: the head's diff shown, and whether a
	// span's ends are this diff's lines (as the selection bar asks).
	const hunkList = hunks.data?.hunks;
	const goneFile = props.gone === true;
	// The since view: GitHub's numbers on this view's rows (commentOn), never
	// matched against its old side's numbers (the compared patch set's).
	const sinceInDiff = useRef(commentOn);
	sinceInDiff.current = commentOn;
	const since = left !== undefined;
	const commentScope = useMemo<CommentScope>(() => {
		// The since view: a conversation on lines only its compared patch
		// set had comments there, on that commit (CAR-264).
		const renamed =
			hunkList?.some((h) => h.lines.some((l) => l.psMoved)) === true;
		return {
			headSure: props.headSure !== false,
			inDiff: (span) =>
				span.path !== file.path
					? undefined
					: goneFile && !span.earlier
						? false
						: hunkList
							? since && !span.earlier
								? sinceInDiff.current(span).inDiff
								: spanInHunks(span, hunkList)
							: undefined,
			gone: (span) => goneFile && span.path === file.path,
			// The head's lines only (an earlier patch set's go there, CAR-264).
			sameAsBase: (span) =>
				!!hunkList &&
				span.path === file.path &&
				!span.earlier &&
				spanOffGithub(span, hunkList),
			...(early
				? {
						earlier: (span: CodeSpan) =>
							earlierSpan(span, early, { path: file.path, renamed }),
					}
				: {}),
		};
	}, [props.headSure, hunkList, file.path, goneFile, early, since]);

	// A composer drawn in its conversation's card: what this diff gives one.
	// Its functions read this render's (a ref), so the value changes only
	// with the head: the file's cards don't all re-render with the diff.
	const latest = useRef({
		quoteSpan,
		spanLineTexts,
		onPosted: composers.onPosted,
	});
	latest.current = { quoteSpan, spanLineTexts, onPosted: composers.onPosted };
	const headUnsure = composers.headUnsure;
	const pendingComposers = useMemo<PendingComposers>(
		() => ({
			head: snapshotHead,
			quote: (span) => latest.current.quoteSpan(span),
			texts: (span) => latest.current.spanLineTexts(span),
			onPosted: (item) => latest.current.onPosted(item),
			headUnsure,
		}),
		[snapshotHead, headUnsure],
	);

	return (
		<CommentScopeProvider value={commentScope}>
			<PendingComposersProvider value={pendingComposers}>
				<div ref={root}>
					{hint && <LandingHint hint={hint} />}
					{agentUnshown.length > 0 && (
						<div
							data-testid="agent-composers-unshown"
							className="space-y-2 border-b border-line bg-canvas p-2"
						>
							{agentUnshown.map((c) => (
								<AgentComposer
									key={c.clientId}
									clientId={c.clientId}
									span={c.span}
									quote={quoteSpan(c.span)}
									comment={commentOn(c.span)}
									lineTexts={spanLineTexts(c.span)}
								/>
							))}
						</div>
					)}
					{(unshown.length > 0 || orphanItems.length > 0) && (
						<div
							data-testid="new-threads-unshown"
							className="space-y-2 border-b border-line bg-canvas p-2"
						>
							{unshown.map((item) => (
								<NewThread
									key={item.clientId}
									item={item}
									quote={composers.quote(item)}
									lineTexts={composers.texts(item)}
									headUnsure={composers.headUnsure}
								/>
							))}
							{orphanItems.length > 0 && (
								<ul
									aria-label="Drafts written on an earlier version"
									className="space-y-2"
								>
									{orphanItems.map((item) => (
										<OrphanDraft
											key={item.clientId}
											label={`${
												gone(item)
													? "Lines gone"
													: "Written on an earlier version"
											} · ${describeSpan(item.span)}`}
											text={item.text}
											onDiscard={() => writer.discard(`new:${item.clientId}`)}
										/>
									))}
								</ul>
							)}
						</div>
					)}
					{/* Its own bar is hidden: the proxy below is the one bar (useScrollbarProxy). */}
					<div
						ref={scroller}
						className="overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
					>
						{/*
						 * Unified, the table is as wide as its longest line and scrolls in
						 * the div; side by side it is the div's width, its two code columns
						 * equal (the fixed layout with the other columns' widths), and the
						 * lines wrap in their cells.
						 */}
						<table
							ref={table}
							data-view={view}
							data-csv={csvView}
							data-since={props.from !== undefined || undefined}
							data-tight={tight || undefined}
							onPointerDown={onPointerDown}
							style={
								{
									"--num-w": `calc(${numberDigits(hunks.data)}ch + var(--num-pad, 1rem))`,
								} as CSSProperties
							}
							className={`group/diff ${TABLE_VARS} border-collapse bg-code font-mono text-xs leading-5 text-code-ink ${
								view === "side-by-side" && !csvView
									? "w-full table-fixed"
									: "min-w-full"
							}`}
						>
							{view === "side-by-side" && (
								<colgroup>
									<col className="w-1" />
									<col className={CONTROLS_W} />
									<col className={NUMBER_W} />
									<col />
									<col className={NUMBER_W} />
									<col />
								</colgroup>
							)}
							{lead && (
								<tbody>
									<LeadRow lead={lead} columns={columns} centred={centred} />
								</tbody>
							)}
							{clusterRows}
							{filePieceRows}
							{hunkRows}
							{tailRows}
						</table>
					</div>
					{overflow !== null && (
						// Stuck to the viewport's bottom while the diff's end is below it,
						// clear of what floats there (the phone's Files button below md,
						// the save notices, the selection bar: FilesPage's paddingBottom).
						<div
							ref={proxy}
							data-testid="diff-scrollbar"
							aria-hidden
							// Chrome makes a scroller with nothing focusable in it a Tab
							// stop: not this one (the pointer scrolls it; the keyboard
							// has the lines).
							tabIndex={-1}
							className="sticky bottom-[max(5rem,var(--sync-notices,0px),var(--selection-room,0px))] z-[6] overflow-x-auto [scrollbar-width:thin] data-[overlay]:h-2.5 md:bottom-[max(var(--sync-notices,0px),var(--selection-room,0px))]"
						>
							<div style={{ width: overflow }} className="h-px" />
						</div>
					)}
					{/* Lines hidden (an image): the view says nothing of lines; the
					    header's counts and action still hold every unit. Lines
					    shown elsewhere (Markdown's Rendered view): it says it. */}
					{props.from !== undefined && hunks.data && !props.linesElsewhere && (
						<SinceNotes
							from={props.from}
							clusters={
								fileLevelHidden
									? file.clusters.filter((c) => c.kind !== "file")
									: file.clusters
							}
							kinds={props.kinds}
							hunks={hunks.data}
							linesHidden={linesHidden}
							fileLevel={filePieces.length}
							answer={props.sinceAnswer}
						/>
					)}
					{hunks.isPending && (
						// A screen tall while loading, so a file picked in the tree can
						// scroll its header to the top before its lines arrive.
						<div
							aria-busy="true"
							data-testid="diff-loading"
							className="min-h-[100dvh] px-3 py-2"
						>
							<Spinner label="Loading diff" />
						</div>
					)}
					{hunks.isError && hunks.error && (
						<div className="p-2">
							<ErrorMessage error={hunks.error} />
						</div>
					)}
				</div>
			</PendingComposersProvider>
		</CommentScopeProvider>
	);
}

/** The side a node's cell is on, as the selection mark names it. */
const selectingSide = (node: Node | null): "old" | "new" | undefined => {
	const el = node instanceof Element ? node : node?.parentElement;
	const side = el?.closest<HTMLElement>("td[data-side]")?.dataset.side;
	return side === "LEFT" ? "old" : side === "RIGHT" ? "new" : undefined;
};

/** Writes or removes the table's `data-selecting`. */
const markSelecting = (
	table: HTMLTableElement,
	side: "old" | "new" | undefined,
) => {
	if (side) table.dataset.selecting = side;
	else delete table.dataset.selecting;
};

/**
 * A text selection begun in a card under a line (a thread, a composer, an
 * agent conversation: TailRow's `data-tail-card`) stays out of the code
 * (CAR-280). The card is sticky at the diff's left while the lines scroll
 * sideways under it: on a phone, a selection handle dragged past the
 * card's edge reached into the code rows, whose lines run far wider than
 * the screen, and the browser scrolled the diff sideways to show the
 * selection's end. The lines slid under a card that stays put, and the
 * selection jumped from line to line under the finger. While a selection
 * starts in a card, the table carries `data-card-selecting` and, on touch,
 * its rows' cells can't be selected but the cards' contents can
 * (index.css).
 */
function useCardSelection(table: RefObject<HTMLTableElement | null>) {
	useEffect(() => {
		const el = table.current;
		if (!el) return;
		cardTables.add(el);
		markCardSelecting(el);
		return () => {
			cardTables.delete(el);
			delete el.dataset.cardSelecting;
		};
	}, [table]);
}

/** The diff tables on the page, for one document listener among them all. */
const cardTables = new Set<HTMLTableElement>();

/** Marks `el` while the document's selection starts in one of its cards. */
function markCardSelecting(el: HTMLTableElement) {
	const selection = document.getSelection();
	const anchor = selection?.anchorNode;
	const from =
		anchor instanceof Element ? anchor : (anchor?.parentElement ?? null);
	const inCard =
		!!selection &&
		!selection.isCollapsed &&
		!!from &&
		el.contains(from) &&
		from.closest("[data-tail-card]") !== null;
	if (inCard) el.dataset.cardSelecting = "";
	else delete el.dataset.cardSelecting;
}

if (typeof document !== "undefined") {
	document.addEventListener("selectionchange", () => {
		for (const el of cardTables) markCardSelecting(el);
	});
}

/**
 * Side by side, a text selection stays on one side: the table carries
 * `data-selecting="old" | "new"` while a selection is on that side, and the
 * CSS (index.css) makes the other side's code cells `user-select: none`, so
 * dragging across the table selects one side and Copy gives its lines. The
 * mark is set as soon as the pointer goes down on a code cell with a side
 * (before the selection exists; number cells can't start a selection, so a
 * mark from one would never be cleared), then follows the document's
 * selection: its anchor cell's side, or none once the selection is
 * collapsed, elsewhere, or the view is unified. The caret a mouse down
 * places is a collapsed selection too: while the pointer is down it keeps
 * the mark, or a fast drag could reach the other side before the first
 * move's selection set the mark again. Line numbers and signs are
 * `select-none` on their own.
 */
function useOneSideSelection(
	table: RefObject<HTMLTableElement | null>,
	view: View,
) {
	const pressed = useRef(false);
	useEffect(() => {
		const el = table.current;
		if (view !== "side-by-side" || !el) return;
		const onSelectionChange = () => {
			const selection = document.getSelection();
			if (!selection) return;
			if (selection.isCollapsed) {
				if (!pressed.current) markSelecting(el, undefined);
				return;
			}
			const anchor = selection.anchorNode;
			markSelecting(
				el,
				anchor && el.contains(anchor) ? selectingSide(anchor) : undefined,
			);
		};
		const onPointerUp = () => {
			pressed.current = false;
		};
		document.addEventListener("selectionchange", onSelectionChange);
		document.addEventListener("pointerup", onPointerUp);
		document.addEventListener("pointercancel", onPointerUp);
		return () => {
			document.removeEventListener("selectionchange", onSelectionChange);
			document.removeEventListener("pointerup", onPointerUp);
			document.removeEventListener("pointercancel", onPointerUp);
			pressed.current = false;
			markSelecting(el, undefined);
		};
	}, [table, view]);
	if (view !== "side-by-side") return undefined;
	return (event: PointerEvent<HTMLTableElement>) => {
		const target = event.target instanceof Element ? event.target : null;
		const cell = target?.closest<HTMLElement>(
			'td[data-testid="code"][data-side]',
		);
		if (!cell) return;
		pressed.current = true;
		markSelecting(event.currentTarget, selectingSide(cell));
	};
}

/**
 * Side by side, crossing the phone breakpoint (`wide`) moves a pair row's
 * bubbles between its code cells and a row of their own: new elements.
 * The bubble that had focus gets it back in its new place, found by its
 * name (unique in a file: a context line's two say which number they are
 * beside). Only when focus went nowhere else meanwhile: not when it left
 * for another file's bubble, which keeps it there.
 */
function useBubbleFocusKept(
	scroller: RefObject<HTMLDivElement | null>,
	wide: boolean,
) {
	const last = useRef<HTMLElement | null>(null);
	useEffect(() => {
		const el = scroller.current;
		if (!el) return;
		const isBubble = (t: EventTarget | null): t is HTMLElement =>
			t instanceof HTMLElement && t.dataset.testid === "thread-bubble";
		const onIn = (e: FocusEvent) => {
			last.current = isBubble(e.target) ? e.target : null;
		};
		// Left for another file or the rest of the page, or for nowhere (not
		// for a re-render's removal, which names no element): forgotten.
		const onOut = (e: FocusEvent) => {
			const t = e.target;
			if (!isBubble(t)) return;
			const to = e.relatedTarget;
			if (to instanceof Node) {
				if (!el.contains(to)) last.current = null;
				return;
			}
			queueMicrotask(() => {
				if (last.current === t && t.isConnected) last.current = null;
			});
		};
		el.addEventListener("focusin", onIn);
		el.addEventListener("focusout", onOut);
		return () => {
			el.removeEventListener("focusin", onIn);
			el.removeEventListener("focusout", onOut);
		};
	}, [scroller]);
	// After every commit: a bubble gone in one that didn't cross the
	// breakpoint (its thread deleted, its cluster collapsed) is forgotten.
	const shownWide = useRef(wide);
	useLayoutEffect(() => {
		const crossed = shownWide.current !== wide;
		shownWide.current = wide;
		const was = last.current;
		if (!was || was.isConnected) return;
		last.current = null;
		if (!crossed) return;
		const active = document.activeElement;
		if (active && active !== document.body) return;
		const name = was.getAttribute("aria-label");
		if (!name) return;
		scroller.current
			?.querySelector<HTMLElement>(
				`[data-testid="thread-bubble"][aria-label="${CSS.escape(name)}"]`,
			)
			?.focus({ preventScroll: true });
	});
}

/**
 * The diff's horizontal scrollbar, usable whenever any of the diff is on
 * screen: `proxy`, a scroll box under the table holding a spacer as wide as
 * the table, is sticky at the viewport's bottom while the diff's end is
 * below it and sits at the diff's end once that is in view. It scrolls the
 * table and follows it: each one's scroll sets the other's `scrollLeft`,
 * and one already there sets nothing, so there is no loop. Only the box
 * being scrolled leads: the scroll event a write causes (its echo, a frame
 * later) sets nothing back, or it would put the leader back where it was a
 * frame ago and stop a smooth scroll (keys, a wheel, a click on the bar's
 * track, a fling) after its first step. Rendered (the
 * returned width, the table's) only while the table is wider than its box,
 * measured again when either changes size (ResizeObserver), never per
 * frame.
 */
function useScrollbarProxy(
	scroller: RefObject<HTMLDivElement | null>,
	table: RefObject<HTMLTableElement | null>,
	proxy: RefObject<HTMLDivElement | null>,
): number | null {
	const [width, setWidth] = useState<number | null>(null);
	useLayoutEffect(() => {
		const el = scroller.current;
		if (!el) return;
		const measure = () =>
			setWidth(el.scrollWidth > el.clientWidth ? el.scrollWidth : null);
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		if (table.current) observer.observe(table.current);
		return () => observer.disconnect();
	}, [scroller, table]);
	const shown = width !== null;
	useEffect(() => {
		const el = scroller.current;
		const bar = proxy.current;
		if (!shown || !el || !bar) return;
		// Where each box was put by the other (read back: clamped, rounded),
		// until its echo comes.
		const put = new Map<HTMLElement, number>();
		const follow = (from: HTMLElement, to: HTMLElement) => () => {
			const echo = put.get(from);
			put.delete(from);
			if (echo === from.scrollLeft) return;
			if (to.scrollLeft !== from.scrollLeft) {
				to.scrollLeft = from.scrollLeft;
				put.set(to, to.scrollLeft);
			}
		};
		const tableScrolled = follow(el, bar);
		const barScrolled = follow(bar, el);
		// The bar starts where the table is (a scroll kept from before).
		tableScrolled();
		// An overlay scrollbar (a phone's, a Mac's with a trackpad) takes no
		// room and draws inside the box: the box is made tall enough for it.
		if (bar.offsetHeight === bar.clientHeight) bar.dataset.overlay = "";
		el.addEventListener("scroll", tableScrolled, { passive: true });
		bar.addEventListener("scroll", barScrolled, { passive: true });
		return () => {
			el.removeEventListener("scroll", tableScrolled);
			bar.removeEventListener("scroll", barScrolled);
		};
	}, [scroller, proxy, shown]);
	return width;
}

/**
 * Whether the diff is cramped (TABLE_VARS): its box narrower than
 * TIGHT_BELOW (the tree dragged wide), or a touch screen, whatever its
 * width. Measured again when the box changes size (ResizeObserver), never
 * per frame; the viewport's width says nothing by itself.
 */
function useTight(scroller: RefObject<HTMLDivElement | null>): boolean {
	const coarse = useMedia("(pointer: coarse)");
	const [narrow, setNarrow] = useState(false);
	useLayoutEffect(() => {
		const el = scroller.current;
		if (!el) return;
		const measure = () => setNarrow(el.clientWidth < TIGHT_BELOW);
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		return () => observer.disconnect();
	}, [scroller]);
	return coarse || narrow;
}

/**
 * Keeps `--diff-w` on the scroller at its visible width, so an opened
 * thread inside the (sideways scrolling) table fits the screen.
 */
function useVisibleWidth(scroller: RefObject<HTMLDivElement | null>) {
	useLayoutEffect(() => {
		const el = scroller.current;
		if (!el) return;
		const set = () => el.style.setProperty("--diff-w", `${el.clientWidth}px`);
		set();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(set);
		observer.observe(el);
		return () => observer.disconnect();
	}, [scroller]);
}

/** How long a landed-on line stays highlighted before it fades. */
export const LANDED_MS = 2500;
/** How long its fade takes (the row's transition, below). */
const FADE_MS = 1000;
/**
 * A landed row's own part: the accent rail over the cluster's own while it
 * lasts; while fading, only the transition, so the tint fades out (and never
 * in: it shows at once). Side by side, the tint is the landed cell's
 * (mark-tint-cell).
 */
const LANDED_ROW = {
	on: "[&>td:first-child]:bg-accent!",
	fading:
		// The wash fades on the cells and, through --wash, on their word marks
		// (Tailwind's easing, as transition-shadow had).
		"[&>td]:[transition-property:box-shadow,--wash] [&>td]:ease-(--default-transition-timing-function) [&>td]:duration-1000 motion-reduce:[&>td]:transition-none",
} as const;
/** A landed unified row: the tint over every cell, and the rail. */
const LANDED_CLASS = {
	on: `mark-tint ${LANDED_ROW.on}`,
	fading: LANDED_ROW.fading,
} as const;

/**
 * The landed-on lines (a range's every row, CAR-126), by their numbers on
 * one side (`landedKey`), and how far along the highlight is.
 */
export interface Landed {
	keys: ReadonlySet<string>;
	phase: keyof typeof LANDED_CLASS;
}

/** A landed line's key: `o12` the old side's line 12, `n12` the new side's. */
const landedKey = (at: { old: boolean; line: number }) =>
	`${at.old ? "o" : "n"}${at.line}`;

const landedPhase = (landed: Landed | null, line: RowLine) =>
	landed &&
	((line.oldNo !== undefined && landed.keys.has(`o${line.oldNo}`)) ||
		(line.newNo !== undefined && landed.keys.has(`n${line.newNo}`)))
		? landed.phase
		: undefined;

/** A line by its number on one side (a landing's or the find's). */
interface LineRef {
	old: boolean;
	line: number;
}

const landingOn = (target: LineRef | null, line: RowLine) =>
	target !== null && (target.old ? line.oldNo : line.newNo) === target.line;

/**
 * Why a landing found no line: the text and its tooltip; `full`, the
 * since view's old line no row shows: the link to it in the full diff.
 */
interface Hint {
	text: string;
	tip: string;
	full?: FullDiffTarget;
}

/**
 * Scrolls the page so `target` sits `margin` px below the sticky stack over
 * the diff in `root` (the find bar and the app header's row: `--app-header`;
 * the files bar and the file's section header), and below the find bar
 * itself should it reach lower.
 */
function scrollUnderStack(root: HTMLElement, target: Element, margin: number) {
	const sticky = stickyBottom(root);
	window.scrollTo({
		top: target.getBoundingClientRect().top + window.scrollY - sticky - margin,
	});
}

/**
 * Follows the find's steps onto a hit in this file once the hunks are in:
 * scrolls the current hit's row under the sticky stack with a few lines of
 * context above, as a landing does. Each step (`stepSeq`) is taken once,
 * found or not: a step with no current hit or no row is spent, so the
 * current hit moving later without a step (typing) never scrolls. The row
 * is there to find, as a collapsed cluster holding it is kept open.
 */
function useFindStep(
	root: RefObject<HTMLDivElement | null>,
	find: DiffFind | undefined,
	ready: boolean,
) {
	const done = useRef(0);
	const seq = find?.stepSeq ?? 0;
	const old = find?.current?.old;
	const line = find?.current?.line;
	useEffect(() => {
		const el = root.current;
		if (!el || !ready || seq === 0 || done.current === seq) return;
		done.current = seq;
		if (line === undefined) return;
		const row = el.querySelector(
			`tr[data-${old ? "old" : "new"}-no="${line}"]`,
		);
		if (row) scrollUnderStack(el, row, 60);
	}, [root, seq, ready, old, line]);
}

/** The code cell a landing's row shows its line in (unified: the row's one). */
function landingCell(root: Element, at: LineRef) {
	const row = root.querySelector(
		`tr[data-${at.old ? "old" : "new"}-no="${at.line}"]`,
	);
	const cell =
		row?.querySelector(
			`[${LINE_CELL}][data-side="${at.old ? "LEFT" : "RIGHT"}"]`,
		) ?? row?.querySelector(`[${LINE_CELL}]`);
	return cell ? cellLine(cell) : null;
}

/** The view's rows by their numbers, each side's (a context row is in both). */
interface RowIndex {
	old: Map<number, Element>;
	new: Map<number, Element>;
}

/** Collects `root`'s rows once, so a range's lines are looked up, never searched. */
function rowIndex(root: Element): RowIndex {
	const index: RowIndex = { old: new Map(), new: new Map() };
	for (const row of root.querySelectorAll("tr[data-old-no], tr[data-new-no]")) {
		const o = Number(row.getAttribute("data-old-no") ?? Number.NaN);
		const n = Number(row.getAttribute("data-new-no") ?? Number.NaN);
		if (Number.isInteger(o) && !index.old.has(o)) index.old.set(o, row);
		if (Number.isInteger(n) && !index.new.has(n)) index.new.set(n, row);
	}
	return index;
}

/**
 * How many of a since-view base range's lines are looked up (each goes
 * through the base-to-view mapping, so a range is walked line by line);
 * past it, a range's end no row shows falls back to its first line. Other
 * ranges scan the rows the view has instead, whatever their length.
 */
const SINCE_RANGE_WALK = 10_000;

/**
 * The first (or last) line of a landing's range on one side, after its
 * first line, that a row of the view shows (CAR-126: a range partly
 * outside the view goes from or to what is shown of it); null for a
 * single line, a range across sides, or none shown.
 */
function shownRow(
	index: RowIndex,
	landing: Landing,
	from: "first" | "last",
	left: SinceLeft | undefined,
): { at: LineRef; row: Element } | null {
	const side = landing.side ?? "RIGHT";
	const { line, end } = landing;
	if (
		line === undefined ||
		end === undefined ||
		end <= line ||
		(landing.endSide ?? side) !== side
	) {
		return null;
	}
	if (side === "RIGHT" || !left) {
		// Numbers as the view's: the rows it has, whatever the range's length.
		const old = side === "LEFT";
		let best: number | null = null;
		for (const n of (old ? index.old : index.new).keys()) {
			if (n <= line || n > end) continue;
			if (best === null || (from === "first" ? n < best : n > best)) best = n;
		}
		const row =
			best === null ? undefined : (old ? index.old : index.new).get(best);
		return best === null || !row ? null : { at: { old, line: best }, row };
	}
	const steps = Math.min(end - line, SINCE_RANGE_WALK);
	for (let i = 1; i <= steps; i++) {
		const n = from === "first" ? line + i : end - i + 1;
		const at = landingRow(side, n, left);
		const row = at && (at.old ? index.old : index.new).get(at.line);
		if (at && row) return { at, row };
	}
	return null;
}

/**
 * Picks a landing's line, through its `end` when it names a range (an end
 * no row shows: through the range's last line one does, else the line
 * alone), as a link's pick (`quiet`). Returns the picked lines, by
 * landedKey (the line alone when nothing could be picked).
 */
function repick(
	root: Element,
	index: RowIndex,
	at: LineRef,
	landing: Landing,
	left: SinceLeft | undefined,
	/** The Table view's rows (tableRecords): picked as a number picks them. */
	recordOf: RecordOf | null,
): Set<string> {
	const alone = new Set([landedKey(at)]);
	const from = landingCell(root, at);
	if (!from) return alone;
	const endSide = landing.endSide ?? landing.side ?? "RIGHT";
	const endAt =
		landing.end === undefined
			? null
			: (landingRow(endSide, landing.end, left) ?? null);
	const shownEnd =
		endAt && landingCell(root, endAt)
			? endAt
			: shownRow(index, landing, "last", left)?.at;
	const to = (shownEnd && landingCell(root, shownEnd)) ?? from;
	const cells = codeCellsIn(root);
	const picks = recordOf
		? pickRecords(cells, picked(from), picked(to), recordOf)
		: pickRange(cells, picked(from), picked(to));
	if (!picks) return alone;
	setPicks({ ...picks, quiet: true });
	return new Set(
		picks.lines.map((l) => landedKey({ old: l.side === "LEFT", line: l.line })),
	);
}

/**
 * Follows a thread link's landing once the hunks are in: scrolls the line
 * just below the sticky headers and highlights it for a moment, or, when the
 * line isn't shown (or was numbered on another commit), scrolls to the file
 * and returns the hint to show at its top. Each landing (`seq`) runs once.
 */
function useLanding(
	root: RefObject<HTMLDivElement | null>,
	landing: Landing | undefined,
	ready: boolean,
	/** Its hidden lines didn't load (their row offers Retry). */
	failed: boolean,
	/** The since view's base lines on its rows (landingRow); read as the landing runs. */
	left: SinceLeft | undefined,
	/** The since view's lines only its compared patch set had (earlierRow). */
	early: SinceEarlier | undefined,
	/**
	 * The since view: why a base line it has no row for isn't in it
	 * (notHereOf, as a thread's card says it, CAR-255), and its compared
	 * patch set; null for a line that rule doesn't cover.
	 */
	notHere?: { at: (n: number) => NotHere | null; since: number },
): { hint: Hint | null; landed: Landed | null; pending: boolean } {
	const [hint, setHint] = useState<Hint | null>(null);
	const [landed, setLanded] = useState<Landed | null>(null);
	const done = useRef(0);
	const leftNow = useRef(left);
	leftNow.current = left;
	const earlyNow = useRef(early);
	earlyNow.current = early;
	const notHereNow = useRef(notHere);
	notHereNow.current = notHere;
	// The Table view picks whole rows, a changed row's both lines (CAR-516),
	// and lands once its rows are drawn: while it parses they aren't yet.
	const tableState = useContext(TableContext);
	const recordNow = useRef<RecordOf | null>(null);
	recordNow.current = tableRecords(tableState);
	const drawn = ready && tableState?.status !== "pending";
	// Until the landing below has run (it sets state when it does).
	const pending =
		landing !== undefined && drawn && done.current !== landing.seq;
	useEffect(() => {
		const el = root.current;
		if (!landing || !drawn || !el || done.current === landing.seq) return;
		// Its lines that didn't load: landed on again once Retry has them.
		done.current = failed ? 0 : landing.seq;
		const section = el.closest("section");
		// Never while the reviewer presses something: the page moving under a
		// press loses its click (CAR-628), nor once they moved it meanwhile. A
		// row drawn anew meanwhile: its file. `settled`: scrolled, or theirs.
		const scrollTo = (target: Element, margin: number, settled?: () => void) =>
			whenNotPressed(() => {
				if (target.isConnected) scrollUnderStack(el, target, margin);
				else if (section?.isConnected) scrollUnderStack(el, section, -1);
				settled?.();
			}, settled);
		const side = landing.side ?? "RIGHT";
		const where = `${side === "LEFT" ? "Old line" : "Line"} ${landing.line}`;
		// The row it is on, as this view numbers its rows: in the since view
		// a LEFT (base) line is where its thread shows (landingRow).
		// A moved line: only on the since view's removed row of a line its
		// compared patch set alone had, numbered on that commit (earlierRow).
		let at =
			landing.line === undefined
				? null
				: landing.moved
					? earlierRow(landing, earlyNow.current)
					: landingRow(side, landing.line, leftNow.current);
		let row =
			at &&
			el.querySelector(`tr[data-${at.old ? "old" : "new"}-no="${at.line}"]`);
		// A range whose first line no row shows: from its first line one
		// does (CAR-126), as what is shown of it is highlighted.
		// The view's rows, read once for a range's lines (shownRow).
		const index = rowIndex(el);
		if ((!row || !at) && !landing.moved) {
			const shown = shownRow(index, landing, "first", leftNow.current);
			if (shown) ({ at, row } = shown);
		}
		if (!row || !at) {
			// A line no row of the since view shows: the full diff may.
			const since = leftNow.current !== undefined;
			const sinceHint = (
				path: string | undefined,
				line: number,
				side: DiffSide,
				where: string,
			): Hint => {
				const full = path === undefined ? undefined : { path, line, side };
				// A base line the compared patch set had already deleted: the
				// thread card's words (notHereText); else unchanged since.
				const why =
					side === "LEFT" ? (notHereNow.current?.at(line) ?? null) : null;
				if (why && notHereNow.current) {
					const { label, tip } = notHereText(why.why, notHereNow.current.since);
					return { text: `${where}: ${label}`, tip, ...(full && { full }) };
				}
				return {
					text: `${where} isn't in this view`,
					tip: "Unchanged since the compared patch set, or not in the diff",
					...(full && { full }),
				};
			};
			setHint(
				landing.line === undefined
					? null
					: landing.moved
						? {
								text: `${where} is from another commit`,
								// A code link's (CAR-267) wasn't commented on.
								tip: `${landing.base ? "Counted" : "Commented"} on another commit: the line may have moved`,
							}
						: failed
							? {
									text: `${where} didn't load`,
									tip: "Retry on the hidden lines loads it",
								}
							: since
								? sinceHint(landing.path, landing.line, side, where)
								: {
										text: `${where} isn't in this diff`,
										tip: "Outdated, or an unchanged line the diff doesn't show",
									},
			);
			return section ? scrollTo(section, -1) : undefined;
		}
		setHint(null);
		// The highlight's time counts from the scroll, and from when the page is
		// next idle: the line's first paint often comes with heavy work (the
		// highlighter's first load), and a highlight that faded while the page
		// was busy, or before it got there, would never have been looked at.
		let idle: (() => void) | undefined;
		let fade: number | undefined;
		let end: number | undefined;
		const start = () => {
			fade = window.setTimeout(
				() => setLanded({ keys, phase: "fading" }),
				LANDED_MS,
			);
			end = window.setTimeout(() => setLanded(null), LANDED_MS + FADE_MS);
		};
		// A few lines of context above it stay in view.
		const cancelScroll = scrollTo(row, 60, () => {
			idle = whenIdle(start);
		});
		// The link's line (or range) is picked again, quietly: the address
		// keeps naming it, the bar waits for a click (CAR-449). A moved
		// line found on its row (earlierRow: the compared patch set's own
		// line, as a gone file's mostly are, CAR-515) is picked alone: its
		// range's end isn't numbered for this view.
		// The landed tint covers the picked lines: a range's every row; in
		// the Table view a row's every line (CAR-516).
		const keys = repick(
			el,
			index,
			at,
			landing.moved ? { ...landing, end: undefined } : landing,
			leftNow.current,
			recordNow.current,
		);
		setLanded({ keys, phase: "on" });
		return () => {
			cancelScroll();
			idle?.();
			window.clearTimeout(fade);
			window.clearTimeout(end);
			setLanded(null);
		};
	}, [root, landing, drawn, failed]);
	return { hint, landed, pending };
}

/**
 * Runs `fn` when the main thread is next idle (a timeout where the browser
 * has no idle callbacks); returns its cancel.
 */
function whenIdle(fn: () => void): () => void {
	if (typeof window.requestIdleCallback === "function") {
		const id = window.requestIdleCallback(fn, { timeout: 5000 });
		return () => window.cancelIdleCallback(id);
	}
	const id = window.setTimeout(fn, 0);
	return () => window.clearTimeout(id);
}

function LandingHint({ hint }: { hint: Hint }) {
	// The status (its tooltip's trigger) is the text alone; the full diff's
	// link sits beside it: its own tab stop, never read as the status.
	return (
		<div
			data-testid="landing-hint"
			className="flex min-h-10 items-center gap-2 border-b border-line bg-band pr-1 text-xs text-muted"
		>
			<Tooltip content={hint.tip}>
				{(trigger) => (
					<p
						{...trigger}
						role="status"
						// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
						tabIndex={0}
						className="flex min-h-10 min-w-0 flex-1 items-center gap-2 px-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
					>
						<InfoIcon size={14} aria-hidden className="shrink-0 text-accent" />
						{hint.text}
					</p>
				)}
			</Tooltip>
			{hint.full && (
				<FullDiffLink target={hint.full} testId="landing-full-diff" />
			)}
		</div>
	);
}

/** A hunk's header and lines: context runs, and each cluster's run with its rail. */
function HunkRows(props: {
	hunk: DisplayHunk;
	/** A run's stacking, by its key: chosen once, then kept (DiffBody's latch). */
	stackOf: (runKey: string, choose: () => boolean) => boolean;
	/** The heading on its @@ row (none when the row above has it). */
	heading?: string;
	clusters: Map<string, ClusterView>;
	/** The since view: what happened to each cluster (DiffBody `kinds`). */
	kinds?: Map<string, KindEntry>;
	lang: string | null;
	/** A prose file (`proseFile`): no comment leader in a group's break. */
	prose: boolean;
	tabWidth?: number;
	checkbox: (cluster: ClusterView, marker?: Marker) => ReactNode;
	/** Review artifacts: an inconclusive cluster's chip marks it reviewed. */
	onInconclusive?: (cluster: ClusterView) => void;
	readOnly?: boolean;
	/** The since view's pieces, by their run's first line; null in the full diff. */
	pieces?: ReadonlyMap<DiffLine, SincePiece> | null;
	markOf?: (
		piece: SincePiece,
	) => { cluster: ClusterView; marker: Marker } | undefined;
	/** The since view's compared patch set. */
	from?: number;
	/** A card that shows a part (CAR-537): the hunk's runs by their first line (partRuns). */
	part?: ReadonlyMap<DiffLine, PartRun> | null;
	/** A part's here run as a box of its own. */
	partMark?: (here: {
		key: string;
		owns: LineRanges;
	}) => { cluster: ClusterView; marker: Marker } | undefined;
	/**
	 * All with a split, in a cut file (CAR-537): the chips above a
	 * cluster whose chapter differs from the cluster's before it.
	 */
	runChip?: (clusterKey: string) => ReactNode;
	/** All in the since view with a split (CAR-538): a since piece's chapter chips, above its run. */
	pieceChip?: (piece: SincePiece) => ReactNode;
	/** A part's elsewhere run: its one row. */
	awayRow?: (
		run: Extract<PartRun, { kind: "elsewhere" }>,
		key: string,
	) => ReactNode;
	noteId: (cluster: ClusterView) => string | undefined;
	landed: Landed | null;
	landingLine: LineRef | null;
	find?: DiffFind;
	threads?: RowThreads;
	/** Settings' "Ignore whitespace": pair whitespace-only lines (whitespace.ts). */
	ignoreWhitespace: boolean;
	shape: Shape;
	hunkId: string;
	picker?: Picker;
	composers?: RowComposers;
	agent?: AgentRows;
	/** The file's bubble, on the hunk's header row (the diff's first row). */
	lead?: FileLead;
	/**
	 * The full diff under a custom cluster layout (CAR-240): which layout
	 * cluster each line is in, those shown in hunks above (`before`), the
	 * context lines inside one's bar, its rail over this hunk's header (the
	 * gap above is inside one), and its box's marks.
	 */
	layout?: {
		of: LayoutOf;
		before: ReadonlySet<string>;
		inside: ReadonlyMap<DiffLine, LayoutView>;
		above?: ClusterView["state"];
		mark: (lv: LayoutView, action: "toggle" | "crossOff") => void;
	};
}) {
	const { threads, hunk, ignoreWhitespace, shape } = props;
	const { view } = shape;
	// Each line's index in the hunk: GitHub's order (codeSpan.ts spanOfRange, linePicks.ts pickRange).
	const orderOf = useMemo(() => {
		// The view keeps each cluster's lines together; GitHub lists a run's
		// removed lines first (inGitOrder).
		const order = new Map(
			inGitOrder(hunk.lines).map((l, i) => [l, i] as const),
		);
		return (line: DiffLine) => order.get(line);
	}, [hunk]);
	// The hunk's runs and their rows (hunkView, cached per hunk: the
	// matching is O(n·m) over the whole hunk), not again on a toggle, a
	// landing, a thread opening or a context load. Rows never leave their
	// run: unified, a run's rows are already in hunkView's order (a
	// similarity pair or a split/joined group reads together); side by
	// side, they're laid out as rows with a pair on one, a group from its
	// first (sideBySide.ts, by the hunk's partners), so the
	// whitespace and pairing compose. A pair whose lines sit in two runs
	// gets its marks only: neither row moves.
	// The since view: each piece is a run of its own (its first line starts
	// one), so every piece has its controls (CAR-218).
	// (hunkLayout.ts: pure, so the diff corpus replays the same rows.)
	const sincePieces = props.pieces;
	// A custom layout cuts the runs at its boundaries (layoutRuns.ts): each
	// layout cluster's first segment has its box, the rest its rail.
	const tableState = useContext(TableContext);
	const pairRows = tableState !== null;
	const keyTable = tableState?.status === "ready" ? tableState.table : null;
	// A since page's card (CAR-538) draws its runs too, its pieces' boxes on them.
	const partRunsOf = props.part;
	const lineLayout = sincePieces || partRunsOf ? undefined : props.layout?.of;
	const shownAbove = props.layout?.before;
	const {
		runs: hunkRuns,
		items,
		groups,
	} = useMemo(
		() =>
			hunkLayout(
				hunk.lines,
				ignoreWhitespace,
				view,
				sincePieces,
				lineLayout ? { of: lineLayout, before: shownAbove } : undefined,
				pairRows ? { parsed: keyTable } : undefined,
				partRunsOf,
			),
		[
			partRunsOf,
			hunk,
			ignoreWhitespace,
			view,
			sincePieces,
			lineLayout,
			shownAbove,
			pairRows,
			keyTable,
		],
	);
	// A prose file keeps a leader (`*`, `#`) in a group's marks: a new
	// item (proseFile). The file's path never changes under a hunk.
	const prose = props.prose;
	// The word marks of the hunk's pairs and groups: those done before and those the
	// render budget allows now; the rest are marked off the render path and
	// come in with `marked`, chunk by chunk (wordWork.ts, CAR-135). Their
	// lines show a spinner meanwhile, or a warning if marking them failed.
	// Unmounted, the hunk stops waiting, and work nobody waits for is dropped.
	const [marked, setMarked] = useState(0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `marked` says more pairs are done.
	const hunkMarks = useMemo(
		() => hunkWords(items, prose),
		[items, prose, marked],
	);
	const words = hunkMarks.marks;
	useEffect(() => {
		if (hunkMarks.later.length === 0) return;
		return requestMarks(hunkMarks.later, prose, () => setMarked((n) => n + 1));
	}, [hunkMarks, prose]);
	// The lines whose change doesn't show with hidden characters off (none
	// to look for while they show).
	const showHidden = useShowInvisibles();
	const hidden = useMemo(
		() =>
			showHidden
				? NO_LINES
				: hiddenLines(
						hunkRuns.flatMap((run) => run.rows),
						words,
						props.tabWidth ?? DEFAULT_TAB_WIDTH,
						items,
					),
		[showHidden, hunkRuns, words, items, props.tabWidth],
	);
	const columns = columnsOf(view);
	// The Table view's rows while its document is read (laid out as side
	// by side lays them out): the skeleton's height.
	const pendingRows = hunkRuns.reduce(
		(n, run) => n + (run.side?.length ?? run.rows.length),
		0,
	);
	// Unified, the file bubble is centred on rows that aren't code
	// (FileBubbleSlot); on a phone, on a row of its own above a heading's.
	const centred = view === "unified";
	const ownRow = ownLead(centred, useMedia(NOT_PHONE), props.heading);
	const lead = ownRow ? undefined : props.lead;
	// The colour of the last row of the run drawn so far, when nothing
	// follows it (the seams, below); null at the hunk's top.
	let above: string | null = null;
	// The layout cluster of the run drawn so far (no seam inside one).
	let aboveLayout: string | null = null;
	const inside = props.layout?.inside;
	const railOf = (line: DiffLine) =>
		line.kind === "context" ? inside?.get(line)?.view.state : undefined;
	const headerRail = props.layout?.above;
	// A cut file on All (CAR-537): its chapter's chips above a cluster's
	// first run in this hunk, once. The chips are a sibling of the run's
	// own element (flatMap), never a wrapper: the run keeps its key and
	// type at its level, so a split landing, replaced or removed while the
	// file is open adds or drops the chips alone and never remounts the
	// cluster's rows (a box's focus, a comment being typed).
	const chipped = new Set<string>();
	const withChip =
		(draw: (run: LaidRun, at: number) => ReactNode) =>
		(run: LaidRun, at: number): ReactNode[] => {
			const el = draw(run, at);
			const first = run.lines[0];
			const piece =
				props.pieceChip && first ? sincePieces?.get(first) : undefined;
			if (piece && props.pieceChip) {
				const chip = props.pieceChip(piece);
				return chip
					? [
							<Fragment key={`chip:${piece.hunk}:${piece.line}`}>
								{chip}
							</Fragment>,
							el,
						]
					: [el];
			}
			const key = run.away ? undefined : run.key;
			if (key === undefined || !props.runChip || chipped.has(key)) return [el];
			chipped.add(key);
			const chip = props.runChip(key);
			return chip
				? [<Fragment key={`chip:${key}`}>{chip}</Fragment>, el]
				: [el];
		};
	return (
		<>
			<tbody>
				{ownRow && props.lead && (
					<LeadRow lead={props.lead} columns={columns} centred />
				)}
				{/* Not code: a selection across hunks leaves the header out. */}
				<tr
					data-testid="hunk-header"
					data-rail={headerRail}
					className="bg-hunk text-hunk-ink select-none"
				>
					{headerRail && <Rail state={headerRail} />}
					<td
						colSpan={headerRail ? columns - 1 : columns}
						className={`${leadText(lead, centred)} py-0.5`}
					>
						{lead && <LeadSlot lead={lead} centred={centred} />}
						<Labelled
							label={hunkHeader(hunk)}
							heading={props.heading}
							left="0.5rem"
							bubbles={lead && !centred ? (lead.count ?? 1) : 0}
							centred={lead && centred ? { count: lead.count ?? 1 } : undefined}
						/>
					</td>
				</tr>
				{lead?.row(columns)}
			</tbody>
			{tableState?.status === "pending" ? (
				// The table's document on its way: one skeleton over the hunk,
				// never rows that re-pair once it's parsed (keyedRows).
				<tbody>
					<tr data-testid="table-pending-rows">
						<td colSpan={columns} className="px-2 py-0">
							<div
								role="status"
								aria-label="Loading table"
								aria-busy="true"
								data-testid="table-pending"
								// As tall as the rows it stands for (a line each), so the
								// rows arriving move nothing below (principle 8).
								style={{ minHeight: `${pendingRows * 1.25}rem` }}
								className="flex flex-col gap-2 py-1"
							>
								{Array.from(
									{ length: Math.min(6, Math.max(1, pendingRows)) },
									(_, i) => (
										<SkeletonBar
											// biome-ignore lint/suspicious/noArrayIndexKey: placeholder bars.
											key={i}
											className="w-3/4 max-w-96"
										/>
									),
								)}
							</div>
						</td>
					</tr>
				</tbody>
			) : null}
			{tableState?.status !== "pending" &&
				hunkRuns.flatMap(
					withChip((run, at) => {
						// A part's lines elsewhere: one row, none of its lines.
						if (run.away) {
							const away = run.away;
							return props.awayRow?.(
								away,
								`away:${at}:${away.first.side}${away.first.line}`,
							);
						}
						const first = run.lines[0];
						const runKey = `${run.key ?? ""}:${oldKeyOf(first)}:${first?.newNo}`;
						const whole =
							run.key === undefined ? undefined : props.clusters.get(run.key);
						// The since view: every piece is marked as a cluster of its own,
						// one that owns no line of this snapshot on its own lines.
						const piece =
							props.pieces && first ? props.pieces.get(first) : undefined;
						// A part's run: a box of its own lines (partMark).
						// A since piece drawn whole keeps its own box, as on All.
						const here = piece ? undefined : run.here;
						const marked = piece
							? props.markOf?.(piece)
							: here
								? props.partMark?.(here)
								: undefined;
						// A layout cluster's segment (CAR-240): its box on its first,
						// marking its lines alone (layoutChanges), the rail on the rest.
						const lv = run.layout;
						const mark = props.layout?.mark;
						const marker: Marker | undefined =
							lv && mark
								? {
										toggle: () => mark(lv, "toggle"),
										crossOff: () => mark(lv, "crossOff"),
									}
								: marked?.marker;
						const heads = !lv || run.first;
						const cluster: ClusterView | undefined = lv
							? lv.view
							: props.pieces || here
								? marked?.cluster
								: whole;
						const entry =
							run.key === undefined ? undefined : props.kinds?.get(run.key);
						// Its chip: reverted or removed (a piece of its own, or a cluster's
						// piece of removals only).
						const sinceOnly = piece?.kind;
						// A cluster the review doesn't list still shows as unreviewed.
						const state = cluster
							? cluster.state
							: run.key === undefined
								? undefined
								: "unreviewed";
						// A gone cluster's lines (the compared patch set's): red until marked.
						const gone = entry?.kind === "gone" && state === "unreviewed";
						// Marked one piece at a time (full diff): each line its own state.
						// A layout segment's lines: each its own, from its own cluster.
						const lineState = (line: DiffLine | undefined) =>
							lv || here
								? whole && line
									? lineReviewedState(whole, line)
									: state
								: cluster &&
										!props.pieces &&
										line &&
										(cluster.reviewedLines || cluster.crossedLines)
									? lineReviewedState(cluster, line)
									: state;
						const kinds = heads
							? {
									// A piece of its own isn't its neighbour's: only gone says where it came from.
									entry:
										piece?.owns === null && entry?.kind !== "gone"
											? undefined
											: entry,
									carried: cluster?.carried,
									// The carried lines are the full diff's to show: the since
									// view never shows them.
									linesCarried: props.pieces
										? undefined
										: cluster?.linesCarried,
									sinceOnly,
									// Review artifacts' carried mark (the full view's clusters).
									inconclusive: props.pieces
										? undefined
										: inconclusiveOf(
												cluster,
												props.onInconclusive,
												props.readOnly,
											),
								}
							: {};
						const kindRow = (
							<KindRow
								columns={columns}
								state={state}
								gone={gone}
								{...kinds}
								from={props.from}
							/>
						);
						const { rows } = run;
						const rowProps = {
							shape,
							lang: props.lang,
							tabWidth: props.tabWidth,
							state,
							gone,
							landed: props.landed,
							threads,
							hunk: props.hunkId,
							orderOf,
							picker: props.picker,
							composers: props.composers,
							find: props.find,
							agent: props.agent,
							words,
							hidden,
							pendingWords: hunkMarks.pending,
							failedWords: hunkMarks.failed,
							groups,
						};
						/** Whether anything renders under a line's row (RowTail, BubbleRow, NoNewlineRow): its threads, the agent's, composers, no newline. */
						const tailed = (line?: RowLine) => {
							if (!line) return false;
							if (line.noNewline) return true;
							const keys = rowKeys(line);
							return keys.some(
								(k) =>
									threads?.placement.end.has(k) ||
									props.agent?.placement.end.has(k) ||
									(props.agent?.composersAt([k]).length ?? 0) > 0 ||
									(props.composers?.at([k]).length ?? 0) > 0,
							);
						};
						const rowTails = run.side
							? run.side.map((r) =>
									r.kind === "context"
										? tailed(r.line)
										: tailed(r.del) || tailed(r.add),
								)
							: rows.map((r) => tailed(rowLine(r)));
						// The seam (CAR-235): this run's first row right under the last
						// row of the run above, both the same colour (state and row
						// kind), with nothing between (a kind row, a thread, a cross-off
						// note, a collapsed whitespace cluster): a hairline says where
						// one cluster ends and the next starts.
						const collapsed = Boolean(
							state && ignoreWhitespace && cluster?.whitespaceOnly,
						);
						const tones = run.side
							? run.side.map((r) =>
									r.kind === "context"
										? null
										: toneOf(
												pairState(r, lineState, state),
												`${r.del ? r.del.kind : ""}/${r.add ? r.add.kind : ""}`,
												gone,
											),
								)
							: rows.map((r) =>
									toneOf(rowState(r, lineState, state), rowLine(r).kind, gone),
								);
						const top =
							collapsed || kindRowShows(kinds) ? null : (tones[0] ?? null);
						// No seam inside one layout cluster: it isn't where one ends.
						const sameLayout =
							lv !== undefined && lv.cluster.id === aboveLayout;
						const seam = top !== null && top === above && !sameLayout;
						aboveLayout = lv?.cluster.id ?? null;
						above =
							collapsed ||
							cluster?.state === "crossed-off" ||
							rowTails.at(-1) === true
								? null
								: (tones.at(-1) ?? null);
						const stack = props.stackOf(
							runKey,
							() =>
								rowTails.length >= STACK_ROWS &&
								!rowTails.slice(0, STACK_ROWS - 1).some(Boolean),
						);
						/** The run's rows, the cluster's controls on the first when given. */
						const runRows = (controls?: ReactNode) => (
							// Rows without controls here (a whitespace cluster's, under its
							// own row) don't stack.
							<StackControls.Provider value={controls ? stack : false}>
								{lineRows(controls)}
							</StackControls.Provider>
						);
						const lineRows = (controls?: ReactNode) =>
							run.side
								? run.side.map((r, i) => {
										const old =
											r.kind === "context" ? r.line.oldNo : oldKeyOf(r.del);
										const nu =
											r.kind === "context" ? r.line.newNo : r.add?.newNo;
										return (
											<PairRow
												key={`${r.kind}${old ?? ""}:${nu ?? ""}`}
												row={r}
												checkbox={i === 0 ? controls : undefined}
												{...rowProps}
												seam={i === 0 && seam}
												state={pairState(r, lineState, state)}
												rail={r.kind === "context" ? railOf(r.line) : undefined}
											/>
										);
									})
								: rows.map((r, i) => {
										const line = rowLine(r);
										// GitHub's place of the line the code cell stands for.
										const shown = r.kind === "line" ? r.line : (r.add ?? r.del);
										return (
											<LineRow
												key={`${line.kind}${line.kind === "ws" ? (line.oldNo ?? "") : oldKeyOf(line)}:${line.newNo ?? ""}`}
												line={line}
												order={shown ? orderOf(shown) : undefined}
												checkbox={i === 0 ? controls : undefined}
												{...rowProps}
												seam={i === 0 && seam}
												state={rowState(r, lineState, state)}
												rail={r.kind === "line" ? railOf(r.line) : undefined}
											/>
										);
									});
						const controls =
							cluster && heads ? props.checkbox(cluster, marker) : undefined;
						if (gone) {
							return (
								<tbody key={runKey} className="group" data-gone="">
									{kindRow}
									{runRows(controls)}
								</tbody>
							);
						}
						// Whitespace only: the server's flag (a git hunk's whitespace-only
						// run is a cluster of its own, CAR-156), the clusters progress
						// leaves out with the switch on; in the since view the piece's
						// (markOf: judged on the interdiff, CAR-218), as its counts are. A change cluster whose lines'
						// twins sit elsewhere (a context line, another hunk) shows its `~`
						// rows open: it still counts.
						if (state && ignoreWhitespace && cluster?.whitespaceOnly) {
							// A bubble, a pick, a landed-on line or the find's current hit
							// (once a step showed it: typing never changes the layout)
							// must never be hidden by the setting: the cluster stays open
							// while it has one. (Keys are pick keys too: side by side,
							// either side's cell picks.)
							const pinned = rows.some((r) => {
								const line = rowLine(r);
								const keys = rowKeys(line);
								return (
									keys.some(
										(k) =>
											threads?.placement.covered.has(k) ||
											threads?.placement.end.has(k) ||
											props.agent?.placement.end.has(k) ||
											(props.agent?.composersAt([k]).length ?? 0) > 0 ||
											props.picker?.keys.has(k),
									) ||
									landedPhase(props.landed, line) !== undefined ||
									landingOn(props.landingLine, line) ||
									(props.find?.shown === true &&
										landingOn(props.find.current, line))
								);
							});
							return (
								<WhitespaceCluster
									key={runKey}
									state={state}
									lines={
										lv ? run.lines.length : (cluster?.lines ?? run.lines.length)
									}
									layout={lv?.cluster.id}
									pinned={pinned}
									columns={columns}
									controls={controls}
									note={
										cluster &&
										heads && (
											<>
												{(entry?.kind === "reworked" ||
													entry?.kind === "new" ||
													cluster.carried) && (
													<KindChip
														kind={
															cluster.carried &&
															entry?.kind !== "reworked" &&
															entry?.kind !== "new"
																? "carried"
																: (entry?.kind as "reworked" | "new")
														}
														from={cluster.carried?.from ?? entry?.from}
														rule={cluster.carried?.rule}
													/>
												)}
												<CrossedOffNote
													cluster={cluster}
													id={props.noteId(cluster)}
												/>
											</>
										)
									}
								>
									{runRows()}
								</WhitespaceCluster>
							);
						}
						return (
							<tbody
								key={runKey}
								className={state ? "group" : undefined}
								data-layout={lv?.cluster.id}
							>
								{kindRow}
								{runRows(controls)}
								{heads && cluster?.state === "crossed-off" && (
									<tr>
										<Rail state={cluster.state} />
										<td colSpan={columns - 1} className="px-2 text-xs">
											<CrossedOffNote
												cluster={cluster}
												id={props.noteId(cluster)}
											/>
										</td>
									</tr>
								)}
							</tbody>
						);
					}),
				)}
		</>
	);
}

/** "12 lines in 2 ›": a part's lines elsewhere, what the row says. */
function elsewhereText(
	where: { chapter: string; lines: number },
	label?: (chapter: string) => { number?: string; title: string },
): { text: string; name: string } {
	const n = `${where.lines} ${where.lines === 1 ? "line" : "lines"}`;
	if (where.chapter === UNPLACED) {
		return { text: `${n} unplaced`, name: `${n} unplaced` };
	}
	const l = label?.(where.chapter);
	const short = l?.number ?? l?.title ?? "another chapter";
	const name = l
		? `${n} in chapter ${[l.number, l.title].filter(Boolean).join(", ")}`
		: `${n} in another chapter`;
	return { text: `${n} in ${short}`, name };
}

/**
 * A card that shows a part (CAR-537): one row per chapter that holds lines
 * here which the card doesn't draw (an elsewhere run, or a stretch of
 * hunks), spanning the columns in unified and side by side. Each is a
 * button that opens that chapter at its first line; Unplaced's in the
 * warning colour. A chapter's title is an agent's text: a text node.
 */
function ElsewhereRows(props: {
	where: { chapter: string; lines: number; first: RunStart }[];
	columns: number;
	label?: (chapter: string) => { number?: string; title: string };
	onChapter?: (chapter: string, first: RunStart) => void;
}) {
	return (
		<tbody data-testid="part-elsewhere" className="select-none">
			{props.where.map((w) => {
				const { text, name } = elsewhereText(w, props.label);
				const unplaced = w.chapter === UNPLACED;
				return (
					<tr key={w.chapter} data-chapter={w.chapter}>
						<td colSpan={props.columns} className="bg-hunk p-0">
							<button
								type="button"
								aria-label={name}
								title={name}
								onClick={() => props.onChapter?.(w.chapter, w.first)}
								className={`flex min-h-8 w-full items-center gap-1 px-2 text-left font-sans text-xs hover:underline pointer-coarse:min-h-10 ${unplaced ? "text-warn" : "text-muted"}`}
							>
								{unplaced && <AlertIcon size={12} aria-hidden />}
								<span>{text}</span>
								<span aria-hidden>›</span>
							</button>
						</td>
					</tr>
				);
			})}
		</tbody>
	);
}

/**
 * All with a split (CAR-537): above a cluster of a cut file where the
 * chapter changes, a chip per chapter its rows start: the chapter's number
 * and title, or Unplaced in the warning colour. Each opens that chapter's
 * page (`first`: its first line there). A title is an agent's: a text node.
 */
function RunChips(props: {
	where: { chapter: string; first: RunStart }[];
	columns: number;
	label?: (chapter: string) => { number?: string; title: string };
	onChapter?: (chapter: string, first: RunStart) => void;
}) {
	return (
		<tbody data-testid="chapter-run-chips" className="select-none">
			<tr>
				<td colSpan={props.columns} className="bg-hunk px-2 py-0.5">
					{/* Sticky at the diff's left edge and no wider than its visible
					    width (`--diff-w`, as Labelled): long lines scrolled sideways
					    never carry the chips off screen, and a long title truncates
					    at the screen's edge. */}
					<span className="sticky left-2 flex w-fit max-w-[calc(var(--diff-w,100vw)-1rem)] flex-wrap items-center gap-1">
						{props.where.map((w) => {
							const unplaced = w.chapter === UNPLACED;
							const l = unplaced ? undefined : props.label?.(w.chapter);
							const name = unplaced
								? "Unplaced"
								: l
									? [l.number ? `Chapter ${l.number}` : undefined, l.title]
											.filter(Boolean)
											.join(", ")
									: "Another chapter";
							return (
								<button
									key={w.chapter}
									type="button"
									data-testid="chapter-run-chip"
									data-chapter={w.chapter}
									aria-label={name}
									title={name}
									onClick={() => props.onChapter?.(w.chapter, w.first)}
									className={`flex h-6 max-w-full min-w-0 items-center gap-1 rounded-full border px-2 font-sans text-xs hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent pointer-coarse:h-10 pointer-coarse:min-w-10 ${unplaced ? "border-warn text-warn" : "border-line text-muted"}`}
								>
									{unplaced ? (
										<AlertIcon size={12} aria-hidden />
									) : (
										l?.number && (
											<span className="font-semibold tabular-nums">
												{l.number}
											</span>
										)
									)}
									<span className="truncate">
										{unplaced ? "Unplaced" : (l?.title ?? "Another chapter")}
									</span>
								</button>
							);
						})}
					</span>
				</td>
			</tr>
		</tbody>
	);
}

/**
 * A cluster that changes nothing but whitespace, collapsed to one row: its
 * rail and controls as on any cluster, and one disclosure button (a chevron
 * and "Whitespace only · N lines") that shows its rows (`children`) below
 * it. Collapsed each time it mounts (the file opens, or the setting turns
 * on); `pinned` keeps it open with the text alone, no button (the rows can't
 * go), for a thread or a landing on one of its lines, and opens it: once a
 * landing's highlight fades, the rows stay under the reviewer and the button
 * is back to collapse them.
 */
function WhitespaceCluster(props: {
	state: ClusterView["state"];
	lines: number;
	pinned: boolean;
	/** The table's column count: the row spans it. */
	columns: number;
	controls?: ReactNode;
	note?: ReactNode;
	/** The layout cluster it is a segment of (CAR-240). */
	layout?: string;
	children: ReactNode;
}) {
	const [open, setOpen] = useState(false);
	useEffect(() => {
		if (props.pinned) setOpen(true);
	}, [props.pinned]);
	const shown = open || props.pinned;
	// The rows are the tbody's other rows: what the button controls.
	const id = useId();
	const words = `Whitespace only · ${props.lines} ${props.lines === 1 ? "line" : "lines"}`;
	return (
		<tbody id={id} className="group" data-layout={props.layout}>
			<tr
				data-testid="ws-cluster"
				data-expanded={shown || undefined}
				data-reviewed={props.state === "reviewed" || undefined}
				className="bg-band"
			>
				<Rail state={props.state} />
				<ControlsCell>{props.controls}</ControlsCell>
				{/* Its words stay out of a selection dragged across the row. */}
				<td
					colSpan={props.columns - 2}
					className="px-2 font-sans text-xs select-none"
				>
					<span className="flex items-center gap-1">
						{props.pinned ? (
							<span className="text-muted">{words}</span>
						) : (
							// One disclosure button, chevron and words: its accessible
							// name is the visible text, `aria-expanded` the state.
							<Tooltip
								content={shown ? "Hide lines" : "Show lines"}
								describe={false}
							>
								{(trigger) => (
									<button
										type="button"
										{...trigger}
										aria-expanded={shown}
										aria-controls={id}
										onClick={() => setOpen(!shown)}
										className="group/ws -ml-1 flex h-5 items-center gap-1 rounded pr-1 text-faint hover:bg-pressed hover:text-ink focus-visible:outline-2 focus-visible:outline-accent pointer-coarse:-my-2.5 pointer-coarse:h-10"
									>
										<span className="flex h-5 w-5 items-center justify-center">
											{shown ? (
												<ChevronDownIcon size={12} aria-hidden />
											) : (
												<ChevronRightIcon size={12} aria-hidden />
											)}
										</span>
										<span className="text-muted group-hover/ws:text-ink">
											{words}
										</span>
									</button>
								)}
							</Tooltip>
						)}
						{props.note}
					</span>
				</td>
			</tr>
			{shown && props.children}
		</tbody>
	);
}

/** Kept here for the tests and views that read them with DiffBody. */
export { READ_ONLY_TIP, UNTICK_TO_CROSS };

/** The arrow keys: a step through the number buttons, or a side to go to. */
const ARROWS: Record<
	string,
	{ step: 1 | -1; side?: undefined } | { side: DiffSide; step?: undefined }
> = {
	ArrowDown: { step: 1 },
	ArrowUp: { step: -1 },
	ArrowLeft: { side: "LEFT" },
	ArrowRight: { side: "RIGHT" },
};

/** The column a number button is in. */
const sideOf = (b: Element): DiffSide =>
	b.closest("td")?.getAttribute("data-side") === "LEFT" ? "LEFT" : "RIGHT";

/**
 * Picking lines by their numbers: a click (or tap) picks the row, again
 * clears it (side by side, a context line's other number moves the pick
 * to its column instead); shift-click, or dragging down the numbers with a mouse,
 * extends from where the pick started; on touch a second tap extends. One
 * number button per code cell (a pair row has one per side), one of them
 * in the tab order (the last focused, else the first row's): Up/Down move
 * between them in the order shown (Shift extends), Enter or Space picks,
 * Escape (the selection bar) clears. A number picks the code cell on its
 * side of the row (side by side), else the row's one code cell (unified,
 * where a context row's old number picks its RIGHT line).
 *
 * Side by side, Up/Down stay in their column (the old numbers or the new
 * ones), past rows blank on that side, and Left/Right go to the other
 * number of the same row when it has one; Shift with any of them extends.
 * A context row's two numbers are both buttons for its one line.
 */
function usePicker(
	scroller: RefObject<HTMLDivElement | null>,
	path: string,
	firstHunk: DisplayHunk | undefined,
	view: View,
	ignoreWs: boolean,
): Picker {
	const picks = usePicks();
	const keys = useMemo(
		() =>
			new Set(picks?.path === path ? picks.lines.map((l) => pickKey(l)) : []),
		[picks, path],
	);
	// Side by side, the lines Split cluster would also take (CAR-240):
	// outlined, apart from the pick, so what the scissors make shows first.
	const split = useSplitPreview();
	const preview = useMemo(
		(): ReadonlySet<string> =>
			split?.path === path ? split.keys : new Set<string>(),
		[split, path],
	);
	// The last focused button's stop, with the view and Ignore whitespace
	// it was focused under: under others it may name no button (a context
	// row's left number side by side, a line of a whitespace-only cluster
	// that collapsed), so they start from the first row's.
	const shown = `${view} ${ignoreWs}`;
	const [focused, setFocused] = useState<{
		shown: string;
		stop: string;
	} | null>(null);
	const roving = focused?.shown === shown ? focused.stop : null;
	const first = firstHunk?.lines[0];
	const dragging = useRef(false);
	const pointer = useRef("");
	useEffect(() => {
		const up = () => {
			dragging.current = false;
		};
		window.addEventListener("pointerup", up);
		window.addEventListener("pointercancel", up);
		return () => {
			window.removeEventListener("pointerup", up);
			window.removeEventListener("pointercancel", up);
		};
	}, []);
	// The file's code cells top down, one per line and side: a context line
	// shown twice (side by side) is one pick.
	const cells = useCallback(() => codeCellsIn(scroller.current), [scroller]);
	const recordOf = tableRecords(useContext(TableContext));
	const targetOf = (el: Element) => {
		const row = el.closest("tr");
		const side = el.closest("td")?.getAttribute("data-side");
		const cell =
			row?.querySelector(`[${LINE_CELL}][data-side="${side}"]`) ??
			row?.querySelector(`[${LINE_CELL}]`);
		return cell ? cellLine(cell) : null;
	};
	// Side by side, picks with the number column their focus was picked
	// from (unified number cells name no side the line is shown on: a
	// removed line's blank new number picks it too).
	const withColumn = (next: Picks | null, column: Element) =>
		next && view === "side-by-side"
			? { ...next, column: sideOf(column) }
			: next;
	// The Table view picks whole rows (CAR-516): a number picks its row's
	// every line (a quoted cell's line breaks), a range widens to rows.
	const range = (anchor: PickedLine, focus: PickedLine) =>
		recordOf
			? pickRecords(cells(), anchor, focus, recordOf)
			: pickRange(cells(), anchor, focus);
	const pickTo = (t: CellLine, extend: boolean, column: Element) => {
		const cur = getPicks();
		const mine = cur?.path === t.path ? cur : null;
		if (
			!extend &&
			mine?.quiet &&
			mine.lines.some((l) => pickKey(l) === pickKey(t))
		) {
			// A link's pick: a click on it brings the bar, the pick kept.
			setPicks({ ...mine, quiet: undefined });
		} else if (extend && mine) {
			setPicks(withColumn(range(mine.anchor, picked(t)), column) ?? mine);
		} else if (mine && samePicks(mine, range(picked(t), picked(t)))) {
			// Its number again clears it; a context line's other number
			// (side by side) moves it to that column (none yet: its focus's).
			const moved = withColumn(mine, column);
			const was = mine.column ?? mine.focus.side;
			setPicks(!moved?.column || moved.column === was ? null : moved);
		} else {
			setPicks(withColumn(range(picked(t), picked(t)), column));
		}
		// Picked lines, not text: one or the other makes the span.
		window.getSelection()?.removeAllRanges();
	};
	return {
		keys,
		preview,
		roving:
			roving ??
			(first
				? stopOf(codeCellOf(first).side, pickKey(codeCellOf(first)))
				: null),
		onPointerDown: (e) => {
			pointer.current = e.pointerType;
			if (e.pointerType !== "mouse" || e.button !== 0) return;
			const t = targetOf(e.currentTarget);
			if (!t) return;
			// No text selection starts from the numbers.
			e.preventDefault();
			// The pressed number's own button, else (unified) its row's.
			const button = `button[data-pick="${CSS.escape(pickKey(t))}"]`;
			(
				e.currentTarget.querySelector<HTMLButtonElement>(button) ??
				e.currentTarget.closest("tr")?.querySelector<HTMLButtonElement>(button)
			)?.focus({ preventScroll: true });
			dragging.current = true;
			pickTo(t, e.shiftKey, e.currentTarget);
		},
		onPointerEnter: (e) => {
			if (!dragging.current || (e.buttons & 1) === 0) return;
			const t = targetOf(e.currentTarget);
			const cur = getPicks();
			if (!t || cur?.path !== t.path) return;
			setPicks(
				withColumn(range(cur.anchor, picked(t)), e.currentTarget) ?? cur,
			);
		},
		onClick: (e) => {
			const t = targetOf(e.currentTarget);
			if (!t) return;
			// The keyboard's Enter or Space on the number button.
			if (e.detail === 0) pickTo(t, e.shiftKey, e.currentTarget);
			// A tap: a second one extends (a mouse picked on pointer down).
			else if (pointer.current !== "mouse") {
				const cur = getPicks();
				pickTo(
					t,
					// A link's pick isn't the reader's to extend: a tap starts anew.
					cur?.path === t.path &&
						!cur.quiet &&
						pickKey(cur.anchor) !== pickKey(t),
					e.currentTarget,
				);
			}
		},
		onKeyDown: (e) => {
			const arrow = ARROWS[e.key];
			if (!arrow) return;
			const buttons = [
				...(scroller.current?.querySelectorAll<HTMLButtonElement>(
					"button[data-pick]",
				) ?? []),
			];
			const at = buttons.indexOf(e.currentTarget);
			let next: HTMLButtonElement | undefined;
			if (view !== "side-by-side") {
				if (arrow.side) return;
				next = buttons[at + arrow.step];
			} else if (arrow.side) {
				const row = e.currentTarget.closest("tr");
				next = buttons.find(
					(b) => b.closest("tr") === row && sideOf(b) === arrow.side,
				);
				if (next === e.currentTarget) return;
			} else {
				const col = sideOf(e.currentTarget);
				for (
					let i = at + arrow.step;
					i >= 0 && i < buttons.length;
					i += arrow.step
				) {
					const b = buttons[i] as HTMLButtonElement;
					if (sideOf(b) === col) {
						next = b;
						break;
					}
				}
			}
			if (!next) return;
			e.preventDefault();
			next.focus();
			if (!e.shiftKey) return;
			const from = targetOf(e.currentTarget);
			const to = targetOf(next);
			if (!from || !to) return;
			const cur = getPicks();
			const anchor = cur?.path === from.path ? cur.anchor : picked(from);
			setPicks(withColumn(range(anchor, picked(to)), next));
		},
		onFocus: (stop) => setFocused({ shown, stop }),
	};
}

/**
 * How the Table view picks (CAR-516): a line's whole row once the table is
 * parsed (none while it is: a changed row still both its lines); null
 * outside the Table view, where a number picks its line.
 */
function tableRecords(state: TableState | null): RecordOf | null {
	if (!state) return null;
	if (state.status !== "ready") return () => null;
	const { table } = state;
	return (l) => rowLines(table, l.side === "LEFT" ? "old" : "new", l.line);
}

/**
 * The key a thread's bubble opens under: its line's, or (in a hidden run)
 * the line it will end on, which the run's bubble opens.
 */
function focusKey<T extends Placeable>(
	placement: FilePlacement<T> | null | undefined,
	idOf: (t: T) => string,
	id: string,
): LineKey | undefined {
	if (!placement) return undefined;
	for (const [key, list] of placement.end) {
		if (list.some((t) => idOf(t) === id)) return key;
	}
	for (const [t, target] of placement.gapTargets) {
		if (idOf(t) === id) return target.key;
	}
	return undefined;
}
