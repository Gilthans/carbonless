/*
 * PR presets (CAR-334): write a loaded preset into a review that has no
 * patch set yet, through the review's own write path: each patch set
 * started with the engine's carries from the one before (as a reviewer
 * walking the case would), then the preset's marks recorded on it as the
 * page would send them. Every event carries `details.preset` (informational
 * only). A mark that doesn't resolve exactly is dropped and counted, never
 * widened (principle 2). A failure part-way leaves fewer patch sets and
 * marks: the review only looks less reviewed. A patch set's triage
 * (CAR-604, triage.ts) comes last, after its marks.
 */
import type { DroppedMark, PresetMark } from "../../shared/preset/file.js";
import { type Resolved, resolveMark } from "../../shared/preset/marks.js";
import {
	resolveSinceMark,
	type SinceFile,
} from "../../shared/preset/sinceMarks.js";
import type { Snapshot, StateChange } from "../../shared/types.js";
import { buildSnapshot } from "../diff/snapshot.js";
import { runGit } from "../git.js";
import {
	answerRereview,
	type EarlierPatchset,
	interdiffFileHunks,
	type SincePatchset,
	type TargetSnapshot,
	traceRereview,
} from "../rereview/engine.js";
import { buildReviewView } from "../review/coverage.js";
import {
	clusterStates,
	type PatchsetRecord,
	type ProgressState,
} from "../review/fold.js";
import { RefStore } from "../review/refStore.js";
import {
	type PatchsetStart,
	type ReviewService,
	StaleSnapshotError,
} from "../review/reviews.js";
import { TriageStore } from "../triage/store.js";
import type { LoadedPreset } from "./fetch.js";
import type { PresetSources } from "./sources.js";
import { presetTag } from "./status.js";
import { PresetTriages } from "./triage.js";

export interface ApplyContext {
	/** The clone. */
	repo: string;
	reviews: ReviewService;
	reviewId: string;
	viewer: string;
	/** The PR's base branch's name (a patch set start records it). */
	baseBranch: string;
	/** Where a triage's sources are looked up: made only for a preset with one. */
	sources: () => PresetSources;
	signal?: AbortSignal;
}

export interface ApplyResult {
	/** Patch sets written. */
	applied: number;
	/** The preset's patch sets. */
	of: number;
	dropped: DroppedMark[];
	/**
	 * null: all of it applied. "started": the review had a patch set (or
	 * another writer started one first), nothing more written. "failed": an
	 * error, after `applied` patch sets (0: nothing written).
	 */
	stopped: null | "started" | "failed";
	/** With "failed" before any write: why (the banner's reason). */
	error?: string;
	/**
	 * With "failed": a failure while marking patch set `applied` (its start
	 * written, its marks in part), rather than before a start.
	 */
	failedInMarks?: true;
}

/** One apply per review at a time in this process (two tabs). */
const running = new Map<string, Promise<unknown>>();

/** Whether a preset is being applied to review `reviewId` here now. */
export const presetApplying = (reviewId: string): boolean =>
	running.has(reviewId);

/** Test-only: a failure injected before patch set `n`'s start. */
export const applyTestHooks: {
	failAt: number | null;
	/** A failure injected while marking patch set `n` (after its start). */
	failMarksAt: number | null;
	/** Writes without the tag: the same case walked by hand, for measuring. */
	untagged: boolean;
} = { failAt: null, failMarksAt: null, untagged: false };

const OID = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

async function mergeBase(repo: string, base: string, head: string) {
	const out = (await runGit(repo, ["merge-base", base, head])).trim();
	if (!OID.test(out)) throw new Error("no merge base");
	return out;
}

export function applyPreset(
	ctx: ApplyContext,
	loaded: Extract<LoadedPreset, { ok: true }>,
): Promise<ApplyResult> {
	const before = running.get(ctx.reviewId) ?? Promise.resolve();
	const run = before.catch(() => {}).then(() => apply(ctx, loaded));
	const kept = run.finally(() => {
		if (running.get(ctx.reviewId) === kept) running.delete(ctx.reviewId);
	});
	running.set(ctx.reviewId, kept);
	return run;
}

