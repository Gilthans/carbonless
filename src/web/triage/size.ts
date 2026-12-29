import type { FileSummary } from "../../shared/types";

/** How much a PR changes: its files and their lines, as Files changed counts them. */
export interface PrSize {
	files: number;
	additions: number;
	deletions: number;
}

export function prSize(files: readonly FileSummary[]): PrSize {
	const size: PrSize = { files: files.length, additions: 0, deletions: 0 };
	for (const f of files) {
		size.additions += f.additions;
		size.deletions += f.deletions;
	}
	return size;
}

/** "14 files +612 −95" (U+2212); "No files changed" for a PR with none. */
export const sizeText = ({ files, additions, deletions }: PrSize): string =>
	files === 0
		? "No files changed"
		: `${files} ${files === 1 ? "file" : "files"} +${additions} \u2212${deletions}`;
