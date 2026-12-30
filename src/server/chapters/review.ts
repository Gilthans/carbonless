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
import { diffRows } from "../../shared/chapterRows.js";
import type { ChapterHolds, SplitPage } from "../../shared/chapters.js";
import { stampAfter } from "../agent/store.js";
import { oneError } from "../oneError.js";
import {
	type ChaptersEvent,
	type CrbEvent,
	isChaptersEvent,
	newEvent,
} from "../review/events.js";
import type { PatchsetRecord } from "../review/fold.js";
import { StaleSnapshotError } from "../review/reviews.js";
import { carryHolds, closedChapters, fitCarry } from "./carry.js";
import { foldChapters, readSplit } from "./fold.js";
import { pageOf } from "./page.js";

export type {
	ArrangeChaptersInput,
	ChapterInput,
	ChaptersAt,
	ChaptersAuthor,
	ChaptersCheck,
	ChaptersHead,
	ChaptersSource,
	ChaptersTarget,
	ChaptersView,
	EditChapterInput,
	PlaceLinesInput,
	SetChaptersInput,
} from "./types.js";
export {
	ChaptersBehindError,
	ChaptersCarryError,
	ChaptersHeadError,
	ChaptersRefusedError,
} from "./types.js";

import type {
	ArrangeChaptersInput,
	ArrangeItem,
	Built,
	ChaptersAt,
	ChaptersAuthor,
	ChaptersCheck,
	ChaptersHead,
	ChaptersSource,
	ChaptersTarget,
	ChaptersView,
	Context,
	EditChapterInput,
	PlaceLinesInput,
	SetChaptersInput,
	SplitContext,
} from "./types.js";
import {
	ChaptersBehindError,
	ChaptersCarryError,
	ChaptersHeadError,
	ChaptersRefusedError,
} from "./types.js";
import { viewOf } from "./view.js";
import { buildArrange, buildPlace, buildText, planSet } from "./writes.js";

type Folded = ReturnType<typeof foldChapters>;

export class ReviewChapters {
	constructor(private readonly source: ChaptersSource) {}

	/** Once the chapters' writes under way have ended (CAR-601). */
	settled(): Promise<void> {
		return this.source.store.settled();
	}

	/** The ref's tip each array of events was read at (the fold cache's key). */
	readonly #tips = new WeakMap<readonly CrbEvent[], string>();
	/** One fold, of the events read at one tip over one list of patch sets. */
	#folded: { key: string; value: Folded } | null = null;
	/**
	 * The chapters a push emptied (#emptiedByPush), by the ref's tip, the
	 * patch sets and the pair read: the previous patch set's rows, its
	 * split's read and the folds are done once per pair. Only one tip's
	 * are kept: a chapters write or a new patch set drops them.
	 */
	#emptied: { tip: string; byPair: Map<string, Set<string>> } | null = null;

