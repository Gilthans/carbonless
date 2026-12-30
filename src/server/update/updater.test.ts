import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigUnreadableError } from "../config";
import { BOOT_ID } from "../version";
import type { Install } from "./install";
import { type RegistryAnswer, RegistryError } from "./registry";
import { isNewer } from "./semver";
import type { HelperConfig } from "./updateHelper";
import {
	CHECK_EVERY_MS,
	CHECK_FRESH_MS,
	ChannelSaveError,
	freshMsFrom,
	serveChecksOff,
	UpdateRefusedError,
	Updater,
	type UpdaterOptions,
	updaterFor,
} from "./updater";
import { parseCrbTrace } from "./updateTrace";

const BUILD = { version: "0.2.0", commit: "a".repeat(40) };
/** A check's answer: `newer` offered, the running version withdrawn or not. */
const answer = (
	newer: string | null,
	over: Partial<RegistryAnswer> = {},
): RegistryAnswer => ({ newer, withdrawn: null, deprecated: [], ...over });
const NPM: Install = {
	pm: "npm",
	root: "/home/me/.npm-global/lib/node_modules/carbonless-review",
	home: "/home/me/.npm-global",
	writable: true,
	packages: ["/home/me/.npm-global/lib/node_modules/carbonless-review"],
	scan: [],
};

let dir: string;
let saved: Record<string, string | undefined>;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "crb-updater-"));
	saved = {
		state: process.env.XDG_STATE_HOME,
		cache: process.env.XDG_CACHE_HOME,
	};
	process.env.XDG_STATE_HOME = join(dir, "state");
	process.env.XDG_CACHE_HOME = join(dir, "cache");
});
afterEach(() => {
	for (const [k, v] of [
		["XDG_STATE_HOME", saved.state],
		["XDG_CACHE_HOME", saved.cache],
	] as const) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	rmSync(dir, { recursive: true, force: true });
});

function updater(over: Partial<UpdaterOptions> = {}) {
	const exits: number[] = [];
	/** What would run as the process exits (never this test worker's). */
	const atExit: (() => void)[] = [];
	const helpers: HelperConfig[] = [];
	const checks: string[] = [];
	const channels: string[] = [];
	const u = new Updater({
		build: BUILD,
		enabled: true,
		install: NPM,
		check: async (current, channel) => {
			checks.push(current);
			channels.push(channel);
			return answer("0.3.0");
		},
		service: async () => null,
		exit: (code) => exits.push(code),
		port: () => 5123,
		argv: ["serve", "--port", "0", "--new-key"],
		cwd: "/somewhere",
		env: { PATH: "/bin", GH_TOKEN: "t" },
		startHelper: async (c) => {
			helpers.push(c);
		},
		resultFile: join(dir, "result.json"),
		channelFile: join(dir, "channel"),
		logFile: join(dir, "update.log"),
		platform: "linux",
		execPath: "/usr/bin/node",
		execArgv: ["--max-old-space-size=4096"],
		exists: () => false,
		serveLog: join(dir, "serve.log"),
		graceMs: 10,
		onProcessExit: (fn) => atExit.push(fn),
		...over,
	});
	return { u, exits, helpers, checks, channels, atExit };
}

/** Waits for the check under way (start()'s), without starting another. */
const settle = async (u: Updater) => {
	await u.settled();
};

