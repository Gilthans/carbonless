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
import { type LineRanges, union } from "../../shared/lineRanges.js";
import { stampAfter } from "../agent/store.js";
import { cleanDefinition, cleanName } from "../glossary/store.js";
import {
	type ChaptersEvent,
	type CrbEvent,
	type EventPayload,
	MAX_EVENT_BYTES,
	newEvent,
	validateForWrite,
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
import { chapterNumbers, checkOf, splitOf } from "./view.js";

const nextUlid = monotonicFactory();
const mint = () => nextUlid().toLowerCase();

const n = (count: number): string => count.toLocaleString("en-US");

/** Untrusted text in a message: its first 40 characters, quoted, controls escaped. */
const quoted = (text: unknown): string =>
	JSON.stringify(String(text).slice(0, 40)).replace(
		/[\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
		(c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);

const NONE = { lines: 0, files: 0 } as const;

const hasFault = (f: Faults) =>
	f.twice.length + f.contested.files + f.unmatched.length + f.faults.length > 0;

/** How many faults of each kind a refusal's message words; the check carries them all. */
const MESSAGE_LISTED = 10;

/** Every fault in a sentence each, the first MESSAGE_LISTED of each kind, then how many more: bounded whatever the call. */
function faultMessage(f: Faults): string {
	const parts: string[] = [];
	for (const t of f.twice.slice(0, MESSAGE_LISTED)) {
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
				.join(" and ")}): ${quoted(t.path)} ${cut(where)}`,
		);
	}
	if (f.twice.length > MESSAGE_LISTED) {
		parts.push(
			`… and more: ${n(f.contested.lines)} ${f.contested.lines === 1 ? "line" : "lines"} in ${n(f.contested.files)} ${f.contested.files === 1 ? "file" : "files"} are given to two chapters in all`,
		);
	}
	for (const u of f.unmatched.slice(0, MESSAGE_LISTED)) {
		const path =
			typeof u.entry === "object" && u.entry !== null
				? (u.entry as { path?: unknown }).path
				: undefined;
		parts.push(
			`an entry that matches nothing (${u.why}): ${quoted(path ?? "")}`,
		);
	}
	const entries = f.unmatched.length - MESSAGE_LISTED;
	if (entries > 0) {
		parts.push(
			`… and ${n(entries)} more ${entries === 1 ? "entry" : "entries"}`,
		);
	}
	parts.push(...f.faults.slice(0, MESSAGE_LISTED).map(cut));
	const more = f.faults.length - MESSAGE_LISTED;
	if (more > 0) parts.push(`… and ${n(more)} more`);
	return `Refused: ${parts.join("; ")}`;
}

/** A sentence's first 300 characters: a twice item's ranges, or a fault, never grows the message unbounded. */
const cut = (s: string): string => (s.length > 300 ? `${s.slice(0, 299)}…` : s);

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

/**
 * Every limit or tree rule `chaptersProblem` finds, not only its first:
 * the tree once (texts aside), then each text on its own, the flow's
 * length and each step. A text's fault names its chapter by `labels`
 * (its number in the call's order, or in the split).
 */
function everyProblem(input: {
	chapters?: readonly {
		id: string;
		parent?: string;
		title?: string;
		intro?: string;
		housekeeping?: true;
	}[];
	overview?: string;
	flow?: readonly FlowStep[];
	labels?: ReadonlyMap<string, string>;
}): string[] {
	const out: (string | null)[] = [];
	const { chapters, overview, flow, labels } = input;
	const of = (id: string, problem: string | null) =>
		problem === null ? null : `Chapter ${labels?.get(id) ?? id}: ${problem}`;
	if (chapters) {
		out.push(
			chaptersProblem({
				chapters: chapters.map(({ title: _t, intro: _i, ...tree }) => tree),
			}),
		);
		for (const c of chapters) {
			if (c.title !== undefined) {
				out.push(
					of(
						c.id,
						chaptersProblem({ chapters: [{ id: c.id, title: c.title }] }),
					),
				);
			}
			if (c.intro !== undefined) {
				out.push(
					of(
						c.id,
						chaptersProblem({ chapters: [{ id: c.id, intro: c.intro }] }),
					),
				);
			}
		}
	}
	if (overview !== undefined) out.push(chaptersProblem({ overview }));
	if (flow) {
		out.push(chaptersProblem({ flow: flow.map(() => ({ step: "-" })) }));
		for (const s of flow) out.push(chaptersProblem({ flow: [s] }));
	}
	return out.filter((p): p is string => p !== null);
}

/** The rows of a split, chapter by chapter, as sets: what a write must change. */
function contentOf(split: ReturnType<typeof splitOf>): string {
	if (!split) return "null";
	const { read } = split;
	const holds = [...read.holds.entries()]
		.map(([chapter, files]) => {
			const byPath = new Map<
				string,
				{ old: LineRanges; new: LineRanges; test: boolean }
			>();
			for (const f of files) {
				const had = byPath.get(f.path) ?? { old: [], new: [], test: false };
				byPath.set(f.path, {
					old: union(had.old, f.old ?? []),
					new: union(had.new, f.new ?? []),
					test: had.test || f.test === true,
				});
			}
			return [
				chapter,
				[...byPath.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
			] as const;
		})
		.filter(([, files]) => files.length > 0)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return JSON.stringify({
		chapters: read.chapters.map((c) => [
			c.id,
			c.parent,
			c.title,
			c.intro,
			c.closed,
			c.housekeeping,
		]),
		overview: read.overview,
		flow: read.flow,
		holds,
	});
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
	const problems: string[] = [];
	const entries: ChapterEntry[] = [];
	const asks: { chapter: string; files: FileEntry[] }[] = [];
	const byNumber = new Map<string, string>();
	/** Each chapter's number in the call, for its faults. */
	const labels = new Map<string, string>();
	const tops = Array.isArray(input?.chapters) ? input.chapters : [];
	if (!Array.isArray(input?.chapters)) problems.push("chapters is not a list");
	let top = 0;
	const entryOf = (
		c: ChapterInput,
		parent: string | undefined,
		where: string,
	): string => {
		const id = mint();
		labels.set(id, where);
		if (typeof c !== "object" || c === null) {
			problems.push(`chapter ${where} is not an object`);
			return id;
		}
		const title = text(
			c.title,
			`chapter ${where}'s title`,
			cleanName,
			problems,
		);
		const intro = text(
			c.intro ?? "",
			`chapter ${where}'s intro`,
			cleanDefinition,
			problems,
		);
		if (!isBool(c.closed) || !isBool(c.housekeeping)) {
			problems.push(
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
			problems.push(`chapter ${where}'s chapters is not a list`);
		}
		const hasSubs = Array.isArray(subs) && subs.length > 0;
		if (hasSubs && c.files !== undefined && c.files.length > 0) {
			problems.push(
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
					problems.push(
						`chapter ${subWhere} has subchapters: two levels at most`,
					);
				}
				if (s?.housekeeping === true) {
					problems.push(
						`chapter ${subWhere} is housekeeping: housekeeping is a top-level chapter`,
					);
				}
				if (Array.isArray(s?.files))
					asks.push({ chapter: sid, files: s.files });
				else if (s?.files !== undefined)
					problems.push(`chapter ${subWhere}'s files is not a list`);
			}
		} else if (Array.isArray(c?.files)) {
			asks.push({ chapter: id, files: c.files });
		} else if (c?.files !== undefined) {
			problems.push(`chapter ${where}'s files is not a list`);
		}
	}
	const overview = text(
		input?.overview ?? "",
		"the overview",
		cleanDefinition,
		problems,
	);
	const flow: FlowStep[] = [];
	if (input?.flow !== undefined && !Array.isArray(input.flow)) {
		problems.push("the flow is not a list");
	}
	for (const [i, s] of (Array.isArray(input?.flow)
		? input.flow
		: []
	).entries()) {
		const step = text(s?.step, `flow step ${i + 1}`, cleanName, problems);
		if (s?.chapter === undefined) {
			flow.push({ step });
			continue;
		}
		const id =
			typeof s.chapter === "string" ? byNumber.get(s.chapter) : undefined;
		if (id === undefined) {
			problems.push(
				`flow step ${i + 1} names chapter ${quoted(s.chapter)}, which this call doesn't have`,
			);
			flow.push({ step });
		} else flow.push({ step, chapter: id });
	}
	problems.push(...everyProblem({ chapters: entries, overview, flow, labels }));
	// No chapters: the set removes the split, and carries nothing else.
	const removes = Array.isArray(input?.chapters) && tops.length === 0;
	if (removes && (overview !== "" || flow.length > 0)) {
		problems.push(
			"a set with no chapters removes the split: send no overview and no flow with it",
		);
	}
	// Over the chapter limit the call is refused for that: its entries are
	// never resolved (their cost grows with them).
	const over = entries.length > CHAPTER_LIMITS.chapters;
	/** A chapter as the call's faults name it: its number in the call (its id is stored nowhere when refused). */
	const label = (id: string | null) =>
		id === null ? null : (labels.get(id) ?? id);
	return (ctx, events, by) => {
		const resolved = over
			? {
					holds: [],
					twice: [],
					contested: NONE,
					unmatched: [],
				}
			: resolveEntries(asks, ctx.rows);
		const faults: Faults = {
			twice: resolved.twice.map((t) => ({
				...t,
				chapters: [label(t.chapters[0]), label(t.chapters[1])],
			})),
			contested: resolved.contested,
			unmatched: resolved.unmatched.map((u) => ({
				...u,
				chapter: label(u.chapter),
			})),
			faults: [...problems],
		};
		const holds: ChapterHolds[] = resolved.holds.map((h) => ({
			chapter: h.chapter as string,
			files: h.files,
		}));
		const had = splitOf(ctx, events);
		if (removes && !had) {
			faults.faults.push("the head has no split to remove");
		}
		if (had && input.replace !== true) {
			faults.faults.push(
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
		faults.faults.push(...sizeFaults(event, rangesOf(holds)));
		return {
			...finish(ctx, events, [event], faults, "crb: chapters set"),
			replaces: true,
		};
	};
}

/**
 * The check of `events` plus `mine`; refused (thrown) on a fault. What the
 * writer would refuse is a fault here, before anything starts. `change`:
 * a write after which the split reads the same is refused.
 */
function finish(
	ctx: Context,
	events: readonly CrbEvent[],
	mine: ChaptersEvent[],
	faults: Faults,
	summary: string,
	change = false,
): Built {
	if (!hasFault(faults)) {
		for (const e of mine) {
			try {
				validateForWrite(e);
			} catch (error) {
				faults.faults.push(
					`the event can't be stored: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
	}
	if (
		change &&
		!hasFault(faults) &&
		contentOf(splitOf(ctx, events)) ===
			contentOf(splitOf(ctx, [...events, ...mine]))
	) {
		faults.faults.push("Nothing to change");
	}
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
	const faults: Faults = {
		twice: [],
		contested: NONE,
		unmatched: [],
		faults: [],
	};
	const moves = Array.isArray(input?.moves) ? input.moves : [];
	if (!Array.isArray(input?.moves) || moves.length === 0) {
		faults.faults.push("no moves");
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
				faults.faults.push(
					`move ${i + 1}: chapter ${quoted(chapter)} is not in the split`,
				);
				continue;
			}
			if (parents.has(chapter)) {
				faults.faults.push(
					`move ${i + 1}: chapter ${chapter} has subchapters: place lines in one of them`,
				);
				continue;
			}
		}
		if (!Array.isArray(m?.files)) {
			faults.faults.push(`move ${i + 1}: files is not a list`);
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
	faults.contested = resolved.contested;
	faults.unmatched.push(...resolved.unmatched);
	const placed = resolved.holds.filter((h) => h.files.length > 0);
	if (placed.length === 0 && !hasFault(faults)) {
		faults.faults.push("nothing to place");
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
					faults.faults.push(
						`${quoted(e.path)} has ${n(runs)} separate changed runs, more than one call places (${n(CHAPTER_LIMITS.ranges)}): place it by line ranges, in several calls`,
					);
				}
			}
		}
	}
	faults.faults.push(...sizeFaults(event, ranges));
	return finish(ctx, events, [event], faults, "crb: chapter rows placed", true);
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
	const problems: string[] = [];
	const has = (k: keyof EditChapterInput) => input?.[k] !== undefined;
	const chapter = input?.chapter;
	const ids = new Set(split.read.chapters.map((c) => c.id));
	let payload: Omit<EventPayload<"chapter-text">, "agent">;
	if (chapter === OVERVIEW) {
		if (has("title") || has("intro")) {
			problems.push("the overview takes overview and flow, not title or intro");
		}
		if (!has("overview") && !has("flow")) problems.push("Nothing to change");
		const given = has("overview")
			? text(input.overview, "the overview", cleanDefinition, problems)
			: undefined;
		let flow: FlowStep[] | undefined;
		if (has("flow")) {
			if (!Array.isArray(input.flow)) problems.push("the flow is not a list");
			flow = [];
			for (const [i, s] of (Array.isArray(input.flow)
				? input.flow
				: []
			).entries()) {
				const step = text(s?.step, `flow step ${i + 1}`, cleanName, problems);
				if (s?.chapter === undefined) flow.push({ step });
				else if (typeof s.chapter !== "string" || !ids.has(s.chapter)) {
					problems.push(
						`flow step ${i + 1} names chapter ${quoted(s.chapter)}, which is not in the split`,
					);
				} else flow.push({ step, chapter: s.chapter });
			}
		}
		problems.push(
			...everyProblem({
				...(given !== undefined ? { overview: given } : {}),
				...(flow !== undefined ? { flow } : {}),
			}),
		);
		// A text equal to the stored one is left out: its author stays.
		const overview = given !== split.read.overview ? given : undefined;
		if (
			flow !== undefined &&
			JSON.stringify(flow) === JSON.stringify(split.read.flow)
		) {
			flow = undefined;
		}
		if (problems.length === 0 && overview === undefined && flow === undefined) {
			problems.push("Nothing to change");
		}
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
			problems.push("a chapter takes title and intro, not overview or flow");
		}
		if (!has("title") && !has("intro")) problems.push("Nothing to change");
		const newTitle = has("title")
			? text(input.title, "the title", cleanName, problems)
			: undefined;
		const newIntro = has("intro")
			? text(input.intro, "the intro", cleanDefinition, problems)
			: undefined;
		const number = chapterNumbers(split.read.chapters).get(chapter);
		problems.push(
			...everyProblem({
				chapters: [
					{
						id: chapter,
						...(newTitle !== undefined ? { title: newTitle } : {}),
						...(newIntro !== undefined ? { intro: newIntro } : {}),
					},
				],
				labels: new Map([[chapter, number ?? chapter]]),
			}),
		);
		// A text equal to the stored one is left out: its author stays.
		const stored = split.read.chapters.find((c) => c.id === chapter);
		const title = newTitle !== stored?.title ? newTitle : undefined;
		const intro = newIntro !== stored?.intro ? newIntro : undefined;
		if (problems.length === 0 && title === undefined && intro === undefined) {
			problems.push("Nothing to change");
		}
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
		{ twice: [], contested: NONE, unmatched: [], faults: problems },
		"crb: chapter text",
		true,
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
	const problems: string[] = [];
	const existing = new Map(split.read.chapters.map((c) => [c.id, c]));
	const deleted = new Set<string>();
	if (input?.delete !== undefined && !Array.isArray(input.delete)) {
		problems.push("delete is not a list");
	}
	for (const d of Array.isArray(input?.delete) ? input.delete : []) {
		if (typeof d !== "string" || !existing.has(d)) {
			problems.push(`delete names ${quoted(d)}, which is not in the split`);
		} else deleted.add(d);
	}
	const listed = new Set<string>();
	const entries: EventPayload<"chapters-arranged">["chapters"] = [];
	/** Each chapter's place in the call ("2", "2.1"), for its faults. */
	const labels = new Map<string, string>();
	let rejected = false;
	const entryOf = (
		item: ArrangeItem,
		parent: string | undefined,
		where: string,
	): string | null => {
		const reject = (problem: string) => {
			problems.push(problem);
			rejected = true;
			return null;
		};
		if (typeof item !== "object" || item === null) {
			return reject("an item that is not an object");
		}
		if (!isBool(item.closed) || !isBool(item.housekeeping)) {
			problems.push("closed and housekeeping are true or false");
		}
		const title =
			item.title !== undefined
				? text(item.title, "a title", cleanName, problems)
				: undefined;
		const intro =
			item.intro !== undefined
				? text(item.intro, "an intro", cleanDefinition, problems)
				: undefined;
		let id: string;
		let old: ChapterState | undefined;
		if (item.id !== undefined) {
			if (typeof item.id !== "string" || !existing.has(item.id)) {
				return reject(`chapter ${quoted(item.id)} is not in the split`);
			}
			id = item.id;
			old = existing.get(id);
			if (listed.has(id)) return reject(`chapter ${id} is listed twice`);
			if (deleted.has(id)) {
				problems.push(`chapter ${id} is both listed and deleted`);
			}
		} else {
			if (title === undefined) return reject("a new chapter needs a title");
			id = ids.get(item) ?? mint();
			ids.set(item, id);
		}
		listed.add(id);
		labels.set(id, where);
		const closed = item.closed ?? old?.closed ?? false;
		const housekeeping = item.housekeeping ?? old?.housekeeping ?? false;
		entries.push({
			id,
			...(parent !== undefined ? { parent } : {}),
			...(closed === true ? { closed: true as const } : {}),
			...(housekeeping === true ? { housekeeping: true as const } : {}),
			// A text equal to the stored one is left out: its author stays.
			...(title !== undefined && title !== old?.title ? { title } : {}),
			...(intro !== undefined && intro !== old?.intro ? { intro } : {}),
		});
		return id;
	};
	if (!Array.isArray(input?.chapters)) problems.push("chapters is not a list");
	for (const [i, item] of (Array.isArray(input?.chapters)
		? input.chapters
		: []
	).entries()) {
		const id = entryOf(item, undefined, String(i + 1));
		if (id === null || item.chapters === undefined) continue;
		if (!Array.isArray(item.chapters)) {
			problems.push(`chapter ${id}'s chapters is not a list`);
			continue;
		}
		for (const [k, sub] of item.chapters.entries()) {
			const sid = entryOf(sub, id, `${i + 1}.${k + 1}`);
			if (
				sid !== null &&
				sub.chapters !== undefined &&
				sub.chapters.length > 0
			) {
				problems.push(`chapter ${sid} has subchapters: two levels at most`);
			}
		}
	}
	const missing = [...existing.keys()].filter(
		(id) => !listed.has(id) && !deleted.has(id),
	);
	if (missing.length > 0) {
		problems.push(
			`chapters in neither the list nor delete (added after you read the split?): ${missing.join(", ")}`,
		);
	}
	// Told only when no item was refused: an unknown id is the fault then.
	if (Array.isArray(input?.chapters) && entries.length === 0 && !rejected) {
		problems.push(
			"an arrange leaves at least one chapter: to remove the split, send set_chapters with no chapters",
		);
	}
	problems.push(...everyProblem({ chapters: entries, labels }));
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
		{ twice: [], contested: NONE, unmatched: [], faults: problems },
		"crb: chapters arranged",
		true,
	);
}
