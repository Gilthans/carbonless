import type { AgentIdentity } from "../../shared/agent.js";
import {
	ARTIFACT_LIMITS,
	type ArtifactVersion,
	isArtifactMediaType,
	isArtifactPath,
} from "../../shared/artifacts.js";
import { stampAfter } from "../agent/store.js";
import { runGit } from "../git.js";
import {
	type ArtifactEvent,
	type CrbEvent,
	isLowerUlid,
	isSlug,
	newEvent,
} from "../review/events.js";
import type { RefStore } from "../review/refStore.js";

/**
 * The files attached to a review (CAR-438), as events in
 * `refs/crb/reviews/<id>/reviewers/<reviewer>/artifacts` of the cache clone.
 * Unlike every other crb ref, its commits carry a tree: the bytes of a
 * version are the blob at `<version-id>/<path>`, which keeps them
 * reachable (and fetchable) and stores an unchanged file once. See
 * docs/superpowers/specs/2026-12-04-review-artifacts-design.md.
 */

export const artifactsRef = (reviewId: string, slug: string): string =>
	`refs/crb/reviews/${reviewId}/reviewers/${slug}/artifacts`;

/**
 * Pins `commit` (a PR commit an artifact is attached to) so it outlives a
 * force-push and gc, as a patch set's pins do (storage doc, "Ref layout").
 */
export const artifactPinRef = (
	reviewId: string,
	slug: string,
	commit: string,
): string =>
	`refs/crb/reviews/${reviewId}/reviewers/${slug}/artifact-pins/${commit}`;

/** A path, type, size or commit the store refuses (the app answers 400). */
export class ArtifactLimitError extends Error {}

/** A version id the ref never held (the app answers 404). */
export class UnknownArtifactVersionError extends Error {
	constructor(readonly version: string) {
		super(`Unknown artifact version: ${version}`);
	}
}

/** Who writes: the reviewer, or their agent (named, as every ai event). */
export type ArtifactAuthor =
	| { kind: "human" }
	| { kind: "ai"; agent: AgentIdentity };

const human: ArtifactAuthor = { kind: "human" };
const agentOf = (by: ArtifactAuthor) =>
	by.kind === "ai" ? { agent: by.agent } : {};

/** An agent's attach names the agent (its identity's name). */
const agentName = (e: { by: string; agent?: { name: string } }) =>
	e.by === "ai" && e.agent ? { agent: e.agent.name } : {};

type Attached = Extract<ArtifactEvent, { type: "artifact-attached" }>;

const isArtifactEvent = (e: CrbEvent): e is ArtifactEvent =>
	e.type === "artifact-attached" || e.type === "artifact-removed";

const byTime = (a: CrbEvent, b: CrbEvent) =>
	a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** `<path>` → blob OID and size of every file in the tree of `tip`. */
async function treeFiles(
	repo: string,
	tip: string,
): Promise<Map<string, { oid: string; size: number }>> {
	const out = await runGit(repo, [
		"ls-tree",
		"-r",
		"-l",
		"-z",
		"--full-tree",
		tip,
	]);
	const files = new Map<string, { oid: string; size: number }>();
	for (const rec of out.split("\0")) {
		const m = /^\d+ blob ([0-9a-f]+) +(\d+)\t([\s\S]+)$/.exec(rec);
		if (m?.[1] && m[2] && m[3])
			files.set(m[3], { oid: m[1], size: Number(m[2]) });
	}
	return files;
}

/**
 * The versions the events and tree hold, oldest first: events deduplicated
 * by id and sorted by (ts, id). An attach is dropped unless its tree holds
 * the very blob it names at `<id>/<path>`, at the size it says and within
 * the per-file limit, and unless it keeps the review's total within the
 * review limit; a remove hides its version.
 */
function fold(
	events: readonly CrbEvent[],
	files: ReadonlyMap<string, { oid: string; size: number }>,
	reviewer: string,
): ArtifactVersion[] {
	const seen = new Set<string>();
	const sorted = events
		.filter(isArtifactEvent)
		.filter((e) => !seen.has(e.id) && seen.add(e.id))
		.sort(byTime);
	const live = new Map<string, ArtifactVersion>();
	let total = 0;
	for (const e of sorted) {
		if (e.type === "artifact-removed") {
			live.delete(e.version);
			continue;
		}
		const f = files.get(`${e.id}/${e.path}`);
		if (!f || f.oid !== e.blob || f.size !== e.size) continue;
		if (e.size > ARTIFACT_LIMITS.fileBytes) continue;
		if (total + e.size > ARTIFACT_LIMITS.reviewBytes) continue;
		total += e.size;
		live.set(e.id, {
			id: e.id,
			attacher: e.by,
			reviewer,
			...agentName(e),
			commit: e.commit,
			side: e.side,
			path: e.path,
			blob: e.blob,
			mediaType: e.mediaType,
			size: e.size,
			at: new Date(e.ts).toISOString(),
			shared: false,
		});
	}
	return [...live.values()];
}

/** Thrown out of a build: write nothing. */
class Unchanged {}

export class ArtifactStore {
	readonly #ref: string;
	readonly #reviewId: string;
	#writes: Promise<unknown> = Promise.resolve();

