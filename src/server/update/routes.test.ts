import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app";
import { SessionRegistry } from "../registry";
import { BOOT_ID, BUILD } from "../version";
import type { RegistryAnswer } from "./registry";
import { Updater } from "./updater";

let host = "";
const apps: { close(): Promise<unknown> }[] = [];
afterEach(async () => {
	for (const a of apps.splice(0)) await a.close();
});

async function app(updater?: Updater, accessKey: string | null = null) {
	const a = await buildApp(new SessionRegistry(), { accessKey, updater });
	apps.push(a);
	// The loopback Host check needs the real listening port.
	await a.listen({ port: 0, host: "127.0.0.1" });
	const address = a.server.address();
	if (!address || typeof address === "string") throw new Error("no port");
	host = `127.0.0.1:${address.port}`;
	return a;
}

describe("/api/update", () => {
	it("without an updater: nothing on offer, and Update refused", async () => {
		const a = await app();
		const res = await a.inject({ url: "/api/update", headers: { host } });
		expect(res.statusCode).toBe(200);
		expect(res.headers["cache-control"]).toBe("no-store");
		expect(res.json()).toEqual({
			current: BUILD.version,
			available: null,
			releaseUrl: null,
			oneClick: false,
			command: null,
			state: "idle",
			failed: null,
			commit: BUILD.commit,
			boot: BOOT_ID,
			channel: expect.stringMatching(/^(rc|latest)$/),
			channelOlder: null,
			autoInstall: false,
			autoWaiting: null,
			installed: null,
			install: null,
			byHand: false,
			byHandReason: null,
			byHandManager: null,
			lastChecked: null,
			checkError: null,
			checksOff: "unavailable",
			withdrawn: null,
		});
		const check = await a.inject({
			method: "POST",
			url: "/api/update/check",
			headers: { host },
		});
		expect(check.statusCode).toBe(409);
		const post = await a.inject({
			method: "POST",
			url: "/api/update",
			headers: { host },
			payload: { version: "9.9.9" },
		});
		expect(post.statusCode).toBe(409);
	});

	it("/api/update says the running version is withdrawn, with the reason (CAR-212)", async () => {
		const updater = new Updater({
			build: { version: "0.2.0", commit: "a".repeat(40) },
			enabled: true,
			install: null,
			check: async () => ({
				newer: "0.2.1",
				withdrawn: "<img src=x onerror=alert(1)>",
				deprecated: [],
			}),
			service: async () => null,
			exit: () => {},
			port: () => 4747,
		});
		const a = await app(updater);
		expect(
			(await a.inject({ url: "/api/update", headers: { host } })).json(),
		).toMatchObject({ withdrawn: null, lastChecked: null });
		await updater.checkNow();
		const info = await a.inject({ url: "/api/update", headers: { host } });
		// JSON, never HTML: the page shows it as text.
		expect(info.headers["content-type"]).toMatch(/^application\/json/);
		expect(info.json()).toMatchObject({
			available: "0.2.1",
			withdrawn: { reason: "<img src=x onerror=alert(1)>" },
		});
	});

	it("offers the updater's version; Update takes only that one", async () => {
		const exits: number[] = [];
		const updater = new Updater({
			build: { version: "0.2.0", commit: "a".repeat(40) },
			enabled: true,
			install: {
				pm: "npm",
				root: "/p/lib/node_modules/carbonless-review",
				home: "/p",
				writable: true,
				packages: [],
				scan: [],
			},
			check: async () => ({ newer: "0.3.0", withdrawn: null, deprecated: [] }),
			service: async () => null,
			exit: (c) => exits.push(c),
			port: () => 4747,
			// Never this test worker's exit (CAR-460's trace).
			onProcessExit: () => {},
			startHelper: async () => {},
			graceMs: 10,
		});
		await updater.start();
		await updater.checkNow();
		const a = await app(updater);
		expect(
			(await a.inject({ url: "/api/update", headers: { host } })).json(),
		).toMatchObject({ available: "0.3.0", oneClick: true });
		const bad = await a.inject({
			method: "POST",
			url: "/api/update",
			headers: { host },
			payload: {},
		});
		expect(bad.statusCode).toBe(400);
		const other = await a.inject({
			method: "POST",
			url: "/api/update",
			headers: { host },
			payload: { version: "0.4.0" },
		});
		expect(other.statusCode).toBe(409);
		const ok = await a.inject({
			method: "POST",
			url: "/api/update",
			headers: { host },
			payload: { version: "0.3.0" },
		});
		expect(ok.statusCode).toBe(202);
		expect(ok.json()).toMatchObject({ state: "restarting" });
		updater.stop();
	});

	it("check now: the fresh info, one check for concurrent asks; refused when checks are off", async () => {
		let asked = 0;
		let release: (v: RegistryAnswer) => void = () => {};
		const updater = new Updater({
			build: { version: "0.2.0", commit: "a".repeat(40) },
			enabled: true,
			install: null,
			check: () => {
				asked++;
				return new Promise((r) => {
					release = r;
				});
			},
			service: async () => null,
			exit: () => {},
			port: () => 4747,
		});
		const a = await app(updater);
		const post = () =>
			a.inject({ method: "POST", url: "/api/update/check", headers: { host } });
		const first = post();
		const second = post();
		await expect.poll(() => asked).toBe(1);
		release({ newer: "0.3.0", withdrawn: null, deprecated: [] });
		const [one, two] = await Promise.all([first, second]);
		expect(asked).toBe(1);
		for (const res of [one, two]) {
			expect(res.statusCode).toBe(200);
			expect(res.headers["cache-control"]).toBe("no-store");
			expect(res.json()).toMatchObject({
				available: "0.3.0",
				byHand: true,
				byHandReason: "no-install",
				command: "npm install -g carbonless-review@0.3.0",
				checkError: null,
			});
			expect(res.json().lastChecked).toEqual(expect.any(String));
		}
		const off = await app(
			new Updater({
				build: { version: "0.2.0", commit: "a".repeat(40) },
				enabled: false,
				off: "config",
				install: null,
				exit: () => {},
				port: () => 4747,
			}),
		);
		const refused = await off.inject({
			method: "POST",
			url: "/api/update/check",
			headers: { host },
		});
		expect(refused.statusCode).toBe(409);
		expect(
			(await off.inject({ url: "/api/update", headers: { host } })).json(),
		).toMatchObject({ checksOff: "config" });
	});

	it("a soft check (hovering the offer, CAR-422) answers a check that just finished; a plain one always asks", async () => {
		let asked = 0;
		let newer = "0.3.0";
		const updater = new Updater({
			build: { version: "0.2.0", commit: "a".repeat(40) },
			enabled: true,
			install: null,
			check: async () => {
				asked++;
				return { newer, withdrawn: null, deprecated: [] };
			},
			service: async () => null,
			exit: () => {},
			port: () => 4747,
		});
		const a = await app(updater);
		const soft = () =>
			a.inject({
				method: "POST",
				url: "/api/update/check",
				headers: { host },
				payload: { soft: true },
			});
		expect((await soft()).json()).toMatchObject({ available: "0.3.0" });
		expect(asked).toBe(1);
		newer = "0.4.0";
		const again = await soft();
		expect(again.statusCode).toBe(200);
		expect(again.json()).toMatchObject({ available: "0.3.0" });
		expect(asked).toBe(1);
		const plain = await a.inject({
			method: "POST",
			url: "/api/update/check",
			headers: { host },
		});
		expect(plain.json()).toMatchObject({ available: "0.4.0" });
		expect(asked).toBe(2);
	});

	it("channel switch (CAR-376): saves, follows at once, answers the fresh info; bad bodies 400, checks off 409, a failed save 500 with why, another site 403", async () => {
		const saved: string[] = [];
		const channels: string[] = [];
		let failSave = false;
		const updater = new Updater({
			build: { version: "0.3.0-rc.3", commit: "a".repeat(40) },
			enabled: true,
			install: null,
			check: async (_current, channel) => {
				channels.push(channel);
				return channel === "rc"
					? {
							newer: "0.3.0-rc.5",
							withdrawn: null,
							deprecated: [],
							tagged: "0.3.0-rc.5",
						}
					: { newer: null, withdrawn: null, deprecated: [], tagged: "0.2.0" };
			},
			channel: "rc",
			saveChannel: async (c) => {
				if (failSave) throw new Error("EACCES");
				saved.push(c);
			},
			service: async () => null,
			exit: () => {},
			port: () => 4747,
		});
		await updater.checkNow();
		const a = await app(updater);
		const post = (payload: unknown, headers: Record<string, string> = {}) =>
			a.inject({
				method: "POST",
				url: "/api/update/channel",
				headers: { host, ...headers },
				payload: payload as Record<string, unknown>,
			});
		const latest = await post({ channel: "latest" });
		expect(latest.statusCode).toBe(200);
		expect(latest.headers["cache-control"]).toBe("no-store");
		expect(latest.json()).toMatchObject({
			channel: "latest",
			available: null,
			channelOlder: "0.2.0",
		});
		expect(saved).toEqual(["latest"]);
		expect(channels).toEqual(["rc", "latest"]);
		for (const bad of [{}, { channel: "beta" }, { channel: ["rc"] }]) {
			expect((await post(bad)).statusCode).toBe(400);
		}
		const cross = await post(
			{ channel: "rc" },
			{ origin: "https://evil.example" },
		);
		expect(cross.statusCode).toBe(403);
		failSave = true;
		const broken = await post({ channel: "rc" });
		expect(broken.statusCode).toBe(500);
		expect(broken.json().error).toBe("config.json not saved: EACCES");
		failSave = false;
		expect((await post({ channel: "rc" })).json()).toMatchObject({
			channel: "rc",
			available: "0.3.0-rc.5",
			channelOlder: null,
		});
		expect(saved).toEqual(["latest", "rc"]);
		const off = await app(
			new Updater({
				build: { version: "0.2.0", commit: "a".repeat(40) },
				enabled: false,
				off: "env",
				install: null,
				exit: () => {},
				port: () => 4747,
			}),
		);
		const refused = await off.inject({
			method: "POST",
			url: "/api/update/channel",
			headers: { host },
			payload: { channel: "rc" },
		});
		expect(refused.statusCode).toBe(409);
		const none = await app();
		expect(
			(
				await none.inject({
					method: "POST",
					url: "/api/update/channel",
					headers: { host },
					payload: { channel: "rc" },
				})
			).statusCode,
		).toBe(409);
	});

	it("auto-install (CAR-423): the switch saves and answers the fresh info; tabs' busy reports; installed notes; bad bodies 400, another site 403", async () => {
		const saved: boolean[] = [];
		const updater = new Updater({
			build: { version: "0.2.0", commit: "a".repeat(40) },
			enabled: true,
			install: null,
			check: async () => ({ newer: null, withdrawn: null, deprecated: [] }),
			saveAutoInstall: async (on) => {
				saved.push(on);
			},
			service: async () => null,
			exit: () => {},
			port: () => 4747,
		});
		const a = await app(updater);
		const post = (
			url: string,
			payload: unknown,
			headers: Record<string, string> = {},
		) =>
			a.inject({
				method: "POST",
				url,
				headers: { host, ...headers },
				payload: payload as Record<string, unknown>,
			});
		// No install crb knows: by hand, so on is refused; off is saved.
		expect((await post("/api/update/auto", { on: true })).statusCode).toBe(409);
		const off = await post("/api/update/auto", { on: false });
		expect(off.statusCode).toBe(200);
		expect(off.headers["cache-control"]).toBe("no-store");
		expect(off.json()).toMatchObject({ autoInstall: false, installed: null });
		expect(saved).toEqual([false]);
		for (const bad of [{}, { on: "yes" }]) {
			expect((await post("/api/update/auto", bad)).statusCode).toBe(400);
		}
		expect(
			(
				await post(
					"/api/update/auto",
					{ on: false },
					{ origin: "https://evil.example" },
				)
			).statusCode,
		).toBe(403);
		// A tab's report: busy keeps crb from idling, clearing it lets it.
		const busy = await post("/api/update/busy", { tab: "t-1", busy: true });
		expect(busy.statusCode).toBe(204);
		expect(updater.idle.busyTabs()).toBe(1);
		await post("/api/update/busy", { tab: "t-1", busy: false });
		expect(updater.idle.busyTabs()).toBe(0);
		for (const bad of [
			{ tab: "t-1" },
			{ tab: "a b", busy: true },
			{ tab: "x".repeat(65), busy: true },
			{ busy: true },
		]) {
			expect((await post("/api/update/busy", bad)).statusCode).toBe(400);
		}
		expect(
			(
				await post(
					"/api/update/busy",
					{ tab: "t-2", busy: true },
					{ origin: "https://evil.example" },
				)
			).statusCode,
		).toBe(403);
		expect(updater.idle.busyTabs()).toBe(0);
		// Nothing auto-installed: no notes.
		const notes = await a.inject({
			url: "/api/update/installed-notes",
			headers: { host },
		});
		expect(notes.statusCode).toBe(409);
	});

	it("auto-install waits for requests under way: each API request counts from its start to its response, the update polls never", async () => {
		const updater = new Updater({
			build: { version: "0.2.0", commit: "a".repeat(40) },
			enabled: false,
			install: null,
			exit: () => {},
			port: () => 4747,
		});
		const a = await buildApp(new SessionRegistry(), {
			accessKey: null,
			updater,
		});
		apps.push(a);
		let open: () => void = () => {};
		const gate = new Promise<void>((r) => {
			open = r;
		});
		a.get("/api/_held", async () => {
			await gate;
			return {};
		});
		await a.listen({ port: 0, host: "127.0.0.1" });
		const address = a.server.address();
		if (!address || typeof address === "string") throw new Error("no port");
		host = `127.0.0.1:${address.port}`;
		const held = a.inject({ url: "/api/_held", headers: { host } });
		await expect.poll(() => updater.idle.inFlight()).toBe(1);
		await a.inject({ url: "/api/update", headers: { host } });
		await a.inject({ url: "/api/version", headers: { host } });
		expect(updater.idle.inFlight()).toBe(1);
		open();
		await held;
		expect(updater.idle.inFlight()).toBe(0);
	});

	it("an update poll with its page's tab id (x-crb-tab) says the page saw the state; one without, or with a bad id, says nothing (CAR-601)", async () => {
		const updater = new Updater({
			build: { version: "0.2.0", commit: "a".repeat(40) },
			enabled: false,
			install: null,
			exit: () => {},
			port: () => 4747,
		});
		const a = await app(updater);
		for (const tab of [undefined, "<b>", "x".repeat(65)]) {
			const headers: Record<string, string> = { host };
			if (tab !== undefined) headers["x-crb-tab"] = tab;
			expect((await a.inject({ url: "/api/update", headers })).statusCode).toBe(
				200,
			);
		}
		expect(updater.idle.pagesBehind(updater.idle.now() + 1)).toBe(0);
		await a.inject({
			url: "/api/update",
			headers: { host, "x-crb-tab": "tab-1" },
		});
		expect(updater.idle.pagesBehind(updater.idle.now() + 1)).toBe(1);
	});

	it("an agent's MCP call (POST /mcp) counts as under way until its response ends: an update's drain waits for it (CAR-601)", async () => {
		const updater = new Updater({
			build: { version: "0.2.0", commit: "a".repeat(40) },
			enabled: false,
			install: null,
			exit: () => {},
			port: () => 4747,
		});
		const a = await buildApp(new SessionRegistry(), {
			accessKey: null,
			updater,
		});
		apps.push(a);
		let open: () => void = () => {};
		const gate = new Promise<void>((r) => {
			open = r;
		});
		// The call held before the MCP route runs (its tool's write).
		a.addHook("preHandler", async (request) => {
			if (request.url === "/mcp") await gate;
		});
		await a.listen({ port: 0, host: "127.0.0.1" });
		const address = a.server.address();
		if (!address || typeof address === "string") throw new Error("no port");
		host = `127.0.0.1:${address.port}`;
		const call = a.inject({
			method: "POST",
			url: "/mcp",
			headers: { host, "content-type": "application/json" },
			payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
		});
		await expect.poll(() => updater.idle.inFlight()).toBe(1);
		open();
		await call;
		await expect.poll(() => updater.idle.inFlight()).toBe(0);
	});

	it("check now is refused from another site", async () => {
		let asked = 0;
		const updater = {
			info: () => ({ checksOff: null }),
			checkNow: async () => {
				asked++;
			},
		} as unknown as Updater;
		const a = await app(updater);
		const cross = await a.inject({
			method: "POST",
			url: "/api/update/check",
			headers: { host, origin: "https://evil.example" },
		});
		expect(cross.statusCode).toBe(403);
		expect(asked).toBe(0);
	});

	it("Update is refused from another site, and without the key", async () => {
		let asked = 0;
		const updater = {
			info: () => {
				throw new Error("not asked");
			},
			update: async () => {
				asked++;
				throw new Error("not asked");
			},
		} as unknown as Updater;
		const a = await app(updater);
		const cross = await a.inject({
			method: "POST",
			url: "/api/update",
			headers: { host, origin: "https://evil.example" },
			payload: { version: "0.3.0" },
		});
		expect(cross.statusCode).toBe(403);
		const site = await a.inject({
			method: "POST",
			url: "/api/update",
			headers: { host, "sec-fetch-site": "cross-site" },
			payload: { version: "0.3.0" },
		});
		expect(site.statusCode).toBe(403);
		const keyed = await app(updater, "k3y");
		const nokey = await keyed.inject({
			method: "POST",
			url: "/api/update",
			headers: { host },
			payload: { version: "0.3.0" },
		});
		expect(nokey.statusCode, nokey.body).toBe(401);
		expect(asked).toBe(0);
	});
});
