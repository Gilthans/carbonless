/**
 * `ReviewChapters` (CAR-34, spec "The agent (MCP)" and "Storage",
 * "Writing"): the one set of functions that reads and changes a review's
 * split, which the MCP tools and the page's routes call. One per session,
 * like ReviewGlossary.
 *
 * Principle 2: nothing here writes a mark or reads one into a decision. A
 * split names rows only; every count comes from the head's line marks, as
 * the `progress` tool counts them.
 *
 * Locking: a write starts the head's patch set (the session's exclusive
 * section) before it enters the store's write chain, never while holding
 * it: the session calls `carried()` from inside that section, and it
 * appends through the same chain. Inside the chain each write is checked
 * again against the events of the tip it lands on, and against the
 * session's head at that moment.
 */
import { monotonicFactory } from "ulid";
import type { AgentIdentity } from "../../shared/agent.js";
import {
	type DiffRows,
	diffRows,
	lineCount,
	meet,
	minus,
	type Side,
} from "../../shared/chapterRows.js";
import {
	CHAPTER_LIMITS,
	type ChapterEntry,
	type ChapterHolds,
	chaptersProblem,
	type FileHold,
	type FlowStep,
	OVERVIEW,
} from "../../shared/chapters.js";
import type { LayoutMap } from "../../shared/layout.js";
import {
	all,
	type LineRanges,
	normalize,
	union,
} from "../../shared/lineRanges.js";
import { marksOf } from "../../shared/pieces.js";
import type { ClusterView, ReviewView } from "../../shared/types.js";
import { stampAfter } from "../agent/store.js";
import { cleanDefinition, cleanName } from "../glossary/store.js";
import {
	type ChaptersEvent,
	type CrbEvent,
	type EventPayload,
	MAX_EVENT_BYTES,
	newEvent,
} from "../review/events.js";
import type { PatchsetRecord } from "../review/fold.js";
import { StaleSnapshotError } from "../review/reviews.js";
import { carryHolds, closedChapters, fitCarry } from "./carry.js";
import {
	type FileEntry,
	type FileLines,
	fileLines,
	resolveEntries,
	type Twice,
	type Unmatched,
} from "./entries.js";
import {
	type ChapterState,
	foldChapters,
	type RawSplit,
	readSplit,
	type SplitRead,
	type TextBy,
} from "./fold.js";
import type { ChaptersStore } from "./store.js";

export type ChaptersAuthor =
	| { kind: "human" }
	| { kind: "ai"; agent: AgentIdentity };

/** The review's head: the session's snapshot. */
export interface ChaptersHead {
	/** The snapshot id. */
	revision: string;
	/** Its head commit. */
	commit: string;
	/** Its patch set's number; null before the first. */
	patchset: number | null;
}

/** A write on another head than the review's. */
export class ChaptersHeadError extends Error {
	constructor(readonly now: { commit: string; patchset: number | null }) {
		super(
			`That is not the review's head: it is now ${now.commit} (${
				now.patchset === null ? "no patch set yet" : `patch set ${now.patchset}`
			}). Read the chapters again before writing.`,
		);
	}
}

/** A refused write: `message` names every fault; `check` is what a dry run would answer. */
export class ChaptersRefusedError extends Error {
	constructor(
		message: string,
		readonly check?: ChaptersCheck,
	) {
		super(message);
	}
}

/** Who wrote a text last, on which patch set, when. */
interface TextAuthorView {
	by: "human" | "ai";
	agent?: AgentIdentity;
	patchset: number;
	/** ISO 8601. */
	at: string;
}

interface ChapterView {
	id: string;
	number?: string;
	title: string;
	intro: string;
	closed?: true;
	housekeeping?: true;
	/** Lines as progress counts them: a file-level change counts none. */
	lines: number;
	reviewed: number;
	crossedOff: number;
	files: FileLines[];
	chapters?: ChapterView[];
	titleBy: TextAuthorView;
	introBy: TextAuthorView;
}

interface LineCounts {
	lines: number;
	reviewed: number;
	crossedOff: number;
}

export interface ChaptersView {
	head: { commit: string; patchset: number | null; newer?: true };
	split: null | {
		by: "human" | "ai";
		agent?: AgentIdentity;
		patchset: number;
		at: string;
		overview: string;
		flow: FlowStep[];
		overviewBy: TextAuthorView;
		flowBy: TextAuthorView;
		chapters: ChapterView[];
		unplaced: FileLines[];
		/** Unplaced's counts: with the top-level chapters', progress's. */
		unplacedLines: LineCounts;
		lines: {
			placed: number;
			total: number;
			reviewed: number;
			crossedOff: number;
		};
		corrections: number;
		/** The carry was computed for this read and is not stored (Task 5). */
		computed?: true;
	};
}

export interface ChaptersCheck {
	stored: boolean;
	chapters: { id: string; number?: string; title: string; lines: number }[];
	lines: { placed: number; total: number };
	unplaced: FileLines[];
	twice: Twice[];
	unmatched: Unmatched[];
	limits: string[];
	/** This write made the head a patch set: for the host, not part of a tool's answer. */
	started?: true;
}

export interface ChapterInput {
	title: string;
	intro: string;
	files?: FileEntry[];
	closed?: boolean;
	housekeeping?: boolean;
	chapters?: ChapterInput[];
}
export interface SetChaptersInput {
	head: string;
	overview: string;
	flow: { step: string; chapter?: string }[];
	chapters: ChapterInput[];
	dryRun?: boolean;
	replace?: boolean;
}
export interface PlaceLinesInput {
	head: string;
	moves: { chapter: string | null; files: FileEntry[] }[];
	dryRun?: boolean;
}
export interface EditChapterInput {
	head: string;
	chapter: string;
	title?: string;
	intro?: string;
	overview?: string;
	flow?: FlowStep[];
}
export interface ArrangeItem {
	id?: string;
	title?: string;
	intro?: string;
	closed?: boolean;
	housekeeping?: boolean;
	chapters?: ArrangeItem[];
}
export interface ArrangeChaptersInput {
	head: string;
	chapters: ArrangeItem[];
	delete?: string[];
}

