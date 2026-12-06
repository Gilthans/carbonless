import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createBareRepo,
	GIT_TEST_TIMEOUTS,
} from "../../../test/git-fixture.js";
import type { ArtifactVersion } from "../../shared/artifacts.js";
import type { Cluster, Snapshot } from "../../shared/types.js";
import { closeCatFiles } from "../catFile.js";
import { snapshotId } from "../diff/snapshot.js";
import { buildReviewView } from "../review/coverage.js";
import { newEvent } from "../review/events.js";
import { RefStore } from "../review/refStore.js";
import {
	InvalidChangeError,
	progressRef,
	ReviewService,
} from "../review/reviews.js";
import {
	ARTIFACT_MARKS,
	type ArtifactsState,
	artifactsState,
	artifactWrite,
} from "./marks.js";
import { resolveArtifacts } from "./resolve.js";
import { type ArtifactIo, gitArtifactIo, pairKey } from "./snapshot.js";
import { ArtifactStore } from "./store.js";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const REVIEW = "01k9e6m2q8x4v7c3n5b0h1j2t6";

let repo: string;
let cleanup: () => void;
let refs: RefStore;
let svc: ReviewService;
let artifacts: ArtifactStore;
let io: ArtifactIo;
/** The PR's base, and two heads (patch sets 1 and 2). */
let base: string;
let h1: string;
let h2: string;
/** A commit the review never saw as base or head. */
let other: string;

const bytes = (s: string) => new TextEncoder().encode(s);
const attach = (
	commit: string,
	content: string,
	path = "report.txt",
	side: "base" | "head" = "head",
) =>
	artifacts.attach({
		commit,
		side,
		path,
		content: bytes(content),
		mediaType: "text/plain",
	});

/** The tab as the reviewer `dan` reads it on `current`, after `earlier`. */
async function read(
	current: { base: string; head: string },
	earlier: { base: string; head: string }[] = [],
	over: { io?: ArtifactIo; slug?: string } = {},
): Promise<ArtifactsState> {
	const versions = await artifacts.read();
	return artifactsState({
		resolved: resolveArtifacts(versions, earlier, current),
		versions,
		at: current,
		events: await refs.readEvents(progressRef(REVIEW, over.slug ?? "dan")),
		io: over.io ?? io,
	});
}

/** Writes `changes` on the tab as `read` gave it, as the session does. */
async function mark(
	state: ArtifactsState,
	changes: Parameters<typeof artifactWrite>[2],
): Promise<void> {
	await svc.recordArtifactMarks(REVIEW, "dan", () =>
		artifactWrite(state.snapshot, state.marks, changes),
	);
}

/** Every cluster of the tab's file for `path`, marked `state`. */
function all(
	state: ArtifactsState,
	path = "report.txt",
	value: "reviewed" | "crossed-off" = "reviewed",
) {
	const file = state.view.files.find((f) => f.artifact.path === path);
	return (file?.clusters ?? []).map((c) => ({ key: c.key, state: value }));
}

const lines = (state: ArtifactsState) => state.view.progress.lines;

beforeEach(async () => {
	({ path: repo, cleanup } = createBareRepo());
	refs = new RefStore(repo);
	svc = new ReviewService(refs);
	artifacts = new ArtifactStore(refs, REVIEW, "dan");
	io = gitArtifactIo(repo);
	base = await refs.commit(null, "base", [], "dan");
	h1 = await refs.commit(null, "head 1", [], "dan");
	h2 = await refs.commit(null, "head 2", [], "dan");
	other = await refs.commit(null, "an intermediate commit", [], "dan");
});
afterEach(async () => {
	await closeCatFiles();
	cleanup();
});

