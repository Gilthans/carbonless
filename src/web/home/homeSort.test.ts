import { describe, expect, it } from "vitest";
import type { HomeRow } from "../../shared/home";
import {
	ariaSort,
	DEFAULT_SORT,
	type HomeSort,
	loadSort,
	nextSort,
	primary,
	SORT_STORAGE_KEY,
	type SortKey,
	saveSort,
	sortRows,
} from "./homeSort";
import { ago, row } from "./testing";

const nums = (rows: HomeRow[]) => rows.map((r) => r.number);
const sorted = (rows: HomeRow[], sort: HomeSort) => nums(sortRows(rows, sort));
const asc = (key: SortKey): HomeSort => [{ key, reversed: false }];
const desc = (key: SortKey): HomeSort => [{ key, reversed: true }];
/** The sort after clicking these headers, in order, from nothing saved. */
const clicks = (...keys: SortKey[]) => keys.reduce(nextSort, DEFAULT_SORT);

class MemoryStorage {
	map = new Map<string, string>();
	getItem(k: string) {
		return this.map.get(k) ?? null;
	}
	setItem(k: string, v: string) {
		this.map.set(k, v);
	}
}
const store = (m: MemoryStorage) => m as unknown as Storage;

describe("sortRows", () => {
	it("by default (Updated), newest activity first: today's order", () => {
		const rows = [
			row({ number: 1, updatedAt: ago(30) }),
			row({ number: 2, updatedAt: ago(10) }),
			row({ number: 3, updatedAt: ago(20) }),
		];
		expect(sorted(rows, DEFAULT_SORT)).toEqual([2, 3, 1]);
		expect(sorted(rows, desc("updated"))).toEqual([1, 3, 2]);
	});

	it("Created: newest first, as GitHub lists; reversed oldest first; ties by Updated", () => {
		const rows = [
			row({ number: 1, createdAt: ago(300), updatedAt: ago(1) }),
			row({ number: 2, createdAt: ago(100), updatedAt: ago(9) }),
			row({ number: 3, createdAt: ago(100), updatedAt: ago(2) }),
			row({ number: 4, createdAt: ago(200) }),
		];
		expect(sorted(rows, asc("created"))).toEqual([3, 2, 4, 1]);
		// Ties stay newest activity first whichever way.
		expect(sorted(rows, desc("created"))).toEqual([1, 4, 3, 2]);
	});

	it("Created: a row without the date (an older answer) comes last either way", () => {
		const old = row({ number: 9 }) as Partial<HomeRow>;
		delete old.createdAt;
		const rows = [
			old as HomeRow,
			row({ number: 1, createdAt: ago(10) }),
			row({ number: 2, createdAt: ago(20) }),
		];
		expect(sorted(rows, asc("created"))).toEqual([1, 2, 9]);
		expect(sorted(rows, desc("created"))).toEqual([2, 1, 9]);
	});

	it("Repo: A→Z; Pull request: by title, any case", () => {
		const rows = [
			row({ number: 5, repo: "web" }),
			row({ number: 2, repo: "api", updatedAt: ago(1) }),
			row({ number: 1, repo: "api", updatedAt: ago(2) }),
		];
		expect(sorted(rows, asc("repo"))).toEqual([2, 1, 5]);
		expect(sorted(rows, desc("repo"))).toEqual([5, 2, 1]);
		const titled = [
			row({ number: 1, title: "zebra" }),
			row({ number: 2, title: "Apple" }),
			row({ number: 3, title: "banana" }),
		];
		expect(sorted(titled, asc("title"))).toEqual([2, 3, 1]);
		expect(sorted(titled, desc("title"))).toEqual([1, 3, 2]);
	});

	it("stable: Pull request, then Repo, gives each repo's rows sorted by title (owner, 2026-12-07)", () => {
		const rows = [
			row({ number: 1, repo: "web", title: "c", updatedAt: ago(1) }),
			row({ number: 2, repo: "api", title: "b", updatedAt: ago(2) }),
			row({ number: 3, repo: "web", title: "a", updatedAt: ago(3) }),
			row({ number: 4, repo: "api", title: "d", updatedAt: ago(4) }),
			row({ number: 5, repo: "api", title: "a", updatedAt: ago(5) }),
		];
		const sort = clicks("title", "repo");
		expect(sort).toEqual([
			{ key: "repo", reversed: false },
			{ key: "title", reversed: false },
			{ key: "updated", reversed: false },
		]);
		expect(sorted(rows, sort)).toEqual([5, 2, 4, 3, 1]);
		// Reversing the first key keeps the others: repos Z→A, titles A→Z.
		const flipped = nextSort(sort, "repo");
		expect(flipped[0]).toEqual({ key: "repo", reversed: true });
		expect(flipped.slice(1)).toEqual(sort.slice(1));
		expect(sorted(rows, flipped)).toEqual([3, 1, 5, 2, 4]);
		// Repo alone (no title key): each repo's rows by Updated.
		expect(sorted(rows, asc("repo"))).toEqual([2, 4, 5, 1, 3]);
	});
});

