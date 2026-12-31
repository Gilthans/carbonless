import { afterEach, describe, expect, it, vi } from "vitest";
import { homePr, letThrough, release } from "../../../test/fake-gh/scenario";
import {
	createHomeFixture,
	type HomeFixture,
} from "../../../test/home-fixture";
import type { AttentionKind, PrAttention } from "../../shared/attention";
import { type HomeConfig, HomeService } from "../home/homeService";
import {
	applyHandoff,
	handOffAfterReview,
	holdKeeps,
	keepAfterComment,
	keepRequest,
	keepsSettled,
	keepWaits,
	passTurn,
	planHandoff,
	requestHolder,
	stopAllKeeps,
} from "./handoff";

// Each fake gh call is a node process: give a loaded machine time.
vi.setConfig({ testTimeout: 30_000 });

const plan = (p: Partial<Parameters<typeof planHandoff>[0]>) =>
	planHandoff({
		viewer: "alice",
		author: "ann",
		pending: [],
		next: [],
		removed: [],
		afterReview: false,
		...p,
	});
const none = { request: [], resend: [], withdraw: [], keep: null };

describe("planHandoff", () => {
	it("a reviewer approving with another reviewer pending withdraws nobody", () => {
		// Alice approved; Bob is still asked and on her line.
		expect(
			plan({
				viewer: "alice",
				pending: ["alice", "bob"],
				next: ["ann", "bob"],
				afterReview: true,
			}),
		).toEqual(none);
	});

	it("the author handing to an already-pending reviewer re-sends them", () => {
		expect(
			plan({ viewer: "ann", pending: ["Alice"], next: ["alice", "bob"] }),
		).toEqual({ ...none, request: ["bob"], resend: ["alice"] });
	});

	it("a reviewer removing themselves withdraws their own request", () => {
		expect(
			plan({ viewer: "alice", pending: ["alice", "bob"], next: ["bob"] }),
		).toEqual({ ...none, withdraw: ["alice"] });
	});

	it("a reviewer passing to someone new requests them and withdraws themselves", () => {
		expect(
			plan({
				viewer: "alice",
				pending: ["alice"],
				next: ["carol", "acme/core"],
			}),
		).toEqual({
			...none,
			request: ["carol", "acme/core"],
			withdraw: ["alice"],
		});
	});

	it("a reviewer keeping their turn after a review keeps it, never a plain request; their own request is never withdrawn after a review", () => {
		// GitHub still lists alice right after her comment.
		expect(
			plan({
				viewer: "alice",
				pending: ["alice"],
				next: ["ann", "Alice"],
				afterReview: true,
			}),
		).toEqual({ ...none, keep: "Alice" });
		expect(
			plan({
				viewer: "alice",
				pending: ["alice"],
				next: ["ann"],
				afterReview: true,
			}),
		).toEqual(none);
	});

	it("an unchanged line plans no writes for a reviewer", () => {
		expect(
			plan({
				viewer: "alice",
				pending: ["alice", "bob"],
				next: ["alice", "bob"],
			}),
		).toEqual(none);
	});

	it("the author is never in a plan", () => {
		expect(
			plan({
				viewer: "alice",
				author: "Ann",
				pending: ["alice"],
				next: ["ann", "ANN"],
				removed: ["ann"],
			}),
		).toEqual({ ...none, withdraw: ["alice"] });
		expect(plan({ viewer: "ann", next: ["ann", "bob"] })).toEqual({
			...none,
			request: ["bob"],
		});
	});

	it("withdraws only chips the viewer took off the line, still pending: never someone they didn't see", () => {
		// The server's set has carol now (asked since the line was built);
		// the viewer removed bob only.
		expect(
			plan({
				viewer: "ann",
				pending: ["bob", "carol"],
				next: ["dave"],
				removed: ["bob", "erin"],
			}),
		).toEqual({ ...none, request: ["dave"], withdraw: ["bob"] });
		// A reviewer keeping their turn while someone else got asked meanwhile.
		expect(
			plan({
				viewer: "alice",
				pending: ["alice", "carol"],
				next: ["ann", "alice"],
				afterReview: true,
			}),
		).toEqual({ ...none, keep: "alice" });
	});

	it("a team and a user of the same slug are different people", () => {
		expect(
			plan({ viewer: "ann", pending: ["acme/core"], next: ["acme-core"] }),
		).toEqual({ ...none, request: ["acme-core"] });
		expect(
			plan({
				viewer: "ann",
				pending: ["acme-core"],
				next: ["x"],
				removed: ["acme/core"],
			}),
		).toEqual({ ...none, request: ["x"] });
	});

	it("an EMU login (with `_`) matches the session viewer's slug", () => {
		expect(
			plan({ viewer: "jdoe-acme", pending: ["jdoe_acme"], next: ["bob"] }),
		).toEqual({ ...none, request: ["bob"], withdraw: ["jdoe_acme"] });
	});
});

