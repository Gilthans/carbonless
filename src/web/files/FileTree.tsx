import {
	AlertIcon,
	ChevronDownIcon,
	ChevronRightIcon,
	CommentDiscussionIcon,
	DiffRenamedIcon,
	EyeIcon,
	FileDirectoryIcon,
	FoldIcon,
	UnfoldIcon,
} from "@primer/octicons-react";
import { type KeyboardEvent, type ReactNode, useId, useMemo } from "react";
import type { AgentThread } from "../../shared/agent";
import {
	type GithubArtifactsState,
	isArtifactIndex,
} from "../../shared/artifacts";
import { unitClusters } from "../../shared/layoutMarks";
import type { FileView, ReviewThread } from "../../shared/types";
import { agentBubbleLabel } from "../agent/AgentBubble";
import { GithubStatus, githubHasNews } from "../artifacts/GithubStatus";
import {
	ARTIFACTS_FOLDER,
	artifactSectionsShown,
} from "../artifacts/useArtifactFiles";
import { FiligreeLabel, SMALL_FLOURISH } from "../brand/Filigree";
import type { FindMark } from "../code/Invisibles";
import { LabeledIcon } from "../overview/parts";
import { Spinner, SpinnerIcon } from "../Spinner";
import { Keys } from "../shortcuts";
import { Tooltip, TooltipPath } from "../Tooltip";
import { NOT_PHONE, useMedia } from "../useMedia";
import { advanced, ignoreWhitespace } from "../viewSettings";
import { baseChange, ChangeKindIcon, changeKindLabel } from "./changeKind";
import {
	buildTree,
	type Folder,
	filesIn,
	folderPaths,
	type Node,
} from "./fileOrder";
import { MarkedText } from "./find/MarkedText";
import { type Folds, useFolds } from "./folderFold";
import { Meter } from "./ProgressBar";
import type { Eyes } from "./since";
import {
	ChangeCount,
	type Changes,
	crossOffReasons,
	fileProgress,
	lineCount,
} from "./status";
import { bubbleLabel, waitingLabel, waitsOnYou } from "./ThreadBubble";
import {
	countedFile,
	countedFolder,
	crossedOffLines,
	describeFileProgress,
	describeFolderProgress,
	fileUnitProgress,
	folderUnitProgress,
	type Unit,
} from "./unit";

const NONE = () => [];
const NO_EYES = () => null;
const NO_UNREAD = () => false;
const NO_AGENT = (): AgentThread[] => [];

/** The find's view of the tree: hits per file, and marks on names. Nothing is hidden or dimmed. */
export interface TreeFind {
	/** The term searched (the tooltips name it). */
	term: string;
	counts: ReadonlyMap<number, number>;
	nameMarks: (index: number) => readonly FindMark[];
	oldNameMarks: (index: number) => readonly FindMark[];
}

/** What a row's count is, for its tooltip ("" without one); the term stays text. */
function findSaid(
	count: number | undefined,
	find: TreeFind | undefined,
	where = "",
): string {
	if (!count || !find) return "";
	return `${count} ${count === 1 ? "match" : "matches"} for “${find.term}”${where}`;
}

/** A row's hit count, painted like the hits it counts. */
function FindCount({ count }: { count: number | undefined }) {
	if (!count) return null;
	return (
		<span
			role="img"
			data-testid="tree-find"
			aria-label={`${count} ${count === 1 ? "match" : "matches"}`}
			className="shrink-0 rounded px-1 font-sans text-xs text-ink find-mark"
		>
			{count}
		</span>
	);
}

/** The find's line in a row's tooltip: a swatch painted like the hits. */
const FIND_SWATCH = (
	<span aria-hidden className="h-2 w-2 rounded-sm find-mark" />
);

/** The agent threads' dot: agent-tinted. */
const AGENT_DOT = (
	<span
		aria-hidden
		className="h-2 w-2 rounded-full border border-agent-edge bg-agent-ink"
	/>
);

/** A new agent message under the row: the accent dot (unread, never a state). */
const AGENT_UNREAD = (
	<span
		data-testid="tree-agent-unread"
		className="flex h-4 w-2 shrink-0 items-center"
	>
		<span aria-hidden className="h-2 w-2 rounded-full bg-accent" />
		<span className="sr-only">, new agent messages</span>
	</span>
);

/**
 * Which file a row marks: the one opened (picked, linked or expanded; it
 * wins when a row is both) or the one in view while scrolling.
 */
type Mark = "opened" | "in view" | null;

const markOf = (
	path: string | undefined,
	opened: string | undefined,
	inView: string | undefined,
): Mark =>
	path === undefined
		? null
		: opened !== undefined && (opened === path || opened.startsWith(`${path}/`))
			? "opened"
			: inView !== undefined &&
					(inView === path || inView.startsWith(`${path}/`))
				? "in view"
				: null;

/** What a row's dot says: "opened", or "holds the opened file" on a folder. */
const markText = (mark: Mark, folder: boolean) =>
	mark &&
	(folder
		? `holds the ${mark === "opened" ? "opened file" : "file in view"}`
		: mark);

/** The row's dot, in accent: filled for the opened file, a ring for the one in view. */
function MarkDot({ mark, legend }: { mark: Mark; legend?: boolean }) {
	if (!mark) return null;
	return (
		<span
			aria-hidden
			data-testid={legend ? undefined : "tree-dot"}
			data-mark={mark}
			className={`h-1.5 w-1.5 shrink-0 rounded-full ${
				mark === "opened" ? "bg-accent" : "border border-accent"
			}`}
		/>
	);
}

