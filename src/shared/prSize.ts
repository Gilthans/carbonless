import type { FileSummary } from "./types.js";

/** How much a PR changes: its files and their lines, as Files changed counts them. */
export interface PrSize {
	files: number;
	additions: number;
	deletions: number;
}

export function prSize(
	files: readonly Pick<FileSummary, "additions" | "deletions">[],
): PrSize {
	const size: PrSize = { files: files.length, additions: 0, deletions: 0 };
	for (const f of files) {
		size.additions += f.additions;
		size.deletions += f.deletions;
	}
	return size;
}
