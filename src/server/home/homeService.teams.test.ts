import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { homePr, release } from "../../../test/fake-gh/scenario";
import {
	createHomeFixture,
	type HomeFixture,
} from "../../../test/home-fixture";
import type { RepoHome } from "../../shared/home.js";
import { type HomeConfig, HomeService } from "./homeService.js";
import { HomePeople } from "./people.js";
import { TEAMS_MAX_AGE_MS, ViewerTeams } from "./teams.js";

// Home's teams list (CAR-417): kept across reads and restarts, read again
// in the background; only a first read is waited for.

// Each fake gh call is a node process: give a loaded machine time.
vi.setConfig({ testTimeout: 30_000 });

const T0 = Date.parse("2026-12-02T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

let fx: HomeFixture | undefined;
afterEach(async () => {
	if (fx) release(fx.path, "teams");
	await fx?.cleanup();
	fx = undefined;
});

/** #3 asks only acme/backend: up for grabs for its members, else Other. */
function fixture(viewerTeams: string[] | null = ["acme/backend"]) {
	fx = createHomeFixture({
		repos: {
			"acme/api": {
				prs: [
					homePr({
						repo: "acme/api",
						number: 3,
						author: "bob",
						requested: ["acme/backend"],
						updatedAt: iso(T0 - 60_000),
					}),
				],
			},
		},
		viewerTeams,
		orgMembers: { acme: ["Octo", "zed"] },
	});
	return fx;
}

function service(clock: { now: number }, teams: ViewerTeams) {
	const config: HomeConfig = {
		views: [{ name: "My PRs", repos: ["acme/api"] }],
		refresh: { minutes: 2 },
	};
	return new HomeService({
		config: {
			read: async () => ({ config, problems: [] }),
			update: async () => config,
		},
		started: { list: async () => [] },
		now: () => clock.now,
		teams,
	});
}

const sectionOf3 = (r: RepoHome) => r.rows.find((x) => x.number === 3)?.section;
const lines = (re: RegExp) =>
	(fx?.ghLog() ?? "").split("\n").filter((l) => re.test(l));
const teamReads = () => lines(/organizations/).length;
const listReads = () => lines(/-F withOpen=/).length;
const teamsFileIn = (f: HomeFixture) =>
	join(process.env.XDG_CACHE_HOME ?? join(f.path, ".."), "teams.json");

describe("Home's teams list", () => {
	it("once old, a repo read answers from the kept list while the teams are read again (held), and the new list shows on the next answer with no list query", async () => {
		const f = fixture();
		const clock = { now: T0 };
		const teams = new ViewerTeams({ now: () => clock.now });
		const home = service(clock, teams);
		expect(sectionOf3(await home.repo("acme", "api"))).toBe("grabs");
		expect(teamReads()).toBe(1);

		clock.now = T0 + TEAMS_MAX_AGE_MS;
		f.scenario({ hold: ["teams"], viewerTeams: [] });
		// Before CAR-417 this waited for the held teams query.
		const answer = await home.repo("acme", "api", { fresh: true });
		expect(sectionOf3(answer)).toBe("grabs");
		expect(answer.error).toBe(null);
		await vi.waitFor(() => expect(teamReads()).toBe(2));
		const lists = listReads();
		expect(lists).toBe(2);

		release(f.path, "teams");
		await teams.flushed();
		expect(teams.changes).toBe(2);
		// Folded with the new list; nothing more read from GitHub.
		expect(sectionOf3(await home.repo("acme", "api"))).toBe("other");
		expect(listReads()).toBe(lists);
		expect(teamReads()).toBe(2);
	});

	it("an unchanged list read again re-reads nothing else", async () => {
		fixture();
		const clock = { now: T0 };
		const teams = new ViewerTeams({ now: () => clock.now });
		const home = service(clock, teams);
		await home.repo("acme", "api");
		clock.now = T0 + TEAMS_MAX_AGE_MS;
		await home.repo("acme", "api", { fresh: true });
		await teams.flushed();
		expect(teamReads()).toBe(2);
		expect(teams.changes).toBe(1);
		const lists = listReads();
		expect(sectionOf3(await home.repo("acme", "api"))).toBe("grabs");
		expect(listReads()).toBe(lists);
	});

	it("a restart answers from the kept file while the teams query is held", async () => {
		const f = fixture();
		const clock = { now: T0 };
		const file = teamsFileIn(f);
		const before = new ViewerTeams({ file, now: () => clock.now });
		await service(clock, before).repo("acme", "api");
		await before.flushed();
		expect(existsSync(file)).toBe(true);

		// Within the age: not read at all.
		const fresh = new ViewerTeams({ file, now: () => clock.now });
		expect(sectionOf3(await service(clock, fresh).repo("acme", "api"))).toBe(
			"grabs",
		);
		expect(teamReads()).toBe(1);

		clock.now = T0 + TEAMS_MAX_AGE_MS;
		f.scenario({ hold: ["teams"] });
		const after = new ViewerTeams({ file, now: () => clock.now });
		expect(sectionOf3(await service(clock, after).repo("acme", "api"))).toBe(
			"grabs",
		);
		await vi.waitFor(() => expect(teamReads()).toBe(2));
		release(f.path, "teams");
		await after.flushed();
	});

	it("an unreadable file is no list: the first read waits for the teams", async () => {
		const f = fixture();
		const clock = { now: T0 };
		const file = teamsFileIn(f);
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, "not json");
		f.scenario({ hold: ["teams"] });
		const teams = new ViewerTeams({ file, now: () => clock.now });
		let answered = false;
		const answer = service(clock, teams)
			.repo("acme", "api")
			.then((r) => {
				answered = true;
				return r;
			});
		await vi.waitFor(() => expect(teamReads()).toBe(1));
		expect(answered).toBe(false);
		release(f.path, "teams");
		expect(sectionOf3(await answer)).toBe("grabs");
	});

	it("a first read sends the teams query alongside the PR list, and answers once both are in", async () => {
		const f = fixture();
		f.scenario({ hold: ["teams"] });
		const clock = { now: T0 };
		const home = service(clock, new ViewerTeams({ now: () => clock.now }));
		let answered = false;
		const answer = home.repo("acme", "api").then((r) => {
			answered = true;
			return r;
		});
		// Before: the list waited for the held teams query.
		await vi.waitFor(
			() => {
				expect(teamReads()).toBe(1);
				expect(listReads()).toBe(1);
			},
			{ timeout: 10_000, interval: 50 },
		);
		expect(answered).toBe(false);
		release(f.path, "teams");
		expect(sectionOf3(await answer)).toBe("grabs");
	});

	it("teams and the waiting-on suggestions' orgs come from one org query", async () => {
		fixture();
		const clock = { now: T0 };
		const teams = new ViewerTeams({ now: () => clock.now });
		const home = service(clock, teams);
		const people = new HomePeople(home, { now: () => clock.now });
		await home.repo("acme", "api");
		const r = await vi.waitFor(
			async () => {
				const got = await people.people("ze");
				if (got.pending || got.close.length === 0) throw new Error("pending");
				return got;
			},
			{ timeout: 10_000, interval: 50 },
		);
		expect(r.close.map((p) => p.login)).toEqual(["zed"]);
		expect(teamReads()).toBe(1);
	});

	it("Home's reset forgets the kept list, on disk too", async () => {
		const f = fixture();
		const clock = { now: T0 };
		const file = teamsFileIn(f);
		const teams = new ViewerTeams({ file, now: () => clock.now });
		const home = service(clock, teams);
		await home.repo("acme", "api");
		await teams.flushed();
		expect(existsSync(file)).toBe(true);
		home.reset();
		await teams.flushed();
		expect(existsSync(file)).toBe(false);
		expect(teams.teams("Octo")).toBe(null);
	});
});
