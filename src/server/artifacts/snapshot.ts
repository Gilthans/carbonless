import { createHash } from "node:crypto";
import type { ArtifactFile, ArtifactVersion } from "../../shared/artifacts.js";
import type { MapHunk } from "../../shared/tracer/lineMapper.js";
import type { Cluster, FileSummary, Snapshot } from "../../shared/types.js";
import { readBlob } from "../catFile.js";
import { parseU0Patch } from "../diff/clusters.js";
import { DIFF_ARGS } from "../diff/files.js";
import { clusterKeys } from "../diff/identity.js";
import { fileText } from "../diff/snapshot.js";
import { runGitBuffer } from "../git.js";
import type { ResolvedArtifacts } from "./resolve.js";

/*
 * The Review Artifacts tab as a synthetic snapshot (CAR-438): one file per
 * shown row (its before version against its after) and per unplaced
 * version (against nothing), cut into clusters as a changed file is, so
 * the line marks, their writes and the coverage join of changed files
 * (lineMarks.ts, lineWrite.ts, coverage.ts) work on its lines unchanged.
 *
 * A file's `path` is its version pair, `<before id>..<after id>/<path>`
 * (`-` for a missing side): the marks on it are stored under that path
 * (marks.ts), so a mark always names the lines of two fixed blobs. A new
 * version is a new path, unmarked until a carry fills it (marks.ts).
 */

/**
 * The snapshot id the reviewer's artifact marks are stored under in their
 * progress ref (marks.ts): no patch set has it (theirs are 64 hex).
 */
export const ARTIFACT_MARKS = "artifacts";

/**
 * The snapshot id of the reviewer's marks in the since view (principle 9):
 * its version pairs' marks are kept apart from the full view's, as the
 * Files since view's `since-lines-state` are, even where both views show
 * the same pair (an artifact added since, with no base side).
 */
export const ARTIFACT_SINCE_MARKS = "artifacts-since";

/** How the snapshot reads blobs and diffs them (git; tests may break it). */
export interface ArtifactIo {
	read(blob: string): Promise<Uint8Array>;
	/** The `-U0` hunks of `oldBlob` → `newBlob`. */
	diff(oldBlob: string, newBlob: string): Promise<MapHunk[]>;
}

/** Blobs and diffs from the clone holding the artifacts refs. */
export function gitArtifactIo(repo: string): ArtifactIo {
	const diffs = new Map<string, Promise<MapHunk[]>>();
	return {
		read: (blob) => readBlob(repo, blob),
		diff(oldBlob, newBlob) {
			const key = `${oldBlob}..${newBlob}`;
			let hunks = diffs.get(key);
			if (!hunks) {
				hunks = blobHunks(repo, oldBlob, newBlob);
				hunks.catch(() => diffs.delete(key));
				diffs.set(key, hunks);
			}
			return hunks;
		},
	};
}

const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

async function blobHunks(
	repo: string,
	oldBlob: string,
	newBlob: string,
): Promise<MapHunk[]> {
	if (!OID.test(oldBlob) || !OID.test(newBlob)) {
		throw new Error("Not a blob id");
	}
	if (oldBlob === newBlob) return [];
	const patch = await runGitBuffer(repo, [
		...DIFF_ARGS,
		"-U0",
		"--text",
		oldBlob,
		newBlob,
	]);
	return parseU0Patch(patch.toString("latin1")).map(
		({ oldStart, oldCount, newStart, newCount }) => ({
			oldStart,
			oldCount,
			newStart,
			newCount,
		}),
	);
}

export interface ArtifactSnapshot {
	snapshot: Snapshot;
	files: ArtifactFile[];
	/** Each file's cluster identities (BuiltFile), by index. */
	identities: string[][];
	/** The snapshot id its marks are stored under (ARTIFACT_MARKS or ARTIFACT_SINCE_MARKS). */
	marks: string;
	/** The since view's earlier patch set; null for the full view. */
	since: number | null;
}

