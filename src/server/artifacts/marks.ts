import {
	ARTIFACT_INDEX_BASE,
	type ArtifactFile,
	type ArtifactFileView,
	type ArtifactsView,
	type ArtifactVersion,
	inconclusiveOf,
} from "../../shared/artifacts.js";
import { clusterLines } from "../../shared/clusterLines.js";
import {
	intersect,
	type LineRanges,
	normalize,
	subtract,
} from "../../shared/lineRanges.js";
import { fitRanges, marksOf } from "../../shared/pieces.js";
import { fileFlags, reviewProgress } from "../../shared/progress.js";
import {
	createLineMapper,
	type LineMapper,
} from "../../shared/tracer/lineMapper.js";
import type {
	Cluster,
	ClusterState,
	ClusterView,
	FileSummary,
	StateChange,
} from "../../shared/types.js";
import { clusterView } from "../review/coverage.js";
import type { CrbEvent, LineMarksEvent } from "../review/events.js";
import {
	type CarryCheck,
	contentHash,
	type FileMarks,
	fileMarksOf,
	fileText,
	type LineMark,
	type PatchsetMarks,
	SIDES,
	type Side,
	type SideMarks,
	statesOf,
	textOf,
} from "../review/lineMarks.js";
import { lineWrite, type WritePart } from "../review/lineWrite.js";
import {
	InvalidChangeError,
	refusedMessage,
	UnknownClusterError,
} from "../review/reviews.js";
import type { ResolvedArtifacts } from "./resolve.js";
import {
	ARTIFACT_MARKS,
	ARTIFACT_SINCE_MARKS,
	type ArtifactIo,
	type ArtifactSnapshot,
	artifactFile,
	artifactSnapshot,
	parsePairKey,
	repeatedIds,
} from "./snapshot.js";

/*
 * The reviewer's marks on artifact lines (CAR-438), and their progress,
 * apart from the Files Changed coverage.
 *
 * Stored as `line-marks` events in the reviewer's own progress ref, under
 * the snapshot id ARTIFACT_MARKS (never a patch set's: the Files fold
 * reads only those, so patch sets, their numbering and the Files numbers
 * don't move) and the file path of a version pair (snapshot.ts pairKey):
 * a mark always names lines of two fixed blobs. Read here only.
 *
 * Carries (the Files rules, docs/review-data-storage.md "Line marks"):
 * computed when read, never stored, from the reviewer's own marks on the
 * other pairs of the same attached path, newest first. A target line
 * that holds no mark of the reviewer's takes the first own mark a source
 * holds on its counterpart: by an `exact` cluster (the same change of the
 * same path, line for line), else by `lines` (a line the diff between
 * the two pairs' blobs, side by side, leaves alone, and a changed line in
 * the source too). An `unreviewed` mark there (an untick) stops it from
 * walking further back. A carried mark never feeds another. Each carried
 * run holds its source lines' text hash, checked against the target's
 * text when read (lineMarks.ts verifiedMarks): a wrong mapping marks
 * nothing (principle 2). A rename doesn't arise: an attached path is the
 * artifact's identity, and another path is another artifact.
 *
 * A carried mark is never "reviewed" here (owner, 2026-12-07): the artifacts view
 * can't know whether the evidence needs a fresh look, so every carried
 * line, reviewed or crossed off at its source, reads "Inconclusive
 * review" (ClusterView.inconclusiveLines, yellow) and counts unreviewed
 * until the reviewer marks it again, which writes their own mark over
 * the carry (asInconclusive, artifactWrite).
 */

export { ARTIFACT_MARKS, ARTIFACT_SINCE_MARKS };

/** The reviewer's own artifact marks, and when each pair was last marked. */
export interface ArtifactMarks {
	marks: PatchsetMarks;
	/** Pair path → fold order of its last mark (larger: later). */
	lastAt: Map<string, number>;
}

