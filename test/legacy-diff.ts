/**
 * The diff listing and clusters as they were before CAR-602, kept verbatim
 * as the equivalence test's reference (src/server/diff/oneDiff.test.ts):
 * three `git diff` processes per comparison (`--raw`, `--numstat`, the
 * `-U0` patch), with its own copies of the flags and the patch parsing.
 * Never used by the server.
 */
import type { ChangedFile } from "../src/server/diff/files";
import { chooseEncoding, type TextEncoding } from "../src/server/diff/text";
import { GitError, runGit, runGitBuffer } from "../src/server/git";
import type { Cluster, FileStatus, LineCluster } from "../src/shared/types";

// Frozen copies of master's diff flags and patch parsing (as of CAR-602),
// so a later change to the live ones changes only the side under test.

const DIFF_ARGS = [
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

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Parses `git diff -U0` output: every hunk is one cluster. Each hunk consumes
 * exactly the line counts from its header; everything outside a hunk (file
 * headers, `diff --git` lines) is ignored.
 */
function parseU0Patch(patch: string): LineCluster[] {
	const clusters: LineCluster[] = [];
	let current = null as LineCluster | null;
	let oldLeft = 0;
	let newLeft = 0;
	let last: "-" | "+" | null = null;
	const lines = patch.split("\n");
	if (lines[lines.length - 1] === "") lines.pop();
	for (const line of lines) {
		if (line.startsWith("diff --git ")) {
			current = null;
			continue;
		}
		const inHunk: boolean = current !== null && (oldLeft > 0 || newLeft > 0);
		const header: RegExpExecArray | null = inHunk
			? null
			: HUNK_HEADER.exec(line);
		if (header) {
			current = {
				oldStart: Number(header[1]),
				oldCount: header[2] === undefined ? 1 : Number(header[2]),
				newStart: Number(header[3]),
				newCount: header[4] === undefined ? 1 : Number(header[4]),
				removed: [],
				added: [],
				lines: 0,
			};
			oldLeft = current.oldCount;
			newLeft = current.newCount;
			clusters.push(current);
			last = null;
		} else if (!current) {
		} else if (line.startsWith("-") && oldLeft > 0) {
			current.removed.push(line.slice(1));
			current.lines++;
			oldLeft--;
			last = "-";
		} else if (line.startsWith("+") && newLeft > 0) {
			current.added.push(line.slice(1));
			current.lines++;
			newLeft--;
			last = "+";
		} else if (line.startsWith("\\")) {
			if (last === "-") current.noNewlineOld = true;
			else if (last === "+") current.noNewlineNew = true;
		}
	}
	return clusters;
}

const short = (oid: string) => oid.slice(0, 7);

/**
 * The synthetic cluster for changes that have no changed lines (or that
 * line clusters can't express), so nothing can be missed.
 */
function fileLevelCluster(
	file: ChangedFile,
	hasLineClusters: boolean,
): Omit<Cluster, "key"> | null {
	const modeChanged =
		file.oldMode !== undefined &&
		file.newMode !== undefined &&
		file.oldMode !== file.newMode;
	const parts: string[] = [];
	const add = (text: string) =>
		parts.push(parts.length === 0 ? text : text.toLowerCase());
	if (file.submodule) {
		add(`Submodule moved ${short(file.oldOid)} → ${short(file.newOid)}`);
	} else {
		if (file.status === "renamed") add(`Renamed from ${file.oldPath}`);
		// A binary whose two sides are the same blob (only renamed, or only
		// its mode changed) says what changed, never that its bytes did.
		if (file.binary && file.oldOid !== file.newOid) add("Binary file changed");
		if (modeChanged) add(`Mode changed ${file.oldMode} → ${file.newMode}`);
	}
	if (parts.length === 0 && !hasLineClusters) {
		if (file.additions === 0 && file.deletions === 0) {
			if (file.status === "added") add("Empty file added");
			else if (file.status === "deleted") add("Empty file deleted");
		}
	}
	if (parts.length === 0) return null;
	const label = parts.join(", ");
	return {
		kind: "file",
		label,
		oldStart: 0,
		oldCount: 0,
		newStart: 0,
		newCount: 0,
		removed: [],
		added: [],
		lines: 0,
	};
}

const quoteHeaderPath = (path: string) =>
	/["\\]/.test(path) || [...path].some((ch) => ch.charCodeAt(0) < 32)
		? `"${path
				.replace(/\\/g, "\\\\")
				.replace(/"/g, '\\"')
				.replace(/\n/g, "\\n")
				.replace(/\t/g, "\\t")}"`
		: path;

const NEWLINE = Buffer.from("\n");
const DIFF_HEADER = Buffer.from("diff --git ");

/** The `diff --git` header lines git can print for this file. */
function headersFor(file: { path: string; oldPath?: string }): string[] {
	const oldPath = file.oldPath ?? file.path;
	return [
		`diff --git a/${oldPath} b/${file.path}`,
		`diff --git ${quoteHeaderPath(`a/${oldPath}`)} ${quoteHeaderPath(`b/${file.path}`)}`,
	];
}

/**
 * Splits a whole-diff patch into its `diff --git` sections, by header line.
 * Works on bytes so content lines stay byte-exact until decoded. A type
 * change (file ↔ symlink) prints a deletion and an addition under one
 * header: they stay together, as that one file's section.
 */
function splitPatch(patch: Buffer): Map<string, Buffer> {
	const sections = new Map<string, Buffer[]>();
	let current: Buffer[] | null = null;
	for (let pos = 0; pos < patch.length; ) {
		const found = patch.indexOf(0x0a, pos);
		const eol = found < 0 ? patch.length : found;
		const line = patch.subarray(pos, eol);
		if (line.subarray(0, DIFF_HEADER.length).equals(DIFF_HEADER)) {
			const header = line.toString("utf8");
			current = sections.get(header) ?? [];
			sections.set(header, current);
		}
		if (current) {
			current.push(current.length > 0 ? Buffer.concat([NEWLINE, line]) : line);
		} else if (line.length > 0) {
			throw new GitError("git diff printed text before its first file");
		}
		pos = eol + 1;
	}
	return new Map([...sections].map(([h, parts]) => [h, Buffer.concat(parts)]));
}

/**
 * One file's clusters from its own `-U0` section. The changed lines parsed
 * must add up to the file's numstat counts (taken with the same diff
 * options and zero context), or this throws: a cluster can never go missing.
 */
function clustersFromSection(
	section: Buffer,
	file: ChangedFile,
	encoding?: TextEncoding,
): Omit<Cluster, "key">[] {
	let lineClusters: Omit<Cluster, "key">[] = [];
	if (!file.binary && !file.submodule) {
		// Non-strict decoding: header lines may hold non-UTF-8 path bytes;
		// content lines are valid in the chosen encoding.
		const parsed = parseU0Patch(
			section.toString(encoding ?? chooseEncoding(section)),
		);
		const removed = parsed.reduce((n, c) => n + c.removed.length, 0);
		const added = parsed.reduce((n, c) => n + c.added.length, 0);
		if (removed !== file.deletions || added !== file.additions) {
			throw new GitError(
				`Could not extract line clusters for ${file.path}: expected -${file.deletions}/+${file.additions} lines, parsed -${removed}/+${added}`,
			);
		}
		lineClusters = parsed.map((c) => ({ ...c, kind: "lines" as const }));
	}
	const fileCluster = fileLevelCluster(file, lineClusters.length > 0);
	return fileCluster ? [fileCluster, ...lineClusters] : lineClusters;
}

const ZERO_MODE = "000000";
const SUBMODULE_MODE = "160000";

const STATUS: Record<string, FileStatus> = {
	A: "added",
	D: "deleted",
	M: "modified",
	R: "renamed",
	T: "type-changed",
};

interface RawEntry {
	oldMode: string;
	newMode: string;
	oldOid: string;
	newOid: string;
	status: FileStatus;
	path: string;
	oldPath?: string;
}

function parseRaw(output: string): RawEntry[] {
	const tokens = output.split("\0");
	const entries: RawEntry[] = [];
	let i = 0;
	while (i < tokens.length && tokens[i]?.startsWith(":")) {
		const [oldMode, newMode, oldOid, newOid, code] = (tokens[i++] as string)
			.slice(1)
			.split(" ");
		const status = STATUS[code?.[0] ?? ""];
		if (!oldMode || !newMode || !oldOid || !newOid || !status) {
			throw new GitError(`Unexpected git diff --raw record: ${tokens[i - 1]}`);
		}
		const first = tokens[i++] as string;
		const entry: RawEntry = {
			oldMode,
			newMode,
			oldOid,
			newOid,
			status,
			path: first,
		};
		if (status === "renamed") {
			entry.oldPath = first;
			entry.path = tokens[i++] as string;
		}
		entries.push(entry);
	}
	return entries;
}

interface NumstatEntry {
	additions: number;
	deletions: number;
	binary: boolean;
}

function parseNumstat(output: string): NumstatEntry[] {
	const tokens = output.split("\0");
	const entries: NumstatEntry[] = [];
	let i = 0;
	while (i < tokens.length && tokens[i] !== "") {
		const token = tokens[i++] as string;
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
	return entries;
}

/** The old listChangedFiles: `--raw` and `--numstat`, two processes. */
export async function legacyListChangedFiles(
	repo: string,
	base: string,
	head: string,
	paths: string[] = [],
): Promise<ChangedFile[]> {
	const [raw, numstat] = await Promise.all([
		runGit(repo, [
			...DIFF_ARGS,
			"--raw",
			"-z",
			"--no-abbrev",
			base,
			head,
			"--",
			...paths,
		]),
		runGit(repo, [...DIFF_ARGS, "--numstat", "-z", base, head, "--", ...paths]),
	]);
	const rawEntries = parseRaw(raw);
	const stats = parseNumstat(numstat);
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

/** The old buildAllClusters: the `-U0` patch, a third process. */
export async function legacyBuildAllClusters(
	repo: string,
	base: string,
	head: string,
	files: ChangedFile[],
	encodings: (TextEncoding | undefined)[] = [],
	paths: string[] = [],
): Promise<Omit<Cluster, "key">[][]> {
	const patch = await runGitBuffer(repo, [
		...DIFF_ARGS,
		"-U0",
		base,
		head,
		"--",
		...paths,
	]);
	const sections = splitPatch(patch);
	const result = files.map((file, i) => {
		const header = headersFor(file).find((h) => sections.has(h));
		if (header === undefined) {
			throw new GitError(`git diff printed no section for ${file.path}`);
		}
		const section = sections.get(header) as Buffer;
		sections.delete(header);
		return clustersFromSection(section, file, encodings[i]);
	});
	if (sections.size > 0) {
		const [extra] = sections.keys();
		throw new GitError(
			`git diff printed a section not in the listing: ${extra}`,
		);
	}
	return result;
}

/** The old `-U0` patch of `base`..`head`, with the frozen flags. */
export function legacyU0Patch(
	repo: string,
	base: string,
	head: string,
	paths: string[] = [],
): Promise<Buffer> {
	return runGitBuffer(repo, [...DIFF_ARGS, "-U0", base, head, "--", ...paths]);
}
