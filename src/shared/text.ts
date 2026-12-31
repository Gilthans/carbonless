/**
 * Text rules shared by what crb stores (the glossary, a review's chapters,
 * the triage): how a text is cleaned before it is measured and kept, and
 * how a problem names a length or quotes what was sent.
 */

/**
 * Bidi embeddings, overrides and isolates: they make a term show as
 * another string (Trojan Source). Stripped from every name and definition,
 * the reviewer's and the agent's.
 */
const BIDI = /[\u202a-\u202e\u2066-\u2069]/g;

/** One line, no control or bidi characters, trimmed: a term, a synonym, a book's name or a title. */
export const cleanName = (text: string) =>
	text
		.replace(BIDI, "")
		// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
		.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
		.trim();

/**
 * No control or bidi characters but newlines and tabs; line ends
 * normalized, trimmed: a definition (and a chapter's intro or a split's
 * overview, CAR-34; a triage's Markdown, CAR-604).
 */
export const cleanDefinition = (text: string) =>
	text
		.replace(BIDI, "")
		.replace(/\r\n?|[\u2028\u2029]/g, "\n")
		// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
		.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
		.trim();

/** A count in a message: `1,024`. */
export const count = (n: number): string => n.toLocaleString("en-US");

/** Characters that show nothing, or reorder what shows: control, zero-width and bidirectional ones and the byte-order mark. */
const HIDDEN =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: showing them is the point
	/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g;

/** `text` with its hidden characters escaped (`\u202e`), `max` characters at most: a message that holds text nobody checked. */
export const unhidden = (text: string, max: number): string =>
	text
		.slice(0, max)
		.replace(
			HIDDEN,
			(c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
		)
		.slice(0, max);

/**
 * Untrusted text in a message: its first 40 characters, quoted, the hidden
 * ones escaped (C0 as JSON writes them).
 */
export const quoted = (text: string): string =>
	unhidden(JSON.stringify(text.slice(0, 40)), 1000);

/** Characters that draw nothing (beside what trim removes): Unicode's default-ignorable ones (zero-width, bidirectional, variation selectors, tags, fillers…) and controls. */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cc}]/gu;

/** "a title of 121 characters: at most 120", or null. */
export function lengthProblem(
	what: string,
	text: string,
	max: number,
	min = 0,
): string | null {
	// Only bidi, zero-width or control characters show nothing: empty.
	if (min > 0 && text.replace(INVISIBLE, "").trim().length === 0) {
		return `an empty ${what}: ${count(min)} to ${count(max)} characters`;
	}
	if (text.length > max) {
		return `a${/^[aeiou]/.test(what) ? "n" : ""} ${what} of ${count(text.length)} characters: at most ${count(max)}`;
	}
	return null;
}