/** What ReviewChapters takes from the session, as functions. */
export interface ChaptersSource {
	store: ChaptersStore;
	/** The reviewer's slug (the events' actor). */
	slug: string;
	/** The review's head now (synchronous: the session's snapshot). */
	head(): ChaptersHead;
	/**
	 * The head's review as `progress` reads it (its files and marks), its
	 * commit, and whether the PR has a newer head that is no patch set.
	 */
	view(): Promise<{ commit: string; view: ReviewView; newer: boolean }>;
	/** The reviewer's patch sets, read now. */
	patchsets(): Promise<PatchsetRecord[]>;
	/**
	 * Makes the head with snapshot id `revision` a patch set when it is
	 * none (as a first mark does); true when this call started it. A
	 * StaleSnapshotError when the review moved off it.
	 */
	start(revision: string): Promise<boolean>;
	/** A patch set's changed rows (its full diff). */
	rows(record: PatchsetRecord): Promise<DiffRows>;
	/**
	 * The line maps from patch set `from` to patch set `to`, by `to`'s
	 * paths (the layout carry's, Traced.layoutMaps); null with no interdiff.
	 */
	maps(
		from: PatchsetRecord,
		to: PatchsetRecord,
	): Promise<Readonly<Record<string, LayoutMap>> | null>;
}

const nextUlid = monotonicFactory();
const mint = () => nextUlid().toLowerCase();

type Sides = Record<Side, LineRanges>;

/** A file's reviewed and crossed-off rows (a row both counts crossed off). */
interface Marked {
	reviewed: Sides;
	crossed: Sides;
}

const KNOWN = new Set(["reviewed", "crossed-off", "unreviewed"]);

/**
 * The head's marked rows by file, read from its clusters as the `progress`
 * tool reads them (host.ts progressFile): an unknown state marks nothing,
 * a line both reviewed and crossed off counts crossed off.
 */
function markedRows(view: ReviewView): Map<string, Marked> {
	const out = new Map<string, Marked>();
	for (const f of view.files) {
		const into: Marked = out.get(f.path) ?? {
			reviewed: { old: [], new: [] },
			crossed: { old: [], new: [] },
		};
		out.set(f.path, into);
		for (const c of f.clusters as ClusterView[]) {
			if (c.kind !== "lines" || !KNOWN.has(c.state)) continue;
			const removed = c.removed.length;
			const every = all(removed + c.added.length);
			const marks = marksOf(c);
			const crossed = meet(normalize(marks.crossed), every);
			const reviewed = minus(meet(normalize(marks.reviewed), every), crossed);
			const place = (r: LineRanges, to: Sides) => {
				for (const [a, b] of r) {
					if (a < removed) {
						to.old = union(to.old, [
							[c.oldStart + a, c.oldStart + Math.min(b, removed)],
						]);
					}
					if (b > removed) {
						const from = Math.max(a, removed) - removed;
						to.new = union(to.new, [
							[c.newStart + from, c.newStart + b - removed],
						]);
					}
				}
			};
			place(reviewed, into.reviewed);
			place(crossed, into.crossed);
		}
	}
	return out;
}

/** Lines, reviewed and crossed off of some rows of one file. */
function countRows(
	rows: { old?: LineRanges; new?: LineRanges },
	marked: Marked | undefined,
): LineCounts {
	const old = rows.old ?? [];
	const fresh = rows.new ?? [];
	const of = (m: Sides | undefined) =>
		m ? lineCount({ old: meet(old, m.old), new: meet(fresh, m.new) }) : 0;
	return {
		lines: lineCount({ old, new: fresh }),
		reviewed: of(marked?.reviewed),
		crossedOff: of(marked?.crossed),
	};
}

const add = (a: LineCounts, b: LineCounts): LineCounts => ({
	lines: a.lines + b.lines,
	reviewed: a.reviewed + b.reviewed,
	crossedOff: a.crossedOff + b.crossedOff,
});
const ZERO: LineCounts = { lines: 0, reviewed: 0, crossedOff: 0 };

/** Numbers by id: the top level without housekeeping "1", "2"; a subchapter "1.2"; housekeeping and its subchapters none. */
function chapterNumbers(
	chapters: readonly {
		id: string;
		parent: string | null;
		housekeeping: boolean;
	}[],
): Map<string, string> {
	const out = new Map<string, string>();
	let top = 0;
	const subs = new Map<string, number>();
	for (const c of chapters) {
		if (c.parent === null) {
			if (!c.housekeeping) out.set(c.id, String(++top));
			continue;
		}
		const parent = out.get(c.parent);
		if (parent === undefined) continue;
		const k = (subs.get(c.parent) ?? 0) + 1;
		subs.set(c.parent, k);
		out.set(c.id, `${parent}.${k}`);
	}
	return out;
}

const authorView = (t: TextBy): TextAuthorView => ({
	by: t.by,
	...(t.agent ? { agent: t.agent } : {}),
	patchset: t.patchset,
	at: new Date(t.ts).toISOString(),
});

const n = (count: number): string => count.toLocaleString("en-US");

