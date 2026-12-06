import { describe, expect, it } from "vitest";
import type { HomeRow } from "../../shared/home";
import {
	ariaSort,
	DEFAULT_SORT,
	type HomeSort,
	loadSort,
	nextSort,
	SORT_STORAGE_KEY,
	saveSort,
	sortRows,
} from "./homeSort";
import { ago, attention, holder, person, row } from "./testing";

const nums = (rows: HomeRow[]) => rows.map((r) => r.number);
const sorted = (rows: HomeRow[], sort: HomeSort, viewer = "dan") =>
	nums(sortRows(rows, sort, viewer));
const asc = (key: HomeSort["key"]): HomeSort => ({ key, reversed: false });
const desc = (key: HomeSort["key"]): HomeSort => ({ key, reversed: true });

const review = (done: number, total: number) => ({
	id: `r${done}`,
	label: "head",
	pinnedHead: null,
	coverage: { done, total, unit: "lines" as const },
	lastActedAt: ago(5),
	headMoved: false,
});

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

	it("Repo: A→Z, ties by number; Pull request: by title, any case", () => {
		const rows = [
			row({ number: 5, repo: "web" }),
			row({ number: 2, repo: "api" }),
			row({ number: 1, repo: "api" }),
		];
		expect(sorted(rows, asc("repo"))).toEqual([1, 2, 5]);
		expect(sorted(rows, desc("repo"))).toEqual([5, 2, 1]);
		const titled = [
			row({ number: 1, title: "zebra" }),
			row({ number: 2, title: "Apple" }),
			row({ number: 3, title: "banana" }),
		];
		expect(sorted(titled, asc("title"))).toEqual([2, 3, 1]);
		expect(sorted(titled, desc("title"))).toEqual([1, 3, 2]);
	});

	it("Reviewed: least reviewed first; rows with no counted review last either way", () => {
		const rows = [
			row({ number: 1, reviews: [review(9, 10)] }),
			row({ number: 2 }),
			row({ number: 3, reviews: [review(1, 10)] }),
			row({ number: 4, reviews: [{ ...review(0, 0), coverage: null }] }),
		];
		// The two without a count tie: the newer number first (compareRows).
		expect(sorted(rows, asc("coverage"))).toEqual([3, 1, 4, 2]);
		expect(sorted(rows, desc("coverage"))).toEqual([1, 3, 4, 2]);
	});

	it("Status: worst first: failing, changes requested, running, threads, then passing/approved", () => {
		const rows = [
			row({ number: 1, checks: "passing", decision: "approved" }),
			row({ number: 2, unresolvedThreads: 3 }),
			row({ number: 3, checks: "running" }),
			row({ number: 4, decision: "changes-requested" }),
			row({ number: 5, checks: "failing" }),
			row({ number: 6, unresolvedThreads: 1 }),
			row({ number: 7 }),
		];
		expect(sorted(rows, asc("status"))).toEqual([5, 4, 3, 2, 6, 7, 1]);
		expect(sorted(rows, desc("status"))).toEqual([1, 7, 6, 2, 3, 4, 5]);
	});

	it("Turn: rows the viewer holds first, then by the first holder's login; closed last", () => {
		const rows = [
			row({ number: 1, attention: attention([holder("zed")]) }),
			row({ number: 2, attention: attention([holder("Dan")]) }),
			row({ number: 3, attention: attention([holder("amy")]) }),
			row({ number: 4, state: "MERGED", attention: attention([]) }),
			// No holder: the author holds it (the cell shows them).
			row({ number: 5, author: person("dan"), attention: attention([]) }),
		];
		expect(sorted(rows, asc("turn"))).toEqual([5, 2, 3, 1, 4]);
		// Reversed: the rest flips (Dan's own two tie: the newer number
		// first); no turn (closed, or its set still loading) stays last.
		const loading = row({ number: 6 }) as Partial<HomeRow>;
		delete loading.attention;
		expect(sorted([...rows, loading as HomeRow], desc("turn"))).toEqual([
			1, 3, 5, 2, 6, 4,
		]);
	});
});

describe("nextSort and ariaSort", () => {
	it("a new column starts in its own direction; the same one reverses", () => {
		expect(nextSort(DEFAULT_SORT, "created")).toEqual(asc("created"));
		expect(nextSort(asc("created"), "created")).toEqual(desc("created"));
		expect(nextSort(desc("created"), "created")).toEqual(asc("created"));
		expect(nextSort(desc("created"), "repo")).toEqual(asc("repo"));
		expect(ariaSort(asc("updated"))).toBe("descending");
		expect(ariaSort(desc("updated"))).toBe("ascending");
		expect(ariaSort(asc("repo"))).toBe("ascending");
	});
});

describe("loadSort and saveSort", () => {
	it("keep the sort; nothing saved is the default", () => {
		const m = new MemoryStorage();
		expect(loadSort(store(m))).toEqual(DEFAULT_SORT);
		saveSort(desc("title"), store(m));
		expect(loadSort(store(m))).toEqual(desc("title"));
	});

	it("a corrupt or unknown value falls back to the default", () => {
		const m = new MemoryStorage();
		for (const bad of [
			"{",
			"null",
			"[]",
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
