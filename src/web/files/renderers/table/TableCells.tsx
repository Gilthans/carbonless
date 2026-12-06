import "./tableView.css";
import {
	type CSSProperties,
	createContext,
	type ReactNode,
	useLayoutEffect,
	useRef,
} from "react";
import { CodeLine, type FindMark, type Mark } from "../../../code/Invisibles";
import { SkeletonBar } from "../../../Spinner";
import { Tooltip } from "../../../Tooltip";
import { WORD_DIFF_MAX, wordMarks } from "../../wordDiff";
import {
	type Column,
	type CsvTable,
	cellChanged,
	cellFinds,
	type LineCells,
	MIN_WIDTH,
	type PlacedCell,
	placeCells,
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
// diff's scroller, never past the page's edge.
const CELL =
	"relative inline-block shrink-0 border-line border-r px-2 align-top whitespace-pre-wrap [overflow-wrap:anywhere]";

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

/** A cell's value as Text draws a line: its marks, its find hits, as text. */
function Value(props: {
	cell: Cell;
	marks?: readonly Mark[];
	tone?: "add" | "del" | "add-done" | "del-done";
	finds?: readonly FindMark[];
	/** Another line's hits on the same value (an unchanged cell of a pair). */
	also?: { cell: Cell; finds?: readonly FindMark[] };
}) {
	const { cell, also } = props;
	if (!cell) return null;
	const hits = cellFinds(cell.span, cell.text.length, props.finds);
	if (also?.cell)
		hits.push(...cellFinds(also.cell.span, also.cell.text.length, also.finds));
	return (
		<CodeLine
			text={cell.text}
			lang={null}
			// A cell ends with no line break: no end-of-line mark.
			newline={false}
			finds={hits}
			words={
				props.marks && props.marks.length > 0 && props.tone
					? { marks: props.marks, tone: props.tone }
					: undefined
			}
		/>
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
	return (
		<span
			data-csv-cells=""
			data-csv-side={side}
			// Top-aligned beside the row's sign, whatever its first cell holds.
			className="inline-flex align-top"
		>
			{table.columns.map((col, u) => {
				const has =
					side === "old" ? col.old !== undefined : col.new !== undefined;
				const cell =
					mine[u] ?? (col.kind === "removed" ? before?.[u] : undefined);
				const theirs = other?.[u];
				const changed =
					other !== null &&
					has &&
					(col.kind === "same" || col.kind === "renamed") &&
					(cell?.text ?? "") !== (theirs?.text ?? "");
				const marks = changed
					? tokenMarks(
							side === "old" ? (cell?.text ?? "") : (theirs?.text ?? ""),
							side === "old" ? (theirs?.text ?? "") : (cell?.text ?? ""),
						)[side]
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
						<Value
							cell={cell}
							marks={marks}
							tone={props.reviewed ? `${tone}-done` : tone}
							finds={mine[u] ? props.finds : undefined}
						/>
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
	oldFinds?: readonly FindMark[];
	newFinds?: readonly FindMark[];
	reviewed?: boolean;
}) {
	const { table, reviewed } = props;
	const before = placeCells(table, "old", props.del);
	const after = placeCells(table, "new", props.add);
	const marks = table.columns.map((_, u) => {
		const o = before[u]?.text ?? "";
		const n = after[u]?.text ?? "";
		return o === n ? null : tokenMarks(o, n);
	});
	const changed = table.columns.map((_, u) => cellChanged(before[u], after[u]));
	return (
		<span
			data-csv-cells=""
			data-csv-side="pair"
			className="inline-flex align-top"
		>
			{table.columns.map((col, u) => {
				const o = before[u];
				const n = after[u];
				const style = widthOf(table.widths[u] ?? MIN_WIDTH);
				const one = (
					cell: Cell,
					finds?: readonly FindMark[],
					also?: { cell: Cell; finds?: readonly FindMark[] },
				) => (
					<span
						// biome-ignore lint/suspicious/noArrayIndexKey: columns are positions.
						key={u}
						data-csv-col={u}
						data-col-kind={col.kind}
						className={`${CELL} ${COLUMN_TINT[col.kind]}`}
						style={style}
					>
						<Value cell={cell} finds={finds} also={also} />
					</span>
				);
				if (col.kind === "added") return one(n, props.newFinds);
				if (col.kind === "removed") return one(o, props.oldFinds);
				const m = marks[u];
				if (!changed[u])
					// The same on both lines: either line's hits on it.
					return one(n, props.newFinds, { cell: o, finds: props.oldFinds });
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
							/>
							{opens(o) && !opens(n) && <LineBreak side="old" />}
						</SubLine>
						<SubLine side="new" reviewed={reviewed}>
							<Value
								cell={n}
								marks={m?.new}
								tone={reviewed ? "add-done" : "add"}
								finds={props.newFinds}
							/>
							{opens(n) && !opens(o) && <LineBreak side="new" />}
						</SubLine>
					</span>
				);
			})}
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
			<>
				<span
					aria-hidden
					className={`mr-1 ${added ? "text-add-ink" : "text-del-ink"}`}
				>
					{added ? "+" : "−"}
				</span>
				<span className="sr-only">{added ? "Added: " : "Removed: "}</span>
				{name(added ? col.newName : col.oldName)}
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
		const place = () => {
			frame = 0;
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
				// The code column's visible part: right of the pinned numbers
				// (unified), inside the strip.
				const numbers =
					side === "pair"
						? code.closest("tr")?.querySelector('td[data-testid="new"]')
						: null;
				const c = code.getBoundingClientRect();
				const left = Math.max(
					box.left,
					c.left,
					numbers ? numbers.getBoundingClientRect().right : box.left,
				);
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
		};
	}, [sideBySide, table]);
	return (
		<div
			ref={strip}
			data-testid="table-header"
			className="relative -mx-2 -mb-1 basis-full overflow-hidden border-line border-t bg-band font-mono text-xs leading-5 font-semibold text-ink"
		>
			{/* In the flow for the strip's height; the tracks lie over it. */}
			<div aria-hidden className="invisible inline-flex">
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
					<div className="inline-flex">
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
