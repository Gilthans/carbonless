/*
 * PR presets (CAR-334): the marks a preset (or a gallery case) makes on a
 * patch set, in the full diff, as crb's state changes. Pure: no git, gh or
 * network. A mark names lines by their text (trimmed; `+ ` or `- ` first for
 * one side). A name that matches no line, or several, drops the mark: it is
 * never guessed or widened, so a bad mark only leaves lines unreviewed
 * (principle 2).
 */
import { type LineRanges, normalize, subtract, union } from "../lineRanges.js";
import { changeFor, marksOf } from "../pieces.js";
import type {
	ClusterView,
	FileView,
	ReviewView,
	StateChange,
} from "../types.js";

/**
 * A mark the reviewer makes on a patch set, in the full diff (the base branch as comparison base). Lines and clusters are named
 * by a line's text (trimmed); prefix it with `+ ` or `- ` to pick the side.
 * A name that matches no line, or more than one, drops the mark.
 */
export type Mark =
	/** The file header's "Mark remaining reviewed" (every file without `file`). */
	| { do: "review-remaining"; file?: string }
	/** The file header's cross-off of every unreviewed cluster. */
	| { do: "cross-remaining"; file?: string; reason?: string }
	/** A cluster's own box or ⊘: the cluster holding line `cluster`. */
	| {
			do: "review" | "cross-off" | "unreview";
			file: string;
			cluster: string;
			reason?: string;
	  }
	/**
	 * Some lines of their clusters, as a since-view piece's box does:
	 * ticked (reviewed), crossed off, or back to unreviewed; the clusters'
	 * other lines keep their marks.
	 */
	| { do: "tick" | "cross" | "untick"; file: string; lines: string[] };

const MARKS = [
	"review-remaining",
	"cross-remaining",
	"review",
	"cross-off",
	"unreview",
	"tick",
	"cross",
	"untick",
];

/** Why `path` can't be a file of a case, or null when it can. */
export function pathProblem(path: string): string | null {
	if (path === "" || path.startsWith("/") || path.includes("\\")) {
		return "must be a relative path with forward slashes";
	}
	// biome-ignore lint/suspicious/noControlCharactersInRegex: what it refuses
	if (/[\x00-\x1f\x7f]/.test(path)) return "must not have control characters";
	const parts = path.split("/");
	if (parts.some((p) => p === "" || p === "." || p === "..")) {
		return "must not have empty, . or .. parts";
	}
	if (parts[0] === ".git") return "must not be under .git";
	return null;
}

export function markProblems(where: string, mark: unknown): string[] {
	if (typeof mark !== "object" || mark === null) {
		return [`${where}: a mark must be an object`];
	}
	const m = mark as Record<string, unknown>;
	if (typeof m.do !== "string" || !MARKS.includes(m.do)) {
		return [`${where}: unknown mark "${String(m.do)}"`];
	}
	const out: string[] = [];
	const remaining = m.do === "review-remaining" || m.do === "cross-remaining";
	if (!remaining && typeof m.file !== "string") {
		out.push(`${where}: ${m.do} needs a file`);
	}
	if (m.file !== undefined && typeof m.file !== "string") {
		out.push(`${where}: file must be a path`);
	}
	if (["review", "cross-off", "unreview"].includes(m.do)) {
		if (typeof m.cluster !== "string") {
			out.push(`${where}: ${m.do} needs a cluster (a line's text)`);
		}
	}
	if (["tick", "cross", "untick"].includes(m.do)) {
		if (
			!Array.isArray(m.lines) ||
			m.lines.length === 0 ||
			m.lines.some((l) => typeof l !== "string")
		) {
			out.push(`${where}: ${m.do} needs lines (their text)`);
		}
	}
	return out;
}

// ---- marks as crb's state changes -----------------------------------------

/** What a mark comes to: its changes, or why it was dropped. */
export type Resolved = { changes: StateChange[] } | { dropped: string };

/** A line named in a mark, found: its cluster and its index there. */
export interface FoundLine {
	cluster: ClusterView;
	index: number;
}

function fileOf(view: ReviewView, path: string): FileView | string {
	return (
		view.files.find((f) => f.path === path) ?? `no file ${path} in the review`
	);
}

/**
 * The one line of `file` named `name` (its text, trimmed; `+ ` or `- `
 * first for that side only), or why there is none: no line matches, or
 * several do.
 */
