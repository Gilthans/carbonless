import type { DiffRow } from "../../../../shared/hunkPairs";
import type { DiffLine } from "../../../../shared/types";
import type { Partners } from "../../pairOrder";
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

/** A line's cells on its side, when the parse has that very line. */
function parsed(table: CsvTable, line: DiffLine, side: "old" | "new") {
	const n = side === "old" ? line.oldNo : line.newNo;
	const cells = n === undefined ? undefined : table[side].get(n);
	return cells && cells.text === line.text ? cells : undefined;
}

/**
 * Whether a removed and an added line whose keys differ are still one
 * record edited: at least half of the other cells of the columns both
 * sides have agree (none to compare: yes).
 */
function sameRecord(
	table: CsvTable,
	del: DiffLine,
	add: DiffLine,
	key: { old: number; new: number } | null,
): boolean {
	const o = parsed(table, del, "old");
	const n = parsed(table, add, "new");
	if (!o || !n) return true;
	let same = 0;
	let total = 0;
	for (const c of table.columns) {
		if (c.old === undefined || c.new === undefined) continue;
		if (key && c.old === key.old) continue;
		total++;
		if ((o.cells[c.old - o.col] ?? "") === (n.cells[c.new - n.col] ?? ""))
			same++;
	}
	return total === 0 || same * 2 >= total;
}

/**
 * A cluster run's rows for the Table view (CAR-437). A removed and an
 * added line share a row when they are the same record:
 * - first by the record's key (its value in the first column both sides
 *   share, each value once on each side of the block), so a removed row
 *   reads removed and an added one added, never two records compared
 *   because they sat at the same place;
 * - then, for the records the key leaves (a key that changed, or that
 *   repeats, or no key column), the view's own pair (`partners`, the
 *   hunk's: by place where its counts match, else by similarity) when
 *   neither line is taken: `Apple,3` → `Apples,3` is one row, while a
 *   record removed beside one the key matched isn't compared with an
 *   added record;
 * - a record's later lines (a quoted line break) pair only with the
 *   same later line of the record its first line paired with (or of the
 *   same unchanged first line), never with another record's.
 * Removed lines keep their order; an added line comes before the removed
 * line its record pairs with. Every line of the run is on exactly one
 * row. Null for a run this can't lay out (whitespace-only rows, which
 * side by side lays out its own way).
 */
