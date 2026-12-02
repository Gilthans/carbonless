/**
 * Used in's search (CAR-382): an entry's places in the comparison on
 * screen, found as the files' hunks arrive. Runs only while something
 * shows it (an entry pane, a card): the hunks prefetch (Find in PR's,
 * into the same cache the diff reads) starts then, and stops with it.
 */
import {
	type QueryObserverResult,
	useQueries,
	useQueryClient,
} from "@tanstack/react-query";
import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import type { DiffLine, FileHunks, FileView } from "../../../shared/types";
import { contextQuery, hunksQuery } from "../../api";
import { contextRanges, rangesKeyOf } from "../../files/contextRanges";
import {
	acquirePrefetcher,
	type HunksPrefetcher,
	type PrefetchSnapshot,
	prefetchOrder,
} from "../../files/find/hunksPrefetch";
import { useGlossaryIndex } from "../useGlossaryIndex";
import { useUsedInSource } from "./source";
import { lineMatcher, type UsedInFile, usedInPlaces } from "./usedInPlaces";

export interface UsedIn {
	/** The places found so far, by file in the tree's order. */
	files: readonly UsedInFile[];
	/**
	 * Every file searched (none pending): only then do counts, "Not in
	 * this diff" or a card's count show (principle 8).
	 */
	done: boolean;
	/** Files that couldn't be searched (their hunks or context failed). */
	failed: number;
	/** The review itself couldn't be read: nothing can be searched (never "Searching…" forever). */
	error: boolean;
	retry: () => void;
	/** The comparison is the since view (its patch set). */
	from?: number;
}

const NO_FILES: readonly UsedInFile[] = [];
const NO_LINES: readonly DiffLine[] = [];
const NO_SOURCE_FILES: readonly FileView[] = [];
const IDLE: PrefetchSnapshot = { pending: 0, failed: [] };
const noSubscribe = () => () => {};

const hunksData = (results: QueryObserverResult<FileHunks>[]) => ({
	data: results.map((r) => r.data),
	failed: results.map((r) => r.status === "error" && r.data === undefined),
});
const contextData = (results: QueryObserverResult<DiffLine[]>[]) => ({
	data: results.map((r) => r.data),
	waiting: results.map((r) => r.status === "pending"),
	failed: results.map((r) => r.status === "error" && r.data === undefined),
});

/** Files with lines to search (binary files and submodules have none). */
const searchable = (f: FileView) => !f.binary && !f.submodule;

/**
 * The entry's places. `on`: something shows them (else nothing is
 * fetched or searched). Memoized per entry, glossary and revision: a
 * render that changes none of them (nor the hunks loaded) searches nothing.
 */
