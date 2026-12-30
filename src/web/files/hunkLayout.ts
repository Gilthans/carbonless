import type { HunkItems } from "../../shared/hunkPairs";
import type { LayoutView } from "../../shared/layoutMarks";
import type { SincePiece } from "../../shared/pieces";
import type { DiffLine, DisplayHunk } from "../../shared/types";
import type { PartRun } from "../chapters/partRuns";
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
export interface LaidRun {
	key?: string;
	lines: DiffLine[];
	rows: DiffRow[];
	/** Side by side: the run's rows laid out (layoutRows); unified: null. */
	side: SideRow[] | null;
	/** The layout cluster this run is a segment of (a custom layout only). */
	layout?: LayoutView;
	/** The layout cluster's first segment in the file: it has the box, the rest the rail. */
	first?: boolean;
	/** A card that shows a part (CAR-537): the lines of the part this run's box marks. */
	here?: Extract<PartRun, { kind: "here" }>;
	/** A card that shows a part: lines elsewhere, one row and no line (`lines` and `rows` empty). */
	away?: Extract<PartRun, { kind: "elsewhere" }>;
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
	part?: ReadonlyMap<DiffLine, PartRun> | null,
): HunkLayout {
	if (part) return partLayout(lines, ignoreWhitespace, view, part, table);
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
 * A hunk on a card that shows a part (CAR-537, partRuns.ts): the lines of
 * its "here" runs and its context drawn, each here run a run of its own
 * (its box marks its own lines); each "elsewhere" run one row (`away`)
 * where its lines were, none of them drawn. No custom layout, no since
 * pieces: a part's boxes are its runs. Every changed line is in a here run
 * or an away row (partRuns). An away row goes before the first kept line
 * that followed its lines, cutting a context run there when the context
 * before and after its lines merged into one; one whose place the view
 * can't find goes at the hunk's end, never away.
 */
function partLayout(
	lines: DiffLine[],
	ignoreWhitespace: boolean,
	view: "unified" | "side-by-side",
	part: ReadonlyMap<DiffLine, PartRun>,
	table?: { parsed: CsvTable | null },
): HunkLayout {
	const kept: DiffLine[] = [];
	const starts = new Set<DiffLine>();
	const hereOf = new Map<DiffLine, Extract<PartRun, { kind: "here" }>>();
	/** Each away row, by the drawn line it goes before (null: the hunk's end). */
	const aways: {
		run: Extract<PartRun, { kind: "elsewhere" }>;
		before: DiffLine | null;
	}[] = [];
	let open: PartRun | undefined;
	let waiting: (typeof aways)[number][] = [];
	for (const line of lines) {
		if (line.kind === "context") open = undefined;
		else open = part.get(line) ?? open;
		if (open?.kind === "elsewhere" && line.kind !== "context") {
			if (part.get(line) === open) {
				const away = { run: open, before: null };
				aways.push(away);
				waiting.push(away);
			}
			continue;
		}
		if (waiting.length > 0) {
			for (const w of waiting) w.before = line;
			waiting = [];
			starts.add(line);
		}
		if (open?.kind === "here" && line.kind !== "context") {
			hereOf.set(line, open);
			if (part.get(line) === open) starts.add(line);
		}
		kept.push(line);
	}
	const shown = hunkView(kept, ignoreWhitespace, starts);
	const sided = view === "side-by-side" || table;
	const byFirst = new Map<DiffLine, (typeof aways)[number][]>();
	for (const a of aways) {
		if (!a.before) continue;
		byFirst.set(a.before, [...(byFirst.get(a.before) ?? []), a]);
	}
	const placed = new Set<(typeof aways)[number]>();
	const awayRun = (a: (typeof aways)[number]): LaidRun => {
		placed.add(a);
		return { lines: [], rows: [], side: sided ? [] : null, away: a.run };
	};
	const runs: LaidRun[] = [];
	for (const run of shown.runs.flatMap((r) => cutBefore(r, byFirst))) {
		const first = run.lines[0];
		for (const a of (first && byFirst.get(first)) ?? []) runs.push(awayRun(a));
		const here = run.lines.map((l) => hereOf.get(l)).find(Boolean);
		runs.push({
			...run,
			...(here ? { here } : {}),
			side: sided
				? ((table?.parsed &&
						keyedRows(run.rows, table.parsed, shown.partners)) ??
					layoutRows(run.rows, shown.partners))
				: null,
		});
	}
	for (const a of aways) if (!placed.has(a)) runs.push(awayRun(a));
	return {
		runs,
		items: shown.items,
		groups: table ? NO_GROUPS : groupSpans(shown.items, view),
	};
}

/**
 * A context run cut before each of its lines an away row goes before
 * (other than its first), so the row is drawn between the two stretches.
 * A context run's rows are one per line; runs() cuts only changed runs at
 * its starts, and its default stays as it is (shared code).
 */
function cutBefore(
	run: ViewRun,
	byFirst: ReadonlyMap<DiffLine, unknown>,
): ViewRun[] {
	if (
		run.lines.length < 2 ||
		run.rows.length !== run.lines.length ||
		run.lines.some((l) => l.kind !== "context")
	) {
		return [run];
	}
	const out: ViewRun[] = [];
	let from = 0;
	run.lines.forEach((line, i) => {
		if (i === 0 || !byFirst.has(line)) return;
		const row = run.rows[i];
		if (row?.kind !== "line" || row.line !== line) return;
		out.push({
			lines: run.lines.slice(from, i),
			rows: run.rows.slice(from, i),
		});
		from = i;
	});
	if (from === 0) return [run];
	out.push({ lines: run.lines.slice(from), rows: run.rows.slice(from) });
	return out;
}

/**
 * How many lines a whitespace-only fold says it holds ("Whitespace only ·
 * N lines"): its run's own changed lines, each side's (a two-sided `~` row
 * is two), as the file's counts are. Never its cluster's: the since view's
 * piece is often a few lines of a larger cluster (CAR-574).
 */
export const foldedLines = (run: Pick<LaidRun, "lines">): number =>
	run.lines.filter((l) => l.kind !== "context").length;