/**
 * What the comparison's dot says of a file. "unchanged": nothing of the
 * since view's to read, but not done either (left unreviewed at the
 * compared patch set, untouched since: the full diff's, CAR-444).
 * "readSince": changed since and all of that marked, lines left at the
 * compared patch set the full diff's (CAR-445).
 */
const eyesText = (eyes: Eyes, from?: number) =>
	eyes === "read"
		? "needs eyes"
		: eyes === "carried"
			? "carried"
			: `${eyes === "readSince" ? "read" : "unchanged"} since ${from === undefined ? "the compared patch set" : `PS${from}`}`;

/** The comparison's dot: yellow needs eyes, green every mark carried, muted unchanged or read since. */
function EyesDot({ eyes }: { eyes: Eyes }) {
	return (
		<span
			aria-hidden
			className={`h-2 w-2 rounded-full ${
				eyes === "read" ? "bg-warn" : eyes === "carried" ? "bg-ok" : "bg-muted"
			}`}
		/>
	);
}
/**
 * A tooltip's title: the row's name, prominent, its full path below (unless
 * the path is the name: a top-level folder or a root file).
 */
function TipTitle(props: { name: string; path: ReactNode; pathText: string }) {
	return (
		<>
			<span
				data-tooltip-title
				className="block font-mono text-[0.8125rem] font-semibold text-ink [overflow-wrap:anywhere]"
			>
				{props.name}
			</span>
			{props.pathText !== props.name && (
				<span className="block text-muted">{props.path}</span>
			)}
		</>
	);
}

/**
 * A tooltip's legend: one line per indicator the row shows. The tree's
 * tooltips are lazy (mounted only while open), but `ChangeCount` and
 * `ChangeKindIcon` keep their test ids here: scope lookups of those ids to
 * a row, a header or a section.
 */
function TipLines({ children }: { children: ReactNode }) {
	return (
		<span
			data-tooltip-lines
			className="mt-1 flex flex-col gap-0.5 border-t border-line pt-1"
		>
			{children}
		</span>
	);
}

/**
 * One legend line: the row's own indicator, then what it means. Small icons
 * share a 1rem slot so their texts line up; a wide one (the counts, the
 * meter) takes its own width without pushing the other lines' text.
 */
function TipLine(props: {
	kind: string;
	/** None when the row draws none for it (an empty slot keeps the text aligned). */
	icon?: ReactNode;
	children: ReactNode;
}) {
	return (
		<span className="flex items-center gap-2">
			<span
				data-tooltip-icon={props.kind}
				className="flex min-w-4 shrink-0 items-center justify-center"
			>
				{props.icon}
			</span>
			<span
				data-tooltip-line={props.kind}
				className="min-w-0 [overflow-wrap:anywhere]"
			>
				{props.children}
			</span>
		</span>
	);
}

/** "src/a.ts", or a rename's "old → new". */
function TipPath(props: { path: string; oldPath?: string }) {
	return props.oldPath ? (
		<>
			<TooltipPath>{props.oldPath}</TooltipPath> →{" "}
			<TooltipPath>{props.path}</TooltipPath>
		</>
	) : (
		<TooltipPath>{props.path}</TooltipPath>
	);
}

const STATE_TEXT = {
	"not started": "Unreviewed",
	"partly done": "Partly reviewed",
	done: "Reviewed",
	"crossed off": "Crossed off",
} as const;

/**
 * A file's progress for its legend, without what its status line says:
 * none for "done" or "crossed off", "2 lines crossed off" for a done file
 * with some crossed off.
 */
