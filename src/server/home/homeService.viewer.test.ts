import { afterEach, describe, expect, it, vi } from "vitest";
import { homePr, release } from "../../../test/fake-gh/scenario";
import {
	createHomeFixture,
	type HomeFixture,
} from "../../../test/home-fixture";
import type { Person } from "../../shared/home.js";
import { VIEWER_TTL_MS, ViewerCache } from "../viewerCache.js";
import { type HomeConfig, HomeService } from "./homeService.js";

// CAR-462: Home's view answers from the known login while it is read
// again, and its repos are read side by side, a few at a time.

// Each fake gh call is a node process: give a loaded machine time.
vi.setConfig({ testTimeout: 30_000 });

const T0 = Date.parse("2026-12-07T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const octo: Person = { login: "Octo", avatarUrl: "a" };
const other: Person = { login: "Other", avatarUrl: "b" };

let fx: HomeFixture | undefined;
afterEach(async () => {
	if (fx) release(fx.path, "home:acme/api");
	await fx?.cleanup();
	fx = undefined;
});

/** A viewer read per answer given; `held()` makes the next one wait for `answer`. */
function viewerReads(clock: { now: number }) {
	let reads = 0;
	let hold: { promise: Promise<Person>; answer: (p: Person) => void } | null =
		null;
	const cache = new ViewerCache({
		now: () => clock.now,
		read: () => {
			reads++;
			return hold?.promise ?? Promise.resolve(octo);
		},
	});
	return {
		cache,
		reads: () => reads,
		held: () => {
			let answer: (p: Person) => void = () => {};
			const promise = new Promise<Person>((resolve) => {
				answer = resolve;
			});
			hold = { promise, answer };
		},
		answer: (p: Person) => {
			const h = hold;
			hold = null;
			h?.answer(p);
		},
	};
}

function service(
	clock: { now: number },
	opts: {
		repos?: string[];
		viewers?: ViewerCache;
		readsAtOnce?: number;
	} = {},
) {
	const config: HomeConfig = {
		views: [{ name: "My PRs", repos: opts.repos ?? ["acme/api"] }],
		refresh: { minutes: 2 },
	};
	return new HomeService({
		config: {
			read: async () => ({ config, problems: [] }),
			update: async () => config,
		},
		started: { list: async () => [] },
		now: () => clock.now,
		...(opts.viewers ? { viewers: opts.viewers } : {}),
		...(opts.readsAtOnce ? { readsAtOnce: opts.readsAtOnce } : {}),
	});
}

/** The repos of Home's list queries, one per repo read. */
const listReads = () =>
	[...(fx?.ghLog() ?? "").matchAll(/-f name=(\S+) -F withOpen=/g)].map(
		(m) => m[1],
	);
/** The logins of the teams queries (userLogins), in order. */
const teamQueries = () =>
	[...(fx?.ghLog() ?? "").matchAll(/userLogins: (\[[^\]]*\])/g)].map(
		(m) => m[1],
	);

const pr = (repo: string, number: number) =>
	homePr({
		repo,
		number,
		author: "Octo",
		updatedAt: iso(T0 - 60_000),
	});

describe("Home's viewer (CAR-462)", () => {
	it("the view answers from the known login while it's read again (held); a switched account shows once that read lands", async () => {
		const clock = { now: T0 };
		const v = viewerReads(clock);
		const home = service(clock, { viewers: v.cache });
		expect((await home.view()).viewer).toEqual(octo);

		clock.now += VIEWER_TTL_MS + 1;
		v.held();
		// Before CAR-462 this waited for the held read.
		const view = await home.view();
		expect(view.viewer).toEqual(octo);
		expect(view.viewerError).toBe(null);
		expect(v.reads()).toBe(2);

		v.answer(other);
		await v.cache.flushed();
		expect((await home.view()).viewer).toEqual(other);
		expect(v.reads()).toBe(2);
	});

	it("a first view, with no login known, waits for it", async () => {
		const clock = { now: T0 };
		const v = viewerReads(clock);
		const home = service(clock, { viewers: v.cache });
		v.held();
		let answered = false;
		const viewing = home.view().then((view) => {
			answered = true;
			return view;
		});
		await vi.waitFor(() => expect(v.reads()).toBe(1));
		expect(answered).toBe(false);
		v.answer(octo);
		expect((await viewing).viewer).toEqual(octo);
	});

	it("a repo's read sends its PR list while the known login's read again is held; its teams wait for that read", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: [pr("acme/api", 1)] } },
			viewerTeams: ["acme/backend"],
		});
		const clock = { now: T0 };
		const v = viewerReads(clock);
		const home = service(clock, { viewers: v.cache });
		expect((await home.repo("acme", "api")).rows).toHaveLength(1);
		expect(teamQueries()).toEqual(['["Octo"]']);

		// gh switched to Other; the known login (Octo) is out of date.
		clock.now += VIEWER_TTL_MS + 1;
		v.held();
		let answered = false;
		const refreshing = home.repo("acme", "api", { fresh: true }).then((r) => {
			answered = true;
			return r;
		});
		await vi.waitFor(() => expect(listReads()).toHaveLength(2));
		// No teams read for the unconfirmed login: Other's orgs never go
		// into Octo's list.
		expect(teamQueries()).toEqual(['["Octo"]']);
		expect(answered).toBe(false);
		v.answer(other);
		const answer = await refreshing;
		expect(answer.rows.map((r) => r.number)).toEqual([1]);
		expect(teamQueries()).toEqual(['["Octo"]', '["Other"]']);
	});

	it("a gate on a write in the viewer's name waits for the current login, never the last one known", async () => {
		const clock = { now: T0 };
		const v = viewerReads(clock);
		const home = service(clock, { viewers: v.cache });
		expect(await home.viewerLogin()).toBe("Octo");
		clock.now += VIEWER_TTL_MS + 1;
		v.held();
		// Reads take the known one at once.
		expect(await home.viewerLoginForRead()).toBe("Octo");
		let login: string | undefined;
		const gate = home.viewerLogin().then((l) => {
			login = l;
		});
		await vi.waitFor(() => expect(v.reads()).toBe(2));
		expect(login).toBeUndefined();
		v.answer(other);
		await gate;
		expect(login).toBe("Other");
	});
});

