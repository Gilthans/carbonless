import type { HunkItems } from "../../shared/hunkPairs";
import type { LayoutView } from "../../shared/layoutMarks";
import type { SincePiece } from "../../shared/pieces";
import type { DiffLine, DisplayHunk } from "../../shared/types";
import { type GroupSpan, groupSpans } from "./groupSpans";
import {
	isSegment,
	type LayoutOf,
	type LayoutSegment,
	layoutSegments,
} from "./layoutRuns";
import type { CsvTable } from "./renderers/table/csv";
import { keyedRows } from "./renderers/table/rows";
import { layoutRows, type SideRow } from "./sideBySide";
import { type DiffRow, hunkView, type ViewRun } from "./whitespace";

const NO_GROUPS: ReadonlyMap<DiffLine, GroupSpan> = new Map();

/**
 * What a hunk's rows are made of, as the page draws them (DiffBody's
 * HunkRows), pure so a replay outside React (scripts/score-diff.ts, the
 * diff corpus: CAR-450) draws the same rows: the since view's pieces by
 * their run's first line, the hunk's runs (hunkView) and, side by side,
 * each run's layout (layoutRows), and the groups' spans.
 */

/** The since view's pieces by the first line of the run each one is (the engine's `hunk`/`line`). */
export function piecesByFirstLine(
	hunks: readonly Pick<DisplayHunk, "lines">[],
	pieces: readonly SincePiece[],
): Map<DiffLine, SincePiece> {
	const out = new Map<DiffLine, SincePiece>();
	for (const piece of pieces) {
		const first = hunks[piece.hunk]?.lines[piece.line];
		if (first) out.set(first, piece);
	}
	return out;
}

/** One run of a hunk as drawn: its rows, and side by side their layout. */
interface LaidRun {
	key?: string;
	lines: DiffLine[];
	rows: DiffRow[];
	/** Side by side: the run's rows laid out (layoutRows); unified: null. */
	side: SideRow[] | null;
	/** The layout cluster this run is a segment of (a custom layout only). */
	layout?: LayoutView;
	/** The layout cluster's first segment in the file: it has the box, the rest the rail. */
	first?: boolean;
}

/** A hunk as drawn: its runs, its pairs and groups, and each group line's span. */
export interface HunkLayout {
	runs: LaidRun[];
	items: HunkItems;
	groups: ReadonlyMap<DiffLine, GroupSpan>;
}

/**
 * A hunk's runs as HunkRows draws them: the since view cuts before each
 * piece's first line (`pieces`, by piecesByFirstLine; null or undefined
 * in the full diff), hunkView pairs and orders, and side by side each
 * run is laid out by the hunk's partners. A custom layout (`layout`, the
 * full diff only) cuts the runs at its boundaries (layoutRuns.ts);
 * `before` holds the layout clusters already drawn above this hunk.
 * The Table view (`table`, CAR-437) lays a pair on one row in unified
 * too, and once parsed pairs a record's removed and added line by its key
 * (keyedRows); it draws no split/join group brackets.
 */
export function hunkLayout(
	lines: DiffLine[],
	ignoreWhitespace: boolean,
	view: "unified" | "side-by-side",
	pieces?: ReadonlyMap<DiffLine, SincePiece> | null,
	layout?: { of: LayoutOf; before?: Iterable<string> },
	table?: { parsed: CsvTable | null },
): HunkLayout {
	const starts = pieces
		? new Set(lines.filter((l) => pieces.has(l)))
		: undefined;
	const shown = hunkView(lines, ignoreWhitespace, starts);
	const cut: (ViewRun | LayoutSegment)[] =
		layout && !pieces
			? layoutSegments(shown, layout.of, new Set(layout.before))
			: shown.runs;
	return {
		runs: cut.map((x) => {
			const seg = isSegment(x) ? x : undefined;
			const run = seg ? seg.run : (x as ViewRun);
			return {
				...run,
				layout: seg?.layout,
				first: seg?.first === true,
				side:
					view === "side-by-side" || table
						? ((table?.parsed &&
								keyedRows(run.rows, table.parsed, shown.partners)) ??
							layoutRows(run.rows, shown.partners))
						: null,
			};
		}),
		items: shown.items,
		// Each split or joined line's place in its group as shown (its
		// bracket piece) and the group's label (CAR-130); none in Table.
		groups: table ? NO_GROUPS : groupSpans(shown.items, view),
	};
}

/**
 * How many lines a whitespace-only fold says it holds ("Whitespace only ·
 * N lines"): its run's own changed lines, each side's (a two-sided `~` row
 * is two), as the file's counts are. Never its cluster's: the since view's
 * piece is often a few lines of a larger cluster (CAR-574).
 */
export const foldedLines = (run: Pick<LaidRun, "lines">): number =>
	run.lines.filter((l) => l.kind !== "context").length;
