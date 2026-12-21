/**
 * A changed Markdown row's ```mermaid fences, old paired with new (CAR-511),
 * so a changed fence can draw as a `.mmd` file does (one merged diagram, or
 * before and after). The row is MarkdownView's: buildDoc's blocks that the
 * same review units touch, so the fences come from the blocks the change
 * is in, never from elsewhere in the file.
 *
 * Fences with the same text on both sides are unchanged and anchor the
 * pairing (a longest common subsequence, in order). Between two anchors,
 * an old fence pairs with a new one by position only when the gap holds
 * as many of each, and then only when the two are plausibly one diagram
 * edited (`sameDiagram`): a merged picture of two unrelated diagrams would
 * show one morphing into the other, its chance common nodes as unchanged.
 * Everything else draws alone: an old fence as deleted, a new one as
 * added. Unpaired is always the safe answer: nothing here hides a fence
 * or calls a changed one unchanged, since only identical text is `same`.
 */
export type FenceItem =
	| { kind: "same"; source: string }
	| { kind: "pair"; before: string; after: string }
	| { kind: "old"; source: string }
	| { kind: "new"; source: string };

/** Pairs a row's old fences with its new ones, in document order. */
export function fencePairs(
	old: readonly string[],
	nu: readonly string[],
): FenceItem[] {
	const n = old.length;
	const m = nu.length;
	// lcs[i][j]: the longest common run of old[i..] and nu[j..].
	const lcs = Array.from({ length: n + 1 }, () =>
		new Array<number>(m + 1).fill(0),
	);
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			const row = lcs[i] as number[];
			row[j] =
				old[i] === nu[j]
					? ((lcs[i + 1] as number[])[j + 1] as number) + 1
					: Math.max(
							(lcs[i + 1] as number[])[j] as number,
							row[j + 1] as number,
						);
		}
	}
	const out: FenceItem[] = [];
	const gap = (olds: readonly string[], news: readonly string[]) => {
		const paired =
			olds.length === news.length &&
			olds.every((before, k) => sameDiagram(before, news[k] as string));
		if (paired) {
			olds.forEach((before, k) => {
				out.push({ kind: "pair", before, after: news[k] as string });
			});
			return;
		}
		for (const source of olds) out.push({ kind: "old", source });
		for (const source of news) out.push({ kind: "new", source });
	};
	let i = 0;
	let j = 0;
	let gi = 0;
	let gj = 0;
	while (i < n && j < m) {
		if (old[i] === nu[j]) {
			gap(old.slice(gi, i), nu.slice(gj, j));
			out.push({ kind: "same", source: old[i] as string });
			i++;
			j++;
			gi = i;
			gj = j;
		} else if (
			((lcs[i + 1] as number[])[j] as number) >=
			((lcs[i] as number[])[j + 1] as number)
		) {
			i++;
		} else {
			j++;
		}
	}
	gap(old.slice(gi), nu.slice(gj));
	return out;
}

/** A diagram's type and the words of its body (node ids, labels, keywords). */
function shapeOf(source: string): { type: string; words: Set<string> } {
	const lines = source.split("\n");
	let i = 0;
	const skip = () => {
		while (i < lines.length) {
			const t = (lines[i] as string).trim();
			if (t === "" || t.startsWith("%%")) i++;
			else break;
		}
	};
	skip();
	// A front-matter block (`---` … `---`) before the type line.
	if ((lines[i] ?? "").trim() === "---") {
		i++;
		while (i < lines.length && (lines[i] as string).trim() !== "---") i++;
		i++;
		skip();
	}
	const first = (lines[i] ?? "").trim();
	const head = (first.split(/\s+/)[0] ?? "").toLowerCase();
	const type =
		head === "graph"
			? "flowchart"
			: head === "statediagram-v2"
				? "statediagram"
				: head;
	const words = new Set<string>();
	for (const line of lines.slice(i + 1)) {
		if (line.trim().startsWith("%%")) continue;
		for (const w of line.match(/[\p{L}\p{N}_]+/gu) ?? []) words.add(w);
	}
	return { type, words };
}

/**
 * Whether two fences are plausibly one diagram edited: the same type, and
 * at least half the words of the smaller body (and at least one) shared.
 * Words, not lines: renaming a node rewrites every line naming it (a
 * three-line flowchart with one step renamed keeps one line in three, but
 * most of its words), while two unrelated diagrams share few words beyond
 * a chance `Start` or `End`, under half of either. Half is the line where
 * more of the diagram stayed than changed.
 */
export function sameDiagram(before: string, after: string): boolean {
	const a = shapeOf(before);
	const b = shapeOf(after);
	if (a.type === "" || a.type !== b.type) return false;
	let shared = 0;
	for (const w of a.words) if (b.words.has(w)) shared++;
	return shared >= 1 && shared * 2 >= Math.min(a.words.size, b.words.size);
}

/** Whether any fence changed and has its old version to draw against. */
export const anyPaired = (items: readonly FenceItem[]): boolean =>
	items.some((f) => f.kind === "pair");
