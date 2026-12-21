/**
 * The Table view's model (CAR-437): a `.csv` or `.tsv` file's lines as
 * spreadsheet cells. The view keeps the text view's rows, one per line of
 * the file (DiffBody), so its clusters, controls, threads and folds are
 * Text's own (principle 2); only what a row's code cell shows changes.
 *
 * A record (RFC 4180) may span several lines: a quoted field holding a
 * line break. Each line keeps its own row, showing its piece of the
 * record from the column it starts in: a continuation line's first cell
 * is the rest of the field it continues, the columns before it empty.
 * Which column a line starts in, and whether it starts inside a quoted
 * field, needs the whole side read from its top: the view reads the file
 * whole (the hunks and its unchanged lines, as Markdown's Rendered view
 * does) and parses each side once.
 */

/** Whether a path is a table file: comma or tab separated values. */
export function tableDelimiter(path: string): "," | "\t" | null {
	const lower = path.toLowerCase();
	if (lower.endsWith(".csv")) return ",";
	if (lower.endsWith(".tsv")) return "\t";
	return null;
}

/**
 * The largest side (bytes) the Table view parses: larger, it stays in
 * Text, the Table button saying why (CAR-365's "Too large to render").
 * The Rendered view's cap (MARKDOWN_CUT_MAX_BYTES), for one rule.
 */
export const TABLE_MAX_BYTES = 512 * 1024;

/** Where a cell's characters are in its line's text (find hits land on them). */
export interface CellSpan {
	/** The line index of the cell's first character. */
	at: number;
	/** The cell is (or continues) a quoted field. */
	quoted?: true;
	/** The field as written on its line (quotes and all): `[from, to)` in the line. */
	raw?: [number, number];
	/** Each character's line index, when they don't run on from `at` (quotes, `""`). */
	map?: number[];
	/**
	 * The line index of each escaped quote's second character (`""` is one
	 * `"` of the cell, at the first): no cell character, but a selection
	 * ending on that quote takes both (lineRangeOf).
	 */
	escapes?: number[];
}

/** The line index of a cell's `v`-th character. */
export const rawAt = (span: CellSpan, v: number) =>
	span.map ? (span.map[v] ?? -1) : span.at + v;

/** One line's cells: its pieces of the record it is in. */
export interface LineCells {
	/** The line as the diff has it: the row shows cells only for this text. */
	text: string;
	/** The column its first cell is in (0 unless it continues a field). */
	col: number;
	/** Its cells' text, quotes taken off (a continued field's piece on this line). */
	cells: string[];
	/** Each cell's characters in `text`. */
	spans: CellSpan[];
	/** It starts inside a quoted field (the rest of a field a line above opened). */
	cont: boolean;
	/** It ends inside a quoted field (the field runs on to the next line). */
	open?: true;
}

/** One side of the file parsed: line `n`'s cells at `n`. */
export type SideCells = Map<number, LineCells>;

/**
 * Parses one side's lines (line `n` at index `n - 1`). Quotes follow RFC
 * 4180: a field starting with `"` runs to the next lone `"` (`""` is a
 * quote), delimiters and line breaks inside it; a quote elsewhere is text,
 * as is anything after a closing quote. A `.tsv` is quoted the same way
 * (Excel's and Sheets' exports quote a field holding a tab or a line
 * break). A UTF-8 BOM before the first line (Excel's "CSV UTF-8") is not
 * text: a quote after it still opens a field. A trailing `\r` (CRLF) is
 * the line's end, not its text. Null when a quoted field never closes:
 * the file isn't one the table can show.
 */