	/** The ref's events, remembered with their tip. */
	async #events(): Promise<CrbEvent[]> {
		const { tip, events } = await this.source.store.read();
		this.#tips.set(events, tip);
		return events;
	}

	/** foldChapters, cached for the events of the ref's tip: a read and a write fold them several times. */
	#fold(
		events: readonly CrbEvent[],
		records: readonly PatchsetRecord[],
	): Folded {
		const tip = this.#tips.get(events);
		if (tip === undefined) return foldChapters(events, records);
		const key = `${tip}\0${records.map((r) => `${r.number}:${r.revision}`).join(",")}`;
		if (this.#folded?.key === key) return this.#folded.value;
		const value = foldChapters(events, records);
		this.#folded = { key, value };
		return value;
	}

	/** The chapters ref's tip, "" before the first write (`chaptersRev`). */
	revision(): Promise<string> {
		return this.source.store.revision();
	}

	/** The split of the review's head. Never writes. */
	async read(): Promise<ChaptersView> {
		const events = await this.#events();
		let ctx: Context;
		try {
			ctx = await this.#context(events);
		} catch (error) {
			// The session moved while it was read (a patch set started):
			// once more, on where it is now.
			if (!(error instanceof ChaptersHeadError)) throw error;
			ctx = await this.#context(events);
		}
		const owed = this.#owed(ctx, events);
		const view = viewOf(ctx, owed.events);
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
			// No ref, no split to carry: one read of the tip, nothing more.
			if ((await this.source.store.revision()) === "") return;
			const events = await this.#events();
			const ctx = await this.#context(events);
			if (ctx.head.patchset === null) return;
			const owed = this.#owed(ctx, events).carry;
			if (!owed) return;
			await this.source.store.append((tip) => {
				const now = this.source.head();
				if (now.revision !== ctx.head.revision) return null;
				// The tip read before: the carry computed then.
				const same =
					tip.length === events.length && tip.at(-1)?.id === events.at(-1)?.id;
				const carry = same ? owed : this.#owed(ctx, tip).carry;
				if (!carry) return null;
				return { summary: "crb: chapters carried", events: [carry] };
			});
		} catch (error) {
			const cause =
				error instanceof Error && error.cause !== undefined
					? ` (${oneError(error.cause)})`
					: "";
			console.warn(
				`crb: the chapters weren't carried into the new patch set: ${oneError(error)}${cause}`,
			);
		}
	}

	async set(
		input: SetChaptersInput,
		author: ChaptersAuthor,
	): Promise<ChaptersCheck> {
		await this.#checkBehind();
		const head = this.#checkHead(input?.head);
		const plan = planSet(this.source.slug, input);
		// A set owes no carry (it replaces the split): one that can't be
		// computed doesn't stop it.
		return this.#write(head, author, input.dryRun === true, plan, true);
	}

	async place(
		input: PlaceLinesInput,
		author: ChaptersAuthor,
	): Promise<ChaptersCheck> {
		await this.#checkBehind();
		const head = this.#checkHead(input?.head);
		return this.#write(head, author, input.dryRun === true, (ctx, events, by) =>
			buildPlace(this.source.slug, input, ctx, events, by),
		);
	}

	async editText(
		input: EditChapterInput,
		author: ChaptersAuthor,
	): Promise<ChaptersView> {
		await this.#checkBehind();
		const head = this.#checkHead(input?.head);
		await this.#write(head, author, false, (ctx, events, by) =>
			buildText(this.source.slug, input, ctx, events, by),
		);
		return this.read();
	}

	async arrange(
		input: ArrangeChaptersInput,
		author: ChaptersAuthor,
	): Promise<ChaptersView> {
		await this.#checkBehind();
		const head = this.#checkHead(input?.head);
		const ids = new Map<ArrangeItem, string>();
		await this.#write(head, author, false, (ctx, events, by) =>
			buildArrange(this.source.slug, input, ids, ctx, events, by),
		);
		return this.read();
	}

	/**
	 * A session that is behind refuses every write, before the caller's
	 * `head` is compared: its two heads would each name the other.
	 */
	async #checkBehind(): Promise<void> {
		const now = this.source.head();
		if (now.patchset === null) return;
		const latest = (await this.source.patchsets()).reduce(
			(m, p) => Math.max(m, p.number),
			0,
		);
		if (latest > now.patchset) {
			throw new ChaptersBehindError(now.patchset, latest);
		}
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

	/**
	 * A session that is behind (another crb on the clone started a newer
	 * patch set) writes nothing: its head is read-only, as marks are there.
	 */
	#checkNewest(ctx: Context): void {
		const newest = ctx.records.reduce<PatchsetRecord | null>(
			(m, p) => (m === null || p.number > m.number ? p : m),
			null,
		);
		if (newest && newest.revision !== ctx.head.revision) {
			throw new ChaptersBehindError(ctx.head.patchset ?? 0, newest.number);
		}
	}

	async #context(
		events: readonly CrbEvent[],
		{ lenient = false }: { lenient?: boolean } = {},
	): Promise<Context> {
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
		const { head, records } = onRecords(patchsets, view.revision, commit);
		const ctx: Context = {
			head,
			view,
			newer,
			rows: diffRows(view.files),
			records,
			carry: { rows: new Map(), maps: new Map() },
			fold: (e) => this.#fold(e, records),
		};
		await this.#readAhead(ctx, events, lenient);
		return ctx;
	}

	/**
	 * What a carry owed into the head needs (the chain's rows and maps),
	 * read into `ctx.carry`. A failure is ChaptersCarryError, naming the
	 * head's patch set (its stand-in's number when it is none yet); with
	 * `lenient` (a set, which owes no carry) the carry is marked broken.
	 */
	async #readAhead(
		ctx: SplitContext,
		events: readonly CrbEvent[],
		lenient: boolean,
	): Promise<void> {
		const chain = this.#chain(ctx, events);
		if (!chain) return;
		try {
			await Promise.all([
				...chain.slice(0, -1).map(async (p) => {
					ctx.carry.rows.set(p.revision, await this.source.rows(p));
				}),
				...chain.slice(1).map(async (p, i) => {
					const prev = chain[i] as PatchsetRecord;
					ctx.carry.maps.set(p.revision, await this.source.maps(prev, p));
				}),
			]);
		} catch (cause) {
			if (!lenient) {
				const number =
					ctx.records.find((r) => r.revision === ctx.head.revision)?.number ??
					0;
				throw new ChaptersCarryError(number, cause);
			}
			ctx.carry.broken = true;
		}
	}

	/**
	 * A patch set's snapshot, by number: a RangeError for one the reviewer
	 * hasn't (the list is in memory: no process).
	 */
	async #patchsetAt(number: number): Promise<ChaptersAt> {
		const record = (await this.source.patchsets()).find(
			(p) => p.number === number,
		);
		if (!record) throw new RangeError(`No patch set ${number}`);
		return { revision: record.revision, commit: record.head };
	}

	/**
	 * The ref's events and the snapshot a read of `target` is of, with the
	 * patch sets its fold runs over (a head that is no patch set yet as the
	 * next one). The session's head is taken before any await; a patch set
	 * is checked first, with or without a ref; a viewed head is resolved
	 * only when there is a ref (a review without a split pays no process
	 * for it). Null with no ref.
	 */
	async #readOf(target?: ChaptersTarget): Promise<{
		events: CrbEvent[];
		head: ChaptersHead;
		records: PatchsetRecord[];
	} | null> {
		const now = target ? null : this.source.head();
		const record =
			target && "patchset" in target
				? await this.#patchsetAt(target.patchset)
				: null;
		const events = await this.#events();
		if (this.#tips.get(events) === "") return null;
		const at =
			now ??
			record ??
			(await this.source.viewed((target as { head: string }).head));
		const patchsets = await this.source.patchsets();
		return { events, ...onRecords(patchsets, at.revision, at.commit) };
	}

	/**
	 * The chapters ref's tip and whether the snapshot `at` (the one a
	 * review answer is built from; the session's head, taken now, without
	 * it) has a split, from one read of the tip: with no ref, nothing more
	 * is read; else the fold (cached by tip), never a carry, never a diff.
	 * A head that is no patch set has one when the latest patch set has.
	 */
	async info(at?: ChaptersAt): Promise<{ rev: string; split: boolean }> {
		const where = at ?? this.source.head();
		const events = await this.#events();
		const rev = this.#tips.get(events) ?? "";
		if (rev === "") return { rev, split: false };
		const patchsets = await this.source.patchsets();
		const { head, records } = onRecords(
			patchsets,
			where.revision,
			where.commit,
		);
		const split = this.#fold(events, records).get(head.revision)?.split;
		return { rev, split: Boolean(split) };
	}

	/** Whether `page(target)` would answer a split. No diff is read. */
	async has(target?: ChaptersTarget): Promise<boolean> {
		const read = await this.#readOf(target);
		if (!read) return false;
		const { events, head, records } = read;
		return Boolean(this.#fold(events, records).get(head.revision)?.split);
	}

	/**
	 * The split as the page reads it: of the review's head by default, of
	 * an earlier patch set as it was when that patch set ended, or of a
	 * viewed head that is no patch set yet (the carry from the latest
	 * patch set, computed). Null with no split. Never writes. A carry that
	 * can't be computed is ChaptersCarryError, never null.
	 */
	async page(target?: ChaptersTarget): Promise<SplitPage | null> {
		const read = await this.#readOf(target);
		if (!read) return null;
		const { events, head, records } = read;
		const fold = (e: readonly CrbEvent[]) => this.#fold(e, records);
		// No split there (none made, or removed): no diff is read.
		if (!fold(events).get(head.revision)?.split) return null;
		const record = records.find((r) => r.revision === head.revision);
		if (!record) throw new Error("the head has no record");
		const ctx: SplitContext = {
			head,
			rows: await this.source.rows(record),
			records,
			carry: { rows: new Map(), maps: new Map() },
			fold,
		};
		await this.#readAhead(ctx, events, false);
		const owed = this.#owed(ctx, events).events;
		return pageOf(ctx, owed, await this.#emptiedOnce(ctx, events, owed));
	}

	/** #emptiedByPush, kept per ref tip, patch sets and head (a failure isn't kept). */
	async #emptiedOnce(
		ctx: SplitContext,
		events: readonly CrbEvent[],
		owed: readonly CrbEvent[],
	): Promise<Set<string>> {
		const tip = this.#tips.get(events);
		if (tip === undefined) return this.#emptiedByPush(ctx, events, owed);
		const pair = `${ctx.head.revision}\0${ctx.records
			.map((r) => `${r.number}:${r.revision}`)
			.join(",")}`;
		if (this.#emptied?.tip !== tip) {
			this.#emptied = { tip, byPair: new Map() };
		}
		const kept = this.#emptied;
		const had = kept.byPair.get(pair);
		if (had) return had;
		let failed = false;
		const out = await this.#emptiedByPush(ctx, events, owed, () => {
			failed = true;
		});
		if (!failed && this.#emptied === kept) kept.byPair.set(pair, out);
		return out;
	}

	/**
	 * The chapters the push emptied (CAR-538): each held a row when the
	 * patch set before `ctx.head` ended (as a read of that patch set shows
	 * it, its carry computed when it owes one) and holds none in the head's
	 * split as the carry left it, before the head's own events. A chapter
	 * the head's own events emptied (a place, an arrange) is not one; one
	 * they refilled holds rows, so it isn't emptied either. None for PS1,
	 * and none when it can't be read (logged; no chapter then reads
	 * emptied: the flag never hides or marks a line).
	 */
	async #emptiedByPush(
		ctx: SplitContext,
		events: readonly CrbEvent[],
		owed: readonly CrbEvent[],
		onFailure?: () => void,
	): Promise<Set<string>> {
		const number = ctx.records.find(
			(r) => r.revision === ctx.head.revision,
		)?.number;
		if (number === undefined) return new Set();
		const prev = ctx.records
			.filter((r) => r.number < number)
			.reduce<PatchsetRecord | null>(
				(best, r) => (best && best.number > r.number ? best : r),
				null,
			);
		if (!prev) return new Set();
		try {
			const before: SplitContext = {
				head: {
					revision: prev.revision,
					commit: prev.head,
					patchset: prev.number,
				},
				rows:
					ctx.carry.rows.get(prev.revision) ?? (await this.source.rows(prev)),
				records: ctx.records,
				carry: { rows: new Map(), maps: new Map() },
				fold: ctx.fold,
			};
			// The head's carries already hold the patch set's when it owed one.
			let folded = ctx.fold(owed).get(prev.revision);
			if (!folded?.carried && (folded?.own ?? 0) === 0) {
				await this.#readAhead(before, events, false);
				folded = ctx.fold(this.#owed(before, events).events).get(prev.revision);
			}
			const split = folded?.split;
			if (!split) return new Set();
			const held = new Set<string>();
			for (const [id, files] of readSplit(split, before.rows).holds) {
				if (files.length > 0) held.add(id);
			}
			if (held.size === 0) return held;
			// The head's split as the carry left it: its own events dropped
			// but its carries (the first from its predecessor applies first).
			const carriedOnly = owed.filter(
				(e) =>
					!isChaptersEvent(e) ||
					e.patchset !== ctx.head.revision ||
					e.type === "chapters-carried",
			);
			const after = ctx.fold(carriedOnly).get(ctx.head.revision)?.split;
			if (!after) return new Set();
			for (const [id, files] of readSplit(after, ctx.rows).holds) {
				if (files.length > 0) held.delete(id);
			}
			return held;
		} catch (error) {
			logEmptiedFailure(error);
			onFailure?.();
			return new Set();
		}
	}

	/**
	 * When the head has no chapters event of its own: the patch sets from
	 * the latest one that has (with a split) up to the head, whose carries
	 * are owed. Null when none is.
	 */
	#chain(
		ctx: SplitContext,
		events: readonly CrbEvent[],
	): PatchsetRecord[] | null {
		// A head that is no patch set yet is its stand-in record (the next
		// one): reads and writes on it see the carry it will owe.
		const sorted = [...ctx.records].sort((a, b) => a.number - b.number);
		const hi = sorted.findIndex((p) => p.revision === ctx.head.revision);
		if (hi <= 0) return null;
		const folded = ctx.fold(events);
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
		ctx: SplitContext,
		events: readonly CrbEvent[],
	): { events: readonly CrbEvent[]; carry: ChaptersEvent | null } {
		const chain = this.#chain(ctx, events);
		if (!chain) return { events, carry: null };
		const out = [...events];
		let carry: ChaptersEvent | null = null;
		for (let k = 1; k < chain.length; k++) {
			const prev = chain[k - 1] as PatchsetRecord;
			const cur = chain[k] as PatchsetRecord;
			const split = ctx.fold(out).get(prev.revision)?.split;
			const from = ctx.carry.rows.get(prev.revision);
			const to =
				cur.revision === ctx.head.revision
					? ctx.rows
					: ctx.carry.rows.get(cur.revision);
			const maps = ctx.carry.maps.get(cur.revision);
			if (!split) return { events, carry: null };
			let holds: ChapterHolds[] = [];
			if (!ctx.carry.broken) {
				if (!from || !to || maps === undefined) {
					throw new ChaptersRefusedError(
						"Refused: the chapters changed while this was written; try again",
					);
				}
				holds = fitCarry(
					carryHolds({
						holds: readSplit(split, from).holds,
						closed: closedChapters(split.chapters),
						maps,
						from,
						to,
					}),
				);
			}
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
		/** A set: owes no carry, so one that can't be computed doesn't stop it. */
		lenient = false,
	): Promise<ChaptersCheck> {
		let events = await this.#events();
		let ctx = await this.#context(events, { lenient });
		if (ctx.head.revision !== head.revision) {
			throw new ChaptersHeadError({
				commit: ctx.head.commit,
				patchset: ctx.head.patchset,
			});
		}
		this.#checkNewest(ctx);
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
			events = await this.#events();
			ctx = await this.#context(events, { lenient });
			if (ctx.head.revision !== head.revision || ctx.head.patchset === null) {
				throw new ChaptersHeadError({
					commit: ctx.head.commit,
					patchset: ctx.head.patchset,
				});
			}
			this.#checkNewest(ctx);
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
				contested: { lines: 0, files: 0 },
				unmatched: [],
				faults: [],
				...(started ? { started: true as const } : {}),
			};
		}
		return {
			...check,
			stored: true,
			...(started ? { started: true as const } : {}),
		};
	}
}