async function apply(
	ctx: ApplyContext,
	loaded: Extract<LoadedPreset, { ok: true }>,
): Promise<ApplyResult> {
	const { repo, reviews, reviewId, viewer } = ctx;
	const list = loaded.preset.patchsets;
	const of = list.length;
	const tag = presetTag(loaded.name, loaded.commit);
	const dropped: DroppedMark[] = [];
	const result = (
		applied: number,
		stopped: ApplyResult["stopped"],
		error?: string,
	): ApplyResult => ({
		applied,
		of,
		dropped,
		stopped,
		...(error ? { error } : {}),
	});

	// 1. Nothing is written before every patch set's snapshot is built.
	const snapshots: Snapshot[] = [];
	try {
		for (const ps of list) {
			// OIDs checked at parse; never a name git could read as an option.
			const mb = await mergeBase(repo, ps.base, ps.head);
			snapshots.push(await buildSnapshot(repo, mb, ps.head));
		}
	} catch (error) {
		console.warn(`crb: preset ${loaded.name}: ${(error as Error).message}`);
		return result(0, "failed", "commits don't build");
	}
	for (const [i, s] of snapshots.entries()) {
		const j = snapshots.findIndex((t) => t.revision === s.revision);
		if (j < i) {
			return result(
				0,
				"failed",
				`patch set ${i + 1} repeats patch set ${j + 1}`,
			);
		}
	}
	if ((await reviews.getPatchsets(reviewId, viewer)).patchset) {
		return result(0, "started");
	}
	// The triages' sources too are looked up before anything is written.
	const triages = await readyTriages();

	const byRevision = new Map(snapshots.map((s) => [s.revision, s]));
	const target = (s: Snapshot): TargetSnapshot => ({
		...s,
		baseBranch: ctx.baseBranch,
	});
	const progressAll = () =>
		reviews.getProgress(reviewId, viewer, snapshots, "all");
	const sinceOf = (r: PatchsetRecord, p: ProgressState): SincePatchset => {
		const snapshot = byRevision.get(r.revision) as Snapshot;
		return {
			...r,
			baseBranch: r.baseBranch ?? ctx.baseBranch,
			snapshot,
			states: clusterStates(p, snapshot),
		};
	};
	const earlierOf = (r: PatchsetRecord, p: ProgressState): EarlierPatchset[] =>
		p.patchsets
			.filter((x) => x.number < r.number)
			.sort((a, b) => b.number - a.number)
			.map((x) => {
				const snapshot = byRevision.get(x.revision) as Snapshot;
				return { ...x, snapshot, states: clusterStates(p, snapshot) };
			});
	const engine = async (from: PatchsetRecord, to: Snapshot) => {
		const p = await progressAll();
		const ps = sinceOf(from, p);
		const earlier = earlierOf(from, p);
		const traced = await traceRereview(
			repo,
			ps,
			earlier,
			target(to),
			ctx.signal,
			// Applying shows no hunks: no heading run (CAR-559).
			{ headings: false },
		);
		return { traced, ...answerRereview(traced, ps, earlier, target(to)) };
	};

	let applied = 0;
	let marking = false;
	try {
		for (const [i, ps] of list.entries()) {
			const n = i + 1;
			const snapshot = snapshots[i] as Snapshot;
			if (applyTestHooks.failAt === n) throw new Error("injected failure");
			let progress = await progressAll();
			const previous = progress.patchset;
			const start: PatchsetStart = previous
				? (await engine(previous, snapshot)).start
				: {
						since: null,
						shape: null,
						baseBranch: ctx.baseBranch,
						interdiff: null,
						carried: [],
					};
			try {
				progress = await reviews.ensurePatchset(
					reviewId,
					viewer,
					snapshot,
					start,
					applyTestHooks.untagged
						? {}
						: { details: { preset: tag, presetPatchsets: of } },
				);
			} catch (error) {
				if (error instanceof StaleSnapshotError) {
					return result(applied, "started");
				}
				throw error;
			}
			if (
				progress.patchsets.length !== n ||
				progress.patchset?.revision !== snapshot.revision
			) {
				return result(applied, "started");
			}
			applied = n;
			marking = true;
			await markPatchset(n, snapshot, ps.marks);
			marking = false;
			const why = await triages?.write(i);
			if (why) {
				dropped.push({
					triage: true,
					patchset: n,
					file: null,
					line: null,
					why,
				});
			}
		}
	} catch (error) {
		console.warn(`crb: preset ${loaded.name}: ${(error as Error).message}`);
		return {
			...result(applied, "failed"),
			...(marking ? { failedInMarks: true as const } : {}),
		};
	}
	return result(applied, null);

	/** The patch sets' triages, ready to write; null: the preset has none. */
	async function readyTriages(): Promise<PresetTriages | null> {
		if (!list.some((ps) => ps.triage)) return null;
		const ready = new PresetTriages({
			store: new TriageStore(new RefStore(repo), reviewId, viewer),
			slug: viewer,
			tag,
		});
		const sources = ctx.sources();
		try {
			await ready.prepare(
				list.map((ps, i) => ({
					triage: ps.triage,
					at: snapshots[i] as Snapshot,
				})),
				sources,
			);
		} finally {
			await sources.close().catch(() => {});
		}
		return ready;
	}

	/** Patch set `n`'s marks, in order, batched into as few writes as can be. */
	async function markPatchset(
		n: number,
		snapshot: Snapshot,
		marks: readonly PresetMark[],
	): Promise<void> {
		if (applyTestHooks.failMarksAt === n) throw new Error("injected failure");
		const sinceViews = new Map<
			number,
			{ interdiff: "available" | "unavailable"; files: SinceFile[] }
		>();
		const sinceView = async (k: number) => {
			let v = sinceViews.get(k);
			if (!v) {
				const p = await progressAll();
				const from = p.patchsets.find((x) => x.number === k);
				if (!from) throw new Error(`no patch set ${k}`);
				const { traced, answer, sources } = await engine(from, snapshot);
				const indexes = new Set([
					...snapshot.files.map((f) => f.index),
					...answer.files.map((f) => f.index),
				]);
				const files: SinceFile[] = [];
				for (const index of indexes) {
					const of = answer.files.find((f) => f.index === index);
					const path =
						snapshot.files.find((f) => f.index === index)?.path ?? of?.path;
					// A file with no path is no file a mark can name.
					if (!path) continue;
					files.push({
						path,
						hunks: interdiffFileHunks(traced, snapshot, answer, index, sources),
						clusters: [],
						// A file-level change new since: marked with the rest, as the page does.
						...(of?.fileLevelSince ? { fileLevelSince: true } : {}),
					});
				}
				v = { interdiff: answer.interdiff, files };
				sinceViews.set(k, v);
			}
			return v;
		};
		let batch: StateChange[] = [];
		let view = buildReviewView(
			snapshot,
			await reviews.getProgress(reviewId, viewer, [snapshot]),
		);
		const flush = async () => {
			if (batch.length === 0) return;
			const p = await reviews.recordStates(
				reviewId,
				viewer,
				snapshot,
				batch,
				undefined,
				applyTestHooks.untagged ? {} : { details: { preset: tag } },
			);
			batch = [];
			view = buildReviewView(snapshot, p);
		};
		const resolve = async (mark: PresetMark): Promise<Resolved> => {
			if (mark.since === undefined) return resolveMark(view, mark);
			const sv = await sinceView(mark.since);
			const clustersOf = (path: string) =>
				view.files.find((f) => f.path === path)?.clusters ?? [];
			// A since mark of the batch on the same file has the same key:
			// the batch is written first, so view.sinceMarks has it.
			const sinceMarks = view.sinceMarks;
			const withClusters = (f: SinceFile): SinceFile => ({
				...f,
				clusters: clustersOf(f.path),
			});
			const one = (path: string) => {
				const f = sv.files.find((x) => x.path === path);
				return f && withClusters(f);
			};
			const m = mark as PresetMark & { since: number };
			if (mark.file !== undefined) {
				return resolveSinceMark(one(mark.file), m, sinceMarks, sv.interdiff);
			}
			// Every file (review-remaining without a file): each in turn.
			const changes: StateChange[] = [];
			for (const f of sv.files) {
				const r = resolveSinceMark(
					withClusters(f),
					{ ...m, file: f.path } as PresetMark & { since: number },
					sinceMarks,
					sv.interdiff,
				);
				if ("changes" in r) changes.push(...r.changes);
			}
			return { changes };
		};
		for (const mark of marks) {
			let r = await resolve(mark);
			if ("changes" in r) {
				const keys = new Set(batch.map((c) => c.key));
				if (r.changes.some((c) => keys.has(c.key))) {
					await flush();
					r = await resolve(mark);
				}
			}
			if ("dropped" in r) {
				dropped.push({
					patchset: n,
					file: mark.file ?? null,
					line:
						"lines" in mark
							? (mark.lines[0] ?? null)
							: "cluster" in mark
								? mark.cluster
								: null,
					why: r.dropped,
				});
				continue;
			}
			batch.push(...r.changes);
		}
		await flush();
	}
}
