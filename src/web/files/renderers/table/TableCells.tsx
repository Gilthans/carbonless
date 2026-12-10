import "./tableView.css";
import {
	type CSSProperties,
	createContext,
	type ReactNode,
	useLayoutEffect,
	useRef,
} from "react";
import {
	CodeLine,
	type FindMark,
	type Mark,
	type Words,
} from "../../../code/Invisibles";
import { useLineGlossary } from "../../../glossary/useGlossaryIndex";
import { SkeletonBar } from "../../../Spinner";
import { Tooltip } from "../../../Tooltip";
import { WORD_DIFF_MAX, wordMarks } from "../../wordDiff";
import {
	type Column,
	type CsvTable,
	cellChanged,
	cellFinds,
	cellMarks,
	type LineCells,
	lineEdges,
	MIN_WIDTH,
	type PlacedCell,
	placeCells,
	rawChanged,
	spanRuns,
} from "./csv";

/**
 * The Table view's state for DiffBody's rows (CAR-437): its document on
 * the way (each row's code a skeleton, the rows themselves in place), or
 * parsed. Absent: Text.
 */
export type TableState =
	| { status: "pending" }
	| { status: "ready"; table: CsvTable };

export const TableContext = createContext<TableState | null>(null);

/** A column's box: its width in characters, its padding and its edge. */
const widthOf = (chars: number): CSSProperties => ({
	width: `calc(${chars}ch + 1rem + 1px)`,
	minWidth: `calc(${chars}ch + 1rem + 1px)`,
});

// Relative: a screen reader's text inside (sr-only, absolute) stays in the
// diff's scroller, never past the page's edge. Grid lines right of and
// under every cell, the rows' left edge on their container (GRID).
const CELL =
	"relative inline-block shrink-0 border-edge border-r border-b px-2 align-top whitespace-pre-wrap [overflow-wrap:anywhere]";

/** A row's cells: a spreadsheet's left edge, top-aligned beside the row's sign. */
const GRID = "inline-flex align-top border-edge border-l";

/** A column only one side has: its colour, on every row and the header. */
const COLUMN_TINT: Record<Column["kind"], string> = {
	same: "",
	renamed: "",
	added: "bg-add",
	removed: "bg-del",
};

/** A column no cell of this side can have (side by side, the other side's column). */
const ABSENT = "bg-band";

/** While the document is read: the row's code is a skeleton in place. */
export function PendingCells() {
	return (
		<span
			role="status"
			aria-label="Loading table"
			aria-busy="true"
			data-testid="table-pending"
			className="inline-flex h-5 w-48 max-w-full items-center align-top"
		>
			<SkeletonBar className="w-full" />
		</span>
	);
}

type Cell = PlacedCell | undefined;

/** Text's token marks between two values (none past the word diff's cap). */
function tokenMarks(before: string, after: string) {
	if (before.length > WORD_DIFF_MAX || after.length > WORD_DIFF_MAX)
		return { old: [] as Mark[], new: [] as Mark[] };
	return wordMarks(before, after);
}

/**
 * The line a cell's characters are of, as a code cell says it (codeSpan.ts):
 * the side its cell is on, `context` for an unchanged line (RIGHT from
 * either side), its hunk or gap, its place in GitHub's order of the hunk
 * and its text's length. A selection inside the cell maps back to that
 * line's characters (CAR-510).
 */
export interface LineAt {
	side: "LEFT" | "RIGHT";
	context?: boolean;
	hunk: string;
	order?: number;
	len: number;
}

/** A value's line, as the attributes a code cell carries (codeSpan.ts's contract). */
const lineAttrs = (at: LineAt | undefined) =>
	at
		? {
				"data-side": at.side,
				"data-kind": at.context ? "context" : undefined,
				"data-hunk": at.hunk,
				"data-order": at.order,
				"data-len": at.len,
			}
		: {};

/**
 * A cell's value as Text draws a line: its word marks, its threads' spans,
 * its find hits and its glossary terms, as text. `spans` and `finds` are
 * the line's (line indexes), mapped onto the cell's characters. The value
 * says where its characters are in its line (`data-csv-at`, and
 * `data-csv-runs` when they don't run on), and which line that is (`at`),
 * so a selection in it maps back to the line (codeSpan.ts, CAR-510).
 */
