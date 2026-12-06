import DiffMatchPatch from "diff-match-patch";

/** One row of a two-version comparison: a line kept, removed or added. */
export interface DiffRow {
	kind: "same" | "del" | "add";
	text: string;
	/** Its number in the old text (same, del) and the new one (same, add). */
	old?: number;
	new?: number;
}

const splitLines = (text: string): string[] => {
	const lines = text.split("\n");
	if (lines.at(-1) === "") lines.pop();
	return lines;
};

/**
 * Two texts' line diff (diff-match-patch's line mode: each line one
 * character), every line of both shown: a version picker's comparison of
 * any two versions, read-only (marks are the shown pair's, by the server).
 */
export function lineDiff(oldText: string, newText: string): DiffRow[] {
	const dmp = new DiffMatchPatch();
	const { chars1, chars2, lineArray } = dmp.diff_linesToChars_(
		oldText,
		newText,
	);
	const diffs = dmp.diff_main(chars1, chars2, false);
	const rows: DiffRow[] = [];
	let o = 1;
	let n = 1;
	for (const [op, chars] of diffs) {
		// By code unit: each one is a line's index (never joined as a pair).
		let text = "";
		for (let i = 0; i < chars.length; i++) {
			text += lineArray[chars.charCodeAt(i)] ?? "";
		}
		for (const line of splitLines(text)) {
			if (op === 0) rows.push({ kind: "same", text: line, old: o++, new: n++ });
			else if (op === -1) rows.push({ kind: "del", text: line, old: o++ });
			else rows.push({ kind: "add", text: line, new: n++ });
		}
	}
	return rows;
}