describe("Updater", () => {
	it("off (not from npm, or switched off): never asks, never offers", async () => {
		const { u, checks } = updater({ enabled: false });
		await u.start();
		expect(checks).toEqual([]);
		expect(u.info()).toMatchObject({
			available: null,
			oneClick: false,
			state: "idle",
		});
		await expect(u.update("0.3.0")).rejects.toBeInstanceOf(UpdateRefusedError);
		u.stop();
	});

	it("offers the newer version with its release page and command", async () => {
		const { u, checks } = updater();
		await u.start();
		await settle(u);
		expect(checks[0]).toBe("0.2.0");
		expect(u.info()).toEqual({
			current: "0.2.0",
			available: "0.3.0",
			releaseUrl: "https://github.com/Gilthans/carbonless/releases/tag/v0.3.0",
			oneClick: true,
			command: "npm install -g carbonless-review@0.3.0",
			state: "idle",
			failed: null,
			commit: BUILD.commit,
			boot: BOOT_ID,
			channel: "latest",
			channelOlder: null,
			autoInstall: false,
			autoWaiting: null,
			installed: null,
			install: "npm",
			byHand: false,
			byHandReason: null,
			byHandManager: null,
			lastChecked: expect.any(String),
			checkError: null,
			checksOff: null,
			withdrawn: null,
		});
		u.stop();
	});

	it("the channel: rc once a prerelease ran here, kept after rc moves onto a release", async () => {
		const release = updater();
		await release.u.start();
		await settle(release.u);
		expect(release.channels[0]).toBe("latest");
		release.u.stop();
		const rc = updater({
			build: { version: "0.3.0-rc.2", commit: "a".repeat(40) },
		});
		await rc.u.start();
		await settle(rc.u);
		expect(rc.channels[0]).toBe("rc");
		expect(readFileSync(join(dir, "channel"), "utf8").trim()).toBe("rc");
		rc.u.stop();
		// Updated to the release rc moved onto: still rc.
		const after = updater({
			build: { version: "0.3.0", commit: "a".repeat(40) },
		});
		await after.u.start();
		await settle(after.u);
		expect(after.channels[0]).toBe("rc");
		after.u.stop();
	});

	it("config's updates.channel wins: rc for an @rc install first run on a release; latest over a remembered rc", async () => {
		const first = updater({ channel: "rc" });
		await first.u.start();
		await settle(first.u);
		expect(first.channels[0]).toBe("rc");
		first.u.stop();
		writeFileSync(join(dir, "channel"), "rc\n");
		const back = updater({ channel: "latest" });
		await back.u.start();
		await settle(back.u);
		expect(back.channels[0]).toBe("latest");
		back.u.stop();
	});

	it("an RC build with config's latest: follows latest and leaves the remembered file alone (CAR-376)", async () => {
		writeFileSync(join(dir, "channel"), "latest-ish\n");
		const { u, channels } = updater({
			build: { version: "0.3.0-rc.2", commit: "a".repeat(40) },
			channel: "latest",
		});
		await u.start();
		await settle(u);
		expect(channels).toEqual(["latest"]);
		expect(u.info().channel).toBe("latest");
		expect(readFileSync(join(dir, "channel"), "utf8")).toBe("latest-ish\n");
		u.stop();
	});

	it("checks off: info shows the channel it would follow (remembered rc), nothing written", async () => {
		writeFileSync(join(dir, "channel"), "rc\n");
		const off = updater({ enabled: false, off: "env" });
		await off.u.start();
		expect(off.u.info().channel).toBe("rc");
		expect(off.channels).toEqual([]);
		rmSync(join(dir, "channel"));
		const rc = updater({
			enabled: false,
			build: { version: "0.3.0-rc.2", commit: "a".repeat(40) },
		});
		await rc.u.start();
		expect(rc.u.info().channel).toBe("rc");
		expect(existsSync(join(dir, "channel"))).toBe(false);
	});

	describe("switchChannel (CAR-376)", () => {
		const RC_BUILD = { version: "0.3.0-rc.3", commit: "a".repeat(40) };
		/** A registry with these tags: rc takes latest too, as checkRegistry does. */
		const tagsCheck =
			(tags: { latest: string; rc: string }, channels: string[]) =>
			async (current: string, channel: "rc" | "latest") => {
				channels.push(channel);
				const named = channel === "rc" ? [tags.rc, tags.latest] : [tags.latest];
				const newest = named.reduce((a, b) => (isNewer(b, a) ? b : a));
				return answer(isNewer(newest, current) ? newest : null, {
					tagged: newest,
				});
			};

		it("rc → latest: drops the RC on offer, checks latest at once, offers no downgrade and says latest is older; saved", async () => {
			const channels: string[] = [];
			const saved: string[] = [];
			const { u } = updater({
				build: RC_BUILD,
				check: tagsCheck({ latest: "0.2.0", rc: "0.3.0-rc.5" }, channels),
				saveChannel: async (c) => {
					saved.push(c);
				},
			});
			await u.start();
			await settle(u);
			expect(u.info()).toMatchObject({
				channel: "rc",
				available: "0.3.0-rc.5",
				channelOlder: null,
			});
			const info = await u.switchChannel("latest");
			expect(saved).toEqual(["latest"]);
			expect(channels).toEqual(["rc", "latest"]);
			expect(info).toMatchObject({
				channel: "latest",
				available: null,
				channelOlder: "0.2.0",
				checkError: null,
			});
			// Back: the RC is offered again, nothing older to say.
			expect(await u.switchChannel("rc")).toMatchObject({
				channel: "rc",
				available: "0.3.0-rc.5",
				channelOlder: null,
			});
			expect(saved).toEqual(["latest", "rc"]);
			u.stop();
		});

		it("latest → rc on a release: the newer RC is offered after the check", async () => {
			const channels: string[] = [];
			const { u } = updater({
				check: tagsCheck({ latest: "0.2.0", rc: "0.3.0-rc.1" }, channels),
			});
			await u.start();
			await settle(u);
			expect(u.info()).toMatchObject({ channel: "latest", available: null });
			expect(await u.switchChannel("rc")).toMatchObject({
				channel: "rc",
				available: "0.3.0-rc.1",
			});
			expect(channels).toEqual(["latest", "rc"]);
			u.stop();
		});

		it("a release on offer stays through rc → latest when the check fails (a failed check keeps what was found)", async () => {
			let fail = false;
			const { u } = updater({
				channel: "rc",
				check: async () => {
					if (fail) throw new RegistryError("Registry unreachable");
					return answer("0.3.0");
				},
			});
			await u.start();
			await settle(u);
			fail = true;
			expect(await u.switchChannel("latest")).toMatchObject({
				channel: "latest",
				available: "0.3.0",
				checkError: "Registry unreachable",
			});
		});

		it("an answer for the old channel arriving after the switch is dropped", async () => {
			const releases: ((a: RegistryAnswer) => void)[] = [];
			const channels: string[] = [];
			const { u } = updater({
				build: RC_BUILD,
				check: (_current, channel) => {
					channels.push(channel);
					return new Promise((r) => releases.push(r));
				},
			});
			await u.start();
			await vi.waitFor(() => expect(releases).toHaveLength(1));
			const switched = u.switchChannel("latest");
			await vi.waitFor(() => expect(u.info().channel).toBe("latest"));
			// The old (rc) check answers late, with an RC.
			releases[0]?.(answer("0.3.0-rc.9"));
			await vi.waitFor(() => expect(releases).toHaveLength(2));
			releases[1]?.(answer(null, { tagged: "0.2.0" }));
			expect(await switched).toMatchObject({
				channel: "latest",
				available: null,
				channelOlder: "0.2.0",
			});
			expect(channels).toEqual(["rc", "latest"]);
			u.stop();
		});

		it("the choice outlives a start under way and wins over the remembered file", async () => {
			writeFileSync(join(dir, "channel"), "rc\n");
			const channels: string[] = [];
			const { u } = updater({
				check: tagsCheck({ latest: "0.2.0", rc: "0.3.0-rc.1" }, channels),
			});
			const started = u.start();
			await u.switchChannel("latest");
			await started;
			await settle(u);
			expect(u.info().channel).toBe("latest");
			u.stop();
		});

		it("a switch that lands while start() reads the remembered file wins", async () => {
			let readIt: (text: string) => void = () => {};
			let reading = false;
			const channels: string[] = [];
			const { u } = updater({
				check: tagsCheck({ latest: "0.2.0", rc: "0.3.0-rc.1" }, channels),
				readChannelFile: () => {
					reading = true;
					return new Promise((r) => {
						readIt = r;
					});
				},
			});
			const started = u.start();
			await vi.waitFor(() => expect(reading).toBe(true));
			await u.switchChannel("latest");
			// The file remembers rc; the choice made meanwhile wins.
			readIt("rc\n");
			await started;
			await settle(u);
			expect(u.info().channel).toBe("latest");
			expect(channels).toEqual(["latest", "latest"]);
			u.stop();
		});

		it("the new channel's first answer says what is on offer: a release only rc names is dropped on latest", async () => {
			let tags = { latest: "0.2.0", rc: "0.3.0" };
			const { u } = updater({
				channel: "rc",
				check: async (current, channel) => {
					const named =
						channel === "rc" ? [tags.rc, tags.latest] : [tags.latest];
					const newest = named.reduce((a, b) => (isNewer(b, a) ? b : a));
					return answer(isNewer(newest, current) ? newest : null, {
						tagged: newest,
					});
				},
			});
			await u.start();
			await settle(u);
			expect(u.info().available).toBe("0.3.0");
			expect(await u.switchChannel("latest")).toMatchObject({
				channel: "latest",
				available: null,
			});
			// Later checks of the same channel keep what they found, as before.
			tags = { latest: "0.3.0", rc: "0.3.0" };
			await u.checkNow();
			tags = { latest: "0.2.0", rc: "0.3.0" };
			await u.checkNow();
			expect(u.info().available).toBe("0.3.0");
			u.stop();
		});

		it("config.json that doesn't read: refused with why, nothing changes", async () => {
			const { u, channels } = updater({
				saveChannel: async () => {
					throw new ConfigUnreadableError("config.json is not valid JSON");
				},
			});
			await u.start();
			await settle(u);
			const refused = u.switchChannel("rc");
			await expect(refused).rejects.toBeInstanceOf(UpdateRefusedError);
			await expect(refused).rejects.toThrow("config.json is not valid JSON");
			expect(u.info().channel).toBe("latest");
			expect(channels).toEqual(["latest"]);
			u.stop();
		});

		it("refused while checks are off or an update is under way; a failed save changes nothing", async () => {
			const off = updater({ enabled: false, off: "config" });
			await expect(off.u.switchChannel("rc")).rejects.toBeInstanceOf(
				UpdateRefusedError,
			);
			const { u } = updater();
			await u.start();
			await settle(u);
			// The helper starting, then crb restarting.
			const updating = u.update("0.3.0");
			await expect(u.switchChannel("rc")).rejects.toBeInstanceOf(
				UpdateRefusedError,
			);
			await updating;
			expect(u.info().state).toBe("restarting");
			await expect(u.switchChannel("rc")).rejects.toBeInstanceOf(
				UpdateRefusedError,
			);
			expect(u.info().channel).toBe("latest");
			u.stop();
			const broken = updater({
				saveChannel: async () => {
					throw new Error("EACCES: permission denied");
				},
			});
			await broken.u.start();
			await settle(broken.u);
			await expect(broken.u.switchChannel("rc")).rejects.toThrow(
				"config.json not saved: EACCES: permission denied",
			);
			await expect(broken.u.switchChannel("rc")).rejects.toBeInstanceOf(
				ChannelSaveError,
			);
			expect(broken.u.info().channel).toBe("latest");
			expect(broken.channels).toEqual(["latest"]);
			broken.u.stop();
		});
	});

	it("checks again on the timer; a failed check keeps what was found", async () => {
		vi.useFakeTimers();
		try {
			let newer: string | null = "0.3.0";
			const { u, checks } = updater({
				check: async (c) => {
					checks.push(c);
					return answer(newer);
				},
				checkEveryMs: 1000,
			});
			await u.start();
			await settle(u);
			newer = null;
			await vi.advanceTimersByTimeAsync(1000);
			expect(checks).toHaveLength(2);
			expect(u.info().available).toBe("0.3.0");
			newer = "0.4.0";
			await vi.advanceTimersByTimeAsync(1000);
			expect(u.info().available).toBe("0.4.0");
			u.stop();
		} finally {
			vi.useRealTimers();
		}
	});

	it("withdrawn (CAR-212): reaches info(); unknown this time keeps the last answer; a later answer clears it", async () => {
		let next: RegistryAnswer = answer("0.2.1", { withdrawn: "bad thing" });
		let fail = false;
		const { u } = updater({
			check: async () => {
				if (fail) throw new RegistryError("Registry answered 503");
				return next;
			},
		});
		expect(u.info().withdrawn).toBe(null);
		await u.checkNow();
		expect(u.info()).toMatchObject({
			available: "0.2.1",
			withdrawn: { reason: "bad thing" },
		});
		// The running version's request failed: still withdrawn.
		next = answer("0.2.1", { withdrawn: undefined });
		await u.checkNow();
		expect(u.info().withdrawn).toEqual({ reason: "bad thing" });
		// The whole check failed: still withdrawn.
		fail = true;
		await u.checkNow();
		expect(u.info().withdrawn).toEqual({ reason: "bad thing" });
		fail = false;
		next = answer(null, { withdrawn: null });
		await u.checkNow();
		expect(u.info().withdrawn).toBe(null);
		// Checks off: never withdrawn.
		const off = updater({ enabled: false });
		await off.u.checkNow();
		expect(off.u.info().withdrawn).toBe(null);
	});

	it("an earlier offer npm now says is deprecated is dropped; asked about with the next check", async () => {
		const offered: (string | null)[] = [];
		let next = answer("0.3.0");
		const { u } = updater({
			check: async (_c, _ch, o) => {
				offered.push(o);
				return next;
			},
		});
		await u.checkNow();
		expect(u.info().available).toBe("0.3.0");
		// Withdrawn: latest moved back, nothing newer, 0.3.0 deprecated.
		next = answer(null, { deprecated: ["0.3.0"] });
		await u.checkNow();
		expect(offered).toEqual([null, "0.3.0"]);
		expect(u.info()).toMatchObject({ available: null, command: null });
		await expect(u.update("0.3.0")).rejects.toBeInstanceOf(UpdateRefusedError);
		// The fix: offered.
		next = answer("0.3.1", { deprecated: [] });
		await u.checkNow();
		expect(u.info().available).toBe("0.3.1");
		// Deprecated, but a good newer one: that one.
		next = answer("0.3.2", { deprecated: ["0.3.1"] });
		await u.checkNow();
		expect(u.info().available).toBe("0.3.2");
	});

	it("checks every hour", () => {
		expect(CHECK_EVERY_MS).toBe(60 * 60_000);
	});

	it("checkNow: records when it checked and why it failed; a success clears the failure", async () => {
		let fail = true;
		let t = Date.parse("2026-11-12T10:00:00Z");
		const { u } = updater({
			check: async () => {
				if (fail) throw new RegistryError("Registry answered 503");
				return answer("0.3.0");
			},
			now: () => new Date(t),
		});
		expect(u.info()).toMatchObject({ lastChecked: null, checkError: null });
		await u.checkNow();
		expect(u.info()).toMatchObject({
			available: null,
			lastChecked: "2026-11-12T10:00:00.000Z",
			checkError: "Registry answered 503",
		});
		fail = false;
		t += 60_000;
		await u.checkNow();
		expect(u.info()).toMatchObject({
			available: "0.3.0",
			lastChecked: "2026-11-12T10:01:00.000Z",
			checkError: null,
		});
		// Not a RegistryError: a generic reason, never the error's own text.
		fail = true;
		const odd = updater({
			check: async () => {
				throw new Error("secret /home/me/path");
			},
		});
		await odd.u.checkNow();
		expect(odd.u.info().checkError).toBe("Registry check failed");
	});

	it("checkNow: concurrent calls share one check", async () => {
		let release: (v: RegistryAnswer) => void = () => {};
		let asked = 0;
		const { u } = updater({
			check: () => {
				asked++;
				return new Promise((r) => {
					release = r;
				});
			},
		});
		const a = u.checkNow();
		const b = u.checkNow();
		expect(asked).toBe(1);
		release(answer("0.3.0"));
		await Promise.all([a, b]);
		expect(u.info().available).toBe("0.3.0");
		// Once done, the next asks again.
		const c = u.checkNow();
		expect(asked).toBe(2);
		release(answer(null));
		await c;
	});

	it("checkSoon (CAR-422): shares one under way, skips within the window after a soft one finished, checks again after it", async () => {
		let at = Date.parse("2026-12-02T10:00:00Z");
		let release: (v: RegistryAnswer) => void = () => {};
		let asked = 0;
		const { u } = updater({
			now: () => new Date(at),
			freshMs: 30_000,
			check: () => {
				asked++;
				return new Promise((r) => {
					release = r;
				});
			},
		});
		// The hourly (or Global settings') check doesn't start the window.
		const first = u.checkNow();
		release(answer("0.3.0"));
		await first;
		expect(asked).toBe(1);
		at += 1_000;
		const a = u.checkSoon();
		const b = u.checkSoon();
		const c = u.checkNow();
		expect(asked).toBe(2);
		release(answer("0.4.0"));
		await Promise.all([a, b, c]);
		expect(u.info().available).toBe("0.4.0");
		// Within the window: the last answer stands, the registry isn't asked.
		at += 29_999;
		await u.checkSoon();
		await u.checkSoon();
		expect(asked).toBe(2);
		// Global settings' Check for updates always asks.
		const d = u.checkNow();
		expect(asked).toBe(3);
		release(answer("0.5.0"));
		await d;
		expect(u.info().available).toBe("0.5.0");
		// A soft check joins one under way, even within the window.
		const e = u.checkNow();
		const f = u.checkSoon();
		expect(asked).toBe(4);
		release(answer(null));
		await Promise.all([e, f]);
		// The window counts from the last soft check's end.
		at += 29_999;
		await u.checkSoon();
		expect(asked).toBe(4);
		at += 1;
		const g = u.checkSoon();
		expect(asked).toBe(5);
		release(answer(null));
		await g;
	});

	it("checkSoon: a failed check counts too (npm isn't asked again at once)", async () => {
		let at = 0;
		let asked = 0;
		const { u } = updater({
			now: () => new Date(at),
			check: async () => {
				asked++;
				throw new RegistryError("Registry unreachable");
			},
		});
		await u.checkSoon();
		at += CHECK_FRESH_MS - 1;
		await u.checkSoon();
		expect(asked).toBe(1);
		at += 1;
		await u.checkSoon();
		expect(asked).toBe(2);
	});

	it("a check that lands during an update never changes the offer: every page keeps waiting for the version being installed (CAR-422)", async () => {
		let release: (v: RegistryAnswer) => void = () => {};
		let asked = 0;
		const { u, helpers } = updater({
			check: () => {
				asked++;
				return asked === 1
					? Promise.resolve(answer("0.3.0"))
					: new Promise((r) => {
							release = r;
						});
			},
		});
		await u.checkNow();
		// A hover's check out, then Update on the version shown.
		const checking = u.checkNow();
		const info = await u.update("0.3.0");
		expect(info.state).toBe("restarting");
		release(answer("0.4.0"));
		await checking;
		expect(u.info()).toMatchObject({ available: "0.3.0", state: "restarting" });
		expect(helpers.map((h) => h.version)).toEqual(["0.3.0"]);
		// No soft check while it runs.
		await u.checkSoon();
		expect(asked).toBe(2);
	});

	it("freshMsFrom: CRB_UPDATE_FRESH_MS only as a positive whole number", () => {
		expect(freshMsFrom({})).toBeNull();
		expect(freshMsFrom({ CRB_UPDATE_FRESH_MS: "600000" })).toBe(600_000);
		for (const bad of [
			"",
			" ",
			"0",
			"-5",
			"1.5",
			"abc",
			"1e9",
			"99999999999",
		]) {
			expect(freshMsFrom({ CRB_UPDATE_FRESH_MS: bad })).toBeNull();
		}
	});

	it("update installs only the version on offer: once the offer moved on, the older one is refused (CAR-422)", async () => {
		let newer = "0.3.0";
		const { u, helpers } = updater({ check: async () => answer(newer) });
		await u.checkNow();
		newer = "0.4.0";
		await u.checkNow();
		expect(u.info().available).toBe("0.4.0");
		await expect(u.update("0.3.0")).rejects.toThrow(
			"0.3.0 is not the update on offer",
		);
		expect(helpers).toEqual([]);
		expect(u.info().state).toBe("idle");
		await u.update("0.4.0");
		expect(helpers.map((h) => h.version)).toEqual(["0.4.0"]);
	});

	it("checkNow leaves the hourly timer alone", async () => {
		vi.useFakeTimers();
		try {
			const { u, checks } = updater({ checkEveryMs: 1000 });
			await u.start();
			await settle(u);
			expect(checks).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(600);
			await u.checkNow();
			expect(checks).toHaveLength(2);
			// The timer's next tick is still at 1000, not 600 + 1000.
			await vi.advanceTimersByTimeAsync(400);
			expect(checks).toHaveLength(3);
			await vi.advanceTimersByTimeAsync(1000);
			expect(checks).toHaveLength(4);
			u.stop();
		} finally {
			vi.useRealTimers();
		}
	});

	it("only a strictly newer semver is offered, whatever the check returns", async () => {
		for (const bad of ["0.2.0", "0.1.0", "latest", "1.0.0 && rm -rf /"]) {
			const { u } = updater({ check: async () => answer(bad) });
			await u.checkNow();
			expect(u.info().available).toBe(null);
		}
	});

	it("info tells the channel, the install and the commit", async () => {
		const { u } = updater();
		await u.start();
		await settle(u);
		expect(u.info()).toMatchObject({
			commit: BUILD.commit,
			channel: "latest",
			install: "npm",
			byHand: false,
			checksOff: null,
			withdrawn: null,
		});
		u.stop();
		const rc = updater({
			build: { version: "0.3.0-rc.1", commit: BUILD.commit },
			install: null,
		});
		expect(rc.u.info()).toMatchObject({
			channel: "rc",
			install: null,
			byHand: true,
		});
	});

	it("off: says why, never checks, and info has no install", async () => {
		for (const off of ["local-build", "env", "config"] as const) {
			const { u, checks } = updater({ enabled: false, off });
			await u.start();
			await u.checkNow();
			expect(checks).toEqual([]);
			expect(u.info()).toMatchObject({
				checksOff: off,
				install: null,
				byHand: false,
				lastChecked: null,
			});
		}
		expect(updater({ enabled: false }).u.info().checksOff).toBe("local-build");
	});

	it("unknown install: the command, no one-click", async () => {
		const { u } = updater({ install: null });
		await u.start();
		await settle(u);
		expect(u.info()).toMatchObject({
			oneClick: false,
			command: "npm install -g carbonless-review@0.3.0",
		});
		await expect(u.update("0.3.0")).rejects.toThrow(/by hand/);
		u.stop();
	});

	it("by hand: says why (no install, a folder it can't write, a service that won't restart it), with the manager", async () => {
		const cases: [Partial<UpdaterOptions>, string | null, string | null][] = [
			[{}, null, null],
			[{ install: null }, "no-install", null],
			[{ install: { ...NPM, writable: false } }, "not-writable", null],
			[
				{
					service: async () => ({
						manager: "systemd (crb.service)",
						exitCode: null,
					}),
				},
				"service",
				"systemd (crb.service)",
			],
			[
				{ service: async () => ({ manager: "PID 1", exitCode: null }) },
				"service",
				"PID 1",
			],
			[{ service: async () => ({ manager: "pm2", exitCode: 75 }) }, null, null],
			// The first reason that stands: the install before the service.
			[
				{
					install: { ...NPM, writable: false },
					service: async () => ({ manager: "PID 1", exitCode: null }),
				},
				"not-writable",
				null,
			],
		];
		for (const [over, reason, manager] of cases) {
			const { u } = updater(over);
			// Before any check too: the Global settings page tells it.
			expect(u.info().byHandReason).toBe(reason === "service" ? null : reason);
			await u.start();
			await settle(u);
			expect(u.info()).toMatchObject({
				byHand: reason !== null,
				oneClick: reason === null,
				byHandReason: reason,
				byHandManager: manager,
			});
			u.stop();
		}
		// Checks off: nothing to update by any means.
		const off = updater({ enabled: false, install: null });
		expect(off.u.info()).toMatchObject({
			byHand: false,
			byHandReason: null,
			byHandManager: null,
		});
	});

	it("installs only the version on offer", async () => {
		const { u, helpers } = updater();
		await u.start();
		await settle(u);
		await expect(u.update("0.4.0")).rejects.toBeInstanceOf(UpdateRefusedError);
		await expect(u.update("0.1.0")).rejects.toBeInstanceOf(UpdateRefusedError);
		expect(helpers).toEqual([]);
		u.stop();
	});

	it("Update: a helper installs and starts crb again as it was, on its port; then crb exits", async () => {
		const { u, helpers, exits } = updater();
		await u.start();
		await settle(u);
		const info = await u.update("0.3.0");
		expect(info.state).toBe("restarting");
		expect(helpers).toEqual([
			{
				pid: process.pid,
				waitMs: 60_000,
				version: "0.3.0",
				install: {
					command: "npm",
					args: [
						"install",
						"-g",
						"--prefix",
						"/home/me/.npm-global",
						"carbonless-review@0.3.0",
					],
					env: { PATH: "/usr/bin:/bin" },
				},
				display: "npm install -g carbonless-review@0.3.0",
				relaunch: {
					execPath: "/usr/bin/node",
					execArgv: ["--max-old-space-size=4096"],
					args: ["serve", "--port", "5123"],
					cli: "/home/me/.npm-global/lib/node_modules/carbonless-review/dist/cli.js",
					packages: ["/home/me/.npm-global/lib/node_modules/carbonless-review"],
					scan: [],
					cwd: "/somewhere",
					env: { PATH: "/bin", GH_TOKEN: "t" },
					log: join(dir, "serve.log"),
				},
				log: join(dir, "update.log"),
				result: join(dir, "result.json"),
				// Its steps, for the next crb's update trace (CAR-460).
				trace: join(dir, "update-trace-helper.json"),
			},
		]);
		// A second tab's click: the same update, nothing new started.
		expect((await u.update("0.3.0")).state).toBe("restarting");
		expect(helpers).toHaveLength(1);
		await vi.waitFor(() => expect(exits).toEqual([0]));
		u.stop();
	});

	it("pnpm on Windows: its pnpm.cmd; the relaunch is node on the new cli.js, found in pnpm's global dir", async () => {
		const home = "C:\\Users\\Jane Doe\\AppData\\Local\\pnpm";
		const { u, helpers } = updater({
			platform: "win32",
			execPath: "C:\\node\\node.exe",
			exists: (f) => f === `${home}\\pnpm.cmd`,
			env: { Path: "C:\\bin" },
			install: {
				pm: "pnpm",
				root: `${home}\\global\\5\\node_modules\\.pnpm\\x\\node_modules\\carbonless-review`,
				home,
				writable: true,
				packages: [`${home}\\global\\5\\node_modules\\carbonless-review`],
				scan: [`${home}\\global\\5`],
			},
		});
		await u.start();
		await settle(u);
		await u.update("0.3.0");
		expect(helpers[0]?.install).toEqual({
			command: `${home}\\pnpm.cmd`,
			args: [
				"add",
				"-g",
				"carbonless-review@0.3.0",
				"--config.minimumReleaseAgeExclude=carbonless-review",
			],
			env: { PNPM_HOME: home, Path: `${home};C:\\node;C:\\bin` },
			cwd: home,
		});
		expect(helpers[0]?.relaunch).toMatchObject({
			execPath: "C:\\node\\node.exe",
			scan: [`${home}\\global\\5`],
		});
		expect(helpers[0]?.display).toBe(
			"pnpm add -g carbonless-review@0.3.0 --config.minimumReleaseAgeExclude=carbonless-review",
		);
		u.stop();
	});

	it("an install crb can't write (a system prefix): the command, no one-click", async () => {
		const { u } = updater({ install: { ...NPM, writable: false } });
		await u.start();
		await settle(u);
		expect(u.info()).toMatchObject({
			oneClick: false,
			command: "npm install -g carbonless-review@0.3.0",
		});
		await expect(u.update("0.3.0")).rejects.toBeInstanceOf(UpdateRefusedError);
		u.stop();
	});

	it("after a failed update, Update again is allowed", async () => {
		const { u, helpers } = updater({
			service: async () => ({ manager: "pm2", exitCode: 75 }),
			run: async () => ({ code: 1, output: "E404" }),
		});
		await u.start();
		await settle(u);
		await u.update("0.3.0");
		await vi.waitFor(() => expect(u.info().failed).not.toBeNull());
		expect((await u.update("0.3.0")).state).toBe("installing");
		expect(helpers).toEqual([]);
		u.stop();
	});

	it("a helper that can't start: idle again, the error to the page", async () => {
		const { u, exits } = updater({
			startHelper: async () => {
				throw new Error("EACCES");
			},
		});
		await u.start();
		await settle(u);
		await expect(u.update("0.3.0")).rejects.toThrow("EACCES");
		expect(u.info().state).toBe("idle");
		expect(exits).toEqual([]);
		u.stop();
	});

	it("while its helper starts, never restarting: one that can't start is a failure every page sees, no restarting turned idle (CAR-177)", async () => {
		let fail: ((error: Error) => void) | null = null;
		const { u, exits, helpers } = updater({
			startHelper: () =>
				new Promise<void>((_, reject) => {
					fail = reject;
				}),
		});
		await u.start();
		await settle(u);
		const first = u.update("0.3.0");
		// Another tab's Update meanwhile: the same start, no second helper.
		const second = u.update("0.3.0");
		await vi.waitFor(() => expect(fail).not.toBeNull());
		// Another tab's poll meanwhile: not restarting, as the start may fail.
		expect(u.info().state).toBe("idle");
		await expect(u.update("0.4.0")).rejects.toThrow("already under way");
		(fail as unknown as (error: Error) => void)(new Error("EACCES"));
		await expect(first).rejects.toThrow("EACCES");
		await expect(second).rejects.toThrow("EACCES");
		expect(u.info()).toMatchObject({
			state: "idle",
			failed: {
				version: "0.3.0",
				tail: "The updater could not start: EACCES",
				command: "npm install -g carbonless-review@0.3.0",
			},
		});
		expect(helpers).toEqual([]);
		expect(exits).toEqual([]);
		u.stop();
	});

	it("under a service manager: installs while serving, then exits for the manager to restart it", async () => {
		let finish: (r: { code: number; output: string }) => void = () => {};
		const ran: string[][] = [];
		const timeouts: (number | undefined)[] = [];
		const { u, exits, helpers } = updater({
			service: async () => ({ manager: "systemd (crb.service)", exitCode: 75 }),
			run: (c, _log, opts) => {
				ran.push([c.command, ...c.args]);
				timeouts.push(opts?.timeoutMs);
				return new Promise((r) => {
					finish = r;
				});
			},
		});
		await u.start();
		await settle(u);
		expect((await u.update("0.3.0")).state).toBe("installing");
		expect(ran).toEqual([
			[
				"npm",
				"install",
				"-g",
				"--prefix",
				"/home/me/.npm-global",
				"carbonless-review@0.3.0",
			],
		]);
		expect(u.info().state).toBe("installing");
		// A hung install doesn't keep it installing for ever.
		expect(timeouts).toEqual([600_000]);
		finish({ code: 0, output: "added 1 package" });
		await vi.waitFor(() => expect(exits).toEqual([75]));
		expect(u.info().state).toBe("restarting");
		expect(helpers).toEqual([]);
		u.stop();
	});

	describe("the update's steps, left for the next crb's trace (CAR-460)", () => {
		const traceFile = () => join(dir, "update-trace.json");
		const readTrace = () =>
			existsSync(traceFile())
				? parseCrbTrace(readFileSync(traceFile(), "utf8"))
				: null;

		it("under a service manager: install, grace, drain written as it exits; shutdown and the exit once it has", async () => {
			const { u, exits, atExit } = updater({
				service: async () => ({ manager: "service", exitCode: 75 }),
				run: async () => ({ code: 0, output: "added 1 package" }),
			});
			await u.start();
			await settle(u);
			await u.update("0.3.0");
			await vi.waitFor(() => expect(exits).toEqual([75]));
			const before = readTrace();
			expect(before).toMatchObject({
				from: "0.2.0",
				to: "0.3.0",
				how: "service",
				manager: "service",
			});
			expect(before?.steps.map((s) => s.name)).toEqual([
				"install",
				"grace",
				"drain",
			]);
			expect(before?.steps[0]?.attrs).toEqual({
				"install.pm": "npm",
				"install.exit_code": 0,
			});
			expect(before?.steps[2]?.attrs).toEqual({ "requests.in_flight": 0 });
			expect(before?.exitMs).toBeUndefined();
			// The process's exit: the shutdown step, and when it ended.
			expect(atExit).toHaveLength(1);
			atExit[0]?.();
			const after = readTrace();
			const steps = after?.steps ?? [];
			expect(steps.map((s) => s.name)).toEqual([
				"install",
				"grace",
				"drain",
				"shutdown",
			]);
			expect(after?.exitMs).toBe(steps[3]?.endMs);
			for (const [i, s] of steps.entries()) {
				expect(s.endMs).toBeGreaterThanOrEqual(s.startMs);
				if (i > 0)
					expect(s.startMs).toBeGreaterThanOrEqual(steps[i - 1]?.endMs ?? 0);
			}
			u.stop();
		});

		it("its steps are on the server's span clock, the file pairing it with the wall clock as last written (CAR-592)", async () => {
			let mono = 1_000;
			const { u, exits, atExit } = updater({
				service: async () => ({ manager: "service", exitCode: 75 }),
				run: async () => ({ code: 0, output: "" }),
				clock: () => (mono += 10),
				wallClock: () => 7_000_000_000_000 + mono,
			});
			await u.start();
			await settle(u);
			await u.update("0.3.0");
			await vi.waitFor(() => expect(exits).toEqual([75]));
			atExit[0]?.();
			const t = readTrace();
			const times = (t?.steps ?? []).flatMap((s) => [s.startMs, s.endMs]);
			expect(times.length).toBeGreaterThan(0);
			for (const ms of [...times, t?.exitMs ?? 0]) {
				expect(ms).toBeGreaterThan(1_000);
				expect(ms).toBeLessThanOrEqual(mono);
			}
			// Taken together, at the exit's write: the last reading of both.
			expect(t?.clock?.monoMs).toBeGreaterThanOrEqual(t?.exitMs ?? Infinity);
			expect(t?.clock?.wallMs).toBe(
				7_000_000_000_000 + (t?.clock?.monoMs ?? 0),
			);
			u.stop();
		});

		it("with a helper: starting it is the first step", async () => {
			const { u, exits } = updater();
			await u.start();
			await settle(u);
			await u.update("0.3.0");
			await vi.waitFor(() => expect(exits).toEqual([0]));
			const t = readTrace();
			expect(t).toMatchObject({ from: "0.2.0", to: "0.3.0", how: "helper" });
			expect(t?.manager).toBeUndefined();
			expect(t?.steps.map((s) => s.name)).toEqual([
				"start helper",
				"grace",
				"drain",
			]);
			u.stop();
		});

		it("a failed install, or a helper that can't start: nothing written, no exit hook", async () => {
			const failed = updater({
				service: async () => ({ manager: "pm2", exitCode: 75 }),
				run: async () => ({ code: 1, output: "E404" }),
			});
			await failed.u.start();
			await settle(failed.u);
			await failed.u.update("0.3.0");
			await vi.waitFor(() => expect(failed.u.info().state).toBe("idle"));
			failed.u.stop();
			const broken = updater({
				startHelper: async () => {
					throw new Error("spawn EACCES");
				},
			});
			await broken.u.start();
			await settle(broken.u);
			await expect(broken.u.update("0.3.0")).rejects.toThrow("EACCES");
			broken.u.stop();
			expect(existsSync(traceFile())).toBe(false);
			expect([...failed.atExit, ...broken.atExit]).toEqual([]);
		});

		it("a trace that can't be written never stops the update", async () => {
			// Its path is a directory: every write fails.
			mkdirSync(traceFile());
			const { u, exits, atExit } = updater({
				service: async () => ({ manager: "service", exitCode: 75 }),
				run: async () => ({ code: 0, output: "" }),
			});
			await u.start();
			await settle(u);
			await u.update("0.3.0");
			await vi.waitFor(() => expect(exits).toEqual([75]));
			expect(() => atExit[0]?.()).not.toThrow();
			u.stop();
		});
	});

	it("under a service manager, a failed install: still serving, the failure with the output's tail", async () => {
		const { u, exits } = updater({
			service: async () => ({ manager: "pm2", exitCode: 75 }),
			run: async () => ({ code: 1, output: "x\nnpm error code E404\n" }),
		});
		await u.start();
		await settle(u);
		await u.update("0.3.0");
		await vi.waitFor(() => expect(u.info().state).toBe("idle"));
		expect(u.info().failed).toEqual({
			version: "0.3.0",
			tail: "x\nnpm error code E404",
			command: "npm install -g carbonless-review@0.3.0",
		});
		expect(exits).toEqual([]);
		u.stop();
	});

	it("a service that won't start crb again (Restart=no): the command, no one-click", async () => {
		const { u } = updater({
			service: async () => ({
				manager: "systemd (crb.service)",
				exitCode: null,
			}),
		});
		await u.start();
		await settle(u);
		expect(u.info().oneClick).toBe(false);
		u.stop();
	});

	it("at start, a helper's failed install is shown once (the file is consumed)", async () => {
		const file = join(dir, "result.json");
		writeFileSync(
			file,
			JSON.stringify({
				version: "0.3.0",
				ok: false,
				tail: "npm error 404",
				command: "npm install -g carbonless-review@0.3.0",
				at: "2026-11-11T00:00:00Z",
			}),
		);
		const { u } = updater();
		await u.start();
		expect(u.info().failed).toEqual({
			version: "0.3.0",
			tail: "npm error 404",
			command: "npm install -g carbonless-review@0.3.0",
		});
		expect(existsSync(file)).toBe(false);
		u.stop();
	});

	it("at start, the version the helper installed running: nothing to show", async () => {
		const file = join(dir, "result.json");
		writeFileSync(
			file,
			JSON.stringify({ version: "0.2.0", ok: true, tail: "", command: "c" }),
		);
		const { u } = updater();
		await u.start();
		expect(u.info().failed).toBeNull();
		expect(existsSync(file)).toBe(false);
		u.stop();
	});

	it("at start, an install that said ok but the old version came back: a failure", async () => {
		writeFileSync(
			join(dir, "result.json"),
			JSON.stringify({ version: "0.3.0", ok: true, tail: "", command: "c" }),
		);
		const { u } = updater();
		await u.start();
		expect(u.info().failed?.tail).toBe(
			"Installed 0.3.0, but crb 0.2.0 started again",
		);
		u.stop();
	});

	it("logs a service's install to the cache dir", async () => {
		const { u } = updater({
			service: async () => ({ manager: "pm2", exitCode: 75 }),
			run: async (_c, log) => {
				log("installing...\n");
				return { code: 1, output: "" };
			},
		});
		await u.start();
		await settle(u);
		await u.update("0.3.0");
		await vi.waitFor(() =>
			expect(readFileSync(join(dir, "update.log"), "utf8")).toContain(
				"installing...",
			),
		);
		u.stop();
	});
});

