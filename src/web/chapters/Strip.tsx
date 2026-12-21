/**
 * The strip of chapters (CAR-537, spec "The strip", mockups section 6):
 * one row on Files changed between the patch sets and the progress bar.
 * Drawn from props alone. Loading never looks empty (principle 8): the
 * row holds skeletons until the split is read, never a 0 or "no
 * chapters". Unplaced is there whenever the model has one (principle 2).
 * Progress is only shown here: nothing marks anything.
 */
import {
	AlertIcon,
	BookIcon,
	CheckIcon,
	FileDirectoryIcon,
	ToolsIcon,
} from "@primer/octicons-react";
import type { ReactNode } from "react";
import type { Progress } from "../../shared/types";
import { barCount, hiddenLeftNote, Meter } from "../files/ProgressBar";
import { clustersLeft, pageCounts, type Unit, unitWord } from "../files/unit";
import { SkeletonBar, Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { NOT_PHONE, useMedia } from "../useMedia";
import { type SplitModel, UNPLACED } from "./model";
import {
	chapterName,
	count,
	emptiedChapter,
	finished,
	leftOf,
	type PageItem,
	pageItems,
	placedWords,
	progressWords,
	warns,
} from "./names";
import { SparkMenu } from "./SparkMenu";
import type { SinceModel } from "./sinceModel";
import type { ChaptersState } from "./useChapters";

const SPLITTING = "Splitting into chapters…";

const ROW =
	"flex h-12 min-w-0 items-center gap-1 overflow-x-auto overflow-y-hidden overscroll-x-contain py-1";

const ITEM =
	"flex h-10 min-w-10 shrink-0 flex-col justify-center gap-1 rounded-md px-2 text-sm hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent aria-[current=page]:bg-overlay";

export function Strip(props: {
	state: ChaptersState;
	/** The page shown: a top-level chapter's id, UNPLACED, or null for All. */
	page: string | null;
	unit: Unit;
	onPage: (page: string | null) => void;
	/** Opens the chapter list; absent where there is none yet (the since view): no list button. */
	onList?: () => void;
	/** The since view: All's progress, as the bar counts it. */
	all?: Progress;
	/** "Ignore whitespace", as the bar counts. */
	ignoreWs?: boolean;
	/**
	 * The review takes the reviewer's chapters writes here: the spark's
	 * menu, and what to do once the split is removed. Absent: no menu (an
	 * earlier patch set or review).
	 */
	onRemoved?: () => void;
}) {
	const { state } = props;
	const phone = !useMedia(NOT_PHONE);
	if (state.kind === "off") return null;
	if (state.kind === "none") {
		if (!state.splitting) return null;
		return (
			<nav
				aria-label="Chapters"
				data-testid="chapter-strip"
				data-state="splitting"
				className={ROW}
			>
				<Book />
				<Spinner label={SPLITTING} testId="chapter-strip-splitting">
					<span className="text-sm">{SPLITTING}</span>
				</Spinner>
			</nav>
		);
	}
	if (state.kind === "loading")
		return (
			<nav
				aria-label="Chapters"
				aria-busy="true"
				data-testid="chapter-strip"
				data-state="loading"
				className={ROW}
			>
				<Book />
				<Spinner label="Loading chapters" size={14} />
				{["w-16", "w-28", "w-24", "w-20"].map((w) => (
					<span
						key={w}
						data-testid="chapter-strip-skeleton"
						className="flex h-10 shrink-0 flex-col justify-center gap-1 px-2"
					>
						<SkeletonBar className={w} />
						<SkeletonBar className="h-1 w-full" />
					</span>
				))}
			</nav>
		);
	if (state.kind === "failed")
		return (
			<nav
				aria-label="Chapters"
				data-testid="chapter-strip"
				data-state="failed"
				className={ROW}
			>
				<Book />
				<span role="alert" className="flex items-center gap-1 text-sm text-bad">
					<AlertIcon size={14} aria-hidden />
					Chapters didn't load
				</span>
				{state.retry && (
					<button
						type="button"
						onClick={state.retry}
						className="h-10 shrink-0 rounded-md px-3 text-sm font-medium text-link hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
					>
						Retry
					</button>
				)}
			</nav>
		);
	const { model, since } = state;
	const items = pageItems(model);
	const sinceAt = state.sinceAt ?? { from: 0, to: 0 };
	const all = since && props.all ? props.all : model.all;
	// The since view's All before its progress is in: a skeleton holds the
	// count's place, never the full diff's numbers (principle 8).
	const allPending = since !== undefined && props.all === undefined;
	const allLeft = leftOf(all, props.unit);
	// Every counted line read, a rename or mode change still left: its note
	// in place of the tally, never a finished-looking "N / N" (principle 2).
	const allHidden = allPending ? null : hiddenLeftNote(all, props.unit);
	return (
		<nav
			aria-label="Chapters"
			data-testid="chapter-strip"
			data-state="ready"
			className={ROW}
		>
			{props.onList ? (
				<Tooltip content="All chapters" describe={false}>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							aria-label="All chapters"
							aria-haspopup="dialog"
							data-chapter-list-opener
							onClick={props.onList}
							className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-ink-soft hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
						>
							<BookIcon aria-hidden />
						</button>
					)}
				</Tooltip>
			) : (
				<Book />
			)}
			<Item
				name={
					allPending
						? "All, counting"
						: since
							? `All, ${allLeft > 0 ? toRead(allLeft, props.unit) : (allHidden ?? progressWords(all, props.unit))}`
							: `All, ${progressWords(all, props.unit)}${allHidden ? `, ${allHidden}` : ""}`
				}
				tip={allHidden ? `Every file · ${allHidden}` : "Every file"}
				current={props.page === null}
				progress={all}
				unit={props.unit}
				onClick={() => props.onPage(null)}
				testId="chapter-strip-all"
			>
				<span className="flex items-center gap-1">
					<FileDirectoryIcon size={14} aria-hidden />
					All
					{allPending ? (
						<span
							data-testid="chapter-strip-tally-loading"
							className="flex w-10 shrink-0"
						>
							<SkeletonBar className="w-full" />
						</span>
					) : since && allLeft > 0 ? (
						<span
							data-testid="chapter-strip-count"
							className="shrink-0 text-xs font-semibold text-warn tabular-nums"
						>
							{count(allLeft)}
						</span>
					) : allHidden ? (
						<HiddenNote text={allHidden} className="min-w-10" />
					) : (
						// The skeleton's slot: the count lands where it was.
						<Tally
							text={barCount(all, props.unit, true)}
							className="min-w-10"
						/>
					)}
				</span>
			</Item>
			<span aria-hidden className="mx-1 h-6 w-px shrink-0 bg-line" />
			{items.map((item) =>
				since ? null : (
					<PageButton
						key={item.id}
						item={item}
						look={fullLook(item, props.unit)}
						current={props.page === item.id}
						phone={phone}
						unit={props.unit}
						onPage={props.onPage}
					/>
				),
			)}
			{since &&
				sinceItems(model, since, props.unit, props.ignoreWs ?? false).map(
					(item) =>
						item.id === UNPLACED &&
						item.progress.clusters.total === 0 &&
						!state.comparedFailed ? null : (
							<PageButton
								key={item.id}
								item={item}
								look={sinceLook(
									item,
									since,
									sinceAt,
									props.unit,
									state.comparedFailed !== undefined,
								)}
								current={props.page === item.id}
								phone={phone}
								unit={props.unit}
								onPage={props.onPage}
							/>
						),
				)}
			{since && state.comparedFailed && <ComparedFailed from={sinceAt.from} />}
			{since && state.comparedFailed && (
				<button
					type="button"
					onClick={state.comparedFailed}
					aria-label={`Retry PS${sinceAt.from}'s chapters`}
					data-testid="chapter-strip-compared-retry"
					className="h-10 shrink-0 rounded-md px-3 text-sm font-medium text-link hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
				>
					Retry
				</button>
			)}
			{props.onRemoved && (
				<SparkMenu model={model} onRemoved={props.onRemoved} />
			)}
			{state.splitting && (
				<Spinner
					label={placedWords(model)}
					testId="chapter-strip-splitting"
					className="px-2"
				>
					<span className="text-sm whitespace-nowrap">{SPLITTING}</span>
				</Spinner>
			)}
		</nav>
	);
}

