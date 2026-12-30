import {
	type AgentThread,
	isSpanThread,
	type SpanAgentThread,
} from "../../shared/agent";
import type { ReviewThread } from "../../shared/types";
import type { AgentPlaceable } from "../agent/placeable";
import type { CardId } from "./cards";

/** Who spoke last in a conversation: a person on GitHub, or the reviewer or the agent. */
export type LastSpeaker =
	| { kind: "person"; login: string; avatarUrl: string; bot: boolean }
	| { kind: "agent"; by: "human" | "ai" };

/** One conversation's row in the Threads panel. */
export interface PanelRow {
	/** "gh:<id>" or "ai:<id>": unique across both regions. */
	key: string;
	/** The panel's region it's listed in: People (GitHub's) or AI. */
	region: "people" | "ai";
	id: string;
	/** Where it shows in the viewed snapshot (where it was made when it shows nowhere). */
	path: string;
	/** Its line there; null on a file, or where no line is known. */
	line: number | null;
	/** That line's side, when known (a chapter's page asks which card shows it). */
	side?: "LEFT" | "RIGHT";
	/** Its last activity (ISO). */
	at: string;
	resolved: boolean;
	last: LastSpeaker;
	/** A GitHub thread that waits on the viewer. */
	yourTurn: boolean;
	/** GitHub says its line is outdated. */
	outdated: boolean;
	/** An agent message the reviewer hasn't seen. */
	unread: boolean;
	/** A reviewer's message no answer has seen yet. */
	waiting: boolean;
	/** The reviewer moved it (CAR-139): listed at its moved place. */
	moved?: boolean;
	/**
	 * The card the row shows (threadFocus): a review thread's, or an agent
	 * thread's; a conversation on a review thread is that thread's card
	 * with the conversation open.
	 */
	focus: { id: string; conversation?: string };
	/** What it's about: the start of its first comment, as plain text. */
	blurb: Blurb;
	/** A People row's review thread: its Resolve on the row (CAR-525). */
	thread?: ReviewThread;
	/** An AI row: when its conversation was opened (ISO). */
	openedAt?: string;
	/**
	 * A People row's agent conversations, oldest first: listed on it, never
	 * as rows of their own (CAR-641, mergeConversations).
	 */
	conversations?: readonly PanelRow[];
	/** A People row: whether it has agent conversations isn't known yet. */
	conversationsPending?: true;
}

/**
 * A row's second line: the start of its first comment; still loading (a
 * skeleton, never a blank); or why there is none (GitHub's words).
 */
export type Blurb =
	| { kind: "text"; text: string }
	| { kind: "loading" }
	/** Its text was to come from a read that failed. */
	| { kind: "failed" }
	| { kind: "unavailable"; text: string };

/**
 * Markdown as plain words for a one-line blurb: code fences, images and
 * HTML tags out, links to their text, emphasis, heading, quote and list
 * marks dropped, whitespace collapsed. Text only (React escapes it); not a
 * renderer.
 */
export function plainText(markdown: string): string {
	return (
		markdown
			.replace(/```[^\n]*\n?/g, " ")
			.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
			.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
			.replace(/<[^>]+>/g, " ")
			.replace(/^\s{0,3}(#{1,6}|>+|[-*+]|\d+[.)])\s+/gm, "")
			.replace(/~~|`/g, "")
			// Emphasis marks at a word's edge (snake_case keeps its own).
			.replace(/(^|[\s(])[*_]+(?=\S)/g, "$1")
			.replace(/(?<=\S)[*_]+(?=$|[\s.,;:!?)])/g, "")
			.replace(/\s+/g, " ")
			.trim()
	);
}

/** A GitHub thread's blurb: its excerpt once read, else loading (or failed) or why not. */
function githubBlurb(t: ReviewThread, contentFailed: boolean): Blurb {
	if (t.unavailable === "deleted")
		return { kind: "unavailable", text: "Deleted on GitHub" };
	if (t.unavailable === "unreadable")
		return { kind: "unavailable", text: "Couldn't be read from GitHub" };
	if (!t.loaded)
		return contentFailed ? { kind: "failed" } : { kind: "loading" };
	return { kind: "text", text: t.excerpt };
}

/** A line of a Markdown blockquote. */
const QUOTE_LINE = /^ {0,3}>/;

/**
 * An agent's message without the quote it starts with (the reviewer's
 * request, usually): the leading blockquotes and blank lines dropped. The
 * line right under a quote is the agent's, though Markdown would read it
 * as the quote's last (a lazy continuation): that is where agents answer.
 */
function afterQuote(markdown: string): string {
	const lines = markdown.split(/\r?\n/);
	const own = lines.findIndex((l) => l.trim() !== "" && !QUOTE_LINE.test(l));
	return own === -1 ? "" : lines.slice(own).join("\n");
}

