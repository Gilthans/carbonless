import type { FileStatus, FileSummary } from "../../shared/types.js";
import { GitError, runGit, runGitBuffer } from "../git.js";

export const DIFF_ARGS = [
	"-c",
	"core.quotePath=false",
	// Zero context unless a call asks for more: git's change counts can
	// depend on the context size (blank lines may align differently), so
	// --numstat must count with the same zero context as the -U0 patch the
	// clusters come from.
	"-c",
	"diff.context=0",
	"-c",
	"diff.renames=true",
	"diff",
	"--no-color",
	"--no-ext-diff",
	"--no-textconv",
	"--diff-algorithm=myers",
	"-M",
	"--ignore-submodules=none",
	"--inter-hunk-context=0",
	"--indent-heuristic",
	"--src-prefix=a/",
	"--dst-prefix=b/",
];

export type ChangedFile = Omit<FileSummary, "index" | "clusters"> & {
	oldOid: string;
	newOid: string;
};

const ZERO_MODE = "000000";
const SUBMODULE_MODE = "160000";

const STATUS: Record<string, FileStatus> = {
	A: "added",
	D: "deleted",
	M: "modified",
	R: "renamed",
	T: "type-changed",
};

export interface RawEntry {
	oldMode: string;
	newMode: string;
	oldOid: string;
	newOid: string;
	status: FileStatus;
	path: string;
	oldPath?: string;
}

/** A NUL-separated output's token at index `i` (undefined past the end). */
type Tokens = (i: number) => string | undefined;

/**
 * `--raw -z` records from token `at` on (each a `:`-led record, then its
 * path, or a rename's old and new path), up to the first token that isn't
 * one; `next` is that token's index.
 */
function parseRawTokens(
	tok: Tokens,
	at = 0,
): { entries: RawEntry[]; next: number } {
	const entries: RawEntry[] = [];
	let i = at;
	while (tok(i)?.startsWith(":")) {
		const [oldMode, newMode, oldOid, newOid, code] = (tok(i++) as string)
			.slice(1)
			.split(" ");
		const status = STATUS[code?.[0] ?? ""];
		if (!oldMode || !newMode || !oldOid || !newOid || !status) {
			throw new GitError(`Unexpected git diff --raw record: ${tok(i - 1)}`);
		}
		const first = tok(i++);
		if (first === undefined) {
			throw new GitError("git diff --raw record without its path");
		}
		const entry: RawEntry = {
			oldMode,
			newMode,
			oldOid,
			newOid,
			status,
			path: first,
		};
		if (status === "renamed") {
			const to = tok(i++);
			if (to === undefined) {
				throw new GitError("git diff --raw rename without its new path");
			}
			entry.oldPath = first;
			entry.path = to;
		}
		entries.push(entry);
	}
	return { entries, next: i };
}

/** `git diff --raw -z` output's records. */
export function parseRaw(output: string): RawEntry[] {
	const tokens = output.split("\0");
	return parseRawTokens((i) => tokens[i]).entries;
}

export interface NumstatEntry {
	additions: number;
	deletions: number;
	binary: boolean;
}

/**
 * `--numstat -z` records from token `at` on: at most `count` of them, up
 * to the first empty token; `next` is the index after the last read.
 */
function parseNumstatTokens(
	tok: Tokens,
	at = 0,
	count = Number.POSITIVE_INFINITY,
): { entries: NumstatEntry[]; next: number } {
	const entries: NumstatEntry[] = [];
	let i = at;
	for (
		let token = tok(i);
		entries.length < count && token !== undefined && token !== "";
		token = tok(i)
	) {
		i++;
		const match = /^([^\t]*)\t([^\t]*)\t([\s\S]*)$/.exec(token);
		if (!match)
			throw new GitError(`Unexpected git diff --numstat record: ${token}`);
		const [, add, del, rest] = match;
		if (rest === "") i += 2; // rename: old and new path follow
		const binary = add === "-" && del === "-";
		entries.push({
			additions: binary ? 0 : Number(add),
			deletions: binary ? 0 : Number(del),
			binary,
		});
	}
	return { entries, next: i };
}

/** `git diff --numstat -z` output's records. */
export function parseNumstat(output: string): NumstatEntry[] {
	const tokens = output.split("\0");
	return parseNumstatTokens((i) => tokens[i]).entries;
}

/**
 * A comparison's files from its raw records and numstat counts, which
 * must be one per file, in the same order.
 */
