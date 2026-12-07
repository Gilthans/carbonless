import type { HomeRow, Person } from "../../shared/home";

/**
 * Home's quick filters (CAR-453): an author (My PRs is the viewer) and
 * drafts or not, combined. Never kept: a filter remembered across visits
 * would hide PRs on the next one without a word.
 */
export interface HomeFilters {
	/** Only this login's PRs (any case); null (or ""): everyone's. */
	author: string | null;
	/** "draft": drafts only; "ready": non-drafts only; null: both. */
	draft: "draft" | "ready" | null;
}

export const NO_FILTERS: HomeFilters = { author: null, draft: null };

export const filtering = (f: HomeFilters) => !!f.author || f.draft !== null;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export const isAuthor = (f: HomeFilters, login: string) =>
	!!f.author && same(f.author, login);

/**
 * The rows that pass every filter set, in their order. An author of ""
 * (a viewer whose login couldn't be read) is no filter: never one that
 * hides every row.
 */
export function filterRows(
	rows: readonly HomeRow[],
	f: HomeFilters,
): HomeRow[] {
	return rows.filter(
		(r) =>
			(!f.author || same(r.author.login, f.author)) &&
			(f.draft === null || r.draft === (f.draft === "draft")),
	);
}

/**
 * The authors of `rows`, once each (any case), the viewer first, then by
 * login; those whose login contains `query` (any case; plain text, never
 * a pattern).
 */
export function authorsOf(
	rows: Iterable<HomeRow>,
	viewer: string,
	query = "",
): Person[] {
	const by = new Map<string, Person>();
	for (const r of rows) {
		const key = r.author.login.toLowerCase();
		if (!by.has(key)) by.set(key, r.author);
	}
	const q = query.trim().toLowerCase();
	return [...by.values()]
		.filter((p) => p.login.toLowerCase().includes(q))
		.sort(
			(a, b) =>
				Number(same(b.login, viewer)) - Number(same(a.login, viewer)) ||
				a.login.localeCompare(b.login, undefined, { sensitivity: "base" }),
		);
}
