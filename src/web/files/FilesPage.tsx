import { AlertIcon, InfoIcon } from "@primer/octicons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import {
	type CSSProperties,
	Fragment,
	type ReactNode,
	type RefObject,
	useCallback,
	useContext,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { type AgentThread, isSpanThread } from "../../shared/agent";
import { sinceMarkSides } from "../../shared/pieces";
import { openedOn } from "../../shared/rereview/openedOn";
import type {
	FileView,
	Progress,
	ReviewThread,
	ReviewView,
	SessionInfo,
	StateChange,
} from "../../shared/types";
import { AgentNotInComparison } from "../agent/AgentNotInComparison";
import {
	agentThreadsQuery,
	useAgentOn,
	useAgentPlacementsFor,
} from "../agent/api";
import { useChaptersAskPage } from "../agent/chaptersAsk";
import { ShowVersionProvider } from "../agent/commentOnGithub";
import {
	AgentPlacingProvider,
	agentOutside,
	agentPlacementIds,
	agentWaiting,
	shownAgentPlaceables,
	unjoinUnlisted,
} from "../agent/placeable";
import {
	comparisonView,
	SendViewProvider,
	usePublishSendView,
} from "../agent/threadAgent";
import {
	ApiError,
	hunksQuery,
	overviewQuery,
	placementsQuery,
	type RereviewTo,
	sessionQuery,
} from "../api";
import { FiligreeLabel } from "../brand/Filigree";
import { placeAsk, useAsk } from "../chapters/asks";
import { ChapterCard, cardSize, startsFolded } from "../chapters/ChapterCard";
import { CHIP_HEIGHT, CHIP_SLOT, ChapterChip } from "../chapters/ChapterChip";
import { ChapterFoot } from "../chapters/ChapterFoot";
import { ChapterList } from "../chapters/ChapterList";
import { ChapterOutline } from "../chapters/ChapterOutline";
import { FileChapterChips } from "../chapters/FileChapterChips";
import { MoveToChapter } from "../chapters/MoveToChapter";
import {
	type FilePart,
	nextUnread,
	pageSections,
	pageParts as partsOfPage,
	UNPLACED,
} from "../chapters/model";
import { MoveUndoToast } from "../chapters/moveUndo";
import { findChapter } from "../chapters/names";
import { pageCards } from "../chapters/pageCards";
import {
	afterFinish,
	afterSinceFinish,
	arrivalCard,
	footNext,
	pageProgress,
	partLeft,
	sinceCardsShown,
	sinceChapterLeftOut,
	sinceFootNext,
	sinceNextUnread,
	sinceOutlineSections,
	sincePartLeft,
} from "../chapters/pageView";
import type { RunStart } from "../chapters/partRuns";
import {
	ComparedFailed,
	Strip,
	sinceRows,
	sinceSectionLook,
} from "../chapters/Strip";
import { sinceCards } from "../chapters/sinceCards";
import type { SincePart } from "../chapters/sinceModel";
import { chaptersSince, useChapters } from "../chapters/useChapters";
import { usePage } from "../chapters/usePage";
import { UNDO_ARM_MS } from "../confirmArm";
import { usePublishUsedInSource } from "../glossary/usedIn/source";
import { MergeBlock } from "../merge/MergeBlock";
import { PresetBanner } from "../overview/PresetBanner";
import { LabeledIcon } from "../overview/parts";
import { useForgetPageScroll, usePageActive } from "../pageActive";
import { useReviewId } from "../reviewId";
import { SkeletonBar, Spinner } from "../Spinner";
import { parseSearch } from "../search";
import { useShortcut } from "../shortcuts";
import { FindSlot, useAppHeaderHeight, useHeight, visualTop } from "../sticky";
import { Tooltip } from "../Tooltip";
import { PeopleProvider } from "../threads/people";
import { useThreadWrites } from "../threads/threadWrites";
import { usePrefetchComments } from "../threads/useThreadComments";
import { useThreads } from "../threads/useThreads";
import { ErrorMessage } from "../ui";
import { useMedia, WIDE } from "../useMedia";
import { useShownError } from "../useShownError";
import { FilesVerdict } from "../verdict/FilesVerdict";
import {
	advanced,
	ignoreWhitespace,
	showInvisibles,
	sideBySide,
} from "../viewSettings";
import {
	type Address,
	AddressSync,
	addressOf,
	navToken,
	ownState,
	parseAddressSearch,
	sameAddress,
	withAddress,
} from "./address";
import { CodeGone, isCommitGone } from "./CodeGone";
import { CommitNotice, useCommitStanding } from "./CommitNotice";
import {
	type CardId,
	cardDomId,
	ONE_CARD_PER_FILE,
	type PageCards,
} from "./cards";
import {
	type Comparison,
	useComparison,
	useHeldPlacements,
	useViewedReview,
	type Viewing,
} from "./comparison";
import type { DiffThreads } from "./DiffBody";
import { FileDiff, GoneFile } from "./FileDiff";
import { FilesFab } from "./FilesFab";
import { FileTree, type SidebarTab } from "./FileTree";
import { fileLeft, nextFile } from "./fileFinish";
import { treeOrder } from "./fileOrder";
import { filesPrefetchOrder } from "./filesPrefetch";
import { FindBar } from "./find/FindBar";
import type { HitPos } from "./find/findInPr";
import { findState, useFindFloatShown } from "./find/findState";
import { hitSeen } from "./find/hitSeen";
import { useFind } from "./find/useFind";
import { foldsKey } from "./folderFold";
import { useHeadSure } from "./headSure";
import { LayoutToast } from "./LayoutToast";
import {
	type FilesSearch,
	type Landing,
	landingFile,
	landingOn,
	landingTarget,
	MISSING_HINT_MS,
	parseFilesSearch,
	sinceWaiting as sinceWaits,
} from "./landing";
import { setPicks, usePicks } from "./linePicks";
import { NotInComparison } from "./NotInComparison";
import { PatchsetGraph, PatchsetGraphLoading } from "./PatchsetGraph";
import { PresetStamp } from "./PresetStamp";
import { ProgressBar, WhitespaceLeftOut } from "./ProgressBar";
import { whenNotPressed } from "./press";
import { SelectionBar } from "./SelectionBar";
import {
	captureAnchor,
	focusedAnchor,
	restoreAnchor,
	type ScrollAnchor,
} from "./scrollAnchor";
import { sidebarKey, useSidebarState } from "./sidebarState";
import {
	countedFileUnits,
	countedUnits,
	eyesOf,
	fullDiffToRead,
	goneFiles,
	goneFileView,
	liveToRead,
	marksMore,
	nothingSince,
	shownToRead,
	sinceProgress,
	toReadClusters,
	toReadCount,
	unitsFile,
	unitsFinish,
	unitsOf,
} from "./since";
import { scrollPageTo } from "./smoothScroll";
import {
	type PlacementInfo,
	PlacementProvider,
	usePlacementMap,
} from "./ThreadFate";
import { ShowResolvedToggle, ThreadsPanel, threadsCount } from "./ThreadsPanel";
import { TreeColumn } from "./TreeResizer";
import { threadFocus } from "./threadFocus";
import {
	endMoveMode,
	MoveBar,
	MoveWritesProvider,
	movesOf,
	moveTargetOf,
	useMoveWritesHost,
} from "./threadMove";
import {
	earlierPending,
	outsideThreads,
	shownThread,
	shownThreads,
} from "./threadPlacement";
import {
	agentRows,
	type FocusWorld,
	focusPlan,
	githubRows,
	listedConversations,
	type PanelRow,
	panelOrder,
	placeOf,
	type RowPlace,
	stepRow,
} from "./threadRows";
import { useSince } from "./useSince";

const NO_THREADS: ReviewThread[] = [];
const NO_AGENT_THREADS: AgentThread[] = [];

import { isArtifactIndex } from "../../shared/artifacts";
import {
	addProgress,
	countedProgress,
	reviewProgress,
} from "../../shared/progress";
import { requestConversationOpen } from "../agent/conversationLinks";
import {
	ArtifactIcons,
	ArtifactOutdatedNotes,
	InconclusiveCount,
} from "../artifacts/ArtifactIcons";
import { ARTIFACTS_SOURCE } from "../artifacts/artifactsSync";
import { GithubStatus, githubHasNews } from "../artifacts/GithubStatus";
import { UploadButton } from "../artifacts/UploadButton";
import {
	ARTIFACTS_FOLDER,
	artifactSectionsShown,
	useArtifactFiles,
} from "../artifacts/useArtifactFiles";
import { SkullGlyph } from "../brand/Calavera";
import { ReviewSourceProvider } from "./source";
import { type Unit, useUnit } from "./unit";
import { STALE_MESSAGE, useReviewView, useSyncStale } from "./useSetStates";
import { useViewShortcuts } from "./viewShortcuts";

/** The card that shows a hit: its line's, or the file's first for a path. */
const cardOfHit = (cards: PageCards, h: HitPos) =>
	h.side === "path" || h.side === "oldPath"
		? cards.cardFor(h.index)
		: cards.cardFor(h.index, h.side, h.line);

/**
 * The file tree on narrow screens: a modal sheet over the diffs, closed by
 * picking a file, the close button, the backdrop or Escape.
 */
function FilesSheet(props: {
	open: boolean;
	onClose: () => void;
	children: ReactNode;
}) {
	const dialog = useRef<HTMLDialogElement>(null);
	useEffect(() => {
		const d = dialog.current;
		if (!d) return;
		if (props.open && !d.open) {
			if (typeof d.showModal === "function") d.showModal();
			else d.setAttribute("open", "");
		} else if (!props.open && d.open) {
			if (typeof d.close === "function") d.close();
			else d.removeAttribute("open");
		}
	}, [props.open]);
	// The page behind the sheet doesn't scroll while it's open.
	useEffect(() => {
		if (!props.open) return;
		const root = document.documentElement;
		const before = root.style.overflow;
		root.style.overflow = "hidden";
		return () => {
			root.style.overflow = before;
		};
	}, [props.open]);
	return (
		<dialog
			ref={dialog}
			aria-labelledby="files-sheet-title"
			onClose={props.onClose}
			onClick={(event) => {
				// A click on the backdrop lands on the dialog itself.
				if (event.target === dialog.current) props.onClose();
			}}
			onKeyDown={(event) => {
				if (event.key === "Escape") props.onClose();
			}}
			className="m-0 mt-auto h-[85dvh] max-h-none w-full max-w-none overflow-hidden rounded-t-2xl border-t border-edge bg-surface p-0 text-ink shadow-sheet backdrop:bg-canvas/70 backdrop:backdrop-blur-[2px]"
		>
			<div className="flex h-full flex-col">
				<div className="flex items-center justify-between border-b border-line px-4 py-1">
					<h2
						id="files-sheet-title"
						className="min-w-0 flex-1 text-xs font-semibold tracking-[0.18em] text-label uppercase"
					>
						<FiligreeLabel label="Files" />
					</h2>
					<button
						type="button"
						onClick={props.onClose}
						className="h-10 rounded-md px-3 text-sm font-medium hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
					>
						Close
					</button>
				</div>
				<div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2 [--tree-bg:var(--color-surface)]">
					{props.children}
				</div>
			</div>
		</dialog>
	);
}

/**
 * Tracks the file in view: the first file section (in page order) crossing the band just
 * below the sticky app header and progress bar (`top` px tall together),
 * lower by the visual viewport's pan (visualTop).
 * Not while the page is hidden (`active` false): nothing is in view then,
 * and the file in view when it shows again is the one it was left on.
 * A new `top` alone (the sticky stack growing or shrinking: the find bar
 * opening or closing, a bar wrapping) holds the file in view until the page
 * next scrolls, which picks it afresh.
 * What it reports of a section is `keyOf`'s: the page's, its card
 * (`data-card`); without one, its file's index. A section it answers
 * undefined for is skipped. `keyOf` is read when the observer is made, not
 * as one of the effect's dependencies, so it must be the same function on
 * every render: a stable, module-level one (a new one would go unseen
 * until `sections`, the band or `active` change).
 */
export function useCurrentFile(
	container: RefObject<HTMLElement | null>,
	sections: string,
	top: number,
	active: boolean,
): readonly [number | null, (key: number | null) => void];
export function useCurrentFile<K>(
	container: RefObject<HTMLElement | null>,
	sections: string,
	top: number,
	active: boolean,
	keyOf: (section: HTMLElement) => K | undefined,
): readonly [K | null, (key: K | null) => void];
export function useCurrentFile<K>(
	container: RefObject<HTMLElement | null>,
	sections: string,
	top: number,
	active: boolean,
	keyOf?: (section: HTMLElement) => K | undefined,
): readonly [K | number | null, (key: K | number | null) => void] {
	const read = keyOf ?? fileIndexOf;
	const [current, setCurrent] = useState<K | number | null>(null);
	// The visual viewport's pan (iOS's keyboard): the stack sits that lower.
	const pan = visualTop.use();
	const band = top + pan;
	// What the observer was last made for: a new one made for a new `top`
	// only takes its first report as the files in the band, not as a move.
	const last = useRef({ sections, top, pan, active });
	// Held since the settling report, at this scroll: the next scroll
	// (another scrollY) picks the file afresh, crossing or not. A file set
	// from outside (a pick, a Find step) ends the hold.
	const heldAt = useRef<number | null>(null);
	// `sections` changes when the rendered file sections do: observe the new ones.
	// biome-ignore lint/correctness/useExhaustiveDependencies: see above.
	useEffect(() => {
		const was = last.current;
		last.current = { sections, top, pan, active };
		const root = container.current;
		if (!active || !root || typeof IntersectionObserver === "undefined") {
			return;
		}
		// Only the stack's height changed: a layout change, not a move.
		let settle =
			was.active &&
			was.sections === sections &&
			was.pan === pan &&
			was.top !== top;
		const visible = new Set<K | number>();
		// The first in the page's order (fileOrder), not the lowest index.
		const firstVisible = () => {
			for (const el of root.querySelectorAll<HTMLElement>(
				"[data-file-index]",
			)) {
				const key = read(el);
				if (key !== undefined && visible.has(key)) return key;
			}
			return undefined;
		};
		heldAt.current = null;
		const onScroll = () => {
			if (heldAt.current === null || window.scrollY === heldAt.current) return;
			heldAt.current = null;
			const first = firstVisible();
			if (first !== undefined) setCurrent(first);
		};
		window.addEventListener("scroll", onScroll, { passive: true });
		const observer = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					const key = read(entry.target as HTMLElement);
					if (key === undefined) continue;
					if (entry.isIntersecting) visible.add(key);
					else visible.delete(key);
				}
				const first = firstVisible();
				// The first report (every file, as observing starts) after a
				// layout change keeps the file in view; later ones follow moves.
				const settling = settle;
				settle = false;
				heldAt.current = settling ? window.scrollY : null;
				if (first === undefined) return;
				if (settling) setCurrent((now) => now ?? first);
				else setCurrent(first);
			},
			{
				// The top 40% of what is left under the sticky stack: a taller
				// header above the bar (the patch set graph at the top of the
				// page) never leaves the first file out of the band on load.
				rootMargin: `-${Math.round(band) + 1}px 0px -${Math.round(
					(window.innerHeight - band) * 0.6,
				)}px 0px`,
			},
		);
		for (const section of root.querySelectorAll("[data-file-index]")) {
			observer.observe(section);
		}
		return () => {
			observer.disconnect();
			window.removeEventListener("scroll", onScroll);
			heldAt.current = null;
		};
	}, [container, sections, band, active]);
	const set = useCallback((key: K | number | null) => {
		heldAt.current = null;
		setCurrent(key);
	}, []);
	return [current, set] as const;
}

/**
 * The PR's review threads for the diff: the furthest stage in (the summary
 * places them; later stages add the code suggestions are drawn against),
 * with the read they come from and the head being viewed, each where the
 * tracer placed it in the viewed snapshot (`to`; shownThreads), those
 * outside the comparison apart. After a Refresh the previous read's stay
 * until the new one's land (useThreads). Also when Files changed is the
 * first page. `failed`: no threads could be read.
 */
function useDiffThreads(
	viewedHead: string | undefined,
	to: RereviewTo | null,
	latest: number | null,
	/** Threads published from then on (ms) are left out (an earlier patch set). */
	until: number | null,
	/**
	 * The since view: its compared patch set's head, whose threads not
	 * placed yet show on their removed rows (CAR-233).
	 */
	earlierHead?: string,
): {
	threads: DiffThreads | undefined;
	/** Every thread of the read, on this head or not (people's tints). */
	all: ReviewThread[] | undefined;
	/**
	 * The read's threads this view lists, wherever they show: those
	 * deleted here and (on an earlier patch set) those published after it
	 * left out.
	 */
	listed: ReviewThread[] | undefined;
	failed: Error | null;
	/**
	 * The summaries are in but a later stage failed: the threads not yet
	 * read (`loaded` false) won't be.
	 */
	contentFailed: boolean;
	/** Still on their way: nothing failed and none are in yet. */
	loading: boolean;
	/** The threads whose file is not in the comparison (the trailing group). */
	outside: ReturnType<typeof outsideThreads>;
	/**
	 * The placements couldn't be computed: the threads not shown where they
	 * were made (resolved ones too), listed so none goes missing; null
	 * otherwise.
	 */
	unplacedOnError: ReviewThread[] | null;
	/** What the cards and lists know of the placements (PlacementProvider). */
	placement: PlacementInfo;
} {
	const overview = useQuery(overviewQuery);
	const session = useQuery(sessionQuery);
	const { view, readId, error } = useThreads(overview.data?.readId);
	const snapshotHead = viewedHead ?? session.data?.snapshotHead;
	// A thread whose last comment was deleted here: its bubble goes at once.
	const { gone } = useThreadWrites();
	const asked = readId !== undefined && to !== null;
	// Only an answer, an error, or (after a failure) a retry under way
	// re-render the page: a "still pending" reply and the polls behind it
	// change nothing it shows (the spinners come from `asked` alone), and a
	// render of every file at those moments, under load, can hold the main
	// thread for a landing's whole highlight.
	const failedBefore = useRef(false);
	const placed = useQuery({
		...placementsQuery(readId ?? "", to ?? { patchset: 1 }),
		enabled: asked,
		select: (d) => ("pending" in d ? undefined : d),
		notifyOnChangeProps: () =>
			failedBefore.current
				? ["data", "error", "isFetching"]
				: ["data", "error"],
	});
	const served = asked && placed.data ? placed.data : null;
	// A read gone (410) reads the overview again and the placements follow
	// the new read: still on their way, failed only if that re-read fails
	// (CAR-446).
	const placedError = useShownError(placed.error, readId);
	// A failure stays until an answer lands: a Retry (whose refetch clears
	// the query's error, then may poll a pending job) keeps the list, with a
	// spinner in its slot, rather than dropping it for a plain pending state.
	const placingKey = asked ? JSON.stringify([readId, to]) : "";
	const [lastFailure, setLastFailure] = useState<{
		key: string;
		error: Error;
	} | null>(null);
	// Never the threads leaving and coming back while a patch set started
	// on the viewed head is placed again (CAR-208).
	const answer = useHeldPlacements(
		served,
		asked && !placedError && lastFailure?.key !== placingKey,
		readId,
		to && "patchset" in to ? { kind: "patchset", number: to.patchset } : null,
		to && "patchset" in to
			? session.data?.patchsets.find((p) => p.number === to.patchset)?.revision
			: undefined,
	);
	const placements = usePlacementMap(answer);
	const moves = useMemo(() => movesOf(answer), [answer]);
	const visible = useMemo(
		() =>
			view
				? gone.size > 0 || until !== null
					? view.threads.filter(
							(t) =>
								!gone.has(t.id) &&
								(until === null || Date.parse(t.createdAt) < until),
						)
					: view.threads
				: undefined,
		[view, gone, until],
	);
	const threads = useMemo(
		() =>
			readId && visible && snapshotHead
				? {
						readId,
						snapshotHead,
						threads: shownThreads(visible, snapshotHead, placements, moves),
						placements,
						earlierPending: earlierPending(
							visible,
							snapshotHead,
							placements,
							earlierHead,
							moves,
						),
					}
				: undefined,
		[readId, visible, snapshotHead, placements, moves, earlierHead],
	);
	const outside = useMemo(
		() => (visible ? outsideThreads(visible, placements) : []),
		[visible, placements],
	);
	// The reviewer's Retry is under way (the asks the page makes by itself
	// after a failure, CAR-271, show no spinner: the failure stays shown).
	const [retryAsked, setRetryAsked] = useState(false);
	useEffect(() => {
		if (placedError) setLastFailure({ key: placingKey, error: placedError });
		else if (served !== null) setLastFailure(null);
		if (placedError || served !== null) setRetryAsked(false);
	}, [placedError, served, placingKey]);
	const failedPlacing =
		asked && answer === null
			? (placedError ??
				(lastFailure?.key === placingKey ? lastFailure.error : null))
			: null;
	failedBefore.current = failedPlacing !== null;
	const retryingPlacing =
		failedPlacing !== null &&
		retryAsked &&
		(placed.isFetching || placedError === null);
	const unplacedOnError = useMemo(
		() =>
			failedPlacing && visible && snapshotHead
				? visible.filter(
						(t) =>
							t.unavailable !== "deleted" &&
							shownThread(t, snapshotHead, null) === null,
					)
				: null,
		[failedPlacing, visible, snapshotHead],
	);
	const { refetch: refetchPlacements } = placed;
	const patchsets = session.data?.patchsets;
	const placement = useMemo<PlacementInfo>(
		() => ({
			placements,
			// A failure stays shown while the page asks again by itself.
			pending: asked && answer === null && failedPlacing === null,
			error: failedPlacing,
			// A partial answer kept while asking again failed (CAR-8).
			stalled: answer !== null ? (placedError ?? null) : null,
			retry: () => {
				setRetryAsked(true);
				void refetchPlacements();
			},
			retrying: retryingPlacing,
			readId: readId ?? null,
			to,
			moves,
			moveTo: moveTargetOf(to, answer, latest),
			viewedHead: snapshotHead ?? null,
			openedOn: (t) => openedOn(t.createdAt, patchsets ?? []),
		}),
		[
			placements,
			moves,
			snapshotHead,
			asked,
			answer,
			placedError,
			retryingPlacing,
			failedPlacing,
			refetchPlacements,
			readId,
			to,
			latest,
			patchsets,
		],
	);
	// No overview or session, no threads: that's their failure too. Only
	// with nothing kept: a refetch failing over a kept one (a Refresh)
	// leaves its threads loading.
	const failed = view
		? null
		: (error ??
			(overview.data ? null : overview.error) ??
			(session.data ? null : session.error) ??
			null);
	return {
		threads,
		all: view?.threads,
		listed: visible,
		failed,
		contentFailed: view !== undefined && error !== null,
		loading: !threads && !failed,
		outside,
		unplacedOnError,
		placement,
	};
}

