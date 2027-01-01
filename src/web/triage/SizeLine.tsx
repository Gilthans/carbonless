import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { type PrSize, prSize } from "../../shared/prSize";
import { triageQuery } from "../api";
import { useReviewView } from "../files/useSetStates";
import { SkeletonBar } from "../Spinner";
import { sizeText } from "./size";

interface Size {
	size: PrSize | null;
	error: Error | null;
}

/** The size of the review shown, which Files changed opens; null until its files are in. */
export function useSize(): Size {
	const { review, data } = useReviewView();
	return { size: data ? prSize(data.files) : null, error: review.error };
}

/**
 * The size of the head the Overview speaks of: the triage's, which may be
 * past the review's patch set, or over another merge base; the review's own
 * where the triage gives none. Null until it is known which.
 */
export function useHeadSize(): Size {
	const shown = useSize();
	const { data, isPending } = useQuery({ ...triageQuery, enabled: false });
	if (isPending) return { size: null, error: null };
	return data?.size ? { size: data.size, error: null } : shown;
}

/** The size, its added and deleted lines in their colors; a bar until it is in. */
export function SizeLine({
	size,
	bar = "w-40",
}: {
	size: PrSize | null;
	/** The bar's width. */
	bar?: string;
}): ReactNode {
	if (!size) {
		return (
			<span aria-busy="true" className="inline-flex h-4 items-center">
				<span className="sr-only">Loading the size</span>
				<SkeletonBar className={bar} />
			</span>
		);
	}
	const text = sizeText(size);
	// Colored word by word: "+612" green, "−95" red.
	return (
		<span
			role="img"
			aria-label={text}
			className="font-mono text-xs break-words tabular-nums"
		>
			{text.split(/ (?=[+\u2212])/).map((part, i) => (
				<span key={part} className={["", "text-ok", "text-bad"][i]}>
					{i > 0 && " "}
					{part}
				</span>
			))}
		</span>
	);
}