function Value(props: {
	cell: Cell;
	marks?: readonly Mark[];
	tone?: "add" | "del" | "add-done" | "del-done";
	finds?: readonly FindMark[];
	/** The line's threads' spans (line indexes). */
	spans?: readonly Mark[];
	/** The line the value's characters are of. */
	at?: LineAt;
	/** Another line's hits and spans on the same value (an unchanged cell of a pair). */
	also?: {
		cell: Cell;
		finds?: readonly FindMark[];
		spans?: readonly Mark[];
	};
}) {
	const { cell, also } = props;
	// Glossary terms on the value as it reads (CAR-335), as Text's line.
	const glossary = useLineGlossary(cell?.text ?? "");
	if (!cell) return null;
	const length = cell.text.length;
	const hits = cellFinds(cell.span, length, props.finds);
	const spans: Mark[] = cellMarks(cell.span, length, props.spans);
	if (also?.cell) {
		hits.push(...cellFinds(also.cell.span, also.cell.text.length, also.finds));
		spans.push(...cellMarks(also.cell.span, also.cell.text.length, also.spans));
	}
	spans.sort((a, b) => a[0] - b[0]);
	return (
		<span
			data-csv-value=""
			data-csv-at={cell.span.at}
			data-csv-runs={spanRuns(cell.span, length)}
			data-csv-esc={cell.span.escapes?.join(",")}
			data-csv-field={cell.span.raw?.join(",")}
			data-csv-first={cell.first ? "" : undefined}
			data-csv-last={cell.last ? "" : undefined}
			{...lineAttrs(props.at)}
		>
			<CodeLine
				text={cell.text}
				lang={null}
				// A cell ends with no line break: no end-of-line mark.
				newline={false}
				marks={spans}
				finds={hits}
				glossary={glossary}
				words={
					props.marks && props.marks.length > 0 && props.tone
						? { marks: props.marks, tone: props.tone }
						: undefined
				}
			/>
		</span>
	);
}

/**
 * A line shown as its text in the Table view (only its quoting changed,
 * or the parse hasn't it): as Text draws it, its characters the line's
 * own from its start, so a selection in it maps back as one in Text does.
 */
export function TextValue(props: {
	text: string;
	newline: boolean;
	marks?: readonly Mark[];
	finds?: readonly FindMark[];
	words?: Words;
	at?: LineAt;
}) {
	const glossary = useLineGlossary(props.text);
	return (
		<span
			data-csv-value=""
			data-csv-at={0}
			data-csv-first=""
			data-csv-last=""
			{...lineAttrs(props.at)}
		>
			<CodeLine
				text={props.text}
				lang={null}
				newline={props.newline}
				marks={props.marks}
				finds={props.finds}
				words={props.words}
				glossary={glossary}
			/>
		</span>
	);
}

/** One of a changed cell's two lines: `-` the old value, or `+` the new one. */
export function SubLine(props: {
	side: "old" | "new";
	children: ReactNode;
	reviewed?: boolean;
}) {
	const old = props.side === "old";
	return (
		<span
			data-sub={props.side}
			className={`-mx-2 block px-2 ${
				old
					? props.reviewed
						? "bg-del-done"
						: "bg-del"
					: props.reviewed
						? "bg-add-done"
						: "bg-add"
			}`}
		>
			<span
				aria-hidden
				className={`mr-1 select-none ${old ? "text-del-ink" : "text-add-ink"}`}
			>
				{old ? "−" : "+"}
			</span>
			<span className="sr-only">{old ? "Old: " : "New: "}</span>
			{props.children}
		</span>
	);
}

/**
 * One line's cells, at their columns (csv.ts placeCells), as React text:
 * never markup. A column only one side has is green (added) or red
 * (removed); on an unchanged row, a removed column's cell is the old
 * line's (`contextOld`). Side by side, with `partner` (the other side's
 * line on its row), a cell that differs from it is that side's colour,
 * its changed tokens marked as Text marks them.
 */
