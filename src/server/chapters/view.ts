/**
 * What a split reads as: the view `read` answers and the check a write
 * answers, from the head's folded events, its rows and its marks.
 */
import type { AgentIdentity } from "../../shared/agent.js";
import { lineCount } from "../../shared/chapterRows.js";
import { cleanIdentityText } from "../agent/join.js";
import type { CrbEvent } from "../review/events.js";
import { add, countRows, markedRows, ZERO } from "./counts.js";
import { type FileLines, fileLines } from "./entries.js";
import {
	type ChapterState,
	type RawSplit,
	readSplit,
	type SplitRead,
	type TextBy,
} from "./fold.js";
import type {
	ChaptersCheck,
	ChaptersView,
	ChapterView,
	Context,
	Faults,
	SplitContext,
	TextAuthorView,
} from "./types.js";

/** Numbers by id: the top level without housekeeping "1", "2"; a subchapter "1.2"; housekeeping and its subchapters none. */
export function chapterNumbers(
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

/**
 * A stored agent identity as a view carries it: each text as a join
 * stores it (`cleanIdentityText`). The ref is read as untrusted: an event
 * written to it by hand may hold any name.
 */
export function identityView(a: AgentIdentity): AgentIdentity {
	// The join's cleaner keeps the Arabic letter mark (U+061C); an identity
	// read from the ref carries no direction character at all.
	const text = (v: unknown) =>
		cleanIdentityText(typeof v === "string" ? v.replace(/\u061c/g, "") : "");
	const machine = text(a.machine);
	return {
		name: text(a.name),
		version: text(a.version),
		...(a.via === "acp" || a.via === "mcp" ? { via: a.via } : {}),
		...(machine ? { machine } : {}),
	};
}

const authorView = (t: TextBy): TextAuthorView => ({
	by: t.by,
	...(t.agent ? { agent: identityView(t.agent) } : {}),
	patchset: t.patchset,
	at: new Date(t.ts).toISOString(),
});

/** The head's split as folded from `events`, checked against its rows; null for none. */
export function splitOf(
	ctx: SplitContext,
	events: readonly CrbEvent[],
): { raw: RawSplit; read: SplitRead } | null {
	const raw = ctx.fold(events).get(ctx.head.revision)?.split;
	return raw ? { raw, read: readSplit(raw, ctx.rows) } : null;
}

export function viewOf(
	ctx: Context,
	events: readonly CrbEvent[],
): ChaptersView {
	const head: ChaptersView["head"] = {
		commit: ctx.head.commit,
		patchset: ctx.head.patchset,
		...(ctx.newer ? { newer: true as const } : {}),
	};
	// A head that is no patch set yet reads as the page reads it: the
	// carry from the patch set before it, computed (none before it: none).
	const split = splitOf(ctx, events);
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
			...(raw.setBy.agent ? { agent: identityView(raw.setBy.agent) } : {}),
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
export function checkOf(
	ctx: Context,
	events: readonly CrbEvent[],
	faults: Faults,
	stored: boolean,
): ChaptersCheck {
	const split = splitOf(ctx, events);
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
		contested: faults.contested,
		unmatched: faults.unmatched,
		faults: faults.faults,
	};
}
