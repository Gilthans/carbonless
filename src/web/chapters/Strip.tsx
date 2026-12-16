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
import { Meter } from "../files/ProgressBar";
import {
	clustersLeft,
	pageCounts,
	pagePercent,
	type Unit,
} from "../files/unit";
import { SkeletonBar, Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { NOT_PHONE, useMedia } from "../useMedia";
import { UNPLACED } from "./model";
import {
	chapterName,
	count,
	finished,
	type PageItem,
	pageItems,
	placedWords,
	progressWords,
	warns,
} from "./names";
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
	/** Opens the chapter list. */
	onList: () => void;
	/** The since view's link to the full diff of the same head. */
	onFullDiff: () => void;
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
				<button
					type="button"
					onClick={state.retry}
					className="h-10 shrink-0 rounded-md px-3 text-sm font-medium text-link hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
				>
					Retry
				</button>
			</nav>
		);
	if (state.kind === "since")
		return (
			<nav
				aria-label="Chapters"
				data-testid="chapter-strip"
				data-state="since"
				className={ROW}
			>
				<Book />
				<span className="shrink-0 text-sm text-muted">Chapters:</span>
				<button
					type="button"
					onClick={props.onFullDiff}
					aria-label="Chapters: full diff only, open the full diff"
					className="flex h-10 shrink-0 items-center rounded-md px-1 text-sm text-link underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-accent"
				>
					full diff only
				</button>
			</nav>
		);

	const { model } = state;
	const items = pageItems(model);
	return (
		<nav
			aria-label="Chapters"
			data-testid="chapter-strip"
			data-state="ready"
			className={ROW}
		>
			<Tooltip content="All chapters" describe={false}>
				{(trigger) => (
					<button
						type="button"
						{...trigger}
						aria-label="All chapters"
						aria-haspopup="dialog"
						onClick={props.onList}
						className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-ink-soft hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
					>
						<BookIcon aria-hidden />
					</button>
				)}
			</Tooltip>
			<Item
				name={`All, ${progressWords(model.all, props.unit)}`}
				tip="Every file"
				current={props.page === null}
				progress={model.all}
				unit={props.unit}
				onClick={() => props.onPage(null)}
				testId="chapter-strip-all"
			>
				<span className="flex items-center gap-1">
					<FileDirectoryIcon size={14} aria-hidden />
					All
					<span className="text-xs text-muted tabular-nums">
						{pagePercent(model.all, props.unit)}%
					</span>
				</span>
			</Item>
			<span aria-hidden className="mx-1 h-6 w-px shrink-0 bg-line" />
			{items.map((item) => (
				<PageButton
					key={item.id}
					item={item}
					current={props.page === item.id}
					phone={phone}
					unit={props.unit}
					onPage={props.onPage}
				/>
			))}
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

function Book() {
	return (
		<span className="flex h-10 w-10 shrink-0 items-center justify-center text-muted">
			<BookIcon aria-hidden />
		</span>
	);
}

/** A page of the strip: a chapter, Housekeeping or Unplaced. */
function PageButton(props: {
	item: PageItem;
	current: boolean;
	phone: boolean;
	unit: Unit;
	onPage: (page: string | null) => void;
}) {
	const { item, current, phone, unit } = props;
	const chapter = item.chapter;
	const done = finished(item.progress);
	const words = progressWords(item.progress, unit);
	const unplaced = item.id === UNPLACED;
	const warn = warns(item.id);
	const name = unplaced
		? `Unplaced, ${item.lines > 0 ? `${count(item.lines)} ${item.lines === 1 ? "line" : "lines"}, ` : ""}${words}`
		: `${chapterName(chapter)}, ${words}`;
	const title = chapter?.title ?? "Unplaced";
	// The current page shows its whole title; a finished one, a tick and its
	// number; on a phone, the others their number alone.
	const short =
		!current &&
		((phone && (chapter === null || chapter.housekeeping === true)) ||
			((done || phone) && chapter?.number !== undefined));
	return (
		<Item
			name={name}
			tip={chapter ? chapterName(chapter) : "In no chapter"}
			current={current}
			progress={item.progress}
			unit={unit}
			onClick={() => props.onPage(item.id)}
			testId={unplaced ? "chapter-strip-unplaced" : "chapter-strip-item"}
			done={done}
			warn={warn}
		>
			<span className="flex min-w-0 items-center gap-1">
				{done && <CheckIcon size={14} aria-hidden className="text-ok" />}
				{unplaced && <AlertIcon size={14} aria-hidden />}
				{chapter?.housekeeping && <ToolsIcon size={14} aria-hidden />}
				{chapter?.number && (
					<span className="font-semibold tabular-nums">{chapter.number}</span>
				)}
				{!short && (
					<span
						data-testid="chapter-strip-title"
						className={current ? "whitespace-nowrap" : "max-w-40 truncate"}
					>
						{title}
					</span>
				)}
				{unplaced && item.lines > 0 && (
					<span className="text-xs tabular-nums">{count(item.lines)}</span>
				)}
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
	children: ReactNode;
}) {
	return (
		// The current item shows its whole title: no tip repeating it (the
		// one open when it became current closes).
		<Tooltip content={props.tip} describe={false} dismissKey={props.current}>
			{(trigger) => (
				<button
					type="button"
					{...(props.current ? {} : trigger)}
					aria-label={props.name}
					aria-current={props.current ? "page" : undefined}
					data-testid={props.testId}
					data-done={props.done || undefined}
					data-warn={props.warn || undefined}
					onClick={props.onClick}
					// Unplaced keeps the warning colour, current or not.
					className={`${ITEM} ${props.warn ? "text-warn" : props.current ? "text-ink" : "text-ink-soft"} ${props.current ? "" : "max-w-56"}`}
				>
					{props.children}
					<Meter
						counts={pageCounts(props.progress, props.unit)}
						incomplete={clustersLeft(props.progress) > 0}
						className="h-1 w-full"
					/>
				</button>
			)}
		</Tooltip>
	);
}
