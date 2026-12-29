import type { Cluster, FileStatus } from "../../shared/types.js";
import { comparisonClusters } from "../diff/clusters.js";
import { type ChangedFile, diffComparison } from "../diff/files.js";
import {
	buildNewSideHeadings,
	decodedHeadings,
	type GitHunkHeading,
} from "../diff/headings.js";
import {
	cutsMarkdown,
	fileText,
	markdownTooLarge,
	readBlobs,
} from "../diff/snapshot.js";
import { checkOid, type Endpoints, type Shape } from "./shape.js";

/**
 * One file of the interdiff: the author's own changes to it since the
 * patch set, as the diff of the virtual rebase `H1'` to the new head (for
 * a file the virtual rebase could not merge, `conflict`, the full diff
 * from the new merge base instead). The old and new lines are what the
 * since view shows and what the carry's mappers need.
 */
export interface InterdiffFile {
	path: string;
	oldPath?: string;
	status: FileStatus;
	conflict: boolean;
	clusters: Omit<Cluster, "key">[];
	/** The old side's lines (`H1'`, or `B2` for a conflicted file); [] for a binary. */
	oldLines: string[];
	/** The new head's lines; [] for a binary. */
	newLines: string[];
	/** The new side's last line has no newline at the end. */
	noNewlineAtEnd: boolean;
	/**
	 * A Markdown file whose since-view pieces are cut at its blocks (both
	 * sides text under the cap, as the full diff's: snapshot.ts cutsMarkdown).
	 */
	markdown?: true;
	/** Over the size cap (snapshot.ts markdownTooLarge): Rendered is shown disabled. */
	markdownSkipped?: "size";
	/**
	 * Its hunks' headings (git's function context, CAR-559) as `[new start,
	 * heading]`: searched in the new side's file, for the `-U3` hunk that
	 * starts on that new line. Absent when none (or the run gave up).
	 */
	headings?: [number, string][];
}

export type Interdiff =
	| { status: "available"; virtualHead: string; files: InterdiffFile[] }
	| { status: "unavailable"; reason: Shape["virtualRebase"] };

const isZeroOid = (oid: string) => /^0+$/.test(oid);
const EMPTY = Buffer.alloc(0);

/**
 * Each built interdiff's heading runs (CAR-559): resolve once their
 * headings are written into its files (`InterdiffFile.headings`), true
 * when any were, false when none (a failed or aborted run, or nothing to
 * name); never reject. The interdiff never waits on them: the trace takes
 * them at its end (engine.ts, traceRereview).
 */
const headingRuns = new WeakMap<Interdiff, Promise<boolean>>();

/**
 * When `interdiff`'s headings are in its files, and whether any were
 * written (at once, false, for one built without).
 */
export function interdiffHeadings(interdiff: Interdiff): Promise<boolean> {
	return headingRuns.get(interdiff) ?? Promise.resolve(false);
}

const NO_HEADINGS: Promise<boolean> = Promise.resolve(false);

/**
 * The files changed from `old` to `fresh` (commits or trees), with their
 * clusters and both sides' lines, as the snapshot builds them; `paths`
 * limits the diff to those paths. `headings` resolves once the files'
 * headings are written into them, true when any were (interdiffHeadings);
 * never waited for. `named: false` starts no heading run.
 */
