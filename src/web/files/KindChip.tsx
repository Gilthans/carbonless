import { QuestionIcon } from "@primer/octicons-react";
import type { ClusterKind } from "../../shared/types";
import { Tooltip } from "../Tooltip";

/** A chip's colors by what happened to the cluster (the design tokens). */
type ChipKind = ClusterKind | "conflict" | "reverted" | "removed";

const TONE: Record<ChipKind, string> = {
	reworked: "border-warn text-warn",
	new: "border-warn text-warn",
	carried: "border-ok text-ok",
	gone: "border-bad text-bad",
	conflict: "border-bad text-bad",
	reverted: "border-bad text-bad",
	removed: "border-bad text-bad",
};

/** What each chip means, in its tooltip. */
function kindTip(
	kind: ChipKind,
	from?: number,
	rule?: "exact" | "rename",
): string {
	const ps = from === undefined ? "the compared patch set" : `PS${from}`;
	switch (kind) {
		case "reworked":
			return `Reviewed on ${ps}; the author changed it since`;
		case "new":
			return `Not in ${ps}`;
		case "carried":
			return `The same change as on ${ps}: your mark carried over${
				rule === "rename" ? " (the file was renamed)" : ""
			}`;
		case "gone":
			return `Reviewed on ${ps}; no longer in this snapshot`;
		case "conflict":
			return "git could not rebase this file, so all of it is new to read";
		case "reverted":
			return `Back to the base's version since ${ps}`;
		case "removed":
			return `Removed since ${ps}`;
	}
}

/**
 * What happened to a cluster, or a file, since the compared patch set:
 * "reworked", "new", "carried", "gone", "conflict" (a count of lines
 * before the word: "4 carried"; never a count of clusters, CAR-532). Icon-first: the color says it, the
 * tooltip explains it.
 */
export function KindChip(props: {
	kind: ChipKind;
	count?: number;
	from?: number;
	rule?: "exact" | "rename";
	className?: string;
	/** The tooltip, in place of the kind's own. */
	tip?: string;
	/** Its test id and data-kind, in place of the kind chip's own (a chip of lines). */
	testId?: string;
}) {
	const text =
		props.count === undefined ? props.kind : `${props.count} ${props.kind}`;
	return (
		<Tooltip content={props.tip ?? kindTip(props.kind, props.from, props.rule)}>
			{(trigger) => (
				<span
					{...trigger}
					data-testid={props.testId ?? "kind-chip"}
					data-kind={props.testId ?? props.kind}
					// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
					tabIndex={0}
					className={`inline-flex h-5 items-center rounded-full border px-2 font-sans text-[11px] leading-none whitespace-nowrap select-none focus-visible:outline-2 focus-visible:outline-accent ${TONE[props.kind]} ${props.className ?? ""}`}
				>
					{text}
				</span>
			)}
		</Tooltip>
	);
}

/** Why a read-only page's inconclusive chip doesn't mark. */
const INCONCLUSIVE_READ_ONLY = "Read-only: marks are locked here";

/**
 * Review artifacts' carried mark (CAR-438, owner 2026-12-07): yellow,
 * "Inconclusive review", counted unreviewed until the reviewer marks the
 * cluster again; a click marks it reviewed, as its box does. As a chip on
 * the cluster, where Files shows "carried"; 40px on touch.
 */
export function InconclusiveChip(props: {
	onReview: () => void;
	readOnly?: boolean;
	/** How many of the cluster's lines (none: the whole cluster). */
	lines?: number;
}) {
	return (
		<Tooltip
			content={
				props.readOnly
					? INCONCLUSIVE_READ_ONLY
					: "Carried from another version: click to mark reviewed"
			}
		>
			{(trigger) => (
				<button
					type="button"
					{...trigger}
					data-testid="kind-chip"
					data-kind="inconclusive"
					aria-label="Inconclusive review"
					aria-disabled={props.readOnly || undefined}
					onClick={() => {
						if (!props.readOnly) props.onReview();
					}}
					className="relative inline-flex h-5 items-center gap-1 rounded-full border border-warn px-2 font-sans text-[11px] leading-none whitespace-nowrap text-warn select-none hover:bg-warn/10 focus-visible:outline-2 focus-visible:outline-accent aria-disabled:cursor-not-allowed aria-disabled:hover:bg-transparent pointer-coarse:after:absolute pointer-coarse:after:-inset-x-1 pointer-coarse:after:-inset-y-3 pointer-coarse:after:content-['']"
				>
					<QuestionIcon size={12} aria-hidden />
					{props.lines === undefined
						? "inconclusive"
						: `${props.lines} inconclusive`}
				</button>
			)}
		</Tooltip>
	);
}