let fx: HomeFixture | undefined;
afterEach(async () => {
	await keepsSettled();
	keepWaits.sleep = realSleep;
	await fx?.cleanup();
	fx = undefined;
});
const realSleep = keepWaits.sleep;

const ref = { owner: "acme", repo: "api", number: 1 };

function homeOf(now?: () => number): HomeService {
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
		...(now ? { now } : {}),
	});
}

const pr = (requested: string[], author = "ann") =>
	homePr({ repo: "acme/api", number: 1, author, requested });
const pendingOf = () =>
	fx
		?.current()
		.repos?.["acme/api"]?.prs[0]?.reviewRequests.nodes.map(
			(n) => n.requestedReviewer.login ?? n.requestedReviewer.slug,
		);
const COLLAB = "Reviews may only be requested from collaborators.";

describe("applyHandoff, through the fake gh", () => {
	it("a refused request of the new ones still re-sends the pending, and withdraws nobody", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: [pr(["bob", "dave"])] } },
			failNext: {
				op: "requested_reviewers",
				method: "POST",
				status: 422,
				message: COLLAB,
			},
		});
		const failed = await applyHandoff(ref, {
			request: ["carol"],
			resend: ["bob"],
			withdraw: ["dave"],
		});
		expect(failed).toBe(COLLAB);
		expect(fx.current().requestWrites).toEqual([
			{ method: "POST", number: 1, reviewers: ["carol"], team_reviewers: [] },
			{ method: "DELETE", number: 1, reviewers: ["bob"], team_reviewers: [] },
			{ method: "POST", number: 1, reviewers: ["bob"], team_reviewers: [] },
		]);
		// Nobody pending lost: bob asked again, dave never withdrawn.
		expect(pendingOf()?.sort()).toEqual(["bob", "dave"]);
	});

	it("a refused re-send is put back and reported; the other withdrawals don't run", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: [pr(["bob", "dave"])] } },
			failNext: {
				op: "requested_reviewers",
				method: "POST",
				status: 422,
				message: COLLAB,
			},
		});
		const failed = await applyHandoff(ref, {
			request: [],
			resend: ["bob"],
			withdraw: ["dave"],
		});
		expect(failed).toBe(COLLAB);
		expect(fx.current().requestWrites).toEqual([
			{ method: "DELETE", number: 1, reviewers: ["bob"], team_reviewers: [] },
			{ method: "POST", number: 1, reviewers: ["bob"], team_reviewers: [] },
			{ method: "POST", number: 1, reviewers: ["bob"], team_reviewers: [] },
		]);
		expect(pendingOf()?.sort()).toEqual(["bob", "dave"]);
	});

	it("a re-send whose request and restore are both refused names who is no longer asked", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: [pr(["bob", "dave"])] } },
			failNext: {
				op: "requested_reviewers",
				method: "POST",
				status: 422,
				message: COLLAB,
				times: 2,
			},
		});
		const failed = await applyHandoff(ref, {
			request: [],
			resend: ["bob"],
			withdraw: ["dave"],
		});
		expect(failed).toBe(`bob was no longer asked for a review: ${COLLAB}`);
		expect(fx.current().requestWrites?.map((w) => w.method)).toEqual([
			"DELETE",
			"POST",
			"POST",
		]);
		expect(pendingOf()).toEqual(["dave"]);
	});

	it("a refused withdrawal of a re-send leaves it pending and still runs the rest", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: [pr(["bob", "dave"])] } },
			failNext: {
				op: "requested_reviewers",
				method: "DELETE",
				status: 403,
			},
		});
		const failed = await applyHandoff(ref, {
			request: ["acme/core"],
			resend: ["bob"],
			withdraw: ["dave"],
		});
		expect(failed).toBe("Resource not accessible by integration");
		expect(fx.current().requestWrites).toEqual([
			{ method: "POST", number: 1, reviewers: [], team_reviewers: ["core"] },
			{ method: "DELETE", number: 1, reviewers: ["bob"], team_reviewers: [] },
			{ method: "DELETE", number: 1, reviewers: ["dave"], team_reviewers: [] },
		]);
		expect(pendingOf()?.sort()).toEqual(["bob", "core"]);
	});

	it("an empty plan writes nothing", async () => {
		fx = createHomeFixture({ repos: {} });
		expect(
			await applyHandoff(ref, { request: [], resend: [], withdraw: [] }),
		).toBeNull();
		expect(fx.ghLog()).toBe("");
	});
});

