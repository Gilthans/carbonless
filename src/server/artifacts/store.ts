import type { AgentIdentity } from "../../shared/agent.js";
import {
	ARTIFACT_LIMITS,
	type ArtifactOrigin,
	type ArtifactVersion,
	artifactContentMatches,
	githubBaseName,
	isArtifactMediaType,
	isArtifactPath,
	isGithubArtifactName,
	originKey,
} from "../../shared/artifacts.js";
import { isAssetId } from "../../shared/githubAssets.js";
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
	{ kind: "human" } | { kind: "ai"; agent: AgentIdentity };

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
 * review limit (an import, from GitHub, within its own, so it never
 * takes room from what the reviewer attached); a remove hides its version.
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
	let imported = 0;
	for (const e of sorted) {
		if (e.type === "artifact-removed") {
			live.delete(e.version);
			continue;
		}
		const f = files.get(`${e.id}/${e.path}`);
		if (!f || f.oid !== e.blob || f.size !== e.size) continue;
		if (e.size > ARTIFACT_LIMITS.fileBytes) continue;
		if (e.origin) {
			if (imported + e.size > ARTIFACT_LIMITS.importBytes) continue;
			imported += e.size;
		} else {
			if (total + e.size > ARTIFACT_LIMITS.reviewBytes) continue;
			total += e.size;
		}
		live.set(e.id, {
			id: e.id,
			attacher: e.by,
			reviewer,
			...agentName(e),
			...(e.origin ? { origin: e.origin } : {}),
			commit: e.commit,
			side: e.side,
			path: e.path,
			blob: e.blob,
			mediaType: e.mediaType,
			size: e.size,
			at: new Date(e.ts).toISOString(),
			// An import is on GitHub already; the rest isn't shared (no sync).
			shared: e.origin !== undefined,
		});
	}
	return inVersionOrder([...live.values()]);
}

/**
 * A GitHub artifact's imports are ordered by GitHub's version numbers, not
 * by when they were read: an older version read late (its image failed
 * before, CAR-623) is dated just under the next newer one, so it never
 * shows as the current one. Oldest first, as the events' order.
 */
function inVersionOrder(versions: ArtifactVersion[]): ArtifactVersion[] {
	const numbers = new Map<number, ArtifactVersion[]>();
	for (const v of versions) {
		if (!v.origin) continue;
		const list = numbers.get(v.origin.number);
		if (list) list.push(v);
		else numbers.set(v.origin.number, [v]);
	}
	const redated = new Map<string, string>();
	for (const list of numbers.values()) {
		list.sort((x, y) => (y.origin?.version ?? 0) - (x.origin?.version ?? 0));
		let under = Number.POSITIVE_INFINITY;
		for (const v of list) {
			const at = Math.min(Date.parse(v.at), under - 1);
			if (at !== Date.parse(v.at))
				redated.set(v.id, new Date(at).toISOString());
			under = at;
		}
	}
	if (redated.size === 0) return versions;
	return versions
		.map((v) => ({ ...v, at: redated.get(v.id) ?? v.at }))
		.sort((x, y) => x.at.localeCompare(y.at) || x.id.localeCompare(y.id));
}

/** Per artifact number: its highest imported version and that one's path. */
function newestImports(
	events: readonly CrbEvent[],
): Map<number, { version: number; path: string }> {
	const newest = new Map<number, { version: number; path: string }>();
	for (const e of events) {
		if (e.type !== "artifact-attached" || !e.origin) continue;
		const was = newest.get(e.origin.number);
		if (was && was.version > e.origin.version) continue;
		newest.set(e.origin.number, { version: e.origin.version, path: e.path });
	}
	return newest;
}

/**
 * The artifacts with a version left out for good that is newer than every
 * imported one (CAR-651): none of what is held is GitHub's current file.
 */
function behindGithub(events: readonly CrbEvent[]): Set<number> {
	const newest = newestImports(events);
	return new Set(
		events.flatMap((e) =>
			e.type === "artifact-left-out" &&
			e.version > (newest.get(e.number)?.version ?? 0)
				? [e.number]
				: [],
		),
	);
}

/** Thrown out of a build: write nothing. */
class Unchanged {}