/** A page's reviewed-of-total beside its title: kept whole, the title truncates first. */
function Tally(props: { text: string; className?: string }) {
	return (
		<span
			data-testid="chapter-strip-tally"
			className={`shrink-0 text-xs whitespace-nowrap text-muted tabular-nums ${props.className ?? ""}`}
		>
			{props.text}
		</span>
	);
}

/**
 * Changes the unit can't count (a rename, a mode change) left with every
 * counted one read: the bar's note (CAR-532), in the tally's place.
 */
function HiddenNote(props: { text: string; className?: string }) {
	return (
		<span
			data-testid="chapter-strip-hidden-left"
			className={`flex shrink-0 items-center gap-0.5 text-xs whitespace-nowrap text-warn ${props.className ?? ""}`}
		>
			<AlertIcon size={12} aria-hidden />
			{props.text}
		</span>
	);
}

/**
 * The look with the bar's note (CAR-532) where something is left that the
 * unit doesn't count: in its name, its tip, and in place of its count.
 */
function withHidden(look: Look, progress: Progress, unit: Unit): Look {
	const hidden = hiddenLeftNote(progress, unit);
	if (!hidden) return look;
	return {
		...look,
		name: look.name.includes(hidden) ? look.name : `${look.name}, ${hidden}`,
		tip: `${look.tip} · ${hidden}`,
		hidden,
	};
}