describe("artifact lines", () => {
	it("artifact lines start unreviewed", async () => {
		await attach(base, "a\nb\n", "report.txt", "base");
		await attach(h1, "a\nB\nc\n");
		await attach(other, "x\ny\n", "elsewhere.txt");
		const state = await read({ base, head: h1 });
		const row = state.view.files.find((f) => f.artifact.path === "report.txt");
		// b → B and the added c: two removed and added lines.
		expect(row?.status).toBe("modified");
		expect(row?.clusters.every((c) => c.state === "unreviewed")).toBe(true);
		// The unplaced version counts too: nothing hides (principle 2).
		const unplaced = state.view.files.find(
			(f) => f.artifact.path === "elsewhere.txt",
		);
		expect(unplaced?.artifact.unplaced).toBe(true);
		expect(unplaced?.additions).toBe(2);
		expect(lines(state)).toMatchObject({ total: 5, reviewed: 0 });
	});

	it("marks reviewed and crossed-off lines, the unplaced one's too", async () => {
		await attach(h1, "a\nb\n");
		await attach(other, "x\n", "elsewhere.txt");
		const state = await read({ base, head: h1 });
		await mark(state, [
			...all(state),
			...all(state, "elsewhere.txt", "crossed-off"),
		]);
		const after = await read({ base, head: h1 });
		expect(lines(after)).toMatchObject({
			total: 3,
			reviewed: 2,
			crossedOff: 1,
		});
		// The snapshot id says which versions are shown, not the marks.
		expect(after.snapshot.snapshot.revision).toBe(
			state.snapshot.snapshot.revision,
		);
	});

	it("marking an artifact line leaves Files progress unchanged", async () => {
		// A Files patch set with one cluster, half the story.
		const cluster: Cluster = {
			key: "k".repeat(64),
			kind: "lines",
			oldStart: 0,
			oldCount: 0,
			newStart: 1,
			newCount: 1,
			removed: [],
			added: ["code"],
			lines: 1,
		};
		const snap: Snapshot = {
			base,
			head: h1,
			revision: snapshotId(base, h1),
			files: [
				{
					index: 0,
					path: "src/a.ts",
					status: "added",
					binary: false,
					submodule: false,
					additions: 1,
					deletions: 0,
					clusters: [cluster],
				},
			],
		};
		await svc.recordStates(REVIEW, "dan", snap, [
			{ key: cluster.key, state: "unreviewed" },
		]);
		const before = await svc.getProgress(REVIEW, "dan", [snap]);
		const eventsBefore = await refs.readEvents(progressRef(REVIEW, "dan"));

		await attach(h1, "a\nb\n");
		const state = await read({ base, head: h1 });
		await mark(state, all(state));

		const after = await svc.getProgress(REVIEW, "dan", [snap]);
		expect(after.patchsets).toEqual(before.patchsets);
		expect(buildReviewView(snap, after).progress).toEqual(
			buildReviewView(snap, before).progress,
		);
		expect(buildReviewView(snap, after).progress.lines.reviewed).toBe(0);
		const added = (await refs.readEvents(progressRef(REVIEW, "dan"))).slice(
			eventsBefore.length,
		);
		// No patch set started, only the artifact marks.
		expect(added.map((e) => e.type)).toEqual(["line-marks"]);
		expect(added[0]).toMatchObject({ patchset: ARTIFACT_MARKS, by: "human" });
		expect(lines(await read({ base, head: h1 }))).toMatchObject({
			total: 2,
			reviewed: 2,
		});
	});

	it("marks carry to a new version when the source lines are identical", async () => {
		await attach(h1, "a\nb\nc\n");
		const first = await read({ base, head: h1 });
		await mark(first, all(first));
		// The push: a new head, a new version adding a line at the end.
		await attach(h2, "a\nb\nc\nd\n");
		const second = await read({ base, head: h2 }, [{ base, head: h1 }]);
		const file = second.view.files[0];
		expect(file?.artifact.after?.commit).toBe(h2);
		expect(lines(second)).toMatchObject({ total: 4, reviewed: 3 });
		expect(file?.artifact.carriedFrom).toBe(
			first.snapshot.files[0]?.key as string,
		);
		// The reviewer's tick on what is left confirms the carry as theirs.
		await mark(second, all(second));
		expect(
			lines(await read({ base, head: h2 }, [{ base, head: h1 }])),
		).toMatchObject({ total: 4, reviewed: 4 });
	});

	it("the same content again carries whole", async () => {
		await attach(h1, "a\nb\n");
		const first = await read({ base, head: h1 });
		await mark(first, all(first, "report.txt", "crossed-off"));
		await attach(h2, "a\nb\n");
		const second = await read({ base, head: h2 }, [{ base, head: h1 }]);
		const [cluster] = second.view.files[0]?.clusters ?? [];
		expect(cluster).toMatchObject({ state: "crossed-off" });
		expect(cluster?.carried?.rule).toBe("exact");
	});

	it("a changed line does not carry", async () => {
		await attach(h1, "a\nb\nc\n");
		const first = await read({ base, head: h1 });
		await mark(first, all(first));
		await attach(h2, "a\nX\nc\n");
		const second = await read({ base, head: h2 }, [{ base, head: h1 }]);
		const [cluster] = second.view.files[0]?.clusters ?? [];
		// Lines 1 and 3 carried, the changed line 2 unreviewed.
		expect(cluster?.state).toBe("unreviewed");
		expect(cluster?.reviewedLines).toEqual([
			[0, 1],
			[2, 3],
		]);
		expect(lines(second)).toMatchObject({ total: 3, reviewed: 2 });
	});

	it("only the reviewer's own marks carry, never a carried one", async () => {
		await attach(h1, "a\nb\n");
		const first = await read({ base, head: h1 });
		await mark(first, all(first));
		await attach(h2, "a\nb\nc\n");
		const second = await read({ base, head: h2 }, [{ base, head: h1 }]);
		// The reviewer unticks the carried line 1 on the second version.
		await mark(second, [
			{
				key: second.view.files[0]?.clusters[0]?.key as string,
				state: "unreviewed",
				reviewedLines: [[1, 2]],
			},
		]);
		const third = await read({ base, head: h2 }, [{ base, head: h1 }]);
		expect(third.view.files[0]?.clusters[0]?.reviewedLines).toEqual([[1, 2]]);
		expect(lines(third)).toMatchObject({ total: 3, reviewed: 1 });
	});

	it("another reviewer's marks never count", async () => {
		await attach(h1, "a\nb\n");
		const state = await read({ base, head: h1 });
		await svc.recordArtifactMarks(REVIEW, "eve", () =>
			artifactWrite(state.snapshot, state.marks, all(state)),
		);
		expect(lines(await read({ base, head: h1 }))).toMatchObject({
			total: 2,
			reviewed: 0,
		});
		expect(
			lines(await read({ base, head: h1 }, [], { slug: "eve" })),
		).toMatchObject({ reviewed: 2 });
	});

	it("invalid or missing blob leaves lines unreviewed", async () => {
		const v = await attach(h1, "a\nb\n");
		const state = await read({ base, head: h1 });
		await mark(state, all(state));
		expect(lines(await read({ base, head: h1 }))).toMatchObject({
			reviewed: 2,
		});
		// The blob can't be read now (gone, corrupt): its marks stand for nothing.
		const broken: ArtifactIo = {
			...io,
			read: async (blob) => {
				if (blob === v.blob) throw new Error("missing blob");
				return io.read(blob);
			},
		};
		const gone = await read({ base, head: h1 }, [], { io: broken });
		const file = gone.view.files[0];
		expect(file?.artifact.unreadable).toBe(true);
		expect(file?.clusters.length).toBeGreaterThan(0);
		expect(file?.clusters.every((c) => c.state === "unreviewed")).toBe(true);
		expect(gone.view.progress.lines.reviewed).toBe(0);
		expect(gone.view.progress.clusters.total).toBeGreaterThan(0);
		// And it can't be marked.
		expect(() => artifactWrite(gone.snapshot, gone.marks, all(gone))).toThrow(
			InvalidChangeError,
		);
	});

	it("a hand-written mark for an invented artifact path is ignored", async () => {
		const v = await attach(h1, "a\nb\n");
		const forged = (path: string, patchset = ARTIFACT_MARKS) =>
			newEvent(
				"line-marks",
				"dan",
				{
					patchset,
					files: [{ path, marks: [{ state: "reviewed", new: [[1, 3]] }] }],
				},
				"human",
			);
		await refs.appendEvents(
			progressRef(REVIEW, "dan"),
			"forged",
			[
				// Paths no shown file has: an invented version, the bare path,
				// another pair's path.
				forged(
					pairKey(
						null,
						{ id: "01k0000000000000000000000z" } as ArtifactVersion,
						"report.txt",
					),
				),
				forged("report.txt"),
				forged(pairKey(v, v, "report.txt")),
				// The right path, but marks of the Files patch sets.
				forged(pairKey(null, v, "report.txt"), snapshotId(base, h1)),
			],
			"dan",
		);
		const state = await read({ base, head: h1 });
		expect(lines(state)).toMatchObject({ total: 2, reviewed: 0 });
		// An unknown cluster is refused on write.
		expect(() =>
			artifactWrite(state.snapshot, state.marks, [
				{ key: "f".repeat(64), state: "reviewed" },
			]),
		).toThrow();
	});
});
