import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prView } from "../../../test/fake-gh/scenario.js";
import { GIT_TEST_TIMEOUTS } from "../../../test/git-fixture.js";
import { createPrFixture, type PrFixture } from "../../../test/pr-fixture.js";
import type { GlossaryEntry } from "../../shared/glossary.js";
import { buildApp } from "../app.js";
import { SessionRegistry } from "../registry.js";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const MISSING = "01k9e6m2q8x4v7c3n5b0h1j2zz";

describe("glossary routes", () => {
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
		method: "GET" | "POST" | "DELETE",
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
	const ok = async (
		method: "GET" | "POST" | "DELETE",
		path: string,
		payload?: unknown,
	) => {
		const res = await call(method, path, payload);
		expect(res.statusCode, res.body).toBe(200);
		return res.json();
	};
	const define = (body: Record<string, unknown> = {}) =>
		call("POST", "/glossary", {
			term: "EnrichmentWorker",
			synonyms: ["enricher"],
			definition: "Attaches Roles.",
			clientId: "g1",
			...body,
		});

	it("defines, reads, adds and removes a synonym, deletes", async () => {
		expect(await ok("GET", "/glossary")).toEqual({ entries: [], revision: "" });
		const res = await define();
		expect(res.statusCode, res.body).toBe(200);
		const entry: GlossaryEntry = res.json();
		expect(entry).toMatchObject({
			term: "EnrichmentWorker",
			synonyms: ["enricher"],
			definition: "Attaches Roles.",
			by: "human",
		});
		const read = await ok("GET", "/glossary");
		expect(read.entries).toEqual([entry]);
		expect(read.revision).toMatch(/^[0-9a-f]{40,64}$/);

		expect(
			await ok("POST", `/glossary/${entry.id}/synonyms`, {
				synonym: "enrichment/job",
				clientId: "g2",
			}),
		).toMatchObject({ synonyms: ["enricher", "enrichment/job"] });
		expect(
			await ok(
				"DELETE",
				`/glossary/${entry.id}/synonyms/${encodeURIComponent("enrichment/job")}`,
			),
		).toMatchObject({ synonyms: ["enricher"] });

		// An update by id, then a delete.
		expect(
			(
				await define({ id: entry.id, definition: "New.", clientId: "g3" })
			).json(),
		).toMatchObject({ id: entry.id, definition: "New." });
		const del = await call("DELETE", `/glossary/${entry.id}`);
		expect(del.statusCode, del.body).toBe(204);
		expect((await ok("GET", "/glossary")).entries).toEqual([]);
		// Undo: a define on its id brings it back.
		expect(
			(await define({ id: entry.id, clientId: "g4" })).json(),
		).toMatchObject({ id: entry.id, term: "EnrichmentWorker" });
	});

	it("restore (the reviewer's Undo) brings back the agent's deleted entry as the agent's; a 400 unless deleted", async () => {
		const glossary = (await registry.get(id))?.glossary;
		if (!glossary) throw new Error("no glossary");
		const entry = await glossary.define(
			{ term: "Shard", synonyms: ["piece"], definition: "A slice." },
			{ kind: "ai", agent: { name: "fake", version: "1", via: "mcp" } },
		);
		const live = await define({
			id: entry.id,
			term: "Shard",
			synonyms: ["piece"],
			definition: "A slice.",
			restore: true,
			clientId: "r0",
		});
		expect(live.statusCode).toBe(400);
		expect(live.json()).toMatchObject({ code: "not-deleted" });
		expect((await call("DELETE", `/glossary/${entry.id}`)).statusCode).toBe(
			204,
		);
		const back = await define({
			id: entry.id,
			term: "Shard",
			synonyms: ["piece"],
			definition: "A slice.",
			restore: true,
			clientId: "r1",
		});
		expect(back.statusCode, back.body).toBe(200);
		expect(back.json()).toEqual(entry);
		// Other content than was deleted: 400 restore-changed.
		expect((await call("DELETE", `/glossary/${entry.id}`)).statusCode).toBe(
			204,
		);
		const changed = await define({
			id: entry.id,
			term: "Shard",
			synonyms: ["piece"],
			definition: "Other words.",
			restore: true,
			clientId: "r4",
		});
		expect(changed.statusCode).toBe(400);
		expect(changed.json()).toMatchObject({ code: "restore-changed" });
		// Malformed: restore not a boolean, or without an id.
		for (const body of [
			{ id: entry.id, restore: "yes", clientId: "r2" },
			{ restore: true, clientId: "r3" },
		]) {
			expect((await define(body)).statusCode).toBe(400);
		}
	});

	it("a limit is a 400 naming it", async () => {
		const res = await define({ definition: "d".repeat(2001) });
		expect(res.statusCode).toBe(400);
		expect(res.json()).toMatchObject({
			code: "glossary-limit",
			error: "definition is 2001 characters; the limit is 2000",
		});
		await define();
		const taken = await define({
			term: "enricher",
			synonyms: [],
			clientId: "g5",
		});
		expect(taken.statusCode).toBe(400);
		expect(taken.json().error).toContain("EnrichmentWorker");
	});

	it("a clientId reused for another entry is a 400", async () => {
		await define();
		const other = (
			await define({ term: "Shard", synonyms: [], clientId: "g9" })
		).json() as GlossaryEntry;
		const res = await call("POST", `/glossary/${other.id}/synonyms`, {
			synonym: "piece",
			clientId: "g1",
		});
		expect(res.statusCode).toBe(400);
		expect(res.json()).toMatchObject({ code: "client-id-reused" });
	});

	it("a malformed request is a 400", async () => {
		const bad: [string, string, unknown][] = [
			["POST", "/glossary", { definition: "", synonyms: [], clientId: "a" }],
			[
				"POST",
				"/glossary",
				{ term: 3, definition: "", synonyms: [], clientId: "a" },
			],
			["POST", "/glossary", { term: "T", definition: "", clientId: "a" }],
			[
				"POST",
				"/glossary",
				{ term: "T", definition: "", synonyms: [1], clientId: "a" },
			],
			["POST", "/glossary", { term: "T", synonyms: [], clientId: "a" }],
			["POST", "/glossary", { term: "T", definition: "", synonyms: [] }],
			[
				"POST",
				"/glossary",
				{ term: "T", definition: "", synonyms: [], clientId: "no spaces" },
			],
			[
				"POST",
				"/glossary",
				{ id: "Nope", term: "T", definition: "", synonyms: [], clientId: "a" },
			],
			["POST", "/glossary/not-an-id/synonyms", { synonym: "x", clientId: "a" }],
			["POST", `/glossary/${MISSING}/synonyms`, { clientId: "a" }],
			["POST", `/glossary/${MISSING}/synonyms`, { synonym: "x" }],
			["DELETE", "/glossary/not-an-id", undefined],
			["DELETE", "/glossary/not-an-id/synonyms/x", undefined],
		];
		for (const [method, path, payload] of bad) {
			const res = await call(method as "POST", path, payload);
			expect(
				res.statusCode,
				`${method} ${path} ${JSON.stringify(payload)}`,
			).toBe(400);
		}
	});

	it("an unknown entry is a 404", async () => {
		for (const [method, path, payload] of [
			[
				"POST",
				`/glossary/${MISSING}/synonyms`,
				{ synonym: "x", clientId: "a" },
			],
			["DELETE", `/glossary/${MISSING}/synonyms/x`, undefined],
			["DELETE", `/glossary/${MISSING}`, undefined],
			[
				"POST",
				"/glossary",
				{ id: MISSING, term: "T", definition: "", synonyms: [], clientId: "a" },
			],
		] as const) {
			const res = await call(method, path, payload);
			expect(res.statusCode, `${method} ${path}`).toBe(404);
			expect(res.json()).toMatchObject({ code: "unknown-entry" });
		}
	});

	it("as of a cutoff or as someone else there is no glossary: 404 no-glossary", async () => {
		// An --as-of review finds the head by the PR's commits.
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
		for (const req of [
			{ pr: pr.arg, viewer: "someone-else" },
			{ pr: pr.arg, asOf: "2099-01-01T00:00:00Z" },
		]) {
			const other = await registry.open(req);
			for (const [method, path, payload] of [
				["GET", "/glossary", undefined],
				[
					"POST",
					"/glossary",
					{ term: "T", definition: "", synonyms: [], clientId: "a" },
				],
				[
					"POST",
					`/glossary/${MISSING}/synonyms`,
					{ synonym: "x", clientId: "a" },
				],
				["DELETE", `/glossary/${MISSING}/synonyms/x`, undefined],
				["DELETE", `/glossary/${MISSING}`, undefined],
			] as const) {
				const res = await call(method, path, payload, other.id);
				expect(res.statusCode, `${JSON.stringify(req)} ${method} ${path}`).toBe(
					404,
				);
				expect(res.json()).toMatchObject({ code: "no-glossary" });
			}
		}
	});

	it("the agent status's glossaryRev moves with each write", async () => {
		const before = await ok("GET", "/agent");
		expect(before.glossaryRev).toBe("");
		await define();
		const after = await ok("GET", "/agent");
		expect(after.glossaryRev).toBe((await ok("GET", "/glossary")).revision);
		expect(after.glossaryRev).not.toBe("");
	});
});