function Book() {
	return (
		<span className="flex h-10 w-10 shrink-0 items-center justify-center text-muted">
			<BookIcon aria-hidden />
		</span>
	);
}

/** How a page's item reads: its name, tip, count and whether it is dimmed. */
export interface Look {
	name: string;
	tip: string;
	done: boolean;
	/** Nothing to read here (dimmed): never unfinished, never a tick. */
	dim: boolean;
	/** The push emptied it: its title struck. */
	struck: boolean;
	/** A count beside the title: Unplaced's lines, or what is left of what is new. */
	count?: number;
	/** The count in the warning colour: new lines to read. */
	countNew?: boolean;
	/**
	 * Reviewed of total in the bar's unit, as the bar writes it (CAR-539:
	 * every chapter shows its progress count), where no `count` is shown.
	 */
	tally?: string;
	/**
	 * Left that the unit doesn't count (a rename, a mode change: the bar's
	 * "1 file left"): shown in place of `count` and `tally`.
	 */
	hidden?: string;
	/** What it says rests on the compared split, which couldn't be read: an alert, never "nothing new". */
	failed?: boolean;
}

/** An item of the full diff's strip. */
function fullLook(item: PageItem, unit: Unit): Look {
	return withHidden(fullLookOf(item, unit), item.progress, unit);
}

function fullLookOf(item: PageItem, unit: Unit): Look {
	const words = progressWords(item.progress, unit);
	if (item.id === UNPLACED)
		return {
			name: `Unplaced, ${item.lines > 0 ? `${count(item.lines)} ${item.lines === 1 ? "line" : "lines"}, ` : ""}${words}`,
			tip: "In no chapter",
			done: finished(item.progress),
			dim: false,
			struck: false,
			...(item.lines > 0 ? { count: item.lines } : {}),
		};
	const name = chapterName(item.chapter);
	// An emptied chapter (CAR-538): dimmed and struck, never unfinished.
	if (
		item.chapter &&
		emptiedChapter(item.chapter) &&
		item.progress.clusters.total === 0
	)
		return {
			name: `${name}, No lines`,
			tip: `${name} · No lines`,
			done: false,
			dim: true,
			struck: true,
		};
	return {
		name: `${name}, ${words}`,
		tip: name,
		done: finished(item.progress),
		dim: false,
		struck: false,
		tally: barCount(item.progress, unit, true),
	};
}

/** "7 lines to read". */
const toRead = (n: number, unit: Unit): string =>
	`${count(n)} ${unitWord(unit, n)} to read`;

/**
 * The since view's pages as the strip shows them (CAR-538), each with its
 * look (new, nothing new, emptied, failed): the chapter list's rows too.
 * Unplaced only when it holds something new, or the compared split failed.
 */
export function sinceRows(
	model: SplitModel,
	since: SinceModel,
	at: { from: number; to: number },
	unit: Unit,
	ignoreWs: boolean,
	comparedFailed: boolean,
): { item: PageItem; look: Look }[] {
	return sinceItems(model, since, unit, ignoreWs)
		.filter(
			(item) =>
				item.id !== UNPLACED ||
				item.progress.clusters.total > 0 ||
				comparedFailed,
		)
		.map((item) => ({
			item,
			look: sinceLook(item, since, at, unit, comparedFailed),
		}));
}

/**
 * A subchapter's row in the since view's chapter list (CAR-538): its
 * progress by the since model, and the strip's look for it (nothing new,
 * emptied, failed), so a row never reads "nothing to read" on missing data.
 */
