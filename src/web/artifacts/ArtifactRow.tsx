import {
	AlertIcon,
	CloudOfflineIcon,
	CommentIcon,
	DashIcon,
	DiffAddedIcon,
	DiffModifiedIcon,
	DiffRemovedIcon,
	EyeIcon,
	PersonIcon,
	QuestionIcon,
	SparkleFillIcon,
	UndoIcon,
	UnfoldIcon,
} from "@primer/octicons-react";
import { useQuery } from "@tanstack/react-query";
import { memo, type ReactNode, useMemo, useState } from "react";
import type {
	ArtifactClusterView,
	ArtifactFileView,
	ArtifactShown,
	ArtifactVersion,
} from "../../shared/artifacts";
import { intersect, type LineRanges } from "../../shared/lineRanges";
import type {
	ClusterState,
	StateChange,
} from "../../shared/types";
import { artifactBlobUrl } from "../api";
import { ClusterControls } from "../files/ClusterControls";
import { ImageSingle } from "../files/renderers/image/ImageSingle";
import { useImageSide } from "../files/renderers/image/useImageSide";
import { renderSource } from "../files/renderers/markdown/renderBlocks";
import { LabeledIcon } from "../overview/parts";
import { RelativeTime, relativeTime } from "../RelativeTime";
import { SkeletonBar, Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { ErrorMessage } from "../ui";
import { type DiffRow, lineDiff } from "./lineDiff";

/**
 * One attached path of the Review Artifacts tab (CAR-438): its before and
 * after versions, the shown pair's changes with their marks, and a
 * version picker that compares any two versions (read-only). Every text
 * from an attacher (path, media type, file content) renders as text.
 */

const short = (oid: string) => oid.slice(0, 7);

/** Why marks are locked when the tab can't write (as of a cutoff, another viewer). */
const READ_ONLY = "Read-only: not your own review";

const isImage = (v: ArtifactVersion | null) =>
	v?.mediaType.startsWith("image/") === true;
const isMarkdown = (v: ArtifactVersion | null) =>
	v?.mediaType === "text/markdown";

/** A version's attacher as an icon: the reviewer or their agent. */
function attacherName(v: ArtifactVersion): string {
	if (v.attacher !== "ai") return v.reviewer;
	return `${v.reviewer}'s agent${v.agent ? ` (${v.agent})` : ""}`;
}

function Attacher({ version }: { version: ArtifactVersion }) {
	const label = `Attached by ${attacherName(version)}`;
	return version.attacher === "ai" ? (
		<LabeledIcon
			icon={SparkleFillIcon}
			label={label}
			size={12}
			className="text-agent-ink"
		/>
	) : (
		<LabeledIcon
			icon={PersonIcon}
			label={label}
			size={12}
			className="text-muted"
		/>
	);
}

/** "Possibly outdated": shown from an earlier commit (and its patch set). */
function OutdatedBadge({
	outdated,
}: {
	outdated: NonNullable<ArtifactShown["outdated"]>;
}) {
	const origin =
		outdated.patchset === null
			? short(outdated.fromCommit)
			: `PS ${outdated.patchset} · ${short(outdated.fromCommit)}`;
	return (
		<Tooltip
			content={`Attached to ${short(outdated.fromCommit)}${
				outdated.patchset === null ? "" : ` (patch set ${outdated.patchset})`
			}, not to this commit`}
		>
			{(trigger) => (
				<span
					{...trigger}
					data-testid="artifact-outdated"
					// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
					tabIndex={0}
					className="inline-flex min-h-6 items-center gap-1 rounded-full border border-warn/50 px-2 text-xs font-medium text-warn focus-visible:outline-2 focus-visible:outline-accent"
				>
					<AlertIcon size={12} aria-hidden />
					Possibly outdated
					<span className="font-mono text-faint">{origin}</span>
				</span>
			)}
		</Tooltip>
	);
}

/** One side's version: commit, attacher, time, and what isn't shared. */
function VersionCell(props: {
	label: "before" | "after";
	/** Shown instead of the label (the since view's "PS 1" and "now"). */
	title?: string;
	shown: ArtifactVersion | null;
	outdated?: ArtifactShown["outdated"];
	testId: string;
}) {
	const v = props.shown;
	const tone = props.label === "before" ? "text-del-ink" : "text-add-ink";
	return (
		<div
			data-testid={props.testId}
			className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted"
		>
			<span className={`font-semibold uppercase tracking-wide ${tone}`}>
				{props.title ?? props.label}
			</span>
			{v ? (
				<>
					<span className="font-mono text-ink-soft">{short(v.commit)}</span>
					<Attacher version={v} />
					<RelativeTime iso={v.at} />
					{!v.shared && (
						<LabeledIcon
							icon={CloudOfflineIcon}
							label="Not shared"
							size={12}
							className="text-faint"
						/>
					)}
					{props.outdated && <OutdatedBadge outdated={props.outdated} />}
				</>
			) : (
				<span className="text-faint">none</span>
			)}
		</div>
	);
}

/** The path's change: added, removed or changed (or, since, unchanged). */
function StatusIcon({ file }: { file: ArtifactFileView }) {
	const { before, after, since } = file.artifact;
	return since?.unchanged ? (
		<LabeledIcon
			icon={DashIcon}
			label={`Unchanged since PS ${since.from}`}
			className="text-faint"
		/>
	) : !before ? (
		<LabeledIcon icon={DiffAddedIcon} label="Added" className="text-add-ink" />
	) : !after ? (
		<LabeledIcon
			icon={DiffRemovedIcon}
			label="Removed"
			className="text-del-ink"
		/>
	) : (
		<LabeledIcon
			icon={DiffModifiedIcon}
			label="Changed"
			className="text-warn"
		/>
	);
}

async function fetchText(url: string): Promise<string> {
	const response = await fetch(url);
	if (!response.ok) throw new Error(`Could not read it (${response.status})`);
	return response.text();
}

/** A version's text, by its immutable URL. */
const useText = (url: string | null) =>
	useQuery({
		queryKey: ["artifact-text", url],
		queryFn: () => fetchText(url ?? ""),
		enabled: url !== null,
		staleTime: Number.POSITIVE_INFINITY,
	});

/** Where a version's bytes are read from: a file of its row, by its side. */
interface Source {
	version: ArtifactVersion;
	url: string;
}

/** Two images, before | after (stacked on a phone). */
function ImagePair(props: { before: Source | null; after: Source | null }) {
	return (
		<div className="grid gap-3 sm:grid-cols-2">
			<ImageCell source={props.before} alt="Before" tone="del" />
			<ImageCell source={props.after} alt="After" tone="add" />
		</div>
	);
}

function ImageCell(props: {
	source: Source | null;
	alt: string;
	tone: "del" | "add";
}) {
	const v = props.source?.version;
	const side = useImageSide(props.source?.url ?? null, v?.size, true, {
		svg: v?.mediaType === "image/svg+xml",
	});
	if (!props.source) return <div className="hidden sm:block" />;
	return (
		<ImageSingle
			side={side}
			alt={props.alt}
			tone={props.tone}
			label={props.alt}
			actual={false}
		/>
	);
}

/** A Markdown version rendered (sanitized, images not loaded). */
function RenderedCell(props: { source: Source | null; label: string }) {
	const text = useText(props.source?.url ?? null);
	if (!props.source) return <div className="hidden sm:block" />;
	return (
		<div className="min-w-0 rounded-md border border-line bg-surface p-3">
			{text.isPending ? (
				<div aria-busy="true" className="space-y-2">
					<Spinner label={`Loading ${props.label}`} size={14} />
					<SkeletonBar className="w-2/3" />
				</div>
			) : text.isError ? (
				<ErrorMessage error={text.error} />
			) : (
				<div
					className="markdown-body min-w-0 overflow-x-auto"
					// biome-ignore lint/security/noDangerouslySetInnerHtml: renderSource sanitizes (DOMPurify allow-list, safeHref, no remote images: renderBlocks.ts).
					dangerouslySetInnerHTML={{
						__html: renderSource(text.data, { image: () => null }),
					}}
				/>
			)}
		</div>
	);
}

const ROW_TONE: Record<DiffRow["kind"], string> = {
	same: "",
	del: "bg-del text-del-ink",
	add: "bg-add text-add-ink",
};
const SIGN: Record<DiffRow["kind"], string> = { same: " ", del: "-", add: "+" };

/** A yellow rail on an inconclusive line (a carried mark, never reviewed). */
const INCONCLUSIVE_ROW = "shadow-[inset_3px_0_0_var(--color-warn)]";

/** Diff rows: old and new line numbers, the sign, the text (scrolls on its own). */
function Lines({
	rows,
	done,
	inconclusive = [],
}: {
	rows: DiffRow[];
	done?: boolean;
	/** Rows (by index: a cluster's line index) whose mark is inconclusive. */
	inconclusive?: LineRanges;
}) {
	return (
		<div className="overflow-x-auto">
			<table className="w-full border-collapse font-mono text-xs leading-5">
				<tbody>
					{rows.map((r, i) => {
						const open = intersect(inconclusive, [[i, i + 1]]).length > 0;
						return (
							<tr
								// biome-ignore lint/suspicious/noArrayIndexKey: rows are positional.
								key={i}
								data-kind={r.kind}
								data-inconclusive={open || undefined}
								className={`${ROW_TONE[r.kind]} ${done ? "opacity-60" : ""} ${open ? INCONCLUSIVE_ROW : ""}`}
							>
								<td className="w-10 select-none px-1 text-right text-faint tabular-nums">
									{r.old ?? ""}
								</td>
								<td className="w-10 select-none px-1 text-right text-faint tabular-nums">
									{r.new ?? ""}
								</td>
								<td className="w-4 select-none text-center" aria-hidden>
									{SIGN[r.kind]}
								</td>
								<td className="whitespace-pre pr-3">{r.text}</td>
							</tr>
						);
					})}
				</tbody>
			</table>
		</div>
	);
}

const clusterRows = (c: ArtifactClusterView): DiffRow[] => [
	...c.removed.map((text, i) => ({
		kind: "del" as const,
		text,
		old: c.oldStart + i,
	})),
	...c.added.map((text, i) => ({
		kind: "add" as const,
		text,
		new: c.newStart + i,
	})),
];

/**
 * A carried mark (owner, 2026-12-07): "Inconclusive review", yellow, until
 * the reviewer marks it again; a click marks the cluster reviewed, as the
 * tick does. 40px on touch.
 */
function InconclusiveFlag(props: { onReview: () => void; readOnly: boolean }) {
	return (
		<Tooltip
			content={
				props.readOnly
					? READ_ONLY
					: "Carried from another version: click to mark reviewed"
			}
		>
			{(trigger) => (
				<button
					type="button"
					{...trigger}
					aria-label="Inconclusive review"
					disabled={props.readOnly}
					onClick={props.onReview}
					className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-warn hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed pointer-coarse:-my-2 pointer-coarse:h-10 pointer-coarse:w-10"
				>
					<QuestionIcon size={16} aria-hidden />
				</button>
			)}
		</Tooltip>
	);
}

/** The shown pair's clusters, each with its marks (the server's, counted). */
function Clusters(props: {
	file: ArtifactFileView;
	writable: boolean;
	onMark: (changes: StateChange[]) => void;
}) {
	const { file } = props;
	const toggle = (c: ArtifactClusterView) =>
		props.onMark([
			{
				key: c.key,
				state: (c.state === "unreviewed"
					? "reviewed"
					: "unreviewed") as ClusterState,
			},
		]);
	const crossOff = (c: ArtifactClusterView) =>
		props.onMark([
			{
				key: c.key,
				state: c.state === "crossed-off" ? "unreviewed" : "crossed-off",
			},
		]);
	if (file.clusters.length === 0) {
		return <p className="px-3 py-2 text-xs text-muted">Identical</p>;
	}
	return (
		<div className="divide-y divide-line">
			{file.clusters.map((c) => {
				const inconclusive =
					!file.artifact.unreadable && (c.inconclusiveLines?.length ?? 0) > 0;
				return (
					<div
						key={c.key}
						data-testid="artifact-cluster"
						data-state={c.state}
						data-inconclusive={inconclusive || undefined}
					>
						<div className="flex min-h-10 items-center gap-2 bg-hunk px-2 text-xs text-hunk-ink">
							{file.artifact.unreadable ? (
								<LabeledIcon
									icon={AlertIcon}
									label="Unreadable: can't be marked"
									className="text-bad"
								/>
							) : (
								<ClusterControls
									cluster={c}
									onToggle={toggle}
									onCrossOff={crossOff}
									readOnly={!props.writable}
									readOnlyTip={READ_ONLY}
								/>
							)}
							{inconclusive && (
								<InconclusiveFlag
									readOnly={!props.writable}
									onReview={() =>
										props.onMark([{ key: c.key, state: "reviewed" }])
									}
								/>
							)}
							<span className="min-w-0 truncate">
								{c.kind === "file"
									? c.label
									: `${c.oldCount > 0 ? `−${c.oldStart}` : ""}${c.oldCount > 0 && c.newCount > 0 ? " " : ""}${c.newCount > 0 ? `+${c.newStart}` : ""}`}
							</span>
						</div>
						{c.kind === "lines" && (
							<Lines
								rows={clusterRows(c)}
								done={c.state !== "unreviewed"}
								inconclusive={inconclusive ? c.inconclusiveLines : undefined}
							/>
						)}
					</div>
				);
			})}
		</div>
	);
}

/** Two versions' texts, line diffed (read-only: marks are the shown pair's). */
function TextCompare(props: { from: Source | null; to: Source | null }) {
	const from = useText(props.from?.url ?? null);
	const to = useText(props.to?.url ?? null);
	const pending =
		(props.from !== null && from.isPending) ||
		(props.to !== null && to.isPending);
	const error = from.error ?? to.error;
	// Diffed once per pair of texts, never on a re-render (a mark elsewhere).
	const rows = useMemo(
		() =>
			from.data === undefined && to.data === undefined
				? []
				: lineDiff(from.data ?? "", to.data ?? ""),
		[from.data, to.data],
	);
	if (pending) {
		return (
			<div aria-busy="true" className="space-y-2 p-3">
				<Spinner label="Loading versions" size={14} />
				<SkeletonBar className="w-2/3" />
				<SkeletonBar className="w-1/2" />
			</div>
		);
	}
	if (error) return <ErrorMessage error={error} />;
	if (rows === "too-long") {
		return <p className="px-3 py-2 text-xs text-warn">Too long to compare</p>;
	}
	if (rows.every((r) => r.kind === "same")) {
		return <p className="px-3 py-2 text-xs text-muted">Identical</p>;
	}
	return <FoldedLines rows={rows} />;
}

/** Unchanged lines kept around each change (the rest fold). */
const CONTEXT = 3;
/** Rows drawn at a time; more on demand. */
const ROWS_PAGE = 2000;

type Piece = { rows: DiffRow[] } | { fold: DiffRow[]; at: number };

/** Runs of unchanged rows longer than the context fold, at the edges too. */
function foldRows(rows: readonly DiffRow[], context = CONTEXT): Piece[] {
	const pieces: Piece[] = [];
	let shown: DiffRow[] = [];
	let i = 0;
	while (i < rows.length) {
		if (rows[i]?.kind !== "same") {
			shown.push(rows[i] as DiffRow);
			i++;
			continue;
		}
		let j = i;
		while (j < rows.length && rows[j]?.kind === "same") j++;
		const run = rows.slice(i, j);
		const keepBefore = i === 0 ? 0 : context;
		const keepAfter = j === rows.length ? 0 : context;
		if (run.length > keepBefore + keepAfter + 1) {
			shown.push(...run.slice(0, keepBefore));
			if (shown.length > 0) pieces.push({ rows: shown });
			pieces.push({
				fold: run.slice(keepBefore, run.length - keepAfter),
				at: i + keepBefore,
			});
			shown = run.slice(run.length - keepAfter);
		} else {
			shown.push(...run);
		}
		i = j;
	}
	if (shown.length > 0) pieces.push({ rows: shown });
	return pieces;
}

/** A comparison's rows, long unchanged runs folded behind a button, drawn a page at a time. */
function FoldedLines({ rows }: { rows: DiffRow[] }) {
	const pieces = useMemo(() => foldRows(rows), [rows]);
	const [open, setOpen] = useState<ReadonlySet<number>>(new Set());
	const [limit, setLimit] = useState(ROWS_PAGE);
	const out: ReactNode[] = [];
	let drawn = 0;
	for (const [i, piece] of pieces.entries()) {
		if (drawn >= limit) break;
		const list =
			"rows" in piece ? piece.rows : open.has(piece.at) ? piece.fold : null;
		if (list) {
			const part = list.slice(0, limit - drawn);
			drawn += part.length;
			out.push(<Lines key={i} rows={part} />);
		} else if ("fold" in piece) {
			const n = piece.fold.length;
			out.push(
				<button
					key={i}
					type="button"
					onClick={() => setOpen(new Set([...open, piece.at]))}
					className="flex min-h-10 w-full items-center justify-center gap-1 bg-hunk text-xs text-hunk-ink hover:bg-overlay focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
				>
					<UnfoldIcon size={14} aria-hidden />
					{`Show ${n} unchanged ${n === 1 ? "line" : "lines"}`}
				</button>,
			);
		}
	}
	const total = pieces.reduce(
		(n, p) =>
			n + ("rows" in p ? p.rows.length : open.has(p.at) ? p.fold.length : 0),
		0,
	);
	return (
		<div>
			{out}
			{drawn < total && (
				<button
					type="button"
					onClick={() => setLimit(limit + ROWS_PAGE)}
					className="flex min-h-10 w-full items-center justify-center text-xs text-muted hover:bg-overlay focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
				>
					{`Show ${Math.min(ROWS_PAGE, total - drawn)} more lines`}
				</button>
			)}
		</div>
	);
}

/** A version picker option's text (plain: an option holds no markup). */
function optionText(v: ArtifactVersion, now: number): string {
	return [
		v.side,
		short(v.commit),
		attacherName(v),
		relativeTime(new Date(v.at), now),
		...(v.shared ? [] : ["not shared"]),
	].join(" · ");
}

function Picker(props: {
	label: "From" | "To";
	value: string;
	versions: ArtifactVersion[];
	onChange: (id: string) => void;
}) {
	const now = Date.now();
	return (
		<label className="flex min-w-0 flex-1 items-center gap-2 text-xs text-muted">
			<span className="shrink-0">{props.label}</span>
			<select
				value={props.value}
				onChange={(e) => props.onChange(e.target.value)}
				className="min-h-10 min-w-0 flex-1 rounded-md border border-line-strong bg-surface px-2 text-xs text-ink focus-visible:outline-2 focus-visible:outline-accent"
			>
				<option value="">none</option>
				{props.versions.map((v) => (
					<option key={v.id} value={v.id}>
						{optionText(v, now)}
					</option>
				))}
			</select>
		</label>
	);
}

export const ArtifactRow = memo(function ArtifactRow(props: {
	file: ArtifactFileView;
	/** Its position in ArtifactsResponse.files: the blob route's index. */
	index: number;
	writable: boolean;
	onMark: (changes: StateChange[]) => void;
}) {
	const { file, index } = props;
	const { artifact } = file;
	const row = artifact.row;
	const since = artifact.since ?? null;
	const shownBefore = artifact.before?.id ?? "";
	const shownAfter = artifact.after?.id ?? "";
	const [picked, setPicked] = useState<{ from: string; to: string } | null>(
		null,
	);
	const from = picked?.from ?? shownBefore;
	const to = picked?.to ?? shownAfter;
	const comparing = from !== shownBefore || to !== shownAfter;
	// A since file's ends are one side's versions: one list (either end's).
	const versions = (
		since
			? ((since.new ?? since.old)?.versions ?? [])
			: [...(row?.before?.versions ?? []), ...(row?.after?.versions ?? [])]
	).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
	// A version's bytes through this file: by its side in the row (an
	// unplaced file has its one version as its after; a since file's
	// server finds any of its side's versions through either end).
	const source = (id: string): Source | null => {
		if (!id) return null;
		const version =
			versions.find((v) => v.id === id) ??
			(artifact.after?.id === id ? artifact.after : null) ??
			(artifact.before?.id === id ? artifact.before : null);
		if (!version) return null;
		const side: "before" | "after" =
			!row || since
				? artifact.after?.id === id
					? "after"
					: "before"
				: version.side === "base"
					? "before"
					: "after";
		return {
			version,
			url: artifactBlobUrl(index, side, id, since?.from ?? null),
		};
	};
	const fromSource = source(from);
	const toSource = source(to);
	const images =
		isImage(fromSource?.version ?? null) || isImage(toSource?.version ?? null);
	const markdown = isMarkdown(artifact.before) || isMarkdown(artifact.after);
	const [rendered, setRendered] = useState(false);
	const pick = (next: { from?: string; to?: string }) =>
		setPicked({ from: next.from ?? from, to: next.to ?? to });
	return (
		<article
			data-testid="artifact-row"
			aria-label={artifact.path}
			className="min-w-0 overflow-hidden rounded-lg border border-line bg-raised"
		>
			<header className="flex min-h-11 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-3 py-1.5">
				<StatusIcon file={file} />
				<h3 className="min-w-0 flex-1 font-mono text-sm break-all text-ink">
					{artifact.path}
				</h3>
				{since && (
					<Tooltip
						content={
							since.side === "base"
								? "The base's version then and now"
								: "The head's version then and now"
						}
						describe={false}
					>
						{(trigger) => (
							<span
								{...trigger}
								role="img"
								aria-label={since.side === "base" ? "Base side" : "Head side"}
								// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
								tabIndex={0}
								className="inline-flex min-h-6 items-center rounded-full border border-line-strong px-2 text-xs text-muted focus-visible:outline-2 focus-visible:outline-accent"
							>
								{since.side}
							</span>
						)}
					</Tooltip>
				)}
				{markdown && !images && (
					<Tooltip
						content={rendered ? "Show lines" : "Show rendered"}
						describe={false}
					>
						{(trigger) => (
							<button
								type="button"
								{...trigger}
								aria-label="Rendered"
								aria-pressed={rendered}
								onClick={() => setRendered(!rendered)}
								className="flex h-10 w-10 items-center justify-center rounded-md text-muted hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent aria-pressed:text-accent"
							>
								<EyeIcon size={16} aria-hidden />
							</button>
						)}
					</Tooltip>
				)}
				<LabeledIcon
					icon={CommentIcon}
					label="No threads yet"
					className="text-faint"
				/>
			</header>
			<div className="grid gap-1 border-b border-line px-3 py-2 sm:grid-cols-2 sm:gap-3">
				{since ? (
					<>
						<VersionCell
							testId="artifact-before"
							label="before"
							title={`PS ${since.from}`}
							shown={artifact.before}
							outdated={since.old?.outdated}
						/>
						<VersionCell
							testId="artifact-after"
							label="after"
							title="now"
							shown={artifact.after}
							outdated={since.new?.outdated}
						/>
					</>
				) : row ? (
					<>
						<VersionCell
							testId="artifact-before"
							label="before"
							shown={artifact.before}
							outdated={row.before?.outdated}
						/>
						<VersionCell
							testId="artifact-after"
							label="after"
							shown={artifact.after}
							outdated={row.after?.outdated}
						/>
					</>
				) : (
					<VersionCell
						testId="artifact-after"
						label="after"
						shown={artifact.after}
					/>
				)}
			</div>
			{(row || since) && versions.length > 1 && (
				<div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-1.5">
					<Picker
						label="From"
						value={from}
						versions={versions}
						onChange={(id) => pick({ from: id })}
					/>
					<Picker
						label="To"
						value={to}
						versions={versions}
						onChange={(id) => pick({ to: id })}
					/>
					{comparing && (
						<Tooltip content="Back to the shown pair" describe={false}>
							{(trigger) => (
								<button
									type="button"
									{...trigger}
									aria-label="Shown pair"
									onClick={() => setPicked(null)}
									className="flex h-10 w-10 items-center justify-center rounded-md text-muted hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
								>
									<UndoIcon size={16} aria-hidden />
								</button>
							)}
						</Tooltip>
					)}
				</div>
			)}
			{since?.unchanged && !comparing ? null : comparing ? (
				<div data-testid="artifact-compare">
					{images ? (
						<div className="p-3">
							<ImagePair before={fromSource} after={toSource} />
						</div>
					) : (
						<TextCompare from={fromSource} to={toSource} />
					)}
				</div>
			) : (
				<>
					{images && (
						<div className="border-b border-line p-3">
							<ImagePair before={fromSource} after={toSource} />
						</div>
					)}
					{rendered && !images && (
						<div className="grid gap-3 border-b border-line p-3 sm:grid-cols-2">
							<RenderedCell source={fromSource} label="the before version" />
							<RenderedCell source={toSource} label="the after version" />
						</div>
					)}
					<Clusters
						file={file}
						writable={props.writable}
						onMark={props.onMark}
					/>
				</>
			)}
		</article>
	);
});