/**
 * The page's frame while the diff loads (principle 8): the progress bar's
 * row with a spinner, and file cards' headers, never "no files" or 0%.
 */
function FilesSkeleton(props: { first: boolean }) {
	return (
		// On the page's first load a screen tall (as App's main while the PR
		// loads, CAR-549): what is under the page waits below the fold, never
		// jumps down (CAR-600). Not on a later comparison's: the reader's
		// scroll stays where it was.
		<div
			data-testid="files-loading"
			aria-busy="true"
			className={`space-y-3 ${props.first ? "min-h-svh" : ""}`}
		>
			<div className="flex min-h-10 items-center gap-3 border-b border-line py-2">
				<Spinner label="Loading the diff" />
				<SkeletonBar className="flex-1" />
			</div>
			{["w-1/2", "w-2/3", "w-2/5"].map((w) => (
				<div
					key={w}
					aria-hidden
					className="flex min-h-12 items-center rounded-lg border border-line bg-surface px-3"
				>
					<SkeletonBar className={w} />
				</div>
			))}
		</div>
	);
}

/**
 * The files list's frame under the bar while the review's artifacts load
 * (CAR-600): file cards' headers, a screen tall, never "no files".
 */
function FilesListLoading() {
	return (
		<div
			data-testid="files-list-loading"
			aria-busy="true"
			className="mt-4 min-h-svh space-y-3"
		>
			{["w-1/2", "w-2/3", "w-2/5"].map((w, i) => (
				<div
					key={w}
					className="flex min-h-12 items-center gap-3 rounded-lg border border-line bg-surface px-3"
				>
					{i === 0 && <Spinner label="Loading review artifacts" size={14} />}
					<SkeletonBar className={w} />
				</div>
			))}
		</div>
	);
}

/** A file section's index (`data-file-index`). */
const fileIndexOf = (section: HTMLElement) => Number(section.dataset.fileIndex);

/** A card's section's card (`data-card`); undefined on a section without one. */
const cardOf = (section: HTMLElement): CardId | undefined => {
	const card = section.dataset.card;
	return card === undefined ? undefined : (card as CardId);
};

const sectionOf = (card: CardId) => document.getElementById(cardDomId(card));

const headerOf = (card: CardId) =>
	sectionOf(card)?.querySelector<HTMLElement>(":scope > header") ?? null;

/** At most this long after a move-on, the file it opened takes marks again. */
const MOVE_ON_MAX_MS = 10_000;

/** The gap kept above the verdict a finished review scrolls to. */
const VERDICT_GAP = 12;

/**
 * What a move-on shows (`FilesPage`'s `finished`): the file it opened (or
 * the verdict) rises into place, quickly; none with reduced motion.
 * Resolves once it is in place.
 */
export const ARRIVE_MS = 200;
async function arrive(el: HTMLElement): Promise<void> {
	if (
		typeof el.animate !== "function" ||
		(typeof window.matchMedia === "function" &&
			window.matchMedia("(prefers-reduced-motion: reduce)").matches)
	) {
		return;
	}
	el.dataset.arriving = "";
	const animation = el.animate(
		[
			{ opacity: 0.3, transform: "translateY(2.5rem)" },
			{ opacity: 1, transform: "none" },
		],
		{ duration: ARRIVE_MS, easing: "ease-out" },
	);
	await animation.finished.catch(() => {});
	delete el.dataset.arriving;
}

/** How long "<path> isn't in this diff" stays (landing.ts, which the chapters' "gone" shares). */
export { MISSING_HINT_MS };

/** The same target object while its value is the same (memos keyed on it hold). */
function useStableTo(to: RereviewTo | null): RereviewTo | null {
	const key = to ? JSON.stringify(to) : "";
	// biome-ignore lint/correctness/useExhaustiveDependencies: by value.
	return useMemo(() => to, [key]);
}

/**
 * An earlier patch set shows the threads published before the next one
 * started (ms); null: every thread.
 */
function threadsUntil(
	comparison: Comparison,
	session: SessionInfo | undefined,
): number | null {
	const { viewing } = comparison;
	if (viewing?.kind !== "patchset" || !session) return null;
	return (
		session.patchsets.find((p) => p.number > viewing.number)?.startedAt ?? null
	);
}

/** What the threads are placed into: the viewed patch set or head. */
function placementsTo(
	comparison: Comparison,
	session: SessionInfo | undefined,
): RereviewTo | null {
	const { viewing } = comparison;
	// A pinned head is the PR as of that commit: its own threads only.
	if (!viewing || !session || session.pinnedHead) return null;
	return viewing.kind === "patchset"
		? { patchset: viewing.number }
		: { head: viewing.oid };
}

/**
 * The viewed patch set's number (CAR-538, "PS3 removed its lines"): a
 * head that is no patch set yet is the next one.
 */
function viewedNumber(
	viewing: Comparison["viewing"],
	session: SessionInfo | undefined,
): number {
	const patchsets = session?.patchsets ?? [];
	if (viewing?.kind === "patchset") return viewing.number;
	const oid = viewing?.kind === "head" ? viewing.oid : undefined;
	const named = patchsets.find((p) => p.head === oid);
	return named?.number ?? (patchsets.at(-1)?.number ?? 0) + 1;
}

/** The commit the comparison views: a patch set's head, or the head itself. */
function viewedHeadOf(
	comparison: Comparison,
	session: SessionInfo | undefined,
): string | undefined {
	const { viewing } = comparison;
	if (!viewing || !session) return undefined;
	if (viewing.kind === "head") return viewing.oid;
	return session.patchsets.find((p) => p.number === viewing.number)?.head;
}

/** The viewed patch set's snapshot id; none for a viewed head. */
function viewedRevisionOf(
	comparison: Comparison,
	session: SessionInfo | undefined,
): string | undefined {
	const { viewing } = comparison;
	if (viewing?.kind !== "patchset") return undefined;
	return session?.patchsets.find((p) => p.number === viewing.number)?.revision;
}

/** A router location, as far as a landing reads it. */
interface NavLocation {
	state: unknown;
	pathname: string;
	searchStr: string;
}

/**
 * The router's latest navigation: "own" for any of the page's own writes
 * (one value: they neither land nor re-render the page), else the
 * navigation's key with its location, so a landing reads the very
 * location its token came from, even once the page's own writes (a
 * comparison's rewrite) have replaced it.
 */
function latestNavigation(s: { location: NavLocation }): string {
	const at = s.location;
	const token = navToken(at.state);
	return token === "own"
		? "own"
		: JSON.stringify([token, at.pathname, at.searchStr]);
}

/** The location of a navigation token (latestNavigation's). */
function navigationAt(
	navigation: string,
	router: { state: { location: NavLocation } },
): Pick<NavLocation, "pathname" | "searchStr"> {
	if (navigation !== "own") {
		const [, pathname, searchStr] = JSON.parse(navigation) as string[];
		return { pathname: pathname ?? "", searchStr: searchStr ?? "" };
	}
	return router.state.location;
}

/**
 * Keeps the address on the file opened and the lines picked
 * (address.ts), from the navigation last landed (`landed`; none before
 * the first). Its own component: a pick re-renders it alone, and its
 * writes (marked as the page's own) re-render nothing of the page.
 */
function FilesAddress(props: {
	active: boolean;
	/** The navigation last landed (0: none yet). */
	landed: number;
	/** A navigation waits to land: the address is the link's till then. */
	holding: boolean;
	/** Bumped on Back or Forward onto one of the page's own entries. */
	returned: number;
	/** The navigation the page last saw (latestNavigation's). */
	seenNav: string | null;
	/** The sync and the navigation it started from, the page's. */
	state: { sync: { current: AddressSync }; from: { current: number } };
	current: string | undefined;
}) {
	const { active, landed, holding, returned, seenNav, current } = props;
	const picks = usePicks();
	const router = useRouter();
	const navigate = useNavigate();
	const id = useReviewId();
	// The page's (kept across this component's remounts while the files
	// reload: a pick cleared meanwhile is still written).
	const { sync, from } = props.state;
	const write = useCallback(
		(next: Address) =>
			void navigate({
				to: "/r/$id/files",
				params: { id },
				search: (prev: FilesSearch) => withAddress(prev, next),
				replace: true,
				resetScroll: false,
				state: ownState(),
			}),
		[navigate, id],
	);
	// What the router resolved last: a navigation not yet resolved, or
	// resolved and not yet seen by the page (a link about to land), is
	// never written over.
	const latest = useRouterState({ select: latestNavigation });
	// Each resolution (own writes too) runs the sync again: one skipped
	// while its navigation resolved is written then.
	const resolvedHref = useRouterState({
		select: (s) => s.resolvedLocation?.href,
	});
	/** The address now, on the files route, once settled; null otherwise. */
	const here = useCallback(() => {
		const at = router.latestLocation;
		if (at.pathname.replace(/\/$/, "") !== `/r/${id}/files`) return null;
		if (at.href !== resolvedHref) return null;
		if (latest !== "own" && latest !== seenNav) return null;
		return parseAddressSearch(at.search);
	}, [router, id, latest, resolvedHref, seenNav]);
	useEffect(() => {
		if (!active || landed === 0 || holding) return;
		const input = { current, picks };
		const now = here();
		if (!now) return;
		let next: Address | null;
		if (from.current !== landed) {
			// Landed: the address is the link's until the reader moves on
			// (its line is picked once it shows), unless it names no file
			// (the tab, a bare link).
			from.current = landed;
			next = sync.current.reset(input);
			if (now.path !== undefined) return;
		} else next = sync.current.next(input);
		if (!next || sameAddress(next, now)) return;
		write(next);
	}, [active, landed, holding, current, picks, here, write, sync, from]);
	// Back or Forward onto an entry the page wrote earlier: it doesn't land
	// (Back stays as it was), but it names what the page shows now.
	useEffect(() => {
		if (returned === 0 || !active || holding || from.current === 0) return;
		const now = here();
		const shown = sync.current.now();
		if (now && shown && !sameAddress(shown, now)) write(shown);
	}, [returned, active, holding, here, write, sync, from]);
	return null;
}

/**
 * The current review's Files page, from an earlier review's (CAR-334): the
 * URL's other params kept (the access key), never its comparison, which
 * names patch sets of the earlier review.
 */
export function currentReviewHref(id: string): string {
	const params = new URLSearchParams(window.location.search);
	params.delete("ps");
	params.delete("from");
	const search = params.toString();
	return `/r/${id}/files${search ? `?${search}` : ""}`;
}

