/**
 * The glossary panel's state (CAR-335): closed, or open on a pane, with
 * the panes it came from (links and the similar list move it; back
 * returns). One drawer at a time: opening the glossary closes the review
 * conversation's drawer, and opening that one closes the glossary. In
 * memory only, for the page's life.
 */
import { useSyncExternalStore } from "react";
import {
	closeReviewDrawer,
	isReviewDrawerOpen,
	subscribeReviewDrawer,
} from "../agent/drawerStore";

export type GlossaryPane =
	/**
	 * `restore`: a list pushed over another pane to show a book (an entry's
	 * book chip); the filter as it was, put back when this pane goes, so
	 * the list underneath stays as it was left.
	 */
	| { kind: "list"; restore?: string | null }
	/** `already`: opened by the Glossary action on a term already defined. */
	| { kind: "entry"; id: string; already?: boolean }
	| { kind: "edit"; id: string }
	| { kind: "add"; text: string };

/** The open panel's panes, the shown one last; empty: closed. */
let stack: readonly GlossaryPane[] = [];
const listeners = new Set<() => void>();
/**
 * A list right over a list is the same pane twice (an entry deleted from
 * the list: the list in its place): one, the lower, so Back never returns
 * to the list it shows.
 */
function folded(next: readonly GlossaryPane[]): GlossaryPane[] {
	const out: GlossaryPane[] = [];
	for (const pane of next) {
		if (pane.kind === "list" && out.at(-1)?.kind === "list") continue;
		out.push(pane);
	}
	return out;
}

/** Puts back the filters of the pushed lists in `gone`, topmost first. */
function unwind(gone: readonly GlossaryPane[]): void {
	for (const pane of [...gone].reverse())
		if (pane.kind === "list" && pane.restore !== undefined)
			setBookFilter(pane.restore);
}

const set = (next: readonly GlossaryPane[]) => {
	// The panes that go (no longer at their place): their filters back.
	const before = stack;
	stack = folded(next);
	unwind([...new Set([...before, ...next])].filter((p) => !stack.includes(p)));
	for (const l of listeners) l();
};

/** Opens the panel on `pane`, afresh (from the card, the selection's action). */
export function openGlossary(pane: GlossaryPane): void {
	closeReviewDrawer();
	set([pane]);
}

/** Moves the open panel to `pane`; back returns to where it was. */
export function goGlossary(pane: GlossaryPane): void {
	if (stack.length === 0) {
		openGlossary(pane);
		return;
	}
	set([...stack, pane]);
}

/** Shows `pane` in the current one's place (no back to it: an Add turned entry). */
export function replaceGlossary(pane: GlossaryPane): void {
	set([...stack.slice(0, -1), pane]);
}

/** Back to the pane before; none before: the list. */
export function backGlossary(): void {
	set(stack.length > 1 ? stack.slice(0, -1) : [{ kind: "list" }]);
}

export function closeGlossary(): void {
	if (stack.length > 0) set([]);
}

export const isGlossaryOpen = (): boolean => stack.length > 0;

/** The pane shown, or null while closed (outside React). */
export const shownGlossaryPane = (): GlossaryPane | null =>
	stack.at(-1) ?? null;

/** Called on every change of the panel's panes (outside React). */
export const subscribeGlossary = (l: () => void): (() => void) => subscribe(l);

const subscribe = (l: () => void) => {
	listeners.add(l);
	return () => {
		listeners.delete(l);
	};
};
const getStack = () => stack;

/** The open panel's panes (empty: closed), the shown one last. */
function useGlossaryPanes(): readonly GlossaryPane[] {
	return useSyncExternalStore(subscribe, getStack, getStack);
}

/** The pane shown, or null while closed. */
export function useGlossaryPane(): GlossaryPane | null {
	return useGlossaryPanes().at(-1) ?? null;
}

/**
 * Whether Back has a pane to return to. The list has one when it was
 * opened over another pane (an entry's book chip opening that book).
 */
export function useGlossaryHasBack(): boolean {
	return useGlossaryPanes().length > 1;
}

// The review conversation's drawer opening takes the slot.
subscribeReviewDrawer(() => {
	if (isReviewDrawerOpen()) closeGlossary();
});

/**
 * The list's book filter (CAR-377): null for All, "review" for This
 * review, or a book's id. For the page's life, like the panes.
 */
let bookFilter: string | null = null;
const filterListeners = new Set<() => void>();

export function setBookFilter(next: string | null): void {
	if (next === bookFilter) return;
	bookFilter = next;
	for (const l of filterListeners) l();
}

const subscribeFilter = (l: () => void) => {
	filterListeners.add(l);
	return () => {
		filterListeners.delete(l);
	};
};
const getFilter = () => bookFilter;

export function useBookFilter(): string | null {
	return useSyncExternalStore(subscribeFilter, getFilter, getFilter);
}

/**
 * Opens `book`'s view over the shown pane (an entry's book chip): the
 * list filtered to it, the strip's own filter. Back (or closing) puts
 * the filter back as it was, so the list underneath is as it was left.
 */
export function openBookView(book: string): void {
	goGlossary({ kind: "list", restore: bookFilter });
	setBookFilter(book);
}
