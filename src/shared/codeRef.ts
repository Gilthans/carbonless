import { isSafePath, MAX_PR_NUMBER, validOwnerRepo } from "./repoPath.js";

/**
 * Agent code references (CAR-267): the address in a Markdown link of the
 * agent's that names code. Two forms:
 *
 * - `path:line` or `path:start-end`: a file of the PR under review
 *   (parsePathLines);
 * - `crb:code/<owner>/<repo>/<pr>/<commit>/<path>:<start>-<end>`: code in
 *   any PR, at the head the agent read (parseCodeAddress), with
 *   `?side=LEFT&base=<commit>` for removed code (its lines count on that
 *   merge base, and the path is the old file's) and `from=<commit>` for the
 *   since view from that patch set.
 *
 * The address carries everything: nothing is stored for a reference. It is
 * the agent's text, so untrusted: a reader takes the checked parts and
 * builds its own link from them (crb's, or githubPermalink), never the
 * address itself. `crb:<kind>/…` is left to other kinds of link.
 */

/** The highest line number a link may name (no file has more). */
export const MAX_LINE = 10_000_000;

const OID = /^[0-9a-f]{40}$/;

export interface CodeAddress {
	owner: string;
	repo: string;
	number: number;
	/** The PR's head the agent read. */
	commit: string;
	/** The file: at `commit`, or for a LEFT address at `base`. */
	path: string;
	start: number;
	end: number;
	/** LEFT: removed code, its lines counted on `base`. */
	side: "LEFT" | "RIGHT";
	/** LEFT only: the merge base its lines count on. */
	base?: string;
	/** The since view's earlier patch set, by its head. */
	from?: string;
}

/** Whether a link's address is meant as a code address, valid or not. */
export const isCodeAddress = (href: string): boolean =>
	/^\s*crb:code(?![\w-])/i.test(href);

/** `<path>:<line>` or `<path>:<start>-<end>`: the path is all before the last colon. */
const LINES = /^(.+):([0-9]{1,15})(?:-([0-9]{1,15}))?$/s;

/**
 * An address's `path:line` or `path:start-end`: positive lines, the end
 * not before the start; else null. The path is as written: the caller
 * checks it (against the PR's files, or isSafePath).
 */
export function parsePathLines(
	text: string,
): { path: string; start: number; end: number } | null {
	const m = LINES.exec(text);
	if (!m) return null;
	const start = Number(m[2]);
	const end = m[3] === undefined ? start : Number(m[3]);
	if (start < 1 || end < start || end > MAX_LINE) return null;
	return { path: m[1] as string, start, end };
}

const decoded = (text: string): string | null => {
	try {
		return decodeURIComponent(text);
	} catch {
		return null;
	}
};

/** A path a code address may name: a safe one, never an option or several lines. */
const isCodePath = (path: string): boolean =>
	isSafePath(path) &&
	path.length <= 4096 &&
	!path.startsWith("-") &&
	!/[\r\n]/.test(path);

/** The parts of a `crb:code/…` address, each checked; null when any is wrong. */
export function parseCodeAddress(href: string): CodeAddress | null {
	if (!href.startsWith("crb:code/")) return null;
	const query = href.indexOf("?");
	const target = query < 0 ? href : href.slice(0, query);
	if (target.includes("#")) return null;
	const [, owner = "", repo = "", pr = "", commit = "", ...rest] =
		target.split("/");
	if (!validOwnerRepo(owner, repo)) return null;
	if (!/^[1-9][0-9]{0,9}$/.test(pr) || Number(pr) > MAX_PR_NUMBER) return null;
	if (!OID.test(commit)) return null;
	const lines = parsePathLines(rest.join("/"));
	const path = lines && decoded(lines.path);
	if (!lines || !path || !isCodePath(path)) return null;
	const params = new Map<string, string>();
	for (const part of query < 0 ? [] : href.slice(query + 1).split("&")) {
		const [key = "", value = "", more] = part.split("=");
		if (!["side", "base", "from"].includes(key)) return null;
		if (more !== undefined || params.has(key)) return null;
		params.set(key, value);
	}
	const side = params.get("side") ?? "RIGHT";
	const base = params.get("base");
	const from = params.get("from");
	if (side !== "LEFT" && side !== "RIGHT") return null;
	// Removed lines count on a merge base; new ones never do.
	if ((side === "LEFT") !== (base !== undefined)) return null;
	if (base !== undefined && !OID.test(base)) return null;
	if (from !== undefined && !OID.test(from)) return null;
	return {
		owner,
		repo,
		number: Number(pr),
		commit,
		path,
		start: lines.start,
		end: lines.end,
		side,
		...(base !== undefined ? { base } : {}),
		...(from !== undefined ? { from } : {}),
	};
}

