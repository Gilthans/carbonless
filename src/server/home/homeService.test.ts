import { afterEach, describe, expect, it, vi } from "vitest";
import {
	bumpHomePr,
	homePr,
	letThrough,
	release,
} from "../../../test/fake-gh/scenario";
import {
	createHomeFixture,
	type HomeFixture,
} from "../../../test/home-fixture";
import type { HomeView, RepoHome, SectionId } from "../../shared/home.js";
import { composeSections } from "../../shared/homeSections.js";
import { Activity, currentActivity, runIn } from "../activity.js";
import { clonePath } from "../clone.js";
import { inBackgroundNow } from "../git.js";
import { Compactions } from "../review/compact.js";
import { VIEWER_TTL_MS, ViewerCache } from "../viewerCache.js";
import type { StartedReview } from "./facts.js";
import {
	configAccess,
	detailsStale,
	FRESH_MS,
	type HomeConfig,
	HomeService,
	KEEP_MS,
	staleDetailsMs,
} from "./homeService.js";
import { InboxStore } from "./inbox.js";
import { DETAILS_MAX_AGE_MS } from "./prFacts.js";

// Each fake gh call is a node process: give a loaded machine time.
vi.setConfig({ testTimeout: 30_000 });

const T0 = Date.parse("2026-10-29T12:00:00Z");
const H = 3_600_000;
const DAY = 24 * H;
const iso = (ms: number) => new Date(ms).toISOString();

let fx: HomeFixture | undefined;
afterEach(async () => {
	await fx?.cleanup();
	fx = undefined;
});

function memoryConfig(repos: string[], minutes = 2) {
	let config: HomeConfig = {
		views: [{ name: "My PRs", repos }],
		refresh: { minutes },
	};
	const writes: HomeConfig[] = [];
	return {
		writes,
		access: {
			read: async () => ({ config, problems: [] as string[] }),
			update: async (change: (c: HomeConfig) => HomeConfig) => {
				config = change(config);
				writes.push(config);
				return config;
			},
		},
	};
}

function service(
	opts: {
		repos?: string[];
		started?: StartedReview[];
		clock?: { now: number };
		minutes?: number;
	} = {},
) {
	const clock = opts.clock ?? { now: T0 };
	const config = memoryConfig(opts.repos ?? ["acme/api"], opts.minutes);
	const started = { list: async () => opts.started ?? [] };
	const home = new HomeService({
		config: config.access,
		started,
		now: () => clock.now,
	});
	return { home, clock, config };
}

type Loaded = HomeView & {
	repos: RepoHome[];
	sections: ReturnType<typeof composeSections>;
};

/**
 * Home as the page builds it: the view, then each view repo's rows
 * (`fresh`: read from GitHub now, as the Refresh button asks), composed.
 */
async function load(
	home: HomeService,
	opts: { fresh?: boolean } = {},
): Promise<Loaded> {
	const view = await home.view();
	const repos = await Promise.all(
		view.view.repos.map(async (name) => {
			const [owner = "", repo = ""] = name.split("/");
			// As the page does: a first read still landing is asked again.
			let answer = await home.repo(owner, repo, opts);
			while (answer.complete === false || answer.refreshing) {
				answer = await home.repo(
					owner,
					repo,
					answer.refreshing
						? { whole: true, wait: true }
						: { seen: answer.progress },
				);
			}
			return answer;
		}),
	);
	return {
		...view,
		repos,
		sections: composeSections(repos.flatMap((r) => r.rows)),
	};
}
const refresh = (home: HomeService) => load(home, { fresh: true });
const repoOf = (view: Loaded, name: string) =>
	view.repos.find((r) => r.repo === name);
/** The fake gh's calls of Home's list query, one per repo read. */
const listReads = (log: string) =>
	[...log.matchAll(/-f name=(\S+) -F withOpen=/g)].map((m) => m[1]);

const ids = (view: { sections: Loaded["sections"] }, id: SectionId) =>
	view.sections.find((s) => s.id === id)?.rows.map((r) => r.number);
const row = (view: { sections: Loaded["sections"] }, n: number) =>
	view.sections.flatMap((s) => s.rows).find((r) => r.number === n);

const scenarioPrs = () => [
	homePr({
		repo: "acme/api",
		number: 1,
		author: "Octo",
		// Bob holds its turn: it stays in Mine (CAR-47).
		requested: ["bob"],
		updatedAt: iso(T0 - 1 * H),
	}),
	homePr({
		repo: "acme/api",
		number: 2,
		author: "alice",
		requested: ["octo"],
		updatedAt: iso(T0 - 2 * H),
	}),
	homePr({
		repo: "acme/api",
		number: 3,
		author: "alice",
		created: iso(T0 - 9 * DAY),
		updatedAt: iso(T0 - 3 * H),
	}),
	homePr({
		repo: "acme/api",
		number: 4,
		author: "alice",
		requested: ["bob"],
		updatedAt: iso(T0 - 4 * H),
	}),
	homePr({
		repo: "acme/api",
		number: 5,
		author: "alice",
		state: "MERGED",
		closedAt: iso(T0 - DAY),
	}),
	homePr({
		repo: "acme/api",
		number: 6,
		author: "alice",
		state: "CLOSED",
		closedAt: iso(T0 - 2 * DAY),
	}),
	homePr({
		repo: "acme/api",
		number: 7,
		author: "alice",
		state: "MERGED",
		closedAt: iso(T0 - 4 * DAY),
	}),
	homePr({
		repo: "acme/api",
		number: 8,
		author: "alice",
		requested: ["acme/backend"],
		updatedAt: iso(T0 - 5 * H),
	}),
	homePr({
		repo: "acme/api",
		number: 9,
		author: "bob",
		updatedAt: iso(T0 - 0.5 * H),
	}),
];