describe("keepRequest", () => {
	it("a holder's request is asked again once GitHub drops it", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: [pr(["bob"])] } },
			// GitHub's delay: two reads still list bob.
			requestDrops: [{ number: 1, login: "bob", reads: 2 }],
		});
		keepWaits.sleep = async () => {};
		await keepRequest(ref, "bob", { everyMs: 0 });
		expect(fx.current().requestWrites).toEqual([
			{ method: "POST", number: 1, reviewers: ["bob"], team_reviewers: [] },
		]);
		const reads = fx
			.ghLog()
			.split("\n")
			.filter((l) => l === "api repos/acme/api/pulls/1");
		expect(reads).toHaveLength(3);
		expect(pendingOf()).toEqual(["bob"]);
	});

	it("a request GitHub never drops is not re-sent", async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: [pr(["bob"])] } } });
		keepWaits.sleep = async () => {};
		await keepRequest(ref, "bob", { polls: 3, everyMs: 0 });
		expect(fx.current().requestWrites).toBeUndefined();
	});

	it("a failure is logged, never thrown", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: [pr([])] } },
			// Past the read's one retry (CAR-547): it stays failed.
			failNext: { op: "pull", status: 502, times: 2 },
		});
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		await expect(keepRequest(ref, "bob")).resolves.toBeUndefined();
		expect(log).toHaveBeenCalledWith(expect.stringContaining("bob"));
		log.mockRestore();
	});

	it("a later hand-off on the PR stops a keep: removing yourself in Pass to… is never undone", async () => {
		fx = createHomeFixture({
			user: { login: "bob" },
			repos: { "acme/api": { prs: [pr(["bob"])] } },
			// GitHub hasn't dropped bob's request yet.
			requestDrops: [{ number: 1, login: "bob", reads: 3 }],
		});
		let wake = () => {};
		const slept = new Promise<void>((r) => {
			wake = r;
		});
		// The keep's first read, then it sleeps until the test says.
		let sleeping = () => {};
		const asleep = new Promise<void>((r) => {
			sleeping = r;
		});
		keepWaits.sleep = () => {
			sleeping();
			return slept;
		};
		const failed = await handOffAfterReview(undefined, ref, {
			viewer: "bob",
			next: ["ann", "bob"],
			removed: [],
		});
		expect(failed).toBeNull();
		await asleep;
		// Bob passes on, removing himself: his request is withdrawn.
		await passTurn(homeOf(), ref, {
			viewer: "bob",
			next: ["carol"],
			removed: [],
		});
		wake();
		await keepsSettled();
		expect(fx.current().requestWrites).toEqual([
			{ method: "POST", number: 1, reviewers: ["carol"], team_reviewers: [] },
			{ method: "DELETE", number: 1, reviewers: ["bob"], team_reviewers: [] },
		]);
	});

	it("a keep writes nothing once the PR is closed", async () => {
		fx = createHomeFixture({
			repos: {
				"acme/api": {
					prs: [
						homePr({
							repo: "acme/api",
							number: 1,
							author: "ann",
							state: "MERGED",
							closedAt: "2026-10-02T00:00:00Z",
						}),
					],
				},
			},
		});
		keepWaits.sleep = async () => {};
		await keepRequest(ref, "bob", { everyMs: 0 });
		expect(fx.current().requestWrites).toBeUndefined();
	});

	it("the server closing stops a keep sleeping between reads", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: [pr(["bob"])] } },
			requestDrops: [{ number: 1, login: "bob", reads: 1 }],
		});
		let sleeping = () => {};
		const asleep = new Promise<void>((r) => {
			sleeping = r;
		});
		// A sleep that never ends by itself.
		keepWaits.sleep = () => {
			sleeping();
			return new Promise<void>(() => {});
		};
		const kept = keepRequest(ref, "bob");
		await asleep;
		await stopAllKeeps();
		await kept;
		expect(fx.current().requestWrites).toBeUndefined();
	});

	it("after a verdict, the viewer keeping their turn waits for GitHub's drop in the background", async () => {
		fx = createHomeFixture({
			repos: { "acme/api": { prs: [pr(["bob"])] } },
			requestDrops: [{ number: 1, login: "bob", reads: 1 }],
		});
		keepWaits.sleep = async () => {};
		const failed = await handOffAfterReview(undefined, ref, {
			viewer: "bob",
			next: ["ann", "bob"],
			removed: [],
		});
		expect(failed).toBeNull();
		await keepsSettled();
		expect(fx.current().requestWrites).toEqual([
			{ method: "POST", number: 1, reviewers: ["bob"], team_reviewers: [] },
		]);
	});
});