describe("why checks are off", () => {
	const make = (off: Parameters<typeof updaterFor>[0]["off"], env = {}) =>
		updaterFor({
			build: BUILD,
			off,
			exit: () => {},
			port: () => 0,
			env,
		}).info().checksOff;

	it("updaterFor: the given reason first, then the env, then a build npm didn't serve", () => {
		// This checkout is no npm install: a local build.
		expect(make(null)).toBe("local-build");
		expect(make(null, { CRB_NO_UPDATE_CHECK: "1" })).toBe("env");
		expect(make(null, { CRB_NO_UPDATE_CHECK: "0" })).toBe("local-build");
		expect(make("config", { CRB_NO_UPDATE_CHECK: "1" })).toBe("config");
		expect(make("unavailable")).toBe("unavailable");
	});

	it("crb serve: no restart hook is unavailable, updates.check false is config", () => {
		expect(serveChecksOff({ canRestart: false, configCheck: true })).toBe(
			"unavailable",
		);
		expect(serveChecksOff({ canRestart: false, configCheck: false })).toBe(
			"unavailable",
		);
		expect(serveChecksOff({ canRestart: true, configCheck: false })).toBe(
			"config",
		);
		expect(serveChecksOff({ canRestart: true, configCheck: true })).toBe(null);
	});
});
