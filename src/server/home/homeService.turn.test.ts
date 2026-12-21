import { afterEach, describe, expect, it, vi } from "vitest";
import { homePr, release } from "../../../test/fake-gh/scenario";
import {
	createHomeFixture,
	type HomeFixture,
} from "../../../test/home-fixture";
import type { TurnAnswer } from "../../shared/extension.js";
import { VIEWER_TTL_MS, ViewerCache } from "../viewerCache.js";
import {
	type HomeConfig,
	HomeService,
	TURN_REFRESH_MS,
} from "./homeService.js";
import { fetchViewer } from "./prFacts.js";

// Each fake gh call is a node process: give a loaded machine time.
vi.setConfig({ testTimeout: 30_000 });

const T0 = Date.parse("2026-12-03T12:00:00Z");
const H = 3_600_000;
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const POLL = { timeout: 20_000 };

let fx: HomeFixture | undefined;
afterEach(async () => {
	await fx?.cleanup();
	fx = undefined;
});

function service(
	repos: string[],
	minutes = 2,
	viewers?: ViewerCache | ((now: () => number) => ViewerCache),
) {
	const clock = { now: T0 };
	let config: HomeConfig = {
		views: [{ name: "My PRs", repos }],
		refresh: { minutes },
	};
	const home = new HomeService({
		config: {
			read: async () => ({ config, problems: [] as string[] }),
			update: async (change: (c: HomeConfig) => HomeConfig) => {
				config = change(config);
				return config;
			},
		},
		started: { list: async () => [] },
		now: () => clock.now,
		...(viewers && {
			viewers:
				typeof viewers === "function" ? viewers(() => clock.now) : viewers,
		}),
	});
	return { home, clock };
}

/** The fake gh's calls of Home's list query, one per repo read. */
const listReads = () =>
	[...(fx?.ghLog() ?? "").matchAll(/-f name=(\S+) -F withOpen=/g)].map(
		(m) => m[1],
	);

/** Asks until every view repo has answered (the reads run in the background). */
async function settled(home: HomeService): Promise<TurnAnswer> {
	let answer = await home.turnCounts();
	await expect
		.poll(async () => {
			answer = await home.turnCounts();
			return answer.pending;
		}, POLL)
		.toBe(false);
	return answer;
}

const turnPrs = () => [
	// The viewer's own, changes requested: theirs.
	homePr({
		repo: "acme/api",
		number: 1,
		author: "Octo",
		requestEvents: [{ who: "bob", by: "Octo", at: iso(T0 - 3 * H) }],
		reviews: [
			{ login: "bob", state: "CHANGES_REQUESTED", at: iso(T0 - 2 * H) },
		],
	}),
	homePr({ repo: "acme/api", number: 2, author: "alice", requested: ["octo"] }),
	homePr({ repo: "acme/api", number: 3, author: "carol", requested: ["octo"] }),
];