/** The marks path of a version pair: `<before id>..<after id>/<path>`. */
export const pairKey = (
	before: Pick<ArtifactVersion, "id"> | null,
	after: Pick<ArtifactVersion, "id"> | null,
	path: string,
): string => `${before?.id ?? "-"}..${after?.id ?? "-"}/${path}`;

const PAIR =
	/^([0-9a-hjkmnp-tv-z]{26}|-)\.\.([0-9a-hjkmnp-tv-z]{26}|-)\/(.+)$/s;

/** A marks path's version ids (null: none) and attached path; null when it is none. */
export function parsePairKey(
	key: string,
): { before: string | null; after: string | null; path: string } | null {
	const m = PAIR.exec(key);
	if (!m?.[1] || !m[2] || !m[3]) return null;
	if (m[1] === "-" && m[2] === "-") return null;
	return {
		before: m[1] === "-" ? null : m[1],
		after: m[2] === "-" ? null : m[2],
		path: m[3],
	};
}

const ZERO = "0".repeat(40);

/**
 * Version ids held more than once across the reviewers' refs (a forged or
 * hand-synced copy under another reviewer): a mark names version ids
 * only, so a pair using such an id could make the viewer's marks apply to
 * bytes they never read. Every copy stays listed; every pair using one
 * reads unreadable (artifactFile's `repeated`): never markable, never done.
 */
export function repeatedIds(
	versions: readonly ArtifactVersion[],
): ReadonlySet<string> {
	const seen = new Set<string>();
	const repeated = new Set<string>();
	for (const v of versions) {
		if (seen.has(v.id)) repeated.add(v.id);
		seen.add(v.id);
	}
	return repeated;
}

const isImage = (v: ArtifactVersion | null): boolean =>
	v?.mediaType.startsWith("image/") ?? false;

/** Whether a version's bytes are shown as lines (else one file-level change). */
function isText(version: ArtifactVersion, bytes: Uint8Array): boolean {
	if (isImage(version)) return false;
	// git's own test: a NUL in the first 8000 bytes.
	return !bytes.subarray(0, 8000).includes(0);
}

/** A version pair's file, built (artifactFile). */
export interface BuiltFile {
	summary: FileSummary;
	/**
	 * Each cluster's identity by the attached path (the key the same change
	 * of the same path has in any pair): what an exact carry matches. The
	 * cluster keys themselves are by the pair's path, unique in the tab.
	 */
	identities: string[];
	unreadable: boolean;
}

/**
 * The file of a version pair, as a changed file's FileSummary: its line
 * clusters from the blobs' diff (an added or removed file: all its
 * lines), keyed as a changed file's are; an image or other binary one
 * file-level cluster. A side that can't be read, or a diff that doesn't
 * fit its lines, gives one file-level cluster, flagged unreadable; so
 * does a pair using a `repeated` version id (repeatedIds). An image's
 * bytes are never read: it is shown as itself, one file-level change.
 */
