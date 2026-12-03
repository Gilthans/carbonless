import { afterEach, describe, expect, it, vi } from "vitest";
import { homePr, release } from "../../../test/fake-gh/scenario";
import {
	createHomeFixture,
	type HomeFixture,
} from "../../../test/home-fixture";
import type { TurnAnswer } from "../../shared/extension.js";
import {
	type HomeConfig,
	HomeService,
	TURN_REFRESH_MS,
} from "./homeService.js";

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

function service(repos: string[], minutes = 2) {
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
		await expect.poll(() => listReads().sort(), POLL).toEqual(["api", "web"]);
		await expect.poll(async () => (await home.turnCounts()).mine, POLL).toBe(1);
		expect(await home.turnCounts()).toMatchObject({ pending: true, others: 2 });
		release(fx.path, "home:acme/web");
		await expect
			.poll(async () => (await home.turnCounts()).pending, POLL)
			.toBe(false);
		expect((await home.turnCounts()).others).toBe(3);
	});

	it("answers at once while gh is held", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: turnPrs() } },
			hold: ["home"],
		});
		const { home } = service(["acme/api"]);
		expect(await home.turnCounts()).toMatchObject({
			pending: true,
			mine: 0,
			others: 0,
			asOf: null,
		});
		await expect.poll(() => listReads(), POLL).toEqual(["api"]);
		// Still held: asking again answers at once, without a second read.
		expect((await home.turnCounts()).pending).toBe(true);
		expect(listReads()).toEqual(["api"]);
		release(fx.path, "home");
	});

	it("counts a failed never-read repo in failed, not pending", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: turnPrs() } },
			// acme/web isn't in the scenario: its list read fails.
		});
		const { home } = service(["acme/api", "acme/web"]);
		await home.turnCounts();
		await expect
			.poll(async () => (await home.turnCounts()).failed, POLL)
			.toBe(1);
		expect(await home.turnCounts()).toMatchObject({
			pending: false,
			failed: 1,
			mine: 1,
			others: 2,
		});
	});

	it("says gh is unreadable when the viewer can't be read", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: turnPrs() } },
			loggedOut: true,
		});
		const { home } = service(["acme/api"]);
		expect(await home.turnCounts()).toEqual({
			mine: 0,
			others: 0,
			pending: false,
			asOf: null,
			failed: 0,
			gh: "unreadable",
		});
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
