import { describe, expect, it } from "vitest";
import { homePr } from "../../../test/fake-gh/scenario";
import type { PrFacts } from "../home/facts.js";
import { mapPrNode } from "../home/prFacts.js";
import { foldAttention } from "./fold.js";

const t = (n: number) => `2026-11-0${n}T10:00:00Z`;

/** A PR's facts from homePr's options (author `ann` unless given). */
function facts(p: Partial<Parameters<typeof homePr>[0]> = {}): PrFacts {
	const pr = mapPrNode(
		"acme",
		"api",
		homePr({ repo: "acme/api", number: 1, author: "ann", ...p }),
	);
	if (!pr) throw new Error("no facts");
	return pr;
}

const holders = (pr: PrFacts) =>
	foldAttention(pr).holders.map((h) => [h.login, h.kind]);

describe("foldAttention: the spec's examples", () => {
	it("author opens a PR, no reviewers: author, request review", () => {
		const a = foldAttention(facts());
		expect(a.holders).toEqual([
			{
				login: "ann",
				kind: "request-review",
				reason: "request review",
				since: null,
			},
		]);
	});
	const requestAlice = { who: "alice", by: "ann", at: t(1) };
	it("author requests Alice: Alice", () => {
		const a = foldAttention(
			facts({ requested: ["alice"], requestEvents: [requestAlice] }),
		);
		expect(a.holders).toEqual([
			{
				login: "alice",
				kind: "requested",
				reason: "review requested by ann",
				since: t(1),
			},
		]);
	});
	it("Alice requests changes: author", () => {
		const a = foldAttention(
			facts({
				requestEvents: [requestAlice],
				reviews: [{ login: "alice", state: "CHANGES_REQUESTED", at: t(2) }],
			}),
		);
		expect(a.holders).toEqual([
			{
				login: "ann",
				kind: "changes-requested",
				reason: "changes requested by alice",
				since: t(2),
			},
		]);
	});
	it("author re-requests Alice: Alice", () => {
		const a = foldAttention(
			facts({
				requested: ["alice"],
				requestEvents: [requestAlice, { who: "alice", by: "ann", at: t(3) }],
				reviews: [{ login: "alice", state: "CHANGES_REQUESTED", at: t(2) }],
			}),
		);
		expect(a.holders).toEqual([
			{
				login: "alice",
				kind: "rerequested",
				reason: "review re-requested by ann",
				since: t(3),
			},
		]);
	});
	it("Alice approves: author, approved, merge", () => {
		const a = foldAttention(
			facts({
				requestEvents: [requestAlice],
				reviews: [{ login: "alice", state: "APPROVED", at: t(2) }],
			}),
		);
		expect(a.holders).toEqual([
			{ login: "ann", kind: "merge", reason: "approved, merge", since: t(2) },
		]);
	});
	it("author requests Alice and Bob; Alice approves, Bob still requested: Bob, author", () => {
		const pr = facts({
			requested: ["bob"],
			requestEvents: [requestAlice, { who: "bob", by: "ann", at: t(1) }],
			reviews: [{ login: "alice", state: "APPROVED", at: t(2) }],
		});
		expect(holders(pr)).toEqual([
			["bob", "requested"],
			["ann", "approved"],
		]);
		expect(foldAttention(pr).holders[1]?.reason).toBe("approved by alice");
	});
	it("Bob comments (a question) and keeps himself: Bob, author", () => {
		const pr = facts({
			requested: ["bob"],
			requestEvents: [
				{ who: "bob", by: "ann", at: t(1) },
				{ who: "bob", by: "bob", at: t(3) },
			],
			reviews: [{ login: "bob", state: "COMMENTED", at: t(2), body: "why?" }],
		});
		expect(holders(pr)).toEqual([
			["ann", "commented"],
			["bob", "kept"],
		]);
		const a = foldAttention(pr);
		expect(a.holders.map((h) => h.reason)).toEqual([
			"bob commented",
			"kept their turn",
		]);
	});
	it("author requests Alice, then withdraws the request: author, nobody else", () => {
		const a = foldAttention(
			facts({
				requestEvents: [
					requestAlice,
					{ who: "alice", by: "ann", at: t(2), removed: true },
				],
			}),
		);
		expect(a.holders).toEqual([
			{ login: "ann", kind: "nobody-else", reason: "nobody else", since: t(2) },
		]);
	});
});

