import type { HomeRow } from "../../shared/home";
import { compareRows } from "../../shared/homeSections";

/**
 * Home's sort (CAR-453): one order for the whole page, every section's
 * rows sorted by it. A click on a column header makes that column the
 * first key, in its own first direction; the keys clicked before stay as
 * tie-breakers, the latest first, so the sort is stable (owner,
 * 2026-12-07: "if I sort by PR and then by repo, it should give me groups
 * of repos each sorted by PR"). A click on the first key reverses it and
 * keeps the rest. Only Repo, Pull request, Created and Updated sort ("It
 * doesn't make sense to sort by status, turn or reviewed"). Kept per
 * viewer in localStorage ("Sorting order should be remembered in local
 * storage").
 */
const SORT_KEYS = ["repo", "title", "created", "updated"] as const;
export type SortKey = (typeof SORT_KEYS)[number];

export interface SortLevel {
	key: SortKey;
	/** Against the column's first direction (FIRST). */
	reversed: boolean;
}

/** The keys, the first deciding; each at most once; never empty. */
export type HomeSort = readonly SortLevel[];

/** Nothing saved: today's order, the last activity newest first. */
export const DEFAULT_SORT: HomeSort = [{ key: "updated", reversed: false }];

/** The key the page is sorted by first: the header's arrow, the phone's chip. */
export const primary = (sort: HomeSort): SortLevel =>
	sort[0] ?? { key: "updated", reversed: false };

/**
 * Each column's first direction, as aria-sort names it: dates newest
 * first (Created so = GitHub's default list), names A→Z.
 */
const FIRST: Record<SortKey, "ascending" | "descending"> = {
	repo: "ascending",
	title: "ascending",
	created: "descending",
	updated: "descending",
};

export function ariaSort(level: SortLevel): "ascending" | "descending" {
	const first = FIRST[level.key];
	if (!level.reversed) return first;
	return first === "ascending" ? "descending" : "ascending";
}

/**
 * A click on `key`'s header: it becomes the first key in its own first
 * direction, the others kept after it in their order; already first, it
 * reverses, the rest kept.
 */
export function nextSort(sort: HomeSort, key: SortKey): HomeSort {
	const first = primary(sort);
	if (first.key === key) {
		return [{ key, reversed: !first.reversed }, ...sort.slice(1)];
	}
	return [{ key, reversed: false }, ...sort.filter((l) => l.key !== key)];
}

const ms = (iso: string | undefined) => {
	const t = Date.parse(iso ?? "");
	return Number.isFinite(t) ? t : null;
};
const text = (a: string, b: string) =>
	a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });

/**
 * `a` before `b` by one key in its first direction (negative), after it
 * (positive), or a tie (0). `dir` is -1 when reversed: a row without a
 * date (an older answer) stays last either way.
 */
function compareBy(key: SortKey, a: HomeRow, b: HomeRow, dir: 1 | -1): number {
	switch (key) {
		case "updated":
		case "created": {
			const field = key === "updated" ? "updatedAt" : "createdAt";
			const x = ms(a[field]);
			const y = ms(b[field]);
			if (x === null || y === null) {
				return (x === null ? 1 : 0) - (y === null ? 1 : 0);
			}
			// Newest first.
			return dir * (y - x);
		}
		case "repo":
			return dir * text(`${a.owner}/${a.repo}`, `${b.owner}/${b.repo}`);
		case "title":
			return dir * text(a.title, b.title);
	}
}

/**
 * `rows` in `sort`'s order (a new array): its keys in turn, then the last
 * activity, newest first, then repo and number (compareRows).
 */
export function sortRows(rows: readonly HomeRow[], sort: HomeSort): HomeRow[] {
	return [...rows].sort((a, b) => {
		for (const level of sort) {
			const d = compareBy(level.key, a, b, level.reversed ? -1 : 1);
			if (d) return d;
		}
		return compareRows(a, b);
	});
}

export const SORT_STORAGE_KEY = "crb.home.sort";

function storage(): Storage | undefined {
	try {
		return window.localStorage;
	} catch {
		return undefined;
	}
}

const isKey = (k: unknown): k is SortKey =>
	(SORT_KEYS as readonly unknown[]).includes(k);

/**
 * The saved sort: its known keys, each once (a column no longer sortable,
 * like Status, dropped); a save from before the list (one `{key,
 * reversed}`) read as a list of it. The default when none, unreadable or
 * nothing left.
 */
export function loadSort(store = storage()): HomeSort {
	try {
		const raw = store?.getItem(SORT_STORAGE_KEY);
		if (!raw) return DEFAULT_SORT;
		const v: unknown = JSON.parse(raw);
		const levels = Array.isArray(v) ? v : [v];
		const out: SortLevel[] = [];
		for (const l of levels) {
			if (!l || typeof l !== "object") continue;
			const { key, reversed } = l as Record<string, unknown>;
			if (!isKey(key) || typeof reversed !== "boolean") continue;
			if (out.some((o) => o.key === key)) continue;
			out.push({ key, reversed });
		}
		if (out.length > 0) return out;
	} catch {
		// Blocked or corrupt: the default.
	}
	return DEFAULT_SORT;
}

/** Keeps `sort` for the next visit; a blocked or full storage keeps nothing. */
export function saveSort(sort: HomeSort, store = storage()): void {
	try {
		store?.setItem(SORT_STORAGE_KEY, JSON.stringify(sort));
	} catch {
		// Not kept: this visit still sorts.
	}
}