export function keyedRows(
	rows: readonly DiffRow[],
	table: CsvTable,
	partners?: Partners,
): SideRow[] | null {
	if (rows.some((r) => r.kind === "ws")) return null;
	const key = keyColumn(table);
	const out: SideRow[] = [];
	let dels: DiffLine[] = [];
	let adds: DiffLine[] = [];
	let before: DiffLine | undefined;
	const flush = () => {
		if (dels.length === 0 && adds.length === 0) return;
		// Each line's record head: itself, or (a later line of a record) the
		// line it continues, within the block or the unchanged line above.
		const headsOf = (lines: DiffLine[], side: "old" | "new") => {
			const head = new Map<DiffLine, DiffLine | undefined>();
			const index = new Map<DiffLine, number>();
			let last: DiffLine | undefined = before;
			let count = 0;
			for (const l of lines) {
				const c = parsed(table, l, side);
				if (c?.cont) {
					const h = last && head.has(last) ? head.get(last) : last;
					head.set(l, h);
					count++;
					index.set(l, count);
				} else {
					head.set(l, l);
					count = 0;
					index.set(l, 0);
				}
				last = l;
			}
			return { head, index };
		};
		const d = headsOf(dels, "old");
		const a = headsOf(adds, "new");
		const firsts = (
			lines: DiffLine[],
			h: Map<DiffLine, DiffLine | undefined>,
		) => lines.filter((l) => h.get(l) === l);
		const delHeads = firsts(dels, d.head);
		const addHeads = firsts(adds, a.head);
		const partner = new Map<DiffLine, DiffLine>();
		const join = (x: DiffLine, y: DiffLine) => {
			partner.set(x, y);
			partner.set(y, x);
		};
		const keyOf = (l: DiffLine, side: "old" | "new") => {
			if (!key) return undefined;
			const c = parsed(table, l, side);
			return c && c.col === 0 && !c.cont
				? c.cells[side === "old" ? key.old : key.new]
				: undefined;
		};
		// By key: a value once among the block's removed heads and once
		// among its added ones.
		const counted = (lines: DiffLine[], side: "old" | "new") => {
			const n = new Map<string, number>();
			for (const l of lines) {
				const k = keyOf(l, side);
				if (k !== undefined) n.set(k, (n.get(k) ?? 0) + 1);
			}
			return n;
		};
		const dn = counted(delHeads, "old");
		const an = counted(addHeads, "new");
		const addBy = new Map<string, DiffLine>();
		for (const x of addHeads) {
			const k = keyOf(x, "new");
			if (k !== undefined && an.get(k) === 1) addBy.set(k, x);
		}
		for (const x of delHeads) {
			const k = keyOf(x, "old");
			if (k === undefined || dn.get(k) !== 1) continue;
			const y = addBy.get(k);
			if (y) join(x, y);
		}
		// What the key left (a key that changed or repeats, or no key
		// column): the view's own pairs (the hunk's: by place where the
		// counts match, else by similarity), when neither line is taken.
		// Two records whose (single) keys differ pair only when most of
		// their other cells agree: `Apple,3` → `Apples,3` is one record
		// edited, `A2,Notebook` → `A9,Stapler` one replaced by another.
		const freeAdd = new Set(addHeads.filter((x) => !partner.has(x)));
		for (const x of delHeads) {
			if (partner.has(x)) continue;
			const p = partners?.get(x);
			const y = Array.isArray(p) && p[0] === x ? p[1] : undefined;
			if (!y || !freeAdd.has(y)) continue;
			const kx = keyOf(x, "old");
			const ky = keyOf(y, "new");
			const keyed =
				kx !== undefined &&
				ky !== undefined &&
				kx !== ky &&
				dn.get(kx) === 1 &&
				an.get(ky) === 1;
			if (keyed && !sameRecord(table, x, y, key)) continue;
			join(x, y);
			freeAdd.delete(y);
		}
		// A record's later lines: with the same later line of its partner's
		// record (or of the same unchanged line above).
		const laterAdds = new Map<string, DiffLine>();
		const headId = new Map<DiffLine, number>();
		let ids = 0;
		const idOf = (h: DiffLine) => {
			let id = headId.get(h);
			if (id === undefined) {
				id = ids++;
				headId.set(h, id);
			}
			return id;
		};
		for (const y of adds) {
			const h = a.head.get(y);
			if (h === y || h === undefined) continue;
			laterAdds.set(`${idOf(h)}:${a.index.get(y)}`, y);
		}
		for (const x of dels) {
			const h = d.head.get(x);
			if (h === x || h === undefined) continue;
			// The head's partner: the paired added head, or the same
			// unchanged line above.
			const other = h === before ? h : partner.get(h);
			if (!other) continue;
			const y = laterAdds.get(`${idOf(other)}:${d.index.get(x)}`);
			if (y && !partner.has(y)) join(x, y);
		}
		const shown = new Set<DiffLine>();
		const addsBefore = (y: DiffLine) => {
			for (const z of adds) {
				if (z === y) break;
				if (!shown.has(z) && !partner.has(z)) {
					shown.add(z);
					out.push({ kind: "pair", add: z, ws: false });
				}
			}
		};
		for (const x of dels) {
			const y = partner.get(x);
			if (y && !shown.has(y)) {
				addsBefore(y);
				shown.add(y);
				out.push({ kind: "pair", del: x, add: y, ws: false });
			} else out.push({ kind: "pair", del: x, ws: false });
		}
		for (const y of adds)
			if (!shown.has(y)) out.push({ kind: "pair", add: y, ws: false });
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
			before = line;
		}
	}
	flush();
	return out;
}
