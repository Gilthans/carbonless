import type {
	ArtifactRow,
	ArtifactShown,
	ArtifactVersion,
} from "../../shared/artifacts.js";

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
	/**
	 * The viewer's own patch set number; null for one another reviewer
	 * pinned (nobody's number to show). Absent: its position, 1-based.
	 */
	patchset?: number | null;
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
		base: new Map<string, number | null>(),
		head: new Map<string, number | null>(),
	};
	earlier.forEach((s, i) => {
		for (const side of ["base", "head"] as const) {
			const c = s[side];
			if (!patchsets[side].has(c))
				patchsets[side].set(c, s.patchset === undefined ? i + 1 : s.patchset);
		}
	});

	const groups = new Map<string, ArtifactVersion[]>();
	for (const v of versions) {
		const key = `${v.side}\0${v.path}`;
		const list = groups.get(key);
		if (list) list.push(v);
		else groups.set(key, [v]);
	}

	const shown = (side: "base" | "head", path: string): ArtifactShown | null => {
		const all = [...(groups.get(`${side}\0${path}`) ?? [])].sort(newestFirst);
		const exact = all.find((v) => v.commit === current[side]);
		if (exact) return { version: exact, outdated: null, versions: all };
		const carried = all.find((v) => patchsets[side].has(v.commit));
		if (!carried) return null;
		return {
			version: carried,
			outdated: {
				fromCommit: carried.commit,
				patchset: patchsets[side].get(carried.commit) ?? null,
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
