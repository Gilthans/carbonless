/**
 * The four writes' builders (set, place, editText, arrange): each turns a
 * call into the events it stores and its check, or a refusal (thrown),
 * against one tip's events. Synchronous and pure: ReviewChapters runs each
 * before the store and again inside its write chain.
 */
import { monotonicFactory } from "ulid";
import {
	CHAPTER_LIMITS,
	type ChapterEntry,
	type ChapterHolds,
	chaptersProblem,
	type FileHold,
	type FlowStep,
	OVERVIEW,
} from "../../shared/chapters.js";
import { union } from "../../shared/lineRanges.js";
import { stampAfter } from "../agent/store.js";
import { cleanDefinition, cleanName } from "../glossary/store.js";
import {
	type ChaptersEvent,
	type CrbEvent,
	type EventPayload,
	MAX_EVENT_BYTES,
	newEvent,
} from "../review/events.js";
import type { Sides } from "./counts.js";
import { type FileEntry, resolveEntries } from "./entries.js";
import type { ChapterState } from "./fold.js";
import type {
	ArrangeChaptersInput,
	ArrangeItem,
	Built,
	ChapterInput,
	ChaptersAuthor,
	Context,
	EditChapterInput,
	Faults,
	PlaceLinesInput,
	SetChaptersInput,
} from "./types.js";
import { ChaptersRefusedError } from "./types.js";
import { checkOf, splitOf } from "./view.js";

const nextUlid = monotonicFactory();
const mint = () => nextUlid().toLowerCase();

const n = (count: number): string => count.toLocaleString("en-US");

/** Untrusted text in a message: its first 40 characters, quoted, controls escaped. */
const quoted = (text: unknown): string =>
	JSON.stringify(String(text).slice(0, 40)).replace(
		/[\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
		(c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);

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

function eventOf<T extends ChaptersEvent["type"]>(
	slug: string,
	type: T,
	payload: Omit<EventPayload<T>, "agent">,
	by: ChaptersAuthor,
	events: readonly CrbEvent[],
): ChaptersEvent {
	return newEvent(
		type,
		slug,
		{
			...payload,
			...(by.kind === "ai" ? { agent: by.agent } : {}),
		} as EventPayload<T>,
		type === "chapters-carried" ? "auto" : by.kind,
		stampAfter(events),
	) as ChaptersEvent;
}

/** `set`'s tree, flow and entries, cleaned and checked once; built per tip. */
export function planSet(
	slug: string,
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
		const title = text(c.title, `chapter ${where}'s title`, cleanName, limits);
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
		const had = splitOf(ctx, events);
		if (had && input.replace !== true) {
			faults.limits.push(
				`This replaces ${n(had.read.chapters.length)} chapters and ${n(had.read.corrections)} of the reviewer's corrections: send replace: true to replace them`,
			);
		}
		const event = eventOf(
			slug,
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
			...finish(ctx, events, [event], faults, "crb: chapters set"),
			replaces: true,
		};
	};
}

/** The check of `events` plus `mine`; refused (thrown) on a fault. */
function finish(
	ctx: Context,
	events: readonly CrbEvent[],
	mine: ChaptersEvent[],
	faults: Faults,
	summary: string,
): Built {
	const valid = !hasFault(faults);
	const check = checkOf(
		ctx,
		valid ? [...events, ...mine] : events,
		faults,
		false,
	);
	if (!valid) throw new ChaptersRefusedError(faultMessage(faults), check);
	return { events: mine, summary, check };
}

export function buildPlace(
	slug: string,
	input: PlaceLinesInput,
	ctx: Context,
	events: readonly CrbEvent[],
	by: ChaptersAuthor,
): Built {
	const split = splitOf(ctx, events);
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
	const event = eventOf(
		slug,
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
	return finish(ctx, events, [event], faults, "crb: chapter rows placed");
}

export function buildText(
	slug: string,
	input: EditChapterInput,
	ctx: Context,
	events: readonly CrbEvent[],
	by: ChaptersAuthor,
): Built {
	const split = splitOf(ctx, events);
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
	const event = eventOf(slug, "chapter-text", payload, by, events);
	return finish(
		ctx,
		events,
		[event],
		{ twice: [], unmatched: [], limits },
		"crb: chapter text",
	);
}

export function buildArrange(
	slug: string,
	input: ArrangeChaptersInput,
	ids: Map<ArrangeItem, string>,
	ctx: Context,
	events: readonly CrbEvent[],
	by: ChaptersAuthor,
): Built {
	const split = splitOf(ctx, events);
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
	const event = eventOf(
		slug,
		"chapters-arranged",
		{ patchset: ctx.head.revision, chapters: entries },
		by,
		events,
	);
	return finish(
		ctx,
		events,
		[event],
		{ twice: [], unmatched: [], limits },
		"crb: chapters arranged",
	);
}
