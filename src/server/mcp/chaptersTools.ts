/**
 * The agent's six chapters tools (CAR-34, spec "The agent (MCP)"): the
 * guide, the read, and the four writes, which store a split only when the
 * reviewer asks and never mark anything (principle 2). Each checks the
 * token first (`tokenHost`); the host names the joined agent as a write's
 * author and marks the turn as a chapters turn. What a tool answers is
 * data: texts and paths come back cleaned, as plain JSON strings.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { AgentHost } from "../agent/host.js";
import { sanitizeText, sanitizeThirdParty } from "../agent/prompt.js";
import type { FileLines, Twice, Unmatched } from "../chapters/entries.js";
import type {
	ChaptersCheck,
	ChaptersHeadError,
	ChaptersRefusedError,
	ChaptersView,
} from "../chapters/review.js";

/** How many of each list a refusal (and a dry run's check) carries. */
export const LIST_CUT = 50;

/**
 * Every reason a call is refused besides `twice` and `unmatched`. Read in
 * this one place: the store's fix round renames the field to `faults`.
 */
const faultsOf = (check: ChaptersCheck): readonly string[] => check.limits;

/** A list cut to its first LIST_CUT. */
const cut = <T>(list: readonly T[]): T[] => list.slice(0, LIST_CUT);

/**
 * A text from the ref, as plain data: sanitizeText, and the Arabic letter
 * mark it keeps (U+061C, a bidi mark the writer's cleaner keeps too).
 */
const plain = (text: string): string =>
	sanitizeText(text).replace(/\u061c/g, "");

const cleanPath = (path: string): string =>
	sanitizeThirdParty(path).replace(/\u061c/g, "");

const cleanFile = (f: FileLines): FileLines => ({
	...f,
	path: cleanPath(f.path),
});

/** An agent's entry, echoed back: its path cleaned, as data. */
const cleanUnmatched = (u: Unmatched): Unmatched => {
	const entry = u.entry as unknown;
	if (typeof entry !== "object" || entry === null) return u;
	const path = (entry as { path?: unknown }).path;
	return typeof path === "string"
		? { ...u, entry: { ...u.entry, path: cleanPath(path) } }
		: u;
};

const cleanTwice = (t: Twice): Twice => ({ ...t, path: cleanPath(t.path) });

/**
 * The check's lists of faults, each cut to its first LIST_CUT, with every
 * list's full count.
 */
function faultLists(check: ChaptersCheck) {
	const faults = faultsOf(check);
	return {
		twice: cut(check.twice).map(cleanTwice),
		unmatched: cut(check.unmatched).map(cleanUnmatched),
		faults: cut(faults).map(plain),
		counts: {
			twice: check.twice.length,
			unmatched: check.unmatched.length,
			faults: faults.length,
		},
	};
}

/** A check as a tool answers it: no `started` (the host's), the faults' lists cut. */
function checkAnswer(check: ChaptersCheck) {
	return {
		stored: check.stored,
		chapters: check.chapters.map((c) => ({
			...c,
			title: plain(c.title),
		})),
		lines: check.lines,
		unplaced: check.unplaced.map(cleanFile),
		...faultLists(check),
	};
}

type ChapterOut = ChaptersView["split"] extends infer S
	? S extends { chapters: (infer C)[] }
		? C
		: never
	: never;

const cleanChapter = (c: ChapterOut): ChapterOut => ({
	...c,
	title: plain(c.title),
	intro: plain(c.intro),
	files: c.files.map(cleanFile),
	...(c.chapters ? { chapters: c.chapters.map(cleanChapter) } : {}),
});

/** A split as a tool answers it: texts and paths cleaned (the ref is read as untrusted). */
function viewAnswer(view: ChaptersView): ChaptersView {
	const split = view.split;
	if (!split) return view;
	return {
		...view,
		split: {
			...split,
			overview: plain(split.overview),
			flow: split.flow.map((s) => ({ ...s, step: plain(s.step) })),
			chapters: split.chapters.map(cleanChapter),
			unplaced: split.unplaced.map(cleanFile),
		},
	};
}

/** A refused write's message: what the head is now. */
export function headRefusal(error: ChaptersHeadError): string {
	const { commit, patchset } = error.now;
	return `The review's head is now ${commit} (${
		patchset === null ? "no patch set yet" : `patch set ${patchset}`
	}). Read chapters again.`;
}

/**
 * A refused write's message: every fault named, then the check's twice,
 * unmatched and faults as compact JSON, each list cut to its first
 * LIST_CUT with its full count. When a list is longer than that, the
 * error's own message (which names every fault) gives way to the counts.
 */