describe("HomeService", () => {
	it("builds all six sections in order, newest activity first", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: scenarioPrs() } },
			viewerTeams: ["acme/backend"],
		});
		const { home } = service();
		const view = await refresh(home);
		expect(view.viewer).toEqual({
			login: "Octo",
			avatarUrl: "https://avatars.example/Octo",
		});
		expect(view.view).toEqual({ name: "My PRs", repos: ["acme/api"] });
		expect(view.sections.map((s) => s.id)).toEqual([
			"turn",
			"mine",
			"reviewing",
			"grabs",
			"other",
			"closed",
		]);
		// Requested of the viewer: theirs to act on (CAR-47).
		expect(ids(view, "turn")).toEqual([2]);
		expect(ids(view, "mine")).toEqual([1]);
		expect(ids(view, "reviewing")).toEqual([]);
		// Asked only of the viewer's team, nobody reviewed: up for grabs.
		expect(ids(view, "grabs")).toEqual([9, 3, 8]);
		expect(ids(view, "other")).toEqual([4]);
		expect(ids(view, "closed")).toEqual([5, 6]);
		expect(view.repos).toEqual([
			expect.objectContaining({
				repo: "acme/api",
				refreshedAt: iso(T0),
				error: null,
				failures: 0,
			}),
		]);
		expect(view.refreshMinutes).toBe(2);
		expect(view.viewerError).toBe(null);
		expect(row(view, 2)?.section).toBe("turn");
		expect(row(view, 5)).toMatchObject({
			state: "MERGED",
			attention: { holders: [] },
		});
		expect(row(view, 2)).toMatchObject({
			attention: {
				holders: [
					{
						login: "octo",
						kind: "requested",
						reason: "review requested by alice",
					},
				],
				author: "alice",
			},
			reviews: [],
			hidden: null,
			woke: null,
		});
		expect(row(view, 2)?.people.octo?.login).toBe("Octo");
		expect(row(view, 2)?.reviewers).toEqual(["octo"]);
		expect(row(view, 8)?.reviewers).toEqual(["acme/backend"]);
		expect(row(view, 8)?.people["acme/backend"]?.login).toBe("acme/backend");
		expect(row(view, 3)?.reviewers).toEqual([]);
		// When it was opened: GitHub's createdAt (CAR-453).
		expect(row(view, 3)?.createdAt).toBe(iso(T0 - 9 * DAY));
	});

	it("an open PR whose set holds the viewer is in Your turn, whatever its role", async () => {
		fx = createHomeFixture({
			repos: {
				"acme/api": {
					prs: [
						// The viewer's own PR, changes requested: theirs.
						homePr({
							repo: "acme/api",
							number: 1,
							author: "Octo",
							requestEvents: [{ who: "bob", by: "Octo", at: iso(T0 - 3 * H) }],
							reviews: [
								{
									login: "bob",
									state: "CHANGES_REQUESTED",
									at: iso(T0 - 2 * H),
								},
							],
						}),
						// Requested of the viewer by the author.
						homePr({
							repo: "acme/api",
							number: 2,
							author: "alice",
							requested: ["octo"],
							requestEvents: [{ who: "octo", by: "alice", at: iso(T0 - H) }],
							updatedAt: iso(T0 - H),
						}),
						// The viewer reviewed, handing back: alice's, not theirs.
						homePr({
							repo: "acme/api",
							number: 3,
							author: "alice",
							reviews: [{ login: "Octo", state: "APPROVED", at: iso(T0 - H) }],
						}),
					],
				},
			},
		});
		const view = await refresh(service().home);
		expect(ids(view, "turn")).toEqual([2, 1]);
		expect(ids(view, "reviewing")).toEqual([3]);
		expect(row(view, 1)?.attention.holders).toEqual([
			{
				login: "Octo",
				kind: "changes-requested",
				reason: "changes requested by bob",
				since: iso(T0 - 2 * H),
			},
		]);
		expect(row(view, 2)?.attention.holders).toEqual([
			{
				login: "octo",
				kind: "requested",
				reason: "review requested by alice",
				since: iso(T0 - H),
			},
		]);
		// Every holder and reviewer has an avatar.
		expect(row(view, 1)?.people.bob?.login).toBe("bob");
		expect(row(view, 3)?.people.alice?.login).toBe("alice");
	});

	it("a team request that includes the viewer stays in Up for grabs", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: scenarioPrs() } },
			viewerTeams: ["acme/backend"],
		});
		const view = await refresh(service().home);
		expect(row(view, 8)).toMatchObject({
			section: "grabs",
			attention: {
				holders: [{ login: "acme/backend", kind: "requested", team: true }],
			},
		});
		expect(ids(view, "turn")).not.toContain(8);
	});

	it("closed rows have no holders", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
		const view = await refresh(service().home);
		for (const n of [5, 6]) {
			expect(row(view, n)?.attention).toMatchObject({ holders: [] });
		}
		expect(row(view, 5)?.attention.state).toBe("MERGED");
	});

	it("attentionOf answers from fresh facts, else reads the PR (caching it once Home read the repo)", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
		const { home, clock } = service();
		const details = () =>
			fx
				?.ghLog()
				.split("\n")
				.filter((l) => /r0: repository/.test(l)).length ?? 0;
		// A repo Home never read: read each time, no state made for it.
		expect((await home.attentionOf("acme", "api", 4)).holders).toEqual([
			expect.objectContaining({ login: "bob", kind: "requested" }),
		]);
		await home.attentionOf("acme", "api", 4);
		expect(details()).toBe(2);
		expect(home.cachedRepos()).toEqual([]);
		// Read in full: from its facts, no read.
		await refresh(home);
		const after = details();
		await home.attentionOf("acme", "api", 4);
		expect(details()).toBe(after);
		// Older than DETAILS_MAX_AGE_MS: read again, then cached.
		clock.now += 3 * H;
		await home.attentionOf("acme", "api", 4);
		expect(details()).toBe(after + 1);
		await home.attentionOf("acme", "api", 4);
		expect(details()).toBe(after + 1);
		// refreshPr reads now, whatever the cache.
		await home.refreshPr("acme", "api", 4);
		expect(details()).toBe(after + 2);
		await expect(home.attentionOf("acme", "api", 404)).rejects.toThrow(
			/not found|could not resolve/i,
		);
	});

	describe("attentionSoon (the review page's chip, CAR-463)", () => {
		const details = () =>
			fx
				?.ghLog()
				.split("\n")
				.filter((l) => /r0: repository/.test(l)).length ?? 0;
		/** GitHub now: carol, not bob, is asked to review #4. */
		const carolAsked = () =>
			fx?.scenario({
				repos: {
					"acme/api": {
						prs: scenarioPrs().map((p) =>
							p.number === 4
								? homePr({
										repo: "acme/api",
										number: 4,
										author: "alice",
										requested: ["carol"],
										updatedAt: iso(T0 - H),
									})
								: p,
						),
					},
				},
			});
		const logins = (a: { holders: { login: string }[] }) =>
			a.holders.map((h) => h.login);

		it("answers from Home's old facts while their read is held; attentionOf waits for it, then both answer fresh", async () => {
			fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
			const { home, clock } = service();
			await refresh(home);
			clock.now += 3 * H;
			carolAsked();
			fx.scenario({ hold: ["homePr:4"] });
			const before = details();
			const soon = await home.attentionSoon("acme", "api", 4);
			expect(logins(soon)).toEqual(["bob"]);
			expect(soon.refreshing).toBe(true);
			// Asked again meanwhile: the same old answer, no second read.
			expect((await home.attentionSoon("acme", "api", 4)).refreshing).toBe(
				true,
			);
			let landed = false;
			const fresh = home.attentionOf("acme", "api", 4).then((a) => {
				landed = true;
				return a;
			});
			await vi.waitFor(() => expect(details()).toBe(before + 1), {
				timeout: 10_000,
			});
			expect(landed).toBe(false);
			release(fx.path, "homePr:4");
			const after = await fresh;
			expect(logins(after)).toEqual(["carol"]);
			expect(after.refreshing).toBeUndefined();
			// One read behind, shared; now cached.
			expect(details()).toBe(before + 1);
			const again = await home.attentionSoon("acme", "api", 4);
			expect(logins(again)).toEqual(["carol"]);
			expect(again.refreshing).toBeUndefined();
			expect(details()).toBe(before + 1);
		});

		it("answers from the agent memo as it is within its lifetime; past it the same way, outside Home's repos", async () => {
			fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
			const { home, clock } = service({ repos: [] });
			await home.attentionOf("acme", "api", 4);
			// Within the memo's lifetime (FRESH_MS here): as it is, no read.
			const known = await home.attentionSoon("acme", "api", 4);
			expect(known.refreshing).toBeUndefined();
			expect(logins(known)).toEqual(["bob"]);
			expect(details()).toBe(1);
			clock.now += FRESH_MS;
			carolAsked();
			fx.scenario({ hold: ["homePr:4"] });
			const soon = await home.attentionSoon("acme", "api", 4);
			expect(logins(soon)).toEqual(["bob"]);
			expect(soon.refreshing).toBe(true);
			const fresh = home.attentionOf("acme", "api", 4);
			release(fx.path, "homePr:4");
			expect(logins(await fresh)).toEqual(["carol"]);
			expect(details()).toBe(2);
			expect(home.cachedRepos()).toEqual([]);
		});

		it("with nothing cached, waits for the read: never an answer it doesn't have", async () => {
			fx = createHomeFixture({
				repos: { "acme/api": { prs: scenarioPrs() } },
				hold: ["homePr:4"],
			});
			const { home } = service();
			let answered = false;
			const soon = home.attentionSoon("acme", "api", 4).then((a) => {
				answered = true;
				return a;
			});
			await vi.waitFor(() => expect(details()).toBe(1), { timeout: 10_000 });
			expect(answered).toBe(false);
			release(fx.path, "homePr:4");
			const a = await soon;
			expect(logins(a)).toEqual(["bob"]);
			expect(a.refreshing).toBeUndefined();
		});

		it("a read behind that lands after a hand-off's refreshPr never puts its older facts back", async () => {
			fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
			const { home, clock } = service();
			await refresh(home);
			clock.now += 3 * H;
			fx.scenario({ hold: ["homePr:4"] });
			const before = details();
			await home.attentionSoon("acme", "api", 4);
			// Waits for that read behind.
			const behind = home.attentionOf("acme", "api", 4);
			await vi.waitFor(() => expect(details()).toBe(before + 1), {
				timeout: 10_000,
			});
			// The hand-off: carol asked, and its read goes past the held one.
			carolAsked();
			clock.now += 1000;
			letThrough(fx.path, "homePr:4");
			await home.refreshPr("acme", "api", 4);
			// The held read (begun earlier) answers bob, as GitHub had it then.
			fx.scenario({ repos: { "acme/api": { prs: scenarioPrs() } } });
			release(fx.path, "homePr:4");
			expect(logins(await behind)).toEqual(["bob"]);
			const after = await home.attentionOf("acme", "api", 4);
			expect(logins(after)).toEqual(["carol"]);
			expect(logins(await home.attentionSoon("acme", "api", 4))).toEqual([
				"carol",
			]);
		});
	});

	describe("attentionOfMany (the agent tools)", () => {
		const details = () =>
			fx
				?.ghLog()
				.split("\n")
				.filter((l) => /r0: repository/.test(l)).length ?? 0;
		const withOthers = () =>
			createHomeFixture({
				repos: {
					"acme/api": {
						prs: [
							...scenarioPrs(),
							// Merged long ago: Home's listing never has it.
							homePr({
								repo: "acme/api",
								number: 50,
								author: "alice",
								requested: [],
								state: "MERGED",
								closedAt: iso(T0 - 60 * DAY),
								updatedAt: iso(T0 - 60 * DAY),
							}),
						],
					},
					// In no view: Home never reads it.
					"acme/web": {
						prs: [
							homePr({
								repo: "acme/web",
								number: 1,
								author: "carol",
								requested: ["dana"],
							}),
							homePr({ repo: "acme/web", number: 2, author: "erin" }),
						],
					},
				},
			});
		const holdersOf = (
			v: Awaited<ReturnType<HomeService["attentionOfMany"]>>,
			slug: string,
		) => {
			const a = v.get(slug);
			return a && "holders" in a ? a.holders.map((h) => h.login) : a;
		};

		it("a PR Home doesn't hold goes to a memo, never into Home's rows, search or repos; a second ask reads nothing", async () => {
			fx = withOthers();
			const { home, clock } = service();
			await refresh(home);
			expect(home.cachedPr("acme", "api", 50)).toBeUndefined();
			const before = details();
			const ids = [
				{ owner: "acme", repo: "api", number: 50 },
				{ owner: "acme", repo: "web", number: 1 },
				{ owner: "acme", repo: "api", number: 4 },
			];
			const first = await home.attentionOfMany(ids);
			// One query, for the two Home doesn't hold (api#4 is cached).
			expect(details()).toBe(before + 1);
			expect(holdersOf(first, "acme/api#50")).toEqual([]);
			expect(holdersOf(first, "acme/web#1")).toEqual(["dana"]);
			expect(holdersOf(first, "acme/api#4")).toEqual(["bob"]);
			// Home's state is as it was: no repo for acme/web, no #50 anywhere.
			expect(home.cachedRepos()).toEqual(["acme/api"]);
			expect(home.cachedPr("acme", "web", 1)).toBeUndefined();
			expect(home.cachedPr("acme", "api", 50)).toBeUndefined();
			expect(home.knownPrs().map((p) => p.number)).not.toContain(50);
			const view = await load(home);
			expect(row(view, 50)).toBeUndefined();
			// Asked again: from the memo and Home's facts, no query.
			const again = await home.attentionOfMany(ids);
			expect(details()).toBe(before + 1);
			expect(again).toEqual(first);
			// The memo lives for Home's refresh period (2 minutes here):
			// within it no query, past it read again.
			const web1 = ids[1] as (typeof ids)[number];
			clock.now += 2 * 60_000 - 1;
			await home.attentionOfMany([web1]);
			expect(details()).toBe(before + 1);
			clock.now += 1;
			await home.attentionOfMany([web1]);
			expect(details()).toBe(before + 2);
		});

		it("the memo follows Home's refresh period as configured", async () => {
			fx = withOthers();
			const { home, clock } = service({ minutes: 10 });
			const web1 = [{ owner: "acme", repo: "web", number: 1 }];
			await home.attentionOfMany(web1);
			clock.now += 10 * 60_000 - 1;
			await home.attentionOfMany(web1);
			expect(details()).toBe(1);
			clock.now += 1;
			await home.attentionOfMany(web1);
			expect(details()).toBe(2);
		});

		it("a PR read on its own outside Home's repos (a hand-off's refreshPr) replaces its memo entry", async () => {
			fx = withOthers();
			const { home } = service();
			const web1 = [{ owner: "acme", repo: "web", number: 1 }];
			const first = await home.attentionOfMany(web1);
			expect(holdersOf(first, "acme/web#1")).toEqual(["dana"]);
			// The hand-off: dana requested changes, so carol holds it.
			const repos = fx.current().repos ?? {};
			fx.scenario({
				repos: {
					...repos,
					"acme/web": {
						prs: [
							homePr({
								repo: "acme/web",
								number: 1,
								author: "carol",
								reviews: [
									{
										login: "dana",
										state: "CHANGES_REQUESTED",
										at: iso(T0 - H),
									},
								],
							}),
							homePr({ repo: "acme/web", number: 2, author: "erin" }),
						],
					},
				},
			});
			await home.refreshPr("acme", "web", 1);
			const before = details();
			const after = await home.attentionOfMany(web1);
			expect(details()).toBe(before);
			expect(holdersOf(after, "acme/web#1")).toEqual(["carol"]);
			expect(home.cachedRepos()).toEqual([]);
		});

		it("refreshes Home's own old facts of a PR it holds, in place", async () => {
			fx = withOthers();
			const { home, clock } = service();
			await refresh(home);
			clock.now += 3 * H;
			const before = details();
			bumpHomePr(fx.path, "acme/api", 4, iso(clock.now - H));
			await home.attentionOfMany([{ owner: "acme", repo: "api", number: 4 }]);
			expect(details()).toBe(before + 1);
			expect(home.cachedPr("acme", "api", 4)?.updatedAt).toBe(
				iso(clock.now - H),
			);
			// Fresh now: attentionOf answers from it.
			await home.attentionOf("acme", "api", 4);
			expect(details()).toBe(before + 1);
		});

		it("concurrent asks for the same PRs share one read", async () => {
			fx = withOthers();
			const { home } = service();
			const ids = [
				{ owner: "acme", repo: "web", number: 1 },
				{ owner: "acme", repo: "web", number: 2 },
			];
			const [a, b] = await Promise.all([
				home.attentionOfMany(ids),
				home.attentionOfMany([...ids].reverse()),
			]);
			expect(details()).toBe(1);
			expect(holdersOf(a, "acme/web#1")).toEqual(["dana"]);
			expect(holdersOf(b, "acme/web#1")).toEqual(["dana"]);
			expect(holdersOf(b, "acme/web#2")).toEqual(["erin"]);
		});

		it("a malformed id gives that PR an error; the others are read", async () => {
			fx = withOthers();
			const { home } = service();
			const v = await home.attentionOfMany([
				{ owner: "acme widget", repo: "x", number: 1 },
				{ owner: "acme", repo: "web", number: 1 },
			]);
			expect(v.get("acme widget/x#1")).toEqual({
				error: expect.stringMatching(/Not a PR/),
			});
			expect(holdersOf(v, "acme/web#1")).toEqual(["dana"]);
		});

		it("a read that started before a newer one of Home's never overwrites it", async () => {
			fx = withOthers();
			const { home, clock } = service();
			await refresh(home);
			clock.now += 3 * H;
			const before = details();
			fx.scenario({ hold: ["homePr:4"] });
			// The agent's read starts and waits, with the old facts.
			const asked = home.attentionOfMany([
				{ owner: "acme", repo: "api", number: 4 },
			]);
			await vi.waitFor(() => expect(details()).toBe(before + 1), {
				timeout: 10_000,
			});
			// Then the PR changes and Home reads it again, landing first.
			bumpHomePr(fx.path, "acme/api", 4, iso(clock.now));
			letThrough(fx.path, "homePr:4");
			clock.now += 1000;
			await home.refreshPr("acme", "api", 4);
			expect(home.cachedPr("acme", "api", 4)?.updatedAt).toBe(
				iso(clock.now - 1000),
			);
			release(fx.path, "homePr:4");
			await asked;
			// Home keeps the newer read.
			expect(home.cachedPr("acme", "api", 4)?.updatedAt).toBe(
				iso(clock.now - 1000),
			);
		});
	});

	it("lists every row of a long section (the fold is the page's)", async () => {
		const prs = Array.from({ length: 25 }, (_, i) =>
			homePr({
				repo: "acme/api",
				number: i + 1,
				author: "Octo",
				requested: ["bob"],
				updatedAt: iso(T0 - i * 1000),
			}),
		);
		fx = createHomeFixture({ repos: { "acme/api": { prs } } });
		const view = await refresh(service().home);
		expect(ids(view, "mine")).toHaveLength(25);
	});

	it("the view alone reads no repo: the viewer, the repos, no PR read", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
		const { home } = service();
		const view = await home.view();
		expect(view.viewer.login).toBe("Octo");
		expect(view.view.repos).toEqual(["acme/api"]);
		expect(view).not.toHaveProperty("sections");
		expect(listReads(fx.ghLog())).toEqual([]);
	});

	it("a repo's read is its own: only that repo is asked of GitHub", async () => {
		fx = createHomeFixture({
			repos: {
				"acme/api": { prs: scenarioPrs() },
				"acme/web": {
					prs: [
						homePr({
							repo: "acme/web",
							number: 50,
							author: "Octo",
							requested: ["bob"],
							updatedAt: iso(T0),
						}),
					],
				},
			},
		});
		const { home } = service({ repos: ["acme/api", "acme/web"] });
		const web = await home.repo("acme", "web");
		expect(web.repo).toBe("acme/web");
		expect(web.rows.map((r) => [r.number, r.section])).toEqual([[50, "mine"]]);
		expect(listReads(fx.ghLog())).toEqual(["web"]);
		expect(fx.ghLog()).not.toMatch(/name=api\b/);
	});

	it("one read per repo per refresh.minutes, however many clients ask; fresh always reads", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
		const { home, clock } = service({ minutes: 2 });
		// Client A's first ask reads.
		await home.repo("acme", "api");
		expect(listReads(fx.ghLog())).toEqual(["api"]);
		// Client B, a minute later, and A's own timed ask just under the
		// period: the cache answers, with every row.
		clock.now = T0 + 60_000;
		const b = await home.repo("acme", "api");
		expect(b.rows.map((r) => r.number).sort()).toEqual([
			1, 2, 3, 4, 5, 6, 8, 9,
		]);
		clock.now = T0 + 2 * 60_000 - 1;
		await home.repo("acme", "api");
		expect(listReads(fx.ghLog())).toEqual(["api"]);
		// The period is up: the next ask, whoever's, reads (in the
		// background: it answers at once, refreshing; CAR-415).
		clock.now = T0 + 2 * 60_000;
		expect((await home.repo("acme", "api")).refreshing).toBe(true);
		await home.repo("acme", "api", { wait: true });
		expect(listReads(fx.ghLog())).toEqual(["api", "api"]);
		// Refresh or Retry reads at once, however fresh the cache.
		clock.now += 1000;
		await home.repo("acme", "api", { fresh: true });
		expect(listReads(fx.ghLog())).toEqual(["api", "api", "api"]);
	});

	it("never caches for less than FRESH_MS, whatever refresh.minutes says", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
		const { home, clock } = service({ minutes: 0 });
		await home.repo("acme", "api");
		clock.now = T0 + FRESH_MS - 1;
		await home.repo("acme", "api");
		expect(listReads(fx.ghLog())).toEqual(["api"]);
	});

	it("concurrent requests for one repo share one read; a cold repo waits for it", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: scenarioPrs() } },
			hold: ["home:acme/api"],
		});
		const { home } = service();
		const asks = Promise.all([
			home.repo("acme", "api"),
			home.repo("Acme", "API"),
			home.repo("acme", "api", { fresh: true }),
		]);
		// The read is out and held: every ask is waiting on it.
		// Each fake gh call is a node process: a loaded machine can take
		// seconds to start one.
		await expect
			.poll(() => listReads(fx?.ghLog() ?? ""), { timeout: 20_000 })
			.toEqual(["api"]);
		release(fx.path, "home:acme/api");
		const [a, b, c] = await asks;
		expect(a.rows).toHaveLength(8);
		expect(b).toEqual(a);
		expect(c).toEqual(a);
		expect(listReads(fx.ghLog())).toEqual(["api"]);
	});

	it("a repo outside the view is served (the settings' prefetch), and once saved answers from that read", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: scenarioPrs() }, "other/tool": { prs: [] } },
		});
		const { home, clock } = service();
		const picked = await home.repo("other", "tool");
		expect(picked).toMatchObject({ repo: "other/tool", error: null });
		expect(picked.refreshedAt).not.toBe(null);
		expect(listReads(fx.ghLog())).toEqual(["tool"]);
		// Saved ten seconds later: the page's ask is the prefetch's answer.
		clock.now = T0 + 10_000;
		await home.setRepos(["acme/api", "other/tool"]);
		expect(await home.repo("other", "tool")).toEqual(picked);
		expect(listReads(fx.ghLog())).toEqual(["tool"]);
	});

	it("a typed repo GitHub doesn't know, prefetched: its error, and a fresh ask reads again despite the backoff", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
		const { home } = service();
		expect(await home.repo("acme", "nowhere")).toMatchObject({
			refreshedAt: null,
			error: "Not found on GitHub",
			failures: 1,
		});
		await home.setRepos(["acme/api", "acme/nowhere"]);
		// A non-fresh ask keeps to the backoff; the save's fresh try reads.
		await home.repo("acme", "nowhere");
		expect(listReads(fx.ghLog())).toEqual(["nowhere"]);
		await home.repo("acme", "nowhere", { fresh: true });
		expect(listReads(fx.ghLog())).toEqual(["nowhere", "nowhere"]);
	});

	it("a pick never saved goes an hour after its read, on the next ask of any repo", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
		const { home, clock } = service();
		expect((await home.repo("acme", "nowhere")).failures).toBe(1);
		clock.now = T0 + KEEP_MS + 1;
		// No save comes; another repo's ask clears it out.
		await home.repo("acme", "api");
		// Asked again: a new repo to Home, its failures counted afresh.
		expect((await home.repo("acme", "nowhere")).failures).toBe(1);
	});

	it("setRepos makes no GitHub call and doesn't wait for a read in flight", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: scenarioPrs() } },
			hold: ["home"],
		});
		const { home, config } = service();
		// The viewer, known before the save, as the page knows it.
		await home.view();
		const reading = home.repo("acme", "api");
		const before = fx.ghLog();
		const saved = await home.setRepos(["acme/api", "acme/nowhere"]);
		expect(saved.view.repos).toEqual(["acme/api", "acme/nowhere"]);
		expect(saved.viewer.login).toBe("Octo");
		expect(config.writes.at(-1)?.views[0]?.repos).toEqual([
			"acme/api",
			"acme/nowhere",
		]);
		expect(fx.ghLog()).toBe(before);
		release(fx.path, "home");
		expect((await reading).rows).toHaveLength(8);
	});

	it("a repo GitHub doesn't know answers its own error; the others' rows are untouched", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
		const { home } = service({ repos: ["acme/api", "acme/apii"] });
		const view = await load(home);
		expect(repoOf(view, "acme/apii")).toMatchObject({
			rows: [],
			refreshedAt: null,
			error: "Not found on GitHub",
			failures: 1,
		});
		expect(repoOf(view, "acme/api")?.error).toBe(null);
		expect(ids(view, "mine")).toEqual([1]);
	});

	it("a failed read keeps the repo's last rows and says why; failures count up and reset", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
		const { home, clock } = service();
		const good = await refresh(home);
		fx.scenario({ rateLimited: true });
		for (let i = 1; i <= 3; i++) {
			clock.now += 60_000;
			const bad = await refresh(home);
			expect(repoOf(bad, "acme/api")).toMatchObject({
				error: expect.stringMatching(/rate limit/i),
				refreshedAt: repoOf(good, "acme/api")?.refreshedAt,
				failures: i,
			});
			expect(bad.sections).toEqual(good.sections);
		}
		fx.scenario({ rateLimited: false });
		clock.now += 60_000;
		const ok = await refresh(home);
		expect(repoOf(ok, "acme/api")).toMatchObject({
			error: null,
			refreshedAt: iso(clock.now),
			failures: 0,
		});
	}, 30_000);

	it("one repo failing keeps its last rows; the others refresh", async () => {
		fx = createHomeFixture({
			repos: {
				"acme/api": { prs: scenarioPrs() },
				"acme/web": {
					prs: [
						homePr({
							repo: "acme/web",
							number: 50,
							author: "Octo",
							requested: ["bob"],
							updatedAt: iso(T0),
						}),
					],
				},
			},
		});
		const { home } = service({ repos: ["acme/api", "acme/web"] });
		await refresh(home);
		const s = fx.current();
		fx.scenario({
			repos: { "acme/web": s.repos?.["acme/web"] ?? { prs: [] } },
		});
		const view = await refresh(home);
		expect(repoOf(view, "acme/api")?.error).toBe("Not found on GitHub");
		expect(repoOf(view, "acme/web")?.error).toBe(null);
		expect(ids(view, "mine")).toEqual([50, 1]);
	});

	it("a started review in a repo outside the view: no row, no GitHub read of that repo", async () => {
		const outside = homePr({
			repo: "other/tool",
			number: 5,
			author: "carol",
			updatedAt: iso(T0 - H),
		});
		fx = createHomeFixture({
			repos: {
				"acme/api": { prs: scenarioPrs() },
				"other/tool": { prs: [outside] },
			},
		});
		const review = (owner: string, repo: string, number: number) => ({
			owner,
			repo,
			number,
			id: `01jb${owner[0]}${String(number).padStart(21, "0")}`,
			pinnedHead: null,
			head: String(number).padStart(40, "0"),
			asOf: null,
			coverage: { done: 37, total: 120, unit: "lines" as const },
			lastActedAt: iso(T0 - 2 * H),
		});
		const started = [
			{ ...review("other", "tool", 5), lastActedAt: iso(T0 - H) },
			review("acme", "api", 3),
		];
		const asked: (ReadonlySet<string> | undefined)[] = [];
		const home = new HomeService({
			config: memoryConfig(["acme/api"]).access,
			started: {
				list: async (_slug, withCoverage) => {
					asked.push(withCoverage);
					return started;
				},
			},
			now: () => T0,
		});
		const view = await refresh(home);
		// Coverage is asked only for rows' PRs: none for the view's
		// suggestions, a repo's own PRs for its rows (CAR-324).
		const [forView, forRepo] = asked.map((s) => [...(s ?? [])]);
		expect(asked).toHaveLength(2);
		expect(forView).toEqual([]);
		expect(forRepo).toContain("acme/api#3");
		expect(forRepo?.every((k) => /^acme\/api#\d+$/.test(k))).toBe(true);
		// The view dialog's suggestions: every started review's repo, newest first.
		expect(view.startedRepos).toEqual(["other/tool", "acme/api"]);
		const rows = view.sections.flatMap((s) => s.rows);
		expect(rows.filter((r) => r.repo === "tool")).toEqual([]);
		expect(fx.ghLog()).not.toMatch(/other|tool/);
		expect(home.knownPrs().map((p) => p.repo)).not.toContain("tool");
		// One in a view repo still shows, in Reviewing, with its coverage.
		expect(ids(view, "reviewing")).toContain(3);
		expect(row(view, 3)?.reviews).toEqual([
			{
				id: started[1]?.id,
				label: "head",
				pinnedHead: null,
				coverage: started[1]?.coverage,
				lastActedAt: started[1]?.lastActedAt,
				headMoved: false,
			},
		]);
	});

	it("compacts the started reviews of PRs GitHub says are merged or closed, once each (CAR-13)", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
		const startedOn = (number: number, asOf: string | null = null) => ({
			owner: "acme",
			repo: "api",
			number,
			id: `01jb${String(number).padStart(22, "a")}`,
			pinnedHead: null,
			head: "3".padStart(40, "0"),
			asOf,
			coverage: null,
			lastActedAt: iso(T0 - H),
		});
		const calls: string[] = [];
		// Home's request: compaction's steps must not show on it.
		const requestActivity = new Activity();
		const compactions = new Compactions(async (repoDir, id, actor) => {
			// (A failed expect here fails the compaction: `calls` below.)
			// Its gits queue behind every request's (CAR-368), and show on an
			// Activity of its own, not a request's.
			expect(inBackgroundNow()).toBe(true);
			expect(currentActivity()).toBeDefined();
			expect(currentActivity()).not.toBe(requestActivity);
			calls.push(`${repoDir} ${id} ${actor}`);
			return { compacted: [], skipped: [] };
		});
		const home = new HomeService({
			config: memoryConfig(["acme/api"]).access,
			started: {
				list: async () => [
					startedOn(3),
					startedOn(5),
					startedOn(6),
					startedOn(7, iso(T0 - 10 * DAY)),
				],
			},
			compactions,
			now: () => T0,
		});
		await runIn(requestActivity, async () => {
			await refresh(home);
			await load(home);
		});
		await compactions.idle();
		// Once each: Home's answers after that ask for nothing more.
		await refresh(home);
		await compactions.idle();
		const clone = clonePath("acme", "api");
		// 5 merged and 6 closed; never 3 (open), nor a review as of a cutoff.
		expect(calls.sort()).toEqual([
			`${clone} ${startedOn(5).id} octo`,
			`${clone} ${startedOn(6).id} octo`,
		]);
	});

	it("a repo leaving the view takes its started rows at once; back, they and their annotations return", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
		const started: StartedReview = {
			owner: "acme",
			repo: "api",
			number: 3,
			id: "01jbaaaaaaaaaaaaaaaaaaaaaa",
			pinnedHead: null,
			head: "3".padStart(40, "0"),
			asOf: null,
			coverage: { done: 1, total: 2, unit: "lines" },
			lastActedAt: iso(T0 - H),
		};
		const { home, config } = service({ started: [started] });
		await refresh(home);
		await home.annotate("acme", "api", 3, { op: "note", text: "after lunch" });
		const setView = (repos: string[]) =>
			config.access.update((c) => ({
				...c,
				views: [{ name: "My PRs", repos }],
			}));
		await setView([]);
		// Before any refresh: the view reads the config.
		expect(row(await load(home), 3)).toBeUndefined();
		const out = await refresh(home);
		expect(row(out, 3)).toBeUndefined();
		// Its facts go too, started or not: search and annotate don't see them.
		expect(home.knownPrs()).toEqual([]);
		// Asked on its own (the settings picking it again), it's served: from
		// the cache, still not in knownPrs.
		expect((await home.repo("acme", "api")).repo).toBe("acme/api");
		expect(home.knownPrs()).toEqual([]);
		// A chip to add it back.
		expect(out.startedRepos).toEqual(["acme/api"]);
		await setView(["acme/api"]);
		const back = await refresh(home);
		expect(ids(back, "reviewing")).toContain(3);
		expect(row(back, 3)?.reviews).toHaveLength(1);
		expect(row(back, 3)?.annotations.note).toBe("after lunch");
	});

	it("a started review it couldn't count shows as not counted, never 0 / 0 (CAR-336)", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
		const started: StartedReview = {
			owner: "acme",
			repo: "api",
			number: 3,
			id: "01jbaaaaaaaaaaaaaaaaaaaaaa",
			pinnedHead: null,
			head: "3".padStart(40, "0"),
			asOf: null,
			coverage: null,
			lastActedAt: iso(T0 - H),
		};
		const { home } = service({ started: [started] });
		const out = await refresh(home);
		expect(row(out, 3)?.reviews.map((r) => r.coverage)).toEqual([null]);
	});

	it("orders each section by newest activity, whoever's turn it is", async () => {
		fx = createHomeFixture({
			repos: {
				"acme/api": {
					prs: [
						// Mine: bob's turn (newer) before carol's (older).
						homePr({
							repo: "acme/api",
							number: 24,
							author: "Octo",
							requested: ["bob"],
							updatedAt: iso(T0 - 1 * H),
						}),
						homePr({
							repo: "acme/api",
							number: 23,
							author: "Octo",
							requested: ["carol"],
							updatedAt: iso(T0 - 5 * H),
						}),
						// Reviewing: the viewer reviewed, newer before older.
						homePr({
							repo: "acme/api",
							number: 21,
							author: "alice",
							reviews: [{ login: "Octo", at: iso(T0 - 1 * H) }],
							updatedAt: iso(T0 - 1 * H),
						}),
						homePr({
							repo: "acme/api",
							number: 22,
							author: "alice",
							reviews: [{ login: "Octo", at: iso(T0 - 6 * H) }],
							updatedAt: iso(T0 - 6 * H),
						}),
					],
				},
			},
		});
		const { home } = service();
		const view = await refresh(home);
		expect(ids(view, "mine")).toEqual([24, 23]);
		expect(ids(view, "reviewing")).toEqual([21, 22]);
	});

	it("several started reviews of one PR: sub-rows, newest activity first", async () => {
		fx = createHomeFixture({
			repos: {
				"acme/api": {
					prs: [
						homePr({
							repo: "acme/api",
							number: 3,
							author: "alice",
							updatedAt: iso(T0),
						}),
					],
				},
			},
		});
		const base = {
			owner: "acme",
			repo: "api",
			number: 3,
			asOf: null,
			coverage: { done: 1, total: 2, unit: "files" as const },
		};
		const started: StartedReview[] = [
			{
				...base,
				id: "01jbaaaaaaaaaaaaaaaaaaaaaa",
				pinnedHead: null,
				// The PR moved on since this patch set.
				head: "e".repeat(40),
				lastActedAt: iso(T0 - 3 * H),
			},
			{
				...base,
				id: "01jbbbbbbbbbbbbbbbbbbbbbbb",
				pinnedHead: "abcdef1234567890abcdef1234567890abcdef12",
				head: "3".padStart(40, "0"),
				lastActedAt: iso(T0 - H),
			},
		];
		const view = await refresh(service({ started }).home);
		expect(
			row(view, 3)?.reviews.map((r) => [r.label, r.pinnedHead, r.headMoved]),
		).toEqual([
			["abcdef1", "abcdef1234567890abcdef1234567890abcdef12", false],
			["head", null, true],
		]);
	});

	it("snooze hides, Wake up shows; activity wakes it after a refresh, with the badge", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
		const clock = { now: T0 };
		const { home } = service({ clock });
		await refresh(home);
		const snoozed = await home.annotate("acme", "api", 3, {
			op: "snooze",
			until: iso(T0 + 2 * DAY),
			wakeOnActivity: true,
		});
		expect(snoozed).toMatchObject({ number: 3, hidden: "snoozed" });
		expect(snoozed.annotations.snooze?.wakeOnActivity).toBe(true);
		// Stamped by the service's clock, not the machine's: no test drifts
		// with today's date.
		expect(snoozed.annotations.snooze?.at).toBe(iso(T0));
		expect(row(await load(home), 3)?.hidden).toBe("snoozed");
		const woken = await home.annotate("acme", "api", 3, { op: "wake" });
		expect(woken).toMatchObject({ hidden: null, woke: null, annotations: {} });

		const again = await home.annotate("acme", "api", 3, {
			op: "snooze",
			until: iso(T0 + 2 * DAY),
			wakeOnActivity: true,
		});
		const at = Date.parse(again.annotations.snooze?.at ?? "");
		// Within FRESH_MS: the cache answers, the activity isn't read yet.
		clock.now = T0 + 1000;
		bumpHomePr(fx.path, "acme/api", 3, iso(at + 60_000), "bob");
		expect(row(await load(home), 3)?.hidden).toBe("snoozed");
		const after = await refresh(home);
		expect(row(after, 3)?.hidden).toBe(null);
		expect(row(after, 3)?.woke?.by).toBe("activity");
	});

	it("a snooze whose date passes wakes on the next view, no refresh needed", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
		const clock = { now: Date.now() };
		const { home } = service({ clock });
		await refresh(home);
		await home.annotate("acme", "api", 3, {
			op: "snooze",
			until: iso(clock.now + H),
			wakeOnActivity: false,
		});
		expect(row(await load(home), 3)?.hidden).toBe("snoozed");
		clock.now += H;
		const view = await load(home);
		expect(row(view, 3)).toMatchObject({ hidden: null, woke: { by: "time" } });
	});

	it("a note shows on the row; an empty one clears it", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
		const { home } = service();
		await refresh(home);
		expect(
			(
				await home.annotate("acme", "api", 2, {
					op: "note",
					text: "awaiting Tomer",
				})
			).annotations,
		).toEqual({
			note: "awaiting Tomer",
		});
		expect(
			(await home.annotate("acme", "api", 2, { op: "note", text: "" }))
				.annotations,
		).toEqual({});
	});

	it("annotating a PR Home doesn't list is refused", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
		const { home } = service();
		await refresh(home);
		await expect(
			home.annotate("acme", "api", 404, { op: "wake" }),
		).rejects.toThrow(/not on Home/);
	});

	it("setRepos writes the first view (lowercased, deduplicated, URLs taken)", async () => {
		fx = createHomeFixture({
			repos: {
				"acme/api": { prs: scenarioPrs() },
				"acme/web": {
					prs: [
						homePr({
							repo: "acme/web",
							number: 50,
							author: "Octo",
							requested: ["bob"],
							updatedAt: iso(T0),
						}),
					],
				},
			},
		});
		const { home, config } = service({ repos: [] });
		const view = await home.setRepos([
			"Acme/Web",
			"https://github.com/acme/api",
			"acme/web",
		]);
		expect(config.writes.at(-1)?.views[0]?.repos).toEqual([
			"acme/web",
			"acme/api",
		]);
		expect(view.view.repos).toEqual(["acme/web", "acme/api"]);
		expect(ids(await load(home), "mine")).toEqual([50, 1]);
		await expect(home.setRepos(["no-slash"])).rejects.toThrow(/owner\/repo/);
	});

	it("teams unknown: a team's request lands in Other open", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: scenarioPrs() } },
			viewerTeams: null,
		});
		const view = await refresh(service().home);
		expect(ids(view, "grabs")).toEqual([9, 3]);
		expect(ids(view, "other")).toEqual([4, 8]);
	});
});