export function LineCellsView(props: {
	table: CsvTable;
	side: "old" | "new";
	cells: LineCells;
	partner?: LineCells;
	contextOld?: LineCells;
	finds?: readonly FindMark[];
	/** The line's threads' spans (line indexes), marked in its cells. */
	spans?: readonly Mark[];
	/** The line its cells' characters are of (a selection maps back to it). */
	at?: LineAt;
	reviewed?: boolean;
}) {
	const { table, side, cells, partner } = props;
	const mine = placeCells(table, side, cells);
	const other = partner
		? placeCells(table, side === "old" ? "new" : "old", partner)
		: null;
	const before = props.contextOld
		? placeCells(table, "old", props.contextOld)
		: null;
	const tone = side === "old" ? "del" : "add";
	const edges =
		partner && other
			? side === "old"
				? lineEdges(cells, partner)
				: lineEdges(partner, cells)
			: null;
	const shared = other
		? side === "old"
			? sharedEdges(table, mine, other)
			: sharedEdges(table, other, mine)
		: { first: -1, last: -1 };
	return (
		<span
			data-csv-cells=""
			data-csv-side={side}
			// Top-aligned beside the row's sign, whatever its first cell holds.
			className={GRID}
		>
			{table.columns.map((col, u) => {
				const has =
					side === "old" ? col.old !== undefined : col.new !== undefined;
				const cell =
					mine[u] ?? (col.kind === "removed" ? before?.[u] : undefined);
				const theirs = other?.[u];
				const kept = col.kind === "same" || col.kind === "renamed";
				const valueChanged =
					other !== null &&
					has &&
					kept &&
					(cell?.text ?? "") !== (theirs?.text ?? "");
				// The same value written another way (its quotes): as written.
				const written =
					other !== null && kept && !valueChanged && rawChanged(cell, theirs);
				const bom =
					edges !== null &&
					u === shared.first &&
					edges.bom[side] !== edges.bom[side === "old" ? "new" : "old"];
				const cr =
					edges !== null &&
					u === shared.last &&
					edges.cr[side] !== edges.cr[side === "old" ? "new" : "old"];
				const changed = valueChanged || written || bom || cr;
				const pairTexts = (mineText: string, theirText: string) =>
					side === "old"
						? tokenMarks(mineText, theirText)[side]
						: tokenMarks(theirText, mineText)[side];
				const marks = valueChanged
					? pairTexts(cell?.text ?? "", theirs?.text ?? "")
					: written
						? pairTexts(cell?.raw ?? "", theirs?.raw ?? "")
						: undefined;
				const tint = changed
					? side === "old"
						? "bg-del"
						: "bg-add"
					: has || cell
						? COLUMN_TINT[col.kind]
						: ABSENT;
				return (
					<span
						// biome-ignore lint/suspicious/noArrayIndexKey: columns are positions.
						key={u}
						data-csv-col={u}
						data-col-kind={col.kind}
						data-cont={cell?.cont ? "" : undefined}
						data-changed={changed ? "" : undefined}
						className={`${CELL} ${tint}`}
						style={widthOf(table.widths[u] ?? MIN_WIDTH)}
					>
						{bom && edges?.bom[side] && (
							<EdgeMark side={side} label="BOM" sr="byte order mark" />
						)}
						<Value
							cell={written ? asWritten(cell) : cell}
							marks={marks}
							tone={props.reviewed ? `${tone}-done` : tone}
							finds={mine[u] ? props.finds : undefined}
							// An unchanged line's removed column (its old parse):
							// the same text, so the same characters.
							spans={props.spans}
							at={props.at}
						/>
						{cr && edges?.cr[side] && (
							<EdgeMark side={side} label="CR" sr="carriage return" />
						)}
					</span>
				);
			})}
		</span>
	);
}

/**
 * A removed and an added line on one row (the unified Table view): each
 * column once. A cell both lines have the same shows once; one that
 * differs holds two lines, a red `-` with the old value and a green `+`
 * with the new one, its changed tokens marked as Text marks them. An
 * added column's cell is the new line's, green; a removed one's the old
 * line's, red. Each line's find hits on its own value.
 */