function legendProgress(
	p: ReturnType<typeof fileUnitProgress>,
	numbers: string,
): string | null {
	if (p.status === "done" && p.partlyCrossedOff > 0)
		return crossedOffLines(p.partlyCrossedOff);
	if (p.status === "done" && p.partlyCrossed) return "some crossed off";
	return numbers === "done" || numbers === "crossed off" ? null : numbers;
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * A row's mini meter. In a tooltip's legend it is ringed, so its empty
 * track shows on the tooltip's own background; the row's has a test id.
 */
function TreeMeter(props: {
	counts: Parameters<typeof Meter>[0]["counts"];
	incomplete: boolean;
	legend?: boolean;
}) {
	return (
		<span
			aria-hidden
			data-testid={props.legend ? undefined : "tree-meter"}
			className="flex h-4 w-10 shrink-0 items-center"
		>
			<Meter
				counts={props.counts}
				incomplete={props.incomplete}
				className={`h-1.5 w-full ${props.legend ? "ring-1 ring-edge" : ""}`}
			/>
		</span>
	);
}

/** A row's review-threads dot: yellow waits on you, green all resolved, else grey. */
function ThreadDot({ tone }: { tone: string }) {
	return <span aria-hidden className={`h-2 w-2 rounded-full ${tone}`} />;
}

/**
 * A legend's last lines: the change counts, then the meter with its
 * progress in words (none when that would only repeat the status line).
 */
function TipProgressLines(props: {
	changes: Changes;
	counts: Parameters<typeof Meter>[0]["counts"];
	incomplete: boolean;
	progress: string | null;
}) {
	return (
		<>
			<TipLine kind="changes" icon={<ChangeCount file={props.changes} />}>
				{capital(lineCount(props.changes))}
			</TipLine>
			{props.progress !== null && (
				<TipLine
					kind="progress"
					icon={
						<TreeMeter
							counts={props.counts}
							incomplete={props.incomplete}
							legend
						/>
					}
				>
					{capital(props.progress)}
				</TipLine>
			)}
		</>
	);
}

const indent = (depth: number) => ({
	paddingLeft: `${depth * 0.75 + 0.25}rem`,
});

/**
 * One file: name, change count and a mini progress bar like the
 * page's (same cap: never full while a cluster is left). The exact numbers end
 * the row's accessible name and show in a tooltip on hover and keyboard focus.
 */
function FileItem(props: {
	file: FileView;
	unit: Unit;
	depth: number;
	current: boolean;
	mark: Mark;
	onSelect: (index: number) => void;
	threads: ReviewThread[];
	/** In a comparison: anything to read in it (yellow), every mark carried (green), or unchanged since (muted). */
	eyes: Eyes | null;
	/** The compared patch set, for the dot's name. */
	eyesFrom?: number;
	find?: TreeFind;
	/** The reviewer's agent threads in the file: a second, agent-tinted dot. */
	agentThreads?: AgentThread[];
	/** An agent message in the file is unseen: the accent dot. */
	agentUnread?: boolean;
	/** A since-view file whose change is the base's (TreeGone.base): its kind muted, named so. */
	base?: boolean;
}) {
	const { file: raw, unit, threads, mark, eyes } = props;
	// Its progress and state as counted: "Ignore whitespace" on leaves its
	// whitespace-only clusters out (countedFile). The change count is all of it.
	const file = countedFile(raw, ignoreWhitespace.use());
	const agentThreads = props.agentThreads ?? [];
	const asked =
		agentThreads.length > 0
			? agentBubbleLabel(agentThreads, "in this file")
			: "";
	// Its review threads, as the bubble says them: a yellow dot when one
	// waits on the viewer, green when all are resolved, else grey.
	const talk =
		threads.length > 0 ? bubbleLabel(threads, false, "in this file") : "";
	const dot = threads.some(waitsOnYou)
		? "bg-warn"
		: threads.every((t) => t.resolved)
			? "bg-ok"
			: "bg-muted";
	const name = file.path.slice(file.path.lastIndexOf("/") + 1);
	const marks = props.find?.nameMarks(file.index) ?? [];
	const p = fileUnitProgress(file, unit);
	const numbers = describeFileProgress(file, unit);
	const found = findSaid(props.find?.counts.get(file.index), props.find);
	// A rename's new path in green: where the file is now. The base's
	// change, muted and named so.
	const kind = props.base
		? baseChange(file)
		: { tone: file.status === "renamed" ? "text-ok" : undefined };
	return (
		<li>
			{/* The numbers are in the name already: the tooltip only shows them. */}
			<Tooltip
				content={
					<>
						<TipTitle
							name={name}
							path={<TipPath path={file.path} oldPath={file.oldPath} />}
							pathText={file.oldPath ? "" : file.path}
						/>
						<TipLines>
							<TipLine kind="status">
								{STATE_TEXT[fileProgress(file)]}
								{file.crossedOff &&
									crossOffReasons(file).length > 0 &&
									`: ${crossOffReasons(file).join(", ")}`}
							</TipLine>
							<TipLine
								kind="change-kind"
								icon={<ChangeKindIcon file={file} {...kind} />}
							>
								{/* The path line says where a rename came from. */}
								{"label" in kind
									? kind.label
									: file.status === "renamed"
										? "Renamed"
										: changeKindLabel(file)}
							</TipLine>
							{mark && (
								<TipLine kind="mark" icon={<MarkDot mark={mark} legend />}>
									{capital(mark)}
								</TipLine>
							)}
							{talk && (
								<TipLine kind="threads" icon={<ThreadDot tone={dot} />}>
									{capital(talk)}
								</TipLine>
							)}
							{eyes && (
								<TipLine kind="eyes" icon={<EyesDot eyes={eyes} />}>
									{capital(eyesText(eyes, props.eyesFrom))}
								</TipLine>
							)}
							{asked && (
								<TipLine kind="agent-threads" icon={AGENT_DOT}>
									{capital(asked)}
								</TipLine>
							)}
							{found && (
								<TipLine kind="find" icon={FIND_SWATCH}>
									{capital(found)}
								</TipLine>
							)}
							<TipProgressLines
								changes={raw}
								counts={p.counts}
								incomplete={p.clustersLeft > 0}
								progress={legendProgress(p, numbers)}
							/>
						</TipLines>
					</>
				}
				lazy
				describe={false}
			>
				{(trigger) => (
					<button
						type="button"
						{...trigger}
						aria-current={props.current ? "true" : undefined}
						data-finished={file.done || undefined}
						onClick={() => props.onSelect(file.index)}
						style={indent(props.depth)}
						className={`flex w-full items-center gap-1.5 rounded-md py-0.5 pr-1 pointer-coarse:min-h-10 text-left text-sm transition-colors hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent motion-reduce:transition-none ${
							props.current
								? "bg-accent/12 text-ink shadow-[inset_2px_0_0_var(--color-accent)]"
								: file.done
									? "bg-ok/8 text-ink-soft shadow-[inset_2px_0_0_var(--color-ok-fill)]"
									: "text-ink-soft"
						}`}
					>
						{eyes && (
							<span
								data-testid="tree-eyes"
								data-eyes={eyes}
								className="flex h-4 w-2 shrink-0 items-center"
							>
								<EyesDot eyes={eyes} />
							</span>
						)}
						<ChangeKindIcon file={file} {...kind} />
						<span
							data-testid="tree-name"
							className="min-w-0 truncate font-mono text-[0.8125rem]"
						>
							{file.crossedOff ? (
								<s className="text-muted decoration-done">
									<MarkedText text={name} marks={marks} />
								</s>
							) : (
								<MarkedText text={name} marks={marks} />
							)}
							{file.crossedOff &&
								crossOffReasons(file).map((reason) => (
									<span
										key={reason}
										className="ml-1 rounded bg-crossed/20 px-1 font-sans text-xs text-done"
									>
										{reason}
									</span>
								))}
						</span>
						<FindCount count={props.find?.counts.get(file.index)} />
						<span className="flex min-w-0 flex-1 items-center">
							<MarkDot mark={mark} />
						</span>
						{talk && (
							<span
								data-testid="tree-threads"
								className="flex h-4 w-2 shrink-0 items-center"
							>
								<ThreadDot tone={dot} />
								<span className="sr-only">{talk}</span>
							</span>
						)}
						{asked && (
							<span
								data-testid="tree-agent-threads"
								className="flex h-4 w-2 shrink-0 items-center"
							>
								{AGENT_DOT}
								<span className="sr-only">{asked}</span>
							</span>
						)}
						{props.agentUnread && AGENT_UNREAD}
						<ChangeCount file={raw} />
						<span data-testid="tree-numbers" className="sr-only">
							{numbers}
						</span>
						{eyes && (
							<span className="sr-only">
								, {eyesText(eyes, props.eyesFrom)}
							</span>
						)}
						{mark && <span className="sr-only">, {markText(mark, false)}</span>}
						<TreeMeter counts={p.counts} incomplete={p.clustersLeft > 0} />
					</button>
				)}
			</Tooltip>
		</li>
	);
}

interface Level {
	unit: Unit;
	depth: number;
	current: number | null;
	/** The path of the file in view, if any. */
	currentPath: string | undefined;
	/** The path of the opened file, if any. */
	openedPath: string | undefined;
	onSelect: (index: number) => void;
	threadsOf: (file: FileView) => ReviewThread[];
	agentThreadsOf: (file: FileView) => AgentThread[];
	agentUnreadOf: (file: FileView) => boolean;
	/** The threads are still on their way: no folder says none wait. */
	threadsLoading: boolean;
	folds: Folds;
	eyesOf: (file: FileView) => Eyes | null;
	eyesFrom?: number;
	find?: TreeFind;
	/** A since-view file whose change is the base's (TreeGone.base). */
	baseOf?: (file: FileView) => boolean;
}

/**
 * A folder: a toggle that folds its subtree away, with its files'
 * accumulated progress in the same columns as a file row's, open or folded.
 * Folding is view state only: the numbers and the meter never change with
 * it, and a folder with anything unreviewed never looks finished.
 */
function FolderItem(props: Level & { folder: Folder }) {
	// What its children take: never the folder itself.
	const { folder, ...level } = props;
	const { unit, folds } = props;
	const files = filesIn(folder);
	// Only renamed files' old paths inside: a faded ghost with no numbers.
	const ghost = files.length === 0;
	// Counted as the page's bar counts (countedFolder); the change count is
	// all of it, in clusters as each file's row counts them (its layout
	// clusters, CAR-240). An artifact with nothing to read (the same at both
	// ends) is listed, never counted (the artifacts' own rule).
	const counting = files.filter(
		(f) => f.clusters.length > 0 || !isArtifactIndex(f.index),
	);
	const counted = folderUnitProgress(
		countedFolder(counting, ignoreWhitespace.use()),
		unit,
	);
	const p = {
		...counted,
		clusters: files.flatMap((f) => unitClusters(f)),
	};
	const numbers = ghost ? "" : describeFolderProgress(p, unit);
	const found = files.reduce(
		(sum, f) => sum + (props.find?.counts.get(f.index) ?? 0),
		0,
	);
	const folded = folds.folded.has(folder.path);
	// A breadcrumb: the opened file, or the one in view, is inside.
	const mark = markOf(folder.path, props.openedPath, props.currentPath);
	const said = markText(mark, true);
	// Folded, its files' dots are hidden: a yellow dot when a thread in a
	// file inside (old paths aside) waits on the viewer. Nothing while the
	// threads load.
	const waiting =
		folded && !ghost && !props.threadsLoading
			? waitingLabel(files.flatMap((f) => props.threadsOf(f)))
			: "";
	// Open or folded: something under it has a new agent message.
	const agentUnread = !ghost && files.some((f) => props.agentUnreadOf(f));
	const Chevron = folded ? ChevronRightIcon : ChevronDownIcon;
	return (
		// The whole group (row and children) in a subtle border, nested
		// groups inside it, each a small step in: folders read apart from files.
		<li
			data-folder-group={folder.path}
			style={{ marginLeft: `${props.depth * 0.75}rem` }}
			className="my-0.5 rounded-md border border-line"
		>
			<div className="flex items-center">
				{/* The numbers are in the name already: the tooltip only shows them. */}
				<Tooltip
					content={
						<>
							<TipTitle
								name={folder.name}
								path={<TooltipPath>{folder.path}</TooltipPath>}
								pathText={folder.path}
							/>
							<TipLines>
								{said && (
									<TipLine kind="mark" icon={<MarkDot mark={mark} legend />}>
										{capital(said)}
									</TipLine>
								)}
								{waiting && (
									<TipLine kind="threads" icon={<ThreadDot tone="bg-warn" />}>
										{capital(waiting)}
									</TipLine>
								)}
								{found > 0 && (
									<TipLine kind="find" icon={FIND_SWATCH}>
										{capital(findSaid(found, props.find, " in this folder"))}
									</TipLine>
								)}
								{ghost ? (
									// Its row has no icon for it: nor does the line.
									<TipLine kind="moved">Moved away</TipLine>
								) : (
									<TipProgressLines
										changes={p}
										counts={p.counts}
										incomplete={!p.done}
										progress={numbers}
									/>
								)}
							</TipLines>
						</>
					}
					lazy
					describe={false}
				>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							aria-expanded={!folded}
							data-folder={folder.path}
							data-ghost={ghost || undefined}
							data-finished={(!ghost && p.done) || undefined}
							data-holds-current={mark === "in view" || undefined}
							data-holds-opened={mark === "opened" || undefined}
							onClick={() => folds.toggle(folder.path)}
							style={indent(0)}
							className={`flex w-full min-w-0 items-center gap-1.5 rounded-md py-0.5 pr-1 pointer-coarse:min-h-10 text-left text-sm text-muted transition-colors hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent motion-reduce:transition-none ${
								ghost
									? "opacity-60"
									: p.done
										? "bg-ok/8 shadow-[inset_2px_0_0_var(--color-ok-fill)]"
										: "bg-band"
							}`}
						>
							<Chevron
								size={16}
								aria-hidden
								className="w-4 shrink-0 text-faint"
							/>
							<span
								data-testid="tree-name"
								className="min-w-0 truncate font-mono text-[0.8125rem]"
							>
								{folder.name}
							</span>
							<FindCount count={found} />
							<span className="flex min-w-0 flex-1 items-center">
								<MarkDot mark={mark} />
							</span>
							{waiting && (
								// The file rows' thread column; its name follows the numbers.
								<span
									aria-hidden
									data-testid="tree-threads"
									className="flex h-4 w-2 shrink-0 items-center"
								>
									<ThreadDot tone="bg-warn" />
								</span>
							)}
							{agentUnread && AGENT_UNREAD}
							{!ghost && (
								<>
									<ChangeCount file={p} />
									<span data-testid="tree-numbers" className="sr-only">
										{numbers}
									</span>
								</>
							)}
							{waiting && (
								<span data-testid="tree-waiting" className="sr-only">
									, {waiting}
								</span>
							)}
							{ghost && <span className="sr-only">, moved away</span>}
							{said && <span className="sr-only">, {said}</span>}
							{!ghost && (
								// Never full while any file is left (one with no clusters
								// counts nothing but isn't done either).
								<TreeMeter counts={p.counts} incomplete={!p.done} />
							)}
						</button>
					)}
				</Tooltip>
			</div>
			{!folded && <Children {...level} nodes={folder.children} depth={1} />}
		</li>
	);
}