/**
 * An agent thread's blurb: the reviewer's first question; one the agent
 * opened, the agent's own first words, after any quote they start with
 * (the owner, 2026-12-30: never the request it quotes). Only a quote: the
 * quote's text, never a blank.
 */
export function agentBlurb(t: AgentThread): Blurb {
	const asked =
		t.openedBy === "human"
			? t.messages.find((m) => m.by === "human")
			: undefined;
	if (asked) return { kind: "text", text: plainText(asked.text) };
	const first = t.messages[0];
	if (!first) return { kind: "text", text: "" };
	const text =
		(first.by === "ai" && plainText(afterQuote(first.text))) ||
		plainText(first.text.replace(/^ {0,3}(> ?)+/gm, ""));
	return { kind: "text", text };
}

/** A shown thread's line: its last line; none on a file, or none known. */
const lineOf = (
	subject: "line" | "file",
	anchor: { line: number } | null,
): number | null => (subject === "file" || !anchor ? null : anchor.line);

/** A shown thread's place: its path, its last line and that line's side. */
const placeAt = (
	path: string,
	subject: "line" | "file",
	anchor: { line: number; side: "LEFT" | "RIGHT" } | null,
): { path: string; line: number | null; side?: "LEFT" | "RIGHT" } => {
	const line = lineOf(subject, anchor);
	return line === null || !anchor
		? { path, line }
		: { path, line, side: anchor.side };
};

/**
 * Where a GitHub thread is: where it shows in the viewed snapshot
 * (`shown`, by id: shownThreads), else where it was made.
 */
function githubPlace(
	t: ReviewThread,
	shown: ReadonlyMap<string, ReviewThread>,
): { path: string; line: number | null; side?: "LEFT" | "RIGHT" } {
	const s = shown.get(t.id);
	if (s) return placeAt(s.path, s.subject, s.anchor);
	return t.line !== null && t.anchor
		? { path: t.path, line: t.line, side: t.anchor.side }
		: { path: t.path, line: t.line };
}

/** The PR's review threads as rows, every one (resolved too), unsorted. */
export function githubRows(
	threads: readonly ReviewThread[],
	shown: ReadonlyMap<string, ReviewThread>,
	/** The read that brings the threads' text failed; the threads the reviewer moved. */
	opts: {
		contentFailed?: boolean;
		moved?: ReadonlyMap<string, unknown> | null;
	} = {},
): PanelRow[] {
	return threads.map((t) => ({
		key: `gh:${t.id}`,
		region: "people" as const,
		id: t.id,
		...githubPlace(t, shown),
		focus: { id: t.id },
		blurb: githubBlurb(t, opts.contentFailed === true),
		at: t.lastActivityAt,
		resolved: t.resolved,
		last: {
			kind: "person",
			login: t.lastAuthor.login,
			avatarUrl: t.lastAuthor.avatarUrl,
			bot: t.lastAuthor.bot,
		},
		yourTurn: t.yourTurn && !t.resolved,
		outdated: t.outdated,
		unread: false,
		waiting: false,
		...(opts.moved?.has(t.id) ? { moved: true } : {}),
		thread: t,
	}));
}

/** Where an agent thread was asked. */
function askedPlace(t: SpanAgentThread): {
	path: string;
	line: number | null;
	side?: "LEFT" | "RIGHT";
} {
	const a = t.anchor;
	if (a.subject === "file" || a.line === undefined) {
		return { path: a.path, line: null };
	}
	return { path: a.path, line: a.line, side: a.side ?? "RIGHT" };
}

/**
 * The reviewer's agent conversations as rows, every one (resolved too),
 * unsorted. One on a GitHub thread goes where that thread shows; a span
 * question where Files changed shows it (`shown`, by id:
 * shownAgentPlaceables); else where it was asked. The review conversation
 * has no place in the diff: it lives in its drawer, never a row.
 */
export function agentRows(
	threads: readonly AgentThread[],
	shown: ReadonlyMap<string, AgentPlaceable>,
	githubShown: ReadonlyMap<string, ReviewThread>,
	/** The agent threads the reviewer moved (CAR-139). */
	moved?: ReadonlyMap<string, unknown> | null,
): PanelRow[] {
	return threads.filter(isSpanThread).map((t) => {
		const lastMessage = t.messages.at(-1);
		const a = t.anchor;
		const onGithub =
			a.subject === "thread" ? githubShown.get(a.thread) : undefined;
		const p = shown.get(t.id);
		const place = onGithub
			? githubPlace(onGithub, new Map([[onGithub.id, onGithub]]))
			: p
				? placeAt(p.path, p.subject, p.anchor)
				: askedPlace(t);
		// On a GitHub thread: that thread's card, its conversation open.
		const focus =
			a.subject === "thread" && !t.orphaned
				? { id: a.thread, conversation: t.id }
				: { id: t.id };
		return {
			key: `ai:${t.id}`,
			region: "ai" as const,
			id: t.id,
			...place,
			focus,
			blurb: agentBlurb(t),
			openedAt: t.at,
			at: lastMessage?.at ?? t.at,
			resolved: t.resolved,
			last: { kind: "agent", by: lastMessage?.by ?? t.openedBy },
			yourTurn: false,
			outdated: false,
			unread: t.unread,
			waiting: t.waiting,
			...(moved?.has(t.id) ? { moved: true } : {}),
		};
	});
}