export function parseSide(
	lines: readonly string[],
	delimiter: "," | "\t",
): SideCells | null {
	const out: SideCells = new Map();
	let inQuote = false;
	let col = 0;
	for (let i = 0; i < lines.length; i++) {
		const text = lines[i] ?? "";
		const shift = i === 0 && text.startsWith("\uFEFF") ? 1 : 0;
		const end = text.endsWith("\r") ? text.length - 1 : text.length;
		const start = col;
		const cont = inQuote;
		const cells: string[] = [];
		const spans: CellSpan[] = [];
		let buf = "";
		// A line inside a quoted field starts with that field's rest.
		let span: CellSpan = inQuote ? { at: shift, quoted: true } : { at: shift };
		// Where the field being read starts in the line (its quote, if any).
		let fieldStart = shift;
		// A character of the cell at line index `j`.
		const put = (ch: string, j: number) => {
			if (!span.map && j !== span.at + buf.length) {
				span.map = Array.from({ length: buf.length }, (_, k) => span.at + k);
			}
			span.map?.push(j);
			buf += ch;
		};
		// At a field's first character (a quote there opens a quoted field).
		let fresh = !inQuote;
		for (let j = shift; j < end; j++) {
			const ch = text[j] as string;
			if (inQuote) {
				if (ch === '"') {
					if (text[j + 1] === '"' && j + 1 < end) {
						put('"', j);
						span.escapes = [...(span.escapes ?? []), j + 1];
						j++;
					} else inQuote = false;
				} else put(ch, j);
				continue;
			}
			if (ch === delimiter) {
				cells.push(buf);
				spans.push({ ...span, raw: [fieldStart, j] });
				buf = "";
				fieldStart = j + 1;
				span = { at: j + 1 };
				col++;
				fresh = true;
				continue;
			}
			if (ch === '"' && fresh) {
				inQuote = true;
				fresh = false;
				span = { at: j + 1, quoted: true };
				continue;
			}
			fresh = false;
			put(ch, j);
		}
		cells.push(buf);
		spans.push({ ...span, raw: [fieldStart, end] });
		// A record ends with its line unless a quoted field runs on.
		if (!inQuote) col = 0;
		out.set(i + 1, {
			text,
			col: start,
			cells,
			spans,
			cont,
			...(inQuote ? { open: true as const } : {}),
		});
	}
	return inQuote ? null : out;
}

/**
 * A column of the table as both sides have it: in both (`same`, or
 * `renamed` when its header changed), only the new side's (`added`) or
 * only the old side's (`removed`). `old`/`new` are its index on each side.
 */
export interface Column {
	kind: "same" | "renamed" | "added" | "removed";
	old?: number;
	new?: number;
	oldName?: string;
	newName?: string;
	/** Removed here and added at another place: the column moved. */
	moved?: true;
}

/**
 * The pairs `[new, old]` (in new order) a longest run with old indexes
 * rising keeps: the columns that stayed in order. The others moved.
 */
function keptInOrder(pairs: [number, number][]): Set<number> {
	const tails: number[] = [];
	const prev: number[] = [];
	pairs.forEach(([, i], k) => {
		let lo = 0;
		let hi = tails.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if ((pairs[tails[mid] as number] as [number, number])[1] < i)
				lo = mid + 1;
			else hi = mid;
		}
		prev[k] = lo > 0 ? (tails[lo - 1] as number) : -1;
		tails[lo] = k;
	});
	const kept = new Set<number>();
	for (let k = tails[tails.length - 1] ?? -1; k >= 0; k = prev[k] as number)
		kept.add((pairs[k] as [number, number])[0]);
	return kept;
}

/**
 * The columns of both sides, matched (CAR-437): by header name first
 * (a column that moved among the others is removed where it was and
 * added where it is), then an unmatched pair after the same matched
 * column (or both first) by position, when `alike` says their values
 * mostly agree: a rename; what's left was added or removed. Columns past a header (ragged rows) have no name and match
 * by position. In the new side's order, a removed column before the
 * first column that followed it on the old side.
 */