/**
 * The reviewer's own marks on artifact lines in `events` (their progress
 * ref): `line-marks` by a human under `id` (ARTIFACT_MARKS, the full
 * view's; ARTIFACT_SINCE_MARKS, the since view's), on pair paths, folded
 * in (ts, id) order, later winning; anything else is ignored.
 */
export function foldArtifactMarks(
	events: readonly CrbEvent[],
	id: string = ARTIFACT_MARKS,
): ArtifactMarks {
	const seen = new Set<string>();
	const ordered = events
		.filter(
			(e): e is LineMarksEvent =>
				e.type === "line-marks" && e.by === "human" && e.patchset === id,
		)
		.sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
		.filter((e) => !seen.has(e.id) && seen.add(e.id));
	const marks: PatchsetMarks = new Map();
	const lastAt = new Map<string, number>();
	ordered.forEach((e, i) => {
		for (const file of e.files) {
			if (!parsePairKey(file.path)) continue;
			const fm = fileMarksOf(marks, file.path);
			for (const entry of file.marks) {
				const mark: LineMark = {
					state: entry.state,
					...(entry.reason !== undefined ? { reason: entry.reason } : {}),
				};
				fm.old.assign(entry.old ?? [], mark);
				fm.new.assign(entry.new ?? [], mark);
			}
			lastAt.set(file.path, i);
		}
	});
	return { marks, lastAt };
}

const cloneFile = (f: FileMarks): FileMarks => ({
	old: f.old.clone(),
	new: f.new.clone(),
});

const marked = (side: SideMarks): LineRanges =>
	normalize(side.segs.map((s) => [s.start, s.end] as [number, number]));

/** Whether a source's own mark carries: reviewed or crossed off, not carried. */
const carries = (mark: LineMark) =>
	mark.carried === undefined && mark.state !== "unreviewed";

/**
 * Carries into `target` (its marks `tm`, the reviewer's own so far) from
 * one source pair: only on `free` lines (no mark yet), which this
 * narrows to what is still undecided. True when anything carried.
 */
