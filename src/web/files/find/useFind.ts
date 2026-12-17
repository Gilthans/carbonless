import {
	type QueryObserverResult,
	useQueries,
	useQueryClient,
} from "@tanstack/react-query";
import {
	useCallback,
	useDeferredValue,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { isArtifactIndex } from "../../../shared/artifacts";
import type {
	DiffLine,
	DiffSide,
	FileHunks,
	FileView,
} from "../../../shared/types";
import { contextQuery, hunksQuery } from "../../api";
import type { FindMark } from "../../code/Invisibles";
import {
	ignoreWhitespace as ignoreWhitespaceSetting,
	matchCase as matchCaseSetting,
	sideBySide as sideBySideSetting,
} from "../../viewSettings";
import { contextRanges, rangesKeyOf } from "../contextRanges";
import type { DiffFind } from "../DiffBody";
import type { TreeFind } from "../FileTree";
import {
	type Caret,
	caretAfterOpen,
	caretAfterTyping,
	caretMove,
	countsByFile,
	findInPr,
	type Hit,
	type HitPos,
	hitIndex,
	keptCaret,
	type OpenedCard,
	samePos,
	shownHits,
	stepCaret,
} from "./findInPr";
import { type FindState, findState } from "./findState";
import {
	acquirePrefetcher,
	type HunksPrefetcher,
	type HunksRoute,
	type PrefetchSnapshot,
	prefetchOrder,
} from "./hunksPrefetch";
import { headerPathMarks, nameMarks, oldNameMarks } from "./pathMarks";

/** What Files changed needs from the search, for the files of `revision` in tree order. */
export interface Find {
	state: FindState;
	/** The hits the view shows (shownHits): what "n of N" counts and steps through. */
	hits: Hit[];
	/** The caret: a step's, while its hit still exists (keptCaret: moved when only hidden), else caretAfterTyping's (unshown). Null with no hits. */
	caret: Caret | null;
	count: { at: number; of: number } | null;
	/**
	 * On a chapter's page (`shows`), the hits All shows that the page
	 * doesn't (CAR-537): `count.of` plus this is All's count, always. 0
	 * elsewhere.
	 */
	elsewhere: number;
	searching: boolean;
	failed: number;
	retry: () => void;
	/**
	 * Moves the caret (stepCaret) and returns the hit stepped to, or null.
	 * `seen`: whether the reviewer already sees a hit (asked only about an
	 * unshown caret's): a seen one is passed over, as if a step showed it.
	 */
	step: (dir: 1 | -1, seen?: (hit: Hit) => boolean) => Hit | null;
	/**
	 * Leaving a chapter's page for All (CAR-537): the caret becomes the
	 * hit it is on, else All's first hit in the diff's files (an artifact's
	 * only when no other), shown, and stays there while All
	 * opens that hit's file. Returns that hit, or null with none at all.
	 */
	toAll: () => Hit | null;
	matchCase: boolean;
	setMatchCase: (on: boolean) => void;
	/** Per-file views, built once per hits/caret change. */
	tree: TreeFind;
	diffOf: (index: number) => DiffFind | undefined;
	pathOf: (index: number) => readonly FindMark[];
	/** Bumps a file's DiffFind.stepSeq (a line hit stepped to). */
	stepInto: (index: number) => void;
}

/**
 * The caret's state since typing: a step's caret, or (`opened`) the start
 * of a file the reviewer opened. `opens`: the file a step went into, which
 * the page is opening (that open keeps the caret).
 */
interface Stepped {
	key: string;
	caret: Caret | null;
	opened?: number;
	/** The opened card's place, on a chapter's page (`openPlace`). */
	openedAt?: number;
	/** The open a step makes (openKey's form). */
	opens?: string;
}

/** The card a caret's open names, on a chapter's page. */
const cardAt = (
	s: { openedAt?: number },
	rank: ((hit: HitPos) => number) | undefined,
): OpenedCard | undefined =>
	s.openedAt !== undefined && rank ? { place: s.openedAt, rank } : undefined;

const NO_HITS: Hit[] = [];
const NO_SEARCH = { all: NO_HITS, hits: NO_HITS, shown: NO_HITS, elsewhere: 0 };
const NO_MARKS: readonly FindMark[] = [];
const NO_LINES: readonly DiffLine[] = [];
const IDLE: PrefetchSnapshot = { pending: 0, failed: [] };
const noSubscribe = () => () => {};

/** Stable across renders while the results are (useQueries runs a stable combine only on change). */
const hunksData = (results: QueryObserverResult<FileHunks>[]) => ({
	data: results.map((r) => r.data),
	/** Some file's own request is out (the open file's diff asked): the prefetch skips it. */
	fetching: results.some((r) => r.fetchStatus === "fetching"),
	/** Per file: its request failed and nothing came. */
	failed: results.map((r) => r.status === "error" && r.data === undefined),
});
const contextData = (results: QueryObserverResult<DiffLine[]>[]) => ({
	data: results.map((r) => r.data),
	/** Per range: not answered yet (never asked, dropped, or on its way). */
	waiting: results.map((r) => r.status === "pending"),
	/** Per range: its request failed and nothing came. */
	failed: results.map((r) => r.status === "error" && r.data === undefined),
});

/**
 * The Find in PR search over Files changed: the hits (paths and changed
 * lines at once, context lines as each file's hunks arrive), the caret, the
 * hunk prefetch while the bar is open, and the per-file views the tree,
 * headers and diffs paint. Typing never moves anything: only `step` (and
 * the page acting on what it returns) does.
 */
export function useFind(opts: {
	revision: string | undefined;
	/** The page's files in tree order. */
	files: readonly FileView[];
	openIndex: number | null;
	/** The page shows (a hidden page runs no prefetch). */
	active: boolean;
	/**
	 * The since view's patch set: the search reads the interdiff from it
	 * (its hunks and context, numbered as the since view shows them), never
	 * the full diff's.
	 */
	from?: number;
	/**
	 * A hunks request answered 409 (the revision is gone: another tab or
	 * device refreshed): read the review again, so the page moves to the new
	 * revision and the prefetch starts over for it. Resolves with the
	 * revision read; a failed read or the same revision fails the files
	 * held (Retry asks again).
	 */
	onStale?: () => Promise<string | undefined>;
	/**
	 * The review's artifacts' revision (CAR-438): their files (indexes from
	 * ARTIFACT_INDEX_BASE) are read by it, with no `from` (their since
	 * view is a revision of its own).
	 */
	artifactsRevision?: string;
	/**
	 * A chapter's page (CAR-537): whether a card of the page draws this
	 * hit. The search still covers every file; the count and the steps take
	 * the hits it shows, and `elsewhere` counts the rest.
	 */
	shows?: (hit: HitPos) => boolean;
	/** With `shows`: the hit's card's place in the page's reading order. */
	rank?: (hit: HitPos) => number;
	/**
	 * With `rank`: the open card's place (null with none open). A file can
	 * be on two cards: opening the other is an open, and the caret goes to
	 * that card's start.
	 */
	openPlace?: number | null;
}): Find {
	const {
		revision,
		files,
		openIndex,
		active,
		from,
		artifactsRevision,
		shows,
		rank,
		openPlace,
	} = opts;
	// What is open: a file, or on a chapter's page a card (a file's place).
	const byCard = rank !== undefined && openPlace !== undefined;
	const keyOf = (index: number, place: number | null | undefined) =>
		byCard ? `${index}@${place ?? ""}` : `${index}`;
	const openKey =
		openIndex === null ? null : keyOf(openIndex, openPlace ?? null);
	const openedAt = byCard && openPlace !== null ? openPlace : undefined;
	// Where each file's lines are read: the page's revision, or the artifacts'.
	const routeOf = useCallback(
		(index: number): HunksRoute | undefined =>
			artifactsRevision !== undefined && isArtifactIndex(index)
				? { revision: artifactsRevision, from: undefined }
				: undefined,
		[artifactsRevision],
	);
	const revisionOf = useCallback(
		(index: number) => routeOf(index)?.revision ?? revision ?? "",
		[routeOf, revision],
	);
	const fromOf = useCallback(
		(index: number) => (routeOf(index) ? undefined : from),
		[routeOf, from],
	);
	const onStale = useRef(opts.onStale);
	onStale.current = opts.onStale;
	const state = findState.use();
	const matchCase = matchCaseSetting.use();
	// Unified with Ignore whitespace, a whitespace-only pair is one `~` row
	// showing its new text: its old side's hits aren't counted (shownHits).
	const ignoreWs = ignoreWhitespaceSetting.use();
	const unified = !sideBySideSetting.use();
	const client = useQueryClient();
	const { open, term: typedTerm } = state;
	// The search runs on the term deferred: a keystroke paints at once, the
	// (possibly long) search after it; `searching` holds while it trails.
	// A step taken while it trails (Enter right after typing) went to the
	// typed term's hit: from then on the view searches the typed term, so
	// the step's caret and its file's step show in the same render. A step
	// shown before its current hit would be spent with no line to scroll
	// to (DiffBody's useFindStep), leaving the hit current off screen
	// (CAR-342).
	const deferredTerm = useDeferredValue(typedTerm);
	const typedKey = `${open}\0${typedTerm}\0${matchCase}\0${revision}\0${from}\0${artifactsRevision}`;
	const [stepped, setStepped] = useState<Stepped | null>(null);
	// Typing (a new term, match case, a reopen, a new revision) ends a
	// step's caret, also when it comes back to a key stepped in before
	// (Backspace): the caret starts over and the search is deferred again.
	const [lastTyped, setLastTyped] = useState(typedKey);
	if (lastTyped !== typedKey) {
		setLastTyped(typedKey);
		if (stepped) setStepped(null);
	}
	const term = stepped?.key === typedKey ? typedTerm : deferredTerm;
	const searchOn = open && revision !== undefined;

	// Every file's hunks and expanded context, observed while the bar is open.
	// Hunks are fetched by the prefetch and the open file's diff; an expanded
	// range that isn't loaded (dropped while the bar was closed) is fetched
	// below.
	const hunks = useQueries({
		queries: searchOn
			? files.map((f) => ({
					...hunksQuery(revisionOf(f.index), f.index, fromOf(f.index)),
					enabled: false,
				}))
			: [],
		combine: hunksData,
	});
	const allRanges = contextRanges.useAll(rangesKeyOf(revision ?? "", from));
	const artifactRanges = contextRanges.useAll(
		rangesKeyOf(artifactsRevision ?? "", undefined),
	);
	const ranges = useMemo(
		() =>
			searchOn
				? files.flatMap((f) =>
						(
							(routeOf(f.index) ? artifactRanges : allRanges).get(f.index) ?? []
						).map(([from, to]) => ({
							index: f.index,
							from,
							to,
						})),
					)
				: [],
		[searchOn, files, allRanges, artifactRanges, routeOf],
	);
	const context = useQueries({
		queries: ranges.map((r) => ({
			...contextQuery(
				revisionOf(r.index),
				r.index,
				r.from,
				r.to,
				fromOf(r.index),
			),
			enabled: false,
		})),
		combine: contextData,
	});

	// The search over what is loaded, for a term (the deferred one, or the
	// typed one when a step comes before the deferred search caught up):
	// every hit of both sides, and the ones the view shows.
	const searchFor = useMemo(() => {
		if (!searchOn) return (_: string) => NO_SEARCH;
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
		return (t: string) => {
			if (t === "") return NO_SEARCH;
			const all = findInPr(
				t,
				files,
				(f) => hunksBy.get(f.index),
				(f) => contextBy.get(f.index) ?? NO_LINES,
				matchCase,
				// Only unified moves a pair together (and, with Ignore whitespace
				// on, shows a whitespace-only pair as one row): the hits follow
				// the rows shown. Side by side keeps the hunk's own order.
				unified,
				// The since view's lines are its hunks': the clusters (the
				// full diff's) never stand in for them.
				from === undefined,
				ignoreWs,
			);
			const shown = shownHits(all, unified);
			if (!shows) return { all, hits: shown, shown, elsewhere: 0 };
			// The page's hits in its reading order (its cards', stable within
			// a card); every other shown hit is elsewhere, counted once.
			const here = shown.filter((h) => shows(h));
			if (rank) {
				const ranks = new Map(here.map((h) => [h, rank(h)]));
				here.sort((a, b) => (ranks.get(a) ?? 0) - (ranks.get(b) ?? 0));
			}
			return {
				all,
				hits: here,
				shown,
				elsewhere: shown.length - here.length,
			};
		};
	}, [
		shows,
		rank,
		searchOn,
		matchCase,
		ignoreWs,
		unified,
		files,
		hunks,
		ranges,
		context,
		from,
	]);
	// A step that searched the typed term (below) hands its result to the
	// render that shows it: the search runs once, not again here.
	const stepSearch = useRef<{
		searchFor: typeof searchFor;
		term: string;
		result: ReturnType<typeof searchFor>;
	} | null>(null);
	const { all, hits, shown, elsewhere } = useMemo(() => {
		const kept = stepSearch.current;
		if (kept?.searchFor === searchFor && kept.term === term) return kept.result;
		return searchFor(term);
	}, [searchFor, term]);

	// The caret. Typing (a new term, match case, a reopen, a new revision)
	// starts over from the file open at that moment. A step's caret holds
	// until the next typing, or until the reviewer opens a file (a pick in
	// the tree, j/k, a link, a Threads row…): the caret then sits at that
	// file's start (caretAfterOpen, CAR-298). A step's own open of the file
	// it went into isn't one.
	// (The same fields as typedKey's: a step's key is compared with both.)
	const typingKey = `${open}\0${term}\0${matchCase}\0${revision}\0${from}\0${artifactsRevision}`;
	const [typed, setTyped] = useState({ key: typingKey, openIndex });
	if (typed.key !== typingKey) setTyped({ key: typingKey, openIndex });
	const typedOpen = typed.key === typingKey ? typed.openIndex : openIndex;
	// The files' order: the tree's, or a chapter's page's (its cards').
	const order = useMemo(() => {
		const indexes = files.map((f) => f.index);
		if (!rank) return indexes;
		const at = (index: number) =>
			rank({ index, side: "path", line: 0, col: 0 });
		const ranks = new Map(indexes.map((i) => [i, at(i)]));
		return indexes.sort((a, b) => (ranks.get(a) ?? 0) - (ranks.get(b) ?? 0));
	}, [files, rank]);
	// A step's caret whose hit the view stopped showing (a switch to unified
	// with Ignore whitespace on) moves to the same row's shown hit, never back
	// to the top (keptCaret).
	const { caret, sticks } = useMemo(() => {
		const mine = stepped?.key === typingKey ? stepped : null;
		const kept = mine?.caret ? caretMove(all, hits, mine.caret) : null;
		return {
			caret:
				kept?.caret ??
				(mine?.opened !== undefined
					? caretAfterOpen(hits, order, mine.opened, cardAt(mine, rank))
					: caretAfterTyping(hits, order, typedOpen)),
			sticks: kept?.sticks === true,
		};
	}, [stepped, typingKey, all, hits, order, typedOpen, rank]);
	// A move onto the same row sticks (owner, 2026-11-10): back in side by
	// side, or with Ignore whitespace off, the caret stays on that row's hit.
	if (sticks && stepped) setStepped({ ...stepped, caret });
	// A file opened (on a chapter's page, a card): the caret moves to its
	// start, unless a step opened the one it went into (no feedback loop).
	const [lastOpen, setLastOpen] = useState(openKey);
	if (lastOpen !== openKey) {
		setLastOpen(openKey);
		// (Whatever its key: a step may search the typed term while the
		// deferred one trails.)
		if (stepped?.opens !== undefined && stepped.opens === openKey)
			setStepped({ ...stepped, opens: undefined });
		else if (openIndex !== null && open)
			setStepped({
				key: typingKey,
				caret: null,
				opened: openIndex,
				...(openedAt !== undefined ? { openedAt } : {}),
			});
	}
	// Steps read the latest, also two in one frame. While the deferred
	// search trails the typed term, a step searches the typed term itself
	// (Enter right after typing goes to the typed term's hit).
	const latest = useRef({ hits, caret, typingKey, shown });
	latest.current = { hits, caret, typingKey, shown };
	const typedNow = useRef({
		typedKey,
		typedTerm,
		searchFor,
		order,
		stepped,
		rank,
	});
	typedNow.current = { typedKey, typedTerm, searchFor, order, stepped, rank };
	const openNow = useRef(openIndex);
	openNow.current = openIndex;
	// The open's key, and a hit's (the step's open, compared with it).
	const openKeyNow = useRef({
		openKey,
		keyOfHit: (_: HitPos): string => "",
	});
	openKeyNow.current = {
		openKey,
		keyOfHit: (h: HitPos) => keyOf(h.index, rank?.(h)),
	};
	// What a step reads: the latest, or, while the deferred search trails
	// the typed term, the typed term's own search (its result is handed to
	// the render that shows it).
	const searchNow = useCallback(() => {
		const now = latest.current;
		const t = typedNow.current;
		if (now.typingKey === t.typedKey) return now;
		const result = t.searchFor(t.typedTerm);
		stepSearch.current = { searchFor: t.searchFor, term: t.typedTerm, result };
		const { all, hits, shown } = result;
		const kept = t.stepped?.key === t.typedKey ? t.stepped : null;
		const caret =
			(kept?.caret ? keptCaret(all, hits, kept.caret) : null) ??
			(kept?.opened !== undefined
				? caretAfterOpen(hits, t.order, kept.opened, cardAt(kept, t.rank))
				: caretAfterTyping(hits, t.order, openNow.current));
		// (A moved caret sticks once this step sets it.)
		return { hits, caret, typingKey: t.typedKey, shown };
	}, []);
	const step = useCallback(
		(dir: 1 | -1, seen?: (hit: Hit) => boolean): Hit | null => {
			const now = searchNow();
			const caret = now.caret;
			const at =
				caret && !caret.shown && seen
					? now.hits.find((h) => samePos(h, caret.pos))
					: undefined;
			const next = stepCaret(
				now.hits,
				caret,
				dir,
				at !== undefined && seen?.(at) === true,
				typedNow.current.rank,
			);
			if (!next) return null;
			latest.current = { ...now, caret: next };
			// Into another file (another card): the page opens it, which isn't
			// the reviewer's open.
			const { openKey: nowOpen, keyOfHit } = openKeyNow.current;
			const into = keyOfHit(next.pos);
			setStepped({
				key: now.typingKey,
				caret: next,
				opens: into !== nowOpen ? into : undefined,
			});
			return now.hits.find((h) => samePos(h, next.pos)) ?? null;
		},
		[searchNow],
	);
	const toAll = useCallback((): Hit | null => {
		const now = searchNow();
		const caret = now.caret;
		// With the caret on none: All's first hit in the diff's files, which
		// a landing can open (an artifact's can't be landed on), else its first.
		const hit =
			(caret && now.shown.find((h) => samePos(h, caret.pos))) ??
			now.shown.find((h) => !isArtifactIndex(h.index)) ??
			now.shown[0] ??
			null;
		if (!hit) return null;
		const pos = {
			index: hit.index,
			side: hit.side,
			line: hit.line,
			col: hit.col,
		};
		latest.current = { ...now, caret: { pos, shown: true } };
		// All opens the hit's file: that open keeps the caret (as a step's).
		setStepped({
			key: now.typingKey,
			caret: { pos, shown: true },
			// (All's open: a file's, keyed by its index.)
			opens: String(hit.index),
		});
		return hit;
	}, [searchNow]);

	// The step into a file's lines: a value never used before, and only for
	// the file it was taken in while that file stays open, so a file opened
	// again later (its diff mounted anew) never takes an old step again.
	const stepCount = useRef(0);
	const [lastStep, setLastStep] = useState<{
		index: number;
		seq: number;
	} | null>(null);
	if (lastStep && lastStep.index !== openIndex) setLastStep(null);
	const stepInto = useCallback((index: number) => {
		stepCount.current += 1;
		setLastStep({ index, seq: stepCount.current });
	}, []);

	// The prefetch: while the bar is open on a page that shows, for its revision.
	const filesRef = useRef(files);
	filesRef.current = files;
	const openRef = useRef(openIndex);
	openRef.current = openIndex;
	// Kept with its revision: on the render where the revision changes, the
	// old one (done) is still in state until the effect runs, and must count
	// as not started yet, never as a final answer.
	const [started, setStarted] = useState<{
		p: HunksPrefetcher;
		revision: string;
		from: number | undefined;
		routeOf: (index: number) => HunksRoute | undefined;
	} | null>(null);
	const prefetcher =
		started &&
		started.revision === revision &&
		started.from === from &&
		started.routeOf === routeOf
			? started.p
			: null;
	useEffect(() => {
		if (!open || revision === undefined || !active) return;
		// Shared with Used in (CAR-382): a file one asked for isn't asked again.
		const { p, release } = acquirePrefetcher(
			client,
			revision,
			from,
			async () => {
				const read = await onStale.current?.();
				return read !== undefined && read !== revision;
			},
			undefined,
			routeOf,
		);
		setStarted({ p, revision, from, routeOf });
		// The open file and those near it first, also when another reader
		// queued them already.
		p.queue(prefetchOrder(filesRef.current, openRef.current), {
			first: true,
		});
		return () => {
			release();
			setStarted(null);
		};
	}, [open, revision, active, client, from, routeOf]);
	const subscribe = useMemo(
		() =>
			prefetcher ? (f: () => void) => prefetcher.subscribe(f) : noSubscribe,
		[prefetcher],
	);
	const snapshot = useSyncExternalStore(subscribe, () =>
		prefetcher ? prefetcher.snapshot() : IDLE,
	);
	// Files that couldn't be searched: the prefetch's, and those whose own
	// request (the open file's diff) failed while the prefetch left them to it;
	// never a file whose hunks came since (opened: its diff asked again).
	// The prefetch is shared (acquirePrefetcher): only this search's files
	// count here, never another reader's (Used in's files beyond the
	// "needs eyes" filter, say).
	const failedFiles = useMemo(() => {
		const own = new Set(files.map((f) => f.index));
		const all = new Set(snapshot.failed.filter((n) => own.has(n)));
		files.forEach((f, i) => {
			if (hunks.failed[i]) all.add(f.index);
			if (hunks.data[i] !== undefined) all.delete(f.index);
		});
		// And a file with an expanded range that couldn't be read.
		ranges.forEach((r, i) => {
			if (context.failed[i]) all.add(r.index);
		});
		return [...all];
	}, [snapshot.failed, files, hunks.failed, hunks.data, ranges, context]);
	// Expanded ranges not loaded: fetched while the bar is open on a page
	// that shows (a failed one waits for Retry).
	useEffect(() => {
		if (!active || revision === undefined) return;
		ranges.forEach((r, i) => {
			if (!context.waiting[i]) return;
			const query = contextQuery(
				revisionOf(r.index),
				r.index,
				r.from,
				r.to,
				fromOf(r.index),
			);
			if (client.getQueryState(query.queryKey)?.fetchStatus === "fetching")
				return;
			void client.prefetchQuery(query);
		});
	}, [active, revision, ranges, context, client, fromOf, revisionOf]);
	const retry = useCallback(() => {
		if (!prefetcher) return;
		prefetcher.retry();
		// A file whose own request failed isn't the prefetch's yet: ask for it.
		prefetcher.queue(
			files.filter((_, i) => hunks.failed[i]).map((f) => f.index),
		);
		if (revision === undefined) return;
		ranges.forEach((r, i) => {
			if (context.failed[i])
				void client.prefetchQuery(
					contextQuery(
						revisionOf(r.index),
						r.index,
						r.from,
						r.to,
						fromOf(r.index),
					),
				);
		});
	}, [
		prefetcher,
		files,
		hunks.failed,
		revision,
		ranges,
		context,
		client,
		revisionOf,
		fromOf,
	]);

	// This search's files still on their way: no hunks yet, and asked (a
	// Retry's) or not failed (the shared prefetch's pending count is every
	// reader's). Read anew on each of its snapshots.
	// biome-ignore lint/correctness/useExhaustiveDependencies: the snapshot is the prefetch's state.
	const ownPending = useMemo(() => {
		const failed = new Set(failedFiles);
		return files.some(
			(f, i) =>
				!f.binary &&
				!f.submodule &&
				hunks.data[i] === undefined &&
				(prefetcher?.has(f.index) === true || !failed.has(f.index)),
		);
	}, [files, hunks.data, failedFiles, prefetcher, snapshot]);
	const marking = searchOn && typedTerm !== "";
	// Not final while the prefetch has files out, a file's own request is out,
	// an expanded range isn't loaded yet, or (the first render of an open bar
	// on a page that shows, or of a new revision) the prefetch hasn't started.
	const searching =
		marking &&
		(term !== typedTerm ||
			(prefetcher !== null && ownPending) ||
			hunks.fetching ||
			context.waiting.some(Boolean) ||
			(active && prefetcher === null));
	const count = marking
		? { at: caret ? hitIndex(hits, caret.pos) + 1 : 0, of: hits.length }
		: null;

	// The per-file views.
	const views = useMemo(() => {
		const byFile = new Map<number, Hit[]>();
		for (const h of hits) {
			const list = byFile.get(h.index);
			if (list) list.push(h);
			else byFile.set(h.index, [h]);
		}
		const fileBy = new Map(files.map((f) => [f.index, f]));
		const pos = caret?.pos ?? null;
		const of = (index: number) => byFile.get(index) ?? NO_HITS;
		const marksBy = (
			index: number,
			mark: (f: FileView, h: Hit[], p: typeof pos) => FindMark[],
		) => {
			const f = fileBy.get(index);
			const h = of(index);
			return f && h.length > 0 ? mark(f, h, pos) : NO_MARKS;
		};
		const tree: TreeFind = {
			term,
			counts: countsByFile(hits),
			nameMarks: (index) => marksBy(index, nameMarks),
			oldNameMarks: (index) => marksBy(index, oldNameMarks),
		};
		const paths = new Map<number, readonly FindMark[]>();
		const pathOf = (index: number) => {
			let marks = paths.get(index);
			if (!marks) {
				marks = marksBy(index, headerPathMarks);
				paths.set(index, marks);
			}
			return marks;
		};
		// Each file's line marks, keyed `${side}:${line}`: an O(1) lookup per cell.
		const lineMarks = new Map<number, Map<string, FindMark[]>>();
		const linesOf = (index: number) => {
			let byLine = lineMarks.get(index);
			if (!byLine) {
				byLine = new Map();
				for (const h of of(index)) {
					if (h.side !== "LEFT" && h.side !== "RIGHT") continue;
					const key = `${h.side}:${h.line}`;
					const mark = {
						from: h.col,
						to: h.col + h.len,
						current: pos !== null && samePos(h, pos),
					};
					const list = byLine.get(key);
					if (list) list.push(mark);
					else byLine.set(key, [mark]);
				}
				lineMarks.set(index, byLine);
			}
			return byLine;
		};
		return { tree, pathOf, linesOf, pos, shown: caret?.shown === true };
	}, [hits, files, caret, term]);

	// A file's DiffFind keeps its identity while its marks, current line and
	// step don't change (hits landing in other files don't touch it).
	const keptDiffs = useRef(new Map<number, { sig: string; diff: DiffFind }>());
	const diffs = useMemo(() => {
		const built = new Map<number, DiffFind>();
		return (index: number): DiffFind | undefined => {
			if (!marking) return undefined;
			let diff = built.get(index);
			if (!diff) {
				const byLine = views.linesOf(index);
				const pos = views.pos;
				const current =
					pos &&
					pos.index === index &&
					(pos.side === "LEFT" || pos.side === "RIGHT")
						? { old: pos.side === "LEFT", line: pos.line }
						: null;
				const stepSeq = lastStep?.index === index ? lastStep.seq : 0;
				const shown = current !== null && views.shown;
				let sig = `${stepSeq}|${shown}|${current ? `${current.old}:${current.line}` : ""}`;
				for (const [key, marks] of byLine)
					for (const m of marks)
						sig += `|${key}:${m.from}-${m.to}${m.current ? "*" : ""}`;
				const kept = keptDiffs.current.get(index);
				if (kept?.sig === sig) diff = kept.diff;
				else {
					diff = {
						marksOf: (side: DiffSide, line: number) =>
							byLine.get(`${side}:${line}`) ?? NO_MARKS,
						current,
						stepSeq,
						shown,
					};
					keptDiffs.current.set(index, { sig, diff });
				}
				built.set(index, diff);
			}
			return diff;
		};
	}, [marking, views, lastStep]);

	const pathOf = useCallback(
		(index: number) => (marking ? views.pathOf(index) : NO_MARKS),
		[marking, views],
	);

	return {
		state,
		hits,
		caret,
		count,
		elsewhere: marking ? elsewhere : 0,
		searching,
		failed: marking ? failedFiles.length : 0,
		retry,
		step,
		toAll,
		matchCase,
		setMatchCase: matchCaseSetting.set,
		tree: views.tree,
		diffOf: diffs,
		pathOf,
		stepInto,
	};
}
