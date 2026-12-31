/**
 * Overview's "How to read it" (CAR-537, spec "Overview", mockups section
 * 5): the split of the review's head, read only. Whose it is and how old,
 * the overview, the flow (each step opens its chapter), a row per chapter
 * and subchapter with its lines and progress, and a link to the first
 * chapter with something unread (Final Verdict once nothing is). Loading
 * never looks empty: skeletons while the split is on its way, a spinner
 * while the agent splits, a failed read with Retry; no section where the
 * session has no chapters. Titles and steps are untrusted text, drawn
 * as text nodes; the overview goes through ChapterText's sanitizer.
 */
import {
	AlertIcon,
	ArrowRightIcon,
	CheckIcon,
	ChevronDownIcon,
	ChevronRightIcon,
	SparkleFillIcon,
	SyncIcon,
	ToolsIcon,
} from "@primer/octicons-react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useMemo, useState } from "react";
import type { PageChapter } from "../../shared/chapters";
import type { FileView, Progress } from "../../shared/types";
import { useChaptersAskPage } from "../agent/chaptersAsk";
import { CURRENT_REVIEW, sessionQuery } from "../api";
import { Meter } from "../files/ProgressBar";
import { clustersLeft, pageCounts, pagePercent } from "../files/unit";
import { useReviewView } from "../files/useSetStates";
import { Section, SkeletonBar } from "../overview/parts";
import { RelativeTime } from "../RelativeTime";
import { useReviewId } from "../reviewId";
import { Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { ErrorWithRetry } from "../ui";
import { NOT_PHONE, useMedia } from "../useMedia";
import { ignoreWhitespace } from "../viewSettings";
import {
	ASK_WAIT_LABEL,
	splitAgainAsk,
	splitAsk,
	splitAskOf,
	useAsk,
} from "./asks";
import { cardSize } from "./ChapterCard";
import { ChapterText } from "./ChapterText";
import { type FilePart, nextUnread, type SplitModel, UNPLACED } from "./model";
import { chapterName, count, findChapter, finished, pageItems } from "./names";
import { partLeft } from "./pageView";
import { type ChaptersState, useChapters } from "./useChapters";

const LABEL = "How to read it";

const ASK =
	"inline-flex h-10 items-center gap-2 rounded-lg border border-agent-edge bg-agent px-3 text-sm font-medium text-ink hover:border-accent focus-visible:outline-2 focus-visible:outline-accent";

/** The section on Overview: the split of the review's head, whatever Files changed shows. */
export function HowToRead() {
	const { data } = useReviewView();
	const state = useChapters({ target: CURRENT_REVIEW, data, since: null });
	const ignoreWs = ignoreWhitespace.use();
	const session = useQuery({ ...sessionQuery, enabled: false }).data;
	const shown = state.kind === "ready" ? state.model.split.patchset : null;
	const asking = useAsk();
	// The asks (CAR-539) only where the review takes the reviewer's writes:
	// no chapters at all as of a cutoff or as someone else ("off"), none on
	// an earlier review.
	const writable = !session?.earlierReview;
	// A chapters ask made here starts this page's head only (CAR-539);
	// registered only where this page's buttons ask, with the split ask
	// they make (CAR-540).
	useChaptersAskPage(
		writable && state.kind !== "off" ? data?.revision : undefined,
		splitAskOf(state),
	);
	return (
		<HowToReadView
			state={state}
			{...(writable
				? {
						onAsk: (text: string) => void asking.ask(text, data?.revision),
						asking: asking.waiting,
					}
				: {})}
			files={data?.files ?? []}
			ignoreWs={ignoreWs}
			commitOf={(patchset) =>
				patchset === shown
					? undefined
					: session?.patchsets.find((p) => p.number === patchset)?.head
			}
		/>
	);
}

export function HowToReadView(props: {
	state: ChaptersState;
	files: readonly FileView[];
	/** The head a text was written on, when that isn't the patch set shown. */
	commitOf: (patchset: number) => string | undefined;
	/** "Ignore whitespace": what counts as left, as the bar's. */
	ignoreWs: boolean;
	/** Fills the review conversation's box with an ask (CAR-539); absent: no ask buttons. */
	onAsk?: (text: string) => void;
	/** A press waits for the agent status: the ask button's spinner. */
	asking?: boolean;
}) {
	const { state, onAsk } = props;
	switch (state.kind) {
		case "off":
			return null;
		case "none":
			return state.splitting ? (
				<Section label={LABEL}>
					<Spinner
						label="Your agent is splitting the PR"
						testId="how-to-read-splitting"
					>
						<span className="text-sm">Your agent is splitting the PR…</span>
					</Spinner>
				</Section>
			) : onAsk ? (
				<Section label={LABEL}>
					<button
						type="button"
						data-testid="how-to-read-split"
						onClick={() => onAsk(splitAsk())}
						aria-busy={props.asking || undefined}
						className={ASK}
					>
						{props.asking ? (
							<Spinner label={ASK_WAIT_LABEL} size={14} />
						) : (
							<SparkleFillIcon
								size={14}
								aria-hidden
								className="shrink-0 text-agent-ink"
							/>
						)}
						Split into chapters
					</button>
				</Section>
			) : null;
		case "loading":
			return (
				<Section label={LABEL}>
					<Skeleton />
				</Section>
			);
		case "failed":
			return (
				<Section label={LABEL}>
					<ErrorWithRetry
						error={new Error("Couldn't read the chapters")}
						onRetry={() => state.retry?.()}
					/>
				</Section>
			);
		case "ready":
			return (
				<Section label={LABEL}>
					<Ready
						model={state.model}
						files={props.files}
						commitOf={props.commitOf}
						ignoreWs={props.ignoreWs}
						{...(onAsk ? { onAsk, asking: props.asking ?? false } : {})}
					/>
				</Section>
			);
	}
}

/** Where the byline, the overview, the flow and the rows will be. */
function Skeleton() {
	return (
		<div
			data-testid="how-to-read-loading"
			aria-busy="true"
			aria-label="Loading chapters"
			role="status"
			className="space-y-3"
		>
			<SkeletonBar className="w-1/3" />
			<SkeletonBar className="w-full" />
			<SkeletonBar className="w-5/6" />
			<div className="space-y-2 pt-1">
				<SkeletonBar className="w-2/3" />
				<SkeletonBar className="w-3/5" />
				<SkeletonBar className="w-1/2" />
			</div>
		</div>
	);
}

function Ready(props: {
	model: SplitModel;
	files: readonly FileView[];
	commitOf: (patchset: number) => string | undefined;
	ignoreWs: boolean;
	onAsk?: (text: string) => void;
	asking?: boolean;
}) {
	const { model, onAsk } = props;
	const { split } = model;
	const id = useReviewId();
	const overview = split.overview.text.trim() !== "";
	return (
		<div className="space-y-3">
			<div className="flex items-center gap-2">
				<p
					data-testid="how-to-read-by"
					className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1 text-sm text-muted"
				>
					{split.by === "ai" ? "your agent" : "you"} · PS{split.madeOn} ·{" "}
					<RelativeTime iso={new Date(split.at).toISOString()} />
				</p>
				{onAsk && (
					<Tooltip content="Split again" describe={false}>
						{(trigger) => (
							<button
								type="button"
								{...trigger}
								aria-label="Split again"
								data-testid="how-to-read-split-again"
								onClick={() => onAsk(splitAgainAsk(split.corrections))}
								aria-busy={props.asking || undefined}
								className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-ink-soft hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
							>
								{props.asking ? (
									<Spinner label={ASK_WAIT_LABEL} size={16} />
								) : (
									<SyncIcon size={16} aria-hidden />
								)}
							</button>
						)}
					</Tooltip>
				)}
			</div>
			{overview && (
				<div
					data-testid="how-to-read-overview"
					className="rounded-lg border border-agent-edge bg-agent px-3 py-2 text-sm text-ink"
				>
					<ChapterText
						text={split.overview}
						commit={props.commitOf(split.overview.patchset)}
					/>
				</div>
			)}
			<Flow model={model} reviewId={id} />
			<Rows model={model} files={props.files} reviewId={id} />
			<Next model={model} reviewId={id} ignoreWs={props.ignoreWs} />
		</div>
	);
}

/** A chapter's number, or its name when it has none (Housekeeping's). */
const shortName = (chapter: PageChapter) => chapter.number ?? chapter.title;

function Flow(props: { model: SplitModel; reviewId: string }) {
	const { model } = props;
	if (model.split.flow.length === 0) return null;
	return (
		<ol aria-label="Flow" className="flex flex-wrap items-center gap-1 text-sm">
			{model.split.flow.map((step, i) => {
				// A step's link only to a chapter the model draws (a skipped
				// chapter is no page): else the step is text.
				const target =
					step.chapter !== undefined && model.pageOf(step.chapter) !== undefined
						? findChapter(model, step.chapter)
						: undefined;
				const body = (
					<>
						<span className="min-w-0 [overflow-wrap:anywhere]">
							{step.step}
						</span>
						{target && (
							<span className="shrink-0 rounded-full bg-agent px-1.5 text-xs font-semibold text-agent-ink tabular-nums">
								{shortName(target)}
							</span>
						)}
					</>
				);
				const chip =
					"flex min-h-10 min-w-0 items-center gap-1.5 rounded-lg border border-agent-edge px-2 py-1 break-words";
				return (
					// biome-ignore lint/suspicious/noArrayIndexKey: steps are a fixed list in order.
					<li key={i} className="flex min-w-0 items-center gap-1">
						{i > 0 && (
							<ArrowRightIcon
								size={14}
								aria-hidden
								className="shrink-0 text-muted"
							/>
						)}
						{target && step.chapter ? (
							<Link
								to="/r/$id/files"
								params={{ id: props.reviewId }}
								search={{ chapter: step.chapter }}
								data-testid="how-to-read-step"
								className={`${chip} text-ink hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent`}
							>
								{body}
							</Link>
						) : (
							<span
								data-testid="how-to-read-step"
								className={`${chip} text-ink-soft`}
							>
								{body}
							</span>
						)}
					</li>
				);
			})}
		</ol>
	);
}

function Rows(props: {
	model: SplitModel;
	files: readonly FileView[];
	reviewId: string;
}) {
	const { model, files } = props;
	const phone = !useMedia(NOT_PHONE);
	const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
	const items = useMemo(() => pageItems(model), [model]);
	// On a phone the fold controls sit at the rows' end; the other rows keep
	// their slot, so the counts line up.
	const folds =
		phone &&
		items.some((i) =>
			i.model?.sections.some((s) => s.chapter && s.id !== i.id),
		);
	return (
		<ul aria-label="Chapters" className="space-y-0.5">
			{items.map((item) => {
				if (item.id === UNPLACED) {
					if (item.lines === 0) return null;
					const parts = model.unplaced?.parts ?? [];
					return (
						<li key={item.id} className="flex items-center">
							<Row
								id={UNPLACED}
								reviewId={props.reviewId}
								chapter={null}
								parts={parts}
								files={files}
								progress={item.progress}
								warn
							/>
							{folds && <span className="w-10 shrink-0" />}
						</li>
					);
				}
				const top = item.model;
				if (!top) return null;
				const subs = top.sections.filter((s) => s.chapter && s.id !== item.id);
				const shown = !phone || open.has(item.id);
				const name = chapterName(top.chapter);
				return (
					<li key={item.id}>
						<div className="flex items-center">
							<Row
								id={item.id}
								reviewId={props.reviewId}
								chapter={top.chapter}
								parts={top.sections.flatMap((s) => s.parts)}
								files={files}
								progress={item.progress}
								top
							/>
							{folds &&
								(subs.length > 0 ? (
									<button
										type="button"
										aria-expanded={shown}
										aria-label={`${shown ? "Hide" : "Show"} ${name}'s subchapters`}
										onClick={() =>
											setOpen((o) => {
												const next = new Set(o);
												if (next.has(item.id)) next.delete(item.id);
												else next.add(item.id);
												return next;
											})
										}
										className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-ink-soft hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
									>
										{shown ? (
											<ChevronDownIcon aria-hidden />
										) : (
											<ChevronRightIcon aria-hidden />
										)}
									</button>
								) : (
									<span className="w-10 shrink-0" />
								))}
						</div>
						{shown && subs.length > 0 && (
							<ul className={phone ? "pl-4" : "pl-6"}>
								{subs.map((s) => (
									<li key={s.id}>
										<Row
											id={s.id}
											reviewId={props.reviewId}
											chapter={s.chapter}
											parts={s.parts}
											files={files}
											progress={s.progress}
										/>
									</li>
								))}
							</ul>
						)}
					</li>
				);
			})}
		</ul>
	);
}

function Row(props: {
	/** The page to open: a chapter's id (a subchapter's opens its page at it), or UNPLACED. */
	id: string;
	reviewId: string;
	chapter: PageChapter | null;
	parts: readonly FilePart[];
	files: readonly FileView[];
	progress: Progress;
	top?: boolean;
	warn?: boolean;
}) {
	const { chapter, progress } = props;
	const sz = cardSize(props.parts, props.files);
	const pct = pagePercent(progress, "lines");
	const done = finished(progress);
	let lead: ReactNode = null;
	if (done) lead = <CheckIcon size={14} aria-hidden className="text-ok" />;
	else if (!chapter) lead = <AlertIcon size={14} aria-hidden />;
	else if (chapter.housekeeping && props.top)
		lead = <ToolsIcon size={14} aria-hidden />;
	return (
		<Link
			to="/r/$id/files"
			params={{ id: props.reviewId }}
			search={{ chapter: props.id }}
			data-testid="how-to-read-row"
			className={`flex min-h-10 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1 text-sm hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent ${props.warn ? "text-warn" : "text-ink"} ${props.top ? "font-medium" : ""}`}
		>
			{chapter?.number && (
				<span className="shrink-0 font-semibold tabular-nums">
					{chapter.number}
				</span>
			)}
			{lead && <span className="flex shrink-0">{lead}</span>}
			<span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
				{chapter ? chapter.title : "Unplaced"}
			</span>
			{/* On a phone the counts stand over the meter: the title keeps the width. */}
			<span className="flex shrink-0 flex-col items-end gap-1 sm:flex-row sm:items-center sm:gap-2">
				<span className="text-xs font-normal tabular-nums">
					{chapter ? (
						<>
							<span className="text-add-ink">+{count(sz.added)}</span>{" "}
							<span className="text-del-ink">−{count(sz.removed)}</span>
						</>
					) : (
						`${count(sz.lines)} lines`
					)}
				</span>
				<span
					role="progressbar"
					aria-label={`${chapterName(chapter)} progress`}
					aria-valuetext={`${pct}%`}
					className="flex shrink-0"
				>
					<Meter
						counts={pageCounts(progress, "lines")}
						incomplete={clustersLeft(progress) > 0}
						className="h-1 w-12 sm:w-16"
					/>
				</span>
			</span>
		</Link>
	);
}

/** "Start with chapter 1", "Continue with 3", or Final Verdict once nothing is left. */
function Next(props: {
	model: SplitModel;
	reviewId: string;
	ignoreWs: boolean;
}) {
	const { model } = props;
	const next = nextUnread(model, "", partLeft(props.ignoreWs));
	const cls =
		"inline-flex h-10 min-w-0 items-center gap-2 rounded-lg bg-gradient-to-r from-cta-from to-cta-to px-3 text-sm font-medium text-ink focus-visible:outline-2 focus-visible:outline-accent";
	const icon = <ArrowRightIcon size={14} aria-hidden className="shrink-0" />;
	if (next === undefined)
		return (
			<div className="flex justify-end">
				<Link
					to="/r/$id/verdict"
					params={{ id: props.reviewId }}
					data-testid="how-to-read-next"
					className={cls}
				>
					Final Verdict
					{icon}
				</Link>
			</div>
		);
	const item = pageItems(model).find((i) => i.id === next);
	const target = item?.chapter;
	const started =
		model.all.lines.reviewed + model.all.lines.crossedOff > 0 ||
		model.all.clusters.reviewed + model.all.clusters.crossedOff > 0;
	const words = started
		? `Continue with ${target ? shortName(target) : "Unplaced"}`
		: target?.number
			? `Start with chapter ${target.number}`
			: `Start with ${target ? target.title : "Unplaced"}`;
	return (
		<div className="flex justify-end">
			<Link
				to="/r/$id/files"
				params={{ id: props.reviewId }}
				search={{ chapter: next }}
				data-testid="how-to-read-next"
				aria-label={`${words}: ${chapterName(target ?? null)}`}
				className={cls}
			>
				<span className="min-w-0 truncate">{words}</span>
				{icon}
			</Link>
		</div>
	);
}