/** A moved-away path's icon: the rename icon reversed, in red. */
const MOVED_ICON = (
	<DiffRenamedIcon
		size={12}
		aria-hidden
		className="shrink-0 -scale-x-100 text-bad"
	/>
);

/**
 * A renamed file's old path: where it was. Faded, the rename icon reversed
 * in red (like a deletion), no counts: it adds nothing to any progress.
 * Picking it opens the file at its new path.
 */
function MovedItem(props: {
	file: FileView;
	depth: number;
	onSelect: (index: number) => void;
	find?: TreeFind;
}) {
	const { file } = props;
	const old = file.oldPath ?? "";
	const oldName = old.slice(old.lastIndexOf("/") + 1);
	const where = useId();
	return (
		<li>
			<Tooltip
				content={
					<>
						<TipTitle
							name={oldName}
							path={<TooltipPath>{old}</TooltipPath>}
							pathText={old}
						/>
						<TipLines>
							<TipLine kind="moved" icon={MOVED_ICON}>
								Moved to <TooltipPath>{file.path}</TooltipPath>
							</TipLine>
						</TipLines>
					</>
				}
				lazy
				describe={false}
			>
				{(trigger) => (
					<button
						type="button"
						{...trigger}
						aria-describedby={where}
						data-moved={old}
						onClick={() => props.onSelect(file.index)}
						style={indent(props.depth)}
						className="flex w-full items-center gap-1.5 rounded-md py-0.5 pr-1 pointer-coarse:min-h-10 text-left text-sm text-muted opacity-60 transition-colors hover:bg-overlay hover:opacity-100 focus-visible:outline-2 focus-visible:outline-accent motion-reduce:transition-none"
					>
						<span aria-hidden className="w-4 shrink-0" />
						{MOVED_ICON}
						<span
							data-testid="tree-name"
							className="min-w-0 flex-1 truncate font-mono text-[0.8125rem]"
						>
							<MarkedText
								text={oldName}
								marks={props.find?.oldNameMarks(file.index) ?? []}
							/>
						</span>
						<span className="sr-only">, moved away</span>
					</button>
				)}
			</Tooltip>
			{/* Where it went: the row's description, outside it so its name
			    doesn't carry the new path (a lookup by that path finds one row). */}
			<span id={where} className="sr-only">
				moved to {file.path}
			</span>
		</li>
	);
}