export async function artifactFile(
	before: ArtifactVersion | null,
	after: ArtifactVersion | null,
	path: string,
	index: number,
	io: ArtifactIo,
	repeated: ReadonlySet<string> = new Set(),
): Promise<BuiltFile> {
	const status: FileSummary["status"] = !before
		? "added"
		: !after
			? "deleted"
			: "modified";
	const key = pairKey(before, after, path);
	const base = {
		index,
		path: key,
		status,
		submodule: false,
		...(before ? { oldSize: before.size } : {}),
		...(after ? { newSize: after.size } : {}),
	};
	const fileLevel = (
		label: string,
		oids: [string, string],
		binary: boolean,
	) => {
		const c: Omit<Cluster, "key"> = {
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
		const [k] = clusterKeys(key, [c], [], { contentOids: oids });
		const [identity] = clusterKeys(path, [c], [], { contentOids: oids });
		return {
			...base,
			binary,
			additions: 0,
			deletions: 0,
			clusters: [{ ...c, key: k as string }],
			identities: [identity as string],
		};
	};
	const oids: [string, string] = [before?.blob ?? ZERO, after?.blob ?? ZERO];
	const done = (
		file: ReturnType<typeof fileLevel>,
		unreadable = false,
	): BuiltFile => {
		const { identities, ...summary } = file;
		return { summary, identities, unreadable };
	};
	// Fail closed: one change nobody can mark (marks.ts refuses and ignores it).
	const fail = () => done(fileLevel("Unreadable", oids, true), true);
	if (
		(before && repeated.has(before.id)) ||
		(after && repeated.has(after.id))
	) {
		return fail();
	}
	const binary = () => {
		if (before?.blob === after?.blob) {
			return done({
				...base,
				binary: true,
				additions: 0,
				deletions: 0,
				clusters: [],
				identities: [],
			});
		}
		const what = !before ? "added" : !after ? "removed" : "changed";
		return done(fileLevel(`Binary file ${what}`, oids, true));
	};
	if (isImage(before) || isImage(after)) return binary();
	let oldBytes: Uint8Array;
	let newBytes: Uint8Array;
	try {
		[oldBytes, newBytes] = await Promise.all([
			before ? io.read(before.blob) : new Uint8Array(),
			after ? io.read(after.blob) : new Uint8Array(),
		]);
	} catch {
		return fail();
	}
	const text =
		(!before || isText(before, oldBytes)) &&
		(!after || isText(after, newBytes));
	if (!text) return binary();
	const decoded = fileText(Buffer.from(oldBytes), Buffer.from(newBytes));
	const { oldLines, newLines } = decoded;
	let hunks: MapHunk[];
	if (before && after) {
		try {
			hunks = await io.diff(before.blob, after.blob);
		} catch {
			return fail();
		}
		// Different bytes with no hunk (a parser bug, a git config that
		// changes diff's output): never "nothing to review" (principle 2).
		if (before.blob !== after.blob && hunks.length === 0) return fail();
	} else {
		hunks =
			oldLines.length + newLines.length === 0
				? []
				: [
						{
							oldStart: oldLines.length > 0 ? 1 : 0,
							oldCount: oldLines.length,
							newStart: newLines.length > 0 ? 1 : 0,
							newCount: newLines.length,
						},
					];
	}
	if (hunks.length === 0 && (!before || !after)) {
		// An empty file added or removed: still one change to look at.
		return done(
			fileLevel(`Empty file ${!before ? "added" : "removed"}`, oids, false),
		);
	}
	const unkeyed: Omit<Cluster, "key">[] = [];
	for (const h of hunks) {
		const removed = oldLines.slice(h.oldStart - 1, h.oldStart - 1 + h.oldCount);
		const added = newLines.slice(h.newStart - 1, h.newStart - 1 + h.newCount);
		// A diff that doesn't fit the decoded lines: the file reads as one
		// change nobody can mark, never as fewer lines (principle 2).
		if (removed.length !== h.oldCount || added.length !== h.newCount) {
			return fail();
		}
		unkeyed.push({
			kind: "lines",
			oldStart: h.oldStart,
			oldCount: h.oldCount,
			newStart: h.newStart,
			newCount: h.newCount,
			removed,
			added,
			lines: removed.length + added.length,
		});
	}
	const options = { encoding: decoded.encoding };
	const keys = clusterKeys(key, unkeyed, newLines, options);
	const clusters = unkeyed.map((c, i) => ({ ...c, key: keys[i] as string }));
	return done({
		...base,
		binary: false,
		additions: clusters.reduce((n, c) => n + c.added.length, 0),
		deletions: clusters.reduce((n, c) => n + c.removed.length, 0),
		clusters,
		identities: clusterKeys(path, unkeyed, newLines, options),
	});
}

type Wanted = Omit<ArtifactFile, "index" | "key" | "unreadable">;

/** The full view's files: a row's before against its after, then the unplaced. */
function fullFiles(resolved: ResolvedArtifacts): Wanted[] {
	return [
		...resolved.rows.map((row) => ({
			path: row.path,
			before: row.before?.version ?? null,
			after: row.after?.version ?? null,
			row,
			unplaced: false,
		})),
		...unplacedFiles(resolved),
	];
}

const unplacedFiles = (resolved: ResolvedArtifacts): Wanted[] =>
	resolved.unplaced.map((v) => ({
		path: v.path,
		before: null,
		after: v,
		row: null,
		unplaced: true,
	}));

/**
 * The since view's files (principle 9): per path and side, the version
 * shown at the earlier patch set (`old`, resolved on its snapshot) against
 * the one shown now, so a head-side artifact diffs against the old head's
 * and a base-side one against the old base's. A side the same at both is
 * listed as unchanged (nothing to read); one at one end only reads as
 * added or removed. The unplaced keep their group, against nothing.
 */
function sinceFiles(
	old: ResolvedArtifacts,
	now: ResolvedArtifacts,
	from: number,
): Wanted[] {
	const oldRows = new Map(old.rows.map((r) => [r.path, r]));
	const nowRows = new Map(now.rows.map((r) => [r.path, r]));
	const paths = [...new Set([...oldRows.keys(), ...nowRows.keys()])].sort();
	const out: Wanted[] = [];
	for (const path of paths) {
		for (const side of ["base", "head"] as const) {
			const end = side === "base" ? "before" : "after";
			const o = oldRows.get(path)?.[end] ?? null;
			const n = nowRows.get(path)?.[end] ?? null;
			if (!o && !n) continue;
			out.push({
				path,
				before: o?.version ?? null,
				after: n?.version ?? null,
				row: null,
				unplaced: false,
				since: {
					from,
					side,
					old: o,
					new: n,
					unchanged: !!o && !!n && o.version.blob === n.version.blob,
				},
			});
		}
	}
	return [...out, ...unplacedFiles(now)];
}

/**
 * The tab's synthetic snapshot: a file per row (before against after) in
 * path order, then one per unplaced version (against nothing), newest
 * first; with `since`, the since view's files instead (sinceFiles), its
 * marks under ARTIFACT_SINCE_MARKS. Its `revision` names the versions shown (a tab showing others is
 * stale); `base` and `head` are the PR snapshot's (`at`).
 */
export async function artifactSnapshot(
	resolved: ResolvedArtifacts,
	io: ArtifactIo,
	at: { base: string; head: string },
	/** The since view: from patch set `from`, whose snapshot resolved to `old`. */
	since?: { from: number; old: ResolvedArtifacts },
	/** Version ids held more than once (repeatedIds): their pairs are unreadable. */
	repeated: ReadonlySet<string> = new Set(),
): Promise<ArtifactSnapshot> {
	const wanted = since
		? sinceFiles(since.old, resolved, since.from)
		: fullFiles(resolved);
	// The same pair twice (an unplaced version also shown) would share
	// marks: the row keeps it.
	const seen = new Set<string>();
	const unique = wanted.filter((w) => {
		const key = pairKey(w.before, w.after, w.path);
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
	const built: BuiltFile[] = await Promise.all(
		unique.map((w, index) =>
			artifactFile(w.before, w.after, w.path, index, io, repeated),
		),
	);
	const files: ArtifactFile[] = unique.map((w, index) => ({
		...w,
		index,
		key: pairKey(w.before, w.after, w.path),
		unreadable: built[index]?.unreadable ?? true,
	}));
	// The since view's id is never the full view's, nor another since's.
	const view = since ? `since ${since.from}` : "full";
	const revision = createHash("sha256")
		.update(`crb-artifacts\0${view}\0${files.map((f) => f.key).join("\0")}`)
		.digest("hex");
	return {
		snapshot: {
			base: at.base,
			head: at.head,
			revision,
			files: built.map((b) => b.summary),
		},
		files,
		identities: built.map((b) => b.identities),
		marks: since ? ARTIFACT_SINCE_MARKS : ARTIFACT_MARKS,
		since: since?.from ?? null,
	};
}