const timeOf = (iso: string) => {
	const ms = Date.parse(iso);
	return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
};

/**
 * The panel's rows, each conversation once (CAR-641): an agent
 * conversation on a GitHub thread that has a People row goes on that row,
 * which then dates from the latest activity of them all, says who that
 * was, and is unread or waiting while any of them is. One whose thread has
 * no row (an orphan, GitHub's threads failed) keeps its own under AI.
 * `pending`: the conversations are still read, so each People row says it
 * may yet have some (when they failed, the AI region says so).
 */
export function mergeConversations(
	people: PanelRow[] | null,
	ai: PanelRow[] | null,
	pending: boolean,
): { people: PanelRow[] | null; ai: PanelRow[] | null } {
	if (people === null) return { people, ai };
	if (ai === null) {
		return {
			people: pending
				? people.map((r) => ({ ...r, conversationsPending: true as const }))
				: people,
			ai,
		};
	}
	const threads = new Set(people.map((r) => r.id));
	const on = new Map<string, PanelRow[]>();
	const own: PanelRow[] = [];
	for (const r of ai) {
		if (r.focus.conversation === undefined || !threads.has(r.focus.id)) {
			own.push(r);
			continue;
		}
		on.set(r.focus.id, [...(on.get(r.focus.id) ?? []), r]);
	}
	return {
		people: people.map((r) => {
			const conversations = on.get(r.id);
			if (!conversations) return r;
			conversations.sort(
				(x, y) => timeOf(x.openedAt ?? x.at) - timeOf(y.openedAt ?? y.at) || 0,
			);
			const latest = conversations.reduce<PanelRow>(
				(a, c) => (timeOf(c.at) > timeOf(a.at) ? c : a),
				r,
			);
			return {
				...r,
				at: latest.at,
				last: latest.last,
				unread: conversations.some((c) => c.unread),
				waiting: conversations.some((c) => c.waiting),
				// Resolved with their thread, as the page has it now: a press
				// on Resolve doesn't read the conversations again.
				conversations: conversations.map((c) => ({
					...c,
					resolved: r.resolved,
				})),
			};
		}),
		ai: own,
	};
}

/**
 * The key of the row that shows `key` now: its own, or the People row its
 * conversation went on since (a comment it suggested was posted).
 */
export function shownKey(
	rows: readonly PanelRow[],
	key: string | null,
): string | null {
	if (key === null || rows.some((r) => r.key === key)) return key;
	return (
		rows.find((r) => r.conversations?.some((c) => c.key === key))?.key ?? key
	);
}

/**
 * A resolved People row stays listed while an agent conversation on it has
 * something for the reviewer.
 */
const speaksUp = (r: PanelRow) =>
	r.conversations !== undefined && (r.unread || r.waiting);

/**
 * The rows a region lists: newest activity first (an undated one last),
 * resolved ones only when `showResolved`, or with an unread or waiting
 * agent conversation on them. Nothing else is left out.
 */
export function listedRows(
	rows: readonly PanelRow[],
	showResolved: boolean,
): PanelRow[] {
	return rows
		.filter((r) => showResolved || !r.resolved || speaksUp(r))
		.map((r, i) => ({ r, i, ms: timeOf(r.at) }))
		.sort((x, y) => y.ms - x.ms || x.i - y.i)
		.map(({ r }) => r);
}

/**
 * The rows the panel shows, top to bottom: People, then AI, each as
 * listedRows lists it; a folded region's rows (and one still loading) are
 * left out, as they aren't on screen.
 */
export function panelOrder(
	people: readonly PanelRow[] | null,
	ai: readonly PanelRow[] | null,
	view: { peopleFolded: boolean; aiFolded: boolean; showResolved: boolean },
): PanelRow[] {
	const region = (rows: readonly PanelRow[] | null, folded: boolean) =>
		rows === null || folded ? [] : listedRows(rows, view.showResolved);
	return [...region(people, view.peopleFolded), ...region(ai, view.aiFolded)];
}

/**
 * Where the current row (j/k) is in the panel's order: its key, and its
 * region and activity, so a step still knows where it was once the row
 * leaves the list (resolved and hidden, its region folded).
 */
