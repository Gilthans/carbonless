import type {
	ArtifactClusterView,
	ArtifactFileView,
	ArtifactShown,
	ArtifactsResponse,
	ArtifactVersion,
} from "../../shared/artifacts";
import type { Progress } from "../../shared/types";

/** Test data for the Review Artifacts tab (CAR-438). */

export const BASE = "1".repeat(40);
export const HEAD = "2".repeat(40);
export const OLD_HEAD = "abc1234".padEnd(40, "0");

export function version(
	id: string,
	more: Partial<ArtifactVersion> = {},
): ArtifactVersion {
	return {
		id,
		attacher: "human",
		reviewer: "dana",
		commit: HEAD,
		side: "head",
		path: "perf/report.md",
		blob: `${id}`.padEnd(40, "b"),
		mediaType: "text/markdown",
		size: 20,
		at: "2026-12-01T10:00:00Z",
		shared: false,
		...more,
	};
}

export function cluster(
	key: string,
	more: Partial<ArtifactClusterView> = {},
): ArtifactClusterView {
	return {
		key,
		kind: "lines",
		oldStart: 1,
		oldCount: 1,
		newStart: 1,
		newCount: 2,
		removed: ["p95: 120ms"],
		added: ["p95: 80ms", "p99: 140ms"],
		lines: 3,
		state: "unreviewed",
		...more,
	};
}

export function shown(
	v: ArtifactVersion,
	more: Partial<ArtifactShown> = {},
): ArtifactShown {
	return { version: v, outdated: null, versions: [v], ...more };
}

export function file(
	index: number,
	path: string,
	before: ArtifactShown | null,
	after: ArtifactShown | null,
	clusters: ArtifactClusterView[],
	more: Partial<ArtifactFileView["artifact"]> = {},
): ArtifactFileView {
	const b = before?.version ?? null;
	const a = after?.version ?? null;
	const key = `${b?.id ?? "-"}..${a?.id ?? "-"}/${path}`;
	const done = clusters.every((c) => c.state !== "unreviewed");
	return {
		index,
		path: key,
		status: !b ? "added" : !a ? "deleted" : "modified",
		binary: clusters.some((c) => c.kind === "file"),
		submodule: false,
		additions: clusters.reduce((n, c) => n + c.added.length, 0),
		deletions: clusters.reduce((n, c) => n + c.removed.length, 0),
		clusters,
		done,
		reviewed: done && clusters.some((c) => c.state === "reviewed"),
		crossedOff: done && clusters.every((c) => c.state === "crossed-off"),
		artifact: {
			index,
			key,
			path,
			before: b,
			after: a,
			row: { path, before, after },
			unplaced: false,
			unreadable: false,
			carriedFrom: null,
			...more,
		},
	};
}

export function progress(lines: {
	total: number;
	reviewed: number;
	crossedOff?: number;
}): Progress {
	const counts = { crossedOff: 0, ...lines };
	return {
		clusters: { total: 2, reviewed: 1, crossedOff: 0 },
		lines: counts,
		files: { total: 2, reviewed: 0, crossedOff: 0, done: 0 },
	};
}

export function response(
	more: Partial<ArtifactsResponse> = {},
): ArtifactsResponse {
	return {
		revision: "rev1",
		since: null,
		files: [],
		progress: progress({ total: 0, reviewed: 0 }),
		inconclusive: { lines: 0, clusters: 0, files: 0 },
		unplaced: [],
		attacher: "octo",
		shared: false,
		writable: true,
		...more,
	};
}
