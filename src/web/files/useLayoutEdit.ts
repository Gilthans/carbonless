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
 * setting): split at the picked lines, merge two clusters, reset a file.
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
	/** The edit on its way (which divider spins), null when none. */
	sending: LayoutEdit | null;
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
	return { run, pending: sending?.op ?? null, sending };
}

/** A picked line: its side and number, and in the since view its base line. */
export interface SplitLine {
	side: DiffSide;
	line: number;
	/** The since view's removed line: its line in the base, null when none. */
	base?: number | null | "unknown";
}

/**
 * The picked or selected span's first and last changed rows in canonical
 * order (the file's display order, orderedRows); null without one. Context
 * lines name no changed row and are left out. The since view names a
 * removed line by its base line (`base`), and skips one with none (a line
 * only the compared patch set had is no row of this snapshot).
 */
export function splitRows(
	file: Pick<FileView, "clusters">,
	lines: readonly SplitLine[],
	since: boolean,
): { from: LayoutRow; to: LayoutRow } | null {
	const o = orderedRows(file.clusters);
	const at = new Map<string, number>();
	o.rows.forEach((r, i) => {
		at.set(rowKey(r), i);
	});
	let lo = Number.POSITIVE_INFINITY;
	let hi = -1;
	for (const l of lines) {
		let row: LayoutRow;
		if (l.side === "RIGHT") row = ["n", l.line];
		else if (!since) row = ["o", l.line];
		else if (typeof l.base === "number") row = ["o", l.base];
		else continue;
		const i = at.get(rowKey(row));
		if (i === undefined) continue;
		lo = Math.min(lo, i);
		hi = Math.max(hi, i);
	}
	if (hi < 0) return null;
	return { from: o.rows[lo] as LayoutRow, to: o.rows[hi] as LayoutRow };
}
