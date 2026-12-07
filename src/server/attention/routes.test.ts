import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { homePr } from "../../../test/fake-gh/scenario";
import {
	createHomeFixture,
	type HomeFixture,
} from "../../../test/home-fixture";
import type { PrAttention } from "../../shared/attention";
import { type HomeConfig, HomeService } from "../home/homeService";
import { VIEWER_TTL_MS, ViewerCache } from "../viewerCache";
import { registerAttentionRoutes } from "./routes";

// Each fake gh call is a node process: give a loaded machine time.
vi.setConfig({ testTimeout: 30_000 });

let fx: HomeFixture | undefined;
let app: FastifyInstance | undefined;
afterEach(async () => {
	await app?.close();
	app = undefined;
	await fx?.cleanup();
	fx = undefined;
});

async function setup(viewers?: ViewerCache): Promise<FastifyInstance> {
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
	});
	const config: HomeConfig = {
		views: [{ name: "My PRs", repos: ["acme/api"] }],
		refresh: { minutes: 2 },
	};
	const home = new HomeService({
		config: {
			read: async () => ({ config, problems: [] }),
			update: async () => config,
		},
		started: { list: async () => [] },
		...(viewers ? { viewers } : {}),
	});
	app = Fastify();
	await registerAttentionRoutes(app, home);
	return app;
}

const pass = (a: FastifyInstance, body: unknown, pr = "acme/api/1") =>
	a.inject({
		method: "POST",
		url: `/api/attention/${pr}/pass`,
		payload: body as Record<string, unknown>,
	});

describe("/api/attention", () => {
	it("GET answers the PR's set", async () => {
		const a = await setup();
		const res = await a.inject({
			method: "GET",
			url: "/api/attention/acme/api/1",
		});
		expect(res.statusCode).toBe(200);
		const set = res.json<PrAttention>();
		expect(set.author).toBe("ann");
		expect(set.holders.map((h) => [h.login, h.kind])).toEqual([
			["bob", "requested"],
		]);
	});

	it("pass rejects an empty or oversized next, a bad entry or a bad PR, writing nothing", async () => {
		const a = await setup();
		const many = Array.from({ length: 21 }, (_, i) => `user${i}`);
		for (const body of [
			{},
			{ next: [] },
			{ next: many },
			{ next: ["<img src=x>"] },
			{ next: ["a/b/c"] },
			{ next: "carol" },
			{ next: ["carol"] },
			{ next: ["carol"], viewer: "bob", removed: ["<b>"] },
		]) {
			const res = await pass(a, body);
			expect(res.statusCode, JSON.stringify(body)).toBe(400);
		}
		expect(
			(await pass(a, { next: ["carol"], viewer: "bob" }, "acme/api/0"))
				.statusCode,
		).toBe(400);
		expect(fx?.current().requestWrites).toBeUndefined();
	});

	it("pass writes and answers the refreshed set", async () => {
		const a = await setup();
		const res = await pass(a, { next: ["carol"], viewer: "bob" });
		expect(res.statusCode).toBe(200);
		const answer = res.json<{ attention: PrAttention; failed?: string }>();
		expect(answer.failed).toBeUndefined();
		expect(fx?.current().requestWrites).toEqual([
			// The next holder in first, then the viewer out: the set never empties.
			{ method: "POST", number: 1, reviewers: ["carol"], team_reviewers: [] },
			{ method: "DELETE", number: 1, reviewers: ["bob"], team_reviewers: [] },
		]);
		expect(answer.attention.holders.map((h) => h.login)).toEqual(["carol"]);
	});

	it("pass with GitHub failing to read is a 502, nothing written", async () => {
		const a = await setup();
		fx?.scenario({ loggedOut: true });
		const res = await pass(a, { next: ["carol"], viewer: "bob" });
		expect(res.statusCode).toBe(502);
		expect(fx?.current().requestWrites).toBeUndefined();
	});

	it("a line built for someone else than the gh login (viewing as someone else) is refused as writes-off, nothing written", async () => {
		const a = await setup();
		const res = await pass(a, { next: ["carol"], viewer: "ann" });
		expect(res.statusCode).toBe(403);
		expect(res.json()).toEqual({
			error: "Writing to GitHub is off when viewing as someone else",
			code: "writes-off",
		});
		expect(fx?.current().requestWrites).toBeUndefined();
	});

	it("after a gh account switch, a line built for the last login known waits for the current one and is refused (CAR-462)", async () => {
		// ann was the gh login; gh switched to bob, read again but held.
		let now = 1_000;
		let answer: (p: { login: string; avatarUrl: string }) => void = () => {};
		let reads = 0;
		const viewers = new ViewerCache({
			now: () => now,
			read: () => {
				reads++;
				if (reads === 1)
					return Promise.resolve({ login: "ann", avatarUrl: "" });
				return new Promise((resolve) => {
					answer = resolve;
				});
			},
		});
		expect((await viewers.quick()).login).toBe("ann");
		now += VIEWER_TTL_MS + 1;
		const a = await setup(viewers);
		let done = false;
		const res = pass(a, { next: ["carol"], viewer: "ann" }).then((r) => {
			done = true;
			return r;
		});
		// The gate itself asks for the current login (the second read; Home
		// hasn't asked since), and it is held.
		await vi.waitFor(() => expect(reads).toBe(2));
		// Home's reads meanwhile answer from ann at once.
		expect((await viewers.quick()).login).toBe("ann");
		expect(reads).toBe(2);
		expect(done).toBe(false);
		expect(fx?.current().requestWrites).toBeUndefined();
		answer({ login: "bob", avatarUrl: "" });
		const answered = await res;
		expect(answered.statusCode).toBe(403);
		expect(answered.json()).toMatchObject({ code: "writes-off" });
		expect(fx?.current().requestWrites).toBeUndefined();
	});

	it("only chips the viewer removed are withdrawn", async () => {
		const a = await setup();
		fx?.scenario({
			repos: {
				"acme/api": {
					prs: [
						homePr({
							repo: "acme/api",
							number: 1,
							author: "ann",
							requested: ["bob", "carol", "dave"],
						}),
					],
				},
			},
		});
		const res = await pass(a, {
			next: ["erin"],
			viewer: "bob",
			removed: ["carol"],
		});
		expect(res.statusCode).toBe(200);
		expect(fx?.current().requestWrites).toEqual([
			{ method: "POST", number: 1, reviewers: ["erin"], team_reviewers: [] },
			{
				method: "DELETE",
				number: 1,
				reviewers: ["carol", "bob"],
				team_reviewers: [],
			},
		]);
	});
});
