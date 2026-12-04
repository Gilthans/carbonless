import "./tableView.css";
import {
	type CSSProperties,
	createContext,
	useLayoutEffect,
	useRef,
} from "react";
import type { DiffLine } from "../../../../shared/types";
import { SkeletonBar } from "../../../Spinner";
import { Tooltip } from "../../../Tooltip";
import { type CsvTable, changedCells, type LineCells, MIN_WIDTH } from "./csv";

/**
 * The Table view's state for DiffBody's rows (CAR-437): its document on
 * the way (each row's code a skeleton, the rows themselves in place), or
 * parsed. Absent: Text.
 */
export type TableState =
	| { status: "pending" }
	| { status: "ready"; table: CsvTable };

export const TableContext = createContext<TableState | null>(null);

/**
 * A hunk's line pairs, both ways (the word marks' pairs: hunkWords): a
 * changed row's cells are compared with its partner's.
 */
export const TablePartners = createContext<ReadonlyMap<DiffLine, DiffLine>>(
	new Map(),
);

/** A column's box: its width in characters, its padding and its edge. */
const widthOf = (chars: number): CSSProperties => ({
	width: `calc(${chars}ch + 1rem + 1px)`,
	minWidth: `calc(${chars}ch + 1rem + 1px)`,
});

const CELL =
	"inline-block shrink-0 border-line border-r px-2 align-top whitespace-pre-wrap [overflow-wrap:anywhere]";

/**
 * A changed cell: yellow, the other side's value on hover, focus or a tap.
 * On touch it is 40px tall itself (principle 5), growing its row, so its
 * target is its own: never over a neighbour row's cell (a pair's other
 * line sits right under it). Every column is at least 40px wide
 * (MIN_WIDTH).
 */
const CHANGED =
	"pointer-coarse:min-h-10 pointer-coarse:py-2.5 bg-warn/20 shadow-[inset_0_0_0_1px_var(--color-warn)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent";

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

/**
 * One line's cells (its piece of a record, from the column it starts in),
 * as React text: never markup. With `partner` (the line it pairs with),
 * each cell that differs is marked, saying the other side's value: an
 * added line's old one (`Was`), a removed line's new one (`Now`).
 */
export function LineCellsView(props: {
	table: CsvTable;
	cells: LineCells;
	kind: string;
	partner?: LineCells;
	/** Side by side: the cells wrap in the cell's width, not scroll. */
	wrap?: boolean;
}) {
	const { table, cells, partner } = props;
	const changed =
		partner && (props.kind === "add" || props.kind === "del")
			? changedCells(cells, partner)
			: null;
	const was = props.kind === "add" ? "Was" : "Now";
	return (
		<span
			data-csv-cells=""
			className={`inline-flex align-top ${props.wrap ? "flex-wrap" : ""}`}
		>
			{Array.from({ length: cells.col }, (_, c) => (
				<span
					// biome-ignore lint/suspicious/noArrayIndexKey: columns are positions.
					key={`pad-${c}`}
					data-csv-col={c}
					aria-hidden
					className={CELL}
					style={widthOf(table.widths[c] ?? MIN_WIDTH)}
				/>
			))}
			{cells.cells.map((text, i) => {
				const col = cells.col + i;
				const other = changed?.get(col);
				const style = widthOf(table.widths[col] ?? MIN_WIDTH);
				const cont = i === 0 && cells.cont ? "" : undefined;
				if (other === undefined)
					return (
						<span
							key={col}
							data-csv-col={col}
							data-cont={cont}
							className={CELL}
							style={style}
						>
							{text}
						</span>
					);
				const tip = other === "" ? `${was} empty` : `${was}: ${other}`;
				return (
					<Tooltip key={col} content={tip}>
						{(trigger) => (
							<span
								{...trigger}
								// Focusable: the other value is read on focus too.
								// biome-ignore lint/a11y/noNoninteractiveTabindex: a changed cell's tooltip opens on focus.
								tabIndex={0}
								data-csv-col={col}
								data-cont={cont}
								data-changed=""
								className={`${CELL} ${CHANGED}`}
								style={style}
							>
								{text}
							</span>
						)}
					</Tooltip>
				);
			})}
		</span>
	);
}

/**
 * The table's header (its first record), pinned in the view bar while the
 * rows scroll under it, and moved sideways with them: each column over
 * its cells, the corner over the row numbers. Placed from the rows'
 * first cells on every scroll and resize, so it follows whatever the
 * diff's layout makes of them; hidden until there is a row to follow.
 */
export function TableHeader(props: { table: CsvTable }) {
	const { table } = props;
	const strip = useRef<HTMLDivElement>(null);
	const port = useRef<HTMLDivElement>(null);
	const inner = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const el = strip.current;
		const section = el?.closest("section");
		if (!el || !section) return;
		let frame = 0;
		let watching = false;
		const place = () => {
			frame = 0;
			const cells = section.querySelector<HTMLElement>("[data-csv-cells]");
			const numbers = cells
				?.closest("tr")
				?.querySelector<HTMLElement>('td[data-testid="new"]');
			if (!cells || !numbers || !port.current || !inner.current) {
				el.style.visibility = "hidden";
				return;
			}
			el.style.visibility = "";
			const left = el.getBoundingClientRect().left;
			const corner = Math.max(0, numbers.getBoundingClientRect().right - left);
			port.current.style.marginLeft = `${corner}px`;
			inner.current.style.transform = `translateX(${
				cells.getBoundingClientRect().left - left - corner
			}px)`;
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
	}, []);
	return (
		<div
			ref={strip}
			data-testid="table-header"
			className="-mx-2 -mb-1 basis-full overflow-hidden border-line border-t bg-band font-mono text-xs leading-5 font-semibold text-ink"
		>
			<div ref={port} className="overflow-hidden">
				<div ref={inner} className="inline-flex whitespace-pre-wrap">
					{table.header.map((text, c) => (
						<span
							// biome-ignore lint/suspicious/noArrayIndexKey: columns are positions.
							key={c}
							data-csv-col={c}
							className={CELL}
							style={widthOf(table.widths[c] ?? MIN_WIDTH)}
						>
							{text}
						</span>
					))}
				</div>
			</div>
		</div>
	);
}
