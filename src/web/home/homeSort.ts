import type { HomeRow } from "../../shared/home";
import { compareRows } from "../../shared/homeSections";

/**
 * Home's sort (CAR-453): one column for the whole page, every section's
 * rows ordered by it. A click on a column header sorts by it in its own
 * first direction; a click on the sorted one reverses it. Kept per viewer
 * in localStorage (owner, 2026-12-06: "Sorting order should be remembered
 * in local storage").
 */
const SORT_KEYS = [
	"repo",
	"title",
	"status",
	"turn",
	"coverage",
	"created",
	"updated",
] as const;
export type SortKey = (typeof SORT_KEYS)[number];

export interface HomeSort {
	key: SortKey;
	/** Against the column's first direction (FIRST). */
	reversed: boolean;
}

/** Nothing saved: today's order, the last activity newest first. */
export const DEFAULT_SORT: HomeSort = { key: "updated", reversed: false };

/**
 * Each column's first direction, as aria-sort names it: dates newest
 * first (Created so = GitHub's default list), names A→Z, Reviewed least
 * first, Status worst first, Turn the viewer's first.
 */
const FIRST: Record<SortKey, "ascending" | "descending"> = {
	repo: "ascending",
	title: "ascending",
	status: "descending",
	turn: "ascending",
	coverage: "ascending",
	created: "descending",
	updated: "descending",
};

export function ariaSort(sort: HomeSort): "ascending" | "descending" {
	const first = FIRST[sort.key];
	if (!sort.reversed) return first;
	return first === "ascending" ? "descending" : "ascending";
}

/** A click on `key`'s header: its first direction, or the other way round. */
export const nextSort = (sort: HomeSort, key: SortKey): HomeSort =>
	sort.key === key
		? { key, reversed: !sort.reversed }
		: { key, reversed: false };

const lower = (s: string) => s.toLowerCase();
const ms = (iso: string | undefined) => {
	const t = Date.parse(iso ?? "");
	return Number.isFinite(t) ? t : null;
};
const text = (a: string, b: string) =>
	a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });

/** Worse first: failing checks, changes requested, running, threads, then the rest. */
function badness(r: HomeRow): number[] {
	return [
		r.checks === "failing" ? 1 : 0,
		r.decision === "changes-requested" ? 1 : 0,
		r.checks === "running" ? 1 : 0,
		r.unresolvedThreads,
		// Neither passing nor approved reads worse than either, both best.
		-((r.checks === "passing" ? 1 : 0) + (r.decision === "approved" ? 1 : 0)),
	];
}

const byVector = (a: number[], b: number[]) => {
	for (let i = 0; i < a.length; i++) {
		const d = (a[i] ?? 0) - (b[i] ?? 0);
		if (d) return d;
	}
	return 0;
};

/** The reviewed fraction of its newest review; null with none counted. */
function fraction(r: HomeRow): number | null {
	const c = r.reviews[0]?.coverage;
	if (!c) return null;
	return c.total > 0 ? Math.min(1, c.done / c.total) : 1;
}

/** 0: the viewer holds it; 1: someone else; 2: no turn (closed, unknown). */
function turnOf(r: HomeRow, viewer: string): [number, string] {
	if (r.state !== "OPEN" || !r.attention) return [2, ""];
	const holders = r.attention.holders;
	// None (never, by the fold's invariant): the author, as the cell shows.
	const first = holders[0]?.login ?? r.author.login;
	const logins = holders.length ? holders.map((h) => h.login) : [first];
	const mine = logins.some((l) => lower(l) === lower(viewer));
	return [mine ? 0 : 1, lower(first)];
}

/**
 * `a` before `b` in `key`'s first direction (negative), after it
 * (positive), or a tie (0). `dir` is -1 when reversed: what must stay
 * last either way (a row with no review under Reviewed, no date) applies
 * it itself.
 */
function compareBy(
	key: SortKey,
	a: HomeRow,
	b: HomeRow,
	dir: 1 | -1,
	viewer: string,
): number {
	const last = <T>(x: T | null, y: T | null, cmp: (x: T, y: T) => number) =>
		x === null || y === null
			? (x === null ? 1 : 0) - (y === null ? 1 : 0)
			: dir * cmp(x, y);
	switch (key) {
		case "updated":
		case "created": {
			const field = key === "updated" ? "updatedAt" : "createdAt";
			// Newest first; a row without the date (an older answer) last.
			return last(ms(a[field]), ms(b[field]), (x, y) => y - x);
		}
		case "repo":
			return (
				dir *
				(text(`${a.owner}/${a.repo}`, `${b.owner}/${b.repo}`) ||
					a.number - b.number)
			);
		case "title":
			return dir * text(a.title, b.title);
		case "status":
			return dir * byVector(badness(b), badness(a));
		case "coverage":
			return last(fraction(a), fraction(b), (x, y) => x - y);
		case "turn": {
			const [ga, la] = turnOf(a, viewer);
			const [gb, lb] = turnOf(b, viewer);
			// No turn (closed, or its set still loading) stays last either
			// way: a row never jumps to the top while its set loads.
			if (ga === 2 || gb === 2) return (ga === 2 ? 1 : 0) - (gb === 2 ? 1 : 0);
			return dir * (ga - gb || text(la, lb));
		}
	}
}

/**
 * `rows` in `sort`'s order (a new array); ties by the last activity,
 * newest first, then repo and number (compareRows), whichever way.
 */
export function sortRows(
	rows: readonly HomeRow[],
	sort: HomeSort,
	viewer: string,
): HomeRow[] {
	const dir = sort.reversed ? -1 : 1;
	return [...rows].sort(
		(a, b) => compareBy(sort.key, a, b, dir, viewer) || compareRows(a, b),
	);
}

export const SORT_STORAGE_KEY = "crb.home.sort";

function storage(): Storage | undefined {
	try {
		return window.localStorage;
	} catch {
		return undefined;
	}
}

/** The saved sort; the default when none, unreadable or not one. */
export function loadSort(store = storage()): HomeSort {
	try {
		const raw = store?.getItem(SORT_STORAGE_KEY);
		if (!raw) return DEFAULT_SORT;
		const v = JSON.parse(raw) as Partial<HomeSort> | null;
		if (
			v &&
			typeof v === "object" &&
			(SORT_KEYS as readonly unknown[]).includes(v.key) &&
			typeof v.reversed === "boolean"
		) {
			return { key: v.key as SortKey, reversed: v.reversed };
		}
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
