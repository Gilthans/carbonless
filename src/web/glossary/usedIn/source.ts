/**
 * The comparison Used in searches (CAR-382): the one Files changed shows
 * (its revision, files and since view), published by the page while it is
 * mounted (kept mounted once visited, also while another page shows).
 * Before Files changed was ever opened: the review's own full diff, the
 * comparison a link from the panel lands on.
 */
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { FileView } from "../../../shared/types";
import { reviewQuery } from "../../api";
import { treeOrder } from "../../files/fileOrder";

export interface UsedInSource {
	revision: string;
	/** The comparison's files (any order: Used in puts them in the tree's). */
	files: readonly FileView[];
	/** The since view's patch set: its interdiff's lines, not the full diff's. */
	from?: number;
	/**
	 * A hunks request answered 409: read the review again (the page moves
	 * to the new revision); resolves with the revision read.
	 */
	onStale?: () => Promise<string | undefined>;
}

let published: UsedInSource | null = null;
const listeners = new Set<() => void>();
const set = (next: UsedInSource | null) => {
	published = next;
	for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
	listeners.add(l);
	return () => {
		listeners.delete(l);
	};
};
const get = () => published;

/** Files changed's comparison, for Used in (FilesPage). */
export function usePublishUsedInSource(source: {
	revision: string | undefined;
	files: readonly FileView[] | undefined;
	from: number | undefined;
	onStale: () => Promise<string | undefined>;
}): void {
	const { revision, files, from, onStale } = source;
	useEffect(() => {
		if (revision === undefined || !files) return;
		const mine: UsedInSource = { revision, files, from, onStale };
		set(mine);
		return () => {
			if (published === mine) set(null);
		};
	}, [revision, files, from, onStale]);
}

/** Files in the tree's order, once per files array. */
const ordered = new WeakMap<readonly FileView[], FileView[]>();
const inTreeOrder = (files: readonly FileView[]): FileView[] => {
	let out = ordered.get(files);
	if (!out) {
		out = treeOrder(files as FileView[]);
		ordered.set(files, out);
	}
	return out;
};

/** The comparison to search, its files in the tree's order; undefined until known. */
export function useUsedInSource():
	| (UsedInSource & { files: readonly FileView[] })
	| undefined {
	const page = useSyncExternalStore(subscribe, get, get);
	const review = useQuery({ ...reviewQuery(), enabled: false }).data;
	return useMemo(() => {
		const source: UsedInSource | undefined =
			page ??
			(review ? { revision: review.revision, files: review.files } : undefined);
		return source && { ...source, files: inTreeOrder(source.files) };
	}, [page, review]);
}