export function changedFiles(
	rawEntries: RawEntry[],
	stats: NumstatEntry[],
): ChangedFile[] {
	if (rawEntries.length !== stats.length) {
		throw new GitError("git diff --raw and --numstat disagree on file count");
	}
	return rawEntries.map((entry, i) => {
		const stat = stats[i] as NumstatEntry;
		const file: ChangedFile = {
			path: entry.path,
			status: entry.status,
			binary: stat.binary,
			submodule:
				entry.oldMode === SUBMODULE_MODE || entry.newMode === SUBMODULE_MODE,
			additions: stat.additions,
			deletions: stat.deletions,
			oldOid: entry.oldOid,
			newOid: entry.newOid,
		};
		if (entry.oldPath !== undefined) file.oldPath = entry.oldPath;
		if (entry.oldMode !== ZERO_MODE) file.oldMode = entry.oldMode;
		if (entry.newMode !== ZERO_MODE) file.newMode = entry.newMode;
		return file;
	});
}

/**
 * The paths of `base`..`head`'s changed file whose path or old path is
 * `path`, renames paired as the page's listing pairs them (the whole
 * comparison's `--raw`, DIFF_ARGS: no blob content read beyond rename
 * scoring); null when the comparison doesn't change it.
 */
export async function changedPathsOf(
	repo: string,
	base: string,
	head: string,
	path: string,
): Promise<{ path: string; oldPath?: string } | null> {
	const raw = await runGit(repo, [
		...DIFF_ARGS,
		"--raw",
		"-z",
		"--no-abbrev",
		base,
		head,
	]);
	const entry = parseRaw(raw).find(
		(e) => e.path === path || e.oldPath === path,
	);
	if (!entry) return null;
	return entry.oldPath === undefined
		? { path: entry.path }
		: { path: entry.path, oldPath: entry.oldPath };
}

/**
 * One comparison's listing and its `-U0` patch, from one `git diff`
 * (CAR-602): the raw records and numstat counts of every changed file, in
 * raw diff order, and the patch the clusters are cut from (clusters.ts
 * `comparisonClusters`), so renames pair the same in all three.
 */
export interface Comparison {
	files: ChangedFile[];
	/** The whole comparison's `-U0` patch, byte-exact. */
	patch: Buffer;
}

/**
 * The files changed between `base` and `head` (commits or trees), in raw
 * diff order, and their `-U0` patch: ONE `git diff --raw --numstat --patch
 * -z` (on Windows each process start costs, CAR-602). `paths` limits the
 * diff to those paths (a pathspec after `--`: renames are detected among
 * them only).
 */
export async function diffComparison(
	repo: string,
	base: string,
	head: string,
	paths: string[] = [],
): Promise<Comparison> {
	const out = await runGitBuffer(repo, [
		...DIFF_ARGS,
		"--raw",
		"--numstat",
		"--patch",
		"-U0",
		"-z",
		"--no-abbrev",
		base,
		head,
		"--",
		...paths,
	]);
	return parseComparison(out);
}

/**
 * Splits one `git diff --raw --numstat --patch -z` output: the raw
 * records, then one numstat record per file (NUL-terminated), then one
 * NUL, then the patch. The listing is decoded as UTF-8 token by token (as
 * runGit decodes it; a NUL never sits inside a UTF-8 sequence); the patch
 * stays bytes. Anything off (counts that disagree, no separator before the
 * patch, a patch with no listing) throws: a file can never go missing.
 */
export function parseComparison(out: Buffer): Comparison {
	const tokens: string[] = [];
	/** Byte offset where the next unread token starts. */
	let pos = 0;
	const tok: Tokens = (i) => {
		while (tokens.length <= i && pos < out.length) {
			const nul = out.indexOf(0, pos);
			if (nul < 0) {
				throw new GitError("git diff's listing ended without a NUL");
			}
			tokens.push(out.subarray(pos, nul).toString("utf8"));
			pos = nul + 1;
		}
		return tokens[i];
	};
	const raw = parseRawTokens(tok);
	const stats = parseNumstatTokens(tok, raw.next, raw.entries.length);
	const files = changedFiles(raw.entries, stats.entries);
	if (files.length === 0) {
		if (out.length > 0) {
			throw new GitError("git diff printed output without a listing");
		}
		return { files, patch: Buffer.alloc(0) };
	}
	// The separator: the empty token right after the last numstat record.
	if (tok(stats.next) !== "") {
		throw new GitError(
			"git diff --raw and --numstat disagree on file count, or no patch followed",
		);
	}
	return { files, patch: out.subarray(pos) };
}

/**
 * The files changed between `base` and `head` (`diffComparison`'s
 * listing, without the patch).
 */
export async function listChangedFiles(
	repo: string,
	base: string,
	head: string,
	paths: string[] = [],
): Promise<ChangedFile[]> {
	return (await diffComparison(repo, base, head, paths)).files;
}