export interface RowPlace {
	key: string;
	/** 0 in People, 1 in AI. */
	region: number;
	/** Its activity (ms); -Infinity undated, as listedRows sorts it. */
	ms: number;
}

/** The region's place in the panel: People above AI. */
const regionOf = (row: PanelRow) => (row.region === "ai" ? 1 : 0);

export const placeOf = (row: PanelRow): RowPlace => ({
	key: row.key,
	region: regionOf(row),
	ms: timeOf(row.at),
});

/**
 * The row a step goes to in `order` (panelOrder) from `at`: the next one
 * (`dir` 1) or the previous (-1); with no current row the first or the
 * last. At an end, none (no wrap). A current row no longer listed, or
 * listed elsewhere since (new activity sorts it to its region's top), is
 * stepped from where it stood: the next is the first other row not above
 * it (People before AI, newer above), the previous the last one above it.
 * An AI row that went on a People row since is stepped from that row.
 */
export function stepRow(
	order: readonly PanelRow[],
	at: RowPlace | null,
	dir: 1 | -1,
): PanelRow | null {
	if (order.length === 0) return null;
	if (at === null) return (dir === 1 ? order[0] : order.at(-1)) ?? null;
	const key = shownKey(order, at.key);
	const i = order.findIndex((r) => r.key === key);
	const row = order[i];
	if (
		row &&
		(key !== at.key ||
			(regionOf(row) === at.region && timeOf(row.at) === at.ms))
	) {
		return order[i + dir] ?? null;
	}
	const above = (r: PanelRow) => {
		const region = regionOf(r);
		return region !== at.region ? region < at.region : timeOf(r.at) > at.ms;
	};
	const others = order.filter((r) => r.key !== at.key);
	if (dir === 1) return others.find((r) => !above(r)) ?? null;
	return others.findLast(above) ?? null;
}

/** What the page knows of where conversations' cards are (FilesPage). */
export interface FocusWorld {
	/** The diff's file at `path` (old paths too), by index; undefined: none. */
	fileOf: (path: string) => number | undefined;
	/** The "needs eyes" filter hides file `index`. */
	hidden: (index: number) => boolean;
	/** Review threads whose cards are listed after the files (not in the comparison, unplaced on a failure). */
	githubAfter: ReadonlySet<string>;
	/** Agent threads whose cards are listed after the files. */
	agentAfter: ReadonlySet<string>;
	/** The placements are still on their way: a card may yet show anywhere. */
	pending: boolean;
	/**
	 * On a chapter's page (CAR-537): the card that shows a file's line (its
	 * first card without one), undefined when the page shows none
	 * (PageCards.cardFor). Absent on All: each file is its own card.
	 */
	cardFor?: (
		index: number,
		side?: "LEFT" | "RIGHT",
		line?: number,
	) => CardId | undefined;
}

/**
 * What a row's pick does: the file to open (null: none), whether "needs
 * eyes" must let that file show again, and the card to ask for (null: no
 * card can show it in this view; nothing is left pending).
 */
export interface FocusPlan {
	open: number | null;
	unhide: boolean;
	request: PanelRow["focus"] | null;
	/** On a chapter's page: the card that shows the row's line. */
	card?: CardId;
	/**
	 * On a chapter's page that shows nothing of the row's line: All opens
	 * at it (spec "Addresses and links"); nothing opens here.
	 */
	all?: true;
}

export function focusPlan(row: PanelRow, w: FocusWorld): FocusPlan {
	const none = { open: null, unhide: false, request: null };
	const onGithub = row.region === "people" || !!row.focus.conversation;
	const after = onGithub ? w.githubAfter : w.agentAfter;
	if (after.has(row.focus.id)) return { ...none, request: row.focus };
	const file = w.fileOf(row.path);
	if (file !== undefined) {
		const plan = { open: file, unhide: w.hidden(file), request: row.focus };
		if (!w.cardFor) return plan;
		const card =
			row.line === null
				? w.cardFor(file)
				: w.cardFor(file, row.side ?? "RIGHT", row.line);
		return card === undefined
			? { ...none, request: row.focus, all: true }
			: { ...plan, card };
	}
	return w.pending ? { ...none, request: row.focus } : none;
}

/**
 * The agent conversations this view lists: every one but those on a review
 * thread published after the viewed patch set (`later`, by id), left out
 * with their thread. One whose thread isn't listed for any other reason
 * (just deleted here, GitHub's threads failed) stays, as its own row.
 */
export function listedConversations(
	threads: readonly AgentThread[],
	later: ReadonlySet<string>,
): AgentThread[] {
	return threads.filter(
		(t) =>
			t.anchor.subject !== "thread" ||
			t.orphaned === true ||
			!later.has(t.anchor.thread),
	);
}
