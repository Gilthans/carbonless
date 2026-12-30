import { clusterLines, type SideRanges } from "../../shared/clusterLines.js";
import {
	intersect,
	type LineRanges,
	normalize,
	size,
	subtract,
	union,
} from "../../shared/lineRanges.js";
import type {
	Cluster,
	ClusterState,
	Snapshot,
	StateChange,
} from "../../shared/types.js";
import {
	type LineMarksEvent,
	type LinesCarriedEntry,
	MAX_FILE_MARKS,
	type MarksCarriedEntry,
} from "./events.js";
import { keyLines, type StateEntry } from "./fold.js";
import {
	contentHash,
	indexOf,
	lineMarksEntries,
	type PatchsetMarks,
	realOf,
	SIDES,
	SideMarks,
	textOf,
	verifiedMarks,
} from "./lineMarks.js";

/** One cluster change of a write, as recordStates checked it. */
export interface WritePart {
	cluster: Cluster;
	change: StateChange;
	/** By lines (`reviewedLines`/`crossedLines`), not the whole cluster. */
	parted: boolean;
	/** The file's path, and the trimmed reason of a whole cross-off. */
	payload: { path: string; reason?: string };
}

/** A line's mark as written: `unreviewed` clears it. */
interface Written {
	state: ClusterState;
	reason?: string;
}

/**
 * What a write of `parts` stores (CAR-373): one `line-marks` event's
 * files, and the old-format keys to reset in front of it.
 *
 * - A whole change: every line of the cluster takes its state (carried
 *   lines become the reviewer's own: the box confirms them).
 * - A change by lines: each line takes the state asked, except lines the
 *   engine carried that already hold it, which stay carried (CAR-333).
 * - Fail closed for a crb that predates line marks (GitDB 8): when a
 *   change lowers a line (unmarks it, or crosses off a reviewed one) of a
 *   cluster that still holds an old-format mark (`legacy`: the old fold's
 *   states of the patch set, by its key, the hunk it was cut from, or the
 *   piece the Markdown cut split), that key is reset with one
 *   `cluster-state` unreviewed, so the older crb sees it unreviewed,
 *   never more reviewed than the reviewer left it. The reset clears those
 *   keys' lines here too, so the line marks re-write what the reviewer
 *   still holds on them, their own marks only: a carried line (whole or
 *   by line) isn't the reviewer's to write, and is left to read again,
 *   never turned into a mark of theirs.
 */
export function lineWrite(
	snapshot: Snapshot,
	stored: PatchsetMarks,
	legacy: ReadonlyMap<string, StateEntry> | undefined,
	parts: WritePart[],
): { resets: string[]; files: LineMarksEvent["files"] } {
	const writes = new Map<
		string,
		{ old: SideMarks<Written>; new: SideMarks<Written> }
	>();
	const fileOf = (path: string) => {
		let f = writes.get(path);
		if (!f) {
			f = { old: new SideMarks<Written>(), new: new SideMarks<Written>() };
			writes.set(path, f);
		}
		return f;
	};
	// The marks as the reviewer sees them: a carry failing its content
	// check is no carry (verifiedMarks), so a tick on its lines is written.
	const marks: PatchsetMarks = new Map();
	for (const [path, file] of stored) {
		const clusters = snapshot.files.find((f) => f.path === path)?.clusters;
		marks.set(path, clusters ? verifiedMarks(clusters, file) : file);
	}
	const planned = parts.map((part) => ({ part, ...plan(part, marks) }));

	// The resets, and what the reviewer still holds on their lines.
	const resets: string[] = [];
	for (const { part, lowers } of planned) {
		if (!lowers || !legacy) continue;
		const { cluster } = part;
		const keys = [cluster.key, cluster.split?.key, cluster.split?.piece];
		for (const key of keys) {
			if (key === undefined || resets.includes(key)) continue;
			const entry = legacy.get(key);
			if (!entry || !marked(entry)) continue;
			resets.push(key);
			const found = keyLines(snapshot, key);
			if (!found) continue;
			const held = marks.get(found.path);
			if (!held) continue;
			const out = fileOf(found.path);
			for (const side of SIDES) {
				for (const seg of held[side].within(found.lines[side])) {
					// A carry isn't the reviewer's to write: left unmarked, to
					// read again (the safe direction), never made theirs.
					if (seg.mark.carried) continue;
					out[side].assign([[seg.start, seg.end]], {
						state: seg.mark.state,
						...(seg.mark.reason !== undefined
							? { reason: seg.mark.reason }
							: {}),
					});
				}
			}
		}
	}

	// The changes themselves, after (they win on their own lines).
	for (const { part, writes: lines } of planned) {
		const out = fileOf(part.payload.path);
		for (const { real, mark } of lines) {
			for (const side of SIDES) out[side].assign(real[side], mark);
		}
	}

	const files: LineMarksEvent["files"] = [];
	for (const [path, f] of writes) {
		const groups = new Map<
			string,
			{ mark: Written; old: LineRanges; new: LineRanges }
		>();
		for (const side of SIDES) {
			for (const seg of f[side].segs) {
				const id = `${seg.mark.state}\u0000${seg.mark.reason ?? ""}`;
				let g = groups.get(id);
				if (!g) {
					g = { mark: seg.mark, old: [], new: [] };
					groups.set(id, g);
				}
				g[side].push([seg.start, seg.end]);
			}
		}
		const entries = [...groups.values()].flatMap((g) =>
			lineMarksEntries(g.mark.state, g.mark.reason, g.old, g.new),
		);
		for (let i = 0; i < entries.length; i += MAX_FILE_MARKS) {
			files.push({ path, marks: entries.slice(i, i + MAX_FILE_MARKS) });
		}
	}
	return { resets, files };
}