/**
 * A path as an address holds it: what Markdown or a URL would read as its
 * own (spaces, colons, brackets, `?`, `#`, `%`, non-ASCII) is
 * percent-encoded, the slashes stay. Throws on a lone surrogate.
 */
const encodePath = (path: string): string =>
	path
		.split("/")
		.map((s) =>
			encodeURIComponent(s).replace(
				/[!'()*]/g,
				(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
			),
		)
		.join("/");

/** `:<start>` or `:<start>-<end>`. */
const linesOf = (a: { start: number; end: number }): string =>
	a.end > a.start ? `${a.start}-${a.end}` : `${a.start}`;

/** The address parseCodeAddress reads back as `a`; null for parts no address can carry. */
export function codeAddress(a: CodeAddress): string | null {
	let path: string;
	try {
		path = encodePath(a.path);
	} catch {
		return null;
	}
	const query = [
		...(a.side === "LEFT" ? ["side=LEFT", `base=${a.base ?? ""}`] : []),
		...(a.from !== undefined ? [`from=${a.from}`] : []),
	].join("&");
	const href = `crb:code/${a.owner}/${a.repo}/${a.number}/${a.commit}/${path}:${linesOf(a)}${query ? `?${query}` : ""}`;
	return parseCodeAddress(href) ? href : null;
}

/** Whether an address names PR `pr` (GitHub's names ignore case). */
export const sameRepo = (
	a: { owner: string; repo: string },
	b: { owner: string; repo: string },
): boolean =>
	a.owner.toLowerCase() === b.owner.toLowerCase() &&
	a.repo.toLowerCase() === b.repo.toLowerCase();

export const samePr = (
	a: { owner: string; repo: string; number: number },
	b: { owner: string; repo: string; number: number },
): boolean => a.number === b.number && sameRepo(a, b);

/** `40–44`, or `40`. */
export const lineRange = (a: { start: number; end: number }): string =>
	a.end > a.start ? `${a.start}–${a.end}` : `${a.start}`;

/** `#123` in this repo, `acme/api#87` in another. */
export const prName = (
	a: { owner: string; repo: string; number: number },
	here: { owner: string; repo: string },
): string => `${sameRepo(a, here) ? "" : `${a.owner}/${a.repo}`}#${a.number}`;

/** What a line anchor on GitHub needs before it: a Markdown file is rendered there, and only its source has lines. */
export const sourceQuery = (path: string): string =>
	/\.(md|mdx|markdown)$/i.test(path) ? "?plain=1" : "";

/** GitHub's permanent link to the same lines, on the commit they count on. */
export function githubPermalink(a: CodeAddress): string {
	const commit = a.side === "LEFT" ? (a.base ?? a.commit) : a.commit;
	const lines = a.end > a.start ? `L${a.start}-L${a.end}` : `L${a.start}`;
	return `https://github.com/${a.owner}/${a.repo}/blob/${commit}/${encodePath(a.path)}${sourceQuery(a.path)}#${lines}`;
}

/** A `crb:code/…` address inside text: up to white space or what ends a Markdown target. */
const IN_TEXT = /crb:code\/[^\s<>()[\]"'`\\]+/g;

/** Punctuation after a bare address is the sentence's, never the address's. */
const trimmed = (href: string): string => href.replace(/[.,;:!?]+$/, "");

/** The valid addresses in a text, as links or bare. */
export const addressesIn = (text: string): string[] =>
	[...text.matchAll(IN_TEXT)]
		.map((m) => trimmed(m[0]))
		.filter((href) => parseCodeAddress(href) !== null);

/**
 * Every valid `crb:code` address in a text as GitHub's permanent link. An
 * address that isn't one stays as written. A comment's code is not this
 * function's to know (commentForGithub).
 */
export const forGithub = (text: string): string =>
	text.replace(IN_TEXT, (found) => {
		const href = trimmed(found);
		const a = parseCodeAddress(href);
		return a ? githubPermalink(a) + found.slice(href.length) : found;
	});
