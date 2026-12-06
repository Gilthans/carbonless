import type { ArtifactVersion } from "./store.js";

export interface Shown {
	version: ArtifactVersion;
	/** Set when carried from an earlier commit of this review. */
	outdated: { fromCommit: string; patchset: number } | null;
	/** Every version of this path and side, newest first (version picker). */
	versions: ArtifactVersion[];
}

export interface ArtifactRow {
	path: string;
	before: Shown | null;
	after: Shown | null;
}

export interface ResolvedArtifacts {
	rows: ArtifactRow[];
	/**
	 * Versions attached to a commit that is neither the current one nor an
	 * earlier head/base of their side: never shown, but never lost. Newest first.
	 */
	unplaced: ArtifactVersion[];
}

interface Snapshot {
	base: string;
	head: string;
}

const newestFirst = (a: ArtifactVersion, b: ArtifactVersion) =>
	a.at < b.at ? 1 : a.at > b.at ? -1 : a.id < b.id ? 1 : a.id > b.id ? -1 : 0;

/**
 * The carry rule: per side and path, the newest version attached to the exact
 * commit, else the newest attached to a commit this review saw as an earlier
 * head (or base), flagged outdated. Never git ancestry; pure, never drops a
 * version (all stay in `versions` or `unplaced`).
 */
export function resolveArtifacts(
	versions: ArtifactVersion[],
	earlier: Snapshot[],
	current: Snapshot,
): ResolvedArtifacts {
	const patchsets = {
		base: new Map<string, number>(),
		head: new Map<string, number>(),
	};
	earlier.forEach((s, i) => {
		for (const side of ["base", "head"] as const) {
			const c = s[side];
			if (!patchsets[side].has(c)) patchsets[side].set(c, i + 1);
		}
	});

	const groups = new Map<string, ArtifactVersion[]>();
	for (const v of versions) {
		const key = `${v.side}\0${v.path}`;
		const list = groups.get(key);
		if (list) list.push(v);
		else groups.set(key, [v]);
	}

	const shown = (side: "base" | "head", path: string): Shown | null => {
		const all = [...(groups.get(`${side}\0${path}`) ?? [])].sort(newestFirst);
		const exact = all.find((v) => v.commit === current[side]);
		if (exact) return { version: exact, outdated: null, versions: all };
		const carried = all.find((v) => patchsets[side].has(v.commit));
		if (!carried) return null;
		return {
			version: carried,
			outdated: {
				fromCommit: carried.commit,
				patchset: patchsets[side].get(carried.commit) as number,
			},
			versions: all,
		};
	};

	const paths = [...new Set(versions.map((v) => v.path))].sort();
	const rows: ArtifactRow[] = [];
	for (const path of paths) {
		const before = shown("base", path);
		const after = shown("head", path);
		if (before || after) rows.push({ path, before, after });
	}
	const unplaced = versions
		.filter(
			(v) => v.commit !== current[v.side] && !patchsets[v.side].has(v.commit),
		)
		.sort(newestFirst);
	return { rows, unplaced };
}