async function carryFrom(
	target: { summary: FileSummary; identities: string[]; file: ArtifactFile },
	source: {
		summary: FileSummary;
		identities: string[];
		before: ArtifactVersion | null;
		after: ArtifactVersion | null;
	},
	sm: FileMarks,
	tm: FileMarks,
	free: Record<Side, LineRanges>,
	io: ArtifactIo,
): Promise<boolean> {
	let any = false;
	const decide = (
		side: Side,
		lines: LineRanges,
		mark: LineMark,
		carried: NonNullable<LineMark["carried"]>,
	) => {
		const open = intersect(free[side], lines);
		if (open.length === 0) return;
		free[side] = subtract(free[side], open);
		// An untick stops the walk back; it is no mark here.
		if (!carries(mark)) return;
		tm[side].assign(open, {
			state: mark.state,
			...(mark.reason !== undefined ? { reason: mark.reason } : {}),
			carried,
		});
		any = true;
	};

	// Exact: the same change, by its identity (unique on both sides).
	const unique = (ids: string[]) => {
		const count = new Map<string, number>();
		for (const id of ids) count.set(id, (count.get(id) ?? 0) + 1);
		return (id: string) => count.get(id) === 1;
	};
	const sourceUnique = unique(source.identities);
	const targetUnique = unique(target.identities);
	const sourceOf = new Map<string, Cluster>();
	source.summary.clusters.forEach((c, i) => {
		const id = source.identities[i];
		if (id !== undefined && sourceUnique(id)) sourceOf.set(id, c);
	});
	const exact = new Set<Cluster>();
	target.summary.clusters.forEach((c, i) => {
		const id = target.identities[i];
		const s =
			id !== undefined && targetUnique(id) ? sourceOf.get(id) : undefined;
		if (!s) return;
		exact.add(c);
		const tl = clusterLines(c);
		const sl = clusterLines(s);
		const text = textOf(s, [[0, s.kind === "file" ? 1 : s.lines]]);
		const check: CarryCheck = {
			hash: contentHash(text.old, text.new),
			old: tl.old,
			new: tl.new,
		};
		for (const side of SIDES) {
			const offset = (tl[side][0]?.[0] ?? 0) - (sl[side][0]?.[0] ?? 0);
			for (const seg of sm[side].within(sl[side])) {
				decide(side, [[seg.start + offset, seg.end + offset]], seg.mark, {
					from: 0,
					rule: "exact",
					check,
				});
			}
		}
	});

	// Lines: a line the diff between the pairs' blobs leaves alone.
	const sourceText = fileText(source.summary.clusters);
	for (const side of SIDES) {
		const from = side === "old" ? source.before : source.after;
		const to = side === "old" ? target.file.before : target.file.after;
		if (!from || !to) continue;
		let mapper: LineMapper;
		try {
			mapper = createLineMapper(
				from.blob === to.blob ? [] : await io.diff(from.blob, to.blob),
			);
		} catch {
			continue; // No mapping: nothing carries by line (fail closed).
		}
		for (const c of target.summary.clusters) {
			if (c.kind !== "lines" || exact.has(c)) continue;
			// Runs of target lines whose counterparts are consecutive and hold
			// one mark: one check each.
			let run: { at: number; from: number; n: number; seg: LineMark } | null =
				null;
			const flush = () => {
				if (!run) return;
				const texts: string[] = [];
				for (let k = 0; k < run.n; k++) {
					texts.push(sourceText[side].get(run.from + k) as string);
				}
				const lines: LineRanges = [[run.at, run.at + run.n]];
				decide(side, lines, run.seg, {
					from: 0,
					rule: "lines",
					check: {
						hash:
							side === "old" ? contentHash(texts, []) : contentHash([], texts),
						old: side === "old" ? lines : [],
						new: side === "new" ? lines : [],
					},
				});
				run = null;
			};
			for (const [start, end] of clusterLines(c)[side]) {
				for (let n = start; n < end; n++) {
					const m = intersect(free[side], [[n, n + 1]]).length
						? mapper.newToOld(n)
						: null;
					const seg =
						m === null || !sourceText[side].has(m)
							? undefined
							: sm[side].within([[m, m + 1]])[0]?.mark;
					if (m === null || !seg) {
						flush();
						continue;
					}
					if (
						run &&
						run.at + run.n === n &&
						run.from + run.n === m &&
						run.seg === seg
					) {
						run.n++;
					} else {
						flush();
						run = { at: n, from: m, n: 1, seg };
					}
				}
			}
			flush();
		}
	}
	return any;
}

/**
 * The marks the artifacts view reads: the reviewer's own (`own`), plus what carries
 * into each shown file from the other pairs of its path (see above), and
 * for each file the pair the newest carry came from.
 */
async function carriedArtifactMarks(
	art: ArtifactSnapshot,
	own: ArtifactMarks,
	versions: readonly ArtifactVersion[],
	io: ArtifactIo,
	repeated: ReadonlySet<string>,
): Promise<{ marks: PatchsetMarks; carriedFrom: Map<string, string> }> {
	const marks: PatchsetMarks = new Map();
	for (const [key, fm] of own.marks) marks.set(key, cloneFile(fm));
	const carriedFrom = new Map<string, string>();
	const byId = new Map(versions.map((v) => [v.id, v]));
	for (const file of art.files) {
		if (file.unreadable) continue;
		const summary = art.snapshot.files[file.index] as FileSummary;
		const tm = fileMarksOf(marks, file.key);
		const all = clusterLinesOf(summary);
		const free: Record<Side, LineRanges> = {
			old: subtract(all.old, marked(tm.old)),
			new: subtract(all.new, marked(tm.new)),
		};
		const sources = [...own.lastAt]
			.filter(([k]) => k !== file.key && parsePairKey(k)?.path === file.path)
			.sort((a, b) => b[1] - a[1]);
		for (const [key] of sources) {
			if (free.old.length === 0 && free.new.length === 0) break;
			const pair = parsePairKey(key);
			const sm = own.marks.get(key);
			if (!pair || !sm) continue;
			const before = pair.before ? byId.get(pair.before) : null;
			const after = pair.after ? byId.get(pair.after) : null;
			// A version no longer there (removed): nothing to carry from.
			if (before === undefined || after === undefined) continue;
			// A pair naming another path's versions (hand-written): none.
			if (before && before.path !== file.path) continue;
			if (after && after.path !== file.path) continue;
			const built = await artifactFile(
				before,
				after,
				file.path,
				0,
				io,
				repeated,
			);
			if (built.unreadable) continue;
			const did = await carryFrom(
				{
					summary,
					identities: art.identities[file.index] ?? [],
					file,
				},
				{ ...built, before, after },
				sm,
				tm,
				free,
				io,
			);
			if (did && !carriedFrom.has(file.key)) carriedFrom.set(file.key, key);
		}
	}
	return { marks, carriedFrom };
}

