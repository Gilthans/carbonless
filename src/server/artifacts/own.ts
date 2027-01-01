/**
 * What of a PR's GitHub artifacts is the viewer's own synced files' side
 * (CAR-613), as a pull leaves it out: shared by an open review's pull and
 * by a preset's, made before its review is open.
 */
import {
	type ArtifactVersion,
	githubBaseName,
} from "../../shared/artifacts.js";
import {
	githubImageBody,
	isGithubImageType,
} from "../../shared/githubAssets.js";
import type { PullIo } from "./github.js";
import type { ArtifactLinks, ArtifactStore } from "./store.js";
import { syncHash } from "./syncHash.js";

/** The syncHash of a version's text, by its blob. */
export type HashOf = (blob: string) => Promise<string>;

/** `syncHash` of the blobs `read` gives, each read once (a blob never changes). */
export function syncHashes(read: (oid: string) => Promise<Uint8Array>): HashOf {
	const known = new Map<string, Promise<string>>();
	return (oid) => {
		let hash = known.get(oid);
		if (!hash) {
			hash = read(oid).then((bytes) =>
				syncHash(new TextDecoder().decode(bytes)),
			);
			// A failed read is tried again next time.
			hash.catch(() => known.delete(oid));
			known.set(oid, hash);
		}
		return hash;
	};
}

/**
 * The texts (syncHash) of the viewer's own versions of the paths they
 * synced: GitHub's versions of their linked artifacts with one of these are
 * their own pushes. An image's text is the one image it was pushed as
 * (CAR-623), under its name or its base name.
 */
export async function ownSyncHashes(
	links: Pick<ArtifactLinks, "paths"> & Partial<ArtifactLinks>,
	versions: readonly ArtifactVersion[],
	viewer: string,
	hashOf: HashOf,
): Promise<Set<string>> {
	const out = new Set<string>();
	for (const v of versions) {
		if (v.origin || v.reviewer !== viewer) continue;
		const link = links.paths.get(v.path);
		if (!link) continue;
		if (!isGithubImageType(v.mediaType)) {
			out.add(await hashOf(v.blob));
			continue;
		}
		for (const asset of links.assets?.get(v.blob) ?? []) {
			for (const name of [link.name, githubBaseName(link.name)]) {
				out.add(syncHash(githubImageBody(name, asset)));
			}
		}
	}
	return out;
}

/** What the viewer's toggles push is theirs, never imported (PullIo.own). */
export const ownOnGithub =
	(
		store: ArtifactStore,
		viewer: string,
		hashOf: HashOf,
	): NonNullable<PullIo["own"]> =>
	async () => {
		const links = await store.links();
		return {
			names: links.names,
			numbers: new Set(links.numbers.values()),
			hashes: await ownSyncHashes(links, await store.read(), viewer, hashOf),
		};
	};
