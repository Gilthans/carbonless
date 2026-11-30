import type { Snapshot } from "../../shared/types.js";
import {
	type CrbEvent,
	type LineMarksEntry,
	type LineMarksEvent,
	type MarksCarriedEntry,
	newEvent,
	parseEventLines,
} from "./events.js";
import {
	foldProgress,
	isLegacyMark,
	type PatchsetRecord,
	type ProgressState,
	resolveKey,
} from "./fold.js";
import {
	type CarryRule,
	clusterLines,
	type LineMark,
	type PatchsetMarks,
	realOf,
	SIDES,
	type Side,
} from "./lineMarks.js";

/*
 * Converting a progress ref's old-format marks (cluster-state, lines-state
 * and the carries by cluster key) into line marks (CAR-373), for
 * compaction (compact.ts): the owner's "repack convert old cluster-state
 * into new lines-state". The result folds exactly as the original (checked
 * here, every time: anything else keeps the original lines).
 */

/** The new-format types: never touched by the conversion. */
const isNewFormat = (e: CrbEvent) =>
	e.type === "line-marks" || e.type === "marks-carried";

/** Parses one event line as a reader does; null when it reads nothing. */
export function parseLine(line: string): CrbEvent | null {
	return parseEventLines(`x\n${line}`)[0] ?? null;
}

/**
 * The patch sets whose snapshot the conversion of `events` needs: those
 * holding old-format marks, and those old carries come from.
 */
export function conversionPatchsets(events: CrbEvent[]): PatchsetRecord[] {
	const { patchsets } = foldProgress(events.filter((e) => !isLegacyMark(e)));
	const byNumber = new Map(patchsets.map((p) => [p.number, p]));
	const wanted = new Set<number>();
	for (const e of events) {
		if (e.type === "carried" || e.type === "lines-carried") {
			wanted.add(e.from);
			wanted.add(e.to);
		} else if (
			e.type === "cluster-state" ||
			e.type === "lines-state" ||
			e.type === "split-carried"
		) {
			const p = patchsets.find((r) => r.revision === e.patchset);
			if (p) wanted.add(p.number);
		}
	}
	return [...wanted].flatMap((n) => byNumber.get(n) ?? []);
}

/**
 * `lines` (a progress ref's event lines, in order) with its old-format
 * mark events replaced by line marks folding the same: per patch set, the
 * engine's carries as `marks-carried` (the line pairing taken from the old
 * carry events through both snapshots) and the reviewer's own marks as one
 * `line-marks`, both stamped at the patch set's start and placed after its
 * `patchset-started` line. Every other line stays as it is. Null when
 * there is nothing to convert, or when the result wouldn't fold to the
 * same patch sets, marks, since marks and placements (a snapshot missing,
 * an old event an older crb wrote after the upgrade, a carry whose
 * pairing can't be told): the caller keeps the lines.
 */
export function convertLegacy(
	lines: string[],
	snapshots: ReadonlyMap<string, Snapshot>,
	actor: string,
): string[] | null {
	const parsed = lines.map(parseLine);
	const events = parsed.filter((e): e is CrbEvent => e !== null);
	if (!events.some(isLegacyMark)) return null;
	const before = foldProgress(events, snapshots);
	// The old marks alone, folded: what the conversion writes as lines.
	const legacy = foldProgress(
		events.filter((e) => !isNewFormat(e)),
		snapshots,
	);
	const sources = sourceMaps(events, legacy, snapshots);
	if (!sources) return null;

	const added = new Map<string, string[]>();
	for (const record of legacy.patchsets) {
		const marks = legacy.marks.get(record.revision);
		if (!marks || marks.size === 0) continue;
		const out: CrbEvent[] = [];
		const carried = carriesOf(marks, sources.get(record.number));
		if (carried === null) return null;
		for (const [from, files] of carried) {
			out.push(
				newEvent(
					"marks-carried",
					actor,
					{ from, to: record.number, files },
					"auto",
					record.startedAt,
				),
			);
		}
		const own = ownOf(marks);
		if (own.length > 0) {
			out.push(
				newEvent(
					"line-marks",
					actor,
					{ patchset: record.revision, files: own },
					"human",
					record.startedAt,
				),
			);
		}
		added.set(
			record.revision,
			out.map((e) => JSON.stringify(e)),
		);
	}

	const result: string[] = [];
	lines.forEach((line, i) => {
		const e = parsed[i];
		if (e && isLegacyMark(e)) return;
		result.push(line);
		if (e?.type === "patchset-started") {
			result.push(...(added.get(e.revision) ?? []));
			added.delete(e.revision);
		}
	});
	if (added.size > 0) return null;
	const after = foldProgress(
		result.map(parseLine).filter((e): e is CrbEvent => e !== null),
		snapshots,
	);
	return sameProgress(before, after) ? result : null;
}