describe("HomeService, fix round 1", () => {
	it("a PR whose details GitHub didn't give keeps its row, and the error says so, without backoff", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
		const clock = { now: T0 };
		const { home } = service({ clock });
		await refresh(home);
		bumpHomePr(fx.path, "acme/api", 3, iso(T0 + 1000), "bob");
		fx.scenario({ homeDetailsNull: { "acme/api": [3] } });
		clock.now = T0 + 2000;
		const view = await refresh(home);
		expect(row(view, 3)).toBeDefined();
		expect(repoOf(view, "acme/api")?.error).toMatch(/acme\/api#3/);
		expect(repoOf(view, "acme/api")?.failures).toBe(0);
	});

	it("a PR the list skipped (pages shifted) keeps its row", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
		const { home } = service();
		await refresh(home);
		fx.scenario({ homeListSkip: { "acme/api": [3, 4] } });
		const view = await refresh(home);
		expect(row(view, 3)).toBeDefined();
		expect(row(view, 4)).toBeDefined();
		expect(repoOf(view, "acme/api")?.error).toBe(null);
	});

	it("a missing repo keeps failing on its own; the other's reads go on", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
		const { home } = service({ repos: ["acme/api", "acme/apii"] });
		for (let i = 1; i <= 3; i++) {
			const view = await refresh(home);
			expect(repoOf(view, "acme/apii")?.failures).toBe(i);
			expect(repoOf(view, "acme/api")?.failures).toBe(0);
			expect(ids(view, "mine")).toEqual([1]);
		}
	});

	describe("waiting (CAR-604)", () => {
		const HEAD = "a".repeat(40);
		/** Octo's turn on #2 and #5; #1 is theirs, #3 is a team's, #4 bob's. */
		const waitingPrs = () => [
			homePr({ repo: "acme/api", number: 1, author: "Octo" }),
			homePr({
				repo: "acme/api",
				number: 2,
				author: "alice",
				requested: ["Octo"],
				head: HEAD,
			}),
			homePr({
				repo: "acme/api",
				number: 3,
				author: "alice",
				requested: ["acme/core"],
			}),
			homePr({
				repo: "acme/api",
				number: 4,
				author: "alice",
				requested: ["bob"],
			}),
			homePr({
				repo: "acme/api",
				number: 5,
				author: "bob",
				requested: ["octo"],
			}),
		];
		const PR2 = { owner: "acme", repo: "api", number: 2 };
		const read = async (
			home: HomeService,
			anew?: Parameters<HomeService["waiting"]>[0],
		) => {
			const { viewer, repos } = await home.waiting(anew);
			return {
				viewer,
				repos: repos.map((r) => ({
					...r,
					prs: r.prs
						.map((p) => `${p.number}${p.hidden ? " hidden" : ""}`)
						.sort(),
					open: r.open.sort(),
				})),
			};
		};

		it("the PRs of others that wait on the reviewer, theirs, a team's and others' aside; a snoozed one says so", async () => {
			fx = createHomeFixture({ repos: { "acme/api": { prs: waitingPrs() } } });
			const { home, clock } = service();
			expect(await read(home)).toEqual({
				viewer: "Octo",
				repos: [
					{
						repo: "acme/api",
						failed: null,
						missing: [],
						prs: ["2", "5"],
						open: [1, 2, 3, 4, 5],
					},
				],
			});
			expect(await home.waitsNow(PR2)).toEqual({
				...PR2,
				head: HEAD,
				hidden: false,
				viewer: "Octo",
			});
			expect(await home.waitsNow({ ...PR2, number: 4 })).toBeNull();
			expect(await home.waitsNow({ ...PR2, repo: "web" })).toBeNull();
			await home.annotate("acme", "api", 2, {
				op: "snooze",
				until: iso(clock.now + H),
				wakeOnActivity: false,
			});
			expect((await read(home)).repos[0]?.prs).toEqual(["2 hidden", "5"]);
			expect(await home.waitsNow(PR2)).toBeNull();
		});

		it("shares Home's cache: no read within its period, and a due one is waited for", async () => {
			fx = createHomeFixture({ repos: { "acme/api": { prs: waitingPrs() } } });
			const { home, clock } = service();
			await load(home);
			await home.waiting();
			expect(listReads(fx.ghLog())).toHaveLength(1);
			fx.scenario({
				repos: { "acme/api": { prs: waitingPrs().slice(0, 2) } },
				homeDelayMs: 50,
			});
			clock.now += 5 * 60_000;
			fx.scenario({
				repos: {
					"acme/api": {
						prs: [
							...waitingPrs(),
							homePr({
								repo: "acme/api",
								number: 6,
								author: "bob",
								requested: ["Octo"],
								updatedAt: iso(clock.now),
							}),
						],
					},
				},
			});
			expect((await read(home)).repos[0]?.prs).toEqual(["2", "5", "6"]);
			expect(listReads(fx.ghLog())).toHaveLength(2);
		});

		it("reads a repo it is told to anew at once, but one that keeps failing as its backoff has it", async () => {
			fx = createHomeFixture({ repos: { "acme/api": { prs: waitingPrs() } } });
			const { home, clock } = service({ repos: ["acme/api", "acme/apii"] });
			await load(home);
			const reads = () => listReads(fx?.ghLog() ?? "");
			expect(reads().sort()).toEqual(["api", "apii"]);
			await home.waiting((repo) => repo === "acme/api");
			expect(reads().sort()).toEqual(["api", "api", "apii"]);
			clock.now += FRESH_MS;
			await home.waiting(() => true);
			expect(reads().sort()).toEqual(["api", "api", "api", "apii"]);
		});

		it("a failed read is none, whatever Home still shows; a PR GitHub didn't tell of is named", async () => {
			fx = createHomeFixture({ repos: { "acme/api": { prs: waitingPrs() } } });
			const { home, clock } = service();
			await home.waiting();
			fx.scenario({ rateLimited: true });
			clock.now += 5 * 60_000;
			expect(await read(home)).toMatchObject({
				repos: [{ failed: "Rate limited by GitHub", prs: [], open: [] }],
			});
			expect(row(await load(home), 2)).toBeDefined();
			expect(await home.waitsNow(PR2)).toBeNull();

			const moved = waitingPrs().map((p) => ({
				...p,
				updatedAt: iso(clock.now),
			}));
			fx.scenario({
				rateLimited: false,
				repos: { "acme/api": { prs: moved } },
				homeDetailsNull: { "acme/api": [2] },
			});
			clock.now += 10 * 60_000;
			expect(await read(home)).toMatchObject({
				repos: [
					{ failed: null, missing: [2], prs: ["5"], open: [1, 2, 3, 4, 5] },
				],
			});
			// Old facts of it are no word of its head now.
			expect(await home.waitsNow(PR2)).toBeNull();
		});

		it("teams that can't be read take nothing away: a team's request is never the reviewer's turn", async () => {
			fx = createHomeFixture({
				repos: { "acme/api": { prs: waitingPrs() } },
				viewerTeams: null,
			});
			const { home } = service();
			expect(await read(home)).toMatchObject({
				repos: [{ failed: null, missing: [], prs: ["2", "5"] }],
			});
		});

		it("snoozes that can't be read: the repo is as good as unread", async () => {
			fx = createHomeFixture({ repos: { "acme/api": { prs: waitingPrs() } } });
			const { home } = service();
			await home.waiting();
			vi.spyOn(InboxStore.prototype, "read").mockRejectedValue(
				new Error("bad object"),
			);
			try {
				expect(await read(home)).toMatchObject({
					repos: [{ failed: expect.stringMatching(/snoozes/), prs: [] }],
				});
				expect(await home.waitsNow(PR2)).toBeNull();
			} finally {
				vi.restoreAllMocks();
			}
		});

		/** Home on two repos, with a gh login the test switches and holds. */
		const switching = () => {
			const asked = (n: number, who: string) =>
				homePr({ repo: "acme/api", number: n, author: "a", requested: [who] });
			fx = createHomeFixture({
				repos: {
					"acme/api": { prs: [asked(1, "Octo"), asked(2, "Other")] },
					"acme/web": {
						prs: [
							homePr({
								repo: "acme/web",
								number: 9,
								author: "a",
								requested: ["Octo", "Other"],
							}),
						],
					},
				},
			});
			const clock = { now: T0 };
			const gh = {
				login: "Octo",
				reads: 0,
				hold: null as Promise<unknown> | null,
			};
			const home = new HomeService({
				config: memoryConfig(["acme/api", "acme/web"], 10).access,
				started: { list: async () => [] },
				now: () => clock.now,
				viewers: new ViewerCache({
					now: () => clock.now,
					read: async () => {
						gh.reads++;
						await gh.hold;
						return { login: gh.login, avatarUrl: "" };
					},
				}),
			});
			/** `gh auth switch`, found as the login's read of 10 minutes ago runs out: api's facts aren't due, web's are. */
			const later = () => {
				clock.now += VIEWER_TTL_MS + 1_000;
				home.ageForTest("acme/api", -5 * 60_000);
			};
			return { home, gh, later };
		};

		it("one login for the whole answer: a switch found as only some repos are due counts for them all", async () => {
			const { home, gh, later } = switching();
			expect((await read(home)).repos.map((r) => r.prs)).toEqual([
				["1"],
				["9"],
			]);
			later();
			gh.login = "Other";
			let release = () => {};
			gh.hold = new Promise<void>((r) => {
				release = r;
			});
			const reading = read(home);
			await vi.waitFor(() => expect(gh.reads).toBe(2));
			// A page's ask, answered for the last login known.
			await home.repo("acme", "api");
			release();
			const { viewer, repos } = await reading;
			expect(viewer).toBe("Other");
			expect(repos.map((r) => r.prs)).toEqual([["2"], ["9"]]);
			expect(await home.waitsNow({ ...PR2, number: 1 })).toBeNull();
			expect(await home.waitsNow(PR2)).toMatchObject({ viewer: "Other" });
		});

		it("a login that changes during the reads: none of it is told", async () => {
			const { home, gh, later } = switching();
			await home.waiting();
			fx?.scenario({ hold: ["home"] });
			const reading = read(home, () => true);
			await vi.waitFor(() =>
				expect(listReads(fx?.ghLog() ?? "")).toHaveLength(4),
			);
			later();
			gh.login = "Other";
			expect(await home.viewerLogin()).toBe("Other");
			release((fx as HomeFixture).path, "home");
			expect(await reading).toMatchObject({
				repos: [
					{ failed: "Your GitHub login changed", prs: [] },
					{ failed: "Your GitHub login changed", prs: [] },
				],
			});
		});

		it("no login: nothing waits on anybody known", async () => {
			fx = createHomeFixture({
				repos: { "acme/api": { prs: waitingPrs() } },
				loggedOut: true,
			});
			const { home } = service();
			expect(await read(home)).toMatchObject({
				viewer: "",
				repos: [{ failed: expect.any(String), prs: [] }],
			});
		});
	});

	it("GET works when the login can't be read: the reason, no rows, no throw", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: scenarioPrs() } },
			loggedOut: true,
		});
		const { home } = service();
		const view = await refresh(home);
		expect(view.viewerError).toMatch(/gh auth login|not logged in/i);
		expect(view.viewer.login).toBe("");
		expect(repoOf(view, "acme/api")).toMatchObject({
			rows: [],
			error: expect.stringMatching(/gh auth login|not logged in/i),
			failures: 1,
		});
		// Logged in again: the viewer and rows come back.
		fx.scenario({ loggedOut: false });
		const ok = await refresh(home);
		expect(ok.viewer.login).toBe("Octo");
		expect(ids(ok, "mine")).toEqual([1]);
	});

	it("a repo leaving the view takes its rows and search entries with it; case doesn't matter", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
		const { home, config } = service({ repos: ["Acme/API"] });
		const view = await refresh(home);
		expect(ids(view, "mine")).toEqual([1]);
		await config.access.update((c) => ({
			...c,
			views: [{ name: "My PRs", repos: [] }],
		}));
		await refresh(home);
		expect(home.knownPrs()).toEqual([]);
	});
});

