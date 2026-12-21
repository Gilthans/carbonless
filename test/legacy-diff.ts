/**
 * The diff listing and clusters as they were before CAR-602, kept verbatim
 * as the equivalence test's reference (src/server/diff/oneDiff.test.ts):
 * three `git diff` processes per comparison (`--raw`, `--numstat`, the
 * `-U0` patch). Never used by the server.
 */
import {
	clustersFromSection,
	headersFor,
	splitPatch,
} from "../src/server/diff/clusters";
import { type ChangedFile, DIFF_ARGS } from "../src/server/diff/files";
import type { TextEncoding } from "../src/server/diff/text";
import { GitError, runGit, runGitBuffer } from "../src/server/git";
import type { Cluster, FileStatus } from "../src/shared/types";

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