export function PairCellsView(props: {
	table: CsvTable;
	del: LineCells;
	add: LineCells;
	/** The file's header line: an added or removed column names its change. */
	header?: boolean;
	oldFinds?: readonly FindMark[];
	newFinds?: readonly FindMark[];
	/** Each line's threads' spans (line indexes), marked in its cells. */
	oldSpans?: readonly Mark[];
	newSpans?: readonly Mark[];
	/** The lines the cells' characters are of (a selection maps back to them). */
	oldAt?: LineAt;
	newAt?: LineAt;
	reviewed?: boolean;
}) {
	const { table, reviewed } = props;
	const spansOf = (side: "old" | "new") =>
		side === "old" ? props.oldSpans : props.newSpans;
	const atOf = (side: "old" | "new") =>
		side === "old" ? props.oldAt : props.newAt;
	const before = placeCells(table, "old", props.del);
	const after = placeCells(table, "new", props.add);
	const marks = table.columns.map((_, u) => {
		const o = before[u]?.text ?? "";
		const n = after[u]?.text ?? "";
		return o === n ? null : tokenMarks(o, n);
	});
	const changed = table.columns.map((_, u) => cellChanged(before[u], after[u]));
	const edges = lineEdges(props.del, props.add);
	const { first, last } = sharedEdges(table, before, after);
	return (
		<span data-csv-cells="" data-csv-side="pair" className={GRID}>
			{table.columns.map((col, u) => {
				const o = before[u];
				const n = after[u];
				const style = widthOf(table.widths[u] ?? MIN_WIDTH);
				const one = (
					side: "old" | "new",
					cell: Cell,
					finds?: readonly FindMark[],
					also?: {
						cell: Cell;
						finds?: readonly FindMark[];
						spans?: readonly Mark[];
					},
				) => (
					<span
						// biome-ignore lint/suspicious/noArrayIndexKey: columns are positions.
						key={u}
						data-csv-col={u}
						data-col-kind={col.kind}
						className={`${CELL} ${COLUMN_TINT[col.kind]}`}
						style={style}
					>
						{props.header &&
						(col.kind === "added" || col.kind === "removed") ? (
							<ColumnChange col={col}>
								<Value
									cell={cell}
									finds={finds}
									spans={spansOf(side)}
									at={atOf(side)}
									also={also}
								/>
							</ColumnChange>
						) : (
							<Value
								cell={cell}
								finds={finds}
								spans={spansOf(side)}
								at={atOf(side)}
								also={also}
							/>
						)}
					</span>
				);
				if (col.kind === "added") return one("new", n, props.newFinds);
				if (col.kind === "removed") return one("old", o, props.oldFinds);
				const m = marks[u];
				// The same value written another way (its quotes), or the
				// row's BOM / CR end on its first / last shared cell.
				const written = !changed[u] && rawChanged(o, n);
				const bom = u === first && edges.bom.old !== edges.bom.new;
				const cr = u === last && edges.cr.old !== edges.cr.new;
				if (!changed[u] && !written && !bom && !cr)
					// The same on both lines: either line's hits and spans on it
					// (a selection in it is the new line's).
					return one("new", n, props.newFinds, {
						cell: o,
						finds: props.oldFinds,
						spans: props.oldSpans,
					});
				if (!changed[u]) {
					const rawMarks = written
						? tokenMarks(o?.raw ?? "", n?.raw ?? "")
						: { old: [], new: [] };
					const line = (side: "old" | "new") => {
						const cell = side === "old" ? o : n;
						const has = side === "old";
						return (
							<SubLine side={side} reviewed={reviewed}>
								{bom && edges.bom[side] && (
									<EdgeMark side={side} label="BOM" sr="byte order mark" />
								)}
								<Value
									cell={written ? asWritten(cell) : cell}
									marks={written ? rawMarks[side] : undefined}
									tone={
										reviewed
											? has
												? "del-done"
												: "add-done"
											: has
												? "del"
												: "add"
									}
									finds={side === "old" ? props.oldFinds : props.newFinds}
									spans={spansOf(side)}
									at={atOf(side)}
								/>
								{cr && edges.cr[side] && (
									<EdgeMark side={side} label="CR" sr="carriage return" />
								)}
							</SubLine>
						);
					};
					return (
						<span
							// biome-ignore lint/suspicious/noArrayIndexKey: columns are positions.
							key={u}
							data-csv-col={u}
							data-col-kind={col.kind}
							data-changed=""
							data-written=""
							className={CELL}
							style={style}
						>
							{line("old")}
							{line("new")}
						</span>
					);
				}
				return (
					<span
						// biome-ignore lint/suspicious/noArrayIndexKey: columns are positions.
						key={u}
						data-csv-col={u}
						data-col-kind={col.kind}
						data-changed=""
						className={CELL}
						style={style}
					>
						<SubLine side="old" reviewed={reviewed}>
							<Value
								cell={o}
								marks={m?.old}
								tone={reviewed ? "del-done" : "del"}
								finds={props.oldFinds}
								spans={props.oldSpans}
								at={props.oldAt}
							/>
							{opens(o) && !opens(n) && <LineBreak side="old" />}
						</SubLine>
						<SubLine side="new" reviewed={reviewed}>
							<Value
								cell={n}
								marks={m?.new}
								tone={reviewed ? "add-done" : "add"}
								finds={props.newFinds}
								spans={props.newSpans}
								at={props.newAt}
							/>
							{opens(n) && !opens(o) && <LineBreak side="new" />}
						</SubLine>
					</span>
				);
			})}
		</span>
	);
}