export function matchColumns(
	oldNames: readonly (string | undefined)[],
	newNames: readonly (string | undefined)[],
	alike: (i: number, j: number) => boolean = () => true,
): Column[] {
	const toOld = new Map<number, number>();
	const toNew = new Map<number, number>();
	const pair = (i: number, j: number) => {
		toOld.set(j, i);
		toNew.set(i, j);
	};
	// By name.
	newNames.forEach((name, j) => {
		if (!name) return;
		const i = oldNames.findIndex((n, k) => n === name && !toNew.has(k));
		if (i >= 0) pair(i, j);
	});
	// A column moved among the others (its name matched out of order):
	// removed where it was and added where it is, so the move shows on
	// every row and in the header; never a rename.
	const moved = new Set<number>();
	const kept = keptInOrder(
		[...toOld.entries()].sort(([a], [b]) => a - b).map(([j, i]) => [j, i]),
	);
	for (const [j, i] of [...toOld.entries()]) {
		if (kept.has(j)) continue;
		toOld.delete(j);
		toNew.delete(i);
		moved.add(j);
		moved.add(-1 - i);
	}
	// The matched column before each unmatched one, on its own side: the
	// old index of that pair (-1 at the start).
	const anchorOld = (i: number) => {
		for (let k = i - 1; k >= 0; k--) if (toNew.has(k)) return k;
		return -1;
	};
	const anchorNew = (j: number) => {
		for (let k = j - 1; k >= 0; k--) {
			const i = toOld.get(k);
			if (i !== undefined) return i;
		}
		return -1;
	};
	const freeOld = new Map<number, number[]>();
	oldNames.forEach((_, i) => {
		if (toNew.has(i) || moved.has(-1 - i)) return;
		const a = anchorOld(i);
		freeOld.set(a, [...(freeOld.get(a) ?? []), i]);
	});
	const renamed = new Set<number>();
	newNames.forEach((_, j) => {
		if (toOld.has(j) || moved.has(j)) return;
		const free = freeOld.get(anchorNew(j)) ?? [];
		const k = free.findIndex((i) => alike(i, j));
		if (k < 0) return;
		const [i] = free.splice(k, 1) as [number];
		pair(i, j);
		if ((oldNames[i] ?? "") !== (newNames[j] ?? "")) renamed.add(j);
	});
	const out: Column[] = [];
	let nextOld = 0;
	const removedUpTo = (limit: number) => {
		for (; nextOld < limit; nextOld++) {
			if (toNew.has(nextOld)) continue;
			out.push({
				kind: "removed",
				old: nextOld,
				...(oldNames[nextOld] ? { oldName: oldNames[nextOld] } : {}),
				...(moved.has(-1 - nextOld) ? { moved: true as const } : {}),
			});
		}
	};
	newNames.forEach((name, j) => {
		const i = toOld.get(j);
		if (i === undefined) {
			// Removed columns before the next kept one come first: a column
			// swapped for another reads removed, then added, in its place.
			let next = oldNames.length;
			for (let k = j + 1; k < newNames.length; k++) {
				const o = toOld.get(k);
				if (o !== undefined) {
					next = o;
					break;
				}
			}
			removedUpTo(next);
			out.push({
				kind: "added",
				new: j,
				...(name ? { newName: name } : {}),
				...(moved.has(j) ? { moved: true as const } : {}),
			});
			return;
		}
		removedUpTo(i);
		if (nextOld === i) nextOld++;
		out.push({
			kind: renamed.has(j) ? "renamed" : "same",
			old: i,
			new: j,
			...(oldNames[i] ? { oldName: oldNames[i] } : {}),
			...(name ? { newName: name } : {}),
		});
	});
	removedUpTo(oldNames.length);
	return out;
}

/** The whole table: both sides' cells, their columns matched, and the widths. */
export interface CsvTable {
	/**
	 * How many lines each side's header (its first record) takes: the
	 * Table view draws them as the grid's header, never as body rows too.
	 */
	headerLines: { old: number; new: number };
	/**
	 * Each line's row (record) on its side: 0 for the header, 1, 2, … for
	 * the data rows, `cont` for a record's later lines (a quoted line break).
	 */
	rows: { old: Map<number, RowOf>; new: Map<number, RowOf> };
	/** The file's delimiter: what a value needs quotes for. */
	delimiter: "," | "\t";
	old: SideCells;
	new: SideCells;
	/** The table's columns, in the order shown (matchColumns). */
	columns: Column[];
	/** Each side's column index → its place in `columns`. */
	oldAt: number[];
	newAt: number[];
	/** Each shown column's width, in characters (a cell wider wraps). */
	widths: number[];
}

/**
 * A column's width bounds, in characters, with the room a changed cell's
 * `-`/`+` takes. At the diff's 12px monospace, 4 characters and the
 * cell's padding are over 40px: a cell is a finger's target across too.
 */
export const MIN_WIDTH = 4;
const MAX_WIDTH = 40;
const SIGN_ROOM = 2;

/** The first record of a side: its fields, a multi-line one joined by line breaks. */
function firstRecord(side: SideCells): string[] {
	const fields: string[] = [];
	for (let n = 1; side.has(n); n++) {
		const line = side.get(n) as LineCells;
		if (n > 1 && !line.cont && line.col === 0) break;
		line.cells.forEach((cell, i) => {
			const c = line.col + i;
			fields[c] = i === 0 && line.cont ? `${fields[c] ?? ""}\n${cell}` : cell;
		});
	}
	return Array.from(fields, (f) => f ?? "");
}

