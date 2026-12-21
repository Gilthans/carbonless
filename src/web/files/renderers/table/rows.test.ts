import { describe, expect, it } from "vitest";
import type { DiffRow } from "../../../../shared/hunkPairs";
import type { DiffLine } from "../../../../shared/types";
import { buildTable } from "./csv";
import { keyedRows } from "./rows";

const del = (oldNo: number, text: string): DiffLine => ({
	kind: "del",
	oldNo,
	text,
});
const add = (newNo: number, text: string): DiffLine => ({
	kind: "add",
	newNo,
	text,
});
const ctx = (oldNo: number, newNo: number, text: string): DiffLine => ({
	kind: "context",
	oldNo,
	newNo,
	text,
});
/** The hunk's pairs as the view has them: i-th removed with i-th added. */
const placePairs = (dels: DiffLine[], adds: DiffLine[]) => {
	const out = new Map<DiffLine, [DiffLine, DiffLine]>();
	dels.forEach((d, i) => {
		const a = adds[i];
		if (!a) return;
		out.set(d, [d, a]);
		out.set(a, [d, a]);
	});
	return out;
};
const rows = (lines: DiffLine[]): DiffRow[] =>
	lines.map((line) => ({ kind: "line", line }));
/** Each row as `old text | new text`. */
const shown = (out: ReturnType<typeof keyedRows>) =>
	(out ?? []).map((r) =>
		r.kind === "context"
			? `= ${r.line.text}`
			: `${r.del?.text ?? ""} | ${r.add?.text ?? ""}`,
	);

const OLD = ["token,light", "canvas,#fff", "band,#eee", "accent,#5b6"];
const NEW = ["token,light", "canvas,#fff", "accent,#4f5", "pending,#c98"];
const table = buildTable({ old: OLD, new: NEW }, ",");
if (!table) throw new Error("no table");

