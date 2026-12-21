// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { bestCpuRatio } from "../../../../../test/cpu";
import { spanOfRange } from "../../codeSpan";

/*
 * A selection in the Table view is read on every scroll frame while the
 * selection bar shows (SelectionBar's ofSelection). Its cost is the rows
 * selected, never the file's (CAR-510 review, I-2): reading a selection
 * of two rows at the bottom of a table 16x as long costs about the same.
 */

const COLUMNS = 8;
/** Rows per row group, as a diff's clusters split the rows. */
const GROUP = 50;

/** A Table view's file of `rows` lines, each `COLUMNS` values (DOM only). */
function tableOf(rows: number): HTMLElement {
	const section = document.createElement("section");
	section.setAttribute("data-path", "big.csv");
	section.setAttribute("data-renderer", "table");
	const table = document.createElement("table");
	section.append(table);
	let body: HTMLElement | null = null;
	for (let n = 1; n <= rows; n++) {
		if ((n - 1) % GROUP === 0) {
			body = document.createElement("tbody");
			table.append(body);
		}
		const tr = document.createElement("tr");
		tr.setAttribute("data-testid", "diff-line");
		tr.setAttribute("data-new-no", String(n));
		const td = document.createElement("td");
		const text = Array.from({ length: COLUMNS }, (_, u) => `c${u}`).join(",");
		for (let u = 0; u < COLUMNS; u++) {
			const value = document.createElement("span");
			value.setAttribute("data-csv-value", "");
			value.setAttribute("data-csv-at", String(u * 3));
			value.setAttribute("data-side", "RIGHT");
			value.setAttribute("data-hunk", "h0");
			value.setAttribute("data-len", String(text.length));
			const code = document.createElement("span");
			code.setAttribute("data-code", "");
			code.textContent = `c${u}`;
			value.append(code);
			td.append(value);
		}
		tr.append(td);
		body?.append(tr);
	}
	document.body.append(section);
	return section;
}

/**
 * From the first value of the last row of the second-to-last row group to
 * the second value of the first row of the last one: across row groups,
 * so the range's common ancestor is the table.
 */
function bottomRange(section: HTMLElement): Range {
	const rows = section.querySelectorAll("tr");
	const at = (r: number, u: number) =>
		rows[r]?.querySelectorAll("[data-code]")[u]?.firstChild as Node;
	const range = document.createRange();
	range.setStart(at(rows.length - GROUP - 1, 0), 1);
	range.setEnd(at(rows.length - GROUP, 1), 1);
	return range;
}

afterEach(() => {
	document.body.replaceChildren();
});

describe("a Table selection's cost", () => {
	it("is the rows selected, not the file's: 16x the rows reads about the same", () => {
		const small = bottomRange(tableOf(250));
		const large = bottomRange(tableOf(4000));
		const span = spanOfRange(large, "head");
		expect(span?.span).toMatchObject({
			startLine: 4000 - GROUP,
			line: 4001 - GROUP,
			startCol: 1,
			endCol: 4,
		});
		// A scan of every value (the review's I-2) read 16.6x here on the
		// devbox; the row walk reads 1.03x. The limit sits between them
		// with room for CI's noise (a ratio, not a time: CLAUDE.md).
		const { ratio } = bestCpuRatio(
			() => spanOfRange(large, "head"),
			() => spanOfRange(small, "head"),
		);
		expect(ratio).toBeLessThan(3);
	});
});
