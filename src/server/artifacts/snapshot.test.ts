import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createBareRepo,
	GIT_TEST_TIMEOUTS,
} from "../../../test/git-fixture.js";
import {
	ARTIFACT_INDEX_BASE,
	type ArtifactVersion,
} from "../../shared/artifacts.js";
import type { Cluster, Snapshot } from "../../shared/types.js";
import { closeCatFiles } from "../catFile.js";
import { snapshotId } from "../diff/snapshot.js";
import { summary } from "../home/started.js";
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
	ARTIFACT_SINCE_MARKS,
	type ArtifactsState,
	artifactsState,
	artifactWrite,
} from "./marks.js";
import { resolveArtifacts } from "./resolve.js";
import {
	type ArtifactIo,
	artifactContext,
	artifactHunks,
	artifactSide,
	gitArtifactIo,
	pairKey,
} from "./snapshot.js";
import { ArtifactStore } from "./store.js";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

/** The first artifact file's index (ARTIFACT_INDEX_BASE). */
const A0 = ARTIFACT_INDEX_BASE;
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
	over: {
		io?: ArtifactIo;
		slug?: string;
		/** Every reviewer's versions, as the session joins their refs (default: dan's). */
		versions?: ArtifactVersion[];
	} = {},
): Promise<ArtifactsState> {
	const versions = over.versions ?? (await artifacts.read());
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

	it("marks carry to a new version when the source lines are identical, as inconclusive", async () => {
		await attach(h1, "a\nb\nc\n");
		const first = await read({ base, head: h1 });
		await mark(first, all(first));
		// The push: a new head, a new version adding a line at the end.
		await attach(h2, "a\nb\nc\nd\n");
		const second = await read({ base, head: h2 }, [{ base, head: h1 }]);
		const file = second.view.files[0];
		expect(file?.artifact.after?.commit).toBe(h2);
		// Carried: inconclusive, never reviewed (owner, 2026-12-07).
		expect(lines(second)).toMatchObject({ total: 4, reviewed: 0 });
		expect(second.view.inconclusive).toEqual({
			lines: 3,
			clusters: 1,
			files: 1,
		});
		expect(file?.clusters[0]).toMatchObject({
			state: "unreviewed",
			inconclusiveLines: [[0, 3]],
		});
		expect(file?.clusters[0]?.reviewedLines).toBeUndefined();
		expect(file?.done).toBe(false);
		expect(file?.artifact.carriedFrom).toBe(
			first.snapshot.files[0]?.key as string,
		);
		// The reviewer's tick makes every line theirs: reviewed, nothing inconclusive.
		await mark(second, all(second));
		const third = await read({ base, head: h2 }, [{ base, head: h1 }]);
		expect(lines(third)).toMatchObject({ total: 4, reviewed: 4 });
		expect(third.view.inconclusive).toEqual({
			lines: 0,
			clusters: 0,
			files: 0,
		});
		expect(third.view.files[0]?.clusters[0]?.inconclusiveLines).toBeUndefined();
	});

	it("the same content again carries whole, crossed off too, as inconclusive", async () => {
		await attach(h1, "a\nb\n");
		const first = await read({ base, head: h1 });
		await mark(first, all(first, "report.txt", "crossed-off"));
		await attach(h2, "a\nb\n");
		const second = await read({ base, head: h2 }, [{ base, head: h1 }]);
		const [cluster] = second.view.files[0]?.clusters ?? [];
		expect(cluster).toMatchObject({
			state: "unreviewed",
			inconclusiveLines: [[0, 2]],
		});
		expect(cluster?.carried).toBeUndefined();
		expect(cluster?.crossedLines).toBeUndefined();
		expect(lines(second)).toMatchObject({
			total: 2,
			reviewed: 0,
			crossedOff: 0,
		});
		expect(second.view.inconclusive.clusters).toBe(1);
		// Crossing it off again makes it the reviewer's own.
		await mark(second, all(second, "report.txt", "crossed-off"));
		const third = await read({ base, head: h2 }, [{ base, head: h1 }]);
		expect(third.view.files[0]?.clusters[0]).toMatchObject({
			state: "crossed-off",
		});
		expect(third.view.inconclusive.clusters).toBe(0);
	});

	it("a changed line does not carry; the carried ones are inconclusive", async () => {
		await attach(h1, "a\nb\nc\n");
		const first = await read({ base, head: h1 });
		await mark(first, all(first));
		await attach(h2, "a\nX\nc\n");
		const second = await read({ base, head: h2 }, [{ base, head: h1 }]);
		const [cluster] = second.view.files[0]?.clusters ?? [];
		// Lines 1 and 3 carried (inconclusive), the changed line 2 unreviewed.
		expect(cluster?.state).toBe("unreviewed");
		expect(cluster?.reviewedLines).toBeUndefined();
		expect(cluster?.inconclusiveLines).toEqual([
			[0, 1],
			[2, 3],
		]);
		expect(lines(second)).toMatchObject({ total: 3, reviewed: 0 });
		expect(second.view.inconclusive.lines).toBe(2);
	});

	it("a tick by lines on inconclusive lines makes them the reviewer's own", async () => {
		await attach(h1, "a\nb\nc\n");
		const first = await read({ base, head: h1 });
		await mark(first, all(first));
		await attach(h2, "a\nX\nc\n");
		const second = await read({ base, head: h2 }, [{ base, head: h1 }]);
		const key = second.view.files[0]?.clusters[0]?.key as string;
		await mark(second, [{ key, state: "unreviewed", reviewedLines: [[0, 1]] }]);
		const [cluster] =
			(await read({ base, head: h2 }, [{ base, head: h1 }])).view.files[0]
				?.clusters ?? [];
		// Line 1 the reviewer's; line 3, left out of the change, unmarked.
		expect(cluster?.reviewedLines).toEqual([[0, 1]]);
		expect(cluster?.inconclusiveLines).toBeUndefined();
	});

	it("a wrong line mapping marks nothing, not even inconclusive", async () => {
		await attach(h1, "a\nb\nc\n");
		const first = await read({ base, head: h1 });
		await mark(first, all(first));
		await attach(h2, "a\nX\nc\n");
		// A diff that says nothing changed: line 2 maps onto b, whose text differs.
		// The run a, b, c checks as one: its text differs, so none of it carries.
		const liar: ArtifactIo = { ...io, diff: async () => [] };
		const second = await read({ base, head: h2 }, [{ base, head: h1 }], {
			io: liar,
		});
		const [cluster] = second.view.files[0]?.clusters ?? [];
		expect(cluster?.inconclusiveLines).toBeUndefined();
		expect(second.view.inconclusive.lines).toBe(0);
		expect(lines(second)).toMatchObject({ total: 3, reviewed: 0 });
		// The honest mapping: lines 1 and 3 inconclusive.
		const honest = await read({ base, head: h2 }, [{ base, head: h1 }]);
		expect(honest.view.inconclusive.lines).toBe(2);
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
	it("artifact marks alone leave the review not started", async () => {
		await attach(h1, "a\nb\n");
		const state = await read({ base, head: h1 });
		await mark(state, all(state));
		expect(lines(await read({ base, head: h1 }))).toMatchObject({
			reviewed: 2,
		});
		expect((await svc.getPatchsets(REVIEW, "dan")).patchsets).toEqual([]);
		// Home's summary: no patch set, so not a started review.
		const created = newEvent(
			"review-created",
			"dan",
			{
				source: "github-pr",
				key: "acme/widget#12",
				pr: {
					owner: "acme",
					repo: "widget",
					number: 12,
					url: "https://github.com/acme/widget/pull/12",
					baseBranch: "main",
					headBranch: "feature",
					headRepo: "acme/widget",
				},
			} as never,
			"human",
		);
		const events = await refs.readEvents(progressRef(REVIEW, "dan"));
		expect(events.length).toBeGreaterThan(0);
		expect(summary(REVIEW, [created], events)).toBeNull();
		// The same history with a patch set started does read as started.
		const started = newEvent(
			"patchset-started",
			"dan",
			{ patchset: 1, revision: "rev1", mergeBase: base, head: h1 } as never,
			"human",
		);
		expect(summary(REVIEW, [created], [...events, started])).not.toBeNull();
	});

	it("no hunks between different blobs reads unreadable and still counts (full view)", async () => {
		await attach(base, "x\n", "report.txt", "base");
		await attach(h1, "y\n");
		// A diff that finds nothing between two different blobs (a parser
		// bug, a user's git config): never "nothing to review".
		const blind: ArtifactIo = { ...io, diff: async () => [] };
		const state = await read({ base, head: h1 }, [], { io: blind });
		const file = state.view.files.find((f) => f.artifact.path === "report.txt");
		expect(file?.artifact.unreadable).toBe(true);
		expect(file?.clusters.length).toBeGreaterThan(0);
		expect(file?.done).toBe(false);
		expect(state.view.progress.files).toMatchObject({ total: 1, done: 0 });
		expect(state.view.progress.clusters.total).toBeGreaterThan(0);
	});

	it("a pair with no change at all is listed but never counted as a file to review", async () => {
		await attach(base, "same\n", "same.txt", "base");
		await attach(h1, "same\n", "same.txt");
		await attach(h1, "a\nb\n");
		const state = await read({ base, head: h1 });
		const same = state.view.files.find((f) => f.artifact.path === "same.txt");
		expect(same?.clusters).toEqual([]);
		expect(same?.artifact.unreadable).toBe(false);
		expect(state.view.files).toHaveLength(2);
		expect(state.view.progress.files).toMatchObject({ total: 1, done: 0 });
		await mark(state, all(state));
		const after = await read({ base, head: h1 });
		// Every line marked: every file counted is done.
		expect(after.view.progress.files).toMatchObject({ total: 1, done: 1 });
	});

	it("an unreadable file still counts, never done (principle 2)", async () => {
		const v = await attach(h1, "a\nb\n");
		const broken: ArtifactIo = {
			...io,
			read: async (blob) => {
				if (blob === v.blob) throw new Error("missing blob");
				return io.read(blob);
			},
		};
		const gone = await read({ base, head: h1 }, [], { io: broken });
		expect(gone.view.progress.files).toMatchObject({ total: 1, done: 0 });
	});

	it("an unreadable file serves no lines and no blob (fail closed)", async () => {
		const v = await attach(h1, "a\nb\n");
		const broken: ArtifactIo = {
			...io,
			read: async (blob) => {
				if (blob === v.blob) throw new Error("missing blob");
				return io.read(blob);
			},
		};
		const state = await read({ base, head: h1 }, [], { io: broken });
		const [file] = state.view.files;
		expect(file?.artifact.unreadable).toBe(true);
		// Its one fail-closed cluster stands for the file: no hunks, context
		// or bytes are ever read through the Files routes.
		await expect(artifactHunks(state.snapshot, A0, io)).rejects.toThrow();
		await expect(
			artifactContext(state.snapshot, A0, 1, 2, io),
		).rejects.toThrow();
		expect(artifactSide(state.snapshot, A0, "new")).toBeNull();
		// The same pair, readable: its lines and its (text) side.
		const ok = await read({ base, head: h1 });
		const hunks = await artifactHunks(ok.snapshot, A0, io);
		expect(hunks.newLineCount).toBe(2);
		expect(hunks.hunks[0]?.lines.map((l) => [l.kind, l.text])).toEqual([
			["add", "a"],
			["add", "b"],
		]);
		expect(artifactSide(ok.snapshot, A0, "new")?.id).toBe(v.id);
		expect(artifactSide(ok.snapshot, A0, "old")).toBeNull();
		// A version the allow-list refuses now (it shrank): never served.
		const f = ok.snapshot.files[0];
		if (!f?.after) throw new Error("no after");
		f.after = { ...f.after, mediaType: "text/html" };
		expect(artifactSide(ok.snapshot, A0, "new")).toBeNull();
		expect(() => artifactSide(ok.snapshot, A0 + 9, "new")).toThrow(RangeError);
	});

	it("cuts clusters as Files does: whitespace-only runs and Markdown blocks", async () => {
		const before = "# Title\n\nOne para.\n\n  indented\n\nTwo para.\n";
		const after =
			"# Title\n\nOne para, edited.\n\nindented\n\nTwo para, edited.\n";
		await attach(base, before, "notes.md", "base");
		await attach(h1, after, "notes.md");
		const state = await read({ base, head: h1 });
		const file = state.view.files.find((f) => f.artifact.path === "notes.md");
		expect(file?.markdownBlocks).toBe(true);
		// Three changes, the re-indented one whitespace-only (Ignore
		// whitespace leaves it out), as a changed file's would be.
		expect(file?.clusters.length).toBe(3);
		expect(file?.clusters.filter((c) => c.whitespaceOnly)).toHaveLength(1);
		// Each piece's identity is by the attached path: an exact carry
		// finds the same change of another pair.
		const ids =
			state.snapshot.identities[(file?.index ?? -1) - ARTIFACT_INDEX_BASE] ??
			[];
		expect(ids).toHaveLength(3);
		expect(new Set(ids).size).toBe(3);
		expect(ids).not.toContain(file?.clusters[0]?.key);
	});

	it("shows an unplaced version under Other commits/<commit>/, the pair key apart", async () => {
		await attach(h1, "a\n");
		await attach(other, "x\n");
		const state = await read({ base, head: h1 });
		const paths = state.view.files.map((f) => f.path);
		expect(paths).toEqual([
			"report.txt",
			`Other commits/${other.slice(0, 7)}/report.txt`,
		]);
		expect(state.view.files[1]?.artifact.key).toBe(
			pairKey(null, state.view.files[1]?.artifact.after ?? null, "report.txt"),
		);
		expect(state.view.patchset).toBeNull();
	});

	it("never reads an image's bytes: one file-level change, or none when the same blob", async () => {
		const png = (s: string) =>
			new Uint8Array([
				0x89,
				0x50,
				0x4e,
				0x47,
				0x0d,
				0x0a,
				0x1a,
				0x0a,
				...bytes(s),
			]);
		const shot = (commit: string, content: string, side: "base" | "head") =>
			artifacts.attach({
				commit,
				side,
				path: "shot.png",
				content: png(content),
				mediaType: "image/png",
			});
		const b = await shot(base, "old", "base");
		const a = await shot(h1, "new", "head");
		const read1: string[] = [];
		const counting: ArtifactIo = {
			...io,
			read: (blob) => {
				read1.push(blob);
				return io.read(blob);
			},
		};
		const state = await read({ base, head: h1 }, [], { io: counting });
		const file = state.view.files.find((f) => f.artifact.path === "shot.png");
		expect(file?.binary).toBe(true);
		expect(file?.clusters.map((c) => c.kind)).toEqual(["file"]);
		expect(file?.artifact.unreadable).toBe(false);
		expect(read1).not.toContain(b.blob);
		expect(read1).not.toContain(a.blob);
		// The same image on both sides: nothing to review, nothing read.
		await shot(h1, "old", "head");
		read1.length = 0;
		const same = await read({ base, head: h1 }, [], { io: counting });
		const sameFile = same.view.files.find(
			(f) => f.artifact.path === "shot.png",
		);
		expect(sameFile?.clusters).toEqual([]);
		expect(read1).toEqual([]);
	});

	it("a version id repeated in another reviewer's ref makes every pair using it unreadable", async () => {
		const v = await attach(h1, "a\nb\n");
		await mark(
			await read({ base, head: h1 }),
			all(await read({ base, head: h1 })),
		);
		expect(lines(await read({ base, head: h1 }))).toMatchObject({
			reviewed: 2,
		});
		// Another reviewer's ref (hand-forged or synced) reuses dan's id, with
		// other bytes and a later time: dan never read these lines.
		const eve = new ArtifactStore(refs, REVIEW, "eve");
		const other = await eve.attach({
			commit: h1,
			side: "head",
			path: "decoy.txt",
			content: bytes("x\ny\nz\n"),
			mediaType: "text/plain",
		});
		const forged: ArtifactVersion = {
			...v,
			reviewer: "eve",
			blob: other.blob,
			size: other.size,
			at: new Date(Date.parse(v.at) + 60_000).toISOString(),
		};
		const both = [...(await artifacts.read()), forged];
		const state = await read({ base, head: h1 }, [], { versions: both });
		const files = state.view.files.filter(
			(f) => f.artifact.after?.id === v.id || f.artifact.before?.id === v.id,
		);
		expect(files.length).toBeGreaterThan(0);
		for (const f of files) {
			expect(f.artifact.unreadable).toBe(true);
			expect(f.done).toBe(false);
			expect(f.clusters.every((c) => c.state === "unreviewed")).toBe(true);
		}
		expect(state.view.progress.lines.reviewed).toBe(0);
		// And nothing using it can be marked.
		expect(() =>
			artifactWrite(state.snapshot, state.marks, all(state)),
		).toThrow(InvalidChangeError);
	});
});

describe("the since view (principle 9)", () => {
	let h3: string;
	beforeEach(async () => {
		h3 = await refs.commit(null, "head 3", [], "dan");
	});

	/**
	 * The since view from patch set `from` (its snapshot `old`, after
	 * `oldEarlier`) to `current` (after `earlier`), as the reviewer `dan`
	 * reads it.
	 */
	async function readSince(
		from: number,
		old: { base: string; head: string },
		current: { base: string; head: string },
		earlier: { base: string; head: string }[],
		oldEarlier: { base: string; head: string }[] = [],
	): Promise<ArtifactsState> {
		const versions = await artifacts.read();
		return artifactsState({
			resolved: resolveArtifacts(versions, earlier, current),
			versions,
			at: current,
			events: await refs.readEvents(progressRef(REVIEW, "dan")),
			io,
			since: { from, old: resolveArtifacts(versions, oldEarlier, old) },
		});
	}

	/** Writes `changes` under the marks id of the view `state` is. */
	const markOn = (
		state: ArtifactsState,
		changes: Parameters<typeof artifactWrite>[2],
	) =>
		svc.recordArtifactMarks(
			REVIEW,
			"dan",
			() => artifactWrite(state.snapshot, state.marks, changes),
			state.snapshot.marks,
		);

	const fileOf = (state: ArtifactsState, path: string, side = "head") =>
		state.view.files.find(
			(f) => f.artifact.path === path && f.artifact.since?.side === side,
		);

	it("since view diffs old-head artifacts against new-head artifacts", async () => {
		const b = await attach(base, "x\ny\n", "report.txt", "base");
		const v1 = await attach(h1, "a\nb\n");
		const v2 = await attach(h2, "a\nB\nc\n");
		const state = await readSince(1, { base, head: h1 }, { base, head: h2 }, [
			{ base, head: h1 },
		]);
		expect(state.view.since).toBe(1);
		const head = fileOf(state, "report.txt");
		expect(head?.artifact.before?.id).toBe(v1.id);
		expect(head?.artifact.after?.id).toBe(v2.id);
		expect(head?.artifact.since).toMatchObject({
			from: 1,
			side: "head",
			unchanged: false,
		});
		expect(head?.status).toBe("modified");
		// b → B and the added c: not the base's lines against the head's.
		expect(head?.deletions).toBe(1);
		expect(head?.additions).toBe(2);
		// The base side: the same version at both, listed as unchanged.
		const baseSide = fileOf(state, "report.txt", "base");
		expect(baseSide?.artifact.before?.id).toBe(b.id);
		expect(baseSide?.artifact.after?.id).toBe(b.id);
		expect(baseSide?.artifact.since?.unchanged).toBe(true);
		expect(baseSide?.clusters).toEqual([]);
		// Only the head's changed lines count, in the since view's own numbers.
		expect(lines(state)).toMatchObject({ total: 3, reviewed: 0 });
		// Its own snapshot id: never the full view's.
		const full = await read({ base, head: h2 }, [{ base, head: h1 }]);
		expect(state.snapshot.snapshot.revision).not.toBe(
			full.snapshot.snapshot.revision,
		);
	});

	it("no hunks between different blobs reads unreadable and still counts (since view)", async () => {
		await attach(base, "x\n", "report.txt", "base");
		await attach(h1, "a\n");
		await attach(h2, "b\n");
		const real = io;
		io = { ...real, diff: async () => [] };
		try {
			const state = await readSince(1, { base, head: h1 }, { base, head: h2 }, [
				{ base, head: h1 },
			]);
			const head = fileOf(state, "report.txt");
			expect(head?.artifact.since?.unchanged).toBe(false);
			expect(head?.artifact.unreadable).toBe(true);
			expect(head?.done).toBe(false);
			// The unchanged base side stays a listed, uncounted file.
			const baseSide = fileOf(state, "report.txt", "base");
			expect(baseSide?.artifact.since?.unchanged).toBe(true);
			expect(baseSide?.artifact.unreadable).toBe(false);
			expect(baseSide?.clusters).toEqual([]);
			expect(state.view.progress.files).toMatchObject({ total: 1, done: 0 });
		} finally {
			io = real;
		}
	});

	it("an unchanged side is listed but never counted as a file to review", async () => {
		await attach(base, "x\n", "report.txt", "base");
		await attach(h1, "a\n");
		await attach(h2, "b\n");
		const state = await readSince(1, { base, head: h1 }, { base, head: h2 }, [
			{ base, head: h1 },
		]);
		expect(fileOf(state, "report.txt", "base")?.artifact.since?.unchanged).toBe(
			true,
		);
		expect(state.view.progress.files).toMatchObject({ total: 1, done: 0 });
		await markOn(
			state,
			(fileOf(state, "report.txt")?.clusters ?? []).map((c) => ({
				key: c.key,
				state: "reviewed" as const,
			})),
		);
		const after = await readSince(1, { base, head: h1 }, { base, head: h2 }, [
			{ base, head: h1 },
		]);
		// Every line marked: every file counted is done.
		expect(after.view.progress.files).toMatchObject({
			total: 1,
			done: 1,
			reviewed: 1,
		});
	});

	it("a path unchanged between the two heads reads as unchanged, carry badge kept", async () => {
		const v1 = await attach(h1, "a\nb\n");
		const state = await readSince(1, { base, head: h1 }, { base, head: h2 }, [
			{ base, head: h1 },
		]);
		const file = fileOf(state, "report.txt");
		expect(file).toBeDefined();
		expect(file?.artifact.since?.unchanged).toBe(true);
		expect(file?.artifact.before?.id).toBe(v1.id);
		expect(file?.artifact.after?.id).toBe(v1.id);
		// Now it is carried from h1: "Possibly outdated" in the since view too.
		expect(file?.artifact.since?.new?.outdated).toMatchObject({
			fromCommit: h1,
		});
		expect(file?.artifact.since?.old?.outdated).toBeNull();
		expect(file?.clusters).toEqual([]);
		expect(lines(state)).toMatchObject({ total: 0 });
	});

	it("a path added since the earlier patch set reads as added", async () => {
		const v = await attach(h2, "new\nlines\n", "new.txt");
		const state = await readSince(1, { base, head: h1 }, { base, head: h2 }, [
			{ base, head: h1 },
		]);
		const file = fileOf(state, "new.txt");
		expect(file?.status).toBe("added");
		expect(file?.artifact.before).toBeNull();
		expect(file?.artifact.after?.id).toBe(v.id);
		expect(lines(state)).toMatchObject({ total: 2 });
	});

	it("since marks are kept apart from the full view's", async () => {
		await attach(h1, "a\nb\n");
		await attach(h2, "a\nB\n");
		// Added since patch set 1, and no base side: the same version pair
		// (nothing → it) in both views, kept apart all the same.
		await attach(h2, "n\n", "new.txt");
		const current = { base, head: h2 };
		const earlier = [{ base, head: h1 }];
		const since = await readSince(1, { base, head: h1 }, current, earlier);
		const added = fileOf(since, "new.txt");
		const fullFirst = await read(current, earlier);
		expect(added?.artifact.key).toBe(
			fullFirst.view.files.find((f) => f.artifact.path === "new.txt")?.artifact
				.key,
		);
		await markOn(since, [...all(since), ...all(since, "new.txt")]);
		const sinceAfter = await readSince(1, { base, head: h1 }, current, earlier);
		expect(lines(sinceAfter)).toMatchObject({ total: 3, reviewed: 3 });
		// Stored under the since view's own id.
		const events = await refs.readEvents(progressRef(REVIEW, "dan"));
		expect(events.at(-1)).toMatchObject({
			type: "line-marks",
			patchset: ARTIFACT_SINCE_MARKS,
		});
		// The full view: nothing reviewed, not even the shared pair.
		const full = await read(current, earlier);
		expect(lines(full).reviewed).toBe(0);
		// And the other way: the full view's marks never reach the since view.
		await markOn(full, [...all(full), ...all(full, "new.txt")]);
		expect(lines(await read(current, earlier)).reviewed).toBe(
			lines(full).total,
		);
		await markOn(sinceAfter, [
			...all(sinceAfter, "report.txt").map((c) => ({
				...c,
				state: "unreviewed" as const,
			})),
			...all(sinceAfter, "new.txt").map((c) => ({
				...c,
				state: "unreviewed" as const,
			})),
		]);
		expect(
			lines(await readSince(1, { base, head: h1 }, current, earlier)).reviewed,
		).toBe(0);
	});

	it("since marks carry to the same change of a newer version", async () => {
		await attach(h1, "a\nb\n");
		await attach(h2, "a\nB\n");
		const first = await readSince(1, { base, head: h1 }, { base, head: h2 }, [
			{ base, head: h1 },
		]);
		await markOn(first, all(first));
		// Patch set 3: the same content again, a new version.
		await attach(h3, "a\nB\n");
		const third = await readSince(1, { base, head: h1 }, { base, head: h3 }, [
			{ base, head: h1 },
			{ base, head: h2 },
		]);
		const [cluster] = fileOf(third, "report.txt")?.clusters ?? [];
		// Carried: inconclusive in the since view too.
		expect(cluster).toMatchObject({
			state: "unreviewed",
			inconclusiveLines: [[0, 2]],
		});
		expect(lines(third).reviewed).toBe(0);
		expect(third.view.inconclusive.lines).toBe(2);
	});

	it("a changed line does not carry into the since view", async () => {
		await attach(h1, "a\nb\n");
		await attach(h2, "a\nB\n");
		const first = await readSince(1, { base, head: h1 }, { base, head: h2 }, [
			{ base, head: h1 },
		]);
		await markOn(first, all(first));
		await attach(h3, "a\nC\n");
		const third = await readSince(1, { base, head: h1 }, { base, head: h3 }, [
			{ base, head: h1 },
			{ base, head: h2 },
		]);
		// b → C: the added C was never reviewed; the removed b was (carried:
		// inconclusive, not reviewed).
		expect(lines(third)).toMatchObject({ total: 2, reviewed: 0 });
		expect(third.view.inconclusive.lines).toBe(1);
	});

	it("hand-written since marks on an invented pair or the full view's id are ignored", async () => {
		const v1 = await attach(h1, "a\n");
		const v2 = await attach(h2, "b\n");
		const forged = (path: string, patchset = ARTIFACT_SINCE_MARKS) =>
			newEvent(
				"line-marks",
				"dan",
				{
					patchset,
					files: [{ path, marks: [{ state: "reviewed", new: [[1, 2]] }] }],
				},
				"human",
			);
		await refs.appendEvents(
			progressRef(REVIEW, "dan"),
			"forged",
			[
				forged(
					pairKey(
						v1,
						{ id: "01k0000000000000000000000z" } as ArtifactVersion,
						"report.txt",
					),
				),
				forged(pairKey(v2, v1, "report.txt")),
				// The right pair, but under the full view's id.
				forged(pairKey(v1, v2, "report.txt"), ARTIFACT_MARKS),
			],
			"dan",
		);
		const state = await readSince(1, { base, head: h1 }, { base, head: h2 }, [
			{ base, head: h1 },
		]);
		expect(lines(state)).toMatchObject({ total: 2, reviewed: 0 });
	});
});
