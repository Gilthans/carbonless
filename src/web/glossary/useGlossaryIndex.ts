/**
 * The glossary's index and matcher for the page (CAR-335): built once per
 * glossary answer (a trie of normalized words, src/shared/glossary.ts),
 * shared by every rendered line through a context, so a line's matching
 * costs its own words, never the glossary's size or a query per line.
 */
import {
	createContext,
	createElement,
	type ReactNode,
	useContext,
	useMemo,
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

export type GlossaryMatcher = (text: string) => readonly GlossaryMatch[];

/** Matches a line; undefined while loading or with no entries (no underlines). */
function useGlossaryMatcher(): GlossaryMatcher | undefined {
	const { entries } = useGlossary();
	return useMemo(() => {
		if (!entries || entries.length === 0) return undefined;
		const index = glossaryIndexOf(entries);
		return (text: string) => matchText(index, text);
	}, [entries]);
}

const MatcherContext = createContext<GlossaryMatcher | undefined>(undefined);

/** Gives the lines below it the page's matcher (App, around the pages). */
export function GlossaryMatchProvider(props: { children: ReactNode }) {
	const matcher = useGlossaryMatcher();
	return createElement(
		MatcherContext.Provider,
		{ value: matcher },
		props.children,
	);
}

const NONE: readonly GlossaryMatch[] = [];

/** A line's glossary matches (none outside a GlossaryMatchProvider). */
export function useLineGlossary(text: string): readonly GlossaryMatch[] {
	const matcher = useContext(MatcherContext);
	return useMemo(() => (matcher ? matcher(text) : NONE), [matcher, text]);
}
