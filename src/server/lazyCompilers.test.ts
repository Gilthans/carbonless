import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { HEADERS_SCHEMA_REFUSED, lazyCompilers } from "./lazyCompilers";

/*
 * crb serve's Fastify builds its schema compilers on first use (CAR-433):
 * a route with a schema still validates and serializes as Fastify's
 * defaults do (ajv with coercion, fast-json-stringify).
 */
describe("lazyCompilers", () => {
	it("validates and serializes like Fastify's defaults once a route has a schema", async () => {
		const app = Fastify({
			logger: false,
			schemaController: { compilersFactory: lazyCompilers() },
		});
		app.post<{ Body: { n: number }; Querystring: { k: number } }>(
			"/echo",
			{
				schema: {
					body: {
						type: "object",
						required: ["n"],
						properties: { n: { type: "integer" } },
					},
					querystring: {
						type: "object",
						properties: { k: { type: "integer" } },
					},
					response: {
						200: {
							type: "object",
							properties: { n: { type: "integer" }, k: { type: "integer" } },
						},
					},
				},
			},
			async (request) => ({
				n: request.body.n,
				k: request.query.k,
				secret: "dropped by the response schema",
			}),
		);
		try {
			const bad = await app.inject({
				method: "POST",
				url: "/echo",
				payload: { n: "not a number" },
			});
			expect(bad.statusCode).toBe(400);

			const good = await app.inject({
				method: "POST",
				url: "/echo?k=7",
				payload: { n: 3 },
			});
			expect(good.statusCode).toBe(200);
			// Coerced from the query string; extra fields left out.
			expect(good.json()).toEqual({ n: 3, k: 7 });
		} finally {
			await app.close();
		}
	});

	it("refuses a headers schema, which it would check against names Node never sends", async () => {
		const app = Fastify({
			logger: false,
			schemaController: { compilersFactory: lazyCompilers() },
		});
		app.get(
			"/spawn",
			{
				schema: {
					headers: {
						type: "object",
						properties: {
							"X-Crb-Spawn": { type: "string", pattern: "^[0-9a-f]+$" },
						},
					},
				},
			},
			async () => ({ ok: true }),
		);
		try {
			await expect(app.ready()).rejects.toThrow(HEADERS_SCHEMA_REFUSED);
		} finally {
			await app.close();
		}
	});
});
