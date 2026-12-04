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

/** One line's cells: its pieces of the record it is in. */
export interface LineCells {
	/** The line as the diff has it: the row shows cells only for this text. */
	text: string;
	/** The column its first cell is in (0 unless it continues a field). */
	col: number;
	/** Its cells' text, quotes taken off (a continued field's piece on this line). */
	cells: string[];
	/** It starts inside a quoted field (the rest of a field a line above opened). */
	cont: boolean;
}

/** One side of the file parsed: line `n`'s cells at `n`. */
export type SideCells = Map<number, LineCells>;

/**
 * Parses one side's lines (line `n` at index `n - 1`). Quotes follow RFC
 * 4180 in a `.csv`: a field starting with `"` runs to the next lone `"`
 * (`""` is a quote), commas and line breaks inside it; a quote elsewhere
 * is text, as is anything after a closing quote. A `.tsv` is quoted the same
 * way (Excel's and Sheets' exports quote a field holding a tab or a
 * line break). A UTF-8 BOM before the first line (Excel's "CSV UTF-8")
 * is not text: a quote after it still opens a field. A trailing `\r`
 * (CRLF) is the line's end, not its text. Null when a quoted field never
 * closes: the file isn't one the table can show.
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
		const line = i === 0 && text.startsWith("\uFEFF") ? text.slice(1) : text;
		const body = line.endsWith("\r") ? line.slice(0, -1) : line;
		const start = col;
		const cont = inQuote;
		const cells: string[] = [];
		let buf = "";
		// At a field's first character (a quote there opens a quoted field).
		let fresh = !inQuote;
		for (let j = 0; j < body.length; j++) {
			const ch = body[j] as string;
			if (inQuote) {
				if (ch === '"') {
					if (body[j + 1] === '"') {
						buf += '"';
						j++;
					} else inQuote = false;
				} else buf += ch;
				continue;
			}
			if (ch === delimiter) {
				cells.push(buf);
				buf = "";
				col++;
				fresh = true;
				continue;
			}
			if (ch === '"' && fresh) {
				inQuote = true;
				fresh = false;
				continue;
			}
			fresh = false;
			buf += ch;
		}
		cells.push(buf);
		// A record ends with its line unless a quoted field runs on.
		if (!inQuote) col = 0;
		out.set(i + 1, { text, col: start, cells, cont });
	}
	return inQuote ? null : out;
}

/** The whole table: both sides' cells, its header and its columns' widths. */
export interface CsvTable {
	old: SideCells;
	new: SideCells;
	/** The first record's fields (the new side's, else the old one's). */
	header: string[];
	/** Each column's width, in characters (a cell wider wraps). */
	widths: number[];
}

/**
 * A column's width bounds, in characters. At the diff's 12px monospace,
 * 4 characters and the cell's padding are over 40px: a changed cell is a
 * finger's target across too.
 */
export const MIN_WIDTH = 4;
const MAX_WIDTH = 40;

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

/**
 * Both sides' lines (old, new: a missing side empty) as a table, or null
 * when either side doesn't parse (the view then shows Text).
 */
export function buildTable(
	sides: { old: readonly string[]; new: readonly string[] },
	delimiter: "," | "\t",
): CsvTable | null {
	const old = parseSide(sides.old, delimiter);
	const nu = parseSide(sides.new, delimiter);
	if (!old || !nu) return null;
	const header = firstRecord(nu.size > 0 ? nu : old);
	const widths: number[] = [];
	const widen = (col: number, text: string) => {
		const longest = Math.max(...text.split("\n").map((t) => t.length));
		widths[col] = Math.min(
			MAX_WIDTH,
			Math.max(widths[col] ?? MIN_WIDTH, longest),
		);
	};
	for (const side of [old, nu])
		for (const line of side.values())
			line.cells.forEach((cell, i) => {
				widen(line.col + i, cell);
			});
	header.forEach((h, i) => {
		widen(i, h);
	});
	return {
		old,
		new: nu,
		header,
		widths: Array.from(widths, (w) => w ?? MIN_WIDTH),
	};
}

/**
 * A row's line as cells: its side's parse of that line, looked up by the
 * line's number on the side whose text it is (an added or context line on
 * the new side, a removed one on the old). Only when the text is the
 * line's own (never another line's cells for this row): else undefined,
 * and the row shows its text as Text does.
 */
export function cellsOf(
	table: CsvTable,
	line: { kind: string; oldNo?: number; newNo?: number; text: string },
): LineCells | undefined {
	const fresh =
		line.newNo === undefined ? undefined : table.new.get(line.newNo);
	const old = line.oldNo === undefined ? undefined : table.old.get(line.oldNo);
	const order = line.kind === "del" ? [old, fresh] : [fresh, old];
	return order.find((c) => c !== undefined && c.text === line.text);
}

/**
 * The columns of `mine` whose text differs from its partner's (`other`:
 * the line it pairs with, as the word marks pair them), each with the
 * partner's text there ("" where the partner has no such cell).
 */
export function changedCells(
	mine: LineCells,
	other: LineCells,
): Map<number, string> {
	const out = new Map<number, string>();
	mine.cells.forEach((cell, i) => {
		const col = mine.col + i;
		const j = col - other.col;
		const theirs = j >= 0 && j < other.cells.length ? other.cells[j] : "";
		if (theirs !== cell) out.set(col, theirs ?? "");
	});
	return out;
}

/**
 * Whether a paired line shows its change as cells: some cell of it
 * differs from its partner's. A change only in how cells are written
 * (quotes added or dropped, `a"b` re-quoted as `"a""b"`) parses to the
 * same cells: that row shows its text instead, with Text's word marks,
 * so the change is never invisible (principle 2).
 */
export function showsChange(mine: LineCells, other: LineCells): boolean {
	return mine.text === other.text || changedCells(mine, other).size > 0;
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
