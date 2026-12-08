/**
 * The comparison Used in searches (CAR-382): the one Files changed shows
 * (its revision, files, since view and gone files), published by the page
 * while it is mounted (kept mounted once visited, also while another page
 * shows). While the page has no answer for its comparison (a move, a
 * patch set loading), the source is pending: never another comparison's
 * list in its place. Before Files changed was ever opened: the comparison
 * it opens on (`parseComparison` with nothing in the address: with two or
 * more patch sets, the since view of the previous one), which is also
 * where a row's link lands then.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useSyncExternalStore,
} from "react";
import type { FileView } from "../../../shared/types";
import {
	type RereviewTo,
	rereviewError,
	rereviewQuery,
	reviewQuery,
	sessionQuery,
} from "../../api";
import { parseComparison, reviewTargetOf } from "../../files/comparison";
import { treeOrder } from "../../files/fileOrder";
import { goneFiles, goneFileView } from "../../files/since";

interface UsedInSource {
	status: "ready";
	revision: string;
	/** The tree's files in its order, then the since view's gone files. */
	files: readonly FileView[];
	/** The since view's gone files' indexes. */
	gone: ReadonlySet<number>;
	/** The since view's patch set: its interdiff's lines, not the full diff's. */
	from?: number;
	/**
	 * A hunks request answered 409: read the review again (the page moves
	 * to the new revision); resolves with the revision read.
	 */
	onStale: () => Promise<string | undefined>;
}

export type UsedInSourceState =
	| UsedInSource
	/** The comparison isn't known yet (nothing searched, nothing final). */
	| { status: "pending" }
	/** The review couldn't be read: nothing can be searched. */
	| { status: "error" };

const PENDING = { status: "pending" } as const;
const ERROR = { status: "error" } as const;
const NO_GONE: ReadonlySet<number> = new Set();

/** Files changed's published source: null while the page isn't mounted. */
let published: UsedInSourceState | null = null;
const listeners = new Set<() => void>();
const set = (next: UsedInSourceState | null) => {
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

/** A comparison's files by what the search reads of them (not their marks). */
const filesSig = (files: readonly FileView[]) =>
	files
		.map(
			(f) =>
				`${f.index}\t${f.path}\t${f.binary ? 1 : 0}${f.submodule ? 1 : 0}\t${f.clusters.length}`,
		)
		.join("\n");

/**
 * The files to search: the tree's in its order, then the gone ones. Kept
 * while what the search reads of them is the same: a mark (a new files
 * array, the same files) searches nothing again.
 */
function useSearchFiles(
	files: readonly FileView[] | undefined,
	gone: readonly FileView[],
): { files: readonly FileView[]; gone: ReadonlySet<number> } | undefined {
	const kept = useRef<{
		sig: string;
		value: { files: readonly FileView[]; gone: ReadonlySet<number> };
	} | null>(null);
	return useMemo(() => {
		if (!files) return undefined;
		const sig = `${filesSig(files)}\0${filesSig(gone)}`;
		if (kept.current?.sig === sig) return kept.current.value;
		const value = {
			files:
				gone.length > 0 ? [...treeOrder(files), ...gone] : treeOrder(files),
			gone: gone.length > 0 ? new Set(gone.map((f) => f.index)) : NO_GONE,
		};
		kept.current = { sig, value };
		return value;
	}, [files, gone]);
}

const NO_FILES: readonly FileView[] = [];

/** Files changed's comparison, for Used in (FilesPage, for as long as it is mounted). */
export function usePublishUsedInSource(source: {
	revision: string | undefined;
	files: readonly FileView[] | undefined;
	/** The since view's gone files (goneFileView). */
	gone: readonly FileView[];
	from: number | undefined;
	onStale: () => Promise<string | undefined>;
}): void {
	const { revision, from, onStale } = source;
	const search = useSearchFiles(
		revision === undefined ? undefined : source.files,
		source.gone,
	);
	const mounted = useRef(false);
	useEffect(() => {
		mounted.current = true;
		if (published === null) set(PENDING);
		return () => {
			mounted.current = false;
			set(null);
		};
	}, []);
	useEffect(() => {
		if (revision === undefined || !search) {
			set(PENDING);
			return;
		}
		const mine: UsedInSource = {
			status: "ready",
			revision,
			files: search.files,
			gone: search.gone,
			from,
			onStale,
		};
		set(mine);
		return () => {
			if (mounted.current && published === mine) set(PENDING);
		};
	}, [revision, search, from, onStale]);
}

/**
 * The comparison Files changed opens on, from the session and the review
 * (useComparison and useSince with nothing in the address); read only
 * while no Files page is mounted.
 */
function useDefaultSource(on: boolean): UsedInSourceState {
	const client = useQueryClient();
	// The session and the review as the app read them (never asked here).
	const session = useQuery({ ...sessionQuery, enabled: false });
	const { viewing, base } = parseComparison({}, session.data);
	const target = reviewTargetOf(viewing, session.data);
	const review = useQuery({ ...reviewQuery(target), enabled: false });
	// The since view's patch set, as the page gives Find (useSince's `since`).
	const from = base.kind === "patchset" ? base.number : undefined;
	const to: RereviewTo | null =
		viewing === null
			? null
			: viewing.kind === "head"
				? { head: viewing.oid }
				: { patchset: viewing.number };
	const asked =
		from !== undefined &&
		to !== null &&
		!("patchset" in to && to.patchset <= from);
	const rereview = useQuery({
		...rereviewQuery(from ?? 1, to ?? { patchset: 1 }),
		enabled: on && asked,
	});
	// A failure stays a failure while it is asked again (CAR-504).
	const failed =
		rereviewError(from ?? 1, to ?? { patchset: 1 }, rereview) !== null;
	const answer =
		asked && rereview.data && !("pending" in rereview.data)
			? rereview.data
			: null;
	const gone = useMemo(
		() =>
			answer && review.data
				? goneFiles(answer, review.data).map(goneFileView)
				: NO_FILES,
		[answer, review.data],
	);
	const search = useSearchFiles(review.data?.files, gone);
	const targetKey = JSON.stringify(target);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the target by value.
	const onStale = useCallback(async () => {
		const read = await client.fetchQuery({
			...reviewQuery(target),
			staleTime: 0,
		});
		return read.revision;
	}, [client, targetKey]);
	return useMemo((): UsedInSourceState => {
		if (session.isError || review.isError) return ERROR;
		// The comparison is the session's to say (the default base may be
		// a patch set): nothing before it.
		if (!session.data || !review.data || !search) return PENDING;
		// The since view's gone files come with its answer: nothing final
		// before it (a failed answer: on without them, as the page shows).
		if (asked && !answer && !failed) return PENDING;
		return {
			status: "ready",
			revision: review.data.revision,
			files: search.files,
			gone: search.gone,
			from,
			onStale,
		};
	}, [
		session.isError,
		session.data,
		review.isError,
		review.data,
		search,
		asked,
		answer,
		failed,
		from,
		onStale,
	]);
}

/** The comparison to search (its files in the tree's order), pending or failed. */
export function useUsedInSource(): UsedInSourceState {
	const page = useSyncExternalStore(subscribe, get, get);
	const fallback = useDefaultSource(page === null);
	return page ?? fallback;
}
