import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { EXTENSION_ID, TURN_PATH } from "../shared/extension";
import {
	KEY_COOKIE_MAX_AGE_S,
	registerAccessKey,
	registerHostCheck,
} from "./access";
import { registerExtensionRoutes } from "./extension";
import type { HomeService } from "./home/homeService";

const apps: FastifyInstance[] = [];
afterEach(async () => {
	await Promise.all(apps.splice(0).map((a) => a.close()));
});

/** A listening app: the cookie is named after the listening port. */
async function app(
	key: string | null,
	publicUrl?: string,
): Promise<FastifyInstance> {
	const app = Fastify();
	apps.push(app);
	await registerAccessKey(app, key, publicUrl);
	app.get("/api/x", async () => ({ ok: true }));
	await app.listen({ port: 0, host: "127.0.0.1" });
	return app;
}

function cookieName(a: FastifyInstance): string {
	const address = a.server.address();
	if (!address || typeof address === "string") throw new Error("not listening");
	return `crb_key_${address.port}`;
}

describe("registerAccessKey", () => {
	it("lets everything through without a key", async () => {
		const res = await (await app(null)).inject("/api/x");
		expect(res.statusCode).toBe(200);
	});

	it("requires the key in the URL or the cookie", async () => {
		const a = await app("s3cret");
		const none = await a.inject("/api/x");
		expect(none.statusCode).toBe(401);
		expect(none.json()).toEqual({ error: "Missing or wrong access key" });

		const withKey = await a.inject("/api/x?key=s3cret");
		expect(withKey.statusCode).toBe(200);
		const cookie = String(withKey.headers["set-cookie"]);
		expect(cookie).toContain(`${cookieName(a)}=s3cret`);
		expect(cookie).toContain("HttpOnly");
		expect(cookie).toContain("SameSite=Lax");
		expect(cookie).toContain("Path=/");

		const withCookie = await a.inject({
			url: "/api/x",
			cookies: { [cookieName(a)]: "s3cret" },
		});
		expect(withCookie.statusCode).toBe(200);
	});

	it("keeps the cookie a week from the last visit, not just the browser session", async () => {
		const a = await app("s3cret");
		const week = `Max-Age=${7 * 24 * 60 * 60}`;
		expect(KEY_COOKIE_MAX_AGE_S).toBe(7 * 24 * 60 * 60);
		const withKey = await a.inject("/api/x?key=s3cret");
		expect(String(withKey.headers["set-cookie"])).toContain(week);
		// A visit on the cookie alone (a reload: the page strips ?key=) sets
		// it again, for another week.
		const withCookie = await a.inject({
			url: "/api/x",
			cookies: { [cookieName(a)]: "s3cret" },
		});
		const again = String(withCookie.headers["set-cookie"]);
		expect(again).toContain(`${cookieName(a)}=s3cret`);
		expect(again).toContain(week);
		expect(again).toContain("HttpOnly");
		expect(again).toContain("SameSite=Lax");
		// A refused request sets nothing.
		const wrong = await a.inject({
			url: "/api/x",
			cookies: { [cookieName(a)]: "nope" },
		});
		expect(wrong.statusCode).toBe(401);
		expect(wrong.headers["set-cookie"]).toBeUndefined();
	});

	it("marks the cookie Secure when it comes over an HTTPS public URL", async () => {
		const a = await app("s3cret", "https://box.tail0.ts.net:8443");
		const set = async (host: string) =>
			String(
				(await a.inject({ url: "/api/x?key=s3cret", headers: { host } }))
					.headers["set-cookie"],
			);
		expect(await set("box.tail0.ts.net:8443")).toContain("Secure");
		expect(await set("127.0.0.1:4747")).not.toContain("Secure");
		const plain = await app("s3cret", "http://box.local:8080");
		const res = await plain.inject({
			url: "/api/x?key=s3cret",
			headers: { host: "box.local:8080" },
		});
		expect(String(res.headers["set-cookie"])).not.toContain("Secure");
	});

	it("refuses a wrong key", async () => {
		const a = await app("s3cret");
		expect((await a.inject("/api/x?key=s3cre")).statusCode).toBe(401);
		expect((await a.inject("/api/x?key=s3cret2")).statusCode).toBe(401);
		const wrongCookie = await a.inject({
			url: "/api/x",
			cookies: { [cookieName(a)]: "nope" },
		});
		expect(wrongCookie.statusCode).toBe(401);
	});

	it("keeps the cookies of two instances on one host apart", async () => {
		// Cookies ignore ports: a browser sends both instances' cookies to each.
		const a = await app("key-a");
		const b = await app("key-b");
		const setA = String(
			(await a.inject("/api/x?key=key-a")).headers["set-cookie"],
		);
		const setB = String(
			(await b.inject("/api/x?key=key-b")).headers["set-cookie"],
		);
		expect(setA).toContain(`${cookieName(a)}=key-a`);
		expect(setB).toContain(`${cookieName(b)}=key-b`);
		expect(cookieName(a)).not.toBe(cookieName(b));
		const both = { [cookieName(a)]: "key-a", [cookieName(b)]: "key-b" };
		expect((await a.inject({ url: "/api/x", cookies: both })).statusCode).toBe(
			200,
		);
		expect((await b.inject({ url: "/api/x", cookies: both })).statusCode).toBe(
			200,
		);
		// Each instance only accepts its own cookie.
		const onlyB = { [cookieName(b)]: "key-b" };
		expect((await a.inject({ url: "/api/x", cookies: onlyB })).statusCode).toBe(
			401,
		);
	});
});

