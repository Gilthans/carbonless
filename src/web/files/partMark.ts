import { type LineRanges, subtract, union } from "../../shared/lineRanges";
import { changeFor, marksOf, partlyCrossed } from "../../shared/pieces";
import type { ClusterView, StateChange } from "../../shared/types";
import { pieceView } from "../chapters/model";
import type { Marker } from "./pieceMark";

/**
 * A card that shows a part (CAR-537): a "here" run's box (partRuns.ts).
 * It shows the state of its own lines alone (the model's pieceView:
 * viewOfLines on the marks within `owns`), never the cluster's nor
 * pieceState of the whole run, and marks those lines alone: the rest of
 * the cluster, another chapter's, keeps its marks.
 */
function partView(whole: ClusterView, owns: LineRanges): ClusterView {
	return pieceView(whole, owns);
}

/**
 * The box's change, branched on its own lines' state first (as
 * layoutChanges is): unreviewed → every own line reviewed (or, partly
 * crossed off, the rest crossed off); ticked → its reviewed lines
 * unticked, a crossed line staying crossed; crossed off → unmarked. The
 * cross-off: crossed off → uncrossed, else every own line crossed off.
 */
function partChange(
	whole: ClusterView,
	owns: LineRanges,
	action: "toggle" | "crossOff",
): StateChange {
	const state = partView(whole, owns);
	const { reviewed, crossed } = marksOf(whole);
	if (action === "crossOff") {
		return state.state === "crossed-off"
			? changeFor(whole, reviewed, subtract(crossed, owns))
			: changeFor(whole, subtract(reviewed, owns), union(crossed, owns));
	}
	if (state.state === "unreviewed") {
		return partlyCrossed(state)
			? changeFor(whole, subtract(reviewed, owns), union(crossed, owns))
			: changeFor(whole, union(reviewed, owns), subtract(crossed, owns));
	}
	if (state.state === "crossed-off") {
		return changeFor(whole, subtract(reviewed, owns), subtract(crossed, owns));
	}
	return changeFor(whole, subtract(reviewed, owns), crossed);
}

/**
 * The box of a here run: its view and its controls. Through `onMark` (the
 * change built here); without it, the page's toggle with the run's lines
 * as a piece (toggleChange, crossOffChange).
 */
export function partMark(
	whole: ClusterView,
	owns: LineRanges,
	ctx: {
		onMark?: (changes: StateChange[]) => void;
		onToggle: (cluster: ClusterView, piece?: LineRanges) => void;
		onCrossOff: (cluster: ClusterView, piece?: LineRanges) => void;
	},
): { cluster: ClusterView; marker: Marker } {
	const { onMark } = ctx;
	return {
		cluster: partView(whole, owns),
		marker: onMark
			? {
					toggle: () => onMark([partChange(whole, owns, "toggle")]),
					crossOff: () => onMark([partChange(whole, owns, "crossOff")]),
				}
			: {
					toggle: () => ctx.onToggle(whole, owns),
					crossOff: () => ctx.onCrossOff(whole, owns),
				},
	};
}