/** A line's row: its record's place (0 the header), and whether it continues one. */
interface RowOf {
	row: number;
	cont: boolean;
}

/** Each line's row on a side (rowsOf: records numbered from the header's 0). */
function rowsOf(side: SideCells): Map<number, RowOf> {
	const out = new Map<number, RowOf>();
	let row = -1;
	for (let k = 1; side.has(k); k++) {
		const line = side.get(k) as LineCells;
		const cont = line.cont;
		if (!cont) row++;
		out.set(k, { row: Math.max(row, 0), cont });
	}
	return out;
}

/**
 * How the Table view names a line by its row (the owner, 2026-12-07: "the
 * 'line counters' should be 'row counters'"): the gutter's number (`#` on
 * the header, `↳` on a record's later lines) and the name a button,
 * tooltip or thread chip uses for it. Undefined for a line the side
 * doesn't have.
 */
export function rowName(
	table: CsvTable,
	side: "old" | "new",
	lineNo: number,
): { display: string; label: string } | undefined {
	const r = table.rows[side].get(lineNo);
	if (!r) return undefined;
	const old = side === "old" ? "old " : "";
	// Never a blank button: the header's `#`, a record's later line's `↳`.
	if (r.row === 0) return { display: "#", label: `${old}header row` };
	return r.cont
		? { display: "↳", label: `${old}row ${r.row}, continued` }
		: { display: String(r.row), label: `${old}row ${r.row}` };
}

/**
 * The lines of the row (record) line `lineNo` is on, on `side`: the first
 * and last line holding that record (a quoted cell's line breaks make it
 * several; the header row too). Null for a line the parse hasn't.
 */
export function rowLines(
	table: CsvTable,
	side: "old" | "new",
	lineNo: number,
): { first: number; last: number } | null {
	const rows = table.rows[side];
	const r = rows.get(lineNo);
	if (!r) return null;
	let first = lineNo;
	while (rows.get(first - 1)?.row === r.row) first--;
	let last = lineNo;
	while (rows.get(last + 1)?.row === r.row) last++;
	return { first, last };
}

/** How many lines a side's first record takes (0 for an empty side). */
function recordLines(side: SideCells): number {
	let n = 0;
	for (let k = 1; side.has(k); k++) {
		const line = side.get(k) as LineCells;
		if (k > 1 && !line.cont) break;
		n = k;
	}
	return n;
}

/**
 * Whether a row's line is part of its side's header (the first record):
 * a removed line by its old number, an added one by its new number, an
 * unchanged one by either.
 */
export function isHeaderLine(
	table: CsvTable,
	line: { kind: string; oldNo?: number; newNo?: number },
): boolean {
	const old = line.oldNo !== undefined && line.oldNo <= table.headerLines.old;
	const fresh = line.newNo !== undefined && line.newNo <= table.headerLines.new;
	return line.kind === "del" ? old : line.kind === "add" ? fresh : old || fresh;
}

/** How many columns a side's widest line reaches. */
function columnCount(side: SideCells): number {
	let n = 0;
	for (const line of side.values())
		n = Math.max(n, line.col + line.cells.length);
	return n;
}

/** A side's column names: its header, then none for columns past it. */
function namesOf(side: SideCells): (string | undefined)[] {
	const header = side.size > 0 ? firstRecord(side) : [];
	return Array.from(
		{ length: Math.max(columnCount(side), header.length) },
		(_, i) =>
			header[i] === undefined || header[i] === "" ? undefined : header[i],
	);
}

/** Each side's data records' first lines, in order (the header's left out). */
const recordsOf = (side: SideCells) =>
	[...side.entries()]
		.filter(([n, l]) => n > 1 && l.col === 0 && !l.cont)
		.map(([, l]) => l.cells);

/**
 * Whether column `i` (old) and `j` (new) hold mostly the same values: at
 * least half the records both sides have agree there (a rename keeps its
 * values; a column swapped for another doesn't). A record is the same
 * record on both sides by its value in the first column both headers
 * name (an id), else by its place. With no records to compare, yes.
 */
