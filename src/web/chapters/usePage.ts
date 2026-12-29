/**
 * Which page Files changed shows (CAR-537, spec "Addresses and links"):
 * `chapter=<id>` in the address, a top-level chapter's page (a
 * subchapter's id opens its chapter's page at that section), `unplaced`,
 * or none: All. The address is input anyone can craft: only what
 * `parseFilesSearch` keeps is read here.
 *
 * The page keeps `chapter` as it keeps the comparison (useComparison):
 * the last one named while the page showed is written back when the page
 * shows again from another tab. While the split is on its way a named
 * chapter is neither All nor gone (principle 8); `gone` only once a ready
 * split lacks it, and then the address drops it and the hint stays
 * MISSING_HINT_MS. With no split every named chapter is gone (a split
 * removed in another tab, CAR-539): All, the hint, and the address drops
 * it; the tab that removed it shows no hint, whether its answer or the
 * poll's re-read comes first (removalOut). With the switch off or a failed read, the address keeps
 * `chapter` and the page is All.
 */
import { useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import {
	useCallback,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { type Address, ownState, withAddress } from "../files/address";
import {
	type FilesSearch,
	MISSING_HINT_MS,
	parseFilesSearch,
} from "../files/landing";
import { useReviewId } from "../reviewId";
import { type SplitModel, UNPLACED } from "./model";
import type { ChaptersState } from "./useChapters";

/**
 * The removals of the split this tab has out (CAR-539): a split gone while
 * one is out is this tab's doing, even when the status poll's re-read
 * lands before the DELETE's answer, so it shows no gone hint.
 */
let removalsOut = 0;
/** One removal out, until the returned call. */
export function removalOut(): () => void {
	removalsOut++;
	let done = false;
	return () => {
		if (done) return;
		done = true;
		removalsOut--;
	};
}

/** The page Files changed shows: null is All. */
export interface PageChoice {
	/** A top-level chapter's id, UNPLACED, or null. */
	page: string | null;
	/** The subchapter the address named, to scroll to. */
	section: string | null;
	/** The address named a chapter the split doesn't have: All, with the hint. */
	gone: boolean;
	/**
	 * Another page, as a history entry (Back and Forward move between
	 * pages); `landing`: a link to land on there (a line, a thread);
	 * `replace`: in place of the entry shown (a link the page it named
	 * doesn't show goes on to All as one entry).
	 */
	go(page: string | null, opts?: GoOptions): void;
}

/** Where `go` lands, and how. */
interface GoOptions {
	section?: string;
	landing?: Landing;
	replace?: boolean;
}

/** A link's place on the page it goes to: a line, and a card to open there. */
type Landing = Address &
	Pick<FilesSearch, "thread" | "conversation" | "message">;

/**
 * The chapter Files changed shows (a section's id, or its page's), null
 * on All, with the switch off or while the page doesn't show. usePage
 * publishes it: links read the page shown, never the address alone,
 * which keeps a `chapter` the page ignores (the switch off).
 */
let shownNow: string | null = null;
const shownListeners = new Set<() => void>();
function publishShown(chapter: string | null) {
	if (shownNow === chapter) return;
	shownNow = chapter;
	for (const l of shownListeners) l();
}
const subscribeShown = (l: () => void) => {
	shownListeners.add(l);
	return () => {
		shownListeners.delete(l);
	};
};
/** The chapter shown (shownNow), re-rendering as it changes. */
export const useShownChapter = (): string | null =>
	useSyncExternalStore(subscribeShown, () => shownNow);

/**
 * The chapter a link made now carries (spec "Addresses and links"): the
 * one the Files page shows (`shown`), while its address names it. The
 * landing then stays on that page when one of its cards shows the line,
 * else opens All.
 */
export function shownChapter(
	at: {
		pathname: string;
		search: unknown;
	},
	shown: string | null = shownNow,
): string | undefined {
	if (shown === null) return undefined;
	if (!/^\/r\/[^/]+\/files\/?$/.test(at.pathname)) return undefined;
	const named = parseFilesSearch(
		(at.search ?? {}) as Record<string, unknown>,
	).chapter;
	return named === shown ? named : undefined;
}

/** `search` with the shown chapter, unless it names one. */
export const withShownChapter = <S extends FilesSearch>(
	search: S,
	at: { pathname: string; search: unknown } | undefined,
	shown: string | null = shownNow,
): S => {
	const chapter =
		at && search.chapter === undefined ? shownChapter(at, shown) : undefined;
	return chapter === undefined ? search : { ...search, chapter };
};

/**
 * `active`: the page shows (usePageActive). While it doesn't, the address
 * is another tab's and is neither read nor written.
 */
export function usePage(chapters: ChaptersState, active: boolean): PageChoice {
	const inAddress = useSearch({
		strict: false,
		select: (raw) =>
			parseFilesSearch(raw as Record<string, unknown>).chapter ?? null,
	});
	const navigate = useNavigate();
	const router = useRouter();
	const id = useReviewId();
	// The chapter named while the page last showed.
	const kept = useRef<string | null>(inAddress);
	// Written back on showing again, until the address names it.
	const [restoring, setRestoring] = useState<string | null>(null);
	const wasActive = useRef(active);
	const [hint, setHint] = useState(false);

	const onFiles = useCallback(() => {
		const at = router.latestLocation;
		return at.pathname.replace(/\/$/, "") === `/r/${id}/files`;
	}, [router, id]);

	// Chapters off (no chapters for the session) is not a tab: off, the chapter left is forgotten,
	// so turning it on again shows the page the address names (a link
	// followed meanwhile may have dropped it), never the one left before.
	const off = chapters.kind === "off";
	useEffect(() => {
		const was = wasActive.current;
		wasActive.current = active;
		if (off) kept.current = null;
		if (!active) {
			setRestoring(null);
			return;
		}
		if (!was && inAddress === null && kept.current !== null) {
			// Back on the page from another tab: its address names the
			// chapter left again.
			if (!onFiles()) return;
			const chapter = kept.current;
			setRestoring(chapter);
			void navigate({
				to: "/r/$id/files",
				params: { id },
				search: (prev: FilesSearch) => ({ ...prev, chapter }),
				replace: true,
				resetScroll: false,
				state: ownState(),
			});
			return;
		}
		if (restoring !== null) {
			if (inAddress === null) return;
			setRestoring(null);
		}
		kept.current = inAddress;
	}, [active, off, inAddress, restoring, navigate, id, onFiles]);

	const named = active ? (inAddress ?? restoring) : kept.current;
	// The last ready split: while the next is on its way (a patch-set
	// switch, a push) a name it resolved keeps that page and section, so
	// the page neither resets nor scrolls twice.
	const lastReady = useRef<SplitModel | null>(null);
	if (chapters.kind === "ready") lastReady.current = chapters.model;
	const resolved = resolve(named, chapters, lastReady.current);

	// A chapter that is gone: All, the hint, and the address drops it.
	useEffect(() => {
		if (!active || !resolved.gone || !onFiles()) return;
		if (removalsOut === 0) setHint(true);
		kept.current = null;
		setRestoring(null);
		void navigate({
			to: "/r/$id/files",
			params: { id },
			search: (prev: FilesSearch) => {
				const { chapter: _gone, ...rest } = prev;
				return rest;
			},
			replace: true,
			resetScroll: false,
			state: ownState(),
		});
	}, [active, resolved.gone, navigate, id, onFiles]);

	// The hint is about All: once the address names a chapter that is
	// there (Back, a link), it goes, and doesn't come back with All.
	const showing = named !== null && !resolved.gone;
	useEffect(() => {
		if (showing) setHint(false);
	}, [showing]);

	// The hint goes after a while, or when the page is left.
	useEffect(() => {
		if (!hint) return;
		if (!active) {
			setHint(false);
			return;
		}
		const timer = window.setTimeout(() => setHint(false), MISSING_HINT_MS);
		return () => window.clearTimeout(timer);
	}, [hint, active]);

	const go = useCallback(
		(page: string | null, opts: GoOptions = {}) => {
			const chapter = opts.section ?? page ?? undefined;
			kept.current = chapter ?? null;
			setRestoring(null);
			setHint(false);
			// The page already shown: no history entry.
			const now = parseFilesSearch(
				router.latestLocation.search as Record<string, unknown>,
			).chapter;
			if (!opts.landing && now === chapter && onFiles()) return;
			void navigate({
				to: "/r/$id/files",
				params: { id },
				search: (prev: FilesSearch) => ({
					...withAddress(prev, opts.landing ?? {}),
					chapter,
				}),
				resetScroll: false,
				...(opts.replace ? { replace: true } : {}),
				// A landing is a link to land on (FilesPage); without one the
				// page's own move.
				...(opts.landing ? {} : { state: ownState() }),
			});
		},
		[navigate, id, router, onFiles],
	);

	// The chapter shown, for the links the page makes (shownChapter).
	const shown = active ? (resolved.section ?? resolved.page) : null;
	useEffect(() => {
		publishShown(shown);
		return () => publishShown(null);
	}, [shown]);

	return {
		page: resolved.page,
		section: resolved.section,
		gone: (resolved.gone && removalsOut === 0) || (hint && named === null),
		go,
	};
}

/**
 * The page a named chapter opens. While the split is on its way, what the
 * last ready split resolved it to, else the name as given (neither All nor
 * gone: the page waits); with no split (none) every name is gone; with
 * no split to read it by (off, failed), All. Unplaced is a page while a
 * split is (with nothing unplaced it has no cards); gone is a chapter id
 * the ready split lacks, or any name once there is no split.
 */
function resolve(
	named: string | null,
	chapters: ChaptersState,
	lastReady: SplitModel | null,
): { page: string | null; section: string | null; gone: boolean } {
	if (named === null) return ALL;
	if (chapters.kind === "loading") {
		const before = lastReady && byModel(named, lastReady);
		return before && !before.gone
			? before
			: { page: named, section: null, gone: false };
	}
	if (chapters.kind === "none") return GONE;
	if (chapters.kind !== "ready") return ALL;
	return byModel(named, chapters.model);
}

function byModel(
	named: string,
	model: SplitModel,
): { page: string | null; section: string | null; gone: boolean } {
	const page = named === UNPLACED ? UNPLACED : model.pageOf(named);
	if (page === undefined) return GONE;
	return { page, section: page === named ? null : named, gone: false };
}

const ALL = { page: null, section: null, gone: false };
const GONE = { page: null, section: null, gone: true };