/** Whether an old fold's state marks anything. */
const marked = (e: StateEntry) =>
	e.state !== "unreviewed" ||
	(e.lines?.length ?? 0) > 0 ||
	(e.crossed?.length ?? 0) > 0;

/** One change's lines to write, and whether it lowers any line. */
function plan(
	{ cluster: c, change, parted, payload }: WritePart,
	marks: PatchsetMarks,
): { writes: { real: SideRanges; mark: Written }[]; lowers: boolean } {
	const all: LineRanges = c.kind === "file" ? [[0, 1]] : [[0, c.lines]];
	const fm = marks.get(payload.path);
	const lines = clusterLines(c);
	// The cluster's current marks by line index.
	const current: { index: LineRanges; state: string; carried: boolean }[] = [];
	for (const side of SIDES) {
		for (const seg of fm?.[side].within(lines[side]) ?? []) {
			current.push({
				index: indexOf(c, side, [[seg.start, seg.end]]),
				state: seg.mark.state,
				carried: seg.mark.carried !== undefined,
			});
		}
	}
	const real = (index: LineRanges): SideRanges =>
		c.kind === "file"
			? { old: index.length > 0 ? [[0, 1]] : [], new: [] }
			: realOf(c, index);

	if (!parted) {
		const lowers = current.some(
			(m) =>
				m.state !== "unreviewed" &&
				(change.state === "unreviewed" ||
					(change.state === "crossed-off" && m.state === "reviewed")),
		);
		return {
			writes: [
				{
					real: real(all),
					mark: {
						state: change.state,
						...(payload.reason !== undefined ? { reason: payload.reason } : {}),
					},
				},
			],
			lowers,
		};
	}
	const reviewed = normalize(change.reviewedLines ?? []);
	const crossed = subtract(normalize(change.crossedLines ?? []), reviewed);
	const cleared = subtract(all, union(reviewed, crossed));
	let kept: LineRanges = [];
	let lowers = false;
	for (const m of current) {
		if (m.state === "unreviewed") continue;
		const asked = m.state === "reviewed" ? reviewed : crossed;
		if (m.carried) kept = union(kept, intersect(m.index, asked));
		if (intersect(m.index, cleared).length > 0) lowers = true;
		if (m.state === "reviewed" && intersect(m.index, crossed).length > 0) {
			lowers = true;
		}
	}
	return {
		writes: [
			{ real: real(cleared), mark: { state: "unreviewed" } },
			{ real: real(subtract(reviewed, kept)), mark: { state: "reviewed" } },
			{ real: real(subtract(crossed, kept)), mark: { state: "crossed-off" } },
		],
		lowers,
	};
}