describe("HomeService, final round", () => {
	it("every read lists the started reviews again: coverage and newly started PRs are current without a refresh", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
		const review = (number: number, done: number): StartedReview => ({
			owner: "acme",
			repo: "api",
			number,
			asOf: null,
			id: `01jb${String(number).padStart(22, "0")}`,
			pinnedHead: null,
			head: String(number).padStart(40, "0"),
			lastActedAt: iso(T0 - H),
			coverage: { done, total: 120, unit: "lines" },
		});
		let list = [review(3, 120)];
		const config = memoryConfig(["acme/api"]);
		const home = new HomeService({
			config: config.access,
			started: { list: async () => list },
			now: () => T0,
		});
		const first = await refresh(home);
		expect(row(first, 3)?.reviews[0]?.coverage?.done).toBe(120);
		// Two clusters marked unreviewed again, and PR 4 started: no refresh.
		list = [review(3, 100), review(4, 1)];
		const next = await load(home);
		expect(row(next, 3)?.reviews[0]?.coverage?.done).toBe(100);
		expect(row(next, 4)?.reviews).toHaveLength(1);
		expect(ids(next, "reviewing")).toContain(4);
	});
});

describe("configAccess", () => {
	it("changes Home's parts and keeps the rest of crb's config", async () => {
		type Crb = HomeConfig & { serve: { host: string; port: number } };
		let c: Crb = {
			serve: { host: "h", port: 1 },
			views: [],
			refresh: { minutes: 2 },
		};
		const access = configAccess<Crb>(
			async () => ({ config: c, problems: ["p"] }),
			async (change) => {
				c = change(c);
				return c;
			},
		);
		await access.update((h) => ({
			...h,
			views: [{ name: "My PRs", repos: ["a/b"] }],
		}));
		expect(c).toEqual({
			serve: { host: "h", port: 1 },
			views: [{ name: "My PRs", repos: ["a/b"] }],
			refresh: { minutes: 2 },
		});
		expect((await access.read()).problems).toEqual(["p"]);
	});
});