describe("HomeService.turnCounts", () => {
	it("counts mine and others from the turn section", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: turnPrs() } } });
		const { home } = service(["acme/api"]);
		expect(await settled(home)).toMatchObject({
			mine: 1,
			others: 2,
			pending: false,
			failed: 0,
			gh: "ok",
		});
	});

	it("leaves snoozed out and counts a woken snooze", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: turnPrs() } } });
		const { home, clock } = service(["acme/api"]);
		await settled(home);
		await home.annotate("acme", "api", 3, {
			op: "snooze",
			until: iso(T0 + H),
			wakeOnActivity: false,
		});
		expect((await home.turnCounts()).others).toBe(1);
		clock.now = T0 + H;
		expect((await home.turnCounts()).others).toBe(2);
	});

	it("ignores a team-held turn, merged and closed PRs", async () => {
		fx = createHomeFixture({
			repos: {
				"acme/api": {
					prs: [
						homePr({
							repo: "acme/api",
							number: 1,
							author: "alice",
							requested: ["acme/backend"],
						}),
						homePr({
							repo: "acme/api",
							number: 2,
							author: "alice",
							requested: ["octo"],
							state: "MERGED",
							closedAt: iso(T0 - H),
						}),
						homePr({
							repo: "acme/api",
							number: 3,
							author: "alice",
							requested: ["octo"],
							state: "CLOSED",
							closedAt: iso(T0 - H),
						}),
					],
				},
			},
			viewerTeams: ["acme/backend"],
		});
		const { home } = service(["acme/api"]);
		expect(await settled(home)).toMatchObject({ mine: 0, others: 0 });
	});

	it("is pending until every view repo has its first answer", async () => {
		fx = createHomeFixture({
			repos: {
				"acme/api": { prs: turnPrs() },
				"acme/web": {
					prs: [
						homePr({
							repo: "acme/web",
							number: 1,
							author: "dana",
							requested: ["octo"],
						}),
					],
				},
			},
			hold: ["home:acme/web"],
		});
		const { home } = service(["acme/api", "acme/web"]);
		await home.turnCounts();
		await expect.poll(async () => (await home.turnCounts()).mine, POLL).toBe(1);
		expect(await home.turnCounts()).toMatchObject({ pending: true, others: 2 });
		release(fx.path, "home:acme/web");
		await expect
			.poll(async () => (await home.turnCounts()).pending, POLL)
			.toBe(false);
		expect((await home.turnCounts()).others).toBe(3);
	});

	it("answers at once while every gh call is held, the viewer's too", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: turnPrs() } },
			hold: ["home"],
		});
		// The fake gh can't hold `api user`: a login read that never ends.
		let viewerReads = 0;
		const viewers = new ViewerCache({
			read: () => {
				viewerReads++;
				return new Promise(() => {});
			},
		});
		const { home } = service(["acme/api"], 2, viewers);
		const first = await home.turnCounts();
		expect(first).toEqual({
			mine: 0,
			others: 0,
			pending: true,
			asOf: null,
			failed: 0,
			gh: "ok",
		});
		// Asked again while the login read is out: at once, no second read.
		expect((await home.turnCounts()).pending).toBe(true);
		expect(viewerReads).toBe(1);
		expect(listReads()).toEqual([]);
	});

	it("answers at once while the repo reads are held", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: turnPrs() } },
			hold: ["home"],
		});
		const { home } = service(["acme/api"]);
		await expect
			.poll(async () => {
				await home.turnCounts();
				return listReads();
			}, POLL)
			.toEqual(["api"]);
		// Still held: asking again answers at once, without a second read.
		expect(await home.turnCounts()).toMatchObject({
			pending: true,
			mine: 0,
			others: 0,
			asOf: null,
		});
		expect(listReads()).toEqual(["api"]);
		release(fx.path, "home");
	});

	it("counts a failed never-read repo in failed, not pending", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: turnPrs() } },
			// acme/web isn't in the scenario: its list read fails.
			// acme/api's read held: its answer comes after the failure, as the
			// reads race otherwise (CAR-494).
			hold: ["home:acme/api"],
		});
		const { home } = service(["acme/api", "acme/web"]);
		await home.turnCounts();
		await expect
			.poll(async () => (await home.turnCounts()).failed, POLL)
			.toBe(1);
		// Pending still, for acme/api alone.
		expect((await home.turnCounts()).pending).toBe(true);
		release(fx.path, "home:acme/api");
		// Once it answers, the failed repo keeps nothing pending.
		expect(await settled(home)).toMatchObject({
			pending: false,
			failed: 1,
			mine: 1,
			others: 2,
		});
	});

	it("says gh is unreadable when the viewer can't be read, retrying only after the interval", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: turnPrs() } },
			loggedOut: true,
		});
		// gh's own `api user` call (the fake gh when logged out).
		let reads = 0;
		const userReads = () => reads;
		const viewers = new ViewerCache({
			read: () => {
				reads++;
				return fetchViewer();
			},
		});
		const { home, clock } = service(["acme/api"], 2, viewers);
		// The first answer doesn't wait for the login read.
		expect((await home.turnCounts()).gh).toBe("ok");
		await expect
			.poll(async () => (await home.turnCounts()).gh, POLL)
			.toBe("unreadable");
		expect(await home.turnCounts()).toEqual({
			mine: 0,
			others: 0,
			pending: false,
			asOf: null,
			failed: 0,
			gh: "unreadable",
		});
		expect(userReads()).toBe(1);
		clock.now = T0 + TURN_REFRESH_MS - 1;
		await home.turnCounts();
		expect(userReads()).toBe(1);
		clock.now = T0 + TURN_REFRESH_MS;
		await home.turnCounts();
		await expect.poll(userReads, POLL).toBe(2);
		expect(listReads()).toEqual([]);
	});

	it("follows an account switch within the viewer's TTL, never waiting on the read", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: turnPrs() } } });
		let reads = 0;
		let login = "Octo";
		const { home, clock } = service(
			["acme/api"],
			2,
			(now) =>
				new ViewerCache({
					now,
					read: async () => {
						reads++;
						return { login, avatarUrl: "" };
					},
				}),
		);
		expect(await settled(home)).toMatchObject({ mine: 1, others: 2 });
		expect(reads).toBe(1);
		// Within the TTL: asking again costs no login read.
		clock.now = T0 + VIEWER_TTL_MS - 1;
		await home.turnCounts();
		await home.turnCounts();
		expect(reads).toBe(1);
		// Past it, with another account: this answer is still the old
		// login's, and the next one the new login's.
		login = "nobody";
		clock.now = T0 + VIEWER_TTL_MS + 1;
		expect(await home.turnCounts()).toMatchObject({ mine: 1, others: 2 });
		await expect.poll(async () => (await home.turnCounts()).mine, POLL).toBe(0);
		expect(await home.turnCounts()).toMatchObject({ mine: 0, others: 0 });
		expect(reads).toBe(2);
	});

	it("asOf is the oldest counted repo's read time", async () => {
		fx = createHomeFixture({
			repos: {
				"acme/api": { prs: turnPrs() },
				"acme/web": { prs: [] },
			},
		});
		const { home, clock } = service(["acme/api", "acme/web"]);
		await settled(home);
		// api is read again 11 minutes later; web stays at T0.
		clock.now = T0 + 11 * MIN;
		await home.repo("acme", "api", { fresh: true });
		const answer = await home.turnCounts();
		expect(answer.asOf).toBe(iso(T0));
	});

	describe("refresh rule", () => {
		it("reads again only from 10 minutes on, once per repo however many ask", async () => {
			fx = createHomeFixture({
				repos: {
					"acme/api": { prs: turnPrs() },
					"acme/web": { prs: [] },
				},
			});
			const { home, clock } = service(["acme/api", "acme/web"]);
			await settled(home);
			const first = listReads().length;
			expect(first).toBe(2);

			clock.now = T0 + 9 * MIN;
			await home.turnCounts();
			expect(listReads()).toHaveLength(first);

			clock.now = T0 + TURN_REFRESH_MS;
			await home.turnCounts();
			await expect.poll(() => listReads().length, POLL).toBe(first + 2);

			// Three asks at once, 10 minutes after that read: one read per repo.
			clock.now = T0 + 2 * TURN_REFRESH_MS;
			await Promise.all([
				home.turnCounts(),
				home.turnCounts(),
				home.turnCounts(),
			]);
			await expect.poll(() => listReads().length, POLL).toBe(first + 4);
			await home.turnCounts();
			expect(listReads()).toHaveLength(first + 4);
		});

		it("refresh.minutes 30 raises the interval", async () => {
			fx = createHomeFixture({ repos: { "acme/api": { prs: turnPrs() } } });
			const { home, clock } = service(["acme/api"], 30);
			await settled(home);
			clock.now = T0 + TURN_REFRESH_MS;
			await home.turnCounts();
			expect(listReads()).toHaveLength(1);
			clock.now = T0 + 30 * MIN;
			await home.turnCounts();
			await expect.poll(() => listReads().length, POLL).toBe(2);
		});

		it("ageForTests(600000) makes the next ask start a refresh", async () => {
			fx = createHomeFixture({ repos: { "acme/api": { prs: turnPrs() } } });
			const { home } = service(["acme/api"]);
			await settled(home);
			await home.turnCounts();
			expect(listReads()).toHaveLength(1);
			home.ageForTests(TURN_REFRESH_MS);
			await home.turnCounts();
			await expect.poll(() => listReads().length, POLL).toBe(2);
		});
	});
});