describe("Home's repo reads (CAR-462)", () => {
	const twoRepos = () =>
		createHomeFixture({
			repos: {
				"acme/api": { prs: [pr("acme/api", 1)] },
				"acme/web": { prs: [pr("acme/web", 2)] },
			},
			hold: ["home:acme/api"],
		});
	it("a second repo is read, and answers, while the first's read is held", async () => {
		fx = twoRepos();
		const clock = { now: T0 };
		const home = service(clock, { repos: ["acme/api", "acme/web"] });
		let apiAnswered = false;
		const api = home.repo("acme", "api", { whole: true }).then((r) => {
			apiAnswered = true;
			return r;
		});
		const web = await home.repo("acme", "web", { whole: true });
		expect(web.rows.map((r) => r.number)).toEqual([2]);
		expect(apiAnswered).toBe(false);
		release(fx.path, "home:acme/api");
		expect((await api).rows.map((r) => r.number)).toEqual([1]);
	});

	it("reads beyond the limit wait for a turn, in the order asked", async () => {
		fx = twoRepos();
		const clock = { now: T0 };
		const home = service(clock, {
			repos: ["acme/api", "acme/web"],
			readsAtOnce: 1,
		});
		const api = home.repo("acme", "api", { whole: true });
		const web = home.repo("acme", "web", { whole: true });
		await vi.waitFor(() => {
			expect(home.readQueue()).toEqual({ running: 1, waiting: 1 });
			expect(listReads()).toEqual(["api"]);
		});
		release(fx.path, "home:acme/api");
		expect((await api).rows.map((r) => r.number)).toEqual([1]);
		expect((await web).rows.map((r) => r.number)).toEqual([2]);
		expect(listReads()).toEqual(["api", "web"]);
	});

	it("a Refresh of seven repos keeps to six reads at once", async () => {
		const names = ["a", "b", "c", "d", "e", "f", "g"];
		fx = createHomeFixture({
			repos: Object.fromEntries(
				names.map((n, i) => [`acme/${n}`, { prs: [pr(`acme/${n}`, i + 1)] }]),
			),
			hold: ["home"],
		});
		const clock = { now: T0 };
		const home = service(clock, { repos: names.map((n) => `acme/${n}`) });
		const asks = names.map((n) => home.repo("acme", n, { fresh: true }));
		await vi.waitFor(() =>
			expect(home.readQueue()).toEqual({ running: 6, waiting: 1 }),
		);
		release(fx.path, "home");
		const answers = await Promise.all(asks);
		expect(answers.map((a) => a.rows.length)).toEqual(names.map(() => 1));
		expect(home.readQueue()).toEqual({ running: 0, waiting: 0 });
	});

	it("a Refresh or Retry goes before the timed reads waiting, within the limit; one joining a waiting read moves it to the front", async () => {
		fx = createHomeFixture({
			repos: Object.fromEntries(
				["api", "web", "console", "docs"].map((n, i) => [
					`acme/${n}`,
					{ prs: [pr(`acme/${n}`, i + 1)] },
				]),
			),
			hold: ["home:acme/api"],
		});
		const clock = { now: T0 };
		const home = service(clock, {
			repos: ["acme/api", "acme/web", "acme/console", "acme/docs"],
			readsAtOnce: 1,
		});
		const asks = [
			home.repo("acme", "api", { whole: true }),
			home.repo("acme", "web", { whole: true }),
			home.repo("acme", "console", { whole: true }),
		];
		await vi.waitFor(() =>
			expect(home.readQueue()).toEqual({ running: 1, waiting: 2 }),
		);
		// A Retry of console joins its waiting read: to the front.
		asks.push(home.repo("acme", "console", { fresh: true }));
		// A Refresh of docs: after console, before web.
		asks.push(home.repo("acme", "docs", { fresh: true }));
		await vi.waitFor(() =>
			expect(home.readQueue()).toEqual({ running: 1, waiting: 3 }),
		);
		// Still one at a time.
		expect(listReads()).toEqual(["api"]);
		release(fx.path, "home:acme/api");
		await Promise.all(asks);
		expect(listReads()).toEqual(["api", "console", "docs", "web"]);
	});
});
