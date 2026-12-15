/**
 * Test fixtures for the chapters model (model.test.ts and its property
 * and CPU tests): clusters, files, chapters and splits, invented.
 */
import type { FileHold, PageChapter, SplitPage } from "../../shared/chapters";
import { fileFlags } from "../../shared/progress";
import type { ClusterView, FileView } from "../../shared/types";

/** A line cluster: `removed` lines from `oldStart`, `added` from `newStart`. */
export function lines(
	key: string,
	oldStart: number,
	removed: number,
	newStart: number,
	added: number,
	extra: Partial<ClusterView> = {},
): ClusterView {
	return {
		key,
		kind: "lines",
		oldStart,
		oldCount: removed,
		newStart,
		newCount: added,
		removed: Array.from({ length: removed }, (_, i) => `old ${key} ${i}`),
		added: Array.from({ length: added }, (_, i) => `new ${key} ${i}`),
		lines: removed + added,
		state: "unreviewed",
		...extra,
	};
}

/** A file-level cluster (a rename, a mode change). */
export function fileLevel(
	key: string,
	extra: Partial<ClusterView> = {},
): ClusterView {
	return {
		key,
		kind: "file",
		label: "Renamed",
		oldStart: 0,
		oldCount: 0,
		newStart: 0,
		newCount: 0,
		removed: [],
		added: [],
		lines: 0,
		state: "unreviewed",
		...extra,
	};
}

export function file(
	index: number,
	path: string,
	clusters: ClusterView[],
): FileView {
	return {
		index,
		path,
		status: "modified",
		binary: false,
		submodule: false,
		additions: 0,
		deletions: 0,
		clusters,
		...fileFlags(clusters),
	};
}

/**
 * A chapter id from a short tag (lowercase ULID letters): the tag, padded
 * to 26 with "z" (never a tag's last letter here, so `ch1` and `ch10`
 * stay two ids).
 */
export const ID = (tag: string): string => tag.toLowerCase().padEnd(26, "z");

export function chapter(
	id: string,
	files: FileHold[],
	extra: Partial<PageChapter> = {},
): PageChapter {
	return {
		id,
		title: `Chapter ${id}`,
		intro: { text: "", by: "ai", patchset: 1 },
		files,
		...extra,
	};
}

export function split(chapters: PageChapter[]): SplitPage {
	return {
		revision: "r1",
		patchset: 1,
		by: "ai",
		madeOn: 1,
		at: 0,
		overview: { text: "", by: "ai", patchset: 1 },
		flow: [],
		chapters,
		corrections: 0,
	};
}