export function sinceSectionLook(
	section: { id: string; chapter: PageItem["chapter"] },
	since: SinceModel,
	at: { from: number; to: number },
	unit: Unit,
	ignoreWs: boolean,
	comparedFailed: boolean,
): { progress: Progress; look: Look } {
	const progress = since.progress(section.id, unit, ignoreWs);
	const item: PageItem = {
		id: section.id,
		chapter: section.chapter,
		progress,
		lines: progress.lines.total,
		model: null,
	};
	return {
		progress,
		look: sinceLook(item, since, at, unit, comparedFailed),
	};
}

/** The since view's pages (CAR-538): the strip's chapters, with what is new in each. */
function sinceItems(
	model: SplitModel,
	since: SinceModel,
	unit: Unit,
	ignoreWs: boolean,
): PageItem[] {
	return pageItems(model)
		.concat(
			model.unplaced
				? []
				: [
						{
							id: UNPLACED,
							chapter: null,
							progress: model.all,
							lines: 0,
							model: null,
						},
					],
		)
		.map((item) => {
			const progress = since.progress(item.id, unit, ignoreWs);
			return { ...item, progress, lines: progress.lines.total };
		});
}

/** An item of the since view's strip (mockup frames 2 to 4). */
function sinceLook(
	item: PageItem,
	since: SinceModel,
	at: { from: number; to: number },
	unit: Unit,
	comparedFailed = false,
): Look {
	const look = sinceLookOf(item, since, at, unit, comparedFailed);
	// It couldn't be read: the alert says so, never a note on missing data.
	if (look.failed) return look;
	return withHidden(look, item.progress, unit);
}

function sinceLookOf(
	item: PageItem,
	since: SinceModel,
	at: { from: number; to: number },
	unit: Unit,
	comparedFailed: boolean,
): Look {
	const left = leftOf(item.progress, unit);
	const done = finished(item.progress);
	if (item.id === UNPLACED)
		return {
			name: `Unplaced, ${left > 0 ? toRead(left, unit) : (hiddenLeftNote(item.progress, unit) ?? progressWords(item.progress, unit))}`,
			tip: "In no chapter",
			done,
			dim: false,
			struck: false,
			...(left > 0 ? { count: left } : {}),
		};
	const name = chapterName(item.chapter);
	if (since.emptied(item.id)) {
		const removed = `PS${at.to} removed its lines`;
		return {
			name: `${name}, ${removed}${left > 0 ? `, ${toRead(left, unit)}` : ""}`,
			tip: `${name} · ${removed}${left > 0 ? ` · ${count(left)} to read` : ""}`,
			done: false,
			dim: true,
			struck: true,
			...(left > 0 ? { count: left, countNew: true } : {}),
		};
	}
	// Nothing new, or only whitespace with Ignore whitespace on: nothing to read.
	if (since.state(item.id) === "none" || item.progress.clusters.total === 0) {
		// The compared split couldn't be read: its gone pieces may be this
		// chapter's, so it never says "nothing new" on missing data.
		if (comparedFailed) {
			const failed = `PS${at.from}'s chapters couldn't be read`;
			return {
				name: `${name}, ${failed}`,
				tip: `${name} · ${failed}`,
				done: false,
				dim: false,
				struck: false,
				failed: true,
			};
		}
		const none = `nothing new since PS${at.from}`;
		return {
			name: `${name}, ${none}`,
			tip: `${name} · ${none}`,
			done: false,
			dim: true,
			struck: false,
		};
	}
	return {
		name: `${name}, ${done ? progressWords(item.progress, unit) : left > 0 ? toRead(left, unit) : (hiddenLeftNote(item.progress, unit) ?? progressWords(item.progress, unit))}`,
		tip: name,
		done,
		dim: false,
		struck: false,
		...(done || left === 0
			? { tally: barCount(item.progress, unit, true) }
			: { count: left, countNew: true }),
	};
}

/**
 * The compared patch set's split couldn't be read (CAR-538): beside
 * Unplaced, which holds the pieces it would have placed. An icon whose
 * tip (reachable by focus and touch) says so.
 */
/** The compared split couldn't be read: an alert icon named so (the strip's, and a since page's in place of what it would say). */
export function ComparedFailed(props: { from: number; testId?: string }) {
	const label = `PS${props.from}'s chapters couldn't be read`;
	return (
		<Tooltip content={label} describe={false}>
			{(trigger) => (
				<span
					{...trigger}
					role="img"
					aria-label={label}
					// biome-ignore lint/a11y/noNoninteractiveTabindex: the tip must be reachable by keyboard and touch
					tabIndex={0}
					data-testid={props.testId ?? "chapter-strip-compared-failed"}
					className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-bad focus-visible:outline-2 focus-visible:outline-accent"
				>
					<AlertIcon size={14} aria-hidden />
				</span>
			)}
		</Tooltip>
	);
}