describe("HomeService, review round 1", () => {
	it("a repo taken out during its first read keeps what that read brings: back in, no cold read", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: scenarioPrs() } },
			hold: ["home:acme/api"],
		});
		const { home } = service();
		await home.view();
		const reading = home.repo("acme", "api");
		// Each fake gh call is a node process: a loaded machine can take
		// seconds to start one.
		await expect
			.poll(() => listReads(fx?.ghLog() ?? ""), { timeout: 20_000 })
			.toEqual(["api"]);
		await home.setRepos([]);
		release(fx.path, "home:acme/api");
		await reading;
		await home.setRepos(["acme/api"]);
		const back = await home.repo("acme", "api");
		expect(back.rows).toHaveLength(8);
		// Answered from what the first read brought: no second read.
		expect(listReads(fx.ghLog())).toEqual(["api"]);
	});

	it("a save keeps saying why the viewer can't be read", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: scenarioPrs() } },
			loggedOut: true,
		});
		const { home } = service();
		expect((await home.view()).viewerError).toMatch(
			/gh auth login|not logged in/i,
		);
		const saved = await home.setRepos(["acme/api"]);
		expect(saved.viewerError).toMatch(/gh auth login|not logged in/i);
	});

	it("a repo's answer lists only that repo's clone for started reviews", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
		const only: (string | undefined)[] = [];
		const home = new HomeService({
			config: memoryConfig(["acme/api"]).access,
			started: {
				list: async (_slug, _coverage, repo) => {
					only.push(repo);
					return [];
				},
			},
			now: () => T0,
		});
		await home.view();
		await home.repo("acme", "api");
		expect(only).toEqual([undefined, "acme/api"]);
	});

	it("a failing repo is read less often whoever asks: the cache period doubles per failure; fresh still reads", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: scenarioPrs() } },
			rateLimited: true,
		});
		const { home, clock } = service({ minutes: 2 });
		await home.repo("acme", "api");
		clock.now += 2 * 60_000;
		// Retry: a fresh read, failing again.
		expect((await home.repo("acme", "api", { fresh: true })).failures).toBe(2);
		expect(listReads(fx.ghLog())).toHaveLength(2);
		// Two failures: 2 min × 4 = 8 min. A focus or another device asking
		// meanwhile gets the cache.
		const read = clock.now;
		clock.now = read + 2 * 60_000;
		await home.repo("acme", "api");
		clock.now = read + 8 * 60_000 - 1;
		await home.repo("acme", "api");
		expect(listReads(fx.ghLog())).toHaveLength(2);
		clock.now = read + 8 * 60_000;
		await home.repo("acme", "api");
		expect(listReads(fx.ghLog())).toHaveLength(3);
		// Retry reads at once.
		await home.repo("acme", "api", { fresh: true });
		expect(listReads(fx.ghLog())).toHaveLength(4);
	});
});

