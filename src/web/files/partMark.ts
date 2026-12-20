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
 * The box of a here run: its view and its controls, through `onMark` (the
 * change built here) only. The page's toggle would branch on the whole
 * run's state and un-cross a crossed line, so a body with a part and no
 * `onMark` draws no box (DiffBody).
 */
export function partMark(
	whole: ClusterView,
	owns: LineRanges,
	onMark: (changes: StateChange[]) => void,
): { cluster: ClusterView; marker: Marker } {
	return {
		cluster: partView(whole, owns),
		marker: {
			toggle: () => onMark([partChange(whole, owns, "toggle")]),
			crossOff: () => onMark([partChange(whole, owns, "crossOff")]),
		},
	};
}
