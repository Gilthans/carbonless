import type { PrSize } from "../../shared/prSize";

/** "14 files +612 −95" (U+2212); "No files changed" for a PR with none. */
export const sizeText = ({ files, additions, deletions }: PrSize): string =>
	files === 0
		? "No files changed"
		: `${files} ${files === 1 ? "file" : "files"} +${additions} \u2212${deletions}`;
