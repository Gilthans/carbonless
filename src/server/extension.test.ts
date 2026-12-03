import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	EXTENSION_ID,
	keyDigest,
	TURN_PATH,
	type TurnAnswer,
} from "../shared/extension";
import type { ReleaseNotesFile } from "../shared/releaseNotes";
import { registerAccessKey } from "./access";
import { registerExtensionRoutes } from "./extension";
import type { HomeService } from "./home/homeService";

const apps: FastifyInstance[] = [];
let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "crb-ext-"));
});
afterEach(async () => {
	await Promise.all(apps.splice(0).map((a) => a.close()));
	await rm(dir, { recursive: true, force: true });
});

async function app(
	accessKey: string | null,
	notesPath = join(dir, "extension-notes.json"),
) {
	const a = Fastify();
	apps.push(a);
	await registerAccessKey(a, accessKey);
	registerExtensionRoutes(a, { accessKey, notesPath });
	await a.ready();
	return a;
}

const note = (version: string, text: string): ReleaseNotesFile => ({
	version,
	date: null,
	notes: [{ id: "CAR-370", kind: "new", prs: [], text }],
	none: [],
});

describe("POST /api/extension/connect", () => {
	it("refuses without the x-crb-extension header, even with the key", async () => {
		const a = await app("s3cret");
		const res = await a.inject({
			method: "POST",
			url: "/api/extension/connect?key=s3cret",
		});
		expect(res.statusCode).toBe(403);
		expect(res.body).not.toContain("s3cret");
	});

	it("refuses a header other than 1", async () => {
		const a = await app("s3cret");
		const res = await a.inject({
			method: "POST",
			url: "/api/extension/connect?key=s3cret",
			headers: { "x-crb-extension": "yes" },
		});
		expect(res.statusCode).toBe(403);
	});

	it("gives the key with the header and the key", async () => {
		const a = await app("s3cret");
		const res = await a.inject({
			method: "POST",
			url: "/api/extension/connect?key=s3cret",
			headers: { "x-crb-extension": "1" },
		});
		expect(res.statusCode).toBe(200);
		expect(res.json()).toEqual({ key: "s3cret" });
		expect(res.headers["cache-control"]).toBe("no-store");
	});

	it("needs the access key (401 without it)", async () => {
		const a = await app("s3cret");
		const res = await a.inject({
			method: "POST",
			url: "/api/extension/connect",
			headers: { "x-crb-extension": "1" },
		});
		expect(res.statusCode).toBe(401);
		expect(res.body).not.toContain("s3cret");
	});

	it("is POST only: a GET (a link, an img) gets nothing", async () => {
		const a = await app("s3cret");
		const res = await a.inject({
			method: "GET",
			url: "/api/extension/connect?key=s3cret",
			headers: { "x-crb-extension": "1" },
		});
		expect(res.statusCode).toBe(404);
	});

	it("answers no CORS preflight, so no other site can send the header", async () => {
		const a = await app("s3cret");
		const res = await a.inject({
			method: "OPTIONS",
			url: "/api/extension/connect?key=s3cret",
			headers: {
				origin: "https://evil.example",
				"access-control-request-method": "POST",
				"access-control-request-headers": "x-crb-extension",
			},
		});
		expect(res.headers["access-control-allow-origin"]).toBeUndefined();
		expect(res.headers["access-control-allow-headers"]).toBeUndefined();
	});

	it("gives key null when crb runs without a key (RF1)", async () => {
		const a = await app(null);
		const res = await a.inject({
			method: "POST",
			url: "/api/extension/connect",
			headers: { "x-crb-extension": "1" },
		});
		expect(res.statusCode).toBe(200);
		expect(res.json()).toEqual({ key: null });
	});
});

describe("GET /api/extension/status", () => {
	it("gives the key's digest", async () => {
		const a = await app("s3cret");
		const res = await a.inject("/api/extension/status?key=s3cret");
		expect(res.json()).toEqual({ keyDigest: await keyDigest("s3cret") });
		expect(res.body).not.toContain("s3cret");
	});

	it("gives null without a key (RF1)", async () => {
		const a = await app(null);
		const res = await a.inject("/api/extension/status");
		expect(res.json()).toEqual({ keyDigest: null });
	});
});