export function FilesPage() {
	/**
	 * A move on's smooth scroll still under way (smoothScroll.ts): any newer
	 * step of the reviewer's (an open or close, a pick, a find step, a
	 * thread jump, a link, another comparison, leaving the page) stops it,
	 * or its frames would carry the page off where that step put it
	 * (CAR-465).
	 */
	const moveScroll = useRef<AbortController | null>(null);
	const stopMoveScroll = useCallback(() => {
		moveScroll.current?.abort();
		moveScroll.current = null;
	}, []);
	// The comparison (the graph's markers): which review to show.
	const sessionRead = useQuery(sessionQuery);
	const session = sessionRead.data;
	const comparison = useComparison(session);
	// Another comparison numbers its lines otherwise: a pick (and with it
	// the address's line) doesn't carry over, nor a landing.
	const compared = comparison.viewing
		? JSON.stringify([comparison.target, comparison.base])
		: "";
	const lastCompared = useRef(compared);
	useEffect(() => {
		const was = lastCompared.current;
		lastCompared.current = compared;
		if (!was || !compared || was === compared) return;
		setPicks(null);
		// A landing shown is the old comparison's: its files' diffs, shown
		// anew, don't replay it (a link's own switch lands after this).
		setLanding(null);
	}, [compared]);
	// Comment on an agent conversation asked on another version moves
	// the viewed dot there, and opens the conversation's file once that
	// comparison's files are in, so its composer shows (one stable
	// function: the cards' context).
	const comparisonNow = useRef(comparison);
	comparisonNow.current = comparison;
	const revisionNow = useRef<string | undefined>(undefined);
	const [openOnArrival, setOpenOnArrival] = useState<{
		path: string;
		from: string | undefined;
	} | null>(null);
	const showVersion = useCallback(
		(v: Viewing, path: string) => {
			stopMoveScroll();
			setOpenOnArrival({ path, from: revisionNow.current });
			comparisonNow.current.setViewing(v);
		},
		[stopMoveScroll],
	);
	// The reviewer's intended states over the server's (useSetStates).
	const { review, raw: served, pending } = useReviewView(comparison.target);
	// Never another patch set's review under this one's name (CAR-194).
	const servedRaw = useViewedReview(
		served,
		review.isFetching,
		comparison.viewing,
		viewedRevisionOf(comparison, session),
	);
	// The engine's answer for the comparison: the since view's chips and
	// hunks, the provisional carries over a viewed head (under the
	// reviewer's pending states, shownView).
	const sinceView = useSince(comparison, session, servedRaw, pending);
	// A viewed head (no patch set yet) whose engine answer isn't in, on its
	// way or failed so far (asked again by its poll): the review shown has
	// none of its carries, so a mark computed on it would drop them once
	// its first mark starts the patch set with them (CAR-488). A patch
	// set's own review holds its carries: no wait there.
	const carriesWait: "pending" | "failed" | undefined =
		comparison.viewing?.kind === "head" &&
		sinceView.asked &&
		sinceView.answer === null
			? sinceView.error
				? "failed"
				: "pending"
			: undefined;
	const data = sinceView.shown;
	// A commit viewed: whether it is the PR's, and has a newer push after it.
	const commit = useCommitStanding(data);
	revisionNow.current = data?.revision;
	// Whether a review was ever shown here: only the first load's frame is
	// a screen tall (FilesSkeleton).
	const shownOnce = useRef(false);
	if (data) shownOnce.current = true;
	// The review's artifacts (CAR-438; the owner, 2026-12-09): files of
	// this page, first, under a Review Artifacts pseudo-folder, counted in
	// its one bar. Their since view is on the comparison's patch set too.
	// The artifacts are the session's snapshot's: their since view only
	// from a patch set before it (a head viewed before its patch set
	// starts shows them in full, never fewer lines to read).
	const artSince =
		sinceView.since !== null && sinceView.since !== session?.patchset
			? sinceView.since
			: null;
	const artifacts = useArtifactFiles(artSince);
	// The list keeps the artifacts' place (they go first) until they load,
	// only for a review the review's answer says has some: one without any
	// never waits for their read (CAR-600).
	const artifactsWait = !artifacts.answered && servedRaw?.hasArtifacts === true;
	const artView = artifacts.view;
	const artRevision = artView?.revision;
	const artFiles = useMemo(() => treeOrder(artifacts.files), [artifacts.files]);
	// The Review Artifacts section (and the Files title after it): with
	// artifacts, or under Advanced, where Upload is; else a files list only.
	const advancedOn = advanced.use();
	const artSections = artifactSectionsShown({
		count: artFiles.length,
		pending: false,
		failed: artifacts.error !== null,
		advanced: advancedOn,
		github: githubHasNews(artifacts.github),
	});
	// What is open is named by its own snapshot: the PR's files by the
	// review's, an artifact by the artifacts'. A new one of either closes
	// only its own files (a mark starting a patch set renews the artifacts'
	// alone, and must leave the PR's file open).
	// The page's cards (cards.ts): a file index becomes a card only
	// through `cards.cardFor`, a card its file only through `cards.fileOf`.
	const keyOf = (card: CardId) => {
		const index = cards.fileOf(card);
		return index !== undefined && isArtifactIndex(index)
			? `${artRevision}:${card}`
			: `${data?.revision}:${card}`;
	};
	/** The card `key` names, when it is still the one keyOf names. */
	const cardOfKey = (key: string | null): CardId | null => {
		if (!data || key === null) return null;
		// A card's id may hold a colon (a part's `<section>:<file>`): take
		// what follows the snapshot's own prefix, never the last colon.
		for (const revision of [data.revision, artRevision]) {
			const prefix = `${revision}:`;
			if (revision === undefined || !key.startsWith(prefix)) continue;
			const card = key.slice(prefix.length) as CardId;
			if (keyOf(card) === key) return card;
		}
		return null;
	};
	const latest = session?.patchsets.at(-1)?.number ?? null;
	// An earlier patch set opens as reviewed: its marks are locked.
	const readOnlyOf =
		comparison.viewing?.kind === "patchset" &&
		latest !== null &&
		comparison.viewing.number < latest
			? comparison.viewing.number
			: null;
	// An earlier review of the PR (CAR-334: one a Reset to preset
	// replaced): every mark locked, as an earlier patch set's.
	const earlierReview = session?.earlierReview ?? null;
	const readOnly = readOnlyOf !== null || earlierReview !== null;
	// "Place them" (CAR-539): fills the review conversation's box, sends
	// nothing; only where the review takes the reviewer's writes.
	// Before the agent status is read the press waits on the button's spinner.
	const placeAsking = useAsk();
	// A chapters ask made here starts this page's head only (CAR-539).
	useChaptersAskPage(data?.revision);
	const askPlace = readOnly
		? undefined
		: () => void placeAsking.ask(placeAsk(), data?.revision);
	// The tree's "needs eyes" filter: fully carried files hidden (never clusters).
	const [eyesOnly, setEyesOnly] = useState(false);
	// Bumped on each opening of a file (a pick, a link, its header): the
	// tree reveals it.
	const [reveal, setReveal] = useState(0);
	// The card last opened, by snapshot and card: the tree marks its file
	// until another one is opened.
	const [opened, setOpened] = useState<string | null>(null);
	// The page's one order, the tree's (fileOrder): the diff list follows
	// it, minus the fully carried files while "needs eyes" is on.
	const byFile = sinceView.byFile;
	const files = useMemo(() => {
		if (!data) return [];
		const ordered = treeOrder(data.files);
		if (!eyesOnly || !byFile) return ordered;
		return ordered.filter((f) => eyesOf(f, byFile.get(f.index)) === "read");
	}, [data, eyesOnly, byFile]);
	const stale = useSyncStale();
	// False while another page shows (kept mounted, hidden): measuring and
	// tracking pause, root styles are given back, the sheet closes.
	const active = usePageActive();
	// Chapters (CAR-537): with the switch off, `chapters` is "off", `page`
	// null, and every card is a file's (ONE_CARD_PER_FILE): today's page.
	const chapters = useChapters({
		target: comparison.target,
		data,
		since: chaptersSince(sinceView, viewedNumber(comparison.viewing, session)),
	});
	// With the switch off the address's chapter is neither read nor written.
	const choice = usePage(chapters, active && chapters.kind !== "off");
	// The since view (CAR-538): a chapter's page is its since page
	// (sincePage), what is new in it since the compared patch set; `model`
	// and `page` stay the full diff's.
	// A since view the engine is never asked for shows the full diff, and so
	// does the strip.
	const inSince = sinceView.since !== null && sinceView.asked;
	const model = chapters.kind === "ready" && !inSince ? chapters.model : null;
	const readyModel = chapters.kind === "ready" ? chapters.model : undefined;
	const readySince = chapters.kind === "ready" ? chapters.since : undefined;
	// useChapters gives `sinceAt` anew each render: its numbers are the inputs.
	const atFrom = chapters.kind === "ready" ? chapters.sinceAt?.from : undefined;
	const atTo = chapters.kind === "ready" ? chapters.sinceAt?.to : undefined;
	const comparedRetry =
		chapters.kind === "ready" ? chapters.comparedFailed : undefined;
	// The since page the compared split's failure showed on: once a Retry
	// lands with something new, its row's slot stays, so the cards under
	// it don't move (principle 8).
	const failedOn = useRef<string | null>(null);
	const sinceChapters = useMemo(
		() =>
			inSince && readyModel && readySince
				? {
						model: readyModel,
						since: readySince,
						at:
							atFrom === undefined || atTo === undefined
								? undefined
								: { from: atFrom, to: atTo },
					}
				: null,
		[inSince, readyModel, readySince, atFrom, atTo],
	);
	// A chapter named while its split (in the since view: the answer, the
	// compared split) is on its way: the page waits (a skeleton), never
	// All's files nor an empty page (principle 8).
	const pageWaits =
		choice.page !== null &&
		(inSince
			? sinceChapters === null && chapters.kind === "loading"
			: model === null);
	const page = model ? choice.page : null;
	const sincePage = sinceChapters ? choice.page : null;
	/** The chapter page shown, the full diff's or the since view's. */
	const onPage = page ?? sincePage;
	const hunksCache = useQueryClient();
	const pageView = useMemo(
		() =>
			model && page !== null && data
				? pageCards(
						model,
						page,
						data.files,
						(index) =>
							hunksCache.getQueryData(hunksQuery(data.revision, index).queryKey)
								?.hunks,
					)
				: null,
		[model, page, data, hunksCache],
	);
	// A chapter's since page (CAR-538): one card per since part, as a
	// chapter's page has one per part; gone files after the tree's.
	const sinceFrom = sinceView.since ?? undefined;
	const sinceView0 = useMemo(() => {
		if (!sinceChapters || sincePage === null || !data) return null;
		const sm = sinceChapters.since;
		const byIndex = new Map(data.files.map((f) => [f.index, f]));
		return sinceCards({
			parts: sm.parts(sincePage),
			files: new Set(byIndex.keys()),
			partsOf: (index) => sm.partsOf(index),
			clustersOf: (index) => byIndex.get(index)?.clusters ?? [],
			hunksOf: (index) =>
				hunksCache.getQueryData(
					hunksQuery(data.revision, index, sinceFrom).queryKey,
				),
		});
	}, [sinceChapters, sincePage, data, hunksCache, sinceFrom]);
	const cards: PageCards = pageView ?? sinceView0 ?? ONE_CARD_PER_FILE;
	// A since page's folded sections, by page and section (unfolded at first).
	const [sinceFolds, setSinceFolds] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const sinceFoldKey = (section: string) => `${sincePage ?? ""}\n${section}`;
	const sinceFolded = (section: string) =>
		sinceFolds.has(sinceFoldKey(section));
	const foldSince = (section: string) =>
		setSinceFolds((f) => {
			const next = new Set(f);
			const key = sinceFoldKey(section);
			if (!next.delete(key)) next.add(key);
			return next;
		});
	// A section's fold, per page: as the chapter starts (a closed one
	// folded) until the reviewer folds or unfolds it; not kept across a reload.
	const [folds, setFolds] = useState<{
		page: string | null;
		over: ReadonlyMap<string, boolean>;
	}>({ page: null, over: new Map() });
	const startsFoldedOf = (section: string | null) =>
		section !== null &&
		section !== UNPLACED &&
		model !== null &&
		startsFolded(findChapter(model, section) ?? null);
	const foldedOf = (section: string) =>
		(folds.page === page ? folds.over.get(section) : undefined) ??
		startsFoldedOf(section);
	const foldSection = (section: string) =>
		setFolds((f) => {
			const over = new Map(f.page === page ? f.over : []);
			over.set(section, !foldedOf(section));
			return { page, over };
		});
	// The page's own rows: a section whose id is the page's.
	const ownSection =
		model && page !== null
			? pageSections(model, page).some((s) => s.id === page)
			: false;
	/** A card's section hides its files: its own fold, or the top card's when the page has no rows of its own. */
	const sectionHidden = (section: string | null) =>
		section !== null &&
		page !== null &&
		(foldedOf(section) || (!ownSection && section !== page && foldedOf(page)));
	// The cards the page draws and walks, in its order ("needs eyes" hides
	// fully carried files, as on All).
	const shownCards = useMemo(() => {
		if (!pageView) return null;
		const shown = new Set(files.map((f) => f.index));
		return pageView.cards.filter((c) => shown.has(c.index));
	}, [pageView, files]);
	// Leaving the page (a hidden page keeps its scroll) or unmounting it.
	useEffect(() => {
		if (!active) stopMoveScroll();
		return stopMoveScroll;
	}, [active, stopMoveScroll]);
	// The reviewer moving the graph's markers: another comparison's files,
	// where an index may name another file (a PS2 the first tick starts
	// isn't the reviewer's step: its move on goes on).
	const pickedComparison = useMemo<Comparison>(
		() => ({
			...comparison,
			setViewing: (v) => {
				stopMoveScroll();
				comparison.setViewing(v);
			},
			setBase: (b) => {
				stopMoveScroll();
				comparison.setBase(b);
			},
			set: (v, b) => {
				stopMoveScroll();
				comparison.set(v, b);
			},
		}),
		[comparison, stopMoveScroll],
	);
	// `w` and `s` flip the diff's view settings while this page shows.
	useViewShortcuts();
	const diffs = useRef<HTMLDivElement>(null);
	const bar = useRef<HTMLDivElement>(null);
	// The sticky stack, top down: the open find bar and the app header's
	// compact row (App: AppHeaderHeight, a phone's header out of the layout
	// while the bar shows), the progress bar, then the open file's header.
	// Plus the visual viewport's pan (iOS's keyboard, the bar open): the
	// stack sits that much lower on the page's top, as `--app-header` does
	// (useCurrentFile adds it itself).
	const stackTop = useAppHeaderHeight();
	const appHeader = stackTop + visualTop.use();
	const barHeight = useHeight(() => bar.current, data !== undefined, !active);
	// As it is now, for a scroll that waited for a press (press.ts).
	const stackNow = useRef(0);
	stackNow.current = appHeader + barHeight;
	const headerNow = useRef(0);
	headerNow.current = appHeader;
	// The card on screen.
	const [current, setCurrent] = useCurrentFile(
		diffs,
		// The list mounts once it stops waiting for the artifacts (CAR-600):
		// observe it then.
		data && !artifactsWait
			? `${data.revision}:${data.files.length + artFiles.length}${
					page === null
						? ""
						: `:${page}:${
								(shownCards ?? []).filter((c) => !sectionHidden(c.section))
									.length
							}`
				}`
			: "",
		stackTop + barHeight,
		active,
		cardOf,
	);

	// Back on this page: read the review again, so writes made elsewhere (another
	// tab or device) show. Unchanged data keeps its identity: nothing moves.
	const wasActive = useRef(active);
	const { refetch } = review;
	// Find in PR's stale answer: the revision read again (a failed read throws).
	const refetchReview = useCallback(async () => {
		const read = await refetch();
		if (read.isError) throw read.error;
		return read.data?.revision;
	}, [refetch]);
	useEffect(() => {
		if (active && !wasActive.current) void refetch();
		wasActive.current = active;
	}, [active, refetch]);
	// A new snapshot arrived while hidden (Refresh on the overview): the saved
	// scroll belongs to another layout, so the page shows from the top.
	const forgetScroll = useForgetPageScroll();
	const revision = data?.revision;
	const lastRevision = useRef(revision);
	useEffect(() => {
		if (revision === lastRevision.current) return;
		if (lastRevision.current !== undefined && !active) forgetScroll();
		lastRevision.current = revision;
	}, [revision, active, forgetScroll]);

	const [unit, saveUnit] = useUnit();
	const wide = useMedia(WIDE);
	const [sheetOpen, setSheetOpen] = useState(false);
	// Stable: the floating button (FilesFab) re-renders on its own.
	const openSheet = useCallback(() => setSheetOpen(true), []);

	// One card open at a time, by snapshot and card: a new snapshot starts
	// with every card closed.
	const [open, setOpen] = useState<string | null>(null);
	// Each card opened (a pick, a link, a Threads row, a move on) or
	// closed by hand: a page's arrival whose frame comes after one opens
	// nothing (the reader's pick, or the link, wins).
	const pickSeq = useRef(0);
	/** A card opened: the tree marks its file and unfolds its folders. */
	const openInTree = (card: CardId) => {
		setOpened(keyOf(card));
		setReveal((n) => n + 1);
	};
	const openedCard = cardOfKey(opened ?? null);
	const openedIndex =
		openedCard === null ? null : (cards.fileOf(openedCard) ?? null);
	const openCard = cardOfKey(open);
	// The open card's file (the data's world: find, prefetch, the address).
	const openIndex = openCard === null ? null : (cards.fileOf(openCard) ?? null);
	const openHeader = useHeight(
		() => (openCard === null ? null : headerOf(openCard)),
		openCard,
		!active,
	);
	// Keyboard focus scrolling keeps focused controls clear of the sticky
	// stack (WCAG 2.4.11): the page's scroll-padding-top adds this to the app
	// header's height (index.css).
	const pageSticky = barHeight + openHeader;
	useLayoutEffect(() => {
		if (!active) return;
		const root = document.documentElement;
		root.style.setProperty("--page-sticky", `${pageSticky}px`);
		return () => {
			root.style.removeProperty("--page-sticky");
		};
	}, [pageSticky, active]);
	// The code's page keeps the plain canvas: no skull pattern behind the
	// diffs (the owner, 2026-12-02; index.css, CAR-400), full diff and since
	// view alike. Given back when another page shows.
	useLayoutEffect(() => {
		if (!active) return;
		const root = document.documentElement;
		root.setAttribute("data-plain-canvas", "");
		return () => root.removeAttribute("data-plain-canvas");
	}, [active]);
	// Switching the unit keeps the row being read where it is on screen,
	// whatever the counts' new widths do to the sticky bar or headers above it.
	const unitAnchor = useRef<ScrollAnchor | null>(null);
	const setUnit = (next: Unit) => {
		const root = diffs.current;
		unitAnchor.current =
			root && next !== unit
				? captureAnchor(root, appHeader + pageSticky)
				: null;
		saveUnit(next);
	};
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs after each unit switch.
	useLayoutEffect(() => {
		const a = unitAnchor.current;
		unitAnchor.current = null;
		if (a && diffs.current) restoreAnchor(a, diffs.current);
	}, [unit]);
	// So does switching a view setting that lays the rows out again (side
	// by side, ignore whitespace, hidden characters): the anchor is taken as the setting
	// changes, before React re-renders, and the row found again by its
	// numbers once the new rows are in.
	const settingAnchor = useRef<ScrollAnchor | null>(null);
	useEffect(() => {
		const capture = () => {
			const root = diffs.current;
			settingAnchor.current = root
				? captureAnchor(root, appHeader + pageSticky)
				: null;
		};
		const unsubscribe = [
			sideBySide.subscribe(capture),
			ignoreWhitespace.subscribe(capture),
			showInvisibles.subscribe(capture),
		];
		return () => {
			for (const off of unsubscribe) off();
		};
	}, [appHeader, pageSticky]);
	const split = sideBySide.use();
	const ignoreWs = ignoreWhitespace.use();
	/** Whether a part has something left, as the bar counts (chapters). */
	const left = useMemo(() => partLeft(ignoreWs), [ignoreWs]);
	// A read-only view (an earlier patch set) marks nothing: its foot goes
	// to the next page in the split's order, never to Final Verdict as if
	// everything were read (CAR-537).
	const footLeft = useMemo(
		() => (readOnly ? () => true : left),
		[readOnly, left],
	);
	/** Whether a since part has something left, as the since bar counts (CAR-538). */
	const sinceLeft = useMemo(() => sincePartLeft(ignoreWs), [ignoreWs]);
	const footSinceLeft = useMemo(
		() => (readOnly ? () => true : sinceLeft),
		[readOnly, sinceLeft],
	);
	const invisibles = showInvisibles.use();
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs after each setting switch.
	useLayoutEffect(() => {
		const a = settingAnchor.current;
		settingAnchor.current = null;
		if (a && diffs.current) restoreAnchor(a, diffs.current);
	}, [split, ignoreWs, invisibles]);
	// The chapters' strip coming or going above the diffs (the agent's
	// first draft landing by the poll, a split removed) keeps the row being
	// read where it is on screen: the anchor is taken while rendering the
	// change (the old rows are still laid out), and found again once the
	// strip's row is in or out.
	// A ready strip by its split too (`at`, when it was made): a replaced
	// split that newly cuts the open file adds chips above the line read.
	const stripKey =
		chapters.kind === "off" || (chapters.kind === "none" && !chapters.splitting)
			? ""
			: chapters.kind === "ready"
				? `ready:${chapters.model.split.at}`
				: chapters.kind;
	const stripWas = useRef(stripKey);
	const stripAnchor = useRef<ScrollAnchor | null>(null);
	if (stripWas.current !== stripKey) {
		stripWas.current = stripKey;
		const root = diffs.current;
		stripAnchor.current =
			root && active && window.scrollY > 0
				? captureAnchor(root, appHeader + pageSticky)
				: null;
	}
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs after the strip's row comes or goes.
	useLayoutEffect(() => {
		const a = stripAnchor.current;
		stripAnchor.current = null;
		if (a && diffs.current) restoreAnchor(a, diffs.current);
	}, [stripKey]);
	// On a chapter's page, the snapshot or the comparison changing under
	// the reader (a tick on the head's view starts its patch set: the view
	// becomes the patch set's, the head's "new" rows above go) keeps the
	// row being worked on where it is: the focused box's row, else the
	// first row under the bar (CAR-537).
	const viewKey =
		page !== null ? `${data?.revision ?? ""}|${sinceView.asked}` : "";
	const viewWas = useRef(viewKey);
	const viewAnchor = useRef<ScrollAnchor | null>(null);
	if (viewWas.current !== viewKey) {
		const was = viewWas.current;
		viewWas.current = viewKey;
		const root = diffs.current;
		viewAnchor.current =
			root && active && was !== "" && viewKey !== "" && window.scrollY > 0
				? (focusedAnchor(root, appHeader + pageSticky) ??
					captureAnchor(root, appHeader + pageSticky))
				: null;
	}
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs after the view under a chapter's page changes.
	useLayoutEffect(() => {
		const a = viewAnchor.current;
		viewAnchor.current = null;
		if (a && diffs.current) restoreAnchor(a, diffs.current);
	}, [viewKey]);
	/** The card just opened by a move-on (its key), ignoring marks until `until`. */
	const [movedOn, setMovedOn] = useState<{
		key: string;
		until: number;
	} | null>(null);
	/**
	 * A mark made in the since view while the engine's answer was on its
	 * way (none to judge by, not even a held one): whether it finished the
	 * open file is judged once the answer is in, by unitsFinish's rule on
	 * the view it was made on (CAR-445). Any file opened or closed, or
	 * another comparison base, drops it.
	 */
	const [awaitingFinish, setAwaitingFinish] = useState<{
		key: string;
		card: CardId;
		index: number;
		path: string;
		since: number;
		before: ReviewView;
		changes: readonly StateChange[];
	} | null>(null);
	/** The header to keep where it was on screen as cards open and close. */
	const anchor = useRef<{ card: CardId; top: number } | null>(null);
	const toggleFile = (card: CardId, expanded: boolean, auto = false) => {
		// The reviewer opened or closed a file: a Threads row's pending
		// card is no longer where they are going, nor is a move on's scroll
		// still under way (it would carry the header they used off, CAR-465).
		if (!auto) {
			pickSeq.current += 1;
			threadFocus.cancel();
			stopMoveScroll();
		}
		// A file opened or closed here is no move-on's any more: its lines
		// arriving later are the reviewer's own open, not unseen.
		setMovedOn(null);
		// Nor does a mark made before it close anything later.
		setAwaitingFinish(null);
		// Where the reader sees the header, stuck or not.
		const header = headerOf(card);
		anchor.current = header
			? { card, top: header.getBoundingClientRect().top }
			: null;
		setOpen(expanded ? keyOf(card) : null);
		// Opening a file from its header opens it in the tree too; a failed
		// save reopening it (auto) isn't the reviewer opening it.
		if (expanded && !auto) openInTree(card);
	};
	// Closing the file above, or the one being read, would move the header
	// that was just used: scroll so it stays under the pointer.
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs after each open/close.
	useLayoutEffect(() => {
		const a = anchor.current;
		anchor.current = null;
		if (!a) return;
		// Afterwards, measured where the header lies in the flow (the section's
		// top, inside its border): a header that just stuck reports where it's
		// stuck, not where it is.
		const section = sectionOf(a.card);
		if (!section) return;
		const natural = section.getBoundingClientRect().top + section.clientTop;
		const delta = natural - a.top;
		if (Math.abs(delta) >= 1) window.scrollBy(0, delta);
	}, [open]);

	// Widening to the sidebar layout closes the sheet; narrowing doesn't reopen
	// it. Leaving the page (browser back) closes it too: a hidden modal would
	// leave the shown page inert.
	useLayoutEffect(() => {
		if (wide || !active) setSheetOpen(false);
	}, [wide, active]);

	/**
	 * Puts the file's header right below the app header and the sticky bar
	 * (its border under the bar's).
	 */
	/** Where the page scrolls to bring the file's header to the top. */
	const topOf = (card: CardId): number | undefined => {
		const section = sectionOf(card);
		if (!section) return undefined;
		const top = section.getBoundingClientRect().top + window.scrollY;
		return top - stackNow.current + 1;
	};
	const scrollTo = (card: CardId) => {
		const top = topOf(card);
		if (top !== undefined) window.scrollTo({ top });
	};
	/**
	 * Opens the file alone, as a pick does, without scrolling: the tree marks
	 * and reveals it (a find's step scrolls to its hit itself).
	 */
	const openOnly = (card: CardId) => {
		pickSeq.current += 1;
		// A mark made before it closes nothing later (awaitingFinish).
		setAwaitingFinish(null);
		setCurrent(card);
		openInTree(card);
		anchor.current = null;
		setOpen(keyOf(card));
	};
	/**
	 * Opens the file alone and brings its header to the top, once the other
	 * files have closed; `focus`: its toggle takes the focus.
	 */
	const openAlone = (
		card: CardId,
		focus: boolean,
		shown?: () => unknown,
		/** Scroll there smoothly (a move on), not at once (smoothScroll.ts). */
		smooth = false,
	) => {
		openOnly(card);
		// A newer open takes over from a move on's scroll still under way.
		stopMoveScroll();
		const move = smooth ? new AbortController() : null;
		moveScroll.current = move;
		requestAnimationFrame(async () => {
			if (focus) {
				headerOf(card)
					?.querySelector<HTMLElement>("button[data-file-toggle]")
					?.focus({ preventScroll: true });
			}
			if (move) {
				// The scroll and what follows (its rise) at once: one motion.
				// Stopped before its first frame, it doesn't start.
				const at = window.scrollY;
				void scrollPageTo(() => topOf(card) ?? at, undefined, move.signal).then(
					() => {
						if (moveScroll.current === move) moveScroll.current = null;
					},
				);
			} else {
				// A chapter's page arriving, not a pick, may find a press under
				// way (CAR-628). A newer open takes over from one that waits.
				const picks = pickSeq.current;
				whenNotPressed(() => {
					if (pickSeq.current === picks) scrollTo(card);
				});
			}
			shown?.();
		});
	};
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs once the moved-to comparison's files are in.
	useEffect(() => {
		if (!openOnArrival || !data || data.revision === openOnArrival.from) {
			return;
		}
		setOpenOnArrival(null);
		// On a chapter's page (also one waiting for the new comparison's
		// split): a landing on the file, which waits for the split and opens
		// the page's card that shows it, else All on it (a gone chapter:
		// All with the hint).
		if (choice.page !== null) {
			landingNext.current = {
				search: { path: openOnArrival.path },
				fromOutside: false,
			};
			setPendingSeq((n) => n + 1);
			return;
		}
		const file = landingFile(data.files, { path: openOnArrival.path });
		const card = file ? cards.cardFor(file.index) : undefined;
		if (card !== undefined) openAlone(card, false);
	}, [openOnArrival, data]);
	/** A card picked (its file in the tree): open it alone and bring its header to the top. */
	const select = (card: CardId) => {
		threadFocus.cancel();
		setMovedOn(null);
		const fromSheet = sheetOpen;
		if (fromSheet) setSheetOpen(false);
		// After a sheet (once it has handed focus back to its button), the
		// header takes the focus.
		openAlone(card, fromSheet);
	};
	/** A file picked in the tree: its first card. */
	const selectFile = (index: number) => {
		const card = cards.cardFor(index);
		if (card !== undefined) select(card);
		else if (page !== null) {
			// A file the chapter's page doesn't show: All, opened on it.
			const path = data?.files.find((f) => f.index === index)?.path;
			if (path !== undefined) choice.go(null, { landing: { path } });
		}
	};
	/**
	 * A chapter's since page's move-on (finished), once the mark that
	 * finished `card` is laid over the review: its other cards judged by
	 * their parts after the mark, not before.
	 */
	const [sinceWalk, setSinceWalk] = useState<{ card: CardId } | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs once per walk asked for, on the render that has its mark.
	useEffect(() => {
		const walk = sinceWalk;
		if (!walk) return;
		setSinceWalk(null);
		if (!sinceShown || sincePage === null) return;
		const next = afterSinceFinish(
			sinceShown,
			walk.card,
			(c) =>
				countedFileUnits(c.part.units, ignoreWs).units.some(
					(u) => u.state === "unreviewed",
				),
			(section) => sinceFolded(section) || sinceFolded(sincePage),
		);
		if (next !== undefined) moveOnTo(next);
		// Nothing left on the page: the foot comes into view, as step 2's.
		else toTheEnd(walk.card, "files-chapter-foot");
	}, [sinceWalk]);
	/** The verdict a move-on brought into view ignores clicks until then. */
	const [verdictGuard, setVerdictGuard] = useState<number | undefined>();
	/**
	 * The reviewer's mark finished the open file: it closes and the next file
	 * with something unreviewed (in the page's order, wrapping) opens at the
	 * top, with the focus (the control used is gone), rising into place as
	 * the page scrolls there smoothly (smoothScroll.ts).
	 * With none left it closes and the verdict at the end rises into view.
	 */
	const finished = (card: CardId) => {
		// A chapter's since page walks its own cards too (CAR-538), each
		// judged by its part's units as the bar counts them; with none left
		// the foot comes into view.
		// The walk waits for the mark to be taken (the next render, its
		// pending state laid over the review), so a mark that reopens another
		// card (a piece cut over two chapters) counts it left (sinceWalk).
		if (sinceShown && sincePage !== null) {
			setSinceWalk({ card });
			return;
		}
		// A chapter's page walks its own cards (pageView.ts): the next one
		// with something left, the foot after the last, nothing after a
		// card of a section that starts folded.
		if (shownCards) {
			const after = afterFinish(
				shownCards,
				card,
				left,
				startsFoldedOf,
				sectionHidden,
			);
			if (after.kind === "open") moveOnTo(after.card);
			else if (after.kind === "foot") toTheEnd(card, "files-chapter-foot");
			else toggleFile(card, false);
			return;
		}
		const index = cards.fileOf(card);
		if (index === undefined) return;
		// In the since view a file's since-only pieces are left in it too,
		// and the gone files after the tree's (no clusters: all pieces) are
		// files to move on to like any other; only those the page shows.
		// The artifacts first, as the tree shows them.
		const candidates = [
			...artFiles,
			...files,
			...gone.map((g) => ({ index: g.index, path: g.path, clusters: [] })),
		].filter((f) => cards.cardFor(f.index) !== undefined);
		const shownClusters = <C extends { whitespaceOnly?: true }>(
			clusters: readonly C[],
		) => (ignoreWs ? clusters.filter((c) => !c.whitespaceOnly) : clusters);
		const next = nextFile(candidates, index, (f) =>
			// An artifact: left while a cluster the bar counts is unmarked (its
			// since view is its own files, no pieces).
			isArtifactIndex(f.index)
				? fileLeft(shownClusters(f.clusters))
				: // The since view's files the engine answered: left while a unit
					// the bar counts is unmarked (countedUnits: with "Ignore
					// whitespace" on, a file of nothing else is skipped, as the full
					// diff skips one, CAR-218). One with no unit has nothing left
					// here, even with lines left unreviewed at the compared patch
					// set (the full diff's, CAR-444).
					sinceAnswer && (unitIndexes.has(f.index) || byFile?.has(f.index))
					? sinceCounted.units.some(
							(u) => u.index === f.index && u.state === "unreviewed",
						)
					: fileLeft(
							// "Ignore whitespace" on: whitespace-only clusters aren't left.
							ignoreWs
								? f.clusters.filter(
										(c: { whitespaceOnly?: true }) => !c.whitespaceOnly,
									)
								: f.clusters,
							since === null || !sinceAnswer
								? undefined
								: {
										marks: data?.sinceMarks,
										since,
										path: f.path,
										// ... and the rests of its clusters' pieces (CAR-429).
										pieces: sinceMarkSides(
											piecesByFile.get(f.index) ?? [],
											new Set(f.clusters.map((c) => c.key)),
										),
									},
						),
		);
		if (!next) {
			toTheEnd(card, "files-verdict");
			return;
		}
		const nextCard = cards.cardFor(next.index);
		if (nextCard === undefined) return;
		moveOnTo(nextCard);
	};
	/**
	 * Nothing left: the card closes and what ends the page (the verdict, or
	 * a chapter's foot) rises into view, ignoring clicks a moment.
	 */
	const toTheEnd = (card: CardId, endId: string) => {
		// The verdict rises where the click landed: a double click's
		// second click must not send a verdict (Approve posts at once).
		const from = performance.now();
		setVerdictGuard(from + MOVE_ON_MAX_MS);
		const settle = () => {
			const until = Math.min(
				performance.now() + UNDO_ARM_MS,
				from + MOVE_ON_MAX_MS,
			);
			setVerdictGuard((g) => (g === from + MOVE_ON_MAX_MS ? until : g));
		};
		toggleFile(card, false);
		requestAnimationFrame(async () => {
			const verdict = document.getElementById(endId);
			if (verdict) {
				const top = verdict.getBoundingClientRect().top + window.scrollY;
				window.scrollTo({ top: top - appHeader - barHeight - VERDICT_GAP });
				await arrive(verdict);
			}
			settle();
		});
	};
	/** A move on: the next card opens at the top, rising into place. */
	const moveOnTo = (nextCard: CardId) => {
		// It opens where the click landed: a double click's second click must
		// not mark it unseen. Its marks wait until a moment after it is in
		// place, risen (a long file can take a while to close).
		const key = keyOf(nextCard);
		setMovedOn({ key, until: performance.now() + MOVE_ON_MAX_MS });
		// The page scrolls there smoothly (smoothScroll.ts) as it rises.
		openAlone(
			nextCard,
			true,
			async () => {
				const section = sectionOf(nextCard);
				if (section) await arrive(section);
				const until = performance.now() + UNDO_ARM_MS;
				setMovedOn((m) => (m?.key === key ? { key, until } : m));
			},
			true,
		);
	};

	// The since view's gone files (their reviewed work, gone since): shown
	// after the tree's files, and searched there too.
	const gone = useMemo(
		() =>
			sinceView.since !== null && sinceView.answer && data
				? goneFiles(sinceView.answer, data)
				: [],
		[sinceView.since, sinceView.answer, data],
	);
	// A since page's cards as it draws and walks them: the files the list
	// shows (the tree's, less what "needs eyes" hides), as a chapter's page
	// does (shownCards), and the gone files after them.
	const sinceShown = useMemo(() => {
		if (!sinceView0) return null;
		return sinceCardsShown(sinceView0.cards, files, gone);
	}, [sinceView0, files, gone]);
	// The since view's answer, with its gone files, is still on its way.
	const sinceWaiting = sinceWaits(sinceView);
	// The open gone file, by path: its number is its place after the
	// comparison's files, so another comparison (another base) gives the
	// number to another gone file (CAR-515). Once that comparison's answer
	// is in, the path's file is the one open (at its new number), or none
	// if it's gone no more, or the answer failed; meanwhile the address
	// keeps the path (openPath). The same file at the same number (a mark
	// that starts a patch set of the snapshot, CAR-208) stays as it is.
	// Set in render: no frame shows the file the number now names.
	const [goneOpen, setGoneOpen] = useState<{
		key: string | null;
		path?: string;
	}>({ key: null });
	const openGoneAt =
		openIndex === null || !data || data.files.some((f) => f.index === openIndex)
			? undefined
			: gone.find((g) => g.index === openIndex);
	if (open !== goneOpen.key) {
		setGoneOpen({ key: open, path: openGoneAt?.path });
	} else if (
		goneOpen.path !== undefined &&
		openIndex !== null &&
		!sinceWaiting &&
		openGoneAt?.path !== goneOpen.path
	) {
		const now = gone.find((g) => g.path === goneOpen.path);
		const nowCard = now ? cards.cardFor(now.index) : undefined;
		const key = nowCard === undefined ? null : keyOf(nowCard);
		setOpen(key);
		setGoneOpen({ key, path: now?.path });
	}
	// A link (a thread's file:line, a copied address; landing.ts): open
	// that file alone; its diff scrolls to the line and picks it, or says
	// the line isn't there. Each navigation lands once, the first one this
	// page sees included (a reload): keyed by the navigation, not by the
	// params, so the same link followed again lands again, while the
	// page's own writes (address.ts: the file opened, the lines picked, the
	// comparison) never do. Rendered among the review's kept pages, not in
	// the files route's outlet: its search as the address has it (strings,
	// search.ts), read as the route reads it.
	const router = useRouter();
	// Each navigation as it comes (kept as pending, whatever the page
	// writes next); it lands once the router has resolved where the
	// address is now (`resolvedHref`), in step with the route's search the
	// comparison reads: a link's comparison is the one shown when it
	// lands, never the one it leaves.
	const navigation = useRouterState({ select: latestNavigation });
	const navigate = useNavigate();
	const id = useReviewId();
	// A link's landing, and the card that shows its line.
	const [landing, setLanding] = useState<(Landing & { card?: CardId }) | null>(
		null,
	);
	const landingSeq = useRef(0);
	// The page (a chapter's id, "" for All) a landing just opened a card on:
	// arriving there opens nothing more.
	const landingTook = useRef<string | null>(null);
	const landingClient = useQueryClient();
	// The hunks a landing reads (its navigation, its query's key, the page
	// it started on), and the file whose card shows that it waits.
	const hunksWait = useRef<{
		seq: number;
		key: string;
		page: string | null;
		/** The chapter the address named then. */
		named: string | undefined;
	} | null>(null);
	const [hunksFor, setHunksFor] = useState<number | null>(null);
	// The navigation last seen on this route, and the one waiting to land
	// (its search as it came): kept until the files are in, whatever the
	// page writes meanwhile (a comparison's rewrite, say).
	const seen = useRef<string | null>(null);
	const landingNext = useRef<{
		search: FilesSearch;
		fromOutside: boolean;
	} | null>(null);
	const [pendingSeq, setPendingSeq] = useState(0);
	// The file the navigation waiting to land names (its path), if any: the
	// comments are read in its order meanwhile (CAR-566).
	const [pendingPath, setPendingPath] = useState<string | undefined>();
	// The navigation last landed (pendingSeq's): the address sync starts there.
	const [landed, setLanded] = useState(0);
	// Back or Forward onto one of the page's own entries (FilesAddress).
	const [returned, setReturned] = useState(0);
	// FilesAddress's sync, kept here: it unmounts while the files reload.
	const addressSync = useRef(new AddressSync());
	const addressFrom = useRef(0);
	const addressState = useMemo(
		() => ({ sync: addressSync, from: addressFrom }),
		[],
	);
	// The navigation seen last, as state (FilesAddress waits for it).
	const [seenNav, setSeenNav] = useState<string | null>(null);
	useEffect(() => {
		if (seen.current === navigation) return;
		// The location the token came from (a link's), or for the page's
		// own entry on a first mount (a reload) the one resolved now.
		const at = navigationAt(navigation, router);
		if (at.pathname.replace(/\/$/, "") !== `/r/${id}/files`) return;
		const first = seen.current === null;
		seen.current = navigation;
		setSeenNav(navigation);
		if (navigation === "own" && !first) return;
		const search = parseFilesSearch(parseSearch(at.searchStr));
		landingNext.current = {
			search,
			// A reload or Back onto the page's own entry: no unfolding the
			// tree (the reader's folds stay); only a link from outside.
			fromOutside: navigation !== "own",
		};
		setPendingPath(search.path);
		setPendingSeq((n) => n + 1);
	}, [navigation, router, id]);
	useEffect(
		() =>
			router.history.subscribe(({ location, action }) => {
				if (action.type === "PUSH" || action.type === "REPLACE") return;
				const state = location.state as unknown;
				if (navToken(state) === "own") setReturned((n) => n + 1);
			}),
		[router],
	);
	// While a navigation waits to land, each resolution of the router asks
	// again (only then: the page's own writes re-render nothing here).
	const [resolvedTick, setResolvedTick] = useState(0);
	const waiting = landed !== pendingSeq;
	useEffect(() => {
		if (!waiting) return;
		return router.subscribe("onResolved", () => setResolvedTick((n) => n + 1));
	}, [router, waiting]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs per navigation.
	useEffect(() => {
		// Once the page shows (the artifacts in too): the tree it unfolds is there.
		if (!active || !data || !artifacts.answered || landed === pendingSeq)
			return;
		// A chapter's page lands once its split is in: its cards say where.
		if (pageWaits) return;
		// The reader went to another page while the landing read the file's
		// hunks: their page stands, the landing goes, its arrival runs. A
		// page the split changed (the chapter gone: All) is no move of
		// theirs: the landing lands there.
		const waited = hunksWait.current;
		const namedNow = parseFilesSearch(
			router.latestLocation.search as Record<string, unknown>,
		).chapter;
		if (
			waited &&
			waited.seq === pendingSeq &&
			waited.page !== onPage &&
			namedNow !== waited.named &&
			!(choice.gone && namedNow === undefined)
		) {
			hunksWait.current = null;
			setHunksFor(null);
			landingNext.current = null;
			setLanded(pendingSeq);
			return;
		}
		if (router.latestLocation.href !== router.state.resolvedLocation?.href) {
			return;
		}
		const { search: asked, fromOutside } = landingNext.current ?? {
			search: {},
			fromOutside: false,
		};
		const search = landingOn(asked, data.mergeBase);
		// Waiting for the since answer (a gone file?): nothing yet, so a
		// thread's or agent's card isn't asked for twice.
		const target = search.path
			? search.artifact
				? // A review artifact, by its attached path (an Overview evidence
					// chip, CAR-604): only among the artifacts, under their folder.
					landingTarget(
						artFiles,
						[],
						{ ...search, path: `${ARTIFACTS_FOLDER}/${search.path}` },
						sinceWaiting,
					)
				: landingTarget(data.files, gone, search, sinceWaiting)
			: {};
		// GitHub's artifacts are still coming in: the one named may be among them.
		if (
			search.artifact &&
			!target.wait &&
			!target.file &&
			artifacts.importing
		) {
			return;
		}
		if (target.wait) return;
		if (!search.path) {
			hunksWait.current = null;
			setHunksFor(null);
			landingNext.current = null;
			setLanded(pendingSeq);
			return;
		}
		// On a chapter's page an unchanged line's card follows its hunk:
		// the file's hunks first, then the landing (each landing asks once,
		// and waits while a read is out: a failed read answers the file's
		// first card). A file the page shows nothing of needs none.
		// A since page's card follows the since view's hunks (CAR-538),
		// read with its comparison, for any line.
		const waitIndex = target.file?.index ?? target.gone?.index;
		const hunksFirst =
			page !== null &&
			target.file &&
			!search.moved &&
			search.line !== undefined &&
			cards.cardFor(target.file.index) !== undefined &&
			model?.chapterOf(
				target.file.index,
				search.side === "LEFT" ? "old" : "new",
				search.line,
			) === undefined
				? hunksQuery(data.revision, target.file.index)
				: sincePage !== null &&
						waitIndex !== undefined &&
						!search.moved &&
						search.line !== undefined &&
						cards.cardFor(waitIndex) !== undefined
					? hunksQuery(data.revision, waitIndex, sinceFrom)
					: null;
		if (hunksFirst && waitIndex !== undefined) {
			const query = hunksFirst;
			const key = `${pendingSeq}:${JSON.stringify(query.queryKey)}`;
			if (landingClient.getQueryData(query.queryKey) === undefined) {
				if (hunksWait.current?.key !== key) {
					hunksWait.current = {
						seq: pendingSeq,
						key,
						page: onPage,
						named: parseFilesSearch(
							router.latestLocation.search as Record<string, unknown>,
						).chapter,
					};
					setHunksFor(waitIndex);
					const again = () => setResolvedTick((n) => n + 1);
					landingClient.fetchQuery(query).then(again, again);
					return;
				}
				if (landingClient.isFetching({ queryKey: query.queryKey }) > 0) {
					return;
				}
			}
		}
		hunksWait.current = null;
		setHunksFor(null);
		// A since view's gone file (landingTarget): its body lands on the
		// line as any file's does (CAR-515), or it opens at its top.
		const { file, gone: goneFile } = target;
		// The card that shows the line (the file's first without one); none:
		// as a path not in this diff. A moved line's number counts on another
		// commit, not this diff (landing.ts): the file's first card.
		const landedIndex = file?.index ?? goneFile?.index;
		const landedCard =
			landedIndex === undefined
				? undefined
				: search.moved
					? cards.cardFor(landedIndex)
					: search.line === undefined
						? // A file named with a section (the scissors chip): its
							// first card there.
							((choice.section !== null
								? pageView?.cards.find(
										(c) =>
											c.section === choice.section && c.index === landedIndex,
									)?.id
								: undefined) ?? cards.cardFor(landedIndex))
						: // No side: the new one, as All reads it.
							cards.cardFor(landedIndex, search.side ?? "RIGHT", search.line);
		landingNext.current = null;
		setLanded(pendingSeq);
		// The comparison stays in the address, and the file and line it
		// landed on (a moved line's number isn't this diff's); one-shot
		// params go.
		// A gone file's too (CAR-515): its path, and its line when nameable.
		const landedPath = file?.path ?? goneFile?.path;
		const address: Address =
			landedPath === undefined
				? {}
				: search.moved || search.line === undefined
					? { path: landedPath }
					: { ...addressOf(search), path: landedPath };
		// A line the chapter's page doesn't show: All lands on it, in the
		// link's place (Back returns to the page it left), a card it names
		// with it.
		if (
			onPage !== null &&
			(file || (sincePage !== null && goneFile)) &&
			landedCard === undefined
		) {
			choice.go(null, {
				landing: {
					...address,
					...(search.thread ? { thread: search.thread } : {}),
					...(search.conversation
						? {
								conversation: search.conversation,
								...(search.message ? { message: search.message } : {}),
							}
						: {}),
				},
				replace: true,
			});
			// The page left arrives at nothing.
			landingTook.current = arrivalKey;
			return;
		}
		// Asked for once, on the page the landing stays on.
		threadFocus.cancel();
		stopMoveScroll();
		// An agent conversation's link: its card opens once it shows.
		if (search.conversation) {
			// Its card: its review thread's for a conversation on one.
			const asked = landingClient
				.getQueryData(agentThreadsQuery.queryKey)
				?.threads.find((t) => t.id === search.conversation);
			const card =
				asked?.anchor.subject === "thread" && !asked.orphaned
					? asked.anchor.thread
					: undefined;
			requestConversationOpen(search.conversation, search.message, card);
		} else if (search.thread) {
			// A review thread's link (the since view's NotHereNote): its card opens.
			threadFocus.request({ id: search.thread });
		}
		// A landing wins over opening the page's first unread card.
		landingTook.current = arrivalKey;
		landingSeq.current += 1;
		setLanding({
			...search,
			index: landedCard === undefined ? null : (landedIndex ?? null),
			card: landedCard,
			seq: landingSeq.current,
		});
		// The pick goes to the link's line once it shows (DiffBody), if any.
		setPicks(null);
		void navigate({
			to: "/r/$id/files",
			params: { id },
			search: (prev: FilesSearch) => withAddress(prev, address),
			replace: true,
			resetScroll: false,
			state: ownState(),
		});
		if (landedCard === undefined) return;
		if (goneFile) {
			// With a line, its body scrolls there (DiffBody), as any file's.
			if (search.line === undefined) openAlone(landedCard, false);
			else openOnly(landedCard);
			return;
		}
		if (!file) return;
		pickSeq.current += 1;
		setCurrent(landedCard);
		// The tree marks and unfolds a link's file; a reload's or Back's
		// leaves the tree as the reader had it (folds, the file in view).
		if (fromOutside) openInTree(landedCard);
		anchor.current = null;
		setAwaitingFinish(null);
		setOpen(keyOf(landedCard));
	}, [
		active,
		data,
		artifacts.answered,
		artifacts.importing,
		pendingSeq,
		resolvedTick,
		gone,
		sinceWaiting,
		pageWaits,
		pageView,
	]);
	// The address names the file the reader opened (the owner: "it should
	// point at the currently open file"), never the one scrolled into; with
	// every file closed, none.
	// An open gone file's path: while a new comparison's answer is on its
	// way its number names nothing yet, and the address keeps its path (a
	// reload then still opens it).
	// Going to a page (CAR-537): the open card closes, the page's top
	// comes into view under the bar (no scroll while the strip still
	// shows), then its first unread card opens; when that is not the
	// page's first card the view goes to it. A landing wins. All's first
	// showing is today's: nothing opens.
	const arrivedAt = useRef<string | null>(null);
	// A since page is a page of its own (CAR-538): turning the since view
	// on from a chapter's page arrives there, as its address does.
	const pageKey =
		pageWaits || !data
			? null
			: sincePage !== null
				? `since\n${sincePage}`
				: (page ?? "");
	// A subchapter's address arrives at its section (spec "Addresses and
	// links"): the section's card under the bar, its first unread card open.
	const arrivalSection = onPage !== null ? choice.section : null;
	const arrivalKey =
		pageKey === null || arrivalSection === null
			? pageKey
			: `${pageKey}#${arrivalSection}`;
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs per page shown, and once a landing waited for is done.
	useEffect(() => {
		if (!active || arrivalKey === null) return;
		const was = arrivedAt.current;
		if (was === arrivalKey) return;
		const took = landingTook.current;
		// A link still to land: the page arrives once it has (or was dropped).
		if (took !== arrivalKey && landingNext.current?.search.path) return;
		arrivedAt.current = arrivalKey;
		landingTook.current = null;
		if (was === null && arrivalKey === "") return;
		if (took === arrivalKey) return;
		threadFocus.cancel();
		stopMoveScroll();
		setMovedOn(null);
		setAwaitingFinish(null);
		anchor.current = null;
		setOpen(null);
		const section = arrivalSection;
		const arriving =
			shownCards && section !== null
				? shownCards.filter((c) => c.section === section)
				: shownCards;
		// A since page (CAR-538): its first card with something new left,
		// by its part's units, in a section not folded.
		const sinceArriving =
			!arriving && sinceShown
				? sinceShown.filter((c) => section === null || c.section === section)
				: null;
		// The walk's fold test: the card's section and the top card.
		const sinceFirst = sinceArriving?.find(
			(c) =>
				sinceLeft(c.part) &&
				!sinceFolded(c.section) &&
				(sincePage === null || !sinceFolded(sincePage)),
		);
		// Nothing left on the since page: nothing opens, the foot shows
		// (as the walk ends).
		const sinceDone =
			sinceShown !== null && !sinceShown.some((c) => sinceLeft(c.part));
		const target = arriving
			? arrivalCard(arriving, data?.files ?? [], left, startsFoldedOf)
			: sinceFirst
				? { card: sinceFirst.id, first: sinceFirst === sinceShown?.[0] }
				: null;
		const picks = pickSeq.current;
		let ran = false;
		let cancelWait: (() => void) | undefined;
		const arrive = () => {
			ran = true;
			// The reader opened or closed a card meanwhile (the outline, a
			// header, the Files sheet): theirs stands, nothing moves.
			if (pickSeq.current !== picks) return;
			const strip = document.querySelector('[data-testid="chapter-strip"]');
			const stripShown =
				strip !== null &&
				strip.getBoundingClientRect().bottom > headerNow.current;
			const root = diffs.current;
			const sectionEl =
				section === null
					? null
					: document.querySelector(`[data-section="${CSS.escape(section)}"]`);
			const foot =
				sinceDone && section === null
					? document.getElementById("files-chapter-foot")
					: null;
			if (foot) {
				window.scrollTo({
					top:
						foot.getBoundingClientRect().top +
						window.scrollY -
						stackNow.current -
						VERDICT_GAP,
				});
			} else if (sectionEl) {
				window.scrollTo({
					top:
						sectionEl.getBoundingClientRect().top +
						window.scrollY -
						stackNow.current,
				});
			} else if (!stripShown && root) {
				const top = root.getBoundingClientRect().top + window.scrollY;
				window.scrollTo({ top: top - stackNow.current - VERDICT_GAP });
			}
			if (!target) return;
			if (target.first) openOnly(target.card);
			else openAlone(target.card, false);
		};
		// The reader moved the page while it waited: the card opens, and the
		// view stays where they put it.
		const stay = () => {
			ran = true;
			if (target && pickSeq.current === picks) openOnly(target.card);
		};
		// Not under a press, whose click the move would lose (CAR-628).
		const frame = requestAnimationFrame(() => {
			cancelWait = whenNotPressed(arrive, stay);
		});
		// Another page (or none) before it ran: it never runs for this one,
		// which counts as not arrived at.
		return () => {
			if (ran) return;
			cancelAnimationFrame(frame);
			cancelWait?.();
			if (arrivedAt.current === arrivalKey) arrivedAt.current = was;
		};
	}, [active, arrivalKey, landed]);
	const openPath =
		data && openIndex !== null
			? (data.files.find((f) => f.index === openIndex)?.path ??
				(sinceWaiting
					? goneOpen.path
					: gone.find((g) => g.index === openIndex)?.path))
			: undefined;

	// "Not in this diff" is about the link just followed: it goes after a
	// while, or when the page is left.
	useEffect(() => {
		if (landing?.index !== null || landing === null) return;
		if (!active) {
			setLanding(null);
			return;
		}
		const timer = window.setTimeout(() => setLanding(null), MISSING_HINT_MS);
		return () => window.clearTimeout(timer);
	}, [landing, active]);

	// Find in PR: the bar, its search, and stepping through the hits. Typing
	// only marks and counts; a step opens a closed file and scrolls.
	const gonePaths = useMemo(() => new Set(gone.map((f) => f.path)), [gone]);
	const goneViews = useMemo(() => gone.map(goneFileView), [gone]);
	const findFiles = useMemo(
		() =>
			artFiles.length > 0 || goneViews.length > 0
				? [...artFiles, ...files, ...goneViews]
				: files,
		[artFiles, files, goneViews],
	);
	// Used in (CAR-382) searches the comparison this page shows.
	usePublishUsedInSource({
		// Pending until the since view's answer says which files are gone
		// (a failed answer: on without them, as the page shows none).
		revision: sinceWaiting ? undefined : data?.revision,
		files: data?.files,
		gone: goneViews,
		from: sinceView.since ?? undefined,
		onStale: refetchReview,
	});
	// On a chapter's page Find searches the whole comparison and counts
	// the hits the page's cards draw; the rest are elsewhere (CAR-537).
	// A since page (CAR-538) counts the hits its cards draw, by their since
	// parts (sinceCards: a removed line by its base row).
	const findOnPage = useMemo(() => {
		const view = pageView ?? sinceView0;
		if (!view) return undefined;
		const hitOf = (h: HitPos) =>
			sinceView0 && !pageView ? sinceView0.cardOfHit(h) : cardOfHit(view, h);
		const place = new Map(view.cards.map((c, i) => [c.id as string, i]));
		return {
			hitOf,
			shows: (h: HitPos) => hitOf(h) !== undefined,
			rank: (h: HitPos) => {
				const card = hitOf(h);
				return card === undefined
					? Number.POSITIVE_INFINITY
					: (place.get(card) ?? Number.POSITIVE_INFINITY);
			},
			placeOf: (card: CardId | null) =>
				card === null ? null : (place.get(card) ?? null),
		};
	}, [pageView, sinceView0]);
	const find = useFind({
		revision: data?.revision,
		shows: findOnPage?.shows,
		rank: findOnPage?.rank,
		files: findFiles,
		openIndex,
		// A file can be on two cards of a page: Find follows the open card.
		openPlace: findOnPage?.placeOf(openCard),
		active,
		onStale: refetchReview,
		// The since view searches what it shows: the interdiff.
		from: sinceView.since ?? undefined,
		artifactsRevision: artRevision,
	});
	// The first step after typing passes over a hit the reviewer already
	// sees (painted current where they look, in the open file): on to the
	// next. One in a closed file is gone to: its step opens the file.
	const stepFind = (dir: 1 | -1) => {
		// Nothing on this page, more elsewhere: the step continues on All.
		if (find.count?.of === 0 && find.elsewhere > 0) {
			findElsewhere();
			return;
		}
		threadFocus.cancel();
		stopMoveScroll();
		const hitCard = (h: HitPos) =>
			findOnPage ? findOnPage.hitOf(h) : cardOfHit(cards, h);
		const hit = find.step(dir, (h) => {
			const card = hitCard(h);
			return (
				card !== undefined &&
				card === openCard &&
				hitSeen(h, appHeader + barHeight, card)
			);
		});
		if (!hit) return;
		// The page's steps reach only hits its cards draw (useFind's `shows`).
		const card = hitCard(hit);
		if (card === undefined) {
			// The hits were listed at the last render; a file's hunks landing
			// since can leave a context hit no card of this page answers for.
			// On a chapter's page All shows it (the caret is on it already).
			if (pageView || sinceView0) findElsewhere();
			return;
		}
		// A since page's folded section (or its top card's fold) opens.
		const sinceSection = sinceView0?.cards.find((c) => c.id === card)?.section;
		if (sinceSection !== undefined && sincePage !== null) {
			if (sinceFolded(sinceSection)) foldSince(sinceSection);
			if (sinceSection !== sincePage && sinceFolded(sincePage))
				foldSince(sincePage);
		}
		// A hit in a folded section (a closed chapter starts folded) is the
		// page's: its section unfolds, and the top card when that hides it.
		const section = pageView?.cards.find((c) => c.id === card)?.section;
		if (section != null && sectionHidden(section))
			setFolds((f) => {
				const over = new Map(f.page === page ? f.over : []);
				over.set(section, false);
				if (!ownSection && page !== null) over.set(page, false);
				return { page, over };
			});
		const isOpen = openCard === card;
		if (hit.side === "path" || hit.side === "oldPath") {
			if (isOpen) scrollTo(card);
			else select(card);
			return;
		}
		if (!isOpen) {
			// As a pick: no move-on's file any more, the phone's sheet closes.
			setMovedOn(null);
			openOnly(card);
			if (sheetOpen) setSheetOpen(false);
		}
		find.stepInto(hit.index);
	};
	// "+N elsewhere" (CAR-537): All, with the search kept, on the hit the
	// caret is on, else All's first; one history entry (Back returns).
	const findElsewhere = () => {
		threadFocus.cancel();
		stopMoveScroll();
		const hit = find.toAll();
		const path = hit && data?.files.find((f) => f.index === hit.index)?.path;
		if (!hit || !path) {
			choice.go(null);
			return;
		}
		choice.go(null, {
			landing:
				hit.side === "path" || hit.side === "oldPath"
					? { path }
					: { path, line: hit.line, side: hit.side },
		});
	};
	// On a phone the header is hidden while the bar is open: it shows
	// again in this commit, so its button can take focus.
	const closeFind = () => {
		flushSync(() => findState.close());
		document.querySelector<HTMLElement>("[data-find-button]")?.focus();
	};
	useShortcut({
		keys: "Mod+f",
		label: "Find in PR",
		group: "Files changed",
		run: () => findState.open(),
	});
	useShortcut({
		keys: "Mod+g",
		label: "Next match",
		group: "Files changed",
		when: () => findState.get().open,
		run: () => stepFind(1),
	});
	useShortcut({
		keys: "Shift+Mod+g",
		label: "Previous match",
		group: "Files changed",
		when: () => findState.get().open,
		run: () => stepFind(-1),
	});
	// The box takes focus for an open request made while the page shows, or
	// once it shows (the header's button opens the bar before navigating
	// here). Showing the page again with the bar open doesn't take focus.
	const [focusSeq, setFocusSeq] = useState(0);
	if (active && find.state.focusSeq !== focusSeq)
		setFocusSeq(find.state.focusSeq);
	const findMarks = find.state.open && find.state.term !== "";

	// What the threads (GitHub's and the agent's) are placed into.
	const placingTo = useStableTo(placementsTo(comparison, session));
	// On an earlier patch set: threads published before the next one started.
	const threadsCutoff = threadsUntil(comparison, session);
	// Comments are read in the background, the open file's threads first,
	// then the other files' in the page's order (one prefetch for the page).
	const {
		threads,
		all: allThreads,
		listed: listedThreads,
		failed: threadsFailed,
		contentFailed,
		loading: threadsLoading,
		outside,
		unplacedOnError,
		placement: placementInfo,
	} = useDiffThreads(
		viewedHeadOf(comparison, session),
		placingTo,
		latest,
		threadsCutoff,
		sinceView.since === null
			? undefined
			: session?.patchsets.find((p) => p.number === sinceView.since)?.head,
	);
	// Thread moves (CAR-139): written to the target viewed, when it takes them.
	const moveWrites = useMoveWritesHost({
		readId: placementInfo.readId,
		to: placementInfo.moveTo,
	});
	const moveKey = JSON.stringify(placementInfo.moveTo);
	// Another target (or none): move mode ends with nothing written.
	// biome-ignore lint/correctness/useExhaustiveDependencies: on the target's change.
	useEffect(() => endMoveMode(), [moveKey]);
	// The first open's own reads are in (the files, their threads): only
	// then may the verdict card read GitHub's merge facts.
	const firstOpenSettled =
		data !== undefined && (allThreads !== undefined || threadsFailed !== null);
	// A Refresh shows the new head before its diff: drafts move only once
	// the diff shown is that head's. The viewed head, whether or not
	// GitHub's threads are in (Comment and Ask agent wait on it, never on
	// GitHub).
	const headSure = useHeadSure(
		viewedHeadOf(comparison, session) ?? session?.snapshotHead,
		data?.revision,
	);
	const queryClient = useQueryClient();
	// A link's file, before it lands (it waits on the artifacts, the router):
	// its comments are read first already (CAR-566).
	const landingPath = landed === pendingSeq ? undefined : pendingPath;
	const prefetchOpen = useMemo(() => {
		const linked =
			landingPath === undefined
				? undefined
				: landingFile(files, { path: landingPath });
		const index = linked?.index ?? openIndex;
		if (index === null) return null;
		const at = files.findIndex((f) => f.index === index);
		return at === -1 ? null : at;
	}, [files, landingPath, openIndex]);
	const prefetch = useMemo(
		() =>
			data && threads
				? filesPrefetchOrder(
						files,
						threads.threads,
						prefetchOpen,
						(f) =>
							queryClient.getQueryData(
								hunksQuery(data.revision, f.index).queryKey,
							) ?? null,
					)
				: [],
		[data, files, threads, prefetchOpen, queryClient],
	);
	usePrefetchComments(threads?.readId, prefetch);

	// Each file's threads on the head, built once per thread list.
	const threadsByPath = useMemo(() => {
		const byPath = new Map<string, ReviewThread[]>();
		for (const t of threads?.threads ?? []) {
			byPath.set(t.path, [...(byPath.get(t.path) ?? []), t]);
		}
		return byPath;
	}, [threads]);

	// The reviewer's agent threads (their own read, beside GitHub's): the
	// tree's second dot; the diffs read them from this query's cache.
	const agentOn = useAgentOn();
	const agentThreadsRead = useQuery({
		...agentThreadsQuery,
		enabled: agentOn,
	});
	// The GitHub threads this view lists (null: they failed): a conversation
	// joined to a thread not among them shows where it was asked (CAR-236).
	const listedIds = useMemo(
		() =>
			listedThreads
				? new Set(listedThreads.map((t) => t.id))
				: threadsFailed !== null
					? null
					: undefined,
		[listedThreads, threadsFailed],
	);
	const agentThreadsAsRead = agentThreadsRead.data?.threads;
	const agentThreads = useMemo(
		() => agentThreadsAsRead && unjoinUnlisted(agentThreadsAsRead, listedIds),
		[agentThreadsAsRead, listedIds],
	);
	// Where the tracer puts them in the viewed snapshot, as GitHub's are;
	// until it answers (or if it fails) each shows where it was asked.
	// The review conversation has no code to place: never asked about.
	const agentIds = useMemo(
		() => agentPlacementIds(agentThreads),
		[agentThreads],
	);
	const agentPlacingState = useAgentPlacementsFor({
		to: placingTo,
		revision: data?.revision,
		ids: agentIds,
		enabled: agentOn,
	});
	const agentPlacements = agentPlacingState.placements;
	const agentPending = agentPlacingState.pending;
	// Until they are in, one asked on another head waits (a spinner after
	// the files), never shown outdated first; a failure shows each where it
	// was asked, and says so.
	const agentMoves = agentPlacingState.moves;
	const agentPlacing = useMemo(
		() => ({
			placements: agentPlacements,
			moves: agentMoves,
			until: threadsCutoff,
			pending: agentPending,
			failed: agentPlacingState.error !== null,
			...(listedIds !== undefined ? { listed: listedIds } : {}),
		}),
		[
			agentPlacements,
			agentMoves,
			threadsCutoff,
			agentPending,
			agentPlacingState.error,
			listedIds,
		],
	);
	const agentHead =
		threads?.snapshotHead ??
		viewedHeadOf(comparison, session) ??
		session?.snapshotHead ??
		"";
	const agentShown = useMemo(
		() => shownAgentPlaceables(agentThreads ?? [], agentHead, agentPlacing),
		[agentThreads, agentHead, agentPlacing],
	);
	// The threads that wait for their place: the spinners are for them,
	// and on a failure they are the unknown-fate rows.
	const agentWaitingList = useMemo(
		() =>
			agentPending || agentPlacingState.error
				? agentWaiting(agentThreads ?? [], agentHead, agentPlacing)
				: [],
		[
			agentPending,
			agentPlacingState.error,
			agentThreads,
			agentHead,
			agentPlacing,
		],
	);
	const agentWaitingCount = agentPending ? agentWaitingList.length : 0;
	// The tree's dot: each on the path it shows under now.
	const agentThreadsByPath = useMemo(() => {
		const byPath = new Map<string, AgentThread[]>();
		for (const p of agentShown) {
			byPath.set(p.path, [...(byPath.get(p.path) ?? []), p.thread]);
		}
		return byPath;
	}, [agentShown]);
	// The tree's accent dot: a file whose agent threads, or whose review
	// threads' agent conversations, hold an unseen agent message.
	const agentUnreadPaths = useMemo(() => {
		const paths = new Set<string>();
		for (const p of agentShown) if (p.thread.unread) paths.add(p.path);
		const unreadOn = new Set(
			(agentThreads ?? []).flatMap((t) =>
				t.unread && t.anchor.subject === "thread" ? [t.anchor.thread] : [],
			),
		);
		if (unreadOn.size > 0) {
			for (const [path, list] of threadsByPath) {
				if (list.some((t) => unreadOn.has(t.id))) paths.add(path);
			}
		}
		return paths;
	}, [agentShown, agentThreads, threadsByPath]);
	// Those no file of the diff shows: listed after the review threads'
	// "Not in this comparison" (never hidden).
	const agentOutsideShown = useMemo(
		() =>
			data
				? agentOutside(
						agentShown,
						new Set(data.files.map((f) => f.path)),
						agentPlacements,
					)
				: [],
		[agentShown, data, agentPlacements],
	);

	// Folded folders are kept per PR, once it's known.
	const pr = session?.pr;
	// The tree's Threads tab: every conversation, People's and AI's, each
	// row going to its thread. Its tab, folds and toggle are kept per PR.
	const [sidebar, setSidebar] = useSidebarState(pr ? sidebarKey(pr) : null);
	const shownById = useMemo(
		() => new Map((threads?.threads ?? []).map((t) => [t.id, t])),
		[threads],
	);
	const peopleRows = useMemo(
		() =>
			listedThreads
				? githubRows(listedThreads, shownById, {
						contentFailed,
						moved: placementInfo.moves,
					})
				: null,
		[listedThreads, shownById, contentFailed, placementInfo.moves],
	);
	// No agent on this review (writes off, or the server has none: 404):
	// none, known once the overview says so. Until then, loading.
	const overviewKnown =
		useQuery({ ...overviewQuery, enabled: false }).data !== undefined;
	const noAgent =
		(overviewKnown && !agentOn) ||
		(agentThreadsRead.error instanceof ApiError &&
			agentThreadsRead.error.status === 404);
	const aiFailed = !noAgent && agentThreadsRead.error !== null;
	const agentShownById = useMemo(
		() => new Map(agentShown.map((p) => [p.thread.id, p])),
		[agentShown],
	);
	const aiRows = useMemo(() => {
		if (noAgent) return [];
		if (!agentThreads) return null;
		// A conversation on a review thread waits for GitHub's threads: it
		// shows only while its thread is listed here (none when they failed:
		// no card of theirs shows).
		if (!listedThreads && threadsFailed === null) return null;
		// On an earlier patch set, as the diff shows them: those asked on
		// it or before the next one started.
		const kept =
			threadsCutoff === null
				? agentThreads
				: agentThreads.filter(
						(t) =>
							!isSpanThread(t) ||
							t.anchor.commit === agentHead ||
							Date.parse(t.at) < threadsCutoff,
					);
		return agentRows(
			listedConversations(
				kept,
				new Set((listedThreads ?? []).map((t) => t.id)),
			),
			agentShownById,
			shownById,
			agentMoves,
		);
	}, [
		agentMoves,
		noAgent,
		agentThreads,
		listedThreads,
		threadsFailed,
		threadsCutoff,
		agentHead,
		agentShownById,
		shownById,
	]);
	const peopleFailed = threadsFailed !== null;
	// A Threads row's card still pending is no longer asked for once
	// another comparison or read shows (a link's waits: it may be what
	// changed the comparison). Leaving the page drops any (threadFocus).
	const comparisonKey = `${data?.revision}|${threads?.readId}|${JSON.stringify(placingTo)}`;
	useEffect(() => threadFocus.cancelOutside(comparisonKey), [comparisonKey]);
	// Where the conversations' cards are, for a row's pick.
	const focusWorld = useMemo<FocusWorld>(() => {
		const shownFiles = new Set(files.map((f) => f.index));
		return {
			fileOf: (path) =>
				data ? landingFile(data.files, { path })?.index : undefined,
			hidden: (index) => !shownFiles.has(index),
			githubAfter: new Set([
				...outside.map((o) => o.thread.id),
				...(unplacedOnError ?? []).map((t) => t.id),
			]),
			agentAfter: new Set([
				...agentOutsideShown.map((p) => p.thread.id),
				...(agentPlacingState.error
					? agentWaitingList.map((p) => p.thread.id)
					: []),
			]),
			pending: placementInfo.pending || agentPending,
		};
	}, [
		files,
		data,
		outside,
		unplacedOnError,
		agentOutsideShown,
		agentPlacingState.error,
		agentWaitingList,
		placementInfo.pending,
		agentPending,
	]);
	// The Threads tab's current row (j/k, or the last picked), per PR: where
	// it stood, so a step goes on from there once it leaves the list.
	const cursorKey = pr ? sidebarKey(pr) : null;
	const [cursor, setCursor] = useState<{
		pr: string | null;
		at: RowPlace;
	} | null>(null);
	const threadAt = cursor?.pr === cursorKey ? cursor.at : null;
	// A pick on a since page waits for its file's since hunks (CAR-538): a
	// card is told by the lines it draws, never guessed before they are
	// read. A later pick drops an earlier one's wait.
	const jumpWait = useRef(0);
	const jumpLatest = useRef<(row: PanelRow) => void>(() => {});
	/** A row picked: its conversation's card, open and in view. */
	const jumpTo = (row: PanelRow) => {
		setCursor({ pr: cursorKey, at: placeOf(row) });
		setMovedOn(null);
		if (sheetOpen) setSheetOpen(false);
		const seq = ++jumpWait.current;
		const waitIndex =
			sinceView0 && !pageView && data && row.line !== null
				? focusWorld.fileOf(row.path)
				: undefined;
		if (
			waitIndex !== undefined &&
			data &&
			sinceView0?.cardFor(waitIndex) !== undefined
		) {
			const query = hunksQuery(data.revision, waitIndex, sinceFrom);
			if (hunksCache.getQueryData(query.queryKey) === undefined) {
				setHunksFor(waitIndex);
				const again = () => {
					if (jumpWait.current !== seq) return;
					setHunksFor((h) => (h === waitIndex ? null : h));
					// The page as it is now: the read is in the cache.
					jumpLatest.current(row);
				};
				hunksCache.fetchQuery(query).then(again, again);
				return;
			}
		}
		planJump(row);
	};
	/** A pick once what tells its card is known. */
	const planJump = (row: PanelRow) => {
		// Its file opens (as a pick does); the card opens wherever it is (a
		// line, a hidden run, the file bubble, the lists after the files)
		// and scrolls in (threadFocus). "Needs eyes" lets the file show
		// again when it hid the card's file.
		const plan = focusPlan(
			row,
			(pageView ?? sinceView0)
				? {
						...focusWorld,
						cardFor: (pageView ?? sinceView0)?.cardFor,
					}
				: focusWorld,
		);
		threadFocus.cancel();
		stopMoveScroll();
		// A line the chapter's page doesn't show: All opens at its card.
		if (plan.all) {
			const { id: focusId, conversation } = plan.request ?? row.focus;
			choice.go(null, {
				landing: {
					path: row.path,
					...(conversation
						? { conversation }
						: row.region === "people"
							? { thread: focusId }
							: { conversation: focusId }),
				},
			});
			return;
		}
		if (plan.unhide) setEyesOnly(false);
		// The card that shows its line (on All its file's).
		const card =
			plan.card ?? (plan.open === null ? undefined : cards.cardFor(plan.open));
		if (card !== undefined && card !== openCard) openOnly(card);
		if (plan.request) {
			threadFocus.request({ ...plan.request, scope: comparisonKey });
		}
	};
	jumpLatest.current = planJump;
	/** j/k on the Threads tab: the next or previous row, as a click on it. */
	const stepThreads = (dir: 1 | -1) => {
		const to = stepRow(panelOrder(peopleRows, aiRows, sidebar), threadAt, dir);
		if (to) jumpTo(to);
	};
	useShortcut({
		keys: "j",
		label: "Next conversation",
		group: "Files changed",
		when: () => sidebar.tab === "threads",
		run: () => stepThreads(1),
	});
	useShortcut({
		keys: "k",
		label: "Previous conversation",
		group: "Files changed",
		when: () => sidebar.tab === "threads",
		run: () => stepThreads(-1),
	});
	/** A section picked in the outline: its card comes into view, nothing unfolds. */
	const toSection = (section: string) => {
		threadFocus.cancel();
		stopMoveScroll();
		if (sheetOpen) setSheetOpen(false);
		requestAnimationFrame(() => {
			const el = document.querySelector(
				`[data-section="${CSS.escape(section)}"]`,
			);
			if (!el) return;
			window.scrollTo({
				top:
					el.getBoundingClientRect().top +
					window.scrollY -
					appHeader -
					barHeight,
			});
		});
	};
	// A chapter's page: its outline in the folders' place (the left panel's
	// Files tab and the phone's Files sheet); a skeleton while it waits.
	const outline = pageWaits ? (
		<div
			role="status"
			aria-busy="true"
			aria-label="Loading the chapter's outline"
			data-testid="chapter-outline-loading"
			className="space-y-3 px-2 pt-2"
		>
			{["w-2/3", "w-1/2", "w-3/4", "w-2/5"].map((w) => (
				<SkeletonBar key={w} className={`h-4 ${w}`} />
			))}
		</div>
	) : model && page !== null ? (
		<ChapterOutline
			sections={pageSections(model, page)}
			current={openCard ?? undefined}
			unit={unit}
			onPick={select}
			folds={{ folded: foldedOf, toggle: foldSection }}
			onSection={toSection}
		/>
	) : sinceChapters && sincePage !== null && data ? (
		// A since page's (CAR-538): its sections and cards, by what is new.
		<ChapterOutline
			sections={sinceOutlineSections(
				sinceChapters.model,
				sinceChapters.since,
				sincePage,
				data.files,
				unit,
				ignoreWs,
			)}
			current={openCard ?? undefined}
			unit={unit}
			onPick={select}
			folds={{ folded: sinceFolded, toggle: foldSince }}
			onSection={toSection}
		/>
	) : undefined;
	const tree = data && (
		<FileTree
			outline={outline}
			files={files}
			unit={unit}
			current={current === null ? null : (cards.fileOf(current) ?? null)}
			onSelect={selectFile}
			threadsOf={(f) => threadsByPath.get(f.path) ?? NO_THREADS}
			agentThreadsOf={(f) => agentThreadsByPath.get(f.path) ?? NO_AGENT_THREADS}
			agentUnreadOf={(f) => agentUnreadPaths.has(f.path)}
			threadsLoading={threadsLoading}
			agentLoading={agentWaitingCount > 0}
			foldKey={pr ? foldsKey(pr) : null}
			revealSeq={reveal}
			opened={openedIndex}
			eyesOf={byFile ? (f) => eyesOf(f, byFile.get(f.index)) : undefined}
			eyesFrom={sinceView.from ?? undefined}
			filter={byFile ? { on: eyesOnly, onChange: setEyesOnly } : undefined}
			find={findMarks ? find.tree : undefined}
			artifacts={
				artifacts.answered
					? {
							files: artFiles,
							pending:
								artifacts.pending && artifacts.had && !artifacts.importing,
							failed: artifacts.error?.message ?? null,
							github: artifacts.github,
							importing: artifacts.importing,
						}
					: undefined
			}
			tabs={{
				tab: sidebar.tab,
				onTab: (tab: SidebarTab) => setSidebar({ tab }),
				count: threadsCount(peopleRows, aiRows, {
					people: peopleFailed,
					ai: aiFailed,
				}),
				panel: (
					<ThreadsPanel
						people={peopleRows}
						peopleError={peopleFailed}
						ai={aiRows}
						aiError={aiFailed}
						state={sidebar}
						onState={setSidebar}
						current={threadAt?.key ?? null}
						shown={wide ? "column" : sheetOpen ? "sheet" : "closed"}
						onJump={jumpTo}
					/>
				),
				controls: (
					<ShowResolvedToggle
						on={sidebar.showResolved}
						onChange={(showResolved) => setSidebar({ showResolved })}
					/>
				),
			}}
		/>
	);
	const since = sinceView.since;
	/** The chips of a file: the engine's, or in a full diff its carried count alone. */
	const sinceInfoOf = (index: number, carried: number) => {
		const info = byFile?.get(index);
		if (info) return info;
		if (sinceView.asked || carried === 0) return undefined;
		return {
			kinds: new Map(),
			conflict: false,
			counts: {
				reworked: 0,
				new: 0,
				gone: 0,
				carried,
				reverted: 0,
				removed: 0,
				unticked: 0,
			},
			left: { units: 0, lines: 0 },
		};
	};
	// The since view counts its own units (pieces), the full diff the
	// snapshot's clusters; a spinner while the engine computes (never 0).
	const sinceAnswer = since !== null ? sinceView.answer : null;
	const units = useMemo(
		() => (sinceAnswer && data ? unitsOf(sinceAnswer, data) : []),
		[sinceAnswer, data],
	);
	// "Ignore whitespace" on: the full diff counts without whitespace-only
	// clusters (countedProgress), the since view without their units
	// (countedUnits), and the bar says how many it left out.
	const counted = useMemo(
		() =>
			ignoreWs && data && !sinceAnswer ? countedProgress(data.files) : null,
		[ignoreWs, data, sinceAnswer],
	);
	const sinceCounted = useMemo(
		() => countedUnits(units, ignoreWs),
		[units, ignoreWs],
	);
	/** The since view: whether marks finish a file, by its units (unitsFinish). */
	const unitsFinishOf = (card: CardId, index: number, path: string) =>
		sinceAnswer && data
			? (changes: readonly StateChange[]) =>
					unitsFinish(sinceAnswer, data, index, path, changes, ignoreWs)
			: since !== null && sinceView.pending && data
				? // No answer yet (a patch set's start switching the comparison
					// before any answer of its snapshot is in): never judged by
					// the full diff's clusters, which the since view doesn't
					// show; judged once the answer lands (awaitingFinish).
					(changes: readonly StateChange[]) => {
						// An untick or a reset is never deferred: it drops a
						// tick's that waited (it can't finish anything).
						setAwaitingFinish(
							marksMore(data, changes)
								? {
										key: keyOf(card),
										card,
										index,
										path,
										since,
										before: data,
										changes,
									}
								: null,
						);
						return false;
					}
				: undefined;
	// The files the since view's units cover (the engine answered them).
	const unitIndexes = useMemo(
		() => new Set(units.map((u) => u.index)),
		[units],
	);
	// "5 to read": the comparison's unreviewed reworked and new clusters,
	// in the unit (the since view: the bar's own units, countedUnits, so
	// it agrees with the bar's count); a spinner while the engine
	// computes; nothing in a plain full diff (no comparison asked).
	// Never 0 while a change without lines is to read (shownToRead).
	const toReadAnswer = sinceView.answer;
	const toRead = !sinceView.asked
		? undefined
		: byFile && data && toReadAnswer
			? sinceView.since !== null
				? shownToRead((u) => toReadCount(sinceCounted.units, u), unit)
				: shownToRead(
						(u) => toReadClusters(toReadAnswer, data, u, ignoreWs),
						unit,
					)
			: sinceView.error
				? undefined
				: null;
	// The artifacts' part of the bar (CAR-438: one bar counts both, the
	// owner, 2026-12-09): its files with something to read, counted as
	// the PR's are (Ignore whitespace too). Carried marks count unreviewed.
	const artCounted = useMemo(() => {
		if (!artView) return null;
		const counting = artView.files.filter((f) => f.clusters.length > 0);
		return ignoreWs
			? countedProgress(counting)
			: { progress: artView.progress, leftOut: 0 };
	}, [artView, ignoreWs]);
	const artTotal = artCounted?.progress.clusters.total ?? 0;
	const filesProgress = useMemo(
		() =>
			sinceAnswer
				? sinceProgress(sinceCounted.units)
				: (counted?.progress ?? data?.progress ?? null),
		[sinceAnswer, sinceCounted, data, counted],
	);
	const viewProgress = useMemo(
		() =>
			filesProgress && artCounted
				? addProgress(filesProgress, artCounted.progress)
				: filesProgress,
		[filesProgress, artCounted],
	);
	const filesLeftOut = sinceAnswer ? sinceCounted.leftOut : counted?.leftOut;
	const whitespaceLeftOut =
		filesLeftOut === undefined && !artCounted?.leftOut
			? undefined
			: (filesLeftOut ?? 0) + (artCounted?.leftOut ?? 0);
	// The since view never shows the full diff's numbers: its own empty
	// state, or its failure.
	// Artifacts that couldn't be read: never counts that leave them out
	// (principle 2), nor "nothing to read".
	const progressInstead = artifacts.error
		? ("failed" as const)
		: since === null
			? // Ignore whitespace on, and nothing but whitespace-only clusters.
				counted &&
				counted.progress.clusters.total === 0 &&
				counted.leftOut > 0 &&
				artTotal === 0
				? ("empty" as const)
				: undefined
			: sinceAnswer && sinceCounted.units.length === 0 && artTotal === 0
				? ("empty" as const)
				: sinceView.error
					? ("failed" as const)
					: undefined;
	// Each file's header meter in the since view: its own units.
	// The since view's pieces of each file (the header marks them).
	const piecesByFile = useMemo(
		() =>
			new Map((sinceAnswer?.files ?? []).map((f) => [f.index, f.pieces ?? []])),
		[sinceAnswer],
	);
	// Each file's units as its header counts them ("Ignore whitespace" on:
	// countedFileUnits), and how many whitespace-only ones that left out.
	const unitsByFile = useMemo(() => {
		const all = new Map<number, (typeof units)[number][]>();
		for (const u of units) {
			const list = all.get(u.index);
			if (list) list.push(u);
			else all.set(u.index, [u]);
		}
		const out = new Map<number, ReturnType<typeof countedFileUnits>>();
		for (const [index, list] of all) {
			out.set(index, countedFileUnits(list, ignoreWs));
		}
		return out;
	}, [units, ignoreWs]);
	// A mark made while the answer was on its way: once it is in, the open
	// file closes and the page moves on if that mark finished it, by
	// unitsFinish's rule on the view it was made on (something of it left
	// before, nothing after), and nothing of it is left now. Only once its
	// saves are stored: one that fails keeps it open (only a finished file
	// closes, and an unsaved mark is the reviewer's to see).
	// biome-ignore lint/correctness/useExhaustiveDependencies: finished is this render's.
	useEffect(() => {
		if (!awaitingFinish || sinceView.pending) return;
		const { key, card, index, path, before, changes } = awaitingFinish;
		const saving = [...pending.values()].some((p) => p.path === path);
		if (
			sinceAnswer &&
			saving &&
			open === key &&
			since === awaitingFinish.since
		) {
			// Judged once the file's saves are stored (or kept open on a failure).
			return;
		}
		setAwaitingFinish(null);
		if (!sinceAnswer || !data || open !== key) return;
		if (since !== awaitingFinish.since) return;
		if (
			unitsFinish(sinceAnswer, before, index, path, changes, ignoreWs) !== true
		) {
			return;
		}
		const left = unitsByFile.get(index)?.units ?? [];
		if (left.length === 0 || left.some((u) => u.state === "unreviewed")) {
			return;
		}
		// The clicked control is gone; keep focus in the header.
		headerOf(card)
			?.querySelector<HTMLElement>("button[data-file-toggle]")
			?.focus({ preventScroll: true });
		finished(card);
	}, [
		awaitingFinish,
		sinceView.pending,
		sinceAnswer,
		open,
		unitsByFile,
		pending,
		since,
	]);
	// The artifacts' answer on its way counts too: a busy bar, never counts without them.
	const progressPending =
		(since !== null && sinceView.pending) || artifacts.pending;
	// The connector of the comparison on screen counts what is left here,
	// as this view's bar does: the since view its units, the full diff
	// (a viewed head against the latest patch set) its clusters (CAR-266).
	const live =
		byFile && comparison.viewing
			? since !== null
				? {
						from: since,
						to: comparison.viewing,
						toRead: liveToRead(byFile, sinceCounted.units),
					}
				: sinceView.from !== null && sinceView.answer && data
					? {
							from: sinceView.from,
							to: comparison.viewing,
							toRead: fullDiffToRead(sinceView.answer, data, byFile, ignoreWs),
						}
					: undefined
			: undefined;
	// The full diff has nothing unreviewed left (the since view's "nothing
	// to read" is then a done, else only "nothing changed here").
	const fullDone =
		(data?.files.every((f) =>
			f.clusters.every((c) => c.state !== "unreviewed"),
		) ??
			false) &&
		artFiles.every((f) => f.clusters.every((c) => c.state !== "unreviewed"));
	const emptySince =
		since !== null &&
		artTotal === 0 &&
		sinceView.answer &&
		byFile &&
		data &&
		nothingSince(
			sinceView.answer,
			byFile,
			sinceCounted.leftOut > 0 ? sinceCounted.units : undefined,
		)
			? `Nothing to read since PS${since}`
			: null;

	const notInComparison = (
		<>
			{threads && (
				<NotInComparison
					threads={outside}
					readId={threads.readId}
					pending={placementInfo.pending}
					failed={
						unplacedOnError && {
							threads: unplacedOnError,
							error: placementInfo.error,
							retry: placementInfo.retry,
							retrying: placementInfo.retrying,
						}
					}
				/>
			)}
			<AgentNotInComparison
				threads={agentOutsideShown}
				snapshotHead={agentHead}
				placements={agentPlacements}
				pending={agentPending}
				waiting={agentWaitingCount}
				failed={
					agentPlacingState.error && {
						error: agentPlacingState.error,
						retry: agentPlacingState.retry,
						retrying: agentPlacingState.retrying,
						threads: agentWaitingList,
					}
				}
			/>
		</>
	);

	// What a question to the agent is asked in: this page's comparison.
	const sendView = useMemo(
		() => comparisonView(comparison.viewing, comparison.base),
		[comparison.viewing, comparison.base],
	);
	// And the review conversation's drawer's, from any tab (kept while hidden).
	usePublishSendView(sendView);
	// Chapters (CAR-537): the bar counts the page shown.
	// A since page's bar leaves out its chapter's whitespace-only units
	// alone, as its progress counts them (SinceModel.progress).
	const sincePageLeftOut = useMemo(
		() =>
			sinceChapters && sincePage !== null
				? sinceChapterLeftOut(sinceChapters.since.parts(sincePage), ignoreWs)
				: undefined,
		[sinceChapters, sincePage, ignoreWs],
	);
	const pageCount = useMemo(
		() => (model && page !== null ? pageProgress(model, page, ignoreWs) : null),
		[model, page, ignoreWs],
	);
	// The chapter list opens under what opened it: the chip, or the strip's
	// list button (the foot's All chapters opens it under the chip).
	const [listOpen, setListOpen] = useState<"chip" | "strip" | null>(null);
	// The since view has no chapter list yet (its strip has no list button):
	// a list open on the full diff closes when the view changes, never
	// opening again by itself on the way back.
	const [listIn, setListIn] = useState(inSince);
	if (listIn !== inSince) {
		setListIn(inSince);
		setListOpen(null);
	}
	const openList = useCallback(() => setListOpen("chip"), []);
	// The chip and the strip's list button toggle it (CAR-539, the owner:
	// "the chapters combobox should close if clicked again"); the list's
	// press outside leaves them to it (ChapterList).
	const toggleChipList = useCallback(
		() => setListOpen((o) => (o === "chip" ? null : "chip")),
		[],
	);
	const openStripList = useCallback(
		() => setListOpen((o) => (o === "strip" ? null : "strip")),
		[],
	);
	const { go } = choice;
	// Given to each card as the model gives them: one function per file
	// and model, never rebuilt per render.
	const chapterFns = useMemo(() => {
		const made = new Map<
			number,
			(side: "old" | "new", line: number) => string | undefined
		>();
		return (index: number) => {
			let fn = made.get(index);
			if (!fn) {
				fn = (side, line) => model?.chapterOf(index, side, line);
				made.set(index, fn);
			}
			return fn;
		};
	}, [model]);
	// The since page's rows name chapters too (CAR-538): the viewed split's.
	const namesModel = model ?? sinceChapters?.model ?? null;
	const chapterLabel = useMemo(
		() =>
			namesModel
				? (chapter: string) => {
						const c = findChapter(namesModel, chapter);
						if (!c) return { title: "Unplaced" };
						return c.number
							? { number: c.number, title: c.title }
							: { title: c.title };
					}
				: undefined,
		[namesModel],
	);
	// A row that names a chapter (lines elsewhere, a run's chip): that
	// chapter's page, landing on the run's first line in the file.
	const onChapterOf = useMemo(() => {
		const made = new Map<string, (chapter: string, first: RunStart) => void>();
		return (path: string) => {
			let fn = made.get(path);
			if (!fn) {
				fn = (chapter, first) => {
					const to = namesModel?.pageOf(chapter);
					if (to === undefined) return;
					go(to, {
						...(to === chapter ? {} : { section: chapter }),
						landing: { path, line: first.line, side: first.side },
					});
				};
				made.set(path, fn);
			}
			return fn;
		};
	}, [namesModel, go]);
	// The section on screen, for the list's dot.
	const here =
		current === null
			? null
			: (pageView?.cards.find((c) => c.id === current)?.section ?? null);
	/**
	 * A since page's card's +n −m: its chapter's part of the file in the
	 * viewed split (step 2's count); none (the file's) when it has none.
	 */
	const sinceCountOf = (index: number, sincePart: SincePart | undefined) => {
		if (!sincePart || !sinceChapters) return undefined;
		const p = sinceChapters.model
			.partsOf(index)
			.find((x) => x.chapter === sincePart.chapter);
		return p ? { additions: p.added, deletions: p.removed } : undefined;
	};
	/**
	 * "Move to chapter" (CAR-539) on a file's header: the file as the
	 * viewed patch set has it (the since view's cards are the interdiff's),
	 * the rows `on` holds of it. None where the review takes no writes.
	 */
	const moveControl = (file: FileView, on: string | null) => {
		const viewed = data?.files.find((f) => f.index === file.index);
		if (!readyModel || !viewed) return null;
		return (
			<MoveToChapter
				model={readyModel}
				file={viewed}
				page={on}
				head={session?.snapshotHead}
				readOnly={readOnly}
			/>
		);
	};
	/** A file's card: the whole file on All, a chapter's part of it on a chapter's page. */
	const fileDiffOf = (
		file: FileView,
		card: CardId,
		part: FilePart | null,
		sincePart?: SincePart,
	) =>
		data && (
			<FileDiff
				// A new snapshot can reuse an index for another file.
				key={`${data.revision}:${card}`}
				file={file}
				card={card}
				part={part ?? undefined}
				sincePart={sincePart}
				sinceParts={
					sincePart ? sinceChapters?.since.partsOf(file.index) : undefined
				}
				sinceAfter={
					sincePart && sinceChapters
						? (clusters, marks) =>
								sinceChapters.since.partsAfter(file.index, clusters, marks)
						: undefined
				}
				sinceCount={sinceCountOf(file.index, sincePart)}
				sinceChaptersOf={
					sinceChapters && !sincePart
						? (k) => sinceChapters.since.chapterOfPiece(file.index, k)
						: undefined
				}
				// A part, or on All a file cut between chapters (its run chips).
				chapterOf={
					part || (model && model.partsOf(file.index).length > 1)
						? chapterFns(file.index)
						: undefined
				}
				chapterLabel={chapterLabel}
				onChapter={onChapterOf(file.path)}
				extra={
					model ? (
						<>
							<FileChapterChips
								index={file.index}
								part={part}
								model={model}
								// The scissors: that chapter's page, on the file's card.
								onPage={(to, section) =>
									go(to, {
										...(section ? { section } : {}),
										landing: { path: file.path },
									})
								}
								unit={unit}
							/>
							{moveControl(file, page)}
						</>
					) : sinceChapters && !sincePart ? (
						<>
							{/* All in the since view (CAR-538): the chapters of what
							    is new in the file, each opening its since page. */}
							<FileChapterChips
								index={file.index}
								part={null}
								model={sinceChapters.model}
								since={sinceChapters.since}
								onPage={(to, section) =>
									go(to, {
										...(section ? { section } : {}),
										landing: { path: file.path },
									})
								}
								unit={unit}
								ignoreWs={ignoreWs}
							/>
							{moveControl(file, null)}
						</>
					) : sinceChapters ? (
						// A since page (CAR-538): the move takes the file's rows
						// of that page in the viewed patch set (principle 9).
						moveControl(file, sincePage)
					) : undefined
				}
				revision={data.revision}
				unit={unit}
				files={data.files}
				expanded={open === keyOf(card)}
				onExpandedChange={(expanded, auto) => toggleFile(card, expanded, auto)}
				onFinished={() => finished(card)}
				unitsFinish={unitsFinishOf(card, file.index, file.path)}
				ignoreMarksUntil={
					movedOn?.key === keyOf(card) ? movedOn.until : undefined
				}
				otherOpen={openCard !== null && openCard !== card}
				landing={landing?.card === card ? landing : undefined}
				landingBusy={
					hunksFor === file.index && cards.cardFor(file.index) === card
				}
				threads={threads}
				threadsLoading={threadsLoading}
				headSure={headSure}
				since={since ?? undefined}
				sinceInfo={sinceInfoOf(
					file.index,
					file.clusters.filter((c) => c.carried).length,
				)}
				sincePending={sinceView.pending}
				carriesWait={carriesWait}
				sinceFailed={sinceView.error !== null}
				sinceInterdiff={sinceAnswer?.interdiff}
				sinceMarks={data.sinceMarks}
				sincePieces={piecesByFile.get(file.index)}
				counted={
					// The since view counts its units: none here is
					// nothing to read, never the snapshot's numbers.
					sinceAnswer
						? unitsFile(
								file,
								sincePart
									? countedFileUnits(sincePart.units, ignoreWs).units
									: (unitsByFile.get(file.index)?.units ?? []),
							)
						: undefined
				}
				countedLeftOut={
					sinceAnswer
						? sincePart
							? countedFileUnits(sincePart.units, ignoreWs).leftOut
							: (unitsByFile.get(file.index)?.leftOut ?? 0)
						: undefined
				}
				readOnly={readOnly}
				pathFind={find.pathOf(file.index)}
				find={find.diffOf(file.index)}
			/>
		);
	/** A gone file's card (a file only the compared patch set had): on All, and on its chapter's since page. */
	const goneFileOf = (
		file: (typeof gone)[number],
		card: CardId,
		sincePart?: SincePart,
	) =>
		data && (
			<GoneFile
				key={`${data.revision}:gone:${card}`}
				index={file.index}
				card={card}
				landing={landing?.card === card ? landing : undefined}
				path={file.path}
				revision={data.revision}
				since={since as number}
				info={byFile?.get(file.index)}
				sinceMarks={data.sinceMarks}
				pieces={file.pieces}
				readOnly={readOnly}
				files={data.files}
				expanded={open === keyOf(card)}
				onExpandedChange={(expanded) => toggleFile(card, expanded)}
				pathFind={find.pathOf(file.index)}
				find={find.diffOf(file.index)}
				onFinished={() => finished(card)}
				unitsFinish={unitsFinishOf(card, file.index, file.path)}
				ignoreMarksUntil={
					movedOn?.key === keyOf(card) ? movedOn.until : undefined
				}
				threads={threads}
				headSure={headSure}
				sincePart={sincePart}
				sinceParts={
					sincePart ? sinceChapters?.since.partsOf(file.index) : undefined
				}
				sinceAfter={
					sincePart && sinceChapters
						? (clusters, marks) =>
								sinceChapters.since.partsAfter(file.index, clusters, marks)
						: undefined
				}
				chapterLabel={sincePart || sinceChapters ? chapterLabel : undefined}
				onChapter={
					sincePart
						? onChapterOf(file.path)
						: sinceChapters
							? // All's piece chips: the chapter's since page at the file
								// (a gone file's line numbers aren't the page's cards').
								(chapter) => {
									const to = namesModel?.pageOf(chapter);
									if (to === undefined) return;
									go(to, {
										...(to === chapter ? {} : { section: chapter }),
										landing: { path: file.path },
									});
								}
							: undefined
				}
				// All in the since view (CAR-539): its chips, as a kept file's.
				sinceChaptersOf={
					sinceChapters && !sincePart
						? (k) => sinceChapters.since.chapterOfPiece(file.index, k)
						: undefined
				}
				extra={
					sinceChapters && !sincePart ? (
						<FileChapterChips
							index={file.index}
							part={null}
							model={sinceChapters.model}
							since={sinceChapters.since}
							onPage={(to, section) =>
								go(to, {
									...(section ? { section } : {}),
									landing: { path: file.path },
								})
							}
							unit={unit}
							ignoreWs={ignoreWs}
						/>
					) : undefined
				}
			/>
		);
	/** The head a split's text was written on, when that isn't the patch set shown. */
	const textCommit = (patchset: number | undefined) =>
		patchset === undefined || patchset === model?.split.patchset
			? undefined
			: session?.patchsets.find((p) => p.number === patchset)?.head;
	/** A chapter's card, then its files unless its section is folded. */
	const chapterSection = (
		id: string,
		parts: readonly FilePart[],
		progress: Progress,
		sub: boolean,
	) => {
		if (!model || !data || !shownCards) return null;
		const chapter = id === UNPLACED ? null : (findChapter(model, id) ?? null);
		const folded = foldedOf(id);
		return (
			<Fragment key={id}>
				<ChapterCard
					chapter={chapter}
					size={cardSize(parts, data.files)}
					progress={progress}
					unit={unit}
					folded={folded}
					onFold={() => foldSection(id)}
					commit={textCommit(chapter?.intro.patchset)}
					sub={sub}
					{...(chapter === null
						? {
								...(model.split.madeOn !== model.split.patchset
									? { madeOn: model.split.madeOn }
									: {}),
								splitting: chapters.kind === "ready" && chapters.splitting,
								...(askPlace
									? { onPlace: askPlace, placing: placeAsking.waiting }
									: {}),
							}
						: {})}
				/>
				{shownCards
					.filter((c) => c.section === id && !sectionHidden(id))
					.map((c) => {
						const file = data.files.find((f) => f.index === c.index);
						return file ? fileDiffOf(file, c.id, c.part) : null;
					})}
			</Fragment>
		);
	};
	const sections = model && page !== null ? pageSections(model, page) : [];
	// The top card counts the whole page (its size, as its progress).
	const pageParts = model && page !== null ? partsOfPage(model, page) : [];
	const listAt = sinceChapters?.at;
	const chapterList = model ? (
		<ChapterList
			model={model}
			page={page}
			here={here}
			unit={unit}
			onPage={(to, section) => go(to, section ? { section } : {})}
			onClose={() => setListOpen(null)}
		/>
	) : (
		// The since view (CAR-538): the rows count by the since model, with
		// the strip's states; a row opens that chapter's since page.
		sinceChapters &&
		listAt && (
			<ChapterList
				model={sinceChapters.model}
				page={choice.page}
				here={null}
				unit={unit}
				onPage={(to) => choice.go(to)}
				onClose={() => setListOpen(null)}
				since={{
					rows: sinceRows(
						sinceChapters.model,
						sinceChapters.since,
						listAt,
						unit,
						ignoreWs,
						comparedRetry !== undefined,
					),
					all: viewProgress ?? sinceChapters.model.all,
					sectionOf: (section) =>
						sinceSectionLook(
							section,
							sinceChapters.since,
							listAt,
							unit,
							ignoreWs,
							comparedRetry !== undefined,
						),
				}}
			/>
		)
	);
	const pageBody = pageWaits ? (
		<section
			aria-label="Loading the chapter"
			aria-busy="true"
			data-testid="chapter-page-loading"
			className="space-y-3"
		>
			<Spinner label="Loading the chapter" />
			{["w-1/2", "w-2/3", "w-1/3"].map((w) => (
				<div key={w} className="rounded-lg border border-line p-3">
					<SkeletonBar className={`h-4 ${w}`} />
				</div>
			))}
		</section>
	) : model && page !== null ? (
		<>
			{/* The page's own card: its own rows' section, or the chapter's card alone. */}
			{sections.some((s) => s.id === page)
				? null
				: chapterSection(
						page,
						pageParts,
						pageCount?.progress ?? reviewProgress([]),
						false,
					)}
			{sections.map((s) =>
				chapterSection(
					s.id,
					s.id === page ? pageParts : s.parts,
					s.id === page
						? (model.chapters.find((c) => c.chapter.id === page)?.progress ??
								s.progress)
						: s.progress,
					s.id !== page,
				),
			)}
			<div id="files-chapter-foot">
				<ChapterFoot
					next={footNext(model, nextUnread(model, page, footLeft), unit)}
					onNext={() => {
						const next = nextUnread(model, page, footLeft);
						if (next !== undefined) go(next);
						else void navigate({ to: "/r/$id/verdict", params: { id } });
					}}
					onList={openList}
					ignoreClicksUntil={verdictGuard}
				/>
			</div>
		</>
	) : null;
	// A chapter's since page (CAR-538): the chapter's card, then what is new
	// in it ("new": a card per since part, its subchapters' under their
	// own cards), or the line that says there is nothing ("none"), or that
	// the push emptied it ("emptied"; its removed pieces are its cards).
	const sinceBody =
		sinceChapters && sincePage !== null && sinceView0 && data
			? (() => {
					const { since: sm, model: split, at } = sinceChapters;
					// Emptied by the push, whatever it has left to read: its
					// removed pieces are its cards, under the line that says so.
					const state = sm.emptied(sincePage) ? "emptied" : sm.state(sincePage);
					const chapterOf = (sid: string) =>
						sid === UNPLACED ? null : (findChapter(split, sid) ?? null);
					const fullParts = (sid: string): readonly FilePart[] =>
						sid === sincePage
							? partsOfPage(split, sincePage)
							: (pageSections(split, sincePage).find((x) => x.id === sid)
									?.parts ?? []);
					const card = (sid: string, sub: boolean) => (
						<ChapterCard
							key={`card:${sid}`}
							chapter={chapterOf(sid)}
							size={cardSize(fullParts(sid), data.files)}
							progress={sm.progress(sid, unit, ignoreWs)}
							unit={unit}
							folded={sinceFolded(sid)}
							onFold={() => foldSince(sid)}
							commit={textCommit(chapterOf(sid)?.intro.patchset)}
							sub={sub}
							{...(sid === UNPLACED
								? {
										splitting: chapters.kind === "ready" && chapters.splitting,
										...(askPlace
											? { onPlace: askPlace, placing: placeAsking.waiting }
											: {}),
									}
								: {})}
						/>
					);
					const shownCards = sinceShown ?? [];
					const rows: ReactNode[] = [card(sincePage, false)];
					if (!sinceFolded(sincePage)) {
						// The compared split couldn't be read: what the page
						// would say of it ("nothing new", its gone pieces) rests on
						// missing data, so it says that instead, as the strip does.
						if (comparedRetry && at) {
							rows.push(
								<p
									key="since-compared-failed"
									data-testid="chapter-since-compared-failed"
									className="flex flex-wrap items-center gap-x-1 px-1"
								>
									<ComparedFailed
										from={at.from}
										testId="chapter-since-compared-failed-icon"
									/>
									<button
										type="button"
										onClick={comparedRetry}
										aria-label={`Retry PS${at.from}'s chapters`}
										className="h-10 shrink-0 rounded-md px-3 text-sm font-medium text-link hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
									>
										Retry
									</button>
								</p>,
							);
						}
						if (comparedRetry) failedOn.current = sincePage;
						else if (failedOn.current !== sincePage) failedOn.current = null;
						if (
							!comparedRetry &&
							state === "new" &&
							failedOn.current === sincePage
						) {
							rows.push(
								<div
									key="since-compared-failed"
									aria-hidden
									data-testid="chapter-since-failed-slot"
									className="h-10"
								/>,
							);
						}
						if (state === "emptied" || (state === "none" && !comparedRetry)) {
							rows.push(
								<p
									key="since-none"
									data-testid="chapter-since-empty"
									className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-sm text-ink-soft"
								>
									{state === "none" ? (
										<>
											<span>{`nothing new since PS${at?.from ?? ""}`}</span>
											<button
												type="button"
												onClick={() =>
													pickedComparison.setBase({ kind: "branch" })
												}
												className="inline-flex min-h-10 items-center rounded-md px-2 text-accent underline hover:bg-overlay focus-visible:outline-2"
											>
												Read the whole chapter
											</button>
										</>
									) : (
										<span>{`PS${at?.to ?? ""} removed its lines`}</span>
									)}
								</p>,
							);
						}
						const carded = new Set([sincePage]);
						for (const c of shownCards) {
							const section = c.part.chapter;
							if (!carded.has(section)) {
								carded.add(section);
								rows.push(card(section, true));
							}
							if (sinceFolded(section)) continue;
							if (c.gone) {
								const g = gone.find((x) => x.index === c.index);
								if (g) rows.push(goneFileOf(g, c.id, c.part));
								continue;
							}
							const file = data.files.find((f) => f.index === c.index);
							if (file) rows.push(fileDiffOf(file, c.id, null, c.part));
						}
					}
					// The foot (step 2's): Next by what is new in each chapter.
					const nextPage = sinceNextUnread(
						split,
						sm,
						sincePage,
						footSinceLeft,
						readOnly,
					);
					return (
						<section
							aria-label="Chapter, since"
							data-testid="chapter-since-page"
							data-state={state}
							className="space-y-3"
						>
							{rows}
							<div id="files-chapter-foot">
								<ChapterFoot
									next={sinceFootNext(split, sm, nextPage, unit, ignoreWs)}
									onNext={() => {
										if (nextPage !== undefined) go(nextPage);
										else
											void navigate({ to: "/r/$id/verdict", params: { id } });
									}}
									onList={openList}
									ignoreClicksUntil={verdictGuard}
								/>
							</div>
						</section>
					);
				})()
			: null;
	return (
		<PeopleProvider threads={allThreads}>
			<PlacementProvider value={placementInfo}>
				<MoveWritesProvider value={moveWrites}>
					<AgentPlacingProvider value={agentPlacing}>
						<SendViewProvider value={sendView}>
							<ShowVersionProvider value={showVersion}>
								<section
									aria-label="Files changed"
									style={{ "--files-bar": `${barHeight}px` } as CSSProperties}
								>
									<h2 className="sr-only">Files changed</h2>
									<MoveUndoToast />
									{/* The graph needs the session alone: it never waits for the diff.
									    Its frame holds its place until then (CAR-600). */}
									{sessionRead.isPending && <PatchsetGraphLoading />}
									{session &&
										(session.preset ? (
											// A preset's stamp beside the graph (CAR-334).
											<div className="flex items-start gap-1">
												<div className="min-w-0 flex-1">
													<PatchsetGraph
														session={session}
														comparison={pickedComparison}
														live={live}
														older={commit?.older}
													/>
												</div>
												<PresetStamp session={session} />
											</div>
										) : (
											<PatchsetGraph
												session={session}
												comparison={pickedComparison}
												live={live}
												older={commit?.older}
											/>
										))}
									{(review.isPending || (served && !servedRaw)) && (
										<FilesSkeleton first={!shownOnce.current} />
									)}
									{review.isError &&
										(session &&
										comparison.viewing?.kind === "head" &&
										isCommitGone(review.error) ? (
											<CodeGone
												pr={session.pr}
												commit={comparison.viewing.oid}
											/>
										) : (
											<ErrorMessage error={review.error} />
										))}
									{data && (
										<>
											{/* Only while this page shows: kept but hidden, it must not
						    put the bar in App's slot over another page. */}
											{find.state.open && active && (
												// At the very top of the page, above the app header (App's
												// FindSlot), pushing it down by its own height; sticks there
												// (typing and stepping never move it), the stack under it.
												// A phone's takes the header's place.
												// The page shown: a chapter's (or its skeleton, so the
												// box keeps its width when it lands), never All.
												<FindFloat wide={page !== null || pageWaits}>
													<FindBar
														term={find.state.term}
														onTerm={findState.setTerm}
														// A chapter's page whose split is on its way: the
														// search hasn't run against the page (no "0 of 0").
														count={
															pageWaits && find.count
																? { at: 0, of: 0 }
																: find.count
														}
														searching={find.searching || pageWaits}
														elsewhere={pageWaits ? 0 : find.elsewhere}
														onElsewhere={findElsewhere}
														failed={find.failed}
														onRetry={find.retry}
														onNext={() => stepFind(1)}
														onPrevious={() => stepFind(-1)}
														onClose={closeFind}
														focusSeq={focusSeq}
														matchCase={find.matchCase}
														onMatchCase={find.setMatchCase}
													/>
												</FindFloat>
											)}
											{/* Chapters (CAR-537): between the graph and the bar, scrolling away with the graph. */}
											<div className="relative">
												<Strip
													state={chapters}
													page={inSince ? choice.page : page}
													unit={unit}
													onPage={(to) => choice.go(to)}
													onList={
														inSince && !sinceChapters?.at
															? undefined
															: openStripList
													}
													all={viewProgress ?? undefined}
													ignoreWs={ignoreWs}
													{...(readOnly
														? {}
														: {
																// Removed (CAR-539): All, the address without
																// `chapter`, and no "gone" hint.
																onRemoved: () =>
																	choice.go(null, { replace: true }),
															})}
												/>
												{listOpen === "strip" && chapterList}
											</div>
											<ProgressBar
												ref={bar}
												progress={
													(sinceChapters && sincePage !== null
														? sinceChapters.since.progress(
																sincePage,
																unit,
																ignoreWs,
															)
														: undefined) ??
													pageCount?.progress ??
													viewProgress ??
													data.progress
												}
												whitespaceLeftOut={
													pageCount
														? ignoreWs
															? pageCount.leftOut
															: undefined
														: sinceChapters && sincePage !== null
															? sincePageLeftOut
															: whitespaceLeftOut
												}
												pending={progressPending || pageWaits}
												instead={
													pageCount
														? pageCount.progress.clusters.total === 0
															? "empty"
															: undefined
														: progressInstead
												}
												view={`${since ?? "full"}|${readOnlyOf ?? "latest"}|${ignoreWs}${
													page === null ? "" : `|${page}`
												}`}
												lead={
													model ? (
														<ChapterChip
															model={model}
															page={page}
															onOpen={toggleChipList}
															unit={unit}
														>
															{listOpen === "chip" && chapterList}
														</ChapterChip>
													) : chapters.kind === "loading" && !inSince ? (
														<span
															role="status"
															aria-busy="true"
															aria-label="Loading chapters"
															data-testid="chapter-chip-loading"
															className={`flex ${CHIP_HEIGHT} ${CHIP_SLOT} items-center`}
														>
															<SkeletonBar className="h-3 w-full" />
														</span>
													) : undefined
												}
												unit={unit}
												onUnitChange={setUnit}
												toRead={pageCount ? undefined : toRead}
												note={
													earlierReview !== null ? (
														<p
															data-testid="read-only-note"
															className="mt-1 flex min-h-8 flex-wrap items-center gap-2 text-xs"
														>
															<span className="inline-flex h-5 items-center rounded-full border border-faint px-2 text-[11px] whitespace-nowrap text-faint">
																Earlier review · read-only
															</span>
															{earlierReview.current && (
																<a
																	href={currentReviewHref(
																		earlierReview.current,
																	)}
																	className="inline-flex min-h-10 items-center rounded-md px-2 font-medium text-link underline hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
																>
																	Current review
																</a>
															)}
														</p>
													) : (
														readOnlyOf !== null && (
															<p
																data-testid="read-only-note"
																className="mt-1 flex min-h-8 flex-wrap items-center gap-2 text-xs"
															>
																<Tooltip content="An earlier patch set, exactly as you reviewed it: marks are locked, replies still send">
																	{(trigger) => (
																		<span
																			{...trigger}
																			// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
																			tabIndex={0}
																			className="inline-flex h-5 items-center rounded-full border border-faint px-2 text-[11px] whitespace-nowrap text-faint focus-visible:outline-2 focus-visible:outline-accent"
																		>
																			PS{readOnlyOf} · as reviewed · read-only
																		</span>
																	)}
																</Tooltip>
																<button
																	type="button"
																	onClick={() =>
																		latest !== null &&
																		pickedComparison.setViewing({
																			kind: "patchset",
																			number: latest,
																		})
																	}
																	className="inline-flex min-h-8 items-center rounded-md px-2 font-medium text-link underline hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
																>
																	Back to PS{latest}
																</button>
															</p>
														)
													)
												}
											>
												{/* Every count and bubble waits on them (principle 8). Its
							    place is kept, so the bar moves nothing when it goes. */}
												{artView && !progressPending && (
													<InconclusiveCount
														count={artView.inconclusive[unit]}
														unit={unit}
													/>
												)}
												<span className="flex h-4 w-4 shrink-0 items-center">
													{threadsLoading && (
														<Spinner label="Loading comments" />
													)}
												</span>
											</ProgressBar>
											{/* The preset's banner, as on the Overview (CAR-334). */}
											<PresetBanner className="mt-3" />
											{session && (
												<CommitNotice pr={session.pr} commit={commit} />
											)}
											{/* Ready to merge: under the progress bar, the since view's too (CAR-454). */}
											<MergeBlock page="files" className="mt-3" />
											{stale && (
												<p
													role="status"
													className="mt-3 rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-sm text-ink"
												>
													{STALE_MESSAGE}
													{stale.dropped > 0 && " Unsaved changes dropped."}
												</p>
											)}
											{threadsFailed && (
												// Not "no threads": they couldn't be read (flag uncertainty).
												<p
													data-testid="threads-failed"
													className="mt-3 flex min-h-10 items-center gap-2 rounded-md border border-warn/30 bg-warn/10 px-3 text-sm text-ink"
												>
													<LabeledIcon
														icon={AlertIcon}
														label={`Review threads couldn't be read: ${threadsFailed.message}`}
														className="text-warn"
													/>
													Threads not shown
												</p>
											)}
											{landing && landing.index === null && (
												<p
													role="status"
													data-testid="landing-hint"
													className="mt-3 flex items-center gap-2 rounded-md border border-line bg-band px-3 py-2 text-sm text-muted"
												>
													<InfoIcon
														aria-hidden
														className="shrink-0 text-accent"
													/>
													<span className="min-w-0 break-all">
														<code className="font-mono text-ink-soft">
															{landing.path}
														</code>{" "}
														isn't in this diff
													</span>
												</p>
											)}
											{page === null && choice.gone && (
												<p
													role="status"
													data-testid="chapter-gone-hint"
													className="mt-3 flex items-center gap-2 rounded-md border border-line bg-band px-3 py-2 text-sm text-muted"
												>
													<InfoIcon
														aria-hidden
														className="shrink-0 text-accent"
													/>
													That chapter is gone
												</p>
											)}
											{sinceView.error && (
												<p
													data-testid="since-failed"
													className="mt-3 flex min-h-10 items-center gap-2 rounded-md border border-bad/30 bg-bad/10 px-3 text-sm text-ink"
												>
													<LabeledIcon
														icon={AlertIcon}
														label={`What changed couldn't be computed: ${sinceView.error.message}`}
														className="text-bad"
													/>
													Changes since PS{sinceView.from} not computed
												</p>
											)}
											{emptySince && (
												<p
													data-testid="since-empty-all"
													// Green only when the full diff has nothing left
													// either: lines left unreviewed at PS n and untouched
													// since are no "done" (CAR-444), muted, never named.
													data-tone={fullDone ? "ok" : "muted"}
													className={`mt-3 flex min-h-10 items-center gap-2 rounded-md border px-3 text-sm text-ink ${
														fullDone
															? "border-ok/30 bg-ok/10"
															: "border-line bg-overlay"
													}`}
												>
													{emptySince}
													{(whitespaceLeftOut ?? 0) > 0 && (
														<WhitespaceLeftOut count={whitespaceLeftOut ?? 0} />
													)}
												</p>
											)}
											{artifactsWait ? (
												// The artifacts come first in the list: a review with some
												// waits for them, so they never push the files down, and
												// never reads "no files" meanwhile (CAR-600).
												<FilesListLoading />
											) : data.files.length === 0 &&
												gone.length === 0 &&
												artFiles.length === 0 ? (
												<>
													<p className="mt-4 text-muted">
														<SkullGlyph className="mr-1.5" />
														This PR changes no files.
													</p>
													{/* Room for the placing spinner, laid over its gap. */}
													<div className="mt-3">{notInComparison}</div>
													<FilesVerdict
														threads={allThreads}
														settled={firstOpenSettled}
														ignoreClicksUntil={verdictGuard}
													/>
												</>
											) : (
												<div className="mt-4 flex">
													{/* The handle's 1rem is the gap to the diffs. */}
													{wide && <TreeColumn tree={tree} />}
													<div
														ref={diffs}
														// Room for the floating Files button, and for the save notices
														// (--sync-notices, SyncNotices): the last header can always
														// scroll clear of them; and on touch for the selection bar
														// under a selection in the last line (--selection-room).
														style={{
															paddingBottom: `max(${wide ? "0px" : "5rem"}, var(--sync-notices, 0px), var(--selection-room, 0px))`,
														}}
														className="min-w-0 flex-1 space-y-3"
													>
														{page === null &&
														sincePage === null &&
														!pageWaits ? (
															<>
																{artSections && (
																	<>
																		<h3
																			data-testid="artifacts-heading"
																			className="pt-1 text-xs font-semibold tracking-[0.18em] text-label uppercase"
																		>
																			<FiligreeLabel label="Review Artifacts" />
																		</h3>
																		{advancedOn && artView?.writable && (
																			<UploadButton />
																		)}
																		{artifacts.error && (
																			<ErrorMessage error={artifacts.error} />
																		)}
																		<GithubStatus github={artifacts.github} />
																		{/* No threads on an artifact (source.tsx), its marks its own. */}
																		<ReviewSourceProvider
																			value={ARTIFACTS_SOURCE}
																		>
																			{artFiles.map((file) => {
																				const card = cards.cardFor(file.index);
																				if (card === undefined) return null;
																				return (
																					<FileDiff
																						key={`${artView?.revision}:${card}`}
																						file={file}
																						card={card}
																						revision={artView?.revision ?? ""}
																						unit={unit}
																						expanded={open === keyOf(card)}
																						onExpandedChange={(
																							expanded,
																							auto,
																						) =>
																							toggleFile(card, expanded, auto)
																						}
																						onFinished={() => finished(card)}
																						ignoreMarksUntil={
																							movedOn?.key === keyOf(card)
																								? movedOn.until
																								: undefined
																						}
																						otherOpen={
																							openCard !== null &&
																							openCard !== card
																						}
																						readOnly={
																							readOnly ||
																							!artView?.writable ||
																							file.artifact.unreadable
																						}
																						pathFind={find.pathOf(file.index)}
																						find={find.diffOf(file.index)}
																						extra={
																							<ArtifactIcons
																								file={file}
																								githubUrl={artView?.github.url}
																								sync={artView?.sync?.find(
																									(x) =>
																										x.path ===
																										file.artifact.path,
																								)}
																								writable={artView?.writable}
																							/>
																						}
																						notes={(sideBySide) => (
																							<ArtifactOutdatedNotes
																								file={file}
																								sideBySide={sideBySide}
																							/>
																						)}
																					/>
																				);
																			})}
																		</ReviewSourceProvider>
																		{files.length > 0 && (
																			<h3
																				data-testid="files-divider"
																				className="pt-1 text-xs font-semibold tracking-[0.18em] text-label uppercase"
																			>
																				<FiligreeLabel label="Files" />
																			</h3>
																		)}
																	</>
																)}
																{files.map((file) => {
																	const card = cards.cardFor(file.index);
																	if (card === undefined) return null;
																	return fileDiffOf(file, card, null);
																})}
																{/* Files only the compared patch set had something reviewed in: their gone clusters. */}
																{gone.map((file) => {
																	const card = cards.cardFor(file.index);
																	if (card === undefined) return null;
																	return goneFileOf(file, card);
																})}
																{/* Threads whose file isn't in this comparison at all. */}
																{notInComparison}
																{/* After the last file: the verdict (the padding above keeps it clear of the Files button). */}
																<FilesVerdict
																	threads={allThreads}
																	settled={firstOpenSettled}
																	ignoreClicksUntil={verdictGuard}
																/>
															</>
														) : (
															(sinceBody ?? pageBody)
														)}
													</div>
												</div>
											)}
											{active && <MoveBar />}
											<LayoutToast />
											<FilesAddress
												active={active}
												landed={landed}
												holding={landed !== pendingSeq}
												returned={returned}
												seenNav={seenNav}
												state={addressState}
												current={openPath}
											/>
											<SelectionBar
												files={data.files}
												gonePaths={gonePaths}
												commit={agentHead}
												headSure={headSure}
												readOnly={readOnly}
												revision={data.revision}
												since={since !== null}
												chapterPage={page !== null}
												earlier={
													since === null
														? undefined
														: session?.patchsets.find((p) => p.number === since)
																?.head
												}
											/>
											{!wide &&
												(data.files.length > 0 ||
													gone.length > 0 ||
													artFiles.length > 0) && (
													<>
														<FilesFab onOpen={openSheet} />
														<FilesSheet
															open={sheetOpen}
															onClose={() => setSheetOpen(false)}
														>
															{tree}
														</FilesSheet>
													</>
												)}
										</>
									)}
								</section>
							</ShowVersionProvider>
						</SendViewProvider>
					</AgentPlacingProvider>
				</MoveWritesProvider>
			</PlacementProvider>
		</PeopleProvider>
	);
}

/**
 * The find bar's frame (`data-find-float`): a strip across the top of the
 * page, in App's slot (FindSlot; in place without one), the controls at its
 * right on a wide screen. While it is mounted, a phone's app header leaves
 * the layout for it (findFloat).
 */
function FindFloat({
	children,
	wide,
}: {
	children: ReactNode;
	/** A chapter's page: room for "+N elsewhere" beside the box (CAR-537). */
	wide?: boolean;
}) {
	useFindFloatShown();
	const slot = useContext(FindSlot);
	const strip = (
		<div
			data-find-float
			className="border-b border-line bg-surface shadow-header"
		>
			<div className="mx-auto flex max-w-screen-2xl justify-end sm:px-6">
				<div
					className={`w-full sm:max-w-full ${wide ? "sm:w-[38rem]" : "sm:w-[28rem]"}`}
				>
					{children}
				</div>
			</div>
		</div>
	);
	return slot ? createPortal(strip, slot) : strip;
}
