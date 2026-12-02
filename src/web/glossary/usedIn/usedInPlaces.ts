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
import { fileLines } from "../../files/find/findInPr";

/** One line where the entry is used. */
export interface UsedInPlace {
	side: DiffSide;
	line: number;
	text: string;
	/** The entry's matches on the line (UTF-16 offsets), left to right. */
	marks: readonly { from: number; to: number }[];
}

/** A file's places, in the diff's order. */
export interface UsedInFile {
	index: number;
	path: string;
	places: UsedInPlace[];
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
 * without, the clusters' changed lines when `clusters`, else none) that
 * have a match of `entry`. Binary files and submodules have none; files
 * with none are left out.
 */
export function usedInPlaces(
	files: readonly FileView[],
	hunksOf: (file: FileView) => FileHunks | undefined,
	contextOf: (file: FileView) => readonly DiffLine[],
	matches: LineMatcher,
	entry: string,
	clusters: boolean,
): UsedInFile[] {
	const out: UsedInFile[] = [];
	for (const file of files) {
		if (file.binary || file.submodule) continue;
		const places: UsedInPlace[] = [];
		for (const l of fileLines(
			file,
			hunksOf(file),
			contextOf(file),
			false,
			clusters,
		)) {
			let marks: { from: number; to: number }[] | undefined;
			for (const m of matches(l.text)) {
				if (m.entry !== entry) continue;
				if (!marks) marks = [];
				marks.push({ from: m.from, to: m.to });
			}
			if (marks)
				places.push({ side: l.side, line: l.line, text: l.text, marks });
		}
		if (places.length > 0)
			out.push({ index: file.index, path: file.path, places });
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
export function placeSnippet(place: UsedInPlace): {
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