/** The cluster with `key` in `snapshot` and its file's path; none when two share it. */
function clusterIn(
	snapshot: Snapshot,
	key: string,
): { path: string; cluster: Cluster } | undefined {
	let found: { path: string; cluster: Cluster } | undefined;
	for (const file of snapshot.files) {
		for (const cluster of file.clusters) {
			if (cluster.key !== key) continue;
			if (found) return undefined;
			found = { path: file.path, cluster };
		}
	}
	return found;
}

const sameRanges = (a: LineRanges, b: LineRanges) =>
	JSON.stringify(a) === JSON.stringify(b);

/**
 * One carry entry from source lines to target lines, side by side (each
 * side's lines paired in order); none when a side's sizes differ or
 * nothing is carried. The `from*` fields only when they differ.
 */
function entryOf(
	target: { path: string; lines: SideRanges },
	source: {
		path: string;
		lines: SideRanges;
		text: { old: string[]; new: string[] };
	},
	rule: MarksCarriedEntry["rule"],
	state: MarksCarriedEntry["state"],
): MarksCarriedEntry | undefined {
	for (const side of SIDES) {
		if (size(target.lines[side]) !== size(source.lines[side])) return undefined;
	}
	if (target.lines.old.length === 0 && target.lines.new.length === 0) {
		return undefined;
	}
	const { old, new: fresh } = target.lines;
	return {
		path: target.path,
		...(source.path !== target.path ? { fromPath: source.path } : {}),
		rule,
		state,
		check: contentHash(source.text.old, source.text.new),
		...(old.length > 0 ? { old } : {}),
		...(old.length > 0 && !sameRanges(old, source.lines.old)
			? { fromOld: source.lines.old }
			: {}),
		...(fresh.length > 0 ? { new: fresh } : {}),
		...(fresh.length > 0 && !sameRanges(fresh, source.lines.new)
			? { fromNew: source.lines.new }
			: {}),
	};
}

/**
 * The engine's cluster carries (`key` in `target` from `fromKey` in
 * `source`, CarriedEntry) as line carries: every line of the cluster from
 * its counterpart (the same content, so as many lines on each side). A
 * key that names no single cluster on either side carries nothing.
 */
export function carriesOf(
	target: Snapshot,
	source: Snapshot,
	rule: "exact" | "rename",
	states: {
		key: string;
		fromKey?: string;
		state: "reviewed" | "crossed-off";
	}[],
): MarksCarriedEntry[] {
	const out: MarksCarriedEntry[] = [];
	for (const { key, fromKey, state } of states) {
		const to = clusterIn(target, key);
		const from = clusterIn(source, fromKey ?? key);
		if (!to || !from) continue;
		const entry = entryOf(
			{ path: to.path, lines: clusterLines(to.cluster) },
			{
				path: from.path,
				lines: clusterLines(from.cluster),
				text: textOf(from.cluster, [
					[0, from.cluster.kind === "file" ? 1 : from.cluster.lines],
				]),
			},
			rule,
			state,
		);
		if (entry) out.push(entry);
	}
	return out;
}

/**
 * The engine's line carries (CAR-195: `lines` of cluster `key` from as
 * many `fromLines` of `fromKey`, in each cluster's line index) as line
 * carries by real number, side by side; an entry whose sides don't pair
 * up (removed lines for added ones) carries nothing (fails closed).
 */
export function lineCarriesOf(
	target: Snapshot,
	source: Snapshot,
	states: LinesCarriedEntry[],
): MarksCarriedEntry[] {
	const out: MarksCarriedEntry[] = [];
	for (const { key, fromKey, state, lines, fromLines } of states) {
		const to = clusterIn(target, key);
		const from = clusterIn(source, fromKey);
		if (!to || !from || to.cluster.kind !== "lines") continue;
		if (from.cluster.kind !== "lines") continue;
		const entry = entryOf(
			{ path: to.path, lines: realOf(to.cluster, lines) },
			{
				path: from.path,
				lines: realOf(from.cluster, fromLines),
				text: textOf(from.cluster, fromLines),
			},
			"lines",
			state,
		);
		if (entry) out.push(entry);
	}
	return out;
}