/**
 * The head with snapshot id `revision` against the patch sets: its own
 * record when it is one, else a stand-in, numbered as the next one.
 */
function onRecords(
	patchsets: PatchsetRecord[],
	revision: string,
	commit: string,
): { head: ChaptersHead; records: PatchsetRecord[] } {
	const known = patchsets.find((p) => p.revision === revision);
	const head: ChaptersHead = {
		revision,
		commit,
		patchset: known?.number ?? null,
	};
	if (known) return { head, records: patchsets };
	return {
		head,
		records: [
			...patchsets,
			{
				number: patchsets.reduce((m, p) => Math.max(m, p.number), 0) + 1,
				revision,
				mergeBase: "",
				head: commit,
				startedAt: 0,
				since: null,
				shape: null,
				baseBranch: null,
				interdiff: null,
			},
		],
	};
}

/**
 * Why the emptied chapters weren't read, as one line of at most a few
 * hundred characters; it never throws (a value whose message throws is
 * logged as that), so the read goes on answering.
 */
function logEmptiedFailure(error: unknown): void {
	let line: string;
	try {
		const cause =
			error instanceof Error && error.cause !== undefined
				? ` (${oneError(error.cause)})`
				: "";
		line = `${oneError(error)}${cause}`;
	} catch {
		line = "an error that can't be read";
	}
	try {
		console.warn(`crb: which chapters the push emptied wasn't read: ${line}`);
	} catch {
		// Nothing more to do: the read answers without the flag.
	}
}
