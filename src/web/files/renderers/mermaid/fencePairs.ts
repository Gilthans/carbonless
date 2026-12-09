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
 * as many of each; otherwise none there pairs (a fence added or removed
 * next to a changed one can't be told from it), and each draws alone:
 * an old one as deleted, a new one as added. A wrong guess is never
 * worse than "unpaired": nothing here hides a fence or calls a changed
 * one unchanged, since only identical text is ever `same`.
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
		if (olds.length === news.length) {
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

/** Whether any fence changed and has its old version to draw against. */
export const anyPaired = (items: readonly FenceItem[]): boolean =>
	items.some((f) => f.kind === "pair");
