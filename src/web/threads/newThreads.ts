import { useSyncExternalStore } from "react";
import { sameRegion } from "../../shared/imageRegion";
import type { CodeSpan } from "../files/selectionActions";
import type { Draft, NewTarget } from "./drafts";

/**
 * New-thread composers opened and not typed in yet. Once typed in, a
 * composer is a draft (drafts.ts `create`, kept across reloads); until
 * then it lives here, for the page's life only (nothing to lose).
 */
export interface Composer {
	clientId: string;
	span: CodeSpan;
	/** Opened by the reviewer just now: its box takes focus once shown. */
	focus: boolean;
	/** Started from this agent conversation: once posted, it moves to the thread. */
	agentThread?: string;
}

/** A random id for a new thread; unique enough where randomUUID is missing. */
export function newClientId(): string {
	try {
		if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
	} catch {}
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
}

let composers: readonly Composer[] = [];
const listeners = new Set<() => void>();
const changed = (next: readonly Composer[]) => {
	composers = next;
	for (const l of listeners) l();
};

/**
 * Opens a composer on the span (one per span: the open one again, and
 * Comment from an agent conversation adopts a plain one, carrying the
 * conversation from then on). With an `id`, that composer (a typed
 * draft's) is the one opened, whatever else is open on the span. Answers
 * its client id.
 */
export function openComposer(
	span: CodeSpan,
	id?: string,
	agentThread?: string,
	/** False: its box doesn't take focus (an image's: focusing it picks the whole file, CAR-165). */
	focus = true,
): string {
	const onSpan = composers.filter((c) => sameSpan(c.span, span));
	const byId =
		id === undefined ? undefined : onSpan.find((c) => c.clientId === id);
	const same =
		byId ??
		// A typed draft's id with a conversation: that draft, nothing else.
		(id !== undefined && agentThread !== undefined
			? undefined
			: agentThread === undefined
				? onSpan[0]
				: (onSpan.find((c) => c.agentThread === agentThread) ??
					onSpan.find((c) => c.agentThread === undefined)));
	if (same) {
		changed(
			composers.map((c) =>
				c === same
					? { ...c, focus, ...(agentThread ? { agentThread } : {}) }
					: c,
			),
		);
		return same.clientId;
	}
	// An id already open on another span (a wrong call): never two with one id.
	const clientId =
		id !== undefined && !composers.some((c) => c.clientId === id)
			? id
			: newClientId();
	changed([
		...composers,
		{
			clientId,
			span,
			focus,
			...(agentThread ? { agentThread } : {}),
		},
	]);
	return clientId;
}

/**
 * The composer now goes on `span` (an image's box drawn or removed,
 * CAR-165), and its box takes focus or not: a typed draft with no composer
 * open (restored from a reload) gets one, to carry the focus.
 */
export function moveComposer(
	clientId: string,
	span: CodeSpan,
	focus: boolean,
): void {
	const open = composers.some((c) => c.clientId === clientId);
	changed(
		open
			? composers.map((c) =>
					c.clientId === clientId ? { ...c, span, focus } : c,
				)
			: [...composers, { clientId, span, focus }],
	);
}

/** The composer is gone (posted, cancelled, or now a draft that lists it). */
export function closeComposer(clientId: string): void {
	if (!composers.some((c) => c.clientId === clientId)) return;
	changed(composers.filter((c) => c.clientId !== clientId));
}

/** Its box took focus: not again on a later render. */
export function composerFocused(clientId: string): void {
	if (!composers.some((c) => c.clientId === clientId && c.focus)) return;
	changed(
		composers.map((c) =>
			c.clientId === clientId ? { ...c, focus: false } : c,
		),
	);
}

/** Forgets every composer (tests). */
export function resetComposers(): void {
	changed([]);
}

export const getComposers = (): readonly Composer[] => composers;

const subscribe = (l: () => void) => {
	listeners.add(l);
	return () => {
		listeners.delete(l);
	};
};

export function useComposers(): readonly Composer[] {
	return useSyncExternalStore(subscribe, getComposers, getComposers);
}

export function sameSpan(a: CodeSpan, b: CodeSpan): boolean {
	return (
		a.path === b.path &&
		a.commit === b.commit &&
		a.subject === b.subject &&
		(a.earlier === true) === (b.earlier === true) &&
		a.startSide === b.startSide &&
		a.startLine === b.startLine &&
		a.side === b.side &&
		a.line === b.line &&
		(a.startCol ?? null) === (b.startCol ?? null) &&
		(a.endCol ?? null) === (b.endCol ?? null) &&
		sameRegion(a.region, b.region)
	);
}

/** The request fields of a span (what a draft keeps besides its text), and the agent conversation it moves, if any. */
export function targetOf(span: CodeSpan, agentThread?: string): NewTarget {
	const link = agentThread ? { agentThread } : {};
	if (span.subject === "file") {
		return {
			path: span.path,
			commit: span.commit,
			subject: "file",
			...(span.region ? { region: span.region } : {}),
			...link,
		};
	}
	const cols =
		span.startCol != null && span.endCol != null
			? { startCol: span.startCol, endCol: span.endCol }
			: {};
	return {
		path: span.path,
		commit: span.commit,
		subject: "line",
		startSide: span.startSide,
		startLine: span.startLine,
		side: span.side,
		line: span.line,
		...cols,
		...link,
		...(span.earlier ? { earlier: true } : {}),
	};
}

/** A draft's span. */
export function spanOfDraft(d: Draft): CodeSpan | null {
	const c = d.create;
	if (!c) return null;
	return {
		path: c.path,
		commit: c.commit,
		subject: c.subject,
		...(c.subject === "file" && c.region ? { region: c.region } : {}),
		...(c.subject === "line"
			? {
					startSide: c.startSide,
					startLine: c.startLine,
					side: c.side,
					line: c.line,
					startCol: c.startCol ?? null,
					endCol: c.endCol ?? null,
					...(c.earlier === true ? { earlier: true } : {}),
				}
			: {}),
	};
}

/** One new thread being written or posted, as a file shows it. */
export interface NewThreadItem {
	clientId: string;
	span: CodeSpan;
	/** The draft's text ("" while only opened). */
	text: string;
	/** Posted, waiting for GitHub. */
	sending: boolean;
	/** Its box takes focus once shown. */
	focus: boolean;
	/** Started from this agent conversation (Comment on its card). */
	agentThread?: string;
}

/**
 * Every new thread of the page: drafts (typed in, or posted and waiting)
 * and composers only opened, each once, in the order they were started.
 */
export function newThreadItems(
	drafts: readonly Draft[],
	open: readonly Composer[],
): NewThreadItem[] {
	const items: NewThreadItem[] = [];
	const seen = new Set<string>();
	for (const d of drafts) {
		const span = spanOfDraft(d);
		if (!span || !d.create) continue;
		seen.add(d.create.clientId);
		const opened = open.find((c) => c.clientId === d.create?.clientId);
		// Once typed in, the draft says (a head move drops the link).
		const agentThread = d.create.agentThread;
		items.push({
			clientId: d.create.clientId,
			span,
			text: d.text,
			sending: d.create.sending !== undefined,
			focus: opened?.focus ?? false,
			...(agentThread ? { agentThread } : {}),
		});
	}
	for (const c of open) {
		if (seen.has(c.clientId)) continue;
		items.push({
			clientId: c.clientId,
			span: c.span,
			text: "",
			sending: false,
			focus: c.focus,
			...(c.agentThread ? { agentThread: c.agentThread } : {}),
		});
	}
	return items;
}