describe("a repo read before answers its saved rows at once (CAR-415)", () => {
	const many = (n: number) =>
		Array.from({ length: n }, (_, i) =>
			homePr({
				repo: "acme/api",
				number: i + 1,
				author: "alice",
				updatedAt: iso(T0 - (i + 1) * 60_000),
			}),
		);
	/** The fake gh's details queries (one per batch). */
	const batches = (log: string) =>
		log.split("\n").filter((l) => /r0: repository/.test(l)).length;

	/** Whether `p` has settled (polled: each fake gh call is a process). */
	function tracked<T>(p: Promise<T>) {
		const t = { done: false, value: undefined as T | undefined };
		void p.then((v) => {
			t.done = true;
			t.value = v;
		});
		return t;
	}

	/**
	 * N PRs read, then every one past its max age, the refresh's list query
	 * held: the ask settles while it is held (it never waits on the read),
	 * with every row; the details batches come after, in the background.
	 */
	async function staleAsk(n: number) {
		const f = createHomeFixture({ repos: { "acme/api": { prs: many(n) } } });
		fx = f;
		const { home, clock } = service();
		await load(home);
		clock.now += DETAILS_MAX_AGE_MS + 1;
		f.scenario({ hold: ["home:acme/api"] });
		const before = f.ghLog().length;
		const ask = tracked(home.repo("acme", "api"));
		// The refresh's list query is out and held…
		await expect
			.poll(() => listReads(f.ghLog().slice(before)), { timeout: 20_000 })
			.toEqual(["api"]);
		// …and the ask has its answer meanwhile.
		await expect.poll(() => ask.done, { timeout: 20_000 }).toBe(true);
		const onPath = batches(f.ghLog().slice(before));
		release(f.path, "home:acme/api");
		const done = await home.repo("acme", "api", { wait: true });
		const background = batches(f.ghLog().slice(before));
		await f.cleanup();
		fx = undefined;
		return { answer: ask.value as RepoHome, onPath, done, background };
	}

	it("past the max age, N unchanged PRs: rows at once while the refresh is held, its details batches in the background, at N and 4N", async () => {
		const small = await staleAsk(5);
		const large = await staleAsk(20);
		for (const [r, n] of [
			[small, 5],
			[large, 20],
		] as const) {
			expect(r.answer.rows).toHaveLength(n);
			expect(r.answer).toMatchObject({ complete: true, refreshing: true });
			expect(r.onPath).toBe(0);
			// The refresh read every PR's details again, after the answer.
			expect(r.done).toMatchObject({ complete: true, refreshing: false });
			expect(r.done.rows).toHaveLength(n);
		}
		expect(small.background).toBe(1);
		expect(large.background).toBe(1);
	});

	it("a background refresh that fails keeps the rows and says why on the wait ask; the backoff holds", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: scenarioPrs() } } });
		const { home, clock } = service({ minutes: 2 });
		const good = repoOf(await load(home), "acme/api") as RepoHome;
		const numbers = (r: RepoHome) => r.rows.map((x) => x.number).sort();
		// Held: the plain ask's answer never races the failing read.
		fx.scenario({ rateLimited: true, hold: ["home:acme/api"] });
		clock.now += 2 * 60_000;
		const at = await home.repo("acme", "api");
		expect(at).toMatchObject({ refreshing: true, error: null, failures: 0 });
		expect(numbers(at)).toEqual(numbers(good));
		release(fx.path, "home:acme/api");
		const failed = await home.repo("acme", "api", { wait: true });
		expect(failed).toMatchObject({
			refreshing: false,
			complete: true,
			error: expect.stringMatching(/rate limit/i),
			failures: 1,
			refreshedAt: good.refreshedAt,
		});
		expect(numbers(failed)).toEqual(numbers(good));
		expect(listReads(fx.ghLog())).toEqual(["api", "api"]);
		// One failure: 4 min from the failed read's end. Asks inside it read nothing.
		clock.now += 4 * 60_000 - 1;
		const inside = await home.repo("acme", "api");
		expect(inside).toMatchObject({ refreshing: false, failures: 1 });
		expect(listReads(fx.ghLog())).toEqual(["api", "api"]);
	});

	it("two tabs and a wait ask during a held refresh share one read", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: many(3) } } });
		const { home, clock } = service();
		await load(home);
		clock.now += 3 * 60_000;
		fx.scenario({ hold: ["home:acme/api"] });
		const [a, b] = await Promise.all([
			home.repo("acme", "api"),
			home.repo("acme", "api"),
		]);
		expect(a.refreshing && b.refreshing).toBe(true);
		const waiting = tracked(home.repo("acme", "api", { wait: true }));
		await expect
			.poll(() => listReads(fx?.ghLog() ?? ""), { timeout: 20_000 })
			.toEqual(["api", "api"]);
		expect(waiting.done).toBe(false);
		release(fx.path, "home:acme/api");
		await expect.poll(() => waiting.done, { timeout: 20_000 }).toBe(true);
		expect(waiting.value?.refreshing).toBe(false);
		expect(listReads(fx.ghLog())).toEqual(["api", "api"]);
	});

	it("a PR whose updatedAt moved is read again in the background; a `wait` ask gets it once in", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: many(3) } } });
		const { home, clock } = service();
		await load(home);
		clock.now += 3 * 60_000;
		bumpHomePr(fx.path, "acme/api", 2, iso(clock.now - 1000), "bob");
		fx.scenario({ hold: ["home:acme/api"] });
		const at = await home.repo("acme", "api");
		expect(at.refreshing).toBe(true);
		expect(at.rows.find((r) => r.number === 2)?.updatedAt).toBe(
			iso(T0 - 2 * 60_000),
		);
		const waiting = home.repo("acme", "api", { wait: true });
		release(fx.path, "home:acme/api");
		const done = await waiting;
		expect(done.refreshing).toBe(false);
		expect(done.rows.find((r) => r.number === 2)?.updatedAt).toBe(
			iso(clock.now - 1000),
		);
		// Only the moved PR was read again (the others' facts are young).
		const read = [...fx.ghLog().matchAll(/p(\d+): pullRequest/g)].map((m) =>
			Number(m[1]),
		);
		expect(read.filter((n) => n === 2)).toHaveLength(2);
		expect(read.filter((n) => n !== 2).sort()).toEqual([1, 3]);
	});

	it("Refresh (fresh) still answers once its read is done", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: many(2) } } });
		const { home, clock } = service();
		await load(home);
		clock.now += 3 * 60_000;
		bumpHomePr(fx.path, "acme/api", 1, iso(clock.now - 1000), "bob");
		const r = await home.repo("acme", "api", { fresh: true });
		expect(r.refreshing).toBe(false);
		expect(r.rows.find((x) => x.number === 1)?.updatedAt).toBe(
			iso(clock.now - 1000),
		);
	});
});