	/**
	 * Once its writes queued so far, and any queued meanwhile, have ended
	 * (crb's shutdown waits for them: CAR-601).
	 */
	async settled(): Promise<void> {
		let writes: Promise<unknown>;
		do {
			writes = this.#writes;
			await writes;
		} while (writes !== this.#writes);
	}

	constructor(
		private readonly store: RefStore,
		reviewId: string,
		private readonly slug: string,
	) {
		// The id is a ref path segment: anything else could leave the review's refs.
		if (!isLowerUlid(reviewId))
			throw new Error(`Invalid review id: ${reviewId}`);
		if (!isSlug(slug)) throw new Error(`Invalid reviewer slug: ${slug}`);
		this.#reviewId = reviewId;
		this.#ref = artifactsRef(reviewId, slug);
	}

	/** The live versions, oldest first. */
	async read(): Promise<ArtifactVersion[]> {
		const { tip, events } = await this.store.readEventsAt(this.#ref);
		if (!tip) return [];
		return fold(events, await treeFiles(this.store.repo, tip), this.slug);
	}

	/**
	 * Attaches a file as a new version (an earlier one of the same path
	 * stays). Refuses (ArtifactLimitError) an unsafe path, a type outside
	 * the allow-list, a file or review over its limit, or a commit the
	 * repository doesn't hold.
	 */
	async attach(
		input: {
			commit: string;
			side: "base" | "head";
			path: string;
			content: Uint8Array;
			mediaType: string;
		},
		by: ArtifactAuthor = human,
	): Promise<ArtifactVersion> {
		const { commit, side, path, content, mediaType } = input;
		if (!isArtifactPath(path))
			throw new ArtifactLimitError(
				`Unsafe artifact path: ${JSON.stringify(path)}`,
			);
		if (!isArtifactMediaType(mediaType))
			throw new ArtifactLimitError(`Media type not allowed: ${mediaType}`);
		if (side !== "base" && side !== "head")
			throw new ArtifactLimitError(
				`Side must be base or head: ${String(side)}`,
			);
		if (content.byteLength > ARTIFACT_LIMITS.fileBytes)
			throw new ArtifactLimitError(
				`${content.byteLength} bytes; the limit is ${ARTIFACT_LIMITS.fileBytes} per file`,
			);
		if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit))
			throw new ArtifactLimitError(`Not a commit id: ${commit}`);
		await runGit(this.store.repo, [
			"cat-file",
			"-e",
			`${commit}^{commit}`,
		]).catch(() => {
			throw new ArtifactLimitError(`Unknown commit: ${commit}`);
		});
		const blob = (
			await runGit(this.store.repo, ["hash-object", "--stdin"], {
				input: content,
			})
		).trim();
		return this.#write((events) => {
			const total = events
				.filter((e): e is Attached => e.type === "artifact-attached")
				.reduce((n, e) => n + e.size, 0);
			if (total + content.byteLength > ARTIFACT_LIMITS.reviewBytes)
				throw new ArtifactLimitError(
					`${total + content.byteLength} bytes in all; the limit is ${ARTIFACT_LIMITS.reviewBytes} per review`,
				);
			const event = newEvent(
				"artifact-attached",
				this.slug,
				{
					commit,
					side,
					path,
					blob,
					mediaType,
					size: content.byteLength,
					...agentOf(by),
				},
				by.kind,
				stampAfter(events),
			) as Attached;
			return {
				summary: "crb: artifact attached",
				events: [event],
				files: new Map([[`${event.id}/${path}`, content]]),
				// Written with the attach: the commit stays reachable.
				pins: new Map([
					[artifactPinRef(this.#reviewId, this.slug, commit), commit],
				]),
				result: event,
			};
		}).then((event) => ({
			id: event.id,
			attacher: event.by,
			reviewer: this.slug,
			...agentName(event),
			commit,
			side,
			path,
			blob,
			mediaType,
			size: content.byteLength,
			at: new Date(event.ts).toISOString(),
			shared: false,
		}));
	}

	/**
	 * Hides a version; the event stays in history. UnknownArtifactVersionError
	 * for an id never attached; one already removed writes nothing.
	 */
	async remove(versionId: string, by: ArtifactAuthor = human): Promise<void> {
		if (!isLowerUlid(versionId))
			throw new UnknownArtifactVersionError(versionId);
		try {
			await this.#write((events) => {
				const mine = events.filter(isArtifactEvent);
				if (
					!mine.some(
						(e) => e.type === "artifact-attached" && e.id === versionId,
					)
				)
					throw new UnknownArtifactVersionError(versionId);
				const removed = mine.some(
					(e) => e.type === "artifact-removed" && e.version === versionId,
				);
				if (removed) throw new Unchanged();
				const event = newEvent(
					"artifact-removed",
					this.slug,
					{ version: versionId, ...agentOf(by) },
					by.kind,
					stampAfter(events),
				) as ArtifactEvent & { type: "artifact-removed" };
				return {
					summary: "crb: artifact removed",
					events: [event],
					// No new file: the tree stays as it was.
					files: new Map<string, Uint8Array>(),
					result: event,
				};
			});
		} catch (error) {
			if (!(error instanceof Unchanged)) throw error;
		}
	}

	/** One write at a time in this process; on a moved ref each try builds again. */
	#write<T extends ArtifactEvent>(
		build: (events: CrbEvent[]) => {
			summary: string;
			events: CrbEvent[];
			files?: ReadonlyMap<string, Uint8Array>;
			pins?: ReadonlyMap<string, string>;
			result: T;
		},
	): Promise<T> {
		const run = async () => {
			let result: T | undefined;
			await this.store.appendBuilt(this.#ref, this.slug, (events) => {
				const { result: r, ...commit } = build(events);
				result = r;
				return commit;
			});
			if (!result) throw new Error("appendBuilt landed nothing built");
			return result;
		};
		const next = this.#writes.then(run);
		this.#writes = next.catch(() => {});
		return next;
	}
}