function alikeColumns(
	old: SideCells,
	nu: SideCells,
	oldNames: readonly (string | undefined)[],
	newNames: readonly (string | undefined)[],
) {
	const a = recordsOf(old);
	const b = recordsOf(nu);
	const ko = oldNames.findIndex((n) => n !== undefined && newNames.includes(n));
	const kn = ko < 0 ? -1 : newNames.indexOf(oldNames[ko]);
	let pairs: [string[], string[]][];
	if (ko >= 0 && kn >= 0) {
		const byKey = new Map<string, string[]>();
		for (const r of b) {
			const k = r[kn];
			if (k !== undefined && !byKey.has(k)) byKey.set(k, r);
		}
		pairs = a.flatMap((r) => {
			const other = byKey.get(r[ko] ?? "");
			return other ? [[r, other] as [string[], string[]]] : [];
		});
	} else pairs = a.slice(0, b.length).map((r, k) => [r, b[k] ?? []]);
	return (i: number, j: number) => {
		if (pairs.length === 0) return true;
		let same = 0;
		for (const [x, y] of pairs) if ((x[i] ?? "") === (y[j] ?? "")) same++;
		return same * 2 >= pairs.length;
	};
}

/**
 * Both sides' lines (old, new: a missing side empty) as a table, or null
 * when either side doesn't parse (the view then shows Text). An added or
 * deleted file has one side's columns, all `same`.
 */
export function buildTable(
	sides: { old: readonly string[]; new: readonly string[] },
	delimiter: "," | "\t",
): CsvTable | null {
	const old = parseSide(sides.old, delimiter);
	const nu = parseSide(sides.new, delimiter);
	if (!old || !nu) return null;
	const oldNames = namesOf(old);
	const newNames = namesOf(nu);
	const columns =
		old.size === 0
			? newNames.map(
					(n, j): Column => ({
						kind: "same",
						new: j,
						...(n ? { newName: n } : {}),
					}),
				)
			: nu.size === 0
				? oldNames.map(
						(n, i): Column => ({
							kind: "same",
							old: i,
							...(n ? { oldName: n } : {}),
						}),
					)
				: matchColumns(
						oldNames,
						newNames,
						alikeColumns(old, nu, oldNames, newNames),
					);
	const oldAt: number[] = [];
	const newAt: number[] = [];
	columns.forEach((c, u) => {
		if (c.old !== undefined) oldAt[c.old] = u;
		if (c.new !== undefined) newAt[c.new] = u;
	});
	const widths = columns.map(() => MIN_WIDTH);
	const widen = (u: number | undefined, text: string | undefined) => {
		if (u === undefined || text === undefined) return;
		const longest = Math.max(...text.split("\n").map((t) => t.length));
		widths[u] = Math.min(
			MAX_WIDTH,
			Math.max(widths[u] ?? MIN_WIDTH, longest + SIGN_ROOM),
		);
	};
	for (const [side, at] of [
		[old, oldAt],
		[nu, newAt],
	] as const)
		for (const line of side.values())
			line.cells.forEach((cell, i) => {
				widen(at[line.col + i], cell);
			});
	columns.forEach((c, u) => {
		widen(u, c.oldName);
		widen(u, c.newName);
	});
	return {
		delimiter,
		old,
		new: nu,
		columns,
		oldAt,
		newAt,
		widths,
		headerLines: { old: recordLines(old), new: recordLines(nu) },
		rows: { old: rowsOf(old), new: rowsOf(nu) },
	};
}

/**
 * A row's line as cells: its side's parse of that line, looked up by the
 * line's number on the side whose text it is (an added or context line on
 * the new side, a removed one on the old). Only when the text is the
 * line's own (never another line's cells for this row; an added line is
 * never read from the old side nor a removed one from the new): else undefined,
 * and the row shows its text as Text does.
 */
export function cellsOf(
	table: CsvTable,
	line: { kind: string; oldNo?: number; newNo?: number; text: string },
	/** The side to read a line both have (a context line) from first. */
	prefer?: "old" | "new",
): { side: "old" | "new"; cells: LineCells } | undefined {
	const fresh =
		line.newNo === undefined ? undefined : table.new.get(line.newNo);
	const old = line.oldNo === undefined ? undefined : table.old.get(line.oldNo);
	const order =
		(prefer ?? (line.kind === "del" ? "old" : "new")) === "old"
			? ([
					["old", old],
					["new", fresh],
				] as const)
			: ([
					["new", fresh],
					["old", old],
				] as const);
	for (const [side, c] of order) {
		if (line.kind === "add" && side === "old") continue;
		if (line.kind === "del" && side === "new") continue;
		if (c !== undefined && c.text === line.text) return { side, cells: c };
	}
	return undefined;
}