/** Where each carried line came from: by `to` patch set number, then `path\0side\0line`. */
type SourceMap = Map<
	number,
	Map<string, { from: number; fromPath: string; line: number }>
>;

/**
 * The line pairing of every old carry (carried, lines-carried) by
 * resolving its keys in both snapshots (a hunk's key on its pieces);
 * null when a snapshot is missing.
 */
function sourceMaps(
	events: CrbEvent[],
	legacy: ProgressState,
	snapshots: ReadonlyMap<string, Snapshot>,
): SourceMap | null {
	const out: SourceMap = new Map();
	const snapOf = (n: number) => {
		const record = legacy.patchsets.find((p) => p.number === n);
		return record ? snapshots.get(record.revision) : undefined;
	};
	const put = (
		to: number,
		from: number,
		target: { path: string; lines: Record<Side, [number, number][]> },
		source: { path: string; lines: Record<Side, [number, number][]> },
	) => {
		let map = out.get(to);
		if (!map) {
			map = new Map();
			out.set(to, map);
		}
		for (const side of SIDES) {
			const t = expand(target.lines[side]);
			const s = expand(source.lines[side]);
			if (t.length !== s.length) continue;
			t.forEach((line, i) => {
				map.set(`${target.path}\u0000${side}\u0000${line}`, {
					from,
					fromPath: source.path,
					line: s[i] as number,
				});
			});
		}
	};
	for (const e of events) {
		if (e.type !== "carried" && e.type !== "lines-carried") continue;
		const to = snapOf(e.to);
		const from = snapOf(e.from);
		if (!to || !from) return null;
		for (const entry of e.states) {
			const t = resolveKey(to, entry.key);
			const f = resolveKey(from, entry.fromKey ?? entry.key);
			if (!t || !f) continue;
			if (e.type === "carried") {
				put(
					e.to,
					e.from,
					{ path: t.path, lines: clusterLines(t.cluster) },
					{ path: f.path, lines: clusterLines(f.cluster) },
				);
			} else {
				const entryLines = "lines" in entry ? entry.lines : [];
				const fromLines = "fromLines" in entry ? entry.fromLines : [];
				put(
					e.to,
					e.from,
					{ path: t.path, lines: realOf(t.cluster, entryLines) },
					{ path: f.path, lines: realOf(f.cluster, fromLines) },
				);
			}
		}
	}
	return out;
}

const expand = (ranges: [number, number][]): number[] =>
	ranges.flatMap(([s, e]) => Array.from({ length: e - s }, (_, i) => s + i));

/**
 * A patch set's carried lines as `marks-carried` entries by source patch
 * set, each run of lines whose sources run on beside them one entry;
 * null when a carried line's source isn't known.
 */