describe("holdKeeps", () => {
	/** A keep of bob's, GitHub having dropped his request, that waits on the hold there is. */
	const waiting = async () => {
		fx = createHomeFixture({ repos: { "acme/api": { prs: [pr([])] } } });
		keepWaits.sleep = async () => {};
		const first = await holdKeeps(ref);
		const kept = keepRequest(ref, "bob", { everyMs: 0 });
		const reads = () =>
			fx?.ghLog().match(/^api repos\/acme\/api\/pulls\/1$/gm)?.length;
		await vi.waitFor(() => expect(reads()).toBe(1));
		return { first, kept };
	};
	const ASKED = [
		{ method: "POST", number: 1, reviewers: ["bob"], team_reviewers: [] },
	];

	it("a hold that another took the place of still lets go of the keep waiting on it", async () => {
		const { first, kept } = await waiting();
		const second = await holdKeeps(ref);
		expect(second(true)).toBe(false);
		expect(first(true)).toBe(false);
		await kept;
		expect(fx?.current().requestWrites).toEqual(ASKED);
	});

	it("nobody is asked while the later hold is on, whichever ends first", async () => {
		const { first, kept } = await waiting();
		const second = await holdKeeps(ref);
		first(true);
		// The keep reads the requests again, then waits on the later one.
		await vi.waitFor(() =>
			expect(
				fx?.ghLog().match(/^api repos\/acme\/api\/pulls\/1$/gm),
			).toHaveLength(2),
		);
		expect(fx?.current().requestWrites).toBeUndefined();
		second(true);
		await kept;
		expect(fx?.current().requestWrites).toEqual(ASKED);
	});

	it("a replaced hold whose review posted stops the keeps all the same, once", async () => {
		const { first, kept } = await waiting();
		const second = await holdKeeps(ref);
		expect(first(false)).toBe(true);
		await kept;
		expect(first(false)).toBe(false);
		second(true);
		expect(fx?.current().requestWrites).toBeUndefined();
	});
});

describe("requestHolder", () => {
	const set = (
		holders: { login: string; kind: AttentionKind; team?: true }[],
		author = "ann",
	): PrAttention => ({
		holders: holders.map((h) => ({ ...h, reason: "", since: null })),
		author,
		reviewers: [],
		state: "OPEN",
		draft: false,
	});

	it("a reviewer holding by a request is named as the set spells them", () => {
		for (const kind of [
			"requested",
			"rerequested",
			"kept",
			"pending",
		] as const) {
			expect(requestHolder(set([{ login: "Bob", kind }]), "bob"), kind).toBe(
				"Bob",
			);
		}
	});

	it("the author, another kind, a team or someone not holding is not", () => {
		expect(
			requestHolder(set([{ login: "ann", kind: "requested" }]), "ann"),
		).toBeNull();
		expect(
			requestHolder(set([{ login: "bob", kind: "commented" }]), "bob"),
		).toBeNull();
		expect(
			requestHolder(
				set([{ login: "acme/bob", kind: "requested", team: true }]),
				"acme/bob",
			),
		).toBeNull();
		expect(
			requestHolder(set([{ login: "carol", kind: "requested" }]), "bob"),
		).toBeNull();
	});
});