/** A line's cell at a column: its text, where it is in the line, and how it's held. */
export interface PlacedCell {
	text: string;
	span: CellSpan;
	cont: boolean;
	/** A piece of a field that runs over several lines. */
	multiline: boolean;
	/** The field as written on its line: its quotes and all. */
	raw: string;
	/** The line's first cell, its last, or both (a selection over them is the whole line). */
	first?: true;
	last?: true;
}

/** A line's cell at each shown column (undefined: none there), with its span. */
export function placeCells(
	table: CsvTable,
	side: "old" | "new",
	line: LineCells,
): (PlacedCell | undefined)[] {
	const at = side === "old" ? table.oldAt : table.newAt;
	const out: (PlacedCell | undefined)[] = table.columns.map(() => undefined);
	line.cells.forEach((text, i) => {
		const u = at[line.col + i];
		if (u === undefined) return;
		out[u] = {
			text,
			span: line.spans[i] ?? { at: 0 },
			cont: i === 0 && line.cont,
			raw: (() => {
				const r = line.spans[i]?.raw;
				return r ? line.text.slice(r[0], r[1]) : text;
			})(),
			// A piece of a field over several lines: quoted however it reads.
			multiline:
				(i === 0 && line.cont) ||
				(i === line.cells.length - 1 && line.open === true),
			...(i === 0 ? { first: true as const } : {}),
			...(i === line.cells.length - 1 ? { last: true as const } : {}),
		};
	});
	return out;
}

/** How a pair's two lines are written beyond their cells: a BOM, a CR line end. */
export interface LineEdges {
	bom: { old: boolean; new: boolean };
	cr: { old: boolean; new: boolean };
}

export function lineEdges(del: LineCells, add: LineCells): LineEdges {
	const bom = (l: LineCells) => l.text.startsWith("\uFEFF");
	const cr = (l: LineCells) => l.text.endsWith("\r");
	return {
		bom: { old: bom(del), new: bom(add) },
		cr: { old: cr(del), new: cr(add) },
	};
}

/**
 * Whether a removed and an added line paired on one row show all of
 * their change as cells (PairCellsView, and side by side LineCellsView):
 * what the column match explains (a column added, removed or moved, each
 * shown on every row and in the header), a cell whose value changed, a
 * cell written another way (its quotes: shown as the raw field, the
 * quotes marked), and a BOM or CR line end that came or went (a marked
 * token at the row's first or last cell). Two lines that differ in none
 * of these are the same line; should that ever not hold, the row shows
 * the two lines' text instead, so no part of a change is invisible
 * (principle 2).
 */
export function pairShowsChange(
	table: CsvTable,
	del: LineCells,
	add: LineCells,
): boolean {
	if (del.text === add.text) return true;
	const edges = lineEdges(del, add);
	const before = placeCells(table, "old", del);
	const after = placeCells(table, "new", add);
	// A BOM or CR shows on a cell both lines have.
	if (
		(edges.bom.old !== edges.bom.new || edges.cr.old !== edges.cr.new) &&
		table.columns.some(
			(_, u) => before[u] !== undefined && after[u] !== undefined,
		)
	)
		return true;
	return table.columns.some((c, u) => {
		const o = before[u];
		const n = after[u];
		if (c.kind === "added") return n !== undefined;
		if (c.kind === "removed") return o !== undefined;
		return cellChanged(o, n) || rawChanged(o, n);
	});
}

/** A cell written another way with the same value (its quoting). */
export const rawChanged = (
	o: PlacedCell | undefined,
	n: PlacedCell | undefined,
) => o !== undefined && n !== undefined && o.raw !== n.raw;

/**
 * Whether a column's cell differs between a pair's two lines: its value,
 * whether it's there at all, or whether it runs on to another line (a
 * line break came or went: the rest is the next row's).
 */
export function cellChanged(
	o: PlacedCell | undefined,
	n: PlacedCell | undefined,
): boolean {
	return (
		(o?.text ?? "") !== (n?.text ?? "") ||
		(o === undefined) !== (n === undefined) ||
		(o?.multiline ?? false) !== (n?.multiline ?? false)
	);
}