export function findLine(file: FileView, name: string): FoundLine | string {
	const side = /^([+-]) /.exec(name)?.[1];
	const want = (side ? name.slice(2) : name).trim();
	const found: FoundLine[] = [];
	for (const cluster of file.clusters) {
		if (cluster.kind !== "lines") continue;
		if (side !== "+") {
			cluster.removed.forEach((l, i) => {
				if (l.trim() === want) found.push({ cluster, index: i });
			});
		}
		if (side !== "-") {
			cluster.added.forEach((l, i) => {
				if (l.trim() === want) {
					found.push({ cluster, index: cluster.removed.length + i });
				}
			});
		}
	}
	if (found.length === 1) return found[0] as FoundLine;
	const what = `"${name}" in ${file.path}`;
	if (found.length === 0) return `no changed line ${what}`;
	return `${found.length} changed lines match ${what}`;
}

/**
 * The state changes that make `mark` on `view`, as the page would send
 * them (FileDiff's file actions, pieces.ts for parts of clusters), or why
 * the mark is dropped. No changes when there is nothing to change (e.g.
 * nothing left unreviewed). A preset has no view settings, so
 * `review-remaining` marks as the page does with Ignore whitespace off:
 * every unreviewed cluster, whitespace-only ones too.
 */
export function resolveMark(view: ReviewView, mark: Mark): Resolved {
	switch (mark.do) {
		case "review-remaining":
		case "cross-remaining": {
			let files = view.files;
			if (mark.file !== undefined) {
				const f = fileOf(view, mark.file);
				if (typeof f === "string") return { dropped: f };
				files = [f];
			}
			const state = mark.do === "review-remaining" ? "reviewed" : "crossed-off";
			const reason =
				mark.do === "cross-remaining" && mark.reason
					? { reason: mark.reason }
					: {};
			return {
				changes: files.flatMap((f) =>
					f.clusters
						.filter((c) => c.state === "unreviewed")
						.map((c) => ({ key: c.key, state, ...reason })),
				),
			};
		}
		case "review":
		case "cross-off":
		case "unreview": {
			const f = fileOf(view, mark.file);
			if (typeof f === "string") return { dropped: f };
			const found = findLine(f, mark.cluster);
			if (typeof found === "string") return { dropped: found };
			const state =
				mark.do === "review"
					? "reviewed"
					: mark.do === "cross-off"
						? "crossed-off"
						: "unreviewed";
			return {
				changes: [
					{
						key: found.cluster.key,
						state,
						...(mark.do === "cross-off" && mark.reason
							? { reason: mark.reason }
							: {}),
					},
				],
			};
		}
		case "tick":
		case "cross":
		case "untick": {
			const file = fileOf(view, mark.file);
			if (typeof file === "string") return { dropped: file };
			const byCluster = new Map<string, { c: ClusterView; at: number[] }>();
			for (const name of mark.lines) {
				const found = findLine(file, name);
				if (typeof found === "string") return { dropped: found };
				const { cluster, index } = found;
				const entry = byCluster.get(cluster.key) ?? { c: cluster, at: [] };
				entry.at.push(index);
				byCluster.set(cluster.key, entry);
			}
			return {
				changes: [...byCluster.values()].map(({ c, at }) => {
					const piece: LineRanges = normalize(at.map((i) => [i, i + 1]));
					const { reviewed, crossed } = marksOf(c);
					if (mark.do === "tick") {
						return changeFor(
							c,
							union(reviewed, piece),
							subtract(crossed, piece),
						);
					}
					if (mark.do === "cross") {
						return changeFor(
							c,
							subtract(reviewed, piece),
							union(crossed, piece),
						);
					}
					return changeFor(
						c,
						subtract(reviewed, piece),
						subtract(crossed, piece),
					);
				}),
			};
		}
	}
}

/** A short line for the log: what a mark does. */
export function describeMark(mark: Mark): string {
	switch (mark.do) {
		case "review-remaining":
		case "cross-remaining":
			return `${mark.do} ${mark.file ?? "(every file)"}`;
		case "review":
		case "cross-off":
		case "unreview":
			return `${mark.do} ${mark.file}: the cluster of "${mark.cluster}"`;
		default:
			return `${mark.do} ${mark.file}: ${mark.lines.map((l) => `"${l}"`).join(", ")}`;
	}
}