describe("keepAfterComment", () => {
	it("with Home's cached set, a requested reviewer's comment keeps their request", async () => {
		fx = createHomeFixture({
			user: { login: "bob" },
			repos: { "acme/api": { prs: [pr(["bob"])] } },
			// GitHub drops it a read after the comment.
			requestDrops: [{ number: 1, login: "bob", reads: 1 }],
		});
		keepWaits.sleep = async () => {};
		const home = homeOf();
		// The review page's read: cached for the check.
		await home.attentionOf("acme", "api", 1);
		const before = fx.ghLog();
		keepAfterComment(home, ref, "bob");
		await keepsSettled();
		expect(fx.current().requestWrites).toEqual([
			{ method: "POST", number: 1, reviewers: ["bob"], team_reviewers: [] },
		]);
		// No read of the set for the check: only the keep's own reads (and
		// its refresh of the PR after the write).
		expect(
			fx
				.ghLog()
				.slice(before.length)
				.split("\n")
				.filter((l) => l.startsWith("api repos/acme/api/pulls/1")),
		).toHaveLength(2);
	});

	it("a cached request GitHub no longer has (not pending at the first read): no write", async () => {
		fx = createHomeFixture({
			user: { login: "bob" },
			repos: { "acme/api": { prs: [pr(["bob"])] } },
		});
		const home = homeOf();
		await home.attentionOf("acme", "api", 1);
		// Ann withdrew bob on github.com since Home's read.
		fx.scenario({ repos: { "acme/api": { prs: [pr([])] } } });
		keepAfterComment(home, ref, "bob");
		await keepsSettled();
		expect(fx.current().requestWrites).toBeUndefined();
	});

	it("a reply's keep started while a Pass runs never undoes it", async () => {
		fx = createHomeFixture({
			user: { login: "bob" },
			repos: { "acme/api": { prs: [pr(["bob"])] } },
			hold: ["requested_reviewers"],
		});
		keepWaits.sleep = async () => {};
		const home = homeOf();
		await home.attentionOf("acme", "api", 1);
		// Bob passes to carol, taking himself out: its request is held.
		const passing = passTurn(home, ref, {
			viewer: "bob",
			next: ["carol"],
			removed: [],
		});
		await vi.waitFor(
			() => expect(fx?.ghLog()).toContain("requested_reviewers"),
			{ timeout: 10_000 },
		);
		// A reply of his posts meanwhile: its keep reads him still asked.
		let firstRead = () => {};
		const read = new Promise<void>((r) => {
			firstRead = r;
		});
		let gate = () => {};
		const gated = new Promise<void>((r) => {
			gate = r;
		});
		keepWaits.sleep = async () => {
			firstRead();
			await gated;
		};
		// The reply's keep, and a plain one (the verdict's kind): the
		// Pass's withdrawal of bob is an event the reply's keep also sees,
		// so the plain one is what pins the hand-off generation.
		keepAfterComment(home, ref, "bob");
		void keepRequest(ref, "bob");
		await read;
		release(fx.path, "requested_reviewers");
		await passing;
		gate();
		await keepsSettled();
		expect(fx.current().requestWrites).toEqual([
			{ method: "POST", number: 1, reviewers: ["carol"], team_reviewers: [] },
			{ method: "DELETE", number: 1, reviewers: ["bob"], team_reviewers: [] },
		]);
	});

	it("a PR outside Home's repos counts as cached for the memo's lifetime (the refresh period), not longer", async () => {
		fx = createHomeFixture({
			user: { login: "bob" },
			repos: { "acme/api": { prs: [pr(["bob"])] } },
		});
		let now = Date.parse("2026-11-30T10:00:00Z");
		const home = homeOf(() => now);
		// The review page's read: into the agent memo (Home never listed acme/api).
		await home.attentionOf("acme", "api", 1);
		// Any config read notes the refresh period (2 minutes here).
		await home.attentionOfMany([]);
		now += 60_000;
		expect(home.knownAttention("acme", "api", 1)?.holders[0]?.login).toBe(
			"bob",
		);
		now += 2 * 60_000;
		expect(home.knownAttention("acme", "api", 1)).toBeNull();
	});

	it("without cached facts, GitHub isn't read and nothing is written", async () => {
		fx = createHomeFixture({
			user: { login: "bob" },
			repos: { "acme/api": { prs: [pr(["bob"])] } },
		});
		keepAfterComment(homeOf(), ref, "bob");
		await keepsSettled();
		expect(fx.ghLog()).toBe("");
		expect(fx.current().requestWrites).toBeUndefined();
	});

	it("a commenter not holding by a request keeps nothing", async () => {
		fx = createHomeFixture({
			user: { login: "carol" },
			repos: { "acme/api": { prs: [pr(["bob"])] } },
		});
		const home = homeOf();
		await home.attentionOf("acme", "api", 1);
		const before = fx.ghLog();
		keepAfterComment(home, ref, "carol");
		keepAfterComment(home, ref, "ann");
		await keepsSettled();
		expect(fx.ghLog().slice(before.length)).toBe("");
		expect(fx.current().requestWrites).toBeUndefined();
	});
});

