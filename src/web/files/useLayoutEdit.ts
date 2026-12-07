import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useCallback, useState, useSyncExternalStore } from "react";
import { type LayoutRow, orderedRows, rowKey } from "../../shared/displayOrder";
import type { LayoutEdit } from "../../shared/layout";
import type { DiffSide, FileView, ReviewView } from "../../shared/types";
import {
	ApiError,
	postLayout,
	REVIEW_KEY,
	reviewQuery,
	sessionQuery,
} from "../api";
import { reloadStale } from "./useSetStates";

/**
 * The reviewer's cluster layout edits (CAR-240, behind the Advanced
 * setting): split at the picked lines (which also merges the clusters
 * they span), reset a file.
 * An edit changes no mark (spec "Marks"): until the answer comes the old
 * clusters stay on screen, the button that sent it spins, and the answer's
 * review replaces them.
 */

/** A layout edit the server refused, as the toast says it (LayoutToast). */
let refusal: { text: string; n: number } | null = null;
const listeners = new Set<() => void>();
const setRefusal = (text: string | null) => {
	refusal = text === null ? null : { text, n: (refusal?.n ?? 0) + 1 };
	for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
	listeners.add(l);
	return () => {
		listeners.delete(l);
	};
};
const getRefusal = () => refusal;

/** The last refused layout edit's reason (null: none, or dismissed). */
export const useLayoutRefusal = () =>
	useSyncExternalStore(subscribe, getRefusal, getRefusal);

/** Puts the refusal toast away. */
export const dismissLayoutRefusal = () => setRefusal(null);

/**
 * What hangs on a layout besides the review: the patch-set list (an edit
 * on an unstarted head starts its patch set), the engine's answers and the
 * since view's hunks (their pieces are cut at the layout; the full diff's
 * hunks have no layout in them and are kept).
 */
export function layoutMoved(client: QueryClient): void {
	void client.invalidateQueries({ queryKey: sessionQuery.queryKey });
	void client.invalidateQueries({ queryKey: ["rereview"] });
	void client.invalidateQueries({
		predicate: (q) => q.queryKey[0] === "hunks" && q.queryKey[3] != null,
	});
}

/** The reason in a 400's body (POST /review/layout), else the error's message. */
function reasonOf(error: unknown): string {
	if (error instanceof ApiError) {
		const reason = (error.body as { reason?: unknown } | undefined)?.reason;
		if (typeof reason === "string" && reason !== "") return reason;
	}
	return error instanceof Error ? error.message : String(error);
}

/**
 * Sends layout edits for file `path` on the review's `revision`. `run`
 * resolves once the answer is in: the review query takes the answer's
 * view; a 409 (the snapshot moved) reloads the review (reloadStale); a
 * refusal shows its reason in the toast. `pending` is the op on its way.
 */
export function useLayoutEdit(
	revision: string,
	path: string,
): {
	run(edit: LayoutEdit): Promise<void>;
	pending: LayoutEdit["op"] | null;
} {
	const client = useQueryClient();
	const [sending, setSending] = useState<LayoutEdit | null>(null);
	const run = useCallback(
		async (edit: LayoutEdit) => {
			setSending(edit);
			try {
				const view = await postLayout(revision, path, edit);
				await client.cancelQueries({ queryKey: REVIEW_KEY });
				client.setQueryData(reviewQuery().queryKey, view);
				client.setQueriesData<ReviewView>(
					{
						queryKey: REVIEW_KEY,
						predicate: (q) =>
							(q.state.data as ReviewView | undefined)?.revision ===
							view.revision,
					},
					view,
				);
				setRefusal(null);
				layoutMoved(client);
			} catch (error) {
				if (error instanceof ApiError && error.status === 409) {
					reloadStale(client);
				} else {
					setRefusal(reasonOf(error));
				}
			} finally {
				setSending(null);
			}
		},
		[client, revision, path],
	);
	return { run, pending: sending?.op ?? null };
}

/** A picked line: its side and number, and in the since view its base line. */
export interface SplitLine {
	side: DiffSide;
	line: number;
	/** The since view's removed line: its line in the base, null when none. */
	base?: number | null | "unknown";
}

/** A picked line's layout row, or null when it names none. */
function rowOf(l: SplitLine, since: boolean): LayoutRow | null {
	if (l.side === "RIGHT") return ["n", l.line];
	if (!since) return ["o", l.line];
	return typeof l.base === "number" ? ["o", l.base] : null;
}

/**
 * Split cluster's edit for the picked or selected lines (CAR-240): the
 * changed rows they name, which the split makes exactly one cluster
 * (owner, 2026-12-07: "The scissors should cut what I ask exactly").
 * Context lines name no changed row and are left out. The since view
 * names a removed line by its base line (`base`), and skips one with none
 * (a line only the compared patch set had is no row of this snapshot).
 * `table`, side by side: the table's rows top down (rowsPicked), so the
 * split takes every changed line of the rows the pick covers, and a side
 * none of them has splits where the table showed it (`before`: the last
 * line of each side on the rows above). `has`: whether a line goes in the
 * new cluster. Null when the pick names no changed row.
 */
export function splitEdit(
	file: Pick<FileView, "clusters">,
	lines: readonly SplitLine[],
	since: boolean,
	table?: readonly (readonly SplitLine[])[],
): {
	edit: LayoutEdit & { op: "split" };
	has: (l: SplitLine) => boolean;
} | null {
	const changed = new Set(orderedRows(file.clusters).rows.map(rowKey));
	const rowsOf = (list: readonly SplitLine[]): LayoutRow[] =>
		list.flatMap((l) => {
			const row = rowOf(l, since);
			return row && changed.has(rowKey(row)) ? [row] : [];
		});
	const picked = table ? rowsPicked(table, lines) : lines;
	const rows = rowsOf(picked);
	if (rows.length === 0) return null;
	const mine = new Set(rows.map(rowKey));
	const has = (l: SplitLine) => {
		const row = rowOf(l, since);
		return row !== null && mine.has(rowKey(row));
	};
	if (!table) return { edit: { op: "split", rows }, has };
	const first = table.findIndex((row) => row.some(has));
	const above = rowsOf(table.slice(0, Math.max(first, 0)).flat());
	const before = (["o", "n"] as const).flatMap((side) => {
		const last = above.filter((r) => r[0] === side).at(-1);
		return last ? [last] : [];
	});
	return { edit: { op: "split", rows, before }, has };
}

/**
 * Side by side (owner, 2026-12-06: "split by the rows you see"): the
 * changed lines on every row from the first row holding a picked line to
 * the last, both columns. `rows`: the table's rows top down, each its
 * changed lines (a pair's two, a one-sided row's one; context rows none).
 * Lines picked on no row (not drawn) are kept as they are.
 */
export function rowsPicked(
	rows: readonly (readonly SplitLine[])[],
	picked: readonly SplitLine[],
): SplitLine[] {
	const key = (l: SplitLine) => `${l.side}:${l.line}`;
	const want = new Set(picked.map(key));
	const hit = (row: readonly SplitLine[]) => row.some((l) => want.has(key(l)));
	const first = rows.findIndex(hit);
	if (first < 0) return [...picked];
	const last = rows.length - 1 - [...rows].reverse().findIndex(hit);
	const out = rows.slice(first, last + 1).flat();
	const seen = new Set(out.map(key));
	return [...out, ...picked.filter((l) => !seen.has(key(l)))];
}
