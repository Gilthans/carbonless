import {
	contains,
	covers,
	type LineRanges,
	union,
} from "../../shared/lineRanges";
import { marksOf as lineMarksOf } from "../../shared/pieces";
import type { ClusterView, FileHunks } from "../../shared/types";
import { SkullGlyph } from "../brand/Calavera";
import { Spinner } from "../Spinner";
import type { KindEntry } from "./since";

/**
 * The since view: unreviewed clusters the engine lists as reworked or
 * new whose lines these hunks don't show (gap 5: unreviewed on the
 * compared patch set, unchanged since). The line view (DiffBody) and the
 * Rendered view (MarkdownView) both say so (SinceNotes).
 */
function unshownToRead(
	clusters: readonly ClusterView[],
	kinds: Map<string, KindEntry> | undefined,
	hunks: FileHunks | undefined,
): number {
	if (!kinds || !hunks) return 0;
	// A cluster's lines the pieces here can mark (they own them).
	const owned = new Map<string, LineRanges>();
	const shownKeys = new Set<string>();
	for (const hunk of hunks.hunks) {
		for (const line of hunk.lines) {
			if (line.clusterKey !== undefined) shownKeys.add(line.clusterKey);
		}
	}
	for (const p of hunks.pieces ?? []) {
		if (p.key && p.owns) {
			owned.set(p.key, [...(owned.get(p.key) ?? []), ...p.owns]);
		}
	}
	return clusters.filter((c) => {
		// As the counts do (sinceUnits): a reworked or new cluster, or one
		// whose carried mark the reviewer replaced.
		const kind = kinds.get(c.key)?.kind;
		if (kind !== "reworked" && kind !== "new" && c.carried) return false;
		if (c.state !== "unreviewed") return false;
		if (!shownKeys.has(c.key)) return true;
		// Its pieces all marked, it still has lines no piece owns (not
		// unchanged since a reviewed line): those are the full diff's.
		const pieces = hunks.pieces;
		if (!pieces) return false;
		const own = owned.get(c.key) ?? [];
		const { reviewed, crossed } = lineMarksOf(c);
		return (
			contains(union(reviewed, crossed), own) &&
			!covers(union(own, []), c.lines)
		);
	}).length;
}

/**
 * The since view's notes under a file's body: clusters to read that only
 * the full diff shows ("N to read · only in the full diff"), or, for a
 * file the author left alone with nothing else to show, "Nothing to read
 * since PSn" (never an empty body that reads as "nothing changed" by
 * mistake). `unshown`: when false, that note is left to another view.
 * `fileLevel`: the since view's file-level pieces shown (SincePiece.file,
 * CAR-297), something to read, so never "nothing".
 * `answer`: the engine's answer still on its way (never "Nothing to
 * read": its kinds and pieces aren't known yet; a spinner in its place
 * where it could show), or failed (nothing: the page's banner says so).
 * Principle 8.
 */
export function SinceNotes(props: {
	from: number;
	clusters: readonly ClusterView[];
	kinds: Map<string, KindEntry> | undefined;
	hunks: FileHunks;
	unshown?: boolean;
	fileLevel?: number;
	answer?: "pending" | "failed";
}) {
	const { from, clusters, hunks } = props;
	if (props.answer === "failed") return null;
	const fileRows = clusters.filter((c) => c.kind === "file").length;
	// Notes can only take space where "Nothing to read" could show: a body
	// with no row of its own. Only there does the spinner hold their place,
	// so the answer arriving moves nothing (principle 8); a body with rows
	// shows none (its notes, if any, come with the answer).
	const bare =
		hunks.hunks.length === 0 && fileRows === 0 && (props.fileLevel ?? 0) === 0;
	if (props.answer === "pending") {
		return bare ? (
			<div
				aria-busy="true"
				data-testid="since-notes-loading"
				className="flex min-h-10 items-center px-3"
			>
				<Spinner label="Computing what changed" />
			</div>
		) : null;
	}
	const toRead = unshownToRead(clusters, props.kinds, hunks);
	const carried = clusters.filter((c) => c.carried).length;
	return (
		<>
			{props.unshown !== false && toRead > 0 && (
				// Clusters the engine says are to read (reworked or new) with no
				// line in these hunks (unreviewed on the compared patch set and
				// unchanged since): never "nothing to read"; the full diff has them.
				<p
					data-testid="since-unshown"
					className="flex min-h-10 items-center gap-2 px-3 text-xs text-warn"
				>
					{toRead} to read · only in the full diff ·{" "}
					<span className="text-muted">{carried} carried</span>
				</p>
			)}
			{bare && toRead === 0 && (
				<p
					data-testid="since-empty"
					className="flex min-h-10 items-center gap-2 px-3 text-xs text-muted"
				>
					<SkullGlyph />
					Nothing to read since PS{from} · {carried} carried
				</p>
			)}
		</>
	);
}
