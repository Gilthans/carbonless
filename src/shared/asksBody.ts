import { commentForGithub } from "./codeRefLinks.js";
import { escapeTags } from "./markdownEscape.js";

/** Where the asks post: the PR, the commit, and the files the PR has there (TriageFiles). */
export interface AsksAt {
	owner: string;
	repo: string;
	number: number;
	commit: string;
	files: ReadonlySet<string>;
}

/**
 * The one review the asks post as (CAR-604, "What posts"): a numbered list,
 * in the reviewer's words. What Preview renders and what goes to GitHub,
 * character for character (GitHub's copy also has crb's hidden marker).
 * `at`: where their links to `path:line` lead; null: nowhere, so they are
 * plain text.
 */
export const asksBody = (
	asks: readonly { text: string }[],
	at: AsksAt | null,
): string =>
	asks.map(({ text }, i) => `${i + 1}. ${posted(text, at)}`).join("\n");

/**
 * Whether what asksBody makes of the asks depends on the PR's files: one may
 * hold a link to `path:line`, in any of Markdown's forms (`[it](a.ts:1)`,
 * `<a.ts:1>`, a definition's `[it]: a.ts:1`). Bare, it is no link. Too often
 * yes only costs a read; a no that is wrong would show another text than posts.
 */
export const linksToFiles = (asks: readonly { text: string }[]): boolean =>
	asks.some(({ text }) => /(?:\]\(|\]:|<).*:\d/s.test(text));

/**
 * An ask as every comment is posted (escapeTags), and beyond that with
 * nothing in it that GitHub would hide: the author must see every ask. What
 * is escaped here first is then text to escapeTags, not markup it skips. Its
 * code addresses and links to `path:line` are GitHub's own there, as a
 * suggested comment's (CAR-267): read last, from the Markdown GitHub gets. A
 * link that becomes its words may leave them at the start.
 */
const posted = (text: string, at: AsksAt | null): string =>
	showStart(
		commentForGithub(
			escapeTags(showMarkup(showStart(text))),
			at,
			at?.files ?? new Set(),
		),
	);

/** The lists and quotes an ask may start with: what follows starts a block too. */
const NESTED = /^(?:(?:[-+*]|\d{1,9}[.)])\s+|>\s?)*/;
/**
 * A block that hides its own line: a link's or a footnote's definition
 * (`[nit]: rename`; its label holds no bracket of its own), and a code
 * fence, whose first line is never drawn (one with backticks closes on its
 * line when it is code: no fence).
 */
const HIDES_ITSELF = /^(?:\[(?:[^[\]\\]|\\.)+\]:|`{3,}[^`]*$|~{3})/;

function showStart(text: string): string {
	const at = NESTED.exec(text)?.[0].length ?? 0;
	return HIDES_ITSELF.test(text.slice(at))
		? `${text.slice(0, at)}\\${text.slice(at)}`
		: text;
}

/**
 * `text` with every `<!` and `<?` escaped but those in a code span: an HTML
 * comment, a declaration or an instruction isn't drawn, and one never
 * closed would hide every ask after it. A backtick after any `<` may be a
 * tag's own (`<b title="`">`), so no span is trusted from there on: at worst
 * a backslash shows in some code.
 */
function showMarkup(text: string): string {
	if (!/<[!?]/.test(text)) return text;
	let out = "";
	let tags = false;
	for (let i = 0; i < text.length; ) {
		const take = (length: number) => {
			out += text.slice(i, i + length);
			i += length;
		};
		const c = text[i];
		if (c === "\\") {
			take(2);
		} else if (c === "`") {
			const run = /^`+/.exec(text.slice(i))?.[0].length ?? 1;
			const span = tags ? 0 : codeSpan(text, i, run);
			take(span || run);
		} else if (c === "<" && /[!?]/.test(text[i + 1] ?? "")) {
			out += "\\";
			take(2);
		} else {
			tags ||= c === "<";
			take(1);
		}
	}
	return out;
}

/** The length of the code span whose `run` backticks open at `at`; 0 when nothing closes it. */
function codeSpan(text: string, at: number, run: number): number {
	for (const m of text.slice(at + run).matchAll(/`+/g)) {
		if (m[0].length === run) return run + m.index + run;
	}
	return 0;
}