describe("passTurn, through the fake gh", () => {
	it("the author's pass re-sends a pending request and answers the new set", async () => {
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
		const answer = await passTurn(home, ref, {
			viewer: "ann",
			next: ["bob", "carol"],
			removed: [],
		});
		expect(answer.failed).toBeUndefined();
		expect(fx.current().requestWrites).toEqual([
			{ method: "POST", number: 1, reviewers: ["carol"], team_reviewers: [] },
			{ method: "DELETE", number: 1, reviewers: ["bob"], team_reviewers: [] },
			{ method: "POST", number: 1, reviewers: ["bob"], team_reviewers: [] },
		]);
		expect(
			answer.attention.holders.map((h) => [h.login, h.kind]).sort(),
		).toEqual([
			["bob", "rerequested"],
			["carol", "requested"],
		]);
	});

	it("answers the set read after its write, never the review page's read behind begun before it (CAR-463)", async () => {
		fx = createHomeFixture({
			user: { login: "bob" },
			repos: { "acme/api": { prs: [pr(["bob"])] } },
		});
		let now = Date.parse("2026-12-07T10:00:00Z");
		const home = homeOf(() => now);
		// The review page read it once (into the memo, acme/api never read
		// in full); a while later its next ask answers from it, reading
		// behind, and that read is held (GitHub slow).
		await home.attentionOf("acme", "api", 1);
		now += 60_000;
		fx.scenario({ hold: ["homePr:1"] });
		expect((await home.attentionSoon("acme", "api", 1)).refreshing).toBe(true);
		await vi.waitFor(
			() =>
				expect(
					fx
						?.ghLog()
						.split("\n")
						.filter((l) => /r0: repository/.test(l)),
				).toHaveLength(2),
			{ timeout: 10_000 },
		);
		// Bob passes to carol: his reads go past the held one.
		now += 1000;
		letThrough(fx.path, "homePr:1");
		const answer = await passTurn(home, ref, {
			viewer: "bob",
			next: ["carol"],
			removed: [],
		});
		expect(answer.failed).toBeUndefined();
		expect(answer.attention.holders.map((h) => h.login)).toEqual(["carol"]);
		release(fx.path, "homePr:1");
		// The read behind lands (joined here), begun before the pass: the
		// memo keeps the pass's newer read.
		await home.attentionOf("acme", "api", 1);
		expect(
			home.knownAttention("acme", "api", 1)?.holders.map((h) => h.login),
		).toEqual(["carol"]);
	});

	it("a refused write answers GitHub's message with the set as it is", async () => {
		fx = createHomeFixture({
			user: { login: "bob" },
			repos: { "acme/api": { prs: [pr(["bob"])] } },
			failNext: { op: "requested_reviewers", status: 403 },
		});
		const answer = await passTurn(homeOf(), ref, {
			viewer: "bob",
			next: ["carol"],
			removed: [],
		});
		expect(answer.failed).toBe("Resource not accessible by integration");
		// The request for carol was refused: bob's own request stays.
		expect(fx.current().requestWrites).toEqual([
			{ method: "POST", number: 1, reviewers: ["carol"], team_reviewers: [] },
		]);
		expect(answer.attention.holders.map((h) => h.login)).toEqual(["bob"]);
	});

	it("a read of the requests that fails is the answer's message, nothing written", async () => {
		fx = createHomeFixture({
			user: { login: "bob" },
			repos: { "acme/api": { prs: [pr(["bob"])] } },
			// Past the read's one retry (CAR-547): it stays failed.
			failNext: { op: "pull", status: 502, times: 2 },
		});
		const answer = await passTurn(homeOf(), ref, {
			viewer: "bob",
			next: ["carol"],
			removed: [],
		});
		expect(answer.failed).toMatch(/^Couldn't read the PR's review requests/);
		expect(fx.current().requestWrites).toBeUndefined();
	});
});