/** The reviewer's sync links (ArtifactStore.links). */
export interface ArtifactLinks {
	/** Per path: its toggle and the GitHub name it syncs as. */
	paths: Map<string, { on: boolean; name: string }>;
	/** Per linked name (a head name or its base name): its number on GitHub. */
	numbers: Map<string, number>;
	/**
	 * Every name ever linked, on or off, with its base name: GitHub's
	 * artifacts of the viewer's by these names are the links' GitHub side,
	 * never imports.
	 */
	names: Set<string>;
	/**
	 * Per blob known to be a GitHub asset (CAR-623: uploaded, or imported
	 * from the viewer's own artifact): the asset ids, the latest last.
	 */
	assets: Map<string, string[]>;
}

function foldLinks(events: readonly CrbEvent[]): ArtifactLinks {
	const paths = new Map<string, { on: boolean; name: string }>();
	const numbers = new Map<string, number>();
	const names = new Set<string>();
	const assets = new Map<string, string[]>();
	const seen = new Set<string>();
	const sorted = events
		.filter(
			(e) =>
				e.type === "artifact-sync" ||
				e.type === "artifact-linked" ||
				e.type === "artifact-asset",
		)
		.filter((e) => !seen.has(e.id) && seen.add(e.id))
		.sort(byTime);
	for (const e of sorted) {
		if (e.type === "artifact-sync") {
			paths.set(e.path, { on: e.on, name: e.name });
			names.add(e.name);
			names.add(githubBaseName(e.name));
		} else if (e.type === "artifact-linked") {
			numbers.set(e.name, e.number);
		} else if (e.type === "artifact-asset") {
			const known = assets.get(e.blob) ?? [];
			assets.set(e.blob, [...known.filter((id) => id !== e.asset), e.asset]);
		}
	}
	return { paths, numbers, names, assets };
}