/** Untrusted text in a message: its first 40 characters, quoted, controls escaped. */
const quoted = (text: unknown): string =>
	JSON.stringify(String(text).slice(0, 40)).replace(
		/[\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
		(c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);

/** What a write is built against: read before the store, checked again inside it. */
interface Context {
	head: ChaptersHead;
	view: ReviewView;
	newer: boolean;
	rows: DiffRows;
	/** The patch sets, the head included (as the next one when it is none yet). */
	records: PatchsetRecord[];
	/** What a carry owed into the head needs, read ahead (#owed is synchronous). */
	carry: {
		rows: Map<string, DiffRows>;
		maps: Map<string, Readonly<Record<string, LayoutMap>> | null>;
	};
}

/** One write: the events it stores and its check, or a refusal (thrown). */
interface Built {
	events: ChaptersEvent[];
	summary: string;
	check?: ChaptersCheck;
	/** A set: it replaces the split, so no owed carry is stored before it. */
	replaces?: true;
}

/** The faults of one write, collected. */
interface Faults {
	twice: Twice[];
	unmatched: Unmatched[];
	limits: string[];
}

const hasFault = (f: Faults) =>
	f.twice.length + f.unmatched.length + f.limits.length > 0;

function faultMessage(f: Faults): string {
	const parts: string[] = [];
	for (const t of f.twice) {
		const where = [
			t.old ? `old ${t.old.map(([a, b]) => `${a}-${b}`).join(", ")}` : "",
			t.new ? `new ${t.new.map(([a, b]) => `${a}-${b}`).join(", ")}` : "",
			t.fileChange ? "the file-level change" : "",
		]
			.filter(Boolean)
			.join("; ");
		parts.push(
			`lines given to two chapters (${t.chapters
				.map((c) => c ?? "none")
				.join(" and ")}): ${quoted(t.path)} ${where}`,
		);
	}
	for (const u of f.unmatched) {
		const path =
			typeof u.entry === "object" && u.entry !== null
				? (u.entry as { path?: unknown }).path
				: undefined;
		parts.push(
			`an entry that matches nothing (${u.why}): ${quoted(path ?? "")}`,
		);
	}
	parts.push(...f.limits);
	return `Refused: ${parts.join("; ")}`;
}

const isBool = (v: unknown) => v === undefined || typeof v === "boolean";

/** The text cleaned, or a fault when it is not a string. */
function text(
	value: unknown,
	what: string,
	clean: (s: string) => string,
	faults: string[],
): string {
	if (typeof value !== "string") {
		faults.push(`${what} is not text`);
		return "";
	}
	return clean(value);
}

/** The `old`/`new` range count of holds. */
const rangesOf = (groups: readonly { files: readonly FileHold[] }[]) =>
	groups.reduce(
		(sum, g) =>
			sum +
			g.files.reduce(
				(m, f) => m + (f.old?.length ?? 0) + (f.new?.length ?? 0),
				0,
			),
		0,
	);

/** Limits an event's size would pass, as messages. */
function sizeFaults(e: ChaptersEvent, ranges: number): string[] {
	const out: string[] = [];
	if (ranges > CHAPTER_LIMITS.ranges) {
		out.push(
			`${n(ranges)} ranges in one event: at most ${n(CHAPTER_LIMITS.ranges)}`,
		);
	}
	const bytes = Buffer.byteLength(JSON.stringify(e));
	if (bytes > MAX_EVENT_BYTES) {
		out.push(
			`an event of ${n(bytes)} bytes: at most ${n(MAX_EVENT_BYTES)}; store fewer files at once and place the rest with place_lines`,
		);
	}
	return out;
}

export class ReviewChapters {
	constructor(private readonly source: ChaptersSource) {}

	/** The chapters ref's tip, "" before the first write (`chaptersRev`). */
	revision(): Promise<string> {
		return this.source.store.revision();
	}

	/** The split of the review's head. Never writes. */
	async read(): Promise<ChaptersView> {
		const events = await this.source.store.events();
		const ctx = await this.#context(events);
		const owed = this.#owed(ctx, events);
		const view = this.#view(ctx, owed.events);
		if (owed.carry && view.split) view.split.computed = true;
		return view;
	}

	/**
	 * After a patch set started: stores its carry when its predecessor has
	 * a split and it has no chapters event. Never throws: a failure is
	 * logged, and the next read computes the carry, the next write stores
	 * it first.
	 */
	async carried(): Promise<void> {
		try {
			const events = await this.source.store.events();
			const ctx = await this.#context(events);
			if (ctx.head.patchset === null) return;
			if (!this.#owed(ctx, events).carry) return;
			await this.source.store.append((tip) => {
				const now = this.source.head();
				if (now.revision !== ctx.head.revision) return null;
				const { carry } = this.#owed(ctx, tip);
				if (!carry) return null;
				return { summary: "crb: chapters carried", events: [carry] };
			});
		} catch (error) {
			console.warn(
				`crb: the chapters weren't carried into the new patch set: ${String(error)}`,
			);
		}
	}

	async set(
		input: SetChaptersInput,
		author: ChaptersAuthor,
	): Promise<ChaptersCheck> {
		const head = this.#checkHead(input?.head);
		const plan = this.#planSet(input);
		return this.#write(head, author, input.dryRun === true, plan);
	}

	async place(
		input: PlaceLinesInput,
		author: ChaptersAuthor,
	): Promise<ChaptersCheck> {
		const head = this.#checkHead(input?.head);
		return this.#write(head, author, input.dryRun === true, (ctx, events, by) =>
			this.#buildPlace(input, ctx, events, by),
		);
	}

	async editText(
		input: EditChapterInput,
		author: ChaptersAuthor,
	): Promise<ChaptersView> {
		const head = this.#checkHead(input?.head);
		await this.#write(head, author, false, (ctx, events, by) =>
			this.#buildText(input, ctx, events, by),
		);
		return this.read();
	}

	async arrange(
		input: ArrangeChaptersInput,
		author: ChaptersAuthor,
	): Promise<ChaptersView> {
		const head = this.#checkHead(input?.head);
		const ids = new Map<ArrangeItem, string>();
		await this.#write(head, author, false, (ctx, events, by) =>
			this.#buildArrange(input, ids, ctx, events, by),
		);
		return this.read();
	}

	/** `head` as text against the session's snapshot's commit, before anything else. */
	#checkHead(head: unknown): ChaptersHead {
		const now = this.source.head();
		if (typeof head !== "string" || head !== now.commit) {
			throw new ChaptersHeadError({
				commit: now.commit,
				patchset: now.patchset,
			});
		}
		return now;
	}

	async #context(events?: readonly CrbEvent[]): Promise<Context> {
		const [{ commit, view, newer }, patchsets] = await Promise.all([
			this.source.view(),
			this.source.patchsets(),
		]);
		const now = this.source.head();
		if (view.revision !== now.revision) {
			throw new ChaptersHeadError({
				commit: now.commit,
				patchset: now.patchset,
			});
		}
		const known = patchsets.find((p) => p.revision === view.revision);
		const head: ChaptersHead = {
			revision: view.revision,
			commit,
			patchset: known?.number ?? null,
		};
		const records = known
			? patchsets
			: [
					...patchsets,
					{
						number: patchsets.reduce((m, p) => Math.max(m, p.number), 0) + 1,
						revision: view.revision,
						mergeBase: "",
						head: commit,
						startedAt: 0,
						since: null,
						shape: null,
						baseBranch: null,
						interdiff: null,
					},
				];
		const ctx: Context = {
			head,
			view,
			newer,
			rows: diffRows(view.files),
			records,
			carry: { rows: new Map(), maps: new Map() },
		};
		const chain = this.#chain(
			ctx,
			events ?? (await this.source.store.events()),
		);
		if (chain) {
			await Promise.all([
				...chain.slice(0, -1).map(async (p) => {
					ctx.carry.rows.set(p.revision, await this.source.rows(p));
				}),
				...chain.slice(1).map(async (p, i) => {
					const prev = chain[i] as PatchsetRecord;
					ctx.carry.maps.set(p.revision, await this.source.maps(prev, p));
				}),
			]);
		}
		return ctx;
	}

	/**
	 * When the head has no chapters event of its own: the patch sets from
	 * the latest one that has (with a split) up to the head, whose carries
	 * are owed. Null when none is.
	 */
	#chain(ctx: Context, events: readonly CrbEvent[]): PatchsetRecord[] | null {
		if (ctx.head.patchset === null) return null;
		const sorted = [...ctx.records].sort((a, b) => a.number - b.number);
		const hi = sorted.findIndex((p) => p.revision === ctx.head.revision);
		if (hi <= 0) return null;
		const folded = foldChapters(events, ctx.records);
		const own = (i: number) =>
			folded.get((sorted[i] as PatchsetRecord).revision)?.own ?? 0;
		if (own(hi) > 0) return null;
		let j = hi;
		while (j > 0 && own(j) === 0) j--;
		if (!folded.get((sorted[j] as PatchsetRecord).revision)?.split) return null;
		return sorted.slice(j, hi + 1);
	}

	/**
	 * `events` with the carries owed into the head computed (each patch set
	 * of the chain from its predecessor, chained), and the head's own: the
	 * one a write stores first, and a read shows as computed. Synchronous,
	 * from what #context read ahead; a chain it didn't read ahead (the ref
	 * moved under it) is refused.
	 */
	#owed(
		ctx: Context,
		events: readonly CrbEvent[],
	): { events: CrbEvent[]; carry: ChaptersEvent | null } {
		const chain = this.#chain(ctx, events);
		if (!chain) return { events: [...events], carry: null };
		const out = [...events];
		let carry: ChaptersEvent | null = null;
		for (let k = 1; k < chain.length; k++) {
			const prev = chain[k - 1] as PatchsetRecord;
			const cur = chain[k] as PatchsetRecord;
			const split = foldChapters(out, ctx.records).get(prev.revision)?.split;
			const from = ctx.carry.rows.get(prev.revision);
			const to =
				cur.revision === ctx.head.revision
					? ctx.rows
					: ctx.carry.rows.get(cur.revision);
			const maps = ctx.carry.maps.get(cur.revision);
			if (!split) return { events: [...events], carry: null };
			if (!from || !to || maps === undefined) {
				throw new ChaptersRefusedError(
					"Refused: the chapters changed while this was written; try again",
				);
			}
			const holds = fitCarry(
				carryHolds({
					holds: readSplit(split, from).holds,
					closed: closedChapters(split.chapters),
					maps,
					from,
					to,
				}),
			);
			carry = newEvent(
				"chapters-carried",
				this.source.slug,
				{ patchset: cur.revision, from: prev.revision, holds },
				"auto",
				stampAfter(out),
			) as ChaptersEvent;
			out.push(carry);
		}
		return { events: out, carry };
	}

	/** The head's split as folded from `events`, checked against its rows; null for none. */
	#split(
		ctx: Context,
		events: readonly CrbEvent[],
	): { raw: RawSplit; read: SplitRead } | null {
		const raw = foldChapters(events, ctx.records).get(ctx.head.revision)?.split;
		return raw ? { raw, read: readSplit(raw, ctx.rows) } : null;
	}

	#view(ctx: Context, events: readonly CrbEvent[]): ChaptersView {
		const head: ChaptersView["head"] = {
			commit: ctx.head.commit,
			patchset: ctx.head.patchset,
			...(ctx.newer ? { newer: true as const } : {}),
		};
		if (ctx.head.patchset === null) return { head, split: null };
		const split = this.#split(ctx, events);
		if (!split) return { head, split: null };
		const { raw, read } = split;
		const marked = markedRows(ctx.view);
		const numbers = chapterNumbers(read.chapters);
		const leaf = (c: ChapterState): ChapterView => {
			let counts = ZERO;
			const files: FileLines[] = [];
			for (const h of read.holds.get(c.id) ?? []) {
				counts = add(counts, countRows(h, marked.get(h.path)));
				const all = ctx.rows.get(h.path);
				if (!all) continue;
				files.push(
					fileLines(
						h.path,
						{ old: h.old ?? [], new: h.new ?? [] },
						all,
						h.test === true,
					),
				);
			}
			const number = numbers.get(c.id);
			return {
				id: c.id,
				...(number !== undefined ? { number } : {}),
				title: c.title,
				intro: c.intro,
				...(c.closed ? { closed: true as const } : {}),
				...(c.housekeeping ? { housekeeping: true as const } : {}),
				...counts,
				files,
				titleBy: authorView(c.titleBy),
				introBy: authorView(c.introBy),
			};
		};
		const chapters: ChapterView[] = [];
		for (const c of read.chapters) {
			if (c.parent !== null) continue;
			const subs = read.chapters.filter((s) => s.parent === c.id).map(leaf);
			const view = leaf(c);
			if (subs.length > 0) {
				const sum = subs.reduce(
					(a, s) =>
						add(a, {
							lines: s.lines,
							reviewed: s.reviewed,
							crossedOff: s.crossedOff,
						}),
					ZERO,
				);
				chapters.push({ ...view, ...sum, files: [], chapters: subs });
			} else chapters.push(view);
		}
		let unplacedLines = ZERO;
		const unplaced: FileLines[] = [];
		for (const u of read.unplaced) {
			unplacedLines = add(unplacedLines, countRows(u, marked.get(u.path)));
			const all = ctx.rows.get(u.path);
			if (all) {
				unplaced.push(
					fileLines(u.path, { old: u.old ?? [], new: u.new ?? [] }, all),
				);
			}
		}
		let whole = ZERO;
		for (const [path, rows] of ctx.rows) {
			whole = add(whole, countRows(rows, marked.get(path)));
		}
		return {
			head,
			split: {
				by: raw.setBy.by,
				...(raw.setBy.agent ? { agent: raw.setBy.agent } : {}),
				patchset: raw.setBy.patchset,
				at: new Date(raw.setBy.ts).toISOString(),
				overview: read.overview,
				flow: read.flow,
				overviewBy: authorView(read.overviewBy),
				flowBy: authorView(read.flowBy),
				chapters,
				unplaced,
				unplacedLines,
				lines: {
					placed: read.placed,
					total: read.total,
					reviewed: whole.reviewed,
					crossedOff: whole.crossedOff,
				},
				corrections: read.corrections,
			},
		};
	}

	/** A check of the split `events` fold to, with the write's faults. */
	#check(
		ctx: Context,
		events: readonly CrbEvent[],
		faults: Faults,
		stored: boolean,
	): ChaptersCheck {
		const split = this.#split(ctx, events);
		const read = split?.read;
		const chapters: ChaptersCheck["chapters"] = [];
		const unplaced: FileLines[] = [];
		if (read) {
			const numbers = chapterNumbers(read.chapters);
			const linesOf = (id: string) =>
				(read.holds.get(id) ?? []).reduce((m, h) => m + lineCount(h), 0);
			for (const c of read.chapters) {
				const subs = read.chapters.filter((s) => s.parent === c.id);
				const number = numbers.get(c.id);
				chapters.push({
					id: c.id,
					...(number !== undefined ? { number } : {}),
					title: c.title,
					lines:
						subs.length > 0
							? subs.reduce((m, s) => m + linesOf(s.id), 0)
							: linesOf(c.id),
				});
			}
			for (const u of read.unplaced) {
				const all = ctx.rows.get(u.path);
				if (all) {
					unplaced.push(
						fileLines(u.path, { old: u.old ?? [], new: u.new ?? [] }, all),
					);
				}
			}
		} else {
			for (const [path, all] of ctx.rows) {
				unplaced.push(fileLines(path, { old: all.old, new: all.new }, all));
			}
		}
		let total = 0;
		for (const rows of ctx.rows.values()) total += lineCount(rows);
		return {
			stored,
			chapters,
			lines: { placed: read?.placed ?? 0, total: read?.total ?? total },
			unplaced,
			twice: faults.twice,
			unmatched: faults.unmatched,
			limits: faults.limits,
		};
	}

	/**
	 * Runs a write: built and checked against the events now (a refusal or
	 * a dry run stops there: nothing starts, nothing is stored), then the
	 * head's patch set started when it is none, then built again inside the
	 * store's write chain against the tip it lands on and the session's
	 * head at that moment.
	 */
	async #write(
		head: ChaptersHead,
		author: ChaptersAuthor,
		dryRun: boolean,
		build: (
			ctx: Context,
			events: readonly CrbEvent[],
			by: ChaptersAuthor,
		) => Built,
	): Promise<ChaptersCheck> {
		let events = await this.source.store.events();
		let ctx = await this.#context(events);
		if (ctx.head.revision !== head.revision) {
			throw new ChaptersHeadError({
				commit: ctx.head.commit,
				patchset: ctx.head.patchset,
			});
		}
		let before: Built;
		try {
			before = build(ctx, this.#owed(ctx, events).events, author);
		} catch (error) {
			// A dry run answers what a write would: its check, faults and all.
			if (dryRun && error instanceof ChaptersRefusedError && error.check) {
				return { ...error.check, stored: false };
			}
			throw error;
		}
		if (dryRun) {
			if (!before.check) throw new Error("a dry run without a check");
			return { ...before.check, stored: false };
		}
		let started = false;
		if (ctx.head.patchset === null) {
			try {
				started = await this.source.start(ctx.head.revision);
			} catch (error) {
				if (error instanceof StaleSnapshotError) {
					const now = this.source.head();
					throw new ChaptersHeadError({
						commit: now.commit,
						patchset: now.patchset,
					});
				}
				throw error;
			}
			events = await this.source.store.events();
			ctx = await this.#context(events);
			if (ctx.head.revision !== head.revision || ctx.head.patchset === null) {
				throw new ChaptersHeadError({
					commit: ctx.head.commit,
					patchset: ctx.head.patchset,
				});
			}
		}
		let landed: Built | undefined;
		await this.source.store.append((events) => {
			const now = this.source.head();
			if (now.revision !== ctx.head.revision || now.patchset === null) {
				throw new ChaptersHeadError({
					commit: now.commit,
					patchset: now.patchset,
				});
			}
			// A carry owed into the head is stored first, in the same commit
			// (a set replaces the split: none).
			const owed = this.#owed(ctx, events);
			const built = build(ctx, owed.events, author);
			landed = built;
			return {
				summary: built.summary,
				events:
					owed.carry && !built.replaces
						? [owed.carry, ...built.events]
						: built.events,
			};
		});
		const check = landed?.check ?? before.check;
		if (!check) {
			return {
				stored: true,
				chapters: [],
				lines: { placed: 0, total: 0 },
				unplaced: [],
				twice: [],
				unmatched: [],
				limits: [],
				...(started ? { started: true as const } : {}),
			};
		}
		return {
			...check,
			stored: true,
			...(started ? { started: true as const } : {}),
		};
	}

	#event<T extends ChaptersEvent["type"]>(
		type: T,
		payload: Omit<EventPayload<T>, "agent">,
		by: ChaptersAuthor,
		events: readonly CrbEvent[],
	): ChaptersEvent {
		return newEvent(
			type,
			this.source.slug,
			{
				...payload,
				...(by.kind === "ai" ? { agent: by.agent } : {}),
			} as EventPayload<T>,
			type === "chapters-carried" ? "auto" : by.kind,
			stampAfter(events),
		) as ChaptersEvent;
	}

	/** `set`'s tree, flow and entries, cleaned and checked once; built per tip. */
	#planSet(
		input: SetChaptersInput,
	): (ctx: Context, events: readonly CrbEvent[], by: ChaptersAuthor) => Built {
		const limits: string[] = [];
		const entries: ChapterEntry[] = [];
		const asks: { chapter: string; files: FileEntry[] }[] = [];
		const byNumber = new Map<string, string>();
		const tops = Array.isArray(input?.chapters) ? input.chapters : [];
		if (!Array.isArray(input?.chapters)) limits.push("chapters is not a list");
		let top = 0;
		const entryOf = (
			c: ChapterInput,
			parent: string | undefined,
			where: string,
		): string => {
			const id = mint();
			if (typeof c !== "object" || c === null) {
				limits.push(`chapter ${where} is not an object`);
				return id;
			}
			const title = text(
				c.title,
				`chapter ${where}'s title`,
				cleanName,
				limits,
			);
			const intro = text(
				c.intro ?? "",
				`chapter ${where}'s intro`,
				cleanDefinition,
				limits,
			);
			if (!isBool(c.closed) || !isBool(c.housekeeping)) {
				limits.push(
					`chapter ${where}: closed and housekeeping are true or false`,
				);
			}
			entries.push({
				id,
				...(parent !== undefined ? { parent } : {}),
				title,
				intro,
				...(c.closed === true ? { closed: true as const } : {}),
				...(c.housekeeping === true ? { housekeeping: true as const } : {}),
			});
			return id;
		};
		for (const [i, c] of tops.entries()) {
			const isHk = c?.housekeeping === true;
			const number = isHk ? undefined : String(++top);
			const where = number ?? `housekeeping (${i + 1})`;
			const id = entryOf(c, undefined, where);
			if (number !== undefined) byNumber.set(number, id);
			const subs = c?.chapters;
			if (subs !== undefined && !Array.isArray(subs)) {
				limits.push(`chapter ${where}'s chapters is not a list`);
			}
			const hasSubs = Array.isArray(subs) && subs.length > 0;
			if (hasSubs && c.files !== undefined && c.files.length > 0) {
				limits.push(
					`chapter ${where} has both subchapters and files: a chapter with subchapters holds no lines`,
				);
			}
			if (hasSubs) {
				for (const [k, s] of (subs as ChapterInput[]).entries()) {
					const subWhere =
						number !== undefined ? `${number}.${k + 1}` : `${where}.${k + 1}`;
					const sid = entryOf(s, id, subWhere);
					if (number !== undefined) byNumber.set(subWhere, sid);
					if (s?.chapters !== undefined && s.chapters.length > 0) {
						limits.push(
							`chapter ${subWhere} has subchapters: two levels at most`,
						);
					}
					if (s?.housekeeping === true) {
						limits.push(
							`chapter ${subWhere} is housekeeping: housekeeping is a top-level chapter`,
						);
					}
					if (Array.isArray(s?.files))
						asks.push({ chapter: sid, files: s.files });
					else if (s?.files !== undefined)
						limits.push(`chapter ${subWhere}'s files is not a list`);
				}
			} else if (Array.isArray(c?.files)) {
				asks.push({ chapter: id, files: c.files });
			} else if (c?.files !== undefined) {
				limits.push(`chapter ${where}'s files is not a list`);
			}
		}
		const overview = text(
			input?.overview ?? "",
			"the overview",
			cleanDefinition,
			limits,
		);
		const flow: FlowStep[] = [];
		if (input?.flow !== undefined && !Array.isArray(input.flow)) {
			limits.push("the flow is not a list");
		}
		for (const [i, s] of (Array.isArray(input?.flow)
			? input.flow
			: []
		).entries()) {
			const step = text(s?.step, `flow step ${i + 1}`, cleanName, limits);
			if (s?.chapter === undefined) {
				flow.push({ step });
				continue;
			}
			const id =
				typeof s.chapter === "string" ? byNumber.get(s.chapter) : undefined;
			if (id === undefined) {
				limits.push(
					`flow step ${i + 1} names chapter ${quoted(s.chapter)}, which this call doesn't have`,
				);
				flow.push({ step });
			} else flow.push({ step, chapter: id });
		}
		const problem = chaptersProblem({ chapters: entries, overview, flow });
		if (problem) limits.push(problem);
		return (ctx, events, by) => {
			const resolved = resolveEntries(asks, ctx.rows);
			const faults: Faults = {
				twice: resolved.twice,
				unmatched: resolved.unmatched,
				limits: [...limits],
			};
			const holds: ChapterHolds[] = resolved.holds.map((h) => ({
				chapter: h.chapter as string,
				files: h.files,
			}));
			const had = this.#split(ctx, events);
			if (had && input.replace !== true) {
				faults.limits.push(
					`This replaces ${n(had.read.chapters.length)} chapters and ${n(had.read.corrections)} of the reviewer's corrections: send replace: true to replace them`,
				);
			}
			const event = this.#event(
				"chapters-set",
				{
					patchset: ctx.head.revision,
					overview,
					flow,
					chapters: entries,
					holds,
				},
				by,
				events,
			);
			faults.limits.push(...sizeFaults(event, rangesOf(holds)));
			return {
				...this.#finish(ctx, events, [event], faults, "crb: chapters set"),
				replaces: true,
			};
		};
	}

	/** The check of `events` plus `mine`; refused (thrown) on a fault. */
	#finish(
		ctx: Context,
		events: readonly CrbEvent[],
		mine: ChaptersEvent[],
		faults: Faults,
		summary: string,
	): Built {
		const valid = !hasFault(faults);
		const check = this.#check(
			ctx,
			valid ? [...events, ...mine] : events,
			faults,
			false,
		);
		if (!valid) throw new ChaptersRefusedError(faultMessage(faults), check);
		return { events: mine, summary, check };
	}

	#buildPlace(
		input: PlaceLinesInput,
		ctx: Context,
		events: readonly CrbEvent[],
		by: ChaptersAuthor,
	): Built {
		const split = this.#split(ctx, events);
		if (!split) {
			throw new ChaptersRefusedError(
				"Refused: the head has no split; store one with set_chapters first",
			);
		}
		const faults: Faults = { twice: [], unmatched: [], limits: [] };
		const moves = Array.isArray(input?.moves) ? input.moves : [];
		if (!Array.isArray(input?.moves) || moves.length === 0) {
			faults.limits.push("no moves");
		}
		const tree = new Map(split.read.chapters.map((c) => [c.id, c]));
		const parents = new Set(
			split.read.chapters.flatMap((c) => (c.parent !== null ? [c.parent] : [])),
		);
		const asks: { chapter: string | null; files: FileEntry[] }[] = [];
		for (const [i, m] of moves.entries()) {
			const chapter = m?.chapter;
			if (chapter !== null) {
				if (typeof chapter !== "string" || !tree.has(chapter)) {
					faults.limits.push(
						`move ${i + 1}: chapter ${quoted(chapter)} is not in the split`,
					);
					continue;
				}
				if (parents.has(chapter)) {
					faults.limits.push(
						`move ${i + 1}: chapter ${chapter} has subchapters: place lines in one of them`,
					);
					continue;
				}
			}
			if (!Array.isArray(m?.files)) {
				faults.limits.push(`move ${i + 1}: files is not a list`);
				continue;
			}
			asks.push({ chapter, files: m.files });
		}
		const held = new Map<string, Sides>();
		for (const files of split.read.holds.values()) {
			for (const h of files) {
				const had = held.get(h.path) ?? { old: [], new: [] };
				held.set(h.path, {
					old: union(had.old, h.old ?? []),
					new: union(had.new, h.new ?? []),
				});
			}
		}
		const resolved = resolveEntries(asks, ctx.rows, held);
		faults.twice.push(...resolved.twice);
		faults.unmatched.push(...resolved.unmatched);
		const placed = resolved.holds.filter((h) => h.files.length > 0);
		if (placed.length === 0 && !hasFault(faults)) {
			faults.limits.push("nothing to place");
		}
		const event = this.#event(
			"rows-placed",
			{ patchset: ctx.head.revision, moves: placed },
			by,
			events,
		);
		const ranges = rangesOf(placed);
		if (ranges > CHAPTER_LIMITS.ranges) {
			// Which entry took so much: a whole file or its rest.
			for (const a of asks) {
				for (const e of a.files) {
					const f =
						e && typeof e.path === "string" ? ctx.rows.get(e.path) : undefined;
					if (!f || (e.whole !== true && e.rest !== true)) continue;
					const runs = f.old.length + f.new.length;
					if (runs > CHAPTER_LIMITS.ranges) {
						faults.limits.push(
							`${quoted(e.path)} has ${n(runs)} separate changed runs, more than one call places (${n(CHAPTER_LIMITS.ranges)}): place it by line ranges, in several calls`,
						);
					}
				}
			}
		}
		faults.limits.push(...sizeFaults(event, ranges));
		return this.#finish(
			ctx,
			events,
			[event],
			faults,
			"crb: chapter rows placed",
		);
	}

	#buildText(
		input: EditChapterInput,
		ctx: Context,
		events: readonly CrbEvent[],
		by: ChaptersAuthor,
	): Built {
		const split = this.#split(ctx, events);
		if (!split) {
			throw new ChaptersRefusedError(
				"Refused: the head has no split; store one with set_chapters first",
			);
		}
		const limits: string[] = [];
		const has = (k: keyof EditChapterInput) => input?.[k] !== undefined;
		const chapter = input?.chapter;
		const ids = new Set(split.read.chapters.map((c) => c.id));
		let payload: Omit<EventPayload<"chapter-text">, "agent">;
		if (chapter === OVERVIEW) {
			if (has("title") || has("intro")) {
				limits.push("the overview takes overview and flow, not title or intro");
			}
			if (!has("overview") && !has("flow")) limits.push("nothing to change");
			const overview = has("overview")
				? text(input.overview, "the overview", cleanDefinition, limits)
				: undefined;
			let flow: FlowStep[] | undefined;
			if (has("flow")) {
				if (!Array.isArray(input.flow)) limits.push("the flow is not a list");
				flow = [];
				for (const [i, s] of (Array.isArray(input.flow)
					? input.flow
					: []
				).entries()) {
					const step = text(s?.step, `flow step ${i + 1}`, cleanName, limits);
					if (s?.chapter === undefined) flow.push({ step });
					else if (typeof s.chapter !== "string" || !ids.has(s.chapter)) {
						limits.push(
							`flow step ${i + 1} names chapter ${quoted(s.chapter)}, which is not in the split`,
						);
					} else flow.push({ step, chapter: s.chapter });
				}
			}
			const problem = chaptersProblem({
				...(overview !== undefined ? { overview } : {}),
				...(flow !== undefined ? { flow } : {}),
			});
			if (problem) limits.push(problem);
			payload = {
				patchset: ctx.head.revision,
				chapter: OVERVIEW,
				...(overview !== undefined ? { overview } : {}),
				...(flow !== undefined ? { flow } : {}),
			};
		} else {
			if (typeof chapter !== "string" || !ids.has(chapter)) {
				throw new ChaptersRefusedError(
					`Refused: chapter ${quoted(chapter)} is not in the split`,
				);
			}
			if (has("overview") || has("flow")) {
				limits.push("a chapter takes title and intro, not overview or flow");
			}
			if (!has("title") && !has("intro")) limits.push("nothing to change");
			const title = has("title")
				? text(input.title, "the title", cleanName, limits)
				: undefined;
			const intro = has("intro")
				? text(input.intro, "the intro", cleanDefinition, limits)
				: undefined;
			const problem = chaptersProblem({
				chapters: [
					{
						id: chapter,
						...(title !== undefined ? { title } : {}),
						...(intro !== undefined ? { intro } : {}),
					},
				],
			});
			if (problem) limits.push(problem);
			payload = {
				patchset: ctx.head.revision,
				chapter,
				...(title !== undefined ? { title } : {}),
				...(intro !== undefined ? { intro } : {}),
			};
		}
		const event = this.#event("chapter-text", payload, by, events);
		return this.#finish(
			ctx,
			events,
			[event],
			{ twice: [], unmatched: [], limits },
			"crb: chapter text",
		);
	}

	#buildArrange(
		input: ArrangeChaptersInput,
		ids: Map<ArrangeItem, string>,
		ctx: Context,
		events: readonly CrbEvent[],
		by: ChaptersAuthor,
	): Built {
		const split = this.#split(ctx, events);
		if (!split) {
			throw new ChaptersRefusedError(
				"Refused: the head has no split; store one with set_chapters first",
			);
		}
		const limits: string[] = [];
		const existing = new Map(split.read.chapters.map((c) => [c.id, c]));
		const deleted = new Set<string>();
		if (input?.delete !== undefined && !Array.isArray(input.delete)) {
			limits.push("delete is not a list");
		}
		for (const d of Array.isArray(input?.delete) ? input.delete : []) {
			if (typeof d !== "string" || !existing.has(d)) {
				limits.push(`delete names ${quoted(d)}, which is not in the split`);
			} else deleted.add(d);
		}
		const listed = new Set<string>();
		const entries: EventPayload<"chapters-arranged">["chapters"] = [];
		const entryOf = (
			item: ArrangeItem,
			parent: string | undefined,
		): string | null => {
			if (typeof item !== "object" || item === null) {
				limits.push("an item that is not an object");
				return null;
			}
			if (!isBool(item.closed) || !isBool(item.housekeeping)) {
				limits.push("closed and housekeeping are true or false");
			}
			const title =
				item.title !== undefined
					? text(item.title, "a title", cleanName, limits)
					: undefined;
			const intro =
				item.intro !== undefined
					? text(item.intro, "an intro", cleanDefinition, limits)
					: undefined;
			let id: string;
			let old: ChapterState | undefined;
			if (item.id !== undefined) {
				if (typeof item.id !== "string" || !existing.has(item.id)) {
					limits.push(`chapter ${quoted(item.id)} is not in the split`);
					return null;
				}
				id = item.id;
				old = existing.get(id);
				if (listed.has(id)) {
					limits.push(`chapter ${id} is listed twice`);
					return null;
				}
				if (deleted.has(id)) {
					limits.push(`chapter ${id} is both listed and deleted`);
				}
			} else {
				if (title === undefined) {
					limits.push("a new chapter needs a title");
					return null;
				}
				id = ids.get(item) ?? mint();
				ids.set(item, id);
			}
			listed.add(id);
			const closed = item.closed ?? old?.closed ?? false;
			const housekeeping = item.housekeeping ?? old?.housekeeping ?? false;
			entries.push({
				id,
				...(parent !== undefined ? { parent } : {}),
				...(closed === true ? { closed: true as const } : {}),
				...(housekeeping === true ? { housekeeping: true as const } : {}),
				...(title !== undefined ? { title } : {}),
				...(intro !== undefined ? { intro } : {}),
			});
			return id;
		};
		if (!Array.isArray(input?.chapters)) limits.push("chapters is not a list");
		for (const item of Array.isArray(input?.chapters) ? input.chapters : []) {
			const id = entryOf(item, undefined);
			if (id === null || item.chapters === undefined) continue;
			if (!Array.isArray(item.chapters)) {
				limits.push(`chapter ${id}'s chapters is not a list`);
				continue;
			}
			for (const sub of item.chapters) {
				const sid = entryOf(sub, id);
				if (
					sid !== null &&
					sub.chapters !== undefined &&
					sub.chapters.length > 0
				) {
					limits.push(`chapter ${sid} has subchapters: two levels at most`);
				}
			}
		}
		const missing = [...existing.keys()].filter(
			(id) => !listed.has(id) && !deleted.has(id),
		);
		if (missing.length > 0) {
			limits.push(
				`chapters in neither the list nor delete (added after you read the split?): ${missing.join(", ")}`,
			);
		}
		const problem = chaptersProblem({ chapters: entries });
		if (problem) limits.push(problem);
		const event = this.#event(
			"chapters-arranged",
			{ patchset: ctx.head.revision, chapters: entries },
			by,
			events,
		);
		return this.#finish(
			ctx,
			events,
			[event],
			{ twice: [], unmatched: [], limits },
			"crb: chapters arranged",
		);
	}
}