export function chaptersRefusal(error: ChaptersRefusedError): string {
	const check = error.check;
	if (!check) return plain(error.message);
	const lists = faultLists(check);
	const { counts } = lists;
	const long =
		counts.twice > LIST_CUT ||
		counts.unmatched > LIST_CUT ||
		counts.faults > LIST_CUT;
	const head = long
		? `Refused: ${[
				counts.twice > 0 ? `${counts.twice} lines given to two chapters` : "",
				counts.unmatched > 0
					? `${counts.unmatched} entries that match nothing`
					: "",
				counts.faults > 0 ? `${counts.faults} other faults` : "",
			]
				.filter(Boolean)
				.join("; ")}; the first ${LIST_CUT} of each below`
		: plain(error.message);
	return `${head}\n${JSON.stringify(lists)}`;
}

/** Bounds on a request only: the store refuses lengths, naming the limit. */
const TEXT = z.string().max(100_000);
const RANGES = z
	.array(z.tuple([z.number(), z.number()]))
	.max(100_000)
	.optional();
const FILE_ENTRY = z.object({
	path: z.string().max(4096),
	whole: z.boolean().optional(),
	rest: z.boolean().optional(),
	old: RANGES,
	new: RANGES,
	test: z.boolean().optional(),
});
const FILES = z.array(FILE_ENTRY).max(100_000);
const SUBCHAPTER = z.object({
	title: TEXT,
	intro: TEXT,
	files: FILES.optional(),
	closed: z.boolean().optional(),
	housekeeping: z.boolean().optional(),
});
const CHAPTER = SUBCHAPTER.extend({
	chapters: z.array(SUBCHAPTER).max(1000).optional(),
});
const STEP = z.object({ step: TEXT, chapter: z.string().max(100).optional() });
const FLOW = z.array(STEP).max(1000);
const HEAD = z.string().max(200);
const ID = z.string().max(100);
const ARRANGE_SUB = z.object({
	id: ID.optional(),
	title: TEXT.optional(),
	intro: TEXT.optional(),
	closed: z.boolean().optional(),
	housekeeping: z.boolean().optional(),
});
const ARRANGE_ITEM = ARRANGE_SUB.extend({
	chapters: z.array(ARRANGE_SUB).max(1000).optional(),
});

/** The tools' descriptions: fixed copy (the plan's Task 8). An agent decides from these alone. */
export const CHAPTERS_TOOLS = {
	chapters_guide:
		"How to split this PR into chapters for the reviewer: the guide to follow when they ask for chapters. Read it before you plan a split. Returns the guide's text and whether it is carbonless's default or the reviewer's own.",
	chapters:
		"The PR's chapters as stored for the review's head: the head (its commit and patch set; newer: the PR has a newer head the reviewer hasn't started, which chapters don't cover yet), the overview, the flow, each chapter (id, number, title, intro, its files with their lines, and its lines, reviewed and crossed off as progress counts them), the lines in no chapter (unplaced), and lines placed of the total. split is null when there is none. Chapters never mark anything: reviewed counts are the reviewer's marks.",
	set_chapters:
		"Only when the reviewer asks: store a split of the PR into chapters. It never marks anything reviewed. head: the commit you read (chapters and review give it); refused when the review has moved to another. chapters, in reading order, each {title, intro, files, closed?, housekeeping?, chapters?}: a chapter with subchapters (one level) holds no files itself. A file entry is {path, whole: true}, {path, old: [[from, to]], new: [[from, to]]} (line numbers as diff shows them, both ends included; a range takes the changed lines inside it, so a function's first and last line are enough), or {path, rest: true} (the file's lines no other entry takes); add test: true for a test. A file-level change (a mode, a binary file, a rename) is taken by whole or rest. closed: true for a chapter whose edits all follow one pattern you checked: its intro is one line that says what the edit is and how you checked it, and the reviewer sees its files closed. housekeeping: true on at most one top-level chapter, shown last. overview and intro are Markdown; an intro is its sentences, then its checks as a list. Name code as `path:line`, or as a Markdown link to one where a name reads better: [foldBook](src/server/glossary/books.ts:103). flow: the steps in the order they run, each {step, chapter?} with the chapter's number in this call (\"1.2\"). A split grows: store it as soon as the chapters and the core's lines are settled, then add the rest with place_lines; lines in no chapter are accepted and wait in Unplaced. Refused, with every fault named, when a line is in two chapters, an entry matches nothing, or a limit is passed (100 chapters; title 1–120 characters; intro 2,000; overview 3,000; 30 flow steps of 120). On a head that has a split it is refused without replace: true, which replaces the split and the reviewer's corrections. dryRun: true checks and stores nothing. Returns the check: the chapters with their ids, lines placed of the total, and unplaced: the files with lines in no chapter (the split is complete when it is empty).",
	place_lines:
		"Only when the reviewer asks: put lines into chapters of the stored split. It never marks anything reviewed. moves: each {chapter: its id, files}, with file entries as set_chapters takes them; rest takes the file's lines that no chapter holds. A line a chapter held moves. Refused as set_chapters is, and when a chapter is unknown or has subchapters. Returns the same check, for the split as it now is.",
	edit_chapter:
		"Only when the reviewer asks: change a text of the stored split. It never marks anything reviewed. chapter: a chapter's id with title and intro, or \"overview\" with overview and flow (each step {step, chapter?: a chapter's id}). Returns the split as it now is.",
	arrange_chapters:
		"Only when the reviewer asks: reorder, nest, add or delete chapters of the stored split. It never marks anything reviewed. chapters: every chapter you keep, in its new order, each {id, closed?, housekeeping?, chapters?: its subchapters}; an item with no id is a new chapter and needs title and intro. delete: the ids to delete. Every chapter must be in one of the two: one you name in neither was added since you read the split, and the call is refused. The lines of a deleted chapter, and of one that gets subchapters, go to Unplaced. Returns the split as it now is.",
} as const;