function carriesOf(
	marks: PatchsetMarks,
	sources:
		| Map<string, { from: number; fromPath: string; line: number }>
		| undefined,
): Map<number, MarksCarriedEntry[]> | null {
	const out = new Map<number, MarksCarriedEntry[]>();
	for (const [path, file] of marks) {
		for (const side of SIDES) {
			let run:
				| {
						entry: MarksCarriedEntry;
						mark: LineMark;
						next: number;
						nextFrom: number;
				  }
				| undefined;
			for (const seg of file[side].segs) {
				const carry = seg.mark.carried;
				const state = seg.mark.state;
				if (!carry || state === "unreviewed") continue;
				for (let line = seg.start; line < seg.end; line++) {
					const source = sources?.get(`${path}\u0000${side}\u0000${line}`);
					if (!source || source.from !== carry.from) return null;
					const fromSide = side === "old" ? "fromOld" : "fromNew";
					if (
						run &&
						run.mark === seg.mark &&
						run.next === line &&
						run.nextFrom === source.line &&
						(run.entry.fromPath ?? path) === source.fromPath
					) {
						const target = run.entry[side] as [number, number][];
						(target.at(-1) as [number, number])[1] = line + 1;
						const from = run.entry[fromSide] as [number, number][];
						(from.at(-1) as [number, number])[1] = source.line + 1;
						run.next = line + 1;
						run.nextFrom = source.line + 1;
						continue;
					}
					const entry: MarksCarriedEntry = {
						path,
						...(source.fromPath !== path ? { fromPath: source.fromPath } : {}),
						rule: carry.rule as CarryRule,
						state,
						[side]: [[line, line + 1]],
						[fromSide]: [[source.line, source.line + 1]],
					};
					const list = out.get(carry.from) ?? [];
					list.push(entry);
					out.set(carry.from, list);
					run = {
						entry,
						mark: seg.mark,
						next: line + 1,
						nextFrom: source.line + 1,
					};
				}
			}
		}
	}
	return out;
}

/** A patch set's own (not carried) marks as `line-marks` files. */
function ownOf(marks: PatchsetMarks): LineMarksEvent["files"] {
	const files: LineMarksEvent["files"] = [];
	for (const [path, file] of marks) {
		const entries: LineMarksEntry[] = [];
		for (const side of SIDES) {
			const groups = new Map<string, LineMarksEntry>();
			for (const seg of file[side].segs) {
				if (seg.mark.carried) continue;
				const id = `${seg.mark.state}\u0000${seg.mark.reason ?? ""}`;
				let g = groups.get(id);
				if (!g) {
					g = {
						state: seg.mark.state,
						[side]: [],
						...(seg.mark.reason !== undefined
							? { reason: seg.mark.reason }
							: {}),
					};
					groups.set(id, g);
					entries.push(g);
				}
				(g[side] as [number, number][]).push([seg.start, seg.end]);
			}
		}
		if (entries.length > 0) files.push({ path, marks: entries });
	}
	return files;
}

/** Two folds give the same patch sets, line marks, since marks and placements. */
export function sameProgress(a: ProgressState, b: ProgressState): boolean {
	return canonical(a) === canonical(b);
}

/** A fold as text, its line marks as merged runs (how they were cut doesn't matter). */
function canonical(p: ProgressState): string {
	const marks = [...p.marks]
		.map(([revision, files]) => [
			revision,
			[...files]
				.map(([path, f]) => [
					path,
					SIDES.map((side) => {
						const runs: [number, number, string][] = [];
						for (const seg of f[side].segs) {
							const mark = JSON.stringify(
								seg.mark,
								Object.keys(seg.mark).sort(),
							);
							const last = runs.at(-1);
							if (last && last[1] === seg.start && last[2] === mark) {
								last[1] = seg.end;
							} else runs.push([seg.start, seg.end, mark]);
						}
						return runs;
					}),
				])
				.filter(([, sides]) => (sides as unknown[][]).some((s) => s.length > 0))
				.sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
		])
		.sort((x, y) => String(x[0]).localeCompare(String(y[0])));
	return JSON.stringify({
		patchsets: p.patchsets,
		marks,
		sinceMarks: [...p.sinceMarks],
		placed: p.placed,
	});
}
