import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prView, release } from "../../../test/fake-gh/scenario.js";
import { GIT_TEST_TIMEOUTS } from "../../../test/git-fixture.js";
import { createPrFixture, type PrFixture } from "../../../test/pr-fixture.js";
import { emptyTriage } from "../../shared/triage.js";
import type { ReviewView } from "../../shared/types.js";
import { buildApp } from "../app.js";
import { type OpenRequest, SessionRegistry } from "../registry.js";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const NEW = emptyTriage("overview");
const NONE = emptyTriage("details");

describe("triage routes", () => {
	let pr: PrFixture;
	let registry: SessionRegistry;
	let id: string;
	let app: FastifyInstance;
	let host: string;

	beforeEach(async () => {
		pr = createPrFixture();
		registry = new SessionRegistry();
		({ id } = await registry.open({ pr: pr.arg }));
		app = await buildApp(registry, { accessKey: null });
		// The loopback Host check needs the real listening port.
		await app.listen({ port: 0, host: "127.0.0.1" });
		const address = app.server.address();
		if (!address || typeof address === "string") throw new Error("no port");
		host = `127.0.0.1:${address.port}`;
	});
	afterEach(async () => {
		await app.close();
		await registry.closeAll();
		await pr.cleanup();
	});

	const call = (
		method: "GET" | "POST",
		path: string,
		payload?: unknown,
		of = id,
	) =>
		app.inject({
			method,
			url: `/api/r/${of}${path}`,
			headers: { host },
			...(payload !== undefined ? { payload: payload as object } : {}),
		});
	const triage = async (of = id) => {
		const res = await call("GET", "/triage", undefined, of);
		expect(res.statusCode, res.body).toBe(200);
		return res.json();
	};
	const choose = (path: string, head = pr.head(), of = id) =>
		call("POST", "/triage/path", { head, path }, of);
	/** The PR on GitHub, with its commits' dates (an --as-of or --head review reads them). */
	const dated = () =>
		pr.scenario({
			prs: {
				12: {
					view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
					graphql: {
						commits: [
							{
								commit: {
									oid: pr.head(),
									committedDate: "2026-01-01T00:00:00Z",
								},
							},
						],
					},
				},
			},
		});
	const reads = async (req: OpenRequest) => {
		dated();
		return (await registry.open(req)).id;
	};

	it("GET /triage of a new review lands on the overview", async () => {
		expect(await triage()).toEqual(NEW);
	});

	it("POST quick, then GET lands on files", async () => {
		const res = await choose("quick");
		expect(res.statusCode, res.body).toBe(204);
		expect(res.body).toBe("");
		expect(await triage()).toEqual({
			...NEW,
			rev: expect.stringMatching(/^[0-9a-f]{40}$/),
			landing: "files",
			path: { path: "quick", head: pr.head(), at: expect.any(String) },
		});
	});

	it("the last path chosen wins", async () => {
		expect((await choose("quick")).statusCode).toBe(204);
		expect((await choose("send-back")).statusCode).toBe(204);
		expect(await triage()).toMatchObject({
			landing: "overview",
			path: { path: "send-back" },
		});
	});

	it("choosing the path already chosen on this head is 204 and writes nothing", async () => {
		expect((await choose("quick")).statusCode).toBe(204);
		const first = await triage();
		const again = await choose("quick");
		expect(again.statusCode, again.body).toBe(204);
		// The path's `at` is its event's stamp: a new commit would move it.
		expect(await triage()).toEqual(first);
		// Another path is a new choice, and the same path again after it too.
		expect((await choose("send-back")).statusCode).toBe(204);
		const second = (await triage()).path;
		expect(second.path).toBe("send-back");
		expect((await choose("quick")).statusCode).toBe(204);
		expect((await triage()).path.path).toBe("quick");
		expect((await triage()).path.at).not.toBe(first.path.at);
	});

	it("POST refuses a short head and an unknown path", async () => {
		const head = pr.head();
		for (const body of [
			{ head: head.slice(0, 8), path: "quick" },
			{ head: head.toUpperCase().replace(/^./, "A"), path: "quick" },
			{ head: 7, path: "quick" },
			{ path: "quick" },
			{ head, path: "approve" },
			{ head, path: ["quick"] },
			{ head },
			[],
			undefined,
		]) {
			const res = await call("POST", "/triage/path", body);
			expect(res.statusCode, JSON.stringify(body)).toBe(400);
		}
		expect(await triage()).toEqual(NEW);
	});

	it("POST with a head that isn't the review's is 409, names the head it is now, and writes nothing", async () => {
		// A 64-hex head is an OID too: past the parser, refused as another head.
		for (const head of ["1".repeat(40), "1".repeat(64)]) {
			const res = await choose("quick", head);
			expect(res.statusCode, res.body).toBe(409);
			expect(res.json()).toMatchObject({
				code: "triage-head",
				head: pr.head(),
			});
			// Words for the reviewer's toast: no OID in them (it is in `head`).
			expect(res.json().error).toBe(
				"The review moved to another version. Refresh and try again.",
			);
		}
		expect(await triage()).toEqual(NEW);
	});

	it("a session pinned on a head reads its triage, and POST is 409 and writes nothing", async () => {
		const pinned = await reads({
			pr: pr.arg,
			head: { kind: "sha", prefix: pr.head() },
		});
		expect(pinned).not.toBe(id);
		expect(await triage(pinned)).toEqual(NEW);
		// Its own head, right for any other session.
		const res = await choose("quick", pr.head(), pinned);
		expect(res.statusCode, res.body).toBe(409);
		expect(res.json()).toMatchObject({ code: "triage-pinned" });
		expect(await triage(pinned)).toEqual(NEW);
	});

	it("as of a cutoff: lands on details, and POST is 409", async () => {
		const other = await reads({ pr: pr.arg, asOf: "2099-01-01T00:00:00Z" });
		expect(await triage(other)).toEqual(NONE);
		const res = await choose("quick", pr.head(), other);
		expect(res.statusCode, res.body).toBe(409);
		expect(res.json()).toMatchObject({ code: "no-triage" });
	});

	it("as someone else: lands on details whatever you chose, and POST is 409", async () => {
		expect((await choose("quick")).statusCode).toBe(204);
		const other = await reads({ pr: pr.arg, viewer: "someone-else" });
		expect(await triage(other)).toEqual(NONE);
		const res = await choose("quick", pr.head(), other);
		expect(res.statusCode, res.body).toBe(409);
		expect(res.json()).toMatchObject({ code: "no-triage" });
	});

	it("an earlier review of the PR: lands on details, and POST is 409", async () => {
		// Started: an earlier review opens on its patch set.
		const view: ReviewView = (await call("GET", "/review")).json();
		const key = view.files[0]?.clusters[0]?.key;
		const marked = await call("POST", "/review/states", {
			revision: view.revision,
			changes: [{ key, state: "reviewed" }],
		});
		expect(marked.statusCode, marked.body).toBe(200);
		expect((await choose("quick")).statusCode).toBe(204);
		await registry.reset();
		expect(await reads({ pr: pr.arg, review: id })).toBe(id);
		expect(await triage()).toEqual(NONE);
		const res = await choose("quick");
		expect(res.statusCode, res.body).toBe(409);
		expect(res.json()).toMatchObject({ code: "no-triage" });
	});

	it("a reopening review answers its triage without its open", async () => {
		expect((await choose("quick")).statusCode).toBe(204);
		// As a restart does: the next request reopens the review, and its PR
		// read is held, so the open waits.
		await registry.reset();
		pr.scenario({
			prs: {
				12: { view: prView({ headRefOid: pr.head(), baseRefName: "main" }) },
			},
			hold: ["prView"],
		});
		let opened = false;
		const session = call("GET", "/session").then((res) => {
			opened = true;
			return res;
		});
		try {
			expect(await triage()).toMatchObject({
				landing: "files",
				path: { path: "quick", head: pr.head() },
			});
			expect(opened).toBe(false);
		} finally {
			release(process.env.CRB_FAKE_GH ?? "", "prView");
		}
		expect((await session).statusCode).toBe(200);
		expect(await triage()).toMatchObject({ landing: "files" });
	});
});