describe("GET /api/extension/notes", () => {
	it("gives [] when no notes are bundled", async () => {
		const a = await app(null);
		const res = await a.inject("/api/extension/notes");
		expect(res.statusCode).toBe(200);
		expect(res.json()).toEqual([]);
	});

	it("gives [] for a file that isn't JSON", async () => {
		const path = join(dir, "bad.json");
		await writeFile(path, "{nope");
		const a = await app(null, path);
		expect((await a.inject("/api/extension/notes")).json()).toEqual([]);
	});

	it("gives the bundled notes newest first, dropping bad versions", async () => {
		const path = join(dir, "notes.json");
		await writeFile(
			path,
			JSON.stringify([
				note("0.2.0", "Second."),
				note("0.10.0", "Tenth."),
				{ version: "nope", date: null, notes: [], none: [] },
				note("0.1.0", "First."),
				{ ...note("0.3.0", "<b>bold</b>"), extra: 1 },
			]),
		);
		const a = await app(null, path);
		const res = await a.inject("/api/extension/notes");
		const body = res.json() as ReleaseNotesFile[];
		expect(body.map((f) => f.version)).toEqual(["0.10.0", "0.2.0", "0.1.0"]);
		expect(body[0]).toEqual(note("0.10.0", "Tenth."));
	});

	it("reads the bundled file once, when the routes register: no file read per request", async () => {
		const path = join(dir, "once.json");
		await writeFile(path, JSON.stringify([note("0.1.0", "First.")]));
		const a = await app(null, path);
		const first = await a.inject("/api/extension/notes");
		await writeFile(path, JSON.stringify([note("0.2.0", "Second.")]));
		await rm(path);
		const again = await a.inject("/api/extension/notes");
		expect(again.json()).toEqual(first.json());
		expect((again.json() as ReleaseNotesFile[]).map((f) => f.version)).toEqual([
			"0.1.0",
		]);
	});
});

describe("GET /api/extension/turn", () => {
	const answer: TurnAnswer = {
		mine: 2,
		others: 1,
		pending: false,
		asOf: "2026-12-03T10:00:00.000Z",
		failed: 0,
		gh: "ok",
	};
	const fakeHome = (turnCounts: () => Promise<TurnAnswer>) =>
		({ turnCounts }) as unknown as HomeService;
	async function turnApp(home?: HomeService) {
		const a = Fastify();
		apps.push(a);
		await registerAccessKey(a, "s3cret");
		registerExtensionRoutes(a, {
			accessKey: "s3cret",
			notesPath: join(dir, "none.json"),
			home,
		});
		await a.ready();
		return a;
	}
	const origin = `chrome-extension://${EXTENSION_ID}`;
	const get = (a: FastifyInstance, headers: Record<string, string> = {}) =>
		a.inject({ url: `${TURN_PATH}?key=s3cret`, headers });

	it("answers the counts with no-store and Vary: Origin", async () => {
		const a = await turnApp(fakeHome(async () => answer));
		const res = await get(a);
		expect(res.statusCode).toBe(200);
		expect(res.json()).toEqual(answer);
		expect(res.headers["cache-control"]).toBe("no-store");
		expect(res.headers.vary).toBe("Origin");
	});

	it("Access-Control-Allow-Origin is the extension's origin only", async () => {
		const a = await turnApp(fakeHome(async () => answer));
		const ok = await get(a, { origin });
		expect(ok.headers["access-control-allow-origin"]).toBe(origin);
		for (const other of [
			"https://evil.example",
			`chrome-extension://${"a".repeat(32)}`,
		]) {
			const res = await get(a, { origin: other });
			expect(res.headers["access-control-allow-origin"]).toBeUndefined();
			expect(res.headers.vary).toBe("Origin");
		}
	});

	it("401 without the key is readable by the extension's origin only", async () => {
		const a = await turnApp(fakeHome(async () => answer));
		const res = await a.inject({ url: TURN_PATH, headers: { origin } });
		expect(res.statusCode).toBe(401);
		expect(res.headers["access-control-allow-origin"]).toBe(origin);
		expect(res.headers.vary).toBe("Origin");
		const other = await a.inject({
			url: TURN_PATH,
			headers: { origin: "https://evil.example" },
		});
		expect(other.statusCode).toBe(401);
		expect(other.headers["access-control-allow-origin"]).toBeUndefined();
	});

	it("500, not a hang, if counting ever throws", async () => {
		const a = await turnApp(
			fakeHome(async () => {
				throw new Error("boom");
			}),
		);
		expect((await get(a)).statusCode).toBe(500);
	});

	it("404 when crb runs without Home", async () => {
		const a = await turnApp();
		const res = await get(a, { origin });
		expect(res.statusCode).toBe(404);
		expect(res.headers["access-control-allow-origin"]).toBe(origin);
		const other = await get(a, { origin: "https://evil.example" });
		expect(other.statusCode).toBe(404);
		expect(other.headers["access-control-allow-origin"]).toBeUndefined();
	});
});