describe("keyedRows", () => {
	const lines = [
		ctx(1, 1, OLD[0] as string),
		ctx(2, 2, OLD[1] as string),
		del(3, OLD[2] as string),
		del(4, OLD[3] as string),
		add(3, NEW[2] as string),
		add(4, NEW[3] as string),
	];

	it("pairs a removed and an added line by their record's key, never by place", () => {
		// The view's own pairs are by place (band with the new accent, the
		// old accent with pending): the key wins, and what's left isn't
		// compared with another record.
		const partners = placePairs(lines.slice(2, 4), lines.slice(4));
		expect(shown(keyedRows(rows(lines), table, partners))).toEqual([
			"= token,light",
			"= canvas,#fff",
			"band,#eee | ",
			"accent,#5b6 | accent,#4f5",
			" | pending,#c98",
		]);
	});

	it("puts every line on exactly one row (principle 2)", () => {
		const out = keyedRows(rows(lines), table) ?? [];
		const seen = out.flatMap((r) =>
			r.kind === "context"
				? [r.line]
				: [r.del, r.add].filter((l) => l !== undefined),
		);
		expect(seen).toHaveLength(lines.length);
		expect(new Set(seen)).toEqual(new Set(lines));
	});

	it("pairs a record's later lines when its first line is the same unchanged line", () => {
		const t = buildTable(
			{ old: ["id,note", '1,"a', 'b"'], new: ["id,note", '1,"a', 'c"'] },
			",",
		);
		if (!t) throw new Error("no table");
		expect(
			shown(
				keyedRows(rows([ctx(2, 2, '1,"a'), del(3, 'b"'), add(3, 'c"')]), t),
			),
		).toEqual(['= 1,"a', 'b" | c"']);
	});

	it("a key that changed falls back to the view's pairing: Apple,3 → Apples,3 is one row", () => {
		const t = buildTable(
			{ old: ["fruit,qty", "Apple,3"], new: ["fruit,qty", "Apples,3"] },
			",",
		);
		if (!t) throw new Error("no table");
		const d = del(2, "Apple,3");
		const a = add(2, "Apples,3");
		expect(shown(keyedRows(rows([d, a]), t, placePairs([d], [a])))).toEqual([
			"Apple,3 | Apples,3",
		]);
	});

	it("a record replaced by another (keys and other cells differ) is a removed row and an added row, not one", () => {
		const t = buildTable(
			{
				old: ["sku,product,price", "A1,Lamp,24.00", "A2,Notebook,3.50"],
				new: ["sku,product,price", "A1,Lamp,24.00", "A9,Stapler,9.90"],
			},
			",",
		);
		if (!t) throw new Error("no table");
		const d = del(3, "A2,Notebook,3.50");
		const a = add(3, "A9,Stapler,9.90");
		expect(shown(keyedRows(rows([d, a]), t, placePairs([d], [a])))).toEqual([
			"A2,Notebook,3.50 | ",
			" | A9,Stapler,9.90",
		]);
		// A renamed sku with the rest kept is one record edited.
		const u = buildTable(
			{
				old: ["sku,product,price", "A2,Notebook,3.50"],
				new: ["sku,product,price", "B2,Notebook,3.50"],
			},
			",",
		);
		if (!u) throw new Error("no table");
		const d2 = del(2, "A2,Notebook,3.50");
		const a2 = add(2, "B2,Notebook,3.50");
		expect(shown(keyedRows(rows([d2, a2]), u, placePairs([d2], [a2])))).toEqual(
			["A2,Notebook,3.50 | B2,Notebook,3.50"],
		);
	});

	it("a key both sides repeat falls back to the view's pairing", () => {
		const t = buildTable(
			{ old: ["k,v", "x,1", "x,2"], new: ["k,v", "x,3", "x,4"] },
			",",
		);
		if (!t) throw new Error("no table");
		const ds = [del(2, "x,1"), del(3, "x,2")];
		const as = [add(2, "x,3"), add(3, "x,4")];
		expect(
			shown(keyedRows(rows([...ds, ...as]), t, placePairs(ds, as))),
		).toEqual(["x,1 | x,3", "x,2 | x,4"]);
	});

	it("takes the view's similarity pairs for what the key left; without them, nothing pairs", () => {
		const t = buildTable(
			// Other cells mostly agree (`w`): the same records, keys renamed.
			{
				old: ["k,v,w", "a,one,1", "b,two,2"],
				new: ["k,v,w", "B,two!,2", "A,one!,1"],
			},
			",",
		);
		if (!t) throw new Error("no table");
		const d1 = del(2, "a,one,1");
		const d2 = del(3, "b,two,2");
		const a1 = add(2, "B,two!,2");
		const a2 = add(3, "A,one!,1");
		const partners = new Map([
			[d1, [d1, a2] as [DiffLine, DiffLine]],
			[a2, [d1, a2] as [DiffLine, DiffLine]],
			[d2, [d2, a1] as [DiffLine, DiffLine]],
			[a1, [d2, a1] as [DiffLine, DiffLine]],
		]);
		expect(shown(keyedRows(rows([d1, d2, a1, a2]), t, partners))).toEqual([
			"a,one,1 | A,one!,1",
			"b,two,2 | B,two!,2",
		]);
		expect(shown(keyedRows(rows([d1, d2, a1, a2]), t))).toEqual([
			"a,one,1 | ",
			"b,two,2 | ",
			" | B,two!,2",
			" | A,one!,1",
		]);
	});

	it("a record's later line pairs only with its partner record's: never across records", () => {
		const t = buildTable(
			{ old: ["id,note", '2,"x', 'y"'], new: ["id,note", '3,"p', 'q"'] },
			",",
		);
		if (!t) throw new Error("no table");
		// 2 and 3: different keys and notes: different records, never
		// paired, and their second lines stay apart with them.
		const ds = [del(2, '2,"x'), del(3, 'y"')];
		const as = [add(2, '3,"p'), add(3, 'q"')];
		expect(
			shown(keyedRows(rows([...ds, ...as]), t, placePairs(ds, as))),
		).toEqual(['2,"x | ', 'y" | ', ' | 3,"p', ' | q"']);
		// The same note, its id changed: one record; its second line follows.
		const v = buildTable(
			{ old: ["id,note", '2,"x', 'y"'], new: ["id,note", '3,"x', 'z"'] },
			",",
		);
		if (!v) throw new Error("no table");
		const vds = [del(2, '2,"x'), del(3, 'y"')];
		const vas = [add(2, '3,"x'), add(3, 'z"')];
		expect(
			shown(keyedRows(rows([...vds, ...vas]), v, placePairs(vds, vas))),
		).toEqual(['2,"x | 3,"x', 'y" | z"']);
		// With their first lines paired elsewhere (by key), the later lines
		// stay apart: never a note compared with another record's.
		const u = buildTable(
			{
				old: ["id,note", '2,"x', 'y"', "3,k"],
				new: ["id,note", "2,z", '3,"p', 'q"'],
			},
			",",
		);
		if (!u) throw new Error("no table");
		const uds = [del(2, '2,"x'), del(3, 'y"'), del(4, "3,k")];
		const uas = [add(2, "2,z"), add(3, '3,"p'), add(4, 'q"')];
		const got = shown(
			keyedRows(rows([...uds, ...uas]), u, placePairs(uds, uas)),
		);
		expect(got).toContain('2,"x | 2,z');
		expect(got).toContain('3,k | 3,"p');
		expect(got).toContain('y" | ');
		expect(got).toContain(' | q"');
	});

	it("lays out no run with whitespace-only rows (side by side's own way)", () => {
		const d = del(3, OLD[2] as string);
		expect(keyedRows([{ kind: "ws", del: d }], table)).toBeNull();
	});
});

