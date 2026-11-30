import { afterEach, describe, expect, it, vi } from "vitest";
import { homePr } from "../../../test/fake-gh/scenario";
import {
	createHomeFixture,
	type HomeFixture,
} from "../../../test/home-fixture";
import { type HomeConfig, HomeService } from "../home/homeService";
import { applyHandoff, passTurn, planHandoff } from "./handoff";

// Each fake gh call is a node process: give a loaded machine time.
vi.setConfig({ testTimeout: 30_000 });

const plan = (p: Partial<Parameters<typeof planHandoff>[0]>) =>
	planHandoff({
		viewer: "alice",
		author: "ann",
		holders: [],
		pending: [],
		next: [],
		afterReview: false,
		...p,
	});

describe("planHandoff", () => {
	it("a reviewer approving with another reviewer pending withdraws nobody", () => {
		// Alice approved: GitHub dropped her request; Bob is still asked.
		expect(
			plan({
				viewer: "alice",
				holders: ["alice", "bob"],
				pending: ["bob"],
				next: ["ann", "bob"],
				afterReview: true,
			}),
		).toEqual({ withdraw: [], request: [] });
	});

	it("the author handing to an already-pending reviewer withdraws and re-requests them", () => {
		expect(
			plan({
				viewer: "ann",
				holders: ["ann"],
				pending: ["Alice"],
				next: ["alice", "bob"],
			}),
		).toEqual({ withdraw: ["alice"], request: ["alice", "bob"] });
	});

	it("a reviewer removing themselves withdraws their own request", () => {
		expect(
			plan({
				viewer: "alice",
				holders: ["alice", "bob"],
				pending: ["alice", "bob"],
				next: ["bob"],
			}),
		).toEqual({ withdraw: ["alice"], request: [] });
	});

	it("a reviewer passing to someone new requests them and withdraws themselves", () => {
		expect(
			plan({
				viewer: "alice",
				holders: ["alice"],
				pending: ["alice"],
				next: ["carol", "acme/core"],
			}),
		).toEqual({ withdraw: ["alice"], request: ["carol", "acme/core"] });
	});

	it("a reviewer keeping their turn after a review re-requests themselves", () => {
		expect(
			plan({
				viewer: "alice",
				holders: ["alice"],
				pending: [],
				next: ["ann", "alice"],
				afterReview: true,
			}),
		).toEqual({ withdraw: [], request: ["alice"] });
	});

	it("an unchanged line plans no writes for a reviewer", () => {
		expect(
			plan({
				viewer: "alice",
				holders: ["alice", "bob"],
				pending: ["alice", "bob"],
				next: ["alice", "bob"],
			}),
		).toEqual({ withdraw: [], request: [] });
	});

	it("the author is never in a plan", () => {
		const p = plan({
			viewer: "alice",
			author: "Ann",
			holders: ["ann", "alice"],
			pending: ["alice"],
			next: ["ann", "ANN"],
		});
		expect([...p.withdraw, ...p.request]).not.toContainEqual(
			expect.stringMatching(/^ann$/i),
		);
		expect(p).toEqual({ withdraw: ["alice"], request: [] });
		// The author passing: never written either.
		expect(
			plan({ viewer: "ann", holders: ["ann"], next: ["ann", "bob"] }),
		).toEqual({ withdraw: [], request: ["bob"] });
	});

	it("withdraws only pending holders taken off the line, never anyone else", () => {
		// Carol is pending but not a holder (a draft's leftover, say): kept.
		expect(
			plan({
				viewer: "ann",
				holders: ["bob", "ann"],
				pending: ["bob", "carol"],
				next: ["dave"],
			}),
		).toEqual({ withdraw: ["bob"], request: ["dave"] });
	});
});

let fx: HomeFixture | undefined;
afterEach(async () => {
	await fx?.cleanup();
	fx = undefined;
});

const ref = { owner: "acme", repo: "api", number: 1 };

function homeOf(): HomeService {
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
	});
}

describe("applyHandoff and passTurn, through the fake gh", () => {
	it("applyHandoff returns GitHub's message on a refused request and still runs the rest", async () => {
		fx = createHomeFixture({
			repos: {
				"acme/api": {
					prs: [
						homePr({
							repo: "acme/api",
							number: 1,
							author: "ann",
							requested: ["alice"],
						}),
					],
				},
			},
			failNext: {
				op: "requested_reviewers",
				status: 422,
				message: "Reviews may only be requested from collaborators.",
			},
		});
		const failed = await applyHandoff(ref, {
			withdraw: ["alice"],
			request: ["alice", "acme/core"],
		});
		expect(failed).toBe("Reviews may only be requested from collaborators.");
		// Exactly these writes, the withdrawal first; the request still went.
		expect(fx.current().requestWrites).toEqual([
			{ method: "DELETE", number: 1, reviewers: ["alice"], team_reviewers: [] },
			{
				method: "POST",
				number: 1,
				reviewers: ["alice"],
				team_reviewers: ["core"],
			},
		]);
		const node = fx.current().repos?.["acme/api"]?.prs[0];
		expect(
			node?.reviewRequests.nodes.map(
				(n) => n.requestedReviewer.login ?? n.requestedReviewer.slug,
			),
		).toEqual(["alice", "core"]);
	});

	it("an empty plan writes nothing", async () => {
		fx = createHomeFixture({ repos: {} });
		expect(await applyHandoff(ref, { withdraw: [], request: [] })).toBeNull();
		expect(fx.ghLog()).toBe("");
	});

	it("passTurn: the author's pass re-sends a pending request and answers the new set", async () => {
		fx = createHomeFixture({
			user: { login: "ann" },
			repos: {
				"acme/api": {
					prs: [
						homePr({
							repo: "acme/api",
							number: 1,
							author: "ann",
							requested: ["bob"],
							requestEvents: [
								{ who: "bob", by: "ann", at: "2026-10-01T00:00:00Z" },
							],
						}),
					],
				},
			},
		});
		const home = homeOf();
		const before = await home.attentionOf("acme", "api", 1);
		expect(before.holders.map((h) => h.login)).toEqual(["bob"]);
		const answer = await passTurn(home, ref, "ann", ["bob", "carol"]);
		expect(answer.failed).toBeUndefined();
		expect(fx.current().requestWrites).toEqual([
			{ method: "DELETE", number: 1, reviewers: ["bob"], team_reviewers: [] },
			{
				method: "POST",
				number: 1,
				reviewers: ["bob", "carol"],
				team_reviewers: [],
			},
		]);
		expect(answer.attention.holders.map((h) => [h.login, h.kind])).toEqual([
			["bob", "rerequested"],
			["carol", "requested"],
		]);
	});

	it("passTurn: a refused write answers GitHub's message with the set as it is", async () => {
		fx = createHomeFixture({
			user: { login: "bob" },
			repos: {
				"acme/api": {
					prs: [
						homePr({
							repo: "acme/api",
							number: 1,
							author: "ann",
							requested: ["bob"],
						}),
					],
				},
			},
			failNext: { op: "requested_reviewers", status: 403 },
		});
		const answer = await passTurn(homeOf(), ref, "bob", ["carol"]);
		expect(answer.failed).toBe("Resource not accessible by integration");
		// The request for carol was refused: bob's own request stays.
		expect(fx.current().requestWrites).toEqual([
			{ method: "POST", number: 1, reviewers: ["carol"], team_reviewers: [] },
		]);
		expect(answer.attention.holders.map((h) => h.login)).toEqual(["bob"]);
	});
});
