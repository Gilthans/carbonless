import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { RepoHome } from "../../shared/home";
import type { SessionInfo } from "../../shared/types";
import { bindReview, sessionQuery } from "../api";
import { coverageOwedFor } from "./coverageOwed";
import { homeQuery, repoKey } from "./homeApi";

const REPO = "acme/widget";

/** A page bound to review r1 of acme/widget#7, with Home's repo read counted. */
function page() {
	bindReview("r1");
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
	});
	client.setQueryData(sessionQuery.queryKey, {
		pr: { owner: "Acme", repo: "Widget", number: 7, title: "", url: "" },
	} as SessionInfo);
	let reads = 0;
	let answer: ((fail?: boolean) => void) | undefined;
	const options = {
		queryKey: repoKey(REPO),
		queryFn: () =>
			new Promise<RepoHome>((resolve, reject) => {
				reads++;
				answer = (fail) =>
					fail
						? reject(new Error("crb unreachable"))
						: resolve({ rows: [] } as unknown as RepoHome);
			}),
	};
	const tracker = coverageOwedFor(client);
	const flush = () => new Promise((r) => setTimeout(r, 0));
	return {
		client,
		tracker,
		options,
		reads: () => reads,
		/** Answers the read out (`fail`: with an error). */
		answer: async (fail = false) => {
			answer?.(fail);
			await flush();
		},
		flush,
	};
}

/** Home on screen: the repo's query observed. */
function mountHome(p: ReturnType<typeof page>) {
	const observer = new QueryObserver(p.client, p.options);
	return observer.subscribe(() => {});
}

describe("coverageOwedFor (CAR-409)", () => {
	it("a mark on its way owes the PR's coverage, by review id, until a read after it lands", async () => {
		const p = page();
		expect(p.tracker.get()).toBeNull();
		p.tracker.saving(true);
		expect(p.tracker.get()).toEqual({
			repo: REPO,
			number: 7,
			reviewId: "r1",
			state: "loading",
		});
		const stop = mountHome(p);
		await p.flush();
		// Home's first read, asked while the save is out: its answer is old.
		expect(p.reads()).toBe(1);
		await p.answer();
		expect(p.tracker.get()).not.toBeNull();
		p.tracker.landed();
		p.tracker.saving(false);
		await p.flush();
		// The landing reads the repo again at once (Home is on screen).
		expect(p.reads()).toBe(2);
		expect(p.tracker.get()).not.toBeNull();
		await p.answer();
		expect(p.tracker.get()).toBeNull();
		stop();
	});

	it("a read asked before the landing that answers after it never settles it", async () => {
		const p = page();
		p.tracker.saving(true);
		const stop = mountHome(p);
		await p.flush();
		expect(p.reads()).toBe(1);
		p.tracker.landed();
		p.tracker.saving(false);
		await p.flush();
		// A first read (no rows yet) is joined, not cancelled: its answer,
		// asked before the landing, is old.
		expect(p.reads()).toBe(1);
		await p.answer();
		expect(p.tracker.get()).not.toBeNull();
		// It asks again at once, and that answer settles it.
		expect(p.reads()).toBe(2);
		await p.answer();
		expect(p.tracker.get()).toBeNull();
		stop();
	});

	it("rows shown: the landing drops a read out since before it and asks again", async () => {
		const p = page();
		p.client.setQueryData(repoKey(REPO), { rows: [] } as unknown as RepoHome);
		void p.client.invalidateQueries({
			queryKey: repoKey(REPO),
			refetchType: "none",
		});
		p.tracker.saving(true);
		const stop = mountHome(p);
		await p.flush();
		expect(p.reads()).toBe(1);
		p.tracker.landed();
		p.tracker.saving(false);
		await p.flush();
		expect(p.reads()).toBe(2);
		await p.answer();
		expect(p.tracker.get()).toBeNull();
		stop();
	});

	it("with Home not on screen, a landing reads nothing (one read once Home mounts)", async () => {
		const p = page();
		// Home seen earlier in the page: its rows are in the cache.
		p.client.setQueryData(repoKey(REPO), { rows: [] } as unknown as RepoHome);
		p.client.setQueryData(homeQuery.queryKey, {} as never);
		for (let i = 0; i < 5; i++) {
			p.tracker.saving(true);
			p.tracker.landed();
			p.tracker.saving(false);
		}
		await p.flush();
		expect(p.reads()).toBe(0);
		expect(p.tracker.get()).not.toBeNull();
		// The rows and the view are stale: Home reads them as it mounts.
		expect(p.client.getQueryState(repoKey(REPO))?.isInvalidated).toBe(true);
		expect(p.client.getQueryState(homeQuery.queryKey)?.isInvalidated).toBe(
			true,
		);
		const stop = mountHome(p);
		await p.flush();
		expect(p.reads()).toBe(1);
		await p.answer();
		expect(p.tracker.get()).toBeNull();
		stop();
	});

	it("a row's own update (setQueryData) never settles it", async () => {
		const p = page();
		p.tracker.saving(true);
		p.tracker.landed();
		p.tracker.saving(false);
		p.client.setQueryData(repoKey(REPO), { rows: [] } as unknown as RepoHome);
		expect(p.tracker.get()).not.toBeNull();
	});

	it("off a review page (no session), nothing is owed", () => {
		const p = page();
		p.client.removeQueries({ queryKey: sessionQuery.queryKey });
		p.tracker.saving(true);
		p.tracker.landed();
		expect(p.tracker.get()).toBeNull();
	});
	it("Home's read after the landing failing shows as unread, never loading; asked again it loads, and its answer settles it", async () => {
		const p = page();
		p.tracker.saving(true);
		const stop = mountHome(p);
		await p.flush();
		await p.answer();
		p.tracker.landed();
		p.tracker.saving(false);
		await p.flush();
		expect(p.reads()).toBe(2);
		expect(p.tracker.get()?.state).toBe("loading");
		await p.answer(true);
		expect(p.tracker.get()?.state).toBe("unread");
		void p.client.refetchQueries({ queryKey: repoKey(REPO) });
		await p.flush();
		expect(p.reads()).toBe(3);
		expect(p.tracker.get()?.state).toBe("loading");
		await p.answer();
		expect(p.tracker.get()).toBeNull();
		stop();
	});

	it("a read asked before the landing that fails isn't the answer: still loading", async () => {
		const p = page();
		p.tracker.saving(true);
		const stop = mountHome(p);
		await p.flush();
		await p.answer(true);
		expect(p.tracker.get()?.state).toBe("loading");
		stop();
	});

	it("a save that keeps failing shows as unsaved, until it lands", () => {
		const p = page();
		p.tracker.saving(true);
		expect(p.tracker.get()?.state).toBe("loading");
		p.tracker.saving(true, true);
		expect(p.tracker.get()?.state).toBe("unsaved");
		p.tracker.landed();
		p.tracker.saving(false, false);
		expect(p.tracker.get()?.state).toBe("loading");
	});
});
