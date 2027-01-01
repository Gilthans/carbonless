import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ghCallKinds } from "../../test/gh-log";
import { GIT_TEST_TIMEOUTS } from "../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../test/pr-fixture";
import type { Person } from "../shared/home";
import { runGh } from "./gh";
import { HomeService } from "./home/homeService";
import { SessionRegistry } from "./registry";
import { VIEWER_TTL_MS, ViewerCache } from "./viewerCache";

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

describe("ViewerCache", () => {
	const octo: Person = {
		login: "Octo_Cat",
		avatarUrl: "https://avatars.example/a",
	};
	/** A cache over a counted read, on a clock the test moves. */
	const counted = (answers: (() => Promise<Person>)[] = []) => {
		let now = 1_000;
		let reads = 0;
		const cache = new ViewerCache({
			now: () => now,
			read: () => {
				reads++;
				return answers.shift()?.() ?? Promise.resolve(octo);
			},
		});
		return {
			cache,
			reads: () => reads,
			advance: (ms: number) => {
				now += ms;
			},
		};
	};

	it("keeps the login for VIEWER_TTL_MS, then reads it again", async () => {
		const c = counted();
		expect(await c.cache.get()).toEqual(octo);
		c.advance(VIEWER_TTL_MS);
		expect(await c.cache.slug()).toBe("octo-cat");
		expect(c.reads()).toBe(1);
		c.advance(1);
		await c.cache.get();
		expect(c.reads()).toBe(2);
	});

	it("shares one read between calls at once, and keeps no failed read", async () => {
		let answer: (p: Person) => void = () => {};
		const c = counted([
			() => Promise.reject(new Error("offline")),
			() =>
				new Promise<Person>((resolve) => {
					answer = resolve;
				}),
		]);
		await expect(c.cache.get()).rejects.toThrow("offline");
		const [a, b] = [c.cache.get(), c.cache.get()];
		answer(octo);
		expect(await a).toEqual(octo);
		expect(await b).toEqual(octo);
		expect(c.reads()).toBe(2);
	});

	it("gives the login, its slug and the avatar from one read (CAR-529)", async () => {
		const c = counted();
		expect(await c.cache.me()).toEqual({
			login: octo.login,
			slug: "octo-cat",
			avatarUrl: octo.avatarUrl,
		});
		expect(c.reads()).toBe(1);
	});

	it("reads again after forget()", async () => {
		const c = counted();
		await c.cache.get();
		c.cache.forget();
		await c.cache.get();
		expect(c.reads()).toBe(2);
	});

	it("refuses a login with nothing to slug", async () => {
		const c = counted([() => Promise.resolve({ login: "--", avatarUrl: "" })]);
		await expect(c.cache.slug()).rejects.toThrow(
			"Could not determine your GitHub login",
		);
	});

	describe("quick() (CAR-462)", () => {
		const other: Person = {
			login: "Other",
			avatarUrl: "https://avatars.example/b",
		};
		/** A read the test answers by hand. */
		const heldRead = () => {
			let answer: (p: Person) => void = () => {};
			const read = () =>
				new Promise<Person>((resolve) => {
					answer = resolve;
				});
			return { read, answer: (p: Person) => answer(p) };
		};
		let dir: string;
		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), "crb-viewer-"));
		});
		afterEach(() => {
			rmSync(dir, { recursive: true, force: true });
		});

		it("waits for a first read; once expired answers the known login at once while it's read again (held); a switched account shows after that read", async () => {
			const held = heldRead();
			const c = counted([() => Promise.resolve(octo), () => held.read()]);
			expect(await c.cache.quick()).toEqual(octo);
			c.advance(VIEWER_TTL_MS + 1);
			// The read is held: answered at once all the same.
			expect(await c.cache.quick()).toEqual(octo);
			expect(await c.cache.quick()).toEqual(octo);
			expect(c.reads()).toBe(2);
			held.answer(other);
			await c.cache.flushed();
			expect(await c.cache.quick()).toEqual(other);
			expect(c.reads()).toBe(2);
		});

		it("get() still waits for an expired login's read", async () => {
			const held = heldRead();
			const c = counted([() => Promise.resolve(octo), () => held.read()]);
			await c.cache.get();
			c.advance(VIEWER_TTL_MS + 1);
			let got: Person | undefined;
			const getting = c.cache.get().then((p) => {
				got = p;
			});
			expect(await c.cache.quick()).toEqual(octo);
			expect(got).toBeUndefined();
			held.answer(other);
			await getting;
			expect(got).toEqual(other);
		});

		it("a failed background read keeps the known login (offline) and tries again on the next ask", async () => {
			const c = counted([
				() => Promise.resolve(octo),
				() => Promise.reject(new Error("offline")),
				() => Promise.resolve(octo),
			]);
			await c.cache.quick();
			c.advance(VIEWER_TTL_MS + 1);
			expect(await c.cache.quick()).toEqual(octo);
			await c.cache.flushed();
			expect(await c.cache.quick()).toEqual(octo);
			expect(c.reads()).toBe(3);
		});

		it("a restart answers from the kept file while the read is held; forget() drops the file", async () => {
			const file = join(dir, "home", "viewer.json");
			const before = new ViewerCache({ file, read: async () => octo });
			await before.quick();
			await before.flushed();
			expect(existsSync(file)).toBe(true);

			const held = heldRead();
			const after = new ViewerCache({ file, read: held.read });
			expect(await after.quick()).toEqual(octo);
			held.answer(other);
			await after.flushed();
			expect(await after.quick()).toEqual(other);
			expect(JSON.parse(readFileSync(file, "utf8")).login).toBe("Other");

			after.forget();
			await after.flushed();
			expect(existsSync(file)).toBe(false);
		});

		it("another GitHub host's file, or one that isn't a login, is waited past", async () => {
			const file = join(dir, "viewer.json");
			const host = { name: "github.com" };
			const first = new ViewerCache({
				file,
				read: async () => octo,
				host: () => host.name,
			});
			await first.quick();
			await first.flushed();
			const cases: [string, string | null][] = [
				["ghe.example", null],
				["github.com", "not json"],
				[
					"github.com",
					'{"v":1,"host":"github.com","login":"--","avatarUrl":""}',
				],
				[
					"github.com",
					'{"v":1,"host":"github.com","login":"Octo","avatarUrl":"javascript:alert(1)"}',
				],
			];
			for (const [name, text] of cases) {
				host.name = name;
				if (text !== null) writeFileSync(file, text);
				const held = heldRead();
				let asked = 0;
				const cache = new ViewerCache({
					file,
					read: () => {
						asked++;
						return held.read();
					},
					host: () => host.name,
				});
				let got: Person | undefined;
				const asking = cache.quick().then((p) => {
					got = p;
				});
				await vi.waitFor(() => expect(asked).toBe(1));
				expect(got).toBeUndefined();
				held.answer(other);
				await asking;
				expect(got).toEqual(other);
			}
		});
	});

	describe("with the fake gh", () => {
		let pr: PrFixture;
		let registry: SessionRegistry | undefined;
		beforeEach(() => {
			pr = createPrFixture();
		});
		afterEach(async () => {
			await registry?.closeAll();
			registry = undefined;
			await pr.cleanup();
		});
		const viewerReads = () =>
			ghCallKinds(pr.ghLog()).filter((k) => k === "viewer").length;

		it("reads the login again once any gh call found gh logged out", async () => {
			const cache = new ViewerCache();
			expect(await cache.slug()).toBe("octo-cat");
			await cache.slug();
			expect(viewerReads()).toBe(1);
			pr.scenario({ loggedOut: true });
			await expect(runGh(["api", "user"])).rejects.toThrow(
				"gh is not logged in",
			);
			await expect(cache.get()).rejects.toThrow("gh is not logged in");
			// quick() too: a logout seen voids the known login (CAR-462).
			await expect(cache.quick()).rejects.toThrow("gh is not logged in");
			pr.scenario({ user: { login: "Other" } });
			expect(await cache.slug()).toBe("other");
			expect(viewerReads()).toBe(4);
		});

		it("is the server's: opens share one read with Home, without `gh auth status`; a reset reads it again", async () => {
			const viewers = new ViewerCache();
			registry = new SessionRegistry({ viewers });
			const config = { views: [], refresh: { minutes: 5 } };
			const home = new HomeService({
				config: {
					read: async () => ({ config, problems: [] }),
					update: async () => config,
				},
				viewers,
			});
			await registry.open({ pr: pr.arg });
			// Another request form: an open of its own.
			await registry.open({ pr: pr.arg, viewer: "someone-else" });
			expect(await home.viewerLogin()).toBe("Octo_Cat");
			expect(viewerReads()).toBe(1);
			expect(pr.ghLog()).not.toMatch(/^auth status/m);
			await registry.reset();
			await registry.open({ pr: pr.arg });
			expect(viewerReads()).toBe(2);
		});
	});
});