async function diffFiles(
	repo: string,
	old: string,
	fresh: string,
	paths: string[],
	signal: AbortSignal | undefined,
	named: boolean,
): Promise<{ files: InterdiffFile[]; headings: Promise<boolean> }> {
	const comparison = await diffComparison(repo, old, fresh, paths);
	const changed = comparison.files;
	// The headings need a run of their own: the comparison's is `-U0`, old
	// side first, without the funcname attributes, while these are the
	// `-U3` hunks' headings searched in the NEW side's file (git searches
	// its first file: a reversed diff). One run for every file, beside the
	// rest (no run per hunk), never waited for here.
	const headingRun: Promise<GitHunkHeading[][] | null> = named
		? buildNewSideHeadings(repo, old, fresh, changed, paths, signal).catch(
				() => null,
			)
		: Promise.resolve(null);
	const isText = (f: ChangedFile) => !f.binary && !f.submodule;
	const blobs = await readBlobs(
		repo,
		changed
			.filter(isText)
			.flatMap((f) => [f.oldOid, f.newOid])
			.filter((oid) => !isZeroOid(oid)),
	);
	const bytesOf = (oid: string) => blobs.get(oid) ?? EMPTY;
	const texts = changed.map((f) =>
		isText(f) ? fileText(bytesOf(f.oldOid), bytesOf(f.newOid)) : null,
	);
	const clusters = comparisonClusters(
		comparison,
		texts.map((t) => t?.encoding),
	);
	const files: InterdiffFile[] = changed.map((f, i) => {
		const text = texts[i];
		return {
			path: f.path,
			...(f.oldPath === undefined ? {} : { oldPath: f.oldPath }),
			status: f.status,
			conflict: false,
			clusters: clusters[i] ?? [],
			oldLines: text?.oldLines ?? [],
			newLines: text?.newLines ?? [],
			noNewlineAtEnd: text?.noNewlineAtEnd ?? false,
			...(text && cutsMarkdown(f, bytesOf(f.oldOid), bytesOf(f.newOid))
				? { markdown: true as const }
				: {}),
			...(text && markdownTooLarge(f, bytesOf(f.oldOid), bytesOf(f.newOid))
				? { markdownSkipped: "size" as const }
				: {}),
		};
	});
	const headings = named
		? headingRun.then((runs) => {
				// Aborted (a closing session): nothing written after it.
				if (!runs || signal?.aborted) return false;
				let written = false;
				files.forEach((file, i) => {
					const text = texts[i];
					if (!text) return;
					const byStart = decodedHeadings(runs[i] ?? [], text.encoding);
					if (byStart.size === 0) return;
					file.headings = [...byStart];
					written = true;
				});
				return written;
			})
		: NO_HEADINGS;
	return { files, headings };
}

/**
 * The interdiff of patch set `ps` to snapshot `r`: `diff(H1', H2)` with
 * the snapshot's own diff options, `H1'` being the virtual rebase from
 * `shape` (the old head's own tree when the merge base didn't move, so S1
 * is `diff(H1, H2)`). A file the virtual rebase could not merge is listed
 * as its full diff from `B2` with `conflict: true`, and nothing more: no
 * conflict markers. Unavailable when no virtual rebase could be built.
 * `headings: false` (a caller that never shows hunks) starts no heading run.
 */
export async function buildInterdiff(
	repo: string,
	shape: Shape,
	ps: Endpoints,
	r: Endpoints,
	signal?: AbortSignal,
	options: { headings?: boolean } = {},
): Promise<Interdiff> {
	const named = options.headings !== false;
	if (
		(shape.virtualRebase !== "ok" && shape.virtualRebase !== "conflict") ||
		shape.virtualHead === null
	) {
		return { status: "unavailable", reason: shape.virtualRebase };
	}
	checkOid(ps.head);
	const virtualHead = checkOid(shape.virtualHead);
	const head = checkOid(r.head);
	const base = checkOid(r.mergeBase);
	if (signal?.aborted) throw new Error("git was stopped");
	const { files, headings } = await diffFiles(
		repo,
		virtualHead,
		head,
		[],
		signal,
		named,
	);
	if (shape.conflicts.length === 0) {
		const interdiff: Interdiff = { status: "available", virtualHead, files };
		headingRuns.set(interdiff, headings);
		return interdiff;
	}
	// A conflicted file: the virtual rebase holds git's markers for it, so
	// the diff to the new head would show them. The author's resolution
	// against the new base is what there is to read.
	const conflicted = new Set(shape.conflicts);
	// Each path as itself: a `[`, `*` or `?` in a name is not a glob.
	const { files: resolved, headings: resolvedHeadings } = await diffFiles(
		repo,
		base,
		head,
		[...conflicted].map((path) => `:(literal)${path}`),
		signal,
		named,
	);
	for (const f of resolved) {
		f.conflict = true;
		conflicted.add(f.path);
		if (f.oldPath !== undefined) conflicted.add(f.oldPath);
	}
	const clean = files.filter(
		(f) => !conflicted.has(f.path) && !(f.oldPath && conflicted.has(f.oldPath)),
	);
	const interdiff: Interdiff = {
		status: "available",
		virtualHead,
		files: [...clean, ...resolved],
	};
	headingRuns.set(
		interdiff,
		Promise.all([headings, resolvedHeadings]).then(([a, b]) => a || b),
	);
	return interdiff;
}