/** A page of the strip: a chapter, Housekeeping or Unplaced. */
function PageButton(props: {
	item: PageItem;
	look: Look;
	current: boolean;
	phone: boolean;
	unit: Unit;
	onPage: (page: string | null) => void;
}) {
	const { item, look, current, phone, unit } = props;
	const chapter = item.chapter;
	const done = look.done;
	const unplaced = item.id === UNPLACED;
	const warn = warns(item.id);
	const title = chapter?.title ?? "Unplaced";
	// The current page shows its whole title; a finished one, a tick and its
	// number; on a phone, the others their number alone.
	const short =
		!current &&
		((phone && (chapter === null || chapter.housekeeping === true)) ||
			((done || phone) && chapter?.number !== undefined));
	return (
		<Item
			name={look.name}
			tip={look.tip}
			current={current}
			progress={item.progress}
			unit={unit}
			onClick={() => props.onPage(item.id)}
			testId={unplaced ? "chapter-strip-unplaced" : "chapter-strip-item"}
			done={done}
			warn={warn}
			dim={look.dim}
			failed={look.failed}
		>
			<span className="flex min-w-0 items-center gap-1">
				{done && <CheckIcon size={14} aria-hidden className="text-ok" />}
				{look.failed && (
					<AlertIcon
						size={14}
						aria-hidden
						data-testid="chapter-strip-item-failed"
						className="text-bad"
					/>
				)}
				{unplaced && <AlertIcon size={14} aria-hidden />}
				{chapter?.housekeeping && <ToolsIcon size={14} aria-hidden />}
				{chapter?.number && (
					<span className="font-semibold tabular-nums">{chapter.number}</span>
				)}
				{!short && (
					<span
						data-testid="chapter-strip-title"
						className={`${current ? "whitespace-nowrap" : "max-w-40 min-w-0 truncate"} ${look.struck ? "line-through" : ""}`}
					>
						{title}
					</span>
				)}
				{look.hidden !== undefined && <HiddenNote text={look.hidden} />}
				{look.hidden === undefined && look.count !== undefined && (
					<span
						data-testid="chapter-strip-count"
						className={`shrink-0 text-xs tabular-nums ${look.countNew ? "font-semibold text-warn" : ""}`}
					>
						{count(look.count)}
					</span>
				)}
				{look.hidden === undefined &&
					look.count === undefined &&
					look.tally !== undefined && <Tally text={look.tally} />}
			</span>
		</Item>
	);
}

function Item(props: {
	name: string;
	tip: string;
	current: boolean;
	progress: Progress;
	unit: Unit;
	onClick: () => void;
	testId: string;
	done?: boolean;
	warn?: boolean;
	/** Nothing to read: dimmed, with no meter (never unfinished, never read). */
	dim?: boolean;
	/** Its state couldn't be read: no meter (never one reading empty). */
	failed?: boolean;
	children: ReactNode;
}) {
	return (
		// The current item shows its whole title: no tip repeating it (the
		// one open when it became current closes).
		// A dimmed item's tip says more than its title (nothing new, removed):
		// kept when current, and open across the tap that makes it current.
		<Tooltip
			content={props.tip}
			describe={false}
			dismissKey={props.dim ? undefined : props.current}
		>
			{(trigger) => (
				<button
					type="button"
					{...(props.current && !props.dim ? {} : trigger)}
					aria-label={props.name}
					aria-current={props.current ? "page" : undefined}
					data-testid={props.testId}
					data-done={props.done || undefined}
					data-warn={props.warn || undefined}
					data-dim={props.dim || undefined}
					onClick={props.onClick}
					// Unplaced keeps the warning colour, current or not.
					className={`${ITEM} ${props.warn ? "text-warn" : props.current ? "text-ink" : "text-ink-soft"} ${props.current ? "" : "max-w-56"} ${props.dim ? "opacity-50" : ""}`}
				>
					{props.children}
					{props.dim || props.failed ? (
						<span aria-hidden className="h-1 w-full" />
					) : (
						<Meter
							counts={pageCounts(props.progress, props.unit)}
							incomplete={clustersLeft(props.progress) > 0}
							className="h-1 w-full"
						/>
					)}
				</button>
			)}
		</Tooltip>
	);
}