function Children(props: Level & { nodes: Node[] }) {
	return (
		<ul>
			{props.nodes.map((node) =>
				node.kind === "file" ? (
					<FileItem
						key={`f:${node.file.index}`}
						file={node.file}
						unit={props.unit}
						depth={props.depth}
						current={props.current === node.file.index}
						mark={markOf(node.file.path, props.openedPath, props.currentPath)}
						onSelect={props.onSelect}
						threads={props.threadsOf(node.file)}
						eyes={props.eyesOf(node.file)}
						eyesFrom={props.eyesFrom}
						find={props.find}
						agentThreads={props.agentThreadsOf(node.file)}
						agentUnread={props.agentUnreadOf(node.file)}
						base={props.baseOf?.(node.file)}
					/>
				) : node.kind === "moved" ? (
					<MovedItem
						key={`m:${node.file.index}`}
						file={node.file}
						depth={props.depth}
						onSelect={props.onSelect}
						find={props.find}
					/>
				) : (
					<FolderItem
						key={`d:${node.folder.path}`}
						{...props}
						folder={node.folder}
					/>
				),
			)}
		</ul>
	);
}

/** A Fold all / Open all icon button above the tree. */
function TreeAction(props: {
	label: string;
	icon: typeof FoldIcon;
	onClick: () => void;
}) {
	const { icon: Icon } = props;
	return (
		<Tooltip content={props.label}>
			{(trigger) => (
				<button
					type="button"
					{...trigger}
					aria-label={props.label}
					onClick={props.onClick}
					className="flex h-7 w-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent motion-reduce:transition-none pointer-coarse:h-10 pointer-coarse:w-10"
				>
					<Icon size={16} aria-hidden />
				</button>
			)}
		</Tooltip>
	);
}