/** One version of a GitHub artifact to import (importVersions). */
export interface ImportItem {
	/** The path it shows at (githubArtifactPath). */
	path: string;
	content: Uint8Array;
	mediaType: string;
	/** A commit of this review's repository: the head when GitHub's isn't one. */
	commit: string;
	origin: ArtifactOrigin;
}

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
			// Imports have a room of their own (ARTIFACT_LIMITS.importBytes).
			const total = events
				.filter(
					(e): e is Attached => e.type === "artifact-attached" && !e.origin,
				)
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
	 * What this ref holds of GitHub's artifacts, removed versions too (a pull
	 * never brings one back): their keys (originKey), their bytes against
	 * ARTIFACT_LIMITS.importBytes, and each artifact's newest version time.
	 */
	async importState(): Promise<{
		keys: Set<string>;
		bytes: number;
		newestAt: Map<number, string>;
		/** Commits imports are pinned on only because GitHub named them (not head fallbacks). */
		claimedPins: Set<string>;
		/**
		 * Artifacts whose highest imported version is Markdown
		 * (`…/<name>.md`): they stay so (CAR-623). Not one `behind`: the
		 * version left out may be the image it is now (CAR-651).
		 */
		asMarkdown: Set<number>;
		/** Artifacts with a newer version left out for good (behindGithub). */
		behind: Set<number>;
	}> {
		const { events } = await this.store.readEventsAt(this.#ref);
		const keys = new Set<string>();
		const newestAt = new Map<number, string>();
		const claimedPins = new Set<string>();
		const behind = behindGithub(events);
		const asMarkdown = new Set(
			[...newestImports(events)].flatMap(([n, { path }]) =>
				path.endsWith(".md") && !behind.has(n) ? [n] : [],
			),
		);
		let bytes = 0;
		for (const e of events) {
			if (e.type !== "artifact-attached" || !e.origin) continue;
			if (keys.has(originKey(e.origin))) continue;
			keys.add(originKey(e.origin));
			if (e.origin.commit === e.commit) claimedPins.add(e.commit);
			bytes += e.size;
			const was = newestAt.get(e.origin.number);
			if (was === undefined || was < e.origin.at) {
				newestAt.set(e.origin.number, e.origin.at);
			}
		}
		return { keys, bytes, newestAt, claimedPins, asMarkdown, behind };
	}

	/**
	 * The ids of the imports that aren't the file GitHub's artifact is now
	 * (CAR-623): its highest imported version is at another path (an image
	 * artifact edited into text, or one with older text), or a newer version
	 * was left out for good (CAR-651). Removed versions count: removing the
	 * newer file doesn't make the older one current.
	 */
	async replacedImports(): Promise<Set<string>> {
		const { events } = await this.store.readEventsAt(this.#ref);
		const newest = newestImports(events);
		const behind = behindGithub(events);
		return new Set(
			events.flatMap((e) =>
				e.type === "artifact-attached" &&
				e.origin &&
				(behind.has(e.origin.number) ||
					newest.get(e.origin.number)?.path !== e.path)
					? [e.id]
					: [],
			),
		);
	}

	/**
	 * Imports versions of GitHub's PR artifacts as one commit, oldest first
	 * (each a new version of its path, as an attach is, with `origin`).
	 * Idempotent: a version whose (number, version) the ref already holds,
	 * or an earlier item of this call, is left out; the rest of the call is
	 * written. Each item is checked as an attach is (path, type, size, a
	 * commit the repository holds); one that isn't is returned in
	 * `refused` with why and nothing else is affected. Over the import
	 * limits (ARTIFACT_LIMITS.importBytes and importTotal) an item is
	 * refused too.
	 *
	 * `leftOut` is, per artifact number, the newest version the pull left out
	 * for good; with the refused ones, it is recorded in the same commit when
	 * the ref holds an older version of that artifact and none newer
	 * (`artifact-left-out`, CAR-651).
	 */
	async importVersions(
		items: readonly ImportItem[],
		leftOut: ReadonlyMap<number, number> = new Map(),
	): Promise<{
		added: ArtifactVersion[];
		refused: { item: ImportItem; reason: string }[];
	}> {
		const refused: { item: ImportItem; reason: string }[] = [];
		const checked: ImportItem[] = [];
		for (const item of items) {
			const problem = await this.#importProblem(item);
			if (problem) refused.push({ item, reason: problem });
			else checked.push(item);
		}
		if (checked.length === 0 && refused.length === 0 && leftOut.size === 0)
			return { added: [], refused };
		const blobs = new Map<ImportItem, string>();
		for (const item of checked) {
			blobs.set(
				item,
				(
					await runGit(this.store.repo, ["hash-object", "--stdin"], {
						input: item.content,
					})
				).trim(),
			);
		}
		let added: ArtifactVersion[] = [];
		try {
			added = await this.#write((events) => {
				const have = new Set<string>();
				let imported = 0;
				for (const e of events) {
					if (e.type !== "artifact-attached" || !e.origin) continue;
					if (have.has(originKey(e.origin))) continue;
					have.add(originKey(e.origin));
					imported += e.size;
				}
				const out: Attached[] = [];
				const files = new Map<string, Uint8Array>();
				const pins = new Map<string, string>();
				const versions: ArtifactVersion[] = [];
				let ts = stampAfter(events);
				for (const item of checked) {
					const key = originKey(item.origin);
					if (have.has(key)) continue;
					if (have.size >= ARTIFACT_LIMITS.importTotal) {
						refused.push({ item, reason: "Over the import version limit" });
						continue;
					}
					if (
						imported + item.content.byteLength >
						ARTIFACT_LIMITS.importBytes
					) {
						refused.push({ item, reason: "Over the import limit" });
						continue;
					}
					have.add(key);
					imported += item.content.byteLength;
					const event = newEvent(
						"artifact-attached",
						this.slug,
						{
							commit: item.commit,
							side: "head" as const,
							path: item.path,
							blob: blobs.get(item) ?? "",
							mediaType: item.mediaType,
							size: item.content.byteLength,
							origin: item.origin,
						},
						"auto",
						ts,
					) as Attached;
					// Each event a millisecond after the last: the order of versions.
					ts = event.ts + 1;
					out.push(event);
					files.set(`${event.id}/${item.path}`, item.content);
					pins.set(
						artifactPinRef(this.#reviewId, this.slug, item.commit),
						item.commit,
					);
					versions.push({
						id: event.id,
						attacher: "auto",
						origin: item.origin,
						reviewer: this.slug,
						commit: item.commit,
						side: "head",
						path: item.path,
						blob: event.blob,
						mediaType: item.mediaType,
						size: item.content.byteLength,
						at: new Date(event.ts).toISOString(),
						shared: true,
					});
				}
				const skipped = new Map(leftOut);
				for (const { item } of refused) {
					const { number, version } = item.origin;
					skipped.set(number, Math.max(version, skipped.get(number) ?? 0));
				}
				const newest = newestImports([...events, ...out]);
				const marks: CrbEvent[] = [];
				for (const [number, version] of skipped) {
					const held = newest.get(number);
					if (!held || version <= held.version) continue;
					const known = events.some(
						(e) =>
							e.type === "artifact-left-out" &&
							e.number === number &&
							e.version >= version,
					);
					if (known) continue;
					const event = newEvent(
						"artifact-left-out",
						this.slug,
						{ number, version },
						"auto",
						ts,
					);
					ts = event.ts + 1;
					marks.push(event);
				}
				if (out.length === 0 && marks.length === 0) throw new Unchanged();
				return {
					summary:
						out.length > 0
							? "crb: artifacts imported from GitHub"
							: "crb: artifact version left out",
					events: [...out, ...marks],
					files,
					pins,
					result: versions,
				};
			});
		} catch (error) {
			if (!(error instanceof Unchanged)) throw error;
		}
		return { added, refused };
	}

	/** Why an import item can't be written, or null (the checks of attach). */
	async #importProblem(item: ImportItem): Promise<string | null> {
		if (!isArtifactPath(item.path)) return "Name can't be a path";
		if (!isArtifactMediaType(item.mediaType)) return "Type not allowed";
		if (item.content.byteLength > ARTIFACT_LIMITS.fileBytes)
			return "Over 5 MiB";
		if (!artifactContentMatches(item.mediaType, item.content))
			return item.mediaType.startsWith("image/") ? "Not an image" : "Not text";
		if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(item.commit))
			return "No commit";
		const known = await runGit(this.store.repo, [
			"cat-file",
			"-e",
			`${item.commit}^{commit}`,
		]).then(
			() => true,
			() => false,
		);
		return known ? null : "Unknown commit";
	}

	/**
	 * The reviewer's sync links (CAR-613): each path's toggle (the latest
	 * `artifact-sync`) and the GitHub number each linked name has (the
	 * latest `artifact-linked`). Events out of order by time are folded by
	 * (ts, id), as versions are.
	 */
	async links(): Promise<ArtifactLinks> {
		const { events } = await this.store.readEventsAt(this.#ref);
		return foldLinks(events);
	}

	/**
	 * Turns the sync of `path` on or off (the reviewer's click): `name` is
	 * the GitHub name it syncs as, chosen when it was first turned on and
	 * kept after. Writes nothing when the path already stands so.
	 */
	async setSync(path: string, on: boolean, name: string): Promise<void> {
		if (!isArtifactPath(path))
			throw new ArtifactLimitError(
				`Unsafe artifact path: ${JSON.stringify(path)}`,
			);
		if (!isGithubArtifactName(name))
			throw new ArtifactLimitError(`Not a GitHub artifact name: ${name}`);
		try {
			await this.#write((events) => {
				const was = foldLinks(events).paths.get(path);
				if (was && was.on === on && was.name === name) throw new Unchanged();
				const event = newEvent(
					"artifact-sync",
					this.slug,
					{ path, on, name },
					"human",
					stampAfter(events),
				);
				return {
					summary: on ? "crb: artifact sync on" : "crb: artifact sync off",
					events: [event],
					files: new Map<string, Uint8Array>(),
					result: event,
				};
			});
		} catch (error) {
			if (!(error instanceof Unchanged)) throw error;
		}
	}

	/** Records `name`'s artifact number on GitHub; nothing when it is known already. */
	async link(name: string, number: number): Promise<void> {
		if (
			!isGithubArtifactName(name) ||
			!Number.isSafeInteger(number) ||
			number <= 0
		)
			throw new ArtifactLimitError(`Not a link: ${name} #${number}`);
		try {
			await this.#write((events) => {
				if (foldLinks(events).numbers.get(name) === number)
					throw new Unchanged();
				const event = newEvent(
					"artifact-linked",
					this.slug,
					{ name, number },
					"auto",
					stampAfter(events),
				);
				return {
					summary: "crb: artifact linked",
					events: [event],
					files: new Map<string, Uint8Array>(),
					result: event,
				};
			});
		} catch (error) {
			if (!(error instanceof Unchanged)) throw error;
		}
	}

	/** The ref this store writes: one per review and reviewer. */
	get ref(): string {
		return this.#ref;
	}

	/**
	 * Records that the blob `blob` is GitHub's asset `asset` (CAR-623);
	 * nothing when it says so already.
	 */
	async recordAsset(blob: string, asset: string): Promise<void> {
		if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(blob) || !isAssetId(asset))
			throw new ArtifactLimitError(`Not an upload: ${blob} ${asset}`);
		try {
			await this.#write((events) => {
				if (foldLinks(events).assets.get(blob)?.includes(asset)) {
					throw new Unchanged();
				}
				const event = newEvent(
					"artifact-asset",
					this.slug,
					{ blob, asset },
					"auto",
					stampAfter(events),
				);
				return {
					summary: "crb: artifact image uploaded",
					events: [event],
					files: new Map<string, Uint8Array>(),
					result: event,
				};
			});
		} catch (error) {
			if (!(error instanceof Unchanged)) throw error;
		}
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
	#write<T>(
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