export function registerChaptersTools(
	server: McpServer,
	ctx: {
		TOKEN: { token: z.ZodString };
		run: (fn: () => Promise<unknown>) => Promise<CallToolResult>;
		tokenHost: (
			token: string,
		) => Promise<{ host: AgentHost; secret: string; id: string }>;
	},
): void {
	const { TOKEN, run, tokenHost } = ctx;
	const D = CHAPTERS_TOOLS;

	server.registerTool(
		"chapters_guide",
		{ description: D.chapters_guide, inputSchema: TOKEN },
		({ token }) =>
			run(async () => {
				const { host, secret } = await tokenHost(token);
				return await host.sessionChaptersGuide(secret);
			}),
	);

	server.registerTool(
		"chapters",
		{ description: D.chapters, inputSchema: TOKEN },
		({ token }) =>
			run(async () => {
				const { host, secret } = await tokenHost(token);
				return viewAnswer(await host.sessionChapters(secret));
			}),
	);

	server.registerTool(
		"set_chapters",
		{
			description: D.set_chapters,
			inputSchema: {
				...TOKEN,
				head: HEAD,
				overview: TEXT,
				flow: FLOW,
				chapters: z.array(CHAPTER).max(1000),
				dryRun: z.boolean().optional(),
				replace: z.boolean().optional(),
			},
		},
		({ token, ...input }) =>
			run(async () => {
				const { host, secret } = await tokenHost(token);
				return checkAnswer(await host.sessionSetChapters(secret, input));
			}),
	);

	server.registerTool(
		"place_lines",
		{
			description: D.place_lines,
			inputSchema: {
				...TOKEN,
				head: HEAD,
				// A chapter's id only: moving lines to Unplaced (null) is the
				// functions' own, for a later step.
				moves: z.array(z.object({ chapter: ID, files: FILES })).max(1000),
				dryRun: z.boolean().optional(),
			},
		},
		({ token, ...input }) =>
			run(async () => {
				const { host, secret } = await tokenHost(token);
				return checkAnswer(await host.sessionPlaceLines(secret, input));
			}),
	);

	server.registerTool(
		"edit_chapter",
		{
			description: D.edit_chapter,
			inputSchema: {
				...TOKEN,
				head: HEAD,
				chapter: ID,
				title: TEXT.optional(),
				intro: TEXT.optional(),
				overview: TEXT.optional(),
				flow: FLOW.optional(),
			},
		},
		({ token, ...input }) =>
			run(async () => {
				const { host, secret } = await tokenHost(token);
				return viewAnswer(await host.sessionEditChapter(secret, input));
			}),
	);

	server.registerTool(
		"arrange_chapters",
		{
			description: D.arrange_chapters,
			inputSchema: {
				...TOKEN,
				head: HEAD,
				chapters: z.array(ARRANGE_ITEM).max(1000),
				delete: z.array(ID).max(1000).optional(),
			},
		},
		({ token, ...input }) =>
			run(async () => {
				const { host, secret } = await tokenHost(token);
				return viewAnswer(await host.sessionArrangeChapters(secret, input));
			}),
	);
}