describe("keyedRows: every line on exactly one row (principle 2), over generated runs", () => {
	// A small seeded generator: duplicate, empty and changed keys, records
	// over two lines, reordered and empty runs.
	let seed = 7;
	const rand = (n: number) => {
		seed = (seed * 1103515245 + 12345) & 0x7fffffff;
		return seed % n;
	};
	const record = (): string[] => {
		const key = ["a", "b", "a", "", "c", "d"][rand(6)] as string;
		const value = ["1", "2", "x y", "z"][rand(4)] as string;
		return rand(4) === 0
			? [`${key},"${value}`, `more${rand(9)}"`]
			: [`${key},${value}`];
	};

	it.each(Array.from({ length: 200 }, (_, i) => i))("run %i", (i) => {
		const oldRecs = Array.from({ length: rand(5) }, record);
		const newRecs = Array.from({ length: rand(5) }, record);
		const oldLines = ["k,v", ...oldRecs.flat()];
		const newLines = ["k,v", ...newRecs.flat()];
		const t = buildTable({ old: oldLines, new: newLines }, ",");
		if (!t) throw new Error("no table");
		// One run: the header as context, every other line removed or added.
		const lines: DiffLine[] = [
			ctx(1, 1, "k,v"),
			...oldLines.slice(1).map((text, i) => del(i + 2, text)),
			...newLines.slice(1).map((text, i) => add(i + 2, text)),
		];
		// Half the runs with the view's pairs by place (they overlap the key's).
		const out =
			keyedRows(
				rows(lines),
				t,
				i % 2
					? placePairs(
							lines.filter((l) => l.kind === "del"),
							lines.filter((l) => l.kind === "add"),
						)
					: undefined,
			) ?? [];
		const seen: DiffLine[] = [];
		for (const r of out) {
			if (r.kind === "context") seen.push(r.line);
			else {
				if (r.del) {
					expect(r.del.kind).toBe("del");
					seen.push(r.del);
				}
				if (r.add) {
					expect(r.add.kind).toBe("add");
					seen.push(r.add);
				}
				expect(r.del ?? r.add).toBeDefined();
			}
		}
		expect(seen).toHaveLength(lines.length);
		expect(new Set(seen).size).toBe(lines.length);
		// Removed lines keep their order.
		const dels = seen.filter((l) => l.kind === "del");
		expect(dels.map((l) => l.oldNo)).toEqual(
			[...dels].map((l) => l.oldNo).sort((a, b) => (a ?? 0) - (b ?? 0)),
		);
	});
});