/** A cell shown as written (its quotes and all), its find hits still landing. */
const asWritten = (cell: Cell): Cell =>
	cell?.span.raw
		? { ...cell, text: cell.raw, span: { at: cell.span.raw[0] } }
		: cell;

/**
 * The first and last columns both lines have a cell in: where a row's
 * BOM and CR line end show.
 */
function sharedEdges(
	table: CsvTable,
	before: readonly Cell[],
	after: readonly Cell[],
): { first: number; last: number } {
	let first = -1;
	let last = -1;
	table.columns.forEach((_, u) => {
		if (before[u] === undefined || after[u] === undefined) return;
		if (first < 0) first = u;
		last = u;
	});
	return { first, last };
}

/**
 * A mark for what the line has beyond its cells (a BOM at its start, a CR
 * at its end), on the line that has it: marked as a changed token is,
 * named for screen readers.
 */
function EdgeMark(props: { side: "old" | "new"; label: string; sr: string }) {
	const added = props.side === "new";
	return (
		<span
			data-word=""
			data-edge={props.label}
			className={`mx-0.5 rounded-sm px-0.5 text-[0.8em] ${added ? "bg-add-word text-add-ink" : "bg-del-word text-del-ink"}`}
		>
			<span aria-hidden>{props.label}</span>
			<span className="sr-only">
				{props.sr} {added ? "added" : "removed"}
			</span>
		</span>
	);
}

/** Whether a cell's value goes on past its line's end (a line break in it). */
const opens = (cell: Cell) => cell?.multiline === true && !cell.cont;

/**
 * A line break that came (`new`) or went (`old`) at a value's end: a
 * marked ↵ in the line, as a changed token is, named for screen readers.
 */
function LineBreak(props: { side: "old" | "new" }) {
	const added = props.side === "new";
	return (
		<span
			data-word=""
			data-line-break={props.side}
			className={`ml-0.5 rounded-sm ${added ? "bg-add-word text-add-ink" : "bg-del-word text-del-ink"}`}
		>
			<span aria-hidden>↵</span>
			<span className="sr-only">
				{added ? "line break added" : "line break removed"}
			</span>
		</span>
	);
}

/**
 * A column only one side has, named in a header: `+` added or `−` removed
 * (said for screen readers), its name, and a ⇄ (with its tooltip) when it
 * moved rather than came or went.
 */
