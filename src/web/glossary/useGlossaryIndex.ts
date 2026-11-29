/**
 * The glossary's index and the lines' matches for the page (CAR-335): the
 * index is built once per glossary answer (a trie of normalized words,
 * src/shared/glossary.ts); each rendered line reads its matches from one
 * page-wide store with useSyncExternalStore. A glossary change notifies
 * every line, but a line whose matches are the same gets the very array it
 * had, so React doesn't re-render it: only the lines a change touches
 * render again, never the whole review.
 */
import {
	type ReactNode,
	useEffect,
	useLayoutEffect,
	useSyncExternalStore,
} from "react";
import {
	buildGlossaryIndex,
	type GlossaryEntry,
	type GlossaryIndex,
	type GlossaryMatch,
	matchText,
} from "../../shared/glossary";
import { useGlossary } from "./api";

/** One index per entries array (the query's data): every caller shares it. */
const indexes = new WeakMap<readonly GlossaryEntry[], GlossaryIndex>();

function glossaryIndexOf(entries: readonly GlossaryEntry[]): GlossaryIndex {
	let index = indexes.get(entries);
	if (!index) {
		index = buildGlossaryIndex(entries);
		indexes.set(entries, index);
	}
	return index;
}

/** The index, or undefined while loading, failed or with no glossary. */
export function useGlossaryIndex(): GlossaryIndex | undefined {
	const { entries } = useGlossary();
	return entries ? glossaryIndexOf(entries) : undefined;
}

const NONE: readonly GlossaryMatch[] = [];

const sameMatches = (
	a: readonly GlossaryMatch[],
	b: readonly GlossaryMatch[],
) =>
	a.length === b.length &&
	a.every((m, i) => {
		const n = b[i] as GlossaryMatch;
		return m.from === n.from && m.to === n.to && m.entry === n.entry;
	});

/**
 * The page's lines and the index they match against: matches per line
 * text for the current index, and the previous index's, so a line whose
 * matches didn't change keeps its array (a stable snapshot).
 */
let index: GlossaryIndex | undefined;
let current = new Map<string, readonly GlossaryMatch[]>();
let previous = new Map<string, readonly GlossaryMatch[]>();
const listeners = new Set<() => void>();

function setLinesIndex(next: GlossaryIndex | undefined): void {
	if (next === index) return;
	index = next;
	previous = current;
	current = new Map();
	for (const l of listeners) l();
}

/** A line's matches for the current index; the same array while they're the same. */
export function lineMatches(text: string): readonly GlossaryMatch[] {
	const known = current.get(text);
	if (known) return known;
	let found = index ? matchText(index, text) : NONE;
	if (found.length === 0) found = NONE;
	const before = previous.get(text);
	if (before && sameMatches(before, found)) found = before;
	current.set(text, found);
	return found;
}

/** Whether the page has a glossary to match (none while loading, failed or empty). */
export const hasLinesIndex = (): boolean => index !== undefined;

/** The store's subscribe: called on every index change. */
export const subscribeLines = (l: () => void) => {
	listeners.add(l);
	return () => {
		listeners.delete(l);
	};
};

/**
 * Keeps the lines' store on the page's glossary (App, around the pages):
 * no index while loading, failed or empty (no underlines).
 */
export function GlossaryMatchProvider(props: { children: ReactNode }) {
	const { entries } = useGlossary();
	const next =
		entries && entries.length > 0 ? glossaryIndexOf(entries) : undefined;
	useLayoutEffect(() => setLinesIndex(next), [next]);
	// Leaving the review forgets its lines.
	useEffect(
		() => () => {
			setLinesIndex(undefined);
			previous = new Map();
		},
		[],
	);
	return props.children;
}

/** A line's glossary matches: re-renders its caller only when they change. */
export function useLineGlossary(text: string): readonly GlossaryMatch[] {
	const get = () => lineMatches(text);
	return useSyncExternalStore(subscribeLines, get, get);
}
