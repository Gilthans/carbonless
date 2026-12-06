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
		expect(shown(keyedRows(rows(lines), table))).toEqual([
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

	it("pairs lines with no key (a record's second line) by place", () => {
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

	it("leaves a key both sides repeat unpaired, each line its own row", () => {
		const t = buildTable(
			{ old: ["k,v", "x,1", "x,2"], new: ["k,v", "x,3", "x,4"] },
			",",
		);
		if (!t) throw new Error("no table");
		const out = keyedRows(
			rows([del(2, "x,1"), del(3, "x,2"), add(2, "x,3"), add(3, "x,4")]),
			t,
		);
		expect(shown(out)).toEqual(["x,1 | ", "x,2 | ", " | x,3", " | x,4"]);
	});

	it("lays out no run with whitespace-only rows (side by side's own way)", () => {
		const d = del(3, OLD[2] as string);
		expect(keyedRows([{ kind: "ws", del: d }], table)).toBeNull();
	});
});