function ColumnChange(props: { col: Column; children: ReactNode }) {
	const { col } = props;
	const added = col.kind === "added";
	return (
		<>
			<span
				aria-hidden
				className={`mr-1 ${added ? "text-add-ink" : "text-del-ink"}`}
			>
				{added ? "+" : "−"}
			</span>
			<span className="sr-only">{added ? "Added: " : "Removed: "}</span>
			{props.children}
			{col.moved && (
				<Tooltip
					content={added ? "Moved here" : "Moved from here"}
					describe={false}
				>
					{(trigger) => (
						<span
							{...trigger}
							role="img"
							aria-label={added ? "Moved here" : "Moved from here"}
							// Focusable: its tooltip opens on focus too.
							// biome-ignore lint/a11y/noNoninteractiveTabindex: an icon's tooltip, as elsewhere.
							tabIndex={0}
							data-moved=""
							className="ml-1 text-muted focus-visible:outline-2 focus-visible:outline-accent"
						>
							⇄
						</span>
					)}
				</Tooltip>
			)}
		</>
	);
}

/** A column's header cell: its name, or its change (`+`, `-`, a rename's two lines). */
function HeaderCell(props: {
	col: Column;
	width: number;
	side?: "old" | "new";
}) {
	const { col, side } = props;
	const name = (n: string | undefined) => n ?? "";
	let body: ReactNode;
	if (side !== undefined) {
		// Side by side: each side's own name; a column it hasn't is blank.
		const own = side === "old" ? col.oldName : col.newName;
		const has = side === "old" ? col.old !== undefined : col.new !== undefined;
		body = has ? name(own) : null;
		return (
			<span
				data-csv-col=""
				data-col-kind={col.kind}
				className={`${CELL} ${
					!has
						? ABSENT
						: col.kind === "added" || col.kind === "removed"
							? COLUMN_TINT[col.kind]
							: col.kind === "renamed"
								? side === "old"
									? "bg-del"
									: "bg-add"
								: ""
				}`}
				style={widthOf(props.width)}
			>
				{body}
			</span>
		);
	}
	if (col.kind === "renamed") {
		body = (
			<>
				<SubLine side="old">{name(col.oldName)}</SubLine>
				<SubLine side="new">{name(col.newName)}</SubLine>
			</>
		);
	} else if (col.kind === "added" || col.kind === "removed") {
		const added = col.kind === "added";
		body = (
			<ColumnChange col={col}>
				{name(added ? col.newName : col.oldName)}
			</ColumnChange>
		);
	} else {
		body = name(col.newName ?? col.oldName);
	}
	return (
		<span
			data-csv-col=""
			data-col-kind={col.kind}
			className={`${CELL} ${COLUMN_TINT[col.kind]}`}
			style={widthOf(props.width)}
		>
			{body}
		</span>
	);
}

/**
 * The table's header: its columns' names and changes, pinned in the view
 * bar while the rows scroll under it, and moved sideways with them: each
 * column over its cells, clipped to the code column it heads (side by
 * side, one header over each side's grid). Placed from the rows' first
 * cells on every scroll and resize while the file is on screen; hidden
 * until there is a row to follow.
 */