export function useUsedIn(entry: string, on: boolean): UsedIn {
	const state = useUsedInSource();
	const source = state.status === "ready" ? state : undefined;
	const index = useGlossaryIndex();
	const client = useQueryClient();
	const active = on && source !== undefined;
	const revision = source?.revision;
	const from = source?.from;
	const files = source?.files ?? NO_SOURCE_FILES;
	const gone = source?.gone;
	const onStale = useRef(source?.onStale);
	onStale.current = source?.onStale;

	const hunks = useQueries({
		queries:
			active && revision !== undefined
				? files.map((f) => ({
						...hunksQuery(revision, f.index, from),
						enabled: false,
					}))
				: [],
		combine: hunksData,
	});
	const allRanges = contextRanges.useAll(rangesKeyOf(revision ?? "", from));
	const ranges = useMemo(
		() =>
			active
				? files.flatMap((f) =>
						(allRanges.get(f.index) ?? []).map(([a, b]) => ({
							index: f.index,
							from: a,
							to: b,
						})),
					)
				: [],
		[active, files, allRanges],
	);
	const context = useQueries({
		queries: ranges.map((r) => ({
			...contextQuery(revision ?? "", r.index, r.from, r.to, from),
			enabled: false,
		})),
		combine: contextData,
	});

	// The prefetch, for this revision and comparison, while shown.
	const filesRef = useRef(files);
	filesRef.current = files;
	const [started, setStarted] = useState<{
		p: HunksPrefetcher;
		key: string;
	} | null>(null);
	const key = `${revision}\0${from}`;
	const prefetcher = started?.key === key ? started.p : null;
	useEffect(() => {
		if (!active || revision === undefined) return;
		// Shared with Find in PR and the other Used ins (acquirePrefetcher):
		// a file one asked for isn't asked again.
		const { p, release } = acquirePrefetcher(
			client,
			revision,
			from,
			async () => {
				const read = await onStale.current?.();
				return read !== undefined && read !== revision;
			},
		);
		setStarted({ p, key: `${revision}\0${from}` });
		p.queue(prefetchOrder(filesRef.current, null));
		return () => {
			release();
			setStarted(null);
		};
	}, [active, revision, from, client]);
	// Files arriving later for the same revision (none usually): queued too.
	useEffect(() => {
		prefetcher?.queue(prefetchOrder(files, null));
	}, [prefetcher, files]);
	const subscribe = useMemo(
		() =>
			prefetcher ? (f: () => void) => prefetcher.subscribe(f) : noSubscribe,
		[prefetcher],
	);
	const snapshot = useSyncExternalStore(subscribe, () =>
		prefetcher ? prefetcher.snapshot() : IDLE,
	);
	// Expanded ranges not loaded (dropped while nothing read them): fetched.
	useEffect(() => {
		if (!active || revision === undefined) return;
		ranges.forEach((r, i) => {
			if (!context.waiting[i]) return;
			const query = contextQuery(revision, r.index, r.from, r.to, from);
			if (client.getQueryState(query.queryKey)?.fetchStatus === "fetching")
				return;
			void client.prefetchQuery(query);
		});
	}, [active, revision, ranges, context, client, from]);

	const places = useMemo(() => {
		if (!active || !index) return NO_FILES;
		const hunksBy = new Map<number, FileHunks | undefined>();
		files.forEach((f, i) => {
			hunksBy.set(f.index, hunks.data[i]);
		});
		const contextBy = new Map<number, DiffLine[]>();
		ranges.forEach((r, i) => {
			const lines = context.data[i];
			if (!lines) return;
			contextBy.set(r.index, [...(contextBy.get(r.index) ?? []), ...lines]);
		});
		return usedInPlaces(
			files,
			(f) => hunksBy.get(f.index),
			(f) => contextBy.get(f.index) ?? NO_LINES,
			lineMatcher(index),
			entry,
			// The since view's lines are its hunks' only, numbered its way.
			from !== undefined,
			gone,
		);
	}, [
		active,
		index,
		files,
		hunks.data,
		ranges,
		context.data,
		entry,
		from,
		gone,
	]);

	// Failed: the prefetch's, a file's own failed request, a range's;
	// never a file whose hunks came since.
	const failedFiles = useMemo(() => {
		const all = new Set(snapshot.failed);
		files.forEach((f, i) => {
			if (hunks.failed[i]) all.add(f.index);
			if (hunks.data[i] !== undefined) all.delete(f.index);
		});
		ranges.forEach((r, i) => {
			if (context.failed[i]) all.add(r.index);
		});
		return all;
	}, [snapshot.failed, files, hunks, ranges, context.failed]);
	// Done: the glossary is in, and every searchable file has its hunks or
	// failed, and every expanded range is answered.
	const done =
		active &&
		index !== undefined &&
		prefetcher !== null &&
		files.every(
			(f, i) =>
				!searchable(f) ||
				hunks.data[i] !== undefined ||
				(failedFiles.has(f.index) && !prefetcher.has(f.index)),
		) &&
		!context.waiting.some(Boolean);

	const retry = useCallback(() => {
		if (!prefetcher || revision === undefined) return;
		prefetcher.retry();
		prefetcher.queue(
			files.filter((_, i) => hunks.failed[i]).map((f) => f.index),
		);
		ranges.forEach((r, i) => {
			if (context.failed[i])
				void client.prefetchQuery(
					contextQuery(revision, r.index, r.from, r.to, from),
				);
		});
	}, [
		prefetcher,
		revision,
		files,
		hunks.failed,
		ranges,
		context,
		client,
		from,
	]);

	return {
		files: places,
		done,
		failed: done ? failedFiles.size : 0,
		error: state.status === "error",
		retry,
		from,
	};
}