/** Every changed line of a file, by side (old-side line 0: file-level). */
function clusterLinesOf(file: FileSummary): Record<Side, LineRanges> {
	const out: Record<Side, LineRanges> = { old: [], new: [] };
	for (const c of file.clusters) {
		const l = clusterLines(c);
		out.old.push(...l.old);
		out.new.push(...l.new);
	}
	return { old: normalize(out.old), new: normalize(out.new) };
}

/**
 * A cluster's view as the artifacts view shows it: its carried lines (a whole
 * carry, `carried`, or by line, `linesCarried`), reviewed or crossed off
 * at the source, are inconclusive, never marked: the cluster is
 * unreviewed with only the reviewer's own marks, and the carried lines
 * in `inconclusiveLines`. Every other view as it is.
 */
function asInconclusive(view: ClusterView): ClusterView {
	if (!view.carried && !view.linesCarried) return view;
	const {
		carried,
		linesCarried,
		reviewedLines: _r,
		crossedLines: _c,
		reason: _why,
		...rest
	} = view;
	const all: LineRanges =
		view.kind === "file" || view.lines === 0 ? [[0, 1]] : [[0, view.lines]];
	if (carried) return { ...rest, state: "unreviewed", inconclusiveLines: all };
	const lines = normalize(linesCarried?.lines ?? []);
	const { reviewed, crossed } = marksOf(view);
	const own = {
		reviewed: subtract(reviewed, lines),
		crossed: subtract(crossed, lines),
	};
	return {
		...rest,
		state: "unreviewed",
		...(own.reviewed.length > 0 ? { reviewedLines: own.reviewed } : {}),
		...(own.crossed.length > 0 ? { crossedLines: own.crossed } : {}),
		inconclusiveLines: lines,
	};
}

/**
 * Each file's shown path (FileView.path: the tree's folders, the header,
 * the renderer by extension), by index: a row's attached path; an
 * unplaced version's under `Other commits/<commit>/`; in the since view,
 * under `base/` or `head/` when both sides of a path are listed. Unique
 * in the artifacts view (a clash gets `~2`, `~3` on its first folder); the marks'
 * pair key stays `artifact.key`, never shown.
 */
function shownPathsOf(files: readonly ArtifactFile[]): string[] {
	const bothSides = new Set<string>();
	const sides = new Map<string, Set<string>>();
	for (const f of files) {
		if (!f.since) continue;
		const set = sides.get(f.path) ?? new Set<string>();
		set.add(f.since.side);
		sides.set(f.path, set);
		if (set.size > 1) bothSides.add(f.path);
	}
	const taken = new Set<string>();
	return files.map((f) => {
		const [first, ...rest] = f.unplaced
			? [
					`Other commits/${(f.after ?? f.before)?.commit.slice(0, 7) ?? "?"}`,
					f.path,
				]
			: f.since && bothSides.has(f.path)
				? [f.since.side, f.path]
				: [f.path];
		const join = (head: string) => [head, ...rest].join("/");
		let shown = join(first as string);
		for (let n = 2; taken.has(shown); n++) shown = join(`${first}~${n}`);
		taken.add(shown);
		return shown;
	});
}