/** A line's find hits (line indexes) as a cell's (its own indexes). */
export function cellFinds<T extends { from: number; to: number }>(
	span: CellSpan,
	length: number,
	finds: readonly T[] | undefined,
): T[] {
	if (!finds || finds.length === 0) return [];
	const out: T[] = [];
	for (const f of finds) {
		let from = -1;
		let to = -1;
		for (let v = 0; v < length; v++) {
			const r = rawAt(span, v);
			if (r >= f.from && r < f.to) {
				if (from < 0) from = v;
				to = v + 1;
			}
		}
		if (from >= 0) out.push({ ...f, from, to });
	}
	return out;
}

/**
 * A side's size in bytes (UTF-8, with its line ends), as the view has it:
 * the cap on what the view shows. The since view's sides are its patch
 * sets', whose sizes nothing sends ahead (the full diff's `oldSize` and
 * `newSize` decide the button before then). Stops counting once over
 * `cap`.
 */
export function overCap(
	lines: readonly string[],
	cap = TABLE_MAX_BYTES,
): boolean {
	const encoder = new TextEncoder();
	let bytes = 0;
	for (const line of lines) {
		bytes += encoder.encode(line).length + 1;
		if (bytes > cap) return true;
	}
	return false;
}

/**
 * A line's spans (a thread's exact characters, line indexes `[from, to)`)
 * as a cell's (CAR-510): the cell's characters each covers, through its
 * span's map (quotes, an escaped `""`, a BOM before the line and the
 * delimiters between cells are no cell's characters). A span over a
 * delimiter marks its part in each cell; one over none of the cell's
 * characters isn't the cell's.
 */
export function cellMarks(
	span: CellSpan,
	length: number,
	marks: readonly (readonly [number, number])[] | undefined,
): [number, number][] {
	if (!marks || marks.length === 0) return [];
	return cellFinds(
		span,
		length,
		marks.map(([from, to]) => ({ from, to })),
	).map(({ from, to }) => [from, to]);
}

/**
 * A cell's characters `[from, to)` as its line's (CAR-510): from the first
 * one's line index to just after the last one's, so a selection inside a
 * quoted cell maps back to the raw line, an escaped `""` it ends on whole
 * (the parse's `escapes`: never a literal quote after a closing one).
 * Null when it holds none of them.
 */
export function lineRangeOf(
	span: CellSpan,
	from: number,
	to: number,
): [number, number] | null {
	let lo = Number.POSITIVE_INFINITY;
	let hi = -1;
	for (let v = Math.max(0, from); v < to; v++) {
		const r = rawAt(span, v);
		if (r < 0) continue;
		lo = Math.min(lo, r);
		hi = Math.max(hi, r);
	}
	if (hi < 0) return null;
	const escaped = span.escapes?.includes(hi + 1) === true;
	return [lo, hi + (escaped ? 2 : 1)];
}

/**
 * A cell's characters' line indexes as runs (`from+length`, comma
 * separated), for the DOM (CAR-510): what the value says of where its
 * characters are, as long as the number of breaks in them (an escaped
 * quote, a closing quote with text after it), never as the cell. Absent
 * when they run on from `at`.
 */
export function spanRuns(span: CellSpan, length: number): string | undefined {
	if (!span.map) return undefined;
	const runs: string[] = [];
	let start = -1;
	let n = 0;
	for (let v = 0; v < length; v++) {
		const r = rawAt(span, v);
		if (start >= 0 && r === start + n) {
			n++;
			continue;
		}
		if (start >= 0) runs.push(`${start}+${n}`);
		start = r;
		n = 1;
	}
	if (start >= 0) runs.push(`${start}+${n}`);
	return runs.join(",");
}

/** A value's span back from its DOM attributes (spanRuns, `escapes`). */
export function spanOfRuns(
	at: number,
	runs: string | null,
	escapes: string | null,
): CellSpan {
	const map: number[] = [];
	for (const run of runs ? runs.split(",") : []) {
		const [from, n] = run.split("+").map(Number);
		for (let k = 0; k < (n ?? 0); k++) map.push((from ?? 0) + k);
	}
	return {
		at,
		...(runs ? { map } : {}),
		...(escapes ? { escapes: escapes.split(",").map(Number) } : {}),
	};
}
