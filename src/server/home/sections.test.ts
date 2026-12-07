import { describe, expect, it } from "vitest";
import type { PrFacts, StartedReview } from "./facts.js";
import { RECENTLY_CLOSED_MS, sectionOf } from "./sections.js";

const NOW = Date.parse("2026-10-29T12:00:00Z");
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const person = (login: string) => ({ login, avatarUrl: `https://a/${login}` });

function pr(over: Partial<PrFacts> = {}): PrFacts {
	return {
		owner: "acme",
		repo: "api",
		number: 1,
		title: "A change",
		url: "https://github.com/acme/api/pull/1",
		author: person("alice"),
		draft: false,
		state: "OPEN",
		closedAt: null,
		headOid: "",
		updatedAt: iso(NOW - 1000),
		createdAt: iso(NOW - 2 * DAY),
		checks: null,
		decision: null,
		unresolvedThreads: 0,
		requested: { users: [], teams: [] },
		reviewers: [],
		lastActivity: {},
		attentionEvents: [],
		reviewsFrom: null,
		opinions: {},
		people: {},
		bots: [],
		...over,
	};
}

const started = (over: Partial<StartedReview> = {}): StartedReview => ({
	owner: "acme",
	repo: "api",
	number: 1,
	id: "01jbxxxxxxxxxxxxxxxxxxxxxx",
	pinnedHead: null,
	head: "a".repeat(40),
	asOf: null,
	coverage: { done: 1, total: 10, unit: "lines" },
	lastActedAt: iso(NOW - 5000),
	...over,
});

const VIEWER = "Octo";
const section = (
	p: PrFacts,
	s: StartedReview[] = [],
	teams: string[] | null = ["ACME/backend"],
) => sectionOf(p, VIEWER, teams, s, NOW);

describe("sectionOf", () => {
	it("Mine: the viewer is the author, drafts included, case-insensitive", () => {
		expect(section(pr({ author: person("octo") }))).toBe("mine");
		expect(section(pr({ author: person("OCTO"), draft: true }))).toBe("mine");
		// Requested from the viewer on their own PR: still Mine.
		expect(
			section(
				pr({
					author: person("octo"),
					requested: { users: ["Octo"], teams: [] },
				}),
			),
		).toBe("mine");
	});

	it("Reviewing: a review requested from the viewer directly", () => {
		expect(section(pr({ requested: { users: ["octo"], teams: [] } }))).toBe(
			"reviewing",
		);
	});

	it("asked only of the viewer's teams: up for grabs until someone reviews (owner, 2026-10-30)", () => {
		const team = { users: [], teams: ["acme/backend"] };
		// Nobody reviewed: grabs.
		expect(section(pr({ requested: team }))).toBe("grabs");
		// Someone reviewed: Other open.
		expect(section(pr({ requested: team, reviewers: ["bob"] }))).toBe("other");
		// Only a bot reviewed: still grabs.
		expect(
			section(
				pr({ requested: team, reviewers: ["copilot"], bots: ["copilot"] }),
			),
		).toBe("grabs");
		// The team and the viewer directly: Reviewing.
		expect(
			section(pr({ requested: { users: ["octo"], teams: ["acme/backend"] } })),
		).toBe("reviewing");
		// The viewer started it: Reviewing.
		expect(section(pr({ requested: team }), [started()])).toBe("reviewing");
		// The viewer reviewed it: Reviewing.
		expect(section(pr({ requested: team, reviewers: ["OCTO"] }))).toBe(
			"reviewing",
		);
		// A draft stays Other open.
		expect(section(pr({ requested: team, draft: true }))).toBe("other");
	});

	it("a team the viewer isn't in, or teams unknown: Other open, nobody asked the viewer", () => {
		const theirs = { users: [], teams: ["acme/frontend"] };
		expect(section(pr({ requested: theirs }))).toBe("other");
		// One of the viewer's teams and another: still someone else's ask.
		expect(
			section(
				pr({
					requested: { users: [], teams: ["acme/backend", "acme/frontend"] },
				}),
			),
		).toBe("other");
		// No read:org: a team request isn't the viewer's.
		expect(
			section(
				pr({ requested: { users: [], teams: ["acme/backend"] } }),
				[],
				null,
			),
		).toBe("other");
	});

	it("a bot's review doesn't count as someone reviewed", () => {
		expect(section(pr({ reviewers: ["copilot"], bots: ["copilot"] }))).toBe(
			"grabs",
		);
		expect(
			section(pr({ reviewers: ["copilot", "bob"], bots: ["copilot"] })),
		).toBe("other");
	});

	it("Reviewing: the viewer submitted a review or a review comment", () => {
		expect(section(pr({ reviewers: ["OCTO"] }))).toBe("reviewing");
	});

	it("Reviewing: the viewer started it in carbonless", () => {
		expect(section(pr(), [started()])).toBe("reviewing");
		// A draft too: started beats Other open.
		expect(section(pr({ draft: true }), [started()])).toBe("reviewing");
	});

	it("--as-of reviews never count as started", () => {
		expect(section(pr(), [started({ asOf: "2026-10-01T00:00:00Z" })])).toBe(
			"grabs",
		);
	});

	it("a pinned (--head) review counts as started", () => {
		expect(section(pr(), [started({ pinnedHead: "a".repeat(40) })])).toBe(
			"reviewing",
		);
	});

	it("a started PR goes through the same table: mine stays Mine, a merged one is closed", () => {
		const s = [started()];
		expect(section(pr({ author: person("octo") }), s)).toBe("mine");
		expect(section(pr(), s)).toBe("reviewing");
		expect(section(pr({ state: "MERGED", closedAt: iso(NOW - DAY) }), s)).toBe(
			"closed",
		);
	});

	it("Up for grabs: not mine, not a draft, no person requested, no review", () => {
		expect(section(pr())).toBe("grabs");
		expect(section(pr({ draft: true }))).toBe("other");
		expect(section(pr({ requested: { users: ["bob"], teams: [] } }))).toBe(
			"other",
		);
		expect(section(pr({ requested: { users: [], teams: ["acme/x"] } }))).toBe(
			"other",
		);
		expect(section(pr({ reviewers: ["bob"] }))).toBe("other");
	});

	it("Recently closed: merged or closed within 3 days, then dropped", () => {
		for (const state of ["MERGED", "CLOSED"] as const) {
			expect(section(pr({ state, closedAt: iso(NOW - DAY) }))).toBe("closed");
			expect(
				section(pr({ state, closedAt: iso(NOW - RECENTLY_CLOSED_MS + 1) })),
			).toBe("closed");
			expect(
				section(pr({ state, closedAt: iso(NOW - RECENTLY_CLOSED_MS - 1) })),
			).toBe(null);
			// The viewer's own closed PR is closed, not Mine.
			expect(
				section(pr({ state, closedAt: iso(NOW), author: person("octo") })),
			).toBe("closed");
		}
		// No date (GitHub gave none): not recent.
		expect(section(pr({ state: "MERGED", closedAt: null }))).toBe(null);
	});
});