/**
 * The coverage join on the artifacts view's snapshot (coverage.ts buildReviewView's
 * rules): a cluster with no mark is unreviewed, marks on paths or lines
 * no file has are ignored, and an unreadable file's never count.
 */
function artifactsView(
	art: ArtifactSnapshot,
	marks: PatchsetMarks,
	carriedFrom: ReadonlyMap<string, string>,
	unplaced: ArtifactVersion[],
): ArtifactsView {
	const states = statesOf(art.snapshot, marks);
	const shownPaths = shownPathsOf(art.files);
	const keyCount = new Map<string, number>();
	for (const file of art.snapshot.files) {
		for (const c of file.clusters) {
			keyCount.set(c.key, (keyCount.get(c.key) ?? 0) + 1);
		}
	}
	const files = art.files.map((info): ArtifactFileView => {
		const file = art.snapshot.files[info.index] as FileSummary;
		const views = file.clusters.map((c) =>
			asInconclusive(
				clusterView(
					c,
					!info.unreadable && keyCount.get(c.key) === 1
						? states.get(c.key)
						: undefined,
				),
			),
		);
		const { clusters: _, ...summary } = file;
		return {
			...summary,
			// The page's index: never a PR file's (ARTIFACT_INDEX_BASE).
			index: ARTIFACT_INDEX_BASE + info.index,
			path: shownPaths[info.index] as string,
			clusters: views,
			...fileFlags(views),
			artifact: { ...info, carriedFrom: carriedFrom.get(info.key) ?? null },
		};
	});
	// A file with no change at all (the same bytes at both ends, in
	// either view) is listed, never a file to review: it has nothing to
	// mark, so it could never be done. An unreadable file always has its
	// fail-closed cluster, so it still counts (principle 2).
	const counted = files.filter((f) => f.clusters.length > 0);
	return {
		revision: art.snapshot.revision,
		patchset: null,
		since: art.since,
		files,
		progress: reviewProgress(counted),
		inconclusive: inconclusiveOf(counted),
		unplaced,
	};
}

const STATES: ReadonlySet<string> = new Set<ClusterState>([
	"unreviewed",
	"reviewed",
	"crossed-off",
]);

/**
 * The `line-marks` files a write of `changes` on the artifacts view stores
 * (lineWrite, as a Files write, but against the reviewer's own marks
 * alone: a carried line is inconclusive here, never a mark, so any change
 * on it, whole or by lines, writes the reviewer's own). Refuses, naming every refused change, a key no
 * cluster has, an unknown state, lines past the cluster, a since mark
 * (Files' since-only pieces: the artifacts view's since view marks its own pairs
 * plainly), and a cluster of an unreadable file.
 */