describe("foldAttention: rules", () => {
	it("merged and closed give no holders", () => {
		for (const state of ["MERGED", "CLOSED"] as const) {
			const a = foldAttention(
				facts({
					state,
					requested: ["alice"],
					requestEvents: [{ who: "alice", by: "ann", at: t(1) }],
				}),
			);
			expect(a.holders).toEqual([]);
			expect(a.state).toBe(state);
		}
	});
	it("a draft gives the author alone, kind draft, even with requests pending", () => {
		const a = foldAttention(
			facts({
				draft: true,
				requested: ["alice", "acme/backend"],
				requestEvents: [{ who: "alice", by: "ann", at: t(1) }],
			}),
		);
		expect(a.holders).toEqual([
			{ login: "ann", kind: "draft", reason: "draft", since: null },
		]);
		expect(a.draft).toBe(true);
	});
	it("a request the author makes takes the author out", () => {
		const pr = facts({
			requested: ["bob"],
			requestEvents: [{ who: "bob", by: "ann", at: t(3) }],
			reviews: [{ login: "alice", state: "CHANGES_REQUESTED", at: t(2) }],
		});
		expect(holders(pr)).toEqual([["bob", "requested"]]);
	});
	it("a request by a reviewer for someone else leaves the author as is", () => {
		const pr = facts({
			requested: ["bob"],
			requestEvents: [{ who: "bob", by: "alice", at: t(3) }],
			reviews: [{ login: "alice", state: "CHANGES_REQUESTED", at: t(2) }],
		});
		expect(holders(pr)).toEqual([
			["ann", "changes-requested"],
			["bob", "requested"],
		]);
		expect(foldAttention(pr).holders[1]?.reason).toBe(
			"review requested by alice",
		);
	});
	it("a Comment without a summary doesn't hand off; with one it does", () => {
		const without = facts({
			requested: ["alice"],
			requestEvents: [{ who: "alice", by: "ann", at: t(1) }],
			reviews: [{ login: "alice", state: "COMMENTED", at: t(2) }],
		});
		expect(holders(without)).toEqual([["alice", "requested"]]);
		const withSummary = facts({
			requestEvents: [{ who: "alice", by: "ann", at: t(1) }],
			reviews: [{ login: "alice", state: "COMMENTED", at: t(2), body: "ok" }],
		});
		expect(holders(withSummary)).toEqual([["ann", "commented"]]);
	});
	it("a dismissed review hands off as reviewed", () => {
		const pr = facts({
			requestEvents: [{ who: "alice", by: "ann", at: t(1) }],
			reviews: [{ login: "alice", state: "DISMISSED", at: t(2) }],
		});
		expect(foldAttention(pr).holders).toEqual([
			{ login: "ann", kind: "reviewed", reason: "alice reviewed", since: t(2) },
		]);
	});
	it("the author's own review changes nothing", () => {
		const pr = facts({
			requested: ["alice"],
			requestEvents: [{ who: "alice", by: "ann", at: t(1) }],
			reviews: [{ login: "ann", state: "COMMENTED", at: t(2), body: "note" }],
		});
		expect(holders(pr)).toEqual([["alice", "requested"]]);
	});
	it("bots' events are ignored and a requested bot never holds", () => {
		const pr = facts({
			requested: ["alice", "lint[bot]"],
			requestEvents: [
				{ who: "alice", by: "ann", at: t(1) },
				{ who: "alice", by: "ci[bot]", at: t(2), removed: true, byBot: true },
				{ who: "lint[bot]", by: "ann", at: t(2) },
			],
			reviews: [
				{ login: "copilot", bot: true, state: "CHANGES_REQUESTED", at: t(3) },
				{ login: "lint[bot]", state: "APPROVED", at: t(3) },
			],
		});
		expect(holders(pr)).toEqual([["alice", "requested"]]);
		expect(foldAttention(pr).reviewers.map((r) => r.login)).toEqual(["alice"]);
	});
	it("assignment-like events GitHub gives in the window are ignored", () => {
		const pr = facts({ requested: ["alice"], requestEvents: [] });
		pr.attentionEvents.unshift({
			// An unknown type (e.g. assigned) a future query might carry.
			type: "assigned",
			who: "zed",
			by: "ann",
			at: t(1),
		} as unknown as PrFacts["attentionEvents"][number]);
		expect(holders(pr)).toEqual([
			["ann", "author"],
			["alice", "pending"],
		]);
	});
	it("a pending request missing from a truncated window is seeded, kind pending, since null", () => {
		// Truncated: the window holds only a later review by someone else.
		const pr = facts({
			requested: ["alice", "acme/backend"],
			requestEvents: [],
			reviews: [{ login: "carl", state: "APPROVED", at: t(5) }],
		});
		expect(foldAttention(pr).holders).toEqual([
			{
				login: "ann",
				kind: "approved",
				reason: "approved by carl",
				since: t(5),
			},
			{
				login: "alice",
				kind: "pending",
				reason: "review requested",
				since: null,
			},
			{
				login: "acme/backend",
				kind: "pending",
				reason: "review requested",
				since: null,
				team: true,
			},
		]);
	});
	it("a pending request the window shows removed (stale facts) is still seeded", () => {
		const pr = facts({
			requested: ["alice"],
			requestEvents: [
				{ who: "alice", by: "ann", at: t(1) },
				{ who: "alice", by: "ann", at: t(2), removed: true },
			],
		});
		// The withdrawal gave the author the turn; GitHub's list adds alice.
		expect(holders(pr)).toEqual([
			["ann", "author"],
			["alice", "pending"],
		]);
	});
	it("a team request event puts the team in, team true", () => {
		const pr = facts({
			requested: ["acme/backend"],
			requestEvents: [{ who: "acme/backend", by: "ann", at: t(1), team: true }],
		});
		expect(foldAttention(pr).holders).toEqual([
			{
				login: "acme/backend",
				kind: "requested",
				reason: "review requested by ann",
				since: t(1),
				team: true,
			},
		]);
		expect(foldAttention(pr).reviewers).toEqual([
			{ login: "acme/backend", opinion: "requested", team: true },
		]);
	});
	it("the last holder leaving gives the author: request review when nobody was ever asked, else nobody else", () => {
		// The author asked bob, who withdrew himself: the author, since then.
		const selfRemoved = facts({
			requestEvents: [
				{ who: "bob", by: "ann", at: t(1) },
				{ who: "bob", by: "bob", at: t(2), removed: true },
			],
		});
		expect(foldAttention(selfRemoved).holders).toEqual([
			{ login: "ann", kind: "nobody-else", reason: "nobody else", since: t(2) },
		]);
		// A volunteer who withdrew: the author never left, held from the start.
		const volunteer = facts({
			requestEvents: [
				{ who: "bob", by: "bob", at: t(1) },
				{ who: "bob", by: "bob", at: t(2), removed: true },
			],
		});
		expect(foldAttention(volunteer).holders).toEqual([
			{ login: "ann", kind: "nobody-else", reason: "nobody else", since: null },
		]);
		// No request ever, but someone reviewed (inline only): nobody else.
		const reviewedOnly = facts({
			reviews: [{ login: "bob", state: "COMMENTED", at: t(1) }],
		});
		expect(holders(reviewedOnly)).toEqual([["ann", "nobody-else"]]);
		expect(holders(facts())).toEqual([["ann", "request-review"]]);
	});
	it("the author holds as merge when every non-bot reviewer approved and nothing is pending", () => {
		const both = facts({
			requestEvents: [
				{ who: "alice", by: "ann", at: t(1) },
				{ who: "bob", by: "ann", at: t(1) },
			],
			reviews: [
				{ login: "alice", state: "APPROVED", at: t(2) },
				{ login: "bob", state: "APPROVED", at: t(3) },
				{ login: "lint[bot]", state: "CHANGES_REQUESTED", at: t(4) },
			],
		});
		expect(holders(both)).toEqual([["ann", "merge"]]);
		const oneCommented = facts({
			requestEvents: [{ who: "alice", by: "ann", at: t(1) }],
			reviews: [
				{ login: "alice", state: "APPROVED", at: t(2) },
				{ login: "bob", state: "COMMENTED", at: t(3), body: "hm" },
			],
		});
		expect(holders(oneCommented)).toEqual([["ann", "commented"]]);
		const teamPending = facts({
			requested: ["acme/backend"],
			requestEvents: [],
			reviews: [{ login: "alice", state: "APPROVED", at: t(2) }],
		});
		expect(holders(teamPending)).toEqual([
			["ann", "approved"],
			["acme/backend", "pending"],
		]);
	});
	it("the default author reads author beside another holder; alone, request review or nobody else", () => {
		const beside = foldAttention(
			facts({
				requested: ["alice"],
				requestEvents: [{ who: "alice", by: "dana", at: t(1) }],
			}),
		);
		expect(beside.holders[0]).toEqual({
			login: "ann",
			kind: "author",
			reason: "author",
			since: null,
		});
		expect(holders(facts())).toEqual([["ann", "request-review"]]);
		expect(
			holders(
				facts({
					requestEvents: [
						{ who: "alice", by: "ann", at: t(1) },
						{ who: "alice", by: "ann", at: t(2), removed: true },
					],
				}),
			),
		).toEqual([["ann", "nobody-else"]]);
	});
	it("the author holds from the start: a teammate asking someone doesn't take their turn", () => {
		const pr = facts({
			requested: ["alice"],
			requestEvents: [{ who: "alice", by: "dana", at: t(1) }],
		});
		expect(foldAttention(pr).holders).toEqual([
			{ login: "ann", kind: "author", reason: "author", since: null },
			{
				login: "alice",
				kind: "requested",
				reason: "review requested by dana",
				since: t(1),
			},
		]);
	});
	it("a bot's request (an auto-assign) leaves the author holding, beside the seeded reviewer", () => {
		const pr = facts({
			requested: ["alice"],
			requestEvents: [
				{ who: "alice", by: "assign[bot]", at: t(1), byBot: true },
			],
		});
		expect(holders(pr)).toEqual([
			["ann", "author"],
			["alice", "pending"],
		]);
	});
	it("whoever leaves last mid-timeline, the author takes the turn, and keeps it past a later request by someone else", () => {
		const pr = facts({
			requested: ["bob"],
			requestEvents: [
				{ who: "alice", by: "ann", at: t(1) },
				{ who: "alice", by: "alice", at: t(2), removed: true },
				{ who: "bob", by: "alice", at: t(3) },
			],
		});
		expect(foldAttention(pr).holders).toEqual([
			{ login: "ann", kind: "author", reason: "author", since: t(2) },
			{
				login: "bob",
				kind: "requested",
				reason: "review requested by alice",
				since: t(3),
			},
		]);
	});
	it("a first request of your own reads as a request; asking again for yourself keeps your turn", () => {
		const first = facts({
			requested: ["bob"],
			requestEvents: [{ who: "bob", by: "bob", at: t(1) }],
		});
		expect(foldAttention(first).holders[1]).toMatchObject({
			login: "bob",
			kind: "requested",
			reason: "review requested by bob",
		});
	});
	it("a request kept past 50 thread replies still holds (separate windows)", () => {
		// GitHub dropped alice's request on her first reply; her 60 replies
		// fill the reviews window, never the requests one.
		const pr = facts({
			requestEvents: [{ who: "alice", by: "ann", at: "2026-11-01T09:00:00Z" }],
			reviews: Array.from({ length: 60 }, (_, i) => ({
				login: "alice",
				state: "COMMENTED",
				at: new Date(
					Date.parse("2026-11-01T10:00:00Z") + i * 60_000,
				).toISOString(),
			})),
		});
		// The author too: a hand-off review may lie before the full window.
		expect(foldAttention(pr).holders).toEqual([
			{
				login: "alice",
				kind: "requested",
				reason: "review requested by ann",
				since: "2026-11-01T09:00:00Z",
			},
			{ login: "ann", kind: "author", reason: "author", since: null },
		]);
	});
	it("an approval past a full reviews window never loses the author", () => {
		// The author asks alice; she approves (GitHub drops her request);
		// 60 replies push the approval out of the reviews window, while the
		// request stays in the requests one.
		const pr = facts({
			requestEvents: [{ who: "alice", by: "ann", at: "2026-11-01T09:00:00Z" }],
			reviews: [
				{ login: "alice", state: "APPROVED", at: "2026-11-01T09:30:00Z" },
				...Array.from({ length: 60 }, (_, i) => ({
					login: "bob",
					state: "COMMENTED",
					at: new Date(
						Date.parse("2026-11-01T10:00:00Z") + i * 60_000,
					).toISOString(),
				})),
			],
		});
		expect(pr.reviewsFrom).not.toBe(null);
		expect(holders(pr)).toEqual([
			["alice", "requested"],
			["ann", "author"],
		]);
	});
	it("an approval followed by a reply still reads approved, and the author holds as merge", () => {
		const a = foldAttention(
			facts({
				requestEvents: [{ who: "alice", by: "ann", at: t(1) }],
				reviews: [
					{ login: "alice", state: "APPROVED", at: t(2) },
					{ login: "alice", state: "COMMENTED", at: t(3) },
				],
			}),
		);
		expect(a.reviewers).toEqual([{ login: "alice", opinion: "approved" }]);
		expect(a.holders.map((h) => [h.login, h.kind])).toEqual([["ann", "merge"]]);
	});
	it("a comment after a dismissed review reads as that comment", () => {
		const a = foldAttention(
			facts({
				requestEvents: [{ who: "alice", by: "ann", at: t(1) }],
				reviews: [
					{ login: "alice", state: "DISMISSED", at: t(2) },
					{ login: "alice", state: "COMMENTED", at: t(3) },
				],
			}),
		);
		expect(a.reviewers).toEqual([{ login: "alice", opinion: "commented" }]);
	});
	it("logins match case-insensitively", () => {
		const pr = facts({
			author: "Ann",
			requested: ["ALICE"],
			requestEvents: [
				{ who: "Alice", by: "ann", at: t(1) },
				{ who: "alice", by: "ANN", at: t(3) },
			],
			reviews: [{ login: "alice", state: "CHANGES_REQUESTED", at: t(2) }],
		});
		expect(holders(pr)).toEqual([["alice", "rerequested"]]);
	});
	it("a ghost author still holds the default", () => {
		const node = homePr({ repo: "acme/api", number: 1, author: "x" });
		const pr = mapPrNode("acme", "api", { ...node, author: null });
		if (!pr) throw new Error("no facts");
		expect(holders(pr)).toEqual([["ghost", "request-review"]]);
		// A deleted requested reviewer (no login): skipped, the author holds.
		const gone = homePr({
			repo: "acme/api",
			number: 1,
			author: "ann",
			requestEvents: [{ who: "zed", by: "ann", at: t(1) }],
		});
		(
			gone.attentionRequests.nodes[0] as Record<string, unknown>
		).requestedReviewer = null;
		const goneFacts = mapPrNode("acme", "api", gone);
		if (!goneFacts) throw new Error("no facts");
		expect(holders(goneFacts)).toEqual([["ann", "request-review"]]);
	});
	it("reviewers lists opinions: requested, approved, changes-requested, commented, dismissed", () => {
		const a = foldAttention(
			facts({
				requested: ["rita"],
				requestEvents: [{ who: "rita", by: "ann", at: t(1) }],
				reviews: [
					{ login: "abe", state: "APPROVED", at: t(2) },
					{ login: "cat", state: "CHANGES_REQUESTED", at: t(2) },
					{ login: "cole", state: "COMMENTED", at: t(2) },
					{ login: "dan", state: "DISMISSED", at: t(2) },
					{ login: "ann", state: "COMMENTED", at: t(2) },
				],
			}),
		);
		expect(
			Object.fromEntries(a.reviewers.map((r) => [r.login, r.opinion])),
		).toEqual({
			rita: "requested",
			abe: "approved",
			cat: "changes-requested",
			cole: "commented",
			dan: "dismissed",
		});
		expect(a.author).toBe("ann");
	});
	it("an approver re-requested reads as requested again", () => {
		const a = foldAttention(
			facts({
				requested: ["abe"],
				requestEvents: [
					{ who: "abe", by: "ann", at: t(1) },
					{ who: "abe", by: "ann", at: t(3) },
				],
				reviews: [{ login: "abe", state: "APPROVED", at: t(2) }],
			}),
		);
		expect(a.reviewers).toEqual([{ login: "abe", opinion: "requested" }]);
		expect(a.holders.map((h) => h.kind)).toEqual(["rerequested"]);
	});
});

describe("foldAttention: avatars (CAR-529)", () => {
	it("carries the people's GitHub avatars, by lowercased login", () => {
		const a = foldAttention(
			facts({
				requested: ["alice"],
				requestEvents: [{ who: "alice", by: "ann", at: t(1) }],
			}),
		);
		expect(a.people?.ann?.avatarUrl).toMatch(/^https:\/\//);
		expect(a.people?.alice?.avatarUrl).toMatch(/^https:\/\//);
	});
});
