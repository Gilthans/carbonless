import type { ClusterView, FileHunks } from "../../shared/types";
import { SkullGlyph } from "../brand/Calavera";
import { Spinner } from "../Spinner";
import { FullDiffLink } from "./FullDiffLink";
import type { KindEntry } from "./since";

/**
 * What the since view's notes know of the engine's answer, when it can't
 * say what is new: on its way, failed, or in with no interdiff, so the
 * file's lines aren't drawn.
 */
export type SinceAnswerState = "pending" | "failed" | "no-interdiff";

/**
 * The since view's note under a file's body: for a file the author left
 * alone with nothing else to show, "Nothing to read since PSn" (never an
 * empty body that reads as "nothing changed" by mistake; no count of
 * carried clusters, CAR-532). Lines left
 * unreviewed at PSn and unchanged since are the full diff's alone: the
 * since view never names them (CAR-444). `linesHidden`: another view
 * shows the file (an image): no lines here to judge by, so "nothing" only
 * when no cluster of it is to read (`kinds`). `fileLevel`: the since view's file-level pieces shown (SincePiece.file,
 * CAR-297), something to read, so never "nothing".
 * `answer`: the engine's answer still on its way (never "Nothing to
 * read": its kinds and pieces aren't known yet; a spinner in its place
 * where it could show), failed (nothing: the page's banner says so), or
 * without an interdiff: no line is drawn though the file has some, so the
 * note says that beside any file-level row, with the way to them in the
 * full diff, never "Nothing to read" (CAR-608).
 * Principle 8.
 */
export function SinceNotes(props: {
	from: number;
	/** The file's path, for the note's link to the full diff. */
	path: string;
	clusters: readonly ClusterView[];
	kinds?: Map<string, KindEntry>;
	hunks: FileHunks;
	linesHidden?: boolean;
	fileLevel?: number;
	answer?: SinceAnswerState;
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
	// The hunks of a file whose lines the since view can't draw, as served
	// without an interdiff (one the interdiff leaves alone has its whole
	// gap): the no-interdiff note is coming, under a file-level row too.
	const undrawn =
		hunks.hunks.length === 0 &&
		hunks.newLineCount === 0 &&
		clusters.some((c) => c.kind === "lines");
	if (props.answer === "pending") {
		return bare || undrawn ? (
			<div
				aria-busy="true"
				data-testid="since-notes-loading"
				className="flex min-h-10 items-center px-3"
			>
				<Spinner label="Computing what changed" />
			</div>
		) : null;
	}
	if (props.answer === "no-interdiff") {
		return hunks.hunks.length === 0 ? (
			<p
				data-testid="since-no-interdiff"
				className="flex min-h-10 items-center gap-1 px-3 text-xs text-muted"
			>
				No interdiff from PS{from}
				<FullDiffLink target={{ path: props.path }} />
			</p>
		) : null;
	}
	const toRead =
		props.linesHidden === true &&
		clusters.some((c) => {
			const entry = props.kinds?.get(c.key);
			return (
				c.state === "unreviewed" &&
				(entry?.kind === "reworked" || entry?.kind === "new") &&
				!entry.unchangedSince
			);
		});
	return bare && !toRead ? (
		<p
			data-testid="since-empty"
			className="flex min-h-10 items-center gap-2 px-3 text-xs text-muted"
		>
			<SkullGlyph />
			Nothing to read since PS{from}
		</p>
	) : null;
}
