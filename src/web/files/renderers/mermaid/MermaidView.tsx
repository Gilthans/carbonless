import {
	AlertIcon,
	CommentDiscussionIcon,
	InfoIcon,
} from "@primer/octicons-react";
import {
	type QueryClient,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { Fragment, type ReactNode, useEffect } from "react";
import type { FileView } from "../../../../shared/types";
import { blobUrl, fetchFollowing } from "../../../api";
import { SkeletonBar, Spinner } from "../../../Spinner";
import { Tooltip } from "../../../Tooltip";
import { threadFocus } from "../../threadFocus";
import { reloadStale, STALE_MESSAGE } from "../../useSetStates";
import { VIEW_BAR } from "../ViewSwitch";
import { type Drawn, drawInline, drawMermaid } from "./drawMermaid";
import type { FenceItem } from "./fencePairs";

/**
 * A Mermaid file's Rendered view (CAR-436): its diagrams, before and after
 * (side by side where there's room, stacked on a phone), over the file's
 * own rows (FileDiff's ViewBox `below`: every changed line, its box and
 * threads, as in Text). It only shows: never a review state, never a
 * line hidden (principle 2). A side that can't be drawn says why in its
 * place (Mermaid's message), and `onFailed` puts the warning on the
 * Rendered button.
 */

/** One side's text, as the blob route answers it. */
type Source =
	| { text: string }
	| { missing: true }
	| { stale: true }
	| { error: string };

async function readSource(
	client: QueryClient,
	url: string,
	mayBeAbsent: boolean,
	signal: AbortSignal,
): Promise<Source> {
	// A 409 reads the review again and asks once more (CAR-489).
	const response = await fetchFollowing(client, url, { signal });
	if (response.ok) return { text: await response.text() };
	if (response.status === 409) return { stale: true };
	if (response.status === 404 && mayBeAbsent) return { missing: true };
	if (response.status === 413) return { error: "Too large to draw" };
	return { error: "Couldn't read this version" };
}

/** A side's text: null url, no such side. */
function useSource(url: string | null, mayBeAbsent: boolean) {
	return useQuery({
		queryKey: ["mermaid-source", url, mayBeAbsent],
		queryFn: ({ client, signal }) =>
			readSource(client, url ?? "", mayBeAbsent, signal),
		enabled: url !== null,
		// Named by the revision: its bytes never change.
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
}

/**
 * `source` drawn (drawMermaid), once per text. Mermaid failing to load
 * (the query's error) isn't kept: a remount or a retry loads it again.
 */
function useDrawn(source: string | undefined, enabled = true) {
	return useQuery({
		queryKey: ["mermaid-drawn", source],
		queryFn: () => drawMermaid(source ?? ""),
		enabled: enabled && source !== undefined,
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
}

/** Two versions merged into one diagram (drawInline), once per pair. */
function useInline(before: string | undefined, after: string | undefined) {
	return useQuery({
		queryKey: ["mermaid-inline", before, after],
		queryFn: () => drawInline(before ?? "", after ?? ""),
		enabled: before !== undefined && after !== undefined,
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
}

/** What a box shows: a drawing, Mermaid's message, or a load that can be retried. */
type Shown = Drawn | { error: string; retry: () => void };

/** A drawing's state as a box shows it: undefined while drawn. */
function shownOf(drawn: ReturnType<typeof useDrawn>): Shown | undefined {
	if (drawn.isError)
		return {
			error: "Couldn't load the diagram renderer",
			retry: () => void drawn.refetch(),
		};
	return drawn.data;
}

/** Which version a diagram is: its tag and colour (before red, after green). */
type DiagramTone = "del" | "add";

const TAG_TONE: Record<DiagramTone, string> = {
	del: "text-del-ink",
	add: "text-add-ink",
};
const EDGE_TONE: Record<DiagramTone, string> = {
	del: "border-bad/55",
	add: "border-ok/55",
};

/**
 * One diagram in its box: a spinner and skeleton while its text is read
 * or drawn (`drawn` undefined), then the SVG, or Mermaid's message as
 * text. `tag`: its short name (before, after, added, deleted).
 */
function DiagramBox(props: {
	drawn: Shown | undefined;
	tone?: DiagramTone;
	tag?: string;
	/** The image's name, when the tag doesn't say it. */
	alt?: string;
	testId?: string;
}) {
	const { drawn, tone } = props;
	const failed = drawn !== undefined && "error" in drawn;
	return (
		<figure
			data-testid={props.testId ?? "mermaid-diagram"}
			data-state={drawn === undefined ? "loading" : failed ? "error" : "ready"}
			aria-busy={drawn === undefined ? true : undefined}
			className={`m-0 grid min-w-0 gap-1 rounded-md border bg-surface p-2 ${tone ? EDGE_TONE[tone] : "border-line"}`}
		>
			{props.tag && (
				<figcaption
					className={`font-mono text-xs ${tone ? TAG_TONE[tone] : "text-faint"}`}
				>
					{props.tag}
				</figcaption>
			)}
			{drawn === undefined ? (
				<div className="grid min-h-24 content-start gap-2 py-1">
					<Spinner label="Drawing diagram" />
					<SkeletonBar className="w-3/5" />
					<SkeletonBar className="w-2/5" />
				</div>
			) : "error" in drawn ? (
				<div
					data-testid="mermaid-error"
					className="flex min-w-0 items-start gap-2 text-sm"
				>
					<AlertIcon
						aria-label="Can't draw"
						size={16}
						className="mt-0.5 shrink-0 text-warn"
					/>
					<pre className="m-0 min-w-0 flex-1 overflow-x-auto whitespace-pre-wrap break-words font-mono text-ink-soft text-xs">
						{drawn.error}
					</pre>
					{"retry" in drawn && (
						<button
							type="button"
							onClick={drawn.retry}
							className="min-h-10 shrink-0 rounded-md border border-line-strong px-3 text-ink text-sm hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
						>
							Retry
						</button>
					)}
				</div>
			) : (
				// An image: an SVG there runs and loads nothing, and its ids
				// stay its own. At its own size where it fits; narrower, down to
				// three quarters of it (its text still readable), then it
				// scrolls in its box, never the page.
				<div data-mermaid-svg="" className="min-w-0 overflow-x-auto">
					<img
						src={drawn.src}
						alt={props.alt ?? (props.tag ? `Diagram, ${props.tag}` : "Diagram")}
						width={drawn.width}
						height={drawn.height}
						style={{
							width: drawn.width,
							maxWidth: `max(100%, ${Math.round(drawn.width * 0.75)}px)`,
						}}
						className="mx-auto block h-auto"
					/>
				</div>
			)}
		</figure>
	);
}

/** Why Inline isn't drawn (a type it can't merge, a side it can't read): over the sides. */
function FallbackNote(props: { why: string }) {
	return (
		<p
			data-testid="mermaid-inline-fallback"
			className="mb-3 flex items-start gap-2 text-ink-soft text-sm"
		>
			<InfoIcon aria-hidden size={16} className="mt-0.5 shrink-0 text-muted" />
			<span>
				<span className="sr-only">Shown side by side: </span>
				{props.why}
			</span>
		</p>
	);
}

/** Before and after: side by side where its container has room, else stacked. */
function DiagramPair(props: {
	before: Shown | undefined;
	after: Shown | undefined;
}) {
	return (
		<div
			data-testid="mermaid-pair"
			className="grid min-w-0 grid-cols-1 gap-3 @lg:grid-cols-2"
		>
			<DiagramBox drawn={props.before} tone="del" tag="before" />
			<DiagramBox drawn={props.after} tone="add" tag="after" />
		</div>
	);
}

/** A side's drawing: undefined while read or drawn. */
function sideDrawn(
	source: ReturnType<typeof useSource>,
	drawn: ReturnType<typeof useDrawn>,
): Shown | "missing" | "stale" | undefined {
	if (source.isError) return { error: "Couldn't read this version" };
	const s = source.data;
	if (s === undefined) return undefined;
	if ("missing" in s) return "missing";
	if ("stale" in s) return "stale";
	if ("error" in s) return { error: s.error };
	return shownOf(drawn);
}

export function MermaidParts(props: {
	file: FileView;
	revision: string;
	/** The since view's patch set: its interdiff's sides. */
	from?: number;
	/** The view switch, in the view bar. */
	view?: ReactNode;
	/** A side couldn't be drawn (or none could be read): the switch warns. */
	onFailed: (failed: boolean) => void;
	/**
	 * Two versions as one merged diagram (the app's Side by side setting
	 * off): Inline when it can be drawn, else side by side with why on top.
	 */
	inline?: boolean;
	/**
	 * Threads on the file's lines (the diagram shows none): a chip in the
	 * view bar counts them and opens the first in Text.
	 */
	lineThreads?: readonly string[];
}) {
	const { file, revision, from, onFailed } = props;
	const since = from !== undefined;
	// The since view's old side is the interdiff's (the earlier patch set's
	// version): it may exist for a file the PR added (a 404 says it doesn't).
	const oldUrl =
		since || file.status !== "added"
			? blobUrl(revision, file.index, "old", from)
			: null;
	const newUrl =
		file.status !== "deleted"
			? blobUrl(revision, file.index, "new", from)
			: null;
	// Both sides the same blob (a rename or a mode change only): drawn once.
	const once = !since && file.sameBlob === true;
	const oldSource = useSource(once ? null : oldUrl, since);
	const newSource = useSource(newUrl, since);
	const text = (s: ReturnType<typeof useSource>) =>
		s.data && "text" in s.data ? s.data.text : undefined;
	// Inline: one diagram of both versions, when both are there to merge.
	const inlineWanted =
		props.inline === true && !once && oldUrl !== null && newUrl !== null;
	const inline = useInline(
		inlineWanted ? text(oldSource) : undefined,
		inlineWanted ? text(newSource) : undefined,
	);
	const inlineResult = inline.data;
	// A side that answered without its text (no such version, too large,
	// unreadable) can't be merged: the sides show, and the switch says why.
	const why = (s: ReturnType<typeof useSource>, name: string) =>
		s.isError
			? `Couldn't read the ${name}`
			: s.data && "missing" in s.data
				? `The ${name} isn't there`
				: s.data && "error" in s.data
					? `The ${name}: ${s.data.error}`
					: undefined;
	const blocked = inlineWanted
		? (why(oldSource, "old version") ?? why(newSource, "new version"))
		: undefined;
	const fallback =
		blocked ??
		(inlineResult && "fallback" in inlineResult
			? inlineResult.fallback
			: undefined);
	// Side by side's drawings: only when they show (no inline, or it fell back).
	const sidesShown = !inlineWanted || fallback !== undefined;
	const oldDrawn = useDrawn(text(oldSource), sidesShown);
	const newDrawn = useDrawn(text(newSource), sidesShown);
	const before =
		once || oldUrl === null ? "missing" : sideDrawn(oldSource, oldDrawn);
	const after = newUrl === null ? "missing" : sideDrawn(newSource, newDrawn);

	const stale = before === "stale" || after === "stale";
	const queryClient = useQueryClient();
	useEffect(() => {
		if (stale) reloadStale(queryClient);
	}, [stale, queryClient]);

	const failed = (d: typeof before) =>
		typeof d === "object" && d !== null && "error" in d;
	// Nothing to draw on either side (both gone) reads as a failure, never blank.
	const none = before === "missing" && after === "missing";
	// The merged diagram, when it shows: read, merged and drawn, or why not.
	const showInline = !sidesShown && fallback === undefined;
	const merged: Shown | "stale" | undefined = !showInline
		? undefined
		: oldSource.isError || newSource.isError
			? { error: "Couldn't read this version" }
			: before === "stale" || after === "stale"
				? "stale"
				: inline.isError
					? {
							error: "Couldn't load the diagram renderer",
							retry: () => void inline.refetch(),
						}
					: inlineResult && !("fallback" in inlineResult)
						? inlineResult
						: undefined;
	const anyFailed = showInline
		? failed(merged)
		: failed(before) || failed(after) || none;
	useEffect(() => {
		onFailed(anyFailed);
	}, [anyFailed, onFailed]);
	useEffect(() => () => onFailed(false), [onFailed]);

	const shown = (d: typeof before): Shown | undefined =>
		d === "missing" || d === "stale" ? undefined : d;
	const two = before !== "missing" && after !== "missing";
	// Inline: a side that turned out missing (since: no such version) shows
	// alone, as side by side would.
	const inlineShown = showInline && two;
	const pending = inlineShown
		? merged === undefined
		: before === undefined || after === undefined;
	return (
		<>
			<div data-view-bar className={VIEW_BAR}>
				{props.view}
				<LineThreadsChip ids={props.lineThreads ?? []} />
			</div>
			<div
				data-testid="mermaid-view"
				aria-busy={pending ? true : undefined}
				className="@container border-line border-b p-3"
			>
				{inlineWanted && fallback !== undefined && two && !stale && (
					<FallbackNote why={fallback} />
				)}
				{stale ? (
					<p
						role="status"
						className="rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-ink text-sm"
					>
						{STALE_MESSAGE}
					</p>
				) : none ? (
					<DiagramBox drawn={{ error: "Nothing to draw" }} />
				) : inlineShown ? (
					<DiagramBox
						drawn={merged === "stale" ? undefined : merged}
						alt="Diagram, its changes marked"
						testId="mermaid-inline"
					/>
				) : two ? (
					<DiagramPair before={shown(before)} after={shown(after)} />
				) : after !== "missing" ? (
					<DiagramBox
						drawn={shown(after)}
						{...(once ? {} : { tone: "add" as const, tag: "added" })}
					/>
				) : (
					<DiagramBox drawn={shown(before)} tone="del" tag="deleted" />
				)}
			</div>
		</>
	);
}

/**
 * How many threads sit on the file's lines, which the diagram doesn't
 * show: a chip that opens the first one in Text (threadFocus: the file
 * shows as Text for the view and the line's bubble takes the card).
 */
function LineThreadsChip(props: { ids: readonly string[] }) {
	const [first] = props.ids;
	if (first === undefined) return null;
	const n = props.ids.length;
	const label = `${n} ${n === 1 ? "thread" : "threads"} on lines: show in Text`;
	return (
		<Tooltip content={label} describe={false}>
			{(trigger) => (
				<button
					type="button"
					{...trigger}
					aria-label={label}
					data-testid="mermaid-line-threads"
					onClick={() => threadFocus.request({ id: first })}
					className="flex h-10 min-w-10 items-center justify-center gap-1 rounded-md px-2 text-muted text-sm hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
				>
					<CommentDiscussionIcon aria-hidden size={16} />
					<span>{n}</span>
				</button>
			)}
		</Tooltip>
	);
}

/**
 * The sources of a rendered Markdown block's ```mermaid fences (its
 * `code.language-mermaid`, as sanitized HTML: the text is the fence's).
 * A fence whose text carries word marks (a changed fence nested in a list
 * or a quote, rendered merged) holds both sides' words: not a diagram's
 * source, so it isn't drawn; its code shows as before.
 */
export function mermaidFences(html: string): string[] {
	if (!html.includes("language-mermaid")) return [];
	const t = document.createElement("template");
	t.innerHTML = html;
	return [...t.content.querySelectorAll("pre > code.language-mermaid")]
		.filter((code) => code.querySelector("del, ins") === null)
		.map((code) => code.textContent ?? "");
}

function FenceDiagram(props: {
	source: string;
	tone?: DiagramTone;
	tag?: string;
}) {
	const drawn = useDrawn(props.source);
	return (
		<DiagramBox
			drawn={shownOf(drawn)}
			testId="md-mermaid"
			{...(props.tone ? { tone: props.tone } : {})}
			{...(props.tag ? { tag: props.tag } : {})}
		/>
	);
}

/**
 * A Markdown block's ```mermaid fences drawn (CAR-436), over the block:
 * outside its rendered text (`.md-content`), so selections, marks and the
 * find read the fence's source as before, which stays shown under them.
 */
export function MermaidFences(props: { sources: readonly string[] }) {
	if (props.sources.length === 0) return null;
	return (
		<div className="grid min-w-0 gap-2 py-1">
			{props.sources.map((source, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: a block's fences in order; the same source may repeat.
				<FenceDiagram key={i} source={source} />
			))}
		</div>
	);
}

/**
 * A changed fence, old and new (CAR-511): as a `.mmd` file draws them
 * (MermaidParts). Under the unified setting, one merged diagram (drawInline);
 * one it can't merge shows before and after, with why on top. Both texts
 * are the row's own fences, read from its sanitized HTML (mermaidFences):
 * the same strict frame and checks as every other diagram.
 */
function FencePair(props: { before: string; after: string }) {
	const inline = useInline(props.before, props.after);
	const result = inline.data;
	const fallback = result && "fallback" in result ? result.fallback : undefined;
	const sides = fallback !== undefined;
	const before = useDrawn(props.before, sides);
	const after = useDrawn(props.after, sides);
	if (sides) {
		return (
			<div data-testid="md-mermaid-pair" className="@container min-w-0">
				<FallbackNote why={fallback} />
				<DiagramPair before={shownOf(before)} after={shownOf(after)} />
			</div>
		);
	}
	const merged: Shown | undefined = inline.isError
		? {
				error: "Couldn't load the diagram renderer",
				retry: () => void inline.refetch(),
			}
		: result && !("fallback" in result)
			? result
			: undefined;
	return (
		<DiagramBox
			drawn={merged}
			alt="Diagram, its changes marked"
			testId="md-mermaid-inline"
		/>
	);
}

/**
 * A changed Markdown row's fences under the unified setting (CAR-511),
 * paired (fencePairs.ts): a changed one merged, as a `.mmd` file; one with
 * no counterpart framed as deleted or added; an unchanged one as ever.
 * They take the place of the fences its rendered blocks would draw.
 */
export function MermaidFenceItems(props: { items: readonly FenceItem[] }) {
	if (props.items.length === 0) return null;
	return (
		<div data-testid="md-mermaid-items" className="grid min-w-0 gap-2 py-1">
			{props.items.map((item, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: a row's fences in order; the same source may repeat.
				<Fragment key={i}>{fenceItem(item)}</Fragment>
			))}
		</div>
	);
}

function fenceItem(item: FenceItem): ReactNode {
	switch (item.kind) {
		case "pair":
			return <FencePair before={item.before} after={item.after} />;
		case "same":
			return <FenceDiagram source={item.source} />;
		case "old":
			return <FenceDiagram source={item.source} tone="del" tag="deleted" />;
		case "new":
			return <FenceDiagram source={item.source} tone="add" tag="added" />;
	}
}