/**
 * The since view's gone files in the tree (FileTree's `gone`, CAR-565):
 * files only the interdiff has (everything of them on the compared patch
 * set undone, or deleted since), each counted by its units.
 */
export interface TreeGone {
	files: FileView[];
	/** The compared patch set: the section's title names it. */
	from: number;
	/** The interdiff's change to it is the base's, not the author's. */
	base: (file: FileView) => boolean;
}

/** The review's artifacts in the tree (FileTree's `artifacts`). */
export interface TreeArtifacts {
	/** Their files, every shown path under ARTIFACTS_FOLDER. */
	files: FileView[];
	/** Asked, not answered: a busy row under the title, never none. */
	pending: boolean;
	/** They couldn't be read: said under the title, never none. */
	failed: string | null;
	/** GitHub's artifacts (CAR-575): the first read under way, failed, or left out. */
	github?: GithubArtifactsState;
	/**
	 * GitHub's artifacts are being read for the first time (CAR-575): no
	 * section is made for it (it would push the files down and back up), so
	 * the tree's own spinner, laid over the first row's end, is the one here.
	 */
	importing?: boolean;
}

/**
 * A section's title in the tree: a small label between the brand's
 * flourishes (Filigree), as Home's sections have.
 */
function SectionTitle(props: { label: string; testId: string }) {
	return (
		<h3
			data-testid={props.testId}
			className="mt-2 mb-1 text-[11px] font-semibold tracking-[0.18em] text-label uppercase"
		>
			<FiligreeLabel label={props.label} size={SMALL_FLOURISH} />
		</h3>
	);
}

/**
 * The Review Artifacts section (a title, then the artifacts as a tree of
 * their own folders; or its busy or failed row), then the Files title.
 * Nothing when there are no artifacts and Advanced is off: the tree as
 * ever, with no titles.
 */
function ArtifactsPart(props: {
	artifacts: TreeArtifacts;
	tree: Folder | null;
	level: Level;
}) {
	const { artifacts, tree, level } = props;
	const advancedOn = advanced.use();
	if (
		!artifactSectionsShown({
			count: artifacts.files.length,
			pending: artifacts.pending,
			failed: artifacts.failed !== null,
			advanced: advancedOn,
			github: githubHasNews(artifacts.github),
		})
	) {
		return null;
	}
	// The one top folder is the title's: what is under it shows as the tree.
	const top = tree?.children[0];
	const row = (content: ReactNode, busy?: boolean) => (
		<ul>
			<li
				aria-busy={busy || undefined}
				className="flex min-h-8 items-center px-2 text-sm text-muted"
			>
				{content}
			</li>
		</ul>
	);
	return (
		<div data-testid="tree-artifacts">
			<SectionTitle label={ARTIFACTS_FOLDER} testId="tree-artifacts-title" />
			{artifacts.failed ? (
				row(
					<LabeledIcon
						icon={AlertIcon}
						label={`Review artifacts couldn't be read: ${artifacts.failed}`}
						className="text-bad"
					/>,
				)
			) : artifacts.pending ? (
				row(<Spinner label="Loading review artifacts" size={12} />, true)
			) : top?.kind === "folder" ? (
				<Children {...level} nodes={top.folder.children} />
			) : null}
			<GithubStatus
				github={artifacts.github}
				compact
				testId="tree-github-artifacts"
			/>
			<SectionTitle label="Files" testId="tree-files-divider" />
		</div>
	);
}

/** The sidebar's tabs: the file tree, and the PR's conversations (ThreadsPanel). */
export type SidebarTab = "files" | "threads";

/** The Threads tab's count: open conversations, or loading, or which region failed. */
export type ThreadsCount =
	| { state: "loading" }
	| { state: "failed"; what: string }
	| { state: "open"; n: number };

export interface TreeTabs {
	tab: SidebarTab;
	onTab: (tab: SidebarTab) => void;
	/** What the Threads tab counts (ThreadsPanel's threadsCount). */
	count: ThreadsCount;
	/** The Threads tab's panel. */
	panel: ReactNode;
	/** The Threads tab's own controls in the bar (Show resolved). */
	controls?: ReactNode;
}

const TAB_ORDER: SidebarTab[] = ["files", "threads"];