describe("registerHostCheck: the extension's cross-site exception", () => {
	const origin = `chrome-extension://${EXTENSION_ID}`;
	async function hostApp() {
		const a = Fastify();
		apps.push(a);
		registerHostCheck(a, { loopback: true });
		await registerAccessKey(a, "s3cret");
		registerExtensionRoutes(a, {
			accessKey: "s3cret",
			notesPath: "/nonexistent",
			home: {
				turnCounts: async () => ({ mine: 1 }),
			} as unknown as HomeService,
		});
		a.post(TURN_PATH, async () => ({ ok: true }));
		a.get(`${TURN_PATH}/`, async () => ({ ok: true }));
		await a.listen({ port: 0, host: "127.0.0.1" });
		const address = a.server.address();
		if (!address || typeof address === "string") throw new Error("no port");
		return { a, host: `127.0.0.1:${address.port}` };
	}
	const send = (
		{ a, host }: Awaited<ReturnType<typeof hostApp>>,
		method: "GET" | "POST",
		url: string,
		originHeader: string,
	) =>
		a.inject({
			method,
			url,
			headers: {
				host,
				origin: originHeader,
				"sec-fetch-site": "cross-site",
			},
		});

	it("lets the extension's GET of the turn path through", async () => {
		const h = await hostApp();
		const res = await send(h, "GET", `${TURN_PATH}?key=s3cret`, origin);
		expect(res.statusCode).toBe(200);
	});

	it("still needs the key", async () => {
		const h = await hostApp();
		expect((await send(h, "GET", TURN_PATH, origin)).statusCode).toBe(401);
	});

	it("refuses everything else cross-site", async () => {
		const h = await hostApp();
		const key = "?key=s3cret";
		const cases: [string, string, string][] = [
			["GET", `${TURN_PATH}${key}`, `chrome-extension://${"a".repeat(32)}`],
			["GET", `${TURN_PATH}${key}`, "https://evil.example"],
			["POST", `${TURN_PATH}${key}`, origin],
			["GET", `${TURN_PATH}/${key}`, origin],
			["GET", `/api/extension/%74urn${key}`, origin],
			["GET", `/api/extension/status${key}`, origin],
		];
		for (const [method, url, o] of cases) {
			const res = await send(h, method as "GET" | "POST", url, o);
			expect(res.statusCode, `${method} ${url} ${o}`).toBe(403);
			expect(res.headers["access-control-allow-origin"]).toBeUndefined();
		}
	});
});