export function artifactWrite(
	art: ArtifactSnapshot,
	marks: PatchsetMarks,
	changes: StateChange[],
): LineMarksEvent["files"] {
	const found = new Map<string, { cluster: Cluster; file: ArtifactFile }>();
	for (const info of art.files) {
		const file = art.snapshot.files[info.index] as FileSummary;
		for (const c of file.clusters) found.set(c.key, { cluster: c, file: info });
	}
	const unknown = changes.filter((c) => !found.has(c.key));
	const [firstUnknown] = unknown;
	if (firstUnknown) {
		throw new UnknownClusterError(
			refusedMessage(`No artifact cluster ${firstUnknown.key}`, unknown.length),
			unknown.map((c) => c.key),
		);
	}
	const bad = changes.filter((c) => {
		const { cluster, file } = found.get(c.key) as {
			cluster: Cluster;
			file: ArtifactFile;
		};
		const parted =
			c.reviewedLines !== undefined || c.crossedLines !== undefined;
		return (
			!STATES.has(c.state) ||
			c.sinceMark !== undefined ||
			file.unreadable ||
			(parted &&
				(c.state !== "unreviewed" ||
					c.reason !== undefined ||
					fitRanges(cluster, c.reviewedLines ?? []) === null ||
					fitRanges(cluster, c.crossedLines ?? []) === null))
		);
	});
	const [firstBad] = bad;
	if (firstBad) {
		throw new InvalidChangeError(
			refusedMessage(
				`Not a valid mark of artifact cluster ${firstBad.key}`,
				bad.length,
			),
			bad.map((c) => c.key),
		);
	}
	const parts: WritePart[] = changes.map((change) => {
		const { cluster, file } = found.get(change.key) as {
			cluster: Cluster;
			file: ArtifactFile;
		};
		const parted =
			change.reviewedLines !== undefined || change.crossedLines !== undefined;
		const reason =
			change.state === "crossed-off" && !parted
				? change.reason?.trim()
				: undefined;
		return {
			cluster,
			change,
			parted,
			payload: { path: file.key, ...(reason ? { reason } : {}) },
		};
	});
	return lineWrite(art.snapshot, ownMarks(marks), undefined, parts).files;
}

/** `marks` without the carried ones (what the artifacts view shows as inconclusive). */
function ownMarks(marks: PatchsetMarks): PatchsetMarks {
	const out: PatchsetMarks = new Map();
	for (const [key, fm] of marks) {
		const own = fileMarksOf(out, key);
		for (const side of SIDES) {
			for (const seg of fm[side].segs) {
				if (!seg.mark.carried)
					own[side].assign([[seg.start, seg.end]], seg.mark);
			}
		}
	}
	return out;
}

/**
 * `own` with the carried marks of `read` (a read moments before) on the
 * lines `own` leaves unmarked: what a write checks its changes against
 * when the ref moved since the read.
 */
export function withCarries(
	own: PatchsetMarks,
	read: PatchsetMarks,
): PatchsetMarks {
	const out: PatchsetMarks = new Map();
	for (const [key, fm] of own) out.set(key, cloneFile(fm));
	for (const [key, fm] of read) {
		const target = fileMarksOf(out, key);
		for (const side of SIDES) {
			const taken = marked(target[side]);
			for (const seg of fm[side].segs) {
				if (!seg.mark.carried) continue;
				const open = subtract([[seg.start, seg.end]], taken);
				if (open.length > 0) target[side].assign(open, seg.mark);
			}
		}
	}
	return out;
}

/** Everything the artifacts view reads, from the versions and the reviewer's events. */
export interface ArtifactsState {
	snapshot: ArtifactSnapshot;
	/** The reviewer's marks with the carries (what a write checks against). */
	marks: PatchsetMarks;
	view: ArtifactsView;
}

export async function artifactsState(input: {
	resolved: ResolvedArtifacts;
	/** Every live version (carry sources). */
	versions: readonly ArtifactVersion[];
	at: { base: string; head: string };
	/** The reviewer's own progress ref's events. */
	events: readonly CrbEvent[];
	io: ArtifactIo;
	/**
	 * The since view from patch set `from` (`old`: its snapshot resolved):
	 * its own files, and its own marks and carries (ARTIFACT_SINCE_MARKS).
	 */
	since?: { from: number; old: ResolvedArtifacts };
}): Promise<ArtifactsState> {
	// An id held twice (another reviewer's ref reusing it): its pairs are
	// unreadable, and nothing carries from or to them.
	const repeated = repeatedIds(input.versions);
	const snapshot = await artifactSnapshot(
		input.resolved,
		input.io,
		input.at,
		input.since,
		repeated,
	);
	const { marks, carriedFrom } = await carriedArtifactMarks(
		snapshot,
		foldArtifactMarks(input.events, snapshot.marks),
		input.versions,
		input.io,
		repeated,
	);
	return {
		snapshot,
		marks,
		view: artifactsView(snapshot, marks, carriedFrom, input.resolved.unplaced),
	};
}
