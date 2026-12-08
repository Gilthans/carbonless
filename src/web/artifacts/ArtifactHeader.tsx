import {
	AlertIcon,
	CloudOfflineIcon,
	DashIcon,
	PersonIcon,
	SparkleFillIcon,
	UndoIcon,
	UnfoldIcon,
	VersionsIcon,
} from "@primer/octicons-react";
import {
	type QueryClient,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { type ReactNode, useMemo, useState, useSyncExternalStore } from "react";
import type {
	ArtifactFileView,
	ArtifactShown,
	ArtifactVersion,
} from "../../shared/artifacts";
import { artifactBlobUrl } from "../api";
import { ImageSingle } from "../files/renderers/image/ImageSingle";
import { useImageSide } from "../files/renderers/image/useImageSide";
import { LabeledIcon } from "../overview/parts";
import { relativeTime } from "../RelativeTime";
import { SkeletonBar, Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { ErrorMessage } from "../ui";
import { type DiffRow, lineDiff } from "./lineDiff";

/**
 * What a Review Artifacts file adds to Files changed's file header
 * (CAR-438), only what the file view can't say (owner, 2026-12-08: "This
 * is like a file, we either have it for previous patchset/base or we
 * don't"): a side carried from an earlier commit ("Possibly outdated",
 * its origin in the tooltip), a version not shared, an unreadable file,
 * a side unchanged since the since view's patch set, who attached it (an
 * icon, named in its tooltip), and, when a side has more than one
 * version, a picker behind one button that compares any two (read-only:
 * marks are the shown pair's). Every text from an attacher renders as
 * text.
 */

const short = (oid: string) => oid.slice(0, 7);

/** A version's attacher by name: the reviewer or their agent. */
function attacherName(v: ArtifactVersion): string {
	if (v.attacher !== "ai") return v.reviewer;
	return `${v.reviewer}'s agent${v.agent ? ` (${v.agent})` : ""}`;
}

/** Who attached `version`: an icon, named in its tooltip. */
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

/** A shown side carried from an earlier commit: a yellow icon, its origin in the tooltip. */
function OutdatedBadge(props: {
	outdated: NonNullable<ArtifactShown["outdated"]>;
	side: "base" | "head";
}) {
	const { outdated } = props;
	const label = `Possibly outdated: the ${props.side}'s version was attached to ${short(outdated.fromCommit)}${
		outdated.patchset === null ? "" : ` (PS ${outdated.patchset})`
	}, not to this commit`;
	return (
		<Tooltip content={label} describe={false}>
			{(trigger) => (
				<span
					{...trigger}
					role="img"
					aria-label={label}
					data-testid="artifact-outdated"
					data-side={props.side}
					// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
					tabIndex={0}
					className="relative inline-flex shrink-0 cursor-help items-center text-warn after:absolute after:top-1/2 after:left-1/2 after:h-10 after:w-8 after:-translate-x-1/2 after:-translate-y-1/2 focus-visible:outline-2 focus-visible:outline-accent"
				>
					<AlertIcon size={16} aria-hidden />
				</span>
			)}
		</Tooltip>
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

/*
 * The picked pair of each file (by its pair key), apart from the page's
 * state: the header picks, the body shows. None: the shown pair. One
 * store per query client (an app, a test), never shared between them.
 */
type Picked = { from: string; to: string };

class Picks {
	#picks = new Map<string, Picked>();
	#listeners = new Set<() => void>();
	#version = 0;
	subscribe = (l: () => void) => {
		this.#listeners.add(l);
		return () => {
			this.#listeners.delete(l);
		};
	};
	version = () => this.#version;
	get = (key: string) => this.#picks.get(key) ?? null;
	set(key: string, value: Picked | null) {
		if (value) this.#picks.set(key, value);
		else this.#picks.delete(key);
		this.#version++;
		for (const l of this.#listeners) l();
	}
}

const stores = new WeakMap<QueryClient, Picks>();

/** The file's picked pair, and the setter. */
function usePicked(key: string) {
	const client = useQueryClient();
	let store = stores.get(client);
	if (!store) {
		store = new Picks();
		stores.set(client, store);
	}
	useSyncExternalStore(store.subscribe, store.version, store.version);
	const picks = store;
	return {
		picked: picks.get(key),
		setPicked: (value: Picked | null) => picks.set(key, value),
	};
}

/** Every version of the file's path and side(s), newest first (the picker's list). */
function versionsOf(file: ArtifactFileView): ArtifactVersion[] {
	const { row, since } = file.artifact;
	return (
		since
			? ((since.new ?? since.old)?.versions ?? [])
			: [...(row?.before?.versions ?? []), ...(row?.after?.versions ?? [])]
	).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

/** Where a version's bytes are read from: a file of the tab, by its side. */
interface Source {
	version: ArtifactVersion;
	url: string;
}

function sourceOf(
	file: ArtifactFileView,
	index: number,
	id: string,
): Source | null {
	if (!id) return null;
	const { artifact } = file;
	const version =
		versionsOf(file).find((v) => v.id === id) ??
		(artifact.after?.id === id ? artifact.after : null) ??
		(artifact.before?.id === id ? artifact.before : null);
	if (!version) return null;
	// By its side in the row (an unplaced file has its one version as its
	// after; a since file's server finds any of its side's versions
	// through either end).
	const side: "before" | "after" =
		!artifact.row || artifact.since
			? artifact.after?.id === id
				? "after"
				: "before"
			: version.side === "base"
				? "before"
				: "after";
	return {
		version,
		url: artifactBlobUrl(index, side, id, artifact.since?.from ?? null),
	};
}

/** The versions the file shows, with the side each is on and its carry. */
function shownSides(file: ArtifactFileView): {
	side: "base" | "head";
	version: ArtifactVersion;
	outdated: ArtifactShown["outdated"];
}[] {
	const { artifact } = file;
	const { row, since } = artifact;
	const out: ReturnType<typeof shownSides> = [];
	const add = (
		version: ArtifactVersion | null,
		outdated: ArtifactShown["outdated"] | undefined,
	) => {
		if (version)
			out.push({ side: version.side, version, outdated: outdated ?? null });
	};
	if (since) {
		// Its two ends are one side's then and now: the carry that matters is now's.
		add(artifact.after ?? artifact.before, (since.new ?? since.old)?.outdated);
	} else if (row) {
		add(artifact.before, row.before?.outdated);
		add(artifact.after, row.after?.outdated);
	} else {
		add(artifact.after, null);
	}
	return out;
}

/** A file's header extra: what only an artifact has (see the top). */
export function ArtifactHeader(props: { file: ArtifactFileView }) {
	const { file } = props;
	const { artifact } = file;
	const { row, since } = artifact;
	const shown = {
		from: artifact.before?.id ?? "",
		to: artifact.after?.id ?? "",
	};
	const { picked, setPicked } = usePicked(artifact.key);
	const [open, setOpen] = useState(false);
	const from = picked?.from ?? shown.from;
	const to = picked?.to ?? shown.to;
	const comparing = from !== shown.from || to !== shown.to;
	const versions = versionsOf(file);
	const pick = (next: { from?: string; to?: string }) =>
		setPicked({
			from: next.from ?? from,
			to: next.to ?? to,
		});
	const sides = shownSides(file);
	const attachers = [
		...new Map(
			sides.map(({ version }) => [attacherName(version), version]),
		).values(),
	];
	const unshared = sides.some(({ version }) => !version.shared);
	const pickable = (row !== null || since !== null) && versions.length > 1;
	return (
		<>
			{sides.map(
				({ side, outdated }) =>
					outdated && (
						<OutdatedBadge key={side} side={side} outdated={outdated} />
					),
			)}
			{since?.unchanged && (
				<LabeledIcon
					icon={DashIcon}
					label={`Unchanged since PS ${since.from}`}
					className="text-faint"
				/>
			)}
			{artifact.unreadable && (
				<LabeledIcon
					icon={AlertIcon}
					label="Unreadable: can't be marked"
					className="text-bad"
				/>
			)}
			{unshared && (
				<LabeledIcon
					icon={CloudOfflineIcon}
					label="Not shared"
					size={12}
					className="text-faint"
				/>
			)}
			{attachers.map((v) => (
				<Attacher key={attacherName(v)} version={v} />
			))}
			{pickable && (
				<Tooltip
					content={comparing ? "Comparing other versions" : "Compare versions"}
					describe={false}
				>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							aria-label="Compare versions"
							aria-expanded={open}
							aria-pressed={comparing}
							onClick={() => setOpen(!open)}
							className={`flex h-10 w-10 items-center justify-center rounded-md hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent ${
								comparing ? "text-accent" : "text-muted"
							}`}
						>
							<VersionsIcon size={16} aria-hidden />
						</button>
					)}
				</Tooltip>
			)}
			{pickable && comparing && (
				<Tooltip content="Back to the shown pair" describe={false}>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							aria-label="Shown pair"
							onClick={() => {
								setPicked(null);
								setOpen(false);
							}}
							className="flex h-10 w-10 items-center justify-center rounded-md text-muted hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
						>
							<UndoIcon size={16} aria-hidden />
						</button>
					)}
				</Tooltip>
			)}
			{pickable && open && (
				<div
					data-testid="artifact-picker"
					className="flex min-w-0 basis-full flex-wrap items-center gap-2"
				>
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
				</div>
			)}
		</>
	);
}

/**
 * An open file's body: Files changed's (`shown`: its renderer, marks,
 * find, side by side), or while the picker names another pair, their
 * comparison (read-only).
 */
export function ArtifactBody(props: {
	file: ArtifactFileView;
	shown: ReactNode;
}) {
	const { file } = props;
	const { artifact } = file;
	const { picked } = usePicked(artifact.key);
	const comparing =
		picked !== null &&
		(picked.from !== (artifact.before?.id ?? "") ||
			picked.to !== (artifact.after?.id ?? ""));
	if (!comparing || !picked) return props.shown;
	const fromSource = sourceOf(file, file.index, picked.from);
	const toSource = sourceOf(file, file.index, picked.to);
	const images =
		fromSource?.version.mediaType.startsWith("image/") ||
		toSource?.version.mediaType.startsWith("image/");
	return (
		<div data-testid="artifact-compare">
			{images ? (
				<div className="grid gap-3 p-3 sm:grid-cols-2">
					<ImageCell source={fromSource} alt="From" tone="del" />
					<ImageCell source={toSource} alt="To" tone="add" />
				</div>
			) : (
				<TextCompare from={fromSource} to={toSource} />
			)}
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

const ROW_TONE: Record<DiffRow["kind"], string> = {
	same: "",
	del: "bg-del text-del-ink",
	add: "bg-add text-add-ink",
};
const SIGN: Record<DiffRow["kind"], string> = { same: " ", del: "-", add: "+" };

/** Diff rows: old and new line numbers, the sign, the text (scrolls on its own). */
function Lines({ rows }: { rows: DiffRow[] }) {
	return (
		<div className="overflow-x-auto">
			<table className="w-full border-collapse font-mono text-xs leading-5">
				<tbody>
					{rows.map((r, i) => (
						<tr
							// biome-ignore lint/suspicious/noArrayIndexKey: rows are positional.
							key={i}
							data-kind={r.kind}
							className={ROW_TONE[r.kind]}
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
					))}
				</tbody>
			</table>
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
