import type { DiffRow } from "../../../../shared/hunkPairs";
import type { DiffLine } from "../../../../shared/types";
import type { SideRow } from "../../sideBySide";
import type { CsvTable } from "./csv";

/**
 * The column a record is known by on both sides (an id): the first the
 * two sides share, or none.
 */
function keyColumn(table: CsvTable): { old: number; new: number } | null {
	const col = table.columns.find(
		(c) =>
			(c.kind === "same" || c.kind === "renamed") &&
			c.old !== undefined &&
			c.new !== undefined,
	);
	return col?.old !== undefined && col.new !== undefined
		? { old: col.old, new: col.new }
		: null;
}

/** A line's key: its record's value in the key column, when the line starts a record the parse has. */
function keyOf(
	table: CsvTable,
	line: DiffLine,
	side: "old" | "new",
	at: number,
): string | undefined {
	const n = side === "old" ? line.oldNo : line.newNo;
	const cells = n === undefined ? undefined : table[side].get(n);
	if (!cells || cells.text !== line.text || cells.col !== 0 || cells.cont)
		return undefined;
	return cells.cells[at];
}

/**
 * A cluster run's rows for the Table view (CAR-437): a removed and an
 * added line share a row when they are the same record (the same value
 * in the key column, each value once on each side), so a removed row
 * reads removed and an added one added, never two records compared cell
 * by cell because they sat at the same place. The lines left over (no
 * key: a record's second line, or no column both sides share) pair by
 * place, as side by side pairs them. Removed lines keep their order; an
 * added line comes before the removed line its record follows. Every
 * line of the run is on exactly one row. Null for a run this can't lay
 * out (whitespace-only rows, which side by side lays out its own way).
 */
export function keyedRows(
	rows: readonly DiffRow[],
	table: CsvTable,
): SideRow[] | null {
	if (rows.some((r) => r.kind === "ws")) return null;
	const key = keyColumn(table);
	const out: SideRow[] = [];
	let dels: DiffLine[] = [];
	let adds: DiffLine[] = [];
	const flush = () => {
		if (dels.length === 0 && adds.length === 0) return;
		const count = (lines: DiffLine[], side: "old" | "new", at: number) => {
			const seen = new Map<string, number>();
			for (const l of lines) {
				const k = keyOf(table, l, side, at);
				if (k !== undefined) seen.set(k, (seen.get(k) ?? 0) + 1);
			}
			return seen;
		};
		const partner = new Map<DiffLine, DiffLine>();
		if (key) {
			const delKeys = count(dels, "old", key.old);
			const addKeys = count(adds, "new", key.new);
			const addBy = new Map<string, DiffLine>();
			for (const a of adds) {
				const k = keyOf(table, a, "new", key.new);
				if (k !== undefined && addKeys.get(k) === 1) addBy.set(k, a);
			}
			for (const d of dels) {
				const k = keyOf(table, d, "old", key.old);
				if (k === undefined || delKeys.get(k) !== 1) continue;
				const a = addBy.get(k);
				if (a) {
					partner.set(d, a);
					partner.set(a, d);
				}
			}
		}
		// What no key placed: lines without a key pair by place.
		const keyless = (lines: DiffLine[], side: "old" | "new", at?: number) =>
			lines.filter(
				(l) =>
					!partner.has(l) &&
					(at === undefined || keyOf(table, l, side, at) === undefined),
			);
		const freeDels = keyless(dels, "old", key?.old);
		const freeAdds = keyless(adds, "new", key?.new);
		freeDels.forEach((d, i) => {
			const a = freeAdds[i];
			if (a) {
				partner.set(d, a);
				partner.set(a, d);
			}
		});
		const shown = new Set<DiffLine>();
		const addsBefore = (a: DiffLine) => {
			for (const x of adds) {
				if (x === a) break;
				if (!shown.has(x) && !partner.has(x)) {
					shown.add(x);
					out.push({ kind: "pair", add: x, ws: false });
				}
			}
		};
		for (const d of dels) {
			const a = partner.get(d);
			if (a) {
				addsBefore(a);
				shown.add(a);
				out.push({ kind: "pair", del: d, add: a, ws: false });
			} else out.push({ kind: "pair", del: d, ws: false });
		}
		for (const a of adds)
			if (!shown.has(a)) out.push({ kind: "pair", add: a, ws: false });
		dels = [];
		adds = [];
	};
	for (const r of rows) {
		if (r.kind !== "line") continue;
		const line = r.line;
		if (line.kind === "del") dels.push(line);
		else if (line.kind === "add") adds.push(line);
		else {
			flush();
			out.push({ kind: "context", line });
		}
	}
	flush();
	return out;
}