describe("nextSort and ariaSort", () => {
	it("a new column comes first in its own direction, the rest kept once each; the first again reverses", () => {
		expect(clicks("created")).toEqual([
			{ key: "created", reversed: false },
			{ key: "updated", reversed: false },
		]);
		expect(clicks("created", "created")[0]).toEqual({
			key: "created",
			reversed: true,
		});
		// A key clicked again later moves to the front, not twice in the list.
		expect(clicks("created", "repo", "created").map((l) => l.key)).toEqual([
			"created",
			"repo",
			"updated",
		]);
		expect(primary(clicks("title"))).toEqual({ key: "title", reversed: false });
		expect(ariaSort({ key: "updated", reversed: false })).toBe("descending");
		expect(ariaSort({ key: "updated", reversed: true })).toBe("ascending");
		expect(ariaSort({ key: "repo", reversed: false })).toBe("ascending");
	});
});

describe("loadSort and saveSort", () => {
	it("keep the whole list; nothing saved is the default", () => {
		const m = new MemoryStorage();
		expect(loadSort(store(m))).toEqual(DEFAULT_SORT);
		const sort = clicks("title", "repo");
		saveSort(sort, store(m));
		expect(loadSort(store(m))).toEqual(sort);
	});

	it("reads a save from before the list (one key) as a list of it", () => {
		const m = new MemoryStorage();
		m.setItem(SORT_STORAGE_KEY, '{"key":"title","reversed":true}');
		expect(loadSort(store(m))).toEqual([{ key: "title", reversed: true }]);
	});

	it("drops the keys no longer sortable (Status, Turn, Reviewed), unknown or repeated ones", () => {
		const m = new MemoryStorage();
		m.setItem(SORT_STORAGE_KEY, '{"key":"status","reversed":false}');
		expect(loadSort(store(m))).toEqual(DEFAULT_SORT);
		m.setItem(
			SORT_STORAGE_KEY,
			JSON.stringify([
				{ key: "turn", reversed: false },
				{ key: "repo", reversed: true },
				{ key: "coverage", reversed: false },
				{ key: "repo", reversed: false },
				{ key: "updated", reversed: false },
			]),
		);
		expect(loadSort(store(m))).toEqual([
			{ key: "repo", reversed: true },
			{ key: "updated", reversed: false },
		]);
	});

	it("a corrupt value falls back to the default", () => {
		const m = new MemoryStorage();
		for (const bad of [
			"{",
			"null",
			"[]",
			"[null, 3]",
			'{"key":"nope","reversed":false}',
			'{"key":"title","reversed":"yes"}',
			'{"key":"__proto__","reversed":true}',
		]) {
			m.setItem(SORT_STORAGE_KEY, bad);
			expect(loadSort(store(m)), bad).toEqual(DEFAULT_SORT);
		}
	});

	it("a storage that throws reads as the default and saves nothing, never throws", () => {
		const throwing = {
			getItem: () => {
				throw new Error("blocked");
			},
			setItem: () => {
				throw new Error("full");
			},
		} as unknown as Storage;
		expect(loadSort(throwing)).toEqual(DEFAULT_SORT);
		expect(() => saveSort(asc("repo"), throwing)).not.toThrow();
		expect(loadSort(undefined)).toEqual(DEFAULT_SORT);
	});
});