export function TableHeader(props: { table: CsvTable; sideBySide: boolean }) {
	const { table, sideBySide } = props;
	const strip = useRef<HTMLDivElement>(null);
	const tracks = useRef<(HTMLDivElement | null)[]>([]);
	const sides = sideBySide ? (["old", "new"] as const) : (["pair"] as const);
	// biome-ignore lint/correctness/useExhaustiveDependencies: placed again when the layout changes.
	useLayoutEffect(() => {
		const el = strip.current;
		const section = el?.closest("section");
		if (!el || !section) return;
		let frame = 0;
		let watching = false;
		const bar = el.closest<HTMLElement>("[data-view-bar]");
		const place = () => {
			frame = 0;
			// The file's header line on screen as a body row (the grid's
			// header): the strip shows only once that row has gone under
			// the bar, laid over what's there (the bar gives its height
			// back as a negative margin: nothing below moves). With no such
			// row, the strip is the header, in the flow.
			const headerRows = section.querySelectorAll<HTMLElement>(
				"tr[data-csv-header]",
			);
			const last = headerRows[headerRows.length - 1];
			if (last && bar) {
				// What the strip adds to the bar, measured both ways each time
				// (its own height, the bar's row gap, its margins): never a
				// height kept from an earlier run. The bar gives exactly that
				// back, so the rows below don't move by a pixel.
				bar.style.marginBottom = "";
				el.style.display = "none";
				const without = bar.getBoundingClientRect();
				el.style.display = "";
				const added = bar.getBoundingClientRect().height - without.height;
				const under = last.getBoundingClientRect().bottom <= without.bottom + 1;
				el.style.display = under ? "" : "none";
				el.dataset.overlay = "";
				bar.style.marginBottom = under ? `-${added}px` : "";
				if (!under) return;
			} else {
				el.style.display = "";
				delete el.dataset.overlay;
				if (bar) bar.style.marginBottom = "";
			}
			const box = el.getBoundingClientRect();
			let shown = false;
			sides.forEach((side, k) => {
				const track = tracks.current[k];
				if (!track) return;
				// Unified: any row's cells (a pair's, or one line's).
				const cells = section.querySelector<HTMLElement>(
					side === "pair"
						? "[data-csv-cells]"
						: `[data-csv-cells][data-csv-side="${side}"]`,
				);
				const code = cells?.closest("td");
				if (!cells || !code) {
					track.style.visibility = "hidden";
					return;
				}
				shown = true;
				track.style.visibility = "";
				// The code column's visible part, inside the strip.
				const c = code.getBoundingClientRect();
				const left = Math.max(box.left, c.left);
				const right = Math.min(box.right, c.right);
				track.style.left = `${left - box.left}px`;
				track.style.width = `${Math.max(0, right - left)}px`;
				const inner = track.firstElementChild as HTMLElement | null;
				if (inner)
					inner.style.transform = `translateX(${cells.getBoundingClientRect().left - left}px)`;
			});
			el.style.visibility = shown ? "" : "hidden";
		};
		const later = () => {
			if (frame === 0) frame = requestAnimationFrame(place);
		};
		const sizes = new ResizeObserver(later);
		// Rows arriving or leaving (a context fold opened) move the first one.
		const rows = new MutationObserver(later);
		// Only while the file is on screen: many open tables cost nothing
		// off it (each placement reads the layout).
		const watch = (on: boolean) => {
			if (on === watching) return;
			watching = on;
			if (on) {
				document.addEventListener("scroll", later, true);
				window.addEventListener("resize", later);
				sizes.observe(section);
				rows.observe(section, { childList: true, subtree: true });
				later();
			} else {
				document.removeEventListener("scroll", later, true);
				window.removeEventListener("resize", later);
				sizes.disconnect();
				rows.disconnect();
			}
		};
		const seen =
			typeof IntersectionObserver === "undefined"
				? null
				: new IntersectionObserver((entries) => {
						watch(entries.some((e) => e.isIntersecting));
					});
		if (seen) seen.observe(section);
		else watch(true);
		place();
		return () => {
			seen?.disconnect();
			watch(false);
			if (frame !== 0) cancelAnimationFrame(frame);
			if (bar) bar.style.marginBottom = "";
			el.style.display = "";
		};
	}, [sideBySide, table]);
	return (
		<div
			ref={strip}
			data-testid="table-header"
			className="relative -mx-2 -mb-1 basis-full overflow-hidden border-line border-t bg-band font-mono text-xs leading-5 font-semibold text-ink"
		>
			{/* In the flow for the strip's height; the tracks lie over it. */}
			<div aria-hidden className={`invisible ${GRID}`}>
				{table.columns.map((col, u) => (
					<HeaderCell
						// biome-ignore lint/suspicious/noArrayIndexKey: columns are positions.
						key={u}
						col={col}
						width={table.widths[u] ?? MIN_WIDTH}
					/>
				))}
			</div>
			{sides.map((side, k) => (
				<div
					key={side}
					ref={(node) => {
						tracks.current[k] = node;
					}}
					data-header-side={side}
					className="absolute top-0 bottom-0 overflow-hidden"
				>
					<div className={GRID}>
						{table.columns.map((col, u) => (
							<HeaderCell
								// biome-ignore lint/suspicious/noArrayIndexKey: columns are positions.
								key={u}
								col={col}
								width={table.widths[u] ?? MIN_WIDTH}
								side={side === "pair" ? undefined : side}
							/>
						))}
					</div>
				</div>
			))}
		</div>
	);
}