/** One sidebar tab: an icon (Threads with its open count), a tooltip, an accessible name. */
function TabButton(props: {
	id: string;
	panel: string;
	tab: SidebarTab;
	selected: boolean;
	count: ThreadsCount;
	onSelect: (tab: SidebarTab) => void;
	onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => void;
}) {
	const files = props.tab === "files";
	const Icon = files ? FileDirectoryIcon : CommentDiscussionIcon;
	const { count } = props;
	// Its keys on a desktop, as Find's button shows its own.
	const desktop = useMedia(NOT_PHONE);
	const name = files
		? "Files"
		: count.state === "loading"
			? "Threads, loading"
			: count.state === "failed"
				? `Threads, couldn't load ${count.what}`
				: `Threads, ${count.n} open`;
	return (
		<Tooltip
			content={
				files ? (
					"Files"
				) : count.state === "failed" ? (
					`Threads: couldn't load ${count.what}`
				) : desktop ? (
					<span className="flex items-center gap-2">
						Threads
						<Keys keys="j" />
						<Keys keys="k" />
					</span>
				) : (
					"Threads"
				)
			}
			describe={false}
		>
			{(trigger) => (
				<button
					type="button"
					{...trigger}
					id={props.id}
					role="tab"
					aria-selected={props.selected}
					aria-controls={props.panel}
					aria-label={name}
					tabIndex={props.selected ? 0 : -1}
					data-tab={props.tab}
					onClick={() => props.onSelect(props.tab)}
					onKeyDown={props.onKeyDown}
					className={`flex h-7 min-w-7 items-center justify-center gap-1 rounded-md px-1.5 text-xs transition-colors hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent motion-reduce:transition-none pointer-coarse:h-10 pointer-coarse:min-w-10 ${
						props.selected
							? "bg-accent/12 text-ink shadow-[inset_0_-2px_0_var(--color-accent)]"
							: "text-muted"
					}`}
				>
					<Icon size={16} aria-hidden />
					{!files &&
						(count.state === "loading" ? (
							<SpinnerIcon size={12} />
						) : count.state === "failed" ? (
							<AlertIcon
								size={12}
								aria-hidden
								data-testid="threads-tab-failed"
								className="text-bad"
							/>
						) : (
							<span data-testid="threads-open" className="tabular-nums">
								{count.n}
							</span>
						))}
				</button>
			)}
		</Tooltip>
	);
}

/**
 * The changed files as a folder tree, in the page's order (fileOrder), with
 * review status; a renamed file also shows at its old path. Folders fold
 * (view state only, kept per PR under `foldKey`); opening a file
 * (`revealSeq`) unfolds its folded folders. Dots mark the opened file and
 * the one in view, on their rows and their folders.
 */
