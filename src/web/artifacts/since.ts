import { useNavigate, useSearch } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";
import type { SessionInfo } from "../../shared/types";
import {
	type Comparison,
	type ComparisonBase,
	comparisonSearch,
	parseComparison,
	reviewTargetOf,
} from "../files/comparison";
import { usePageActive } from "../pageActive";

/**
 * The Review Artifacts tab's comparison (principle 9): Files' patch set
 * graph and its rule for the comparison base (the previous patch set by
 * default, `from=<n>` | `from=branch` in the address), on a target that
 * stays the review's snapshot (the session's: its latest patch set, or
 * the head before any), which is what the tab's artifacts resolve on.
 * The base on a patch set is the since view from it; on the branch, the
 * full view.
 */

export interface ArtifactsSearch {
	from?: number | "branch";
}

/** The tab's address: `from` only, as Files reads it. */
export function parseArtifactsSearch(
	raw: Record<string, unknown>,
): ArtifactsSearch {
	const n =
		typeof raw.from === "number"
			? raw.from
			: typeof raw.from === "string" && /^[1-9]\d{0,8}$/.test(raw.from)
				? Number(raw.from)
				: undefined;
	if (n !== undefined && Number.isSafeInteger(n) && n > 0) return { from: n };
	return raw.from === "branch" ? { from: "branch" } : {};
}

/** Why the target can't move on this tab (the graph's disabled reason). */
export const TARGET_FIXED =
	"The artifacts follow the review's snapshot: move the target on Files";

export interface ArtifactsComparison extends Comparison {
	/** The since view's patch set; null: the full view (or not known yet). */
	since: number | null;
}

export function useArtifactsComparison(
	session: SessionInfo | undefined,
): ArtifactsComparison {
	const raw = useSearch({ strict: false }) as Record<string, unknown>;
	const inAddress = parseArtifactsSearch(raw).from;
	const active = usePageActive();
	// The last base named (the page stays mounted behind other tabs, whose
	// addresses name none).
	const [kept, setKept] = useState(inAddress);
	useEffect(() => {
		if (active && inAddress !== undefined) setKept(inAddress);
	}, [active, inAddress]);
	const from = active && inAddress !== undefined ? inAddress : kept;
	const { viewing, base } = parseComparison(
		from === undefined ? {} : { from },
		session,
	);
	const patchsets = session?.patchsets.map((p) => p.number) ?? [];
	const navigate = useNavigate();
	const go = useCallback(
		(next: number | "branch" | undefined) => {
			setKept(next);
			void navigate({
				to: ".",
				search: (prev: Record<string, unknown>) => {
					const { from: _from, ...rest } = prev;
					return next === undefined ? rest : { ...rest, from: next };
				},
				replace: true,
				resetScroll: false,
			});
		},
		[navigate],
	);
	const setBase = (b: ComparisonBase) => {
		if (!viewing) return;
		go(comparisonSearch(viewing, b, patchsets).from);
	};
	return {
		viewing,
		base,
		target: reviewTargetOf(viewing, session),
		patchsets,
		baseChosen: from !== undefined,
		// The target stays: only the base moves here (TARGET_FIXED).
		setViewing: () => {},
		setBase,
		set: (_v, b) => setBase(b),
		since: viewing && base.kind === "patchset" ? base.number : null,
	};
}