describe("rows whose saved details are old (CAR-415, option B)", () => {
	it("old at staleDetailsMs, not a millisecond before: the details max age plus the longer of 30 min and refresh.minutes, plus 5 min", () => {
		for (const minutes of [2, 60]) {
			const at = staleDetailsMs(minutes);
			expect(detailsStale(T0 - at, T0, minutes)).toBe(true);
			expect(detailsStale(T0 - at + 1, T0, minutes)).toBe(false);
			expect(detailsStale(T0, T0, minutes)).toBe(false);
		}
		// Plus 5 min for a read's own duration (the period counts from its end).
		expect(staleDetailsMs(2)).toBe(DETAILS_MAX_AGE_MS + 35 * 60_000);
		expect(staleDetailsMs(60)).toBe(DETAILS_MAX_AGE_MS + 65 * 60_000);
	});

	const three = () =>
		[1, 2, 3].map((n) =>
			homePr({
				repo: "acme/api",
				number: n,
				author: "alice",
				updatedAt: iso(T0 - n * 60_000),
			}),
		);
	it("refresh.minutes = 60: a tab asking every refresh.minutes never sees a row greyed", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: three() } } });
		const { home, clock } = service({ minutes: 60 });
		await load(home);
		// Just short of each hour: a PR whose max age is 2 h is due only at
		// the ask after, 2 h 59 min after its read.
		for (let hour = 1; hour <= 6; hour++) {
			clock.now = T0 + hour * H - 60_000;
			const at = await home.repo("acme", "api");
			expect(
				at.rows.filter((r) => r.stale !== undefined),
				`at ${hour} h`,
			).toEqual([]);
			if (at.refreshing) await home.repo("acme", "api", { wait: true });
		}
	});

	/** PRs 1 and 3 read at T0, PR 2 an hour later; now past staleDetailsMs for 1 and 3 only. */
	async function aged() {
		const f = createHomeFixture({ repos: { "acme/api": { prs: three() } } });
		fx = f;
		const { home, clock } = service();
		await load(home);
		clock.now = T0 + H;
		bumpHomePr(f.path, "acme/api", 2, iso(clock.now - 1000), "bob");
		await home.repo("acme", "api", { fresh: true });
		clock.now = T0 + staleDetailsMs(2);
		return { f, home };
	}
	const staleOf = (r: RepoHome) =>
		Object.fromEntries(
			[...r.rows]
				.sort((a, b) => a.number - b.number)
				.map((x) => [x.number, x.stale ?? null]),
		);

	it("while its repo's refresh is out: old rows say refreshing, a fresh one nothing; done, none", async () => {
		const { f, home } = await aged();
		f.scenario({ hold: ["home:acme/api"] });
		const at = await home.repo("acme", "api");
		expect(at.refreshing).toBe(true);
		expect(staleOf(at)).toEqual({ 1: "refreshing", 2: null, 3: "refreshing" });
		release(f.path, "home:acme/api");
		const done = await home.repo("acme", "api", { wait: true });
		expect(done.refreshing).toBe(false);
		expect(staleOf(done)).toEqual({ 1: null, 2: null, 3: null });
	});

	it("a refresh that fails leaves the old rows unrefreshed (not greyed, not fresh)", async () => {
		const { f, home } = await aged();
		// Held: the plain ask's answer never races the failing read.
		f.scenario({ rateLimited: true, hold: ["home:acme/api"] });
		const at = await home.repo("acme", "api");
		expect(staleOf(at)).toEqual({ 1: "refreshing", 2: null, 3: "refreshing" });
		release(f.path, "home:acme/api");
		const failed = await home.repo("acme", "api", { wait: true });
		expect(failed).toMatchObject({
			refreshing: false,
			error: expect.stringMatching(/rate limit/i),
		});
		expect(staleOf(failed)).toEqual({
			1: "unrefreshed",
			2: null,
			3: "unrefreshed",
		});
	});
});
