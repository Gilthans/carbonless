/**
 * Where a glossary entry's term is used in the review (CAR-382,
 * docs/superpowers/specs/2026-11-30-glossary-used-in-design.md): the
 * lines of the comparison on screen that underline as that entry, one
 * place per line, grouped by file in the tree's order.
 *
 * The lines are Find in PR's (`fileLines`): changed lines, their context
 * and expanded context, a line shown on both sides once (its new line).
 * The matcher is the underlines' (`matchText` over the whole glossary,
 * longest match first), so a place is exactly an underlined line: a
 * synonym counts, and a longer entry's match takes its words away.
 */
import type { GlossaryIndex, GlossaryMatch } from "../../../shared/glossary";
import { matchText } from "../../../shared/glossary";
import type {
	DiffLine,
	DiffSide,
	FileHunks,
	FileView,
} from "../../../shared/types";
import { fileLines, type SourceLine } from "../../files/find/findInPr";
import type { FilesSearch } from "../../files/landing";

/**
 * Where a place's link lands, as Files changed reads a landing: a LEFT
 * line in the base (GitHub's numbering; the since view finds its row,
 * landingRow), a RIGHT line in the head, or (`earlier`) a RIGHT line on
 * the compared patch set's head that only it had (the since view's
 * removed row of it, earlierRow, CAR-233).
 */
interface PlaceTarget {
	side: DiffSide;
	line: number;
	earlier?: true;
}

/** One line where the entry is used. */
export interface UsedInPlace {
	/** The row's side and number as the view keys it (leftNo's on LEFT). */
	side: DiffSide;
	line: number;
	/** The number the row shows. */
	shown: number;
	/**
	 * The line's kind on the diff on screen (the full diff's, or the since
	 * view's interdiff): its row takes that row's tone.
	 */
	kind: DiffLine["kind"];
	/** Where its link goes; null when no landing reaches its row. */
	target: PlaceTarget | null;
	text: string;
	/** The entry's matches on the line (UTF-16 offsets), left to right. */
	marks: readonly { from: number; to: number }[];
}

/** A file's places, in the diff's order. */
export interface UsedInFile {
	index: number;
	path: string;
	/** A since view's gone file (its rows land as any file's, CAR-515). */
	gone?: true;
	places: UsedInPlace[];
}

/**
 * A line's shown number and link target. The full diff's lines are as
 * numbered (its LEFT is the base). The since view numbers its removed rows
 * in the compared patch set: such a row links by its base line (`baseNo`),
 * else (a line only that patch set had) by its RIGHT line there (`psNo`,
 * `earlier`), else nowhere.
 */
function placeOf(
	l: SourceLine,
	since: boolean,
): { shown: number; target: PlaceTarget | null } {
	if (l.side === "RIGHT")
		return { shown: l.line, target: { side: "RIGHT", line: l.line } };
	const shown = l.line;
	if (!since) return { shown, target: { side: "LEFT", line: l.line } };
	const base = l.source?.baseNo;
	if (typeof base === "number")
		return { shown, target: { side: "LEFT", line: base } };
	const ps = l.source?.psNo;
	if (ps !== undefined)
		return { shown, target: { side: "RIGHT", line: ps, earlier: true } };
	return { shown, target: null };
}

/**
 * A line's kind as the view shows it: a hunk's line its own; expanded
 * context is context; without hunks, the full diff's clusters' removed
 * (LEFT) and added (RIGHT) lines.
 */
function kindOf(l: SourceLine, hunks: boolean): DiffLine["kind"] {
	if (l.source) return l.source.kind;
	if (hunks) return "context";
	return l.side === "LEFT" ? "del" : "add";
}

/** Places a file shows before its "+N more". */
export const USED_IN_SHOWN = 5;

/** A line's matches over the whole glossary. */
export type LineMatcher = (text: string) => readonly GlossaryMatch[];

/**
 * One matcher per index, with each line text's matches kept: a search run
 * again as files' hunks arrive matches only the lines it hasn't seen.
 */
const matchers = new WeakMap<GlossaryIndex, LineMatcher>();
export function lineMatcher(index: GlossaryIndex): LineMatcher {
	let matcher = matchers.get(index);
	if (!matcher) {
		const known = new Map<string, readonly GlossaryMatch[]>();
		matcher = (text) => {
			let found = known.get(text);
			if (!found) {
				found = matchText(index, text);
				known.set(text, found);
			}
			return found;
		};
		matchers.set(index, matcher);
	}
	return matcher;
}