export function FileTree(props: {
	files: FileView[];
	unit: Unit;
	/** The file in view (scroll-tracked). */
	current: number | null;
	/** The file last opened (picked, linked or expanded); null: none yet. */
	opened?: number | null;
	onSelect: (index: number) => void;
	/** Each file's review threads on the viewed head (fileThreads). */
	threadsOf?: (file: FileView) => ReviewThread[];
	/** Each file's agent threads (a second, agent-tinted dot). */
	agentThreadsOf?: (file: FileView) => AgentThread[];
	/** Whether an agent message in the file (a conversation of its threads, or its agent threads) is unseen. */
	agentUnreadOf?: (file: FileView) => boolean;
	/** The threads are still on their way: no file's dot means none yet. */
	threadsLoading?: boolean;
	/** Agent threads wait for their place (their dots come once placed). */
	agentLoading?: boolean;
	/** Where this PR's fold state is kept (foldsKey); null: in memory only. */
	foldKey?: string | null;
	/**
	 * Bumped on each opening of a file (a pick, a link, a header): the
	 * opened file's folded folders unfold, even right after load.
	 */
	revealSeq?: number;
	/** In a comparison the engine answered: each file's dot (since.ts eyesOf). */
	eyesOf?: (file: FileView) => Eyes | null;
	/** The compared patch set, for the dots' names. */
	eyesFrom?: number;
	/**
	 * The "needs eyes" filter (hides files with nothing to read here, never clusters):
	 * its state and its toggle, shown only in such a comparison.
	 */
	filter?: { on: boolean; onChange: (on: boolean) => void };
	/** The find's counts and name marks (Find in PR); nothing is hidden by it. */
	find?: TreeFind;
	/** The Files / Threads tabs above the tree (Files changed's sidebar). */
	tabs?: TreeTabs;
	/**
	 * The review's artifacts (CAR-438): a Review Artifacts section first
	 * (its title, then their folders), then the Files title, then the PR's
	 * files. None (no artifacts, and none on their way, and Advanced off):
	 * the tree as ever.
	 */
	artifacts?: TreeArtifacts;
	/**
	 * The since view's gone files (CAR-565): a section of their own after
	 * the files, as the page shows them after the files' diffs.
	 */
	gone?: TreeGone;
	/** The since view's answer is on its way: its dots and gone files may still come. */
	sinceLoading?: boolean;
	/**
	 * A chapter's page (CAR-537): its outline takes the folders' place in
	 * the Files tab (the folders' tools go with them); the Threads tab is
	 * unchanged.
	 */
	outline?: ReactNode;
}) {
	const { files, current, filter, tabs, artifacts, gone } = props;
	const ids = useId();
	const tabId = (t: SidebarTab) => `${ids}-tab-${t}`;
	const panelId = `${ids}-panel`;
	const shownTab: SidebarTab = tabs?.tab ?? "files";
	// Arrow keys move between the tabs (and select them), Home and End too.
	const onTabKey = (e: KeyboardEvent<HTMLButtonElement>) => {
		if (!tabs) return;
		const at = TAB_ORDER.indexOf(tabs.tab);
		const to =
			e.key === "ArrowRight"
				? TAB_ORDER[(at + 1) % TAB_ORDER.length]
				: e.key === "ArrowLeft"
					? TAB_ORDER[(at + TAB_ORDER.length - 1) % TAB_ORDER.length]
					: e.key === "Home"
						? TAB_ORDER[0]
						: e.key === "End"
							? TAB_ORDER[TAB_ORDER.length - 1]
							: undefined;
		if (!to) return;
		e.preventDefault();
		tabs.onTab(to);
		document.getElementById(tabId(to))?.focus();
	};
	const opened = props.opened ?? null;
	const tree = useMemo(() => buildTree(files), [files]);
	const artFiles = artifacts?.files;
	// Its one top folder (every shown path is under it), never merged with
	// what is inside.
	const artTree = useMemo(
		() =>
			artFiles && artFiles.length > 0
				? buildTree(artFiles, { keepTop: true })
				: null,
		[artFiles],
	);
	const goneFiles = gone?.files;
	const goneTree = useMemo(
		() => (goneFiles && goneFiles.length > 0 ? buildTree(goneFiles) : null),
		[goneFiles],
	);
	const allFolders = useMemo(
		() => [
			...new Set([
				...(artTree?.children[0]?.kind === "folder"
					? folderPaths(artTree.children[0].folder)
					: []),
				...folderPaths(tree),
				...(goneTree ? folderPaths(goneTree) : []),
			]),
		],
		[tree, artTree, goneTree],
	);
	const everyFile = useMemo(
		() =>
			artFiles?.length || goneFiles?.length
				? [...(artFiles ?? []), ...files, ...(goneFiles ?? [])]
				: files,
		[artFiles, files, goneFiles],
	);
	const folds = useFolds(props.foldKey ?? null, everyFile, {
		seq: props.revealSeq ?? 0,
		index: opened,
	});
	const pathOf = (index: number | null) =>
		index === null ? undefined : everyFile.find((f) => f.index === index)?.path;
	const level = {
		unit: props.unit,
		depth: 0,
		current,
		currentPath: pathOf(current),
		openedPath: pathOf(opened),
		onSelect: props.onSelect,
		threadsOf: props.threadsOf ?? NONE,
		agentThreadsOf: props.agentThreadsOf ?? NO_AGENT,
		agentUnreadOf: props.agentUnreadOf ?? NO_UNREAD,
		threadsLoading: props.threadsLoading === true,
		folds,
		eyesOf: props.eyesOf ?? NO_EYES,
		eyesFrom: props.eyesFrom,
		find: props.find,
		baseOf: gone?.base,
	};
	const artifactsPart = artifacts && (
		<ArtifactsPart artifacts={artifacts} tree={artTree} level={level} />
	);
	const folderTools = !props.outline && (allFolders.length > 0 || filter) && (
		<div
			role="toolbar"
			aria-label="Folders"
			className="flex flex-1 items-center justify-end gap-1 pt-1"
		>
			{filter && (
				<Tooltip content="Needs eyes: hide files with nothing to read here">
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							aria-label="Needs eyes"
							aria-pressed={filter.on}
							data-testid="needs-eyes"
							onClick={() => filter.onChange(!filter.on)}
							className={`mr-auto flex h-7 items-center gap-1 rounded-md px-1.5 text-xs transition-colors hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent motion-reduce:transition-none pointer-coarse:h-10 ${
								filter.on ? "bg-warn/15 text-warn" : "text-muted hover:text-ink"
							}`}
						>
							<EyeIcon size={16} aria-hidden />
							needs eyes
						</button>
					)}
				</Tooltip>
			)}
			{allFolders.length > 0 && (
				<>
					<TreeAction
						label="Fold all"
						icon={FoldIcon}
						onClick={() => folds.setAll(allFolders)}
					/>
					<TreeAction
						label="Open all"
						icon={UnfoldIcon}
						onClick={() => folds.setAll([])}
					/>
				</>
			)}
		</div>
	);
	const importing = artifacts?.importing === true;
	const treeBusy =
		props.threadsLoading ||
		importing ||
		props.agentLoading ||
		props.sinceLoading;
	const treeNav = props.outline ?? (
		<nav
			aria-label="Files"
			aria-busy={treeBusy || undefined}
			data-testid="file-tree"
			className="relative"
		>
			{treeBusy && (
				// Laid over the first row's end, so the tree doesn't move when
				// it goes; taps go through to the row under it. One at a time:
				// comments, then GitHub's artifacts, then agent threads, then what
				// changed since.
				<Spinner
					label={
						props.threadsLoading
							? "Loading comments"
							: importing
								? "Loading GitHub artifacts"
								: props.agentLoading
									? "Placing agent threads"
									: "Computing what changed"
					}
					className="pointer-events-none absolute top-0 right-0 z-[5] h-6 rounded-full border border-line bg-raised px-1 shadow-control"
				/>
			)}
			{artifactsPart}
			<Children nodes={tree.children} {...level} />
			{gone && goneTree && (
				<div data-testid="tree-gone">
					<SectionTitle
						label={`Gone since PS${gone.from}`}
						testId="tree-gone-title"
					/>
					<Children nodes={goneTree.children} {...level} />
				</div>
			)}
		</nav>
	);
	// Stays on top while the tree scrolls under it, on the background of
	// what holds the tree (--tree-bg).
	const bar =
		"sticky top-0 z-10 mb-1 flex items-center gap-1 bg-(--tree-bg,var(--color-canvas))";
	if (!tabs) {
		return (
			<div>
				{folderTools && <div className={bar}>{folderTools}</div>}
				{treeNav}
			</div>
		);
	}
	return (
		<div>
			<div className={bar}>
				<div
					role="tablist"
					aria-label="Sidebar"
					className="flex items-center gap-0.5 pt-1"
				>
					{TAB_ORDER.map((t) => (
						<TabButton
							key={t}
							id={tabId(t)}
							panel={panelId}
							tab={t}
							selected={shownTab === t}
							count={tabs.count}
							onSelect={tabs.onTab}
							onKeyDown={onTabKey}
						/>
					))}
				</div>
				{shownTab === "files"
					? folderTools
					: tabs.controls && (
							<div
								role="toolbar"
								aria-label="Threads"
								className="flex flex-1 items-center justify-end gap-1 pt-1"
							>
								{tabs.controls}
							</div>
						)}
			</div>
			<div id={panelId} role="tabpanel" aria-labelledby={tabId(shownTab)}>
				{shownTab === "files" ? treeNav : tabs.panel}
			</div>
		</div>
	);
}