/**
 * The entry's places in `files` (the tree's order): per file, its lines
 * (fileLines: with hunks, the hunks' lines and the expanded context;
 * without, the full diff's clusters' changed lines; the since view's
 * none) that have a match of `entry`. Binary files and submodules have
 * none; files with none are left out. `gone`: the since view's gone files.
 */
export function usedInPlaces(
	files: readonly FileView[],
	hunksOf: (file: FileView) => FileHunks | undefined,
	contextOf: (file: FileView) => readonly DiffLine[],
	matches: LineMatcher,
	entry: string,
	since: boolean,
	gone?: ReadonlySet<number>,
): UsedInFile[] {
	const out: UsedInFile[] = [];
	for (const file of files) {
		if (file.binary || file.submodule) continue;
		const places: UsedInPlace[] = [];
		const hunks = hunksOf(file);
		for (const l of fileLines(file, hunks, contextOf(file), true, !since)) {
			let marks: { from: number; to: number }[] | undefined;
			for (const m of matches(l.text)) {
				if (m.entry !== entry) continue;
				if (!marks) marks = [];
				marks.push({ from: m.from, to: m.to });
			}
			if (marks)
				places.push({
					side: l.side,
					line: l.line,
					...placeOf(l, since),
					kind: kindOf(l, hunks !== undefined),
					text: l.text,
					marks,
				});
		}
		if (places.length > 0)
			out.push({
				index: file.index,
				path: file.path,
				...(gone?.has(file.index) ? { gone: true as const } : {}),
				places,
			});
	}
	return out;
}

/** The places counted (rows), and the files they're in. */
export function usedInCount(files: readonly UsedInFile[]): {
	places: number;
	files: number;
} {
	let places = 0;
	for (const f of files) places += f.places.length;
	return { places, files: files.length };
}

/**
 * A file's rows as shown: all when `expanded` or within USED_IN_SHOWN,
 * else the first USED_IN_SHOWN and how many more there are.
 */
export function shownPlaces(
	file: UsedInFile,
	expanded: boolean,
): { shown: readonly UsedInPlace[]; more: number } {
	if (expanded || file.places.length <= USED_IN_SHOWN)
		return { shown: file.places, more: 0 };
	return {
		shown: file.places.slice(0, USED_IN_SHOWN),
		more: file.places.length - USED_IN_SHOWN,
	};
}

/** "7 places · 3 files", in the singular where one. */
export function usedInSummary(count: {
	places: number;
	files: number;
}): string {
	const n = (k: number, word: string) => `${k} ${word}${k === 1 ? "" : "s"}`;
	return `${n(count.places, "place")} · ${n(count.files, "file")}`;
}

/** Characters kept before a place's first match when its line is cut. */
const LEAD = 16;

/**
 * A place's one-line snippet: the line without its indent, and cut to
 * start a little before the first match ("…" in front) when that match
 * sits far in, so the row's truncation never hides it. The marks move with
 * the text.
 */
export function placeSnippet(place: Pick<UsedInPlace, "text" | "marks">): {
	text: string;
	marks: readonly { from: number; to: number }[];
} {
	const first = place.marks[0]?.from ?? 0;
	const indent = place.text.length - place.text.trimStart().length;
	let start = Math.min(indent, first);
	let lead = "";
	if (first - start > LEAD + 1) {
		start = first - LEAD;
		// Never inside a surrogate pair.
		const code = place.text.charCodeAt(start);
		if (code >= 0xdc00 && code <= 0xdfff) start--;
		lead = "…";
	}
	const shift = lead.length - start;
	return {
		text: lead + place.text.slice(start),
		marks: place.marks.map((m) => ({ from: m.from + shift, to: m.to + shift })),
	};
}

/**
 * A place's landing in Files changed, in the comparison on screen (no
 * `ps`/`head`/`from`: the page keeps its own, as CAR-357's file links
 * rely on): its target, an `earlier` one as a moved line on the compared
 * patch set's head (`comparedHead`, which it needs); null when no landing
 * reaches the row (no target, or no such head). A since view's gone
 * file's place lands on its line as any file's (CAR-515); one no landing
 * reaches opens the file at its top, as it always did.
 */
export function placeSearch(
	file: Pick<UsedInFile, "path" | "gone">,
	place: Pick<UsedInPlace, "target">,
	comparedHead: string | undefined,
): FilesSearch | null {
	const t = place.target;
	const none = file.gone ? { path: file.path } : null;
	if (!t) return none;
	if (!t.earlier) return { path: file.path, line: t.line, side: t.side };
	if (!comparedHead) return none;
	return {
		path: file.path,
		line: t.line,
		side: "RIGHT",
		moved: true,
		commit: comparedHead,
	};
}
