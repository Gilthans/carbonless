import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { quietFor } from "../../../test/sleep";
import { ConfigUnreadableError } from "../config";
import {
	BUSY_TTL_MS,
	IdleWatch,
	ignoredRequest,
	MAX_TABS,
	PAGE_FRESH_MS,
	QUIET_MS,
} from "./idle";
import type { Install } from "./install";
import { type RegistryAnswer, RegistryError } from "./registry";
import type { HelperConfig } from "./updateHelper";
import {
	ChannelSaveError,
	UpdateRefusedError,
	Updater,
	type UpdaterOptions,
} from "./updater";

const NPM: Install = {
	pm: "npm",
	root: "/home/me/.npm-global/lib/node_modules/carbonless-review",
	home: "/home/me/.npm-global",
	writable: true,
	packages: ["/home/me/.npm-global/lib/node_modules/carbonless-review"],
	scan: [],
};
const answer = (
	newer: string | null,
	over: Partial<RegistryAnswer> = {},
): RegistryAnswer => ({ newer, withdrawn: null, deprecated: [], ...over });

let dir: string;
let saved: Record<string, string | undefined>;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "crb-auto-"));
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
	// The updater's log lines are written in the background (#log): one
	// landing while the dir is removed makes rm see ENOTEMPTY; it tries again.
	rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

/** A clock the IdleWatch reads: past QUIET_MS from the start. */
function clock() {
	const c = { t: 0 };
	const idle = new IdleWatch(() => c.t);
	c.t = QUIET_MS * 5;
	return { c, idle };
}

function updater(over: Partial<UpdaterOptions> = {}, version = "0.2.0") {
	const helpers: HelperConfig[] = [];
	const offers: { newer: RegistryAnswer; fail?: boolean } = {
		newer: answer("0.3.0"),
	};
	const { c, idle } = clock();
	const u = new Updater({
		build: { version, commit: "a".repeat(40) },
		enabled: true,
		install: NPM,
		check: async () => {
			if (offers.fail) throw new RegistryError("offline");
			return offers.newer;
		},
		service: async () => null,
		exit: () => {},
		// Never this test worker's exit (CAR-460's trace).
		onProcessExit: () => {},
		port: () => 5123,
		argv: ["serve"],
		cwd: "/somewhere",
		env: { PATH: "/bin" },
		startHelper: async (config) => {
			helpers.push(config);
		},
		resultFile: join(dir, "result.json"),
		channelFile: join(dir, "channel"),
		logFile: join(dir, "update.log"),
		autoFile: join(dir, "auto-install.json"),
		platform: "linux",
		execPath: "/usr/bin/node",
		exists: () => false,
		graceMs: 60_000,
		autoTickMs: 60 * 60_000,
		autoInstall: true,
		idle,
		...over,
	});
	return { u, helpers, offers, c, idle };
}

const autoFile = () =>
	JSON.parse(readFileSync(join(dir, "auto-install.json"), "utf8")) as {
		tried?: string;
		from?: string;
	};

describe("auto-install (CAR-423)", () => {
	it("off by default: an offer is never installed by itself", async () => {
		const { u, helpers } = updater({ autoInstall: undefined });
		await u.start();
		await u.settled();
		expect(u.info()).toMatchObject({ available: "0.3.0", autoInstall: false });
		expect(await u.autoInstallIfIdle()).toBe(false);
		expect(helpers).toEqual([]);
		u.stop();
	});

	it("on: installs the confirmed offer once idle, recording it before the install", async () => {
		const { u, helpers } = updater({
			startHelper: async (config) => {
				// Recorded before the install starts: a crash never loops.
				expect(autoFile()).toEqual({ tried: "0.3.0", from: "0.2.0" });
				helpers.push(config);
			},
		});
		await u.start();
		await u.settled();
		await expect.poll(() => helpers.length).toBe(1);
		expect(helpers[0]?.version).toBe("0.3.0");
		expect(u.info()).toMatchObject({ state: "restarting", autoInstall: true });
		u.stop();
	});

	it("waits while a request is under way, for a quiet moment after it, and while a tab has something unsent; never interrupts", async () => {
		const { u, helpers, c, idle } = updater();
		const end = idle.request();
		await u.start();
		await u.settled();
		expect(await u.autoInstallIfIdle()).toBe(false);
		end();
		// Just ended: not quiet yet.
		expect(await u.autoInstallIfIdle()).toBe(false);
		c.t += QUIET_MS;
		idle.report("tab-1", true);
		expect(await u.autoInstallIfIdle()).toBe(false);
		// Another tab clearing doesn't clear this one's.
		idle.report("tab-2", false);
		expect(await u.autoInstallIfIdle()).toBe(false);
		expect(helpers).toEqual([]);
		idle.report("tab-1", false);
		expect(await u.autoInstallIfIdle()).toBe(true);
		expect(helpers.map((h) => h.version)).toEqual(["0.3.0"]);
		u.stop();
	});

	it("a tab that stops reporting counts as busy until its report runs out", () => {
		const { c, idle } = clock();
		idle.report("tab", true);
		expect(idle.idle()).toBe(false);
		c.t += BUSY_TTL_MS - 1;
		expect(idle.idle()).toBe(false);
		c.t += 1;
		expect(idle.idle()).toBe(true);
	});

	it("waits for an agent's turn (busyElsewhere)", async () => {
		let turn = true;
		const { u, helpers } = updater({ busyElsewhere: () => turn });
		await u.start();
		await u.settled();
		expect(await u.autoInstallIfIdle()).toBe(false);
		turn = false;
		expect(await u.autoInstallIfIdle()).toBe(true);
		expect(helpers).toHaveLength(1);
		u.stop();
	});

	it("never a deprecated offer, nor one the last check didn't confirm (it failed)", async () => {
		const { u, helpers, offers, idle, c } = updater();
		const end = idle.request();
		await u.start();
		await u.settled();
		expect(u.info().available).toBe("0.3.0");
		// npm now says 0.3.0 is deprecated: dropped, never installed.
		offers.newer = answer(null, { deprecated: ["0.3.0"] });
		await u.checkNow();
		end();
		expect(u.info().available).toBeNull();
		expect(await u.autoInstallIfIdle()).toBe(false);
		// Offered again while busy, then a check fails: still on offer
		// (the toast's), but not confirmed: not installed.
		const hold = idle.request();
		offers.newer = answer("0.3.1");
		await u.checkNow();
		offers.fail = true;
		await u.checkNow();
		hold();
		c.t += QUIET_MS;
		expect(u.info()).toMatchObject({
			available: "0.3.1",
			checkError: "offline",
		});
		expect(await u.autoInstallIfIdle()).toBe(false);
		expect(helpers).toEqual([]);
		// The next good answer confirms it.
		offers.fail = false;
		await u.checkNow();
		await expect.poll(() => helpers.map((h) => h.version)).toEqual(["0.3.1"]);
		u.stop();
	});

	it("never a downgrade: nothing older or equal is offered, so nothing is installed", async () => {
		const { u, helpers, offers } = updater({}, "0.3.0-rc.5");
		offers.newer = answer("0.2.0");
		await u.start();
		await u.settled();
		expect(u.info().available).toBeNull();
		expect(await u.autoInstallIfIdle()).toBe(false);
		expect(helpers).toEqual([]);
		u.stop();
	});

	it("a failed auto-install is shown like a failed Update and not retried, also after a restart; a newer version gets a fresh try", async () => {
		const fail = async () => {
			throw new Error("spawn EACCES");
		};
		const first = updater({ startHelper: fail });
		await first.u.start();
		await first.u.settled();
		await expect
			.poll(() => first.u.info().failed?.version ?? null)
			.toBe("0.3.0");
		expect(first.u.info().failed?.tail).toContain("spawn EACCES");
		expect(await first.u.autoInstallIfIdle()).toBe(false);
		first.u.stop();
		// The next crb (same version, the same file): not again.
		const again = updater();
		await again.u.start();
		await again.u.settled();
		expect(await again.u.autoInstallIfIdle()).toBe(false);
		expect(again.helpers).toEqual([]);
		// A newer one: tried.
		again.offers.newer = answer("0.3.1");
		await again.u.checkNow();
		await expect
			.poll(() => again.helpers.map((h) => h.version))
			.toEqual(["0.3.1"]);
		again.u.stop();
	});

	it("an unwritable record: not tried (it could loop)", async () => {
		writeFileSync(join(dir, "blocker"), "");
		const { u, helpers } = updater({
			autoFile: join(dir, "blocker", "auto-install.json"),
		});
		await u.start();
		await u.settled();
		expect(await u.autoInstallIfIdle()).toBe(false);
		expect(helpers).toEqual([]);
		// Said in the update log (written in the background).
		await expect
			.poll(() =>
				existsSync(join(dir, "update.log"))
					? readFileSync(join(dir, "update.log"), "utf8")
					: "",
			)
			.toContain("auto-install of 0.3.0 skipped");
		u.stop();
	});

	it("never where Update is by hand", async () => {
		const { u, helpers } = updater({ install: { ...NPM, writable: false } });
		await u.start();
		await u.settled();
		expect(await u.autoInstallIfIdle()).toBe(false);
		expect(helpers).toEqual([]);
		await expect(u.setAutoInstall(true)).rejects.toBeInstanceOf(
			UpdateRefusedError,
		);
		// Off is always allowed.
		expect((await u.setAutoInstall(false)).autoInstall).toBe(false);
		u.stop();
	});

	it("the crb it installed says so once (What's new up to it), from its own notes", async () => {
		writeFileSync(
			join(dir, "auto-install.json"),
			JSON.stringify({ tried: "0.3.0", from: "0.2.0" }),
		);
		const own = {
			entries: [
				{
					version: "0.3.0",
					date: "2026-11-15",
					notes: [{ id: "CAR-1", kind: "new", prs: [1], text: "One" }],
					none: [],
				},
				{
					version: "0.2.1",
					date: "2026-11-10",
					notes: [{ id: "CAR-2", kind: "fixed", prs: [2], text: "Two" }],
					none: [],
				},
				{ version: "0.2.0", date: "2026-11-01", notes: [], none: [] },
			],
			dropped: 0,
		};
		const { u, offers } = updater(
			{ ownNotes: async () => own as never },
			"0.3.0",
		);
		offers.newer = answer(null);
		await u.start();
		expect(u.info().installed).toEqual({ from: "0.2.0", version: "0.3.0" });
		expect(autoFile()).toEqual({ tried: "0.3.0" });
		const notes = await u.installedNotes();
		expect(notes).toMatchObject({ current: "0.2.0", available: "0.3.0" });
		expect(notes.sections.map((s) => s.version)).toEqual(["0.3.0", "0.2.1"]);
		u.stop();
		// The next start: already said.
		const next = updater({}, "0.3.0");
		next.offers.newer = answer(null);
		await next.u.start();
		expect(next.u.info().installed).toBeNull();
		await expect(next.u.installedNotes()).rejects.toBeInstanceOf(
			UpdateRefusedError,
		);
		next.u.stop();
	});

	it("a failed install's record names another version: nothing installed is said", async () => {
		writeFileSync(
			join(dir, "auto-install.json"),
			JSON.stringify({ tried: "0.3.0", from: "0.2.0" }),
		);
		const { u, offers } = updater({ autoInstall: false });
		offers.newer = answer("0.3.0");
		await u.start();
		expect(u.info().installed).toBeNull();
		expect(autoFile()).toEqual({ tried: "0.3.0" });
		u.stop();
	});

	it("setAutoInstall saves and follows at once; an unreadable config is refused, a failed write says why", async () => {
		const saves: boolean[] = [];
		let fail: Error | null = null;
		const { u, helpers } = updater({
			autoInstall: false,
			saveAutoInstall: async (on) => {
				if (fail) throw fail;
				saves.push(on);
			},
		});
		await u.start();
		await u.settled();
		fail = new ConfigUnreadableError("config.json is not valid JSON");
		await expect(u.setAutoInstall(true)).rejects.toThrow(
			new UpdateRefusedError("config.json is not valid JSON"),
		);
		fail = new Error("EACCES");
		await expect(u.setAutoInstall(true)).rejects.toBeInstanceOf(
			ChannelSaveError,
		);
		expect(u.info().autoInstall).toBe(false);
		fail = null;
		expect((await u.setAutoInstall(true)).autoInstall).toBe(true);
		expect(saves).toEqual([true]);
		expect(await u.autoInstallIfIdle()).toBe(true);
		expect(helpers).toHaveLength(1);
		u.stop();
	});

	it("checks off: the switch is refused", async () => {
		const { u } = updater({ enabled: false, off: "env" });
		await u.start();
		await expect(u.setAutoInstall(true)).rejects.toBeInstanceOf(
			UpdateRefusedError,
		);
		expect(existsSync(join(dir, "auto-install.json"))).toBe(false);
	});

	it("asks npm again right before installing: a version withdrawn since the last check is never installed (fix round 1, S3)", async () => {
		const { u, helpers, offers, idle, c } = updater();
		const hold = idle.request();
		await u.start();
		await u.settled();
		expect(u.info().available).toBe("0.3.0");
		// Withdrawn (deprecated) since: the next look's own check drops it.
		offers.newer = answer(null, { deprecated: ["0.3.0"] });
		hold();
		c.t += QUIET_MS;
		expect(await u.autoInstallIfIdle()).toBe(false);
		expect(u.info().available).toBeNull();
		expect(helpers).toEqual([]);
		expect(existsSync(join(dir, "auto-install.json"))).toBe(false);
		u.stop();
	});

	it("the re-check right before installing fails: nothing installed, no record written (fix round 2)", async () => {
		const { u, helpers, offers, idle, c } = updater();
		const hold = idle.request();
		await u.start();
		await u.settled();
		expect(u.info().available).toBe("0.3.0");
		offers.fail = true;
		hold();
		c.t += QUIET_MS;
		expect(await u.autoInstallIfIdle()).toBe(false);
		// Still on offer (the toast's), but not confirmed by that check.
		expect(u.info()).toMatchObject({
			available: "0.3.0",
			checkError: "offline",
			state: "idle",
		});
		expect(helpers).toEqual([]);
		expect(existsSync(join(dir, "auto-install.json"))).toBe(false);
		u.stop();
	});

	it("crb turns busy while the record is written: the record goes back, the version is still tried later (S4)", async () => {
		writeFileSync(
			join(dir, "auto-install.json"),
			JSON.stringify({ tried: "0.2.5" }),
		);
		let calls = 0;
		let busyFrom = 3;
		const { u, helpers, idle, c } = updater({
			busyElsewhere: () => ++calls >= busyFrom,
		});
		const hold = idle.request();
		await u.start();
		await u.settled();
		hold();
		c.t += QUIET_MS;
		calls = 0;
		// Ready, still ready after its check, busy after the write.
		expect(await u.autoInstallIfIdle()).toBe(false);
		expect(autoFile()).toEqual({ tried: "0.2.5" });
		expect(helpers).toEqual([]);
		busyFrom = Number.POSITIVE_INFINITY;
		expect(await u.autoInstallIfIdle()).toBe(true);
		expect(helpers.map((h) => h.version)).toEqual(["0.3.0"]);
		u.stop();
	});

	it("under a service manager: a failed install keeps crb, clears `from` (no 'Updated' later), and says it tried (N5, S5)", async () => {
		const { u } = updater({
			service: async () => ({ manager: "systemd (crb.service)", exitCode: 75 }),
			run: async () => ({ code: 1, output: "npm error code E404" }),
		});
		await u.start();
		await u.settled();
		await expect.poll(() => u.info().failed?.version ?? null).toBe("0.3.0");
		await expect.poll(() => autoFile()).toEqual({ tried: "0.3.0" });
		expect(u.info()).toMatchObject({ state: "idle", autoWaiting: "tried" });
		u.stop();
	});

	it("under a service manager: after the install, the exit waits for the requests under way (bounded) (S2)", async () => {
		const exits: number[] = [];
		const { u, idle } = updater({
			autoInstall: false,
			service: async () => ({ manager: "systemd (crb.service)", exitCode: 75 }),
			run: async () => ({ code: 0, output: "" }),
			exit: (code) => exits.push(code),
			graceMs: 10,
			drainMs: 60_000,
		});
		await u.start();
		await u.settled();
		// A reply posted while npm installs.
		const reply = idle.request();
		await u.update("0.3.0");
		await expect.poll(() => u.info().state).toBe("restarting");
		await quietFor(300, "an exit while the reply is under way");
		expect(exits).toEqual([]);
		reply();
		await expect.poll(() => exits).toEqual([75]);
		u.stop();
	});

	it("the exit's wait is bounded: a request that never ends doesn't keep crb up", async () => {
		const exits: number[] = [];
		const { u, idle } = updater({
			autoInstall: false,
			service: async () => ({ manager: "systemd (crb.service)", exitCode: 75 }),
			run: async () => ({ code: 0, output: "" }),
			exit: (code) => exits.push(code),
			graceMs: 10,
			drainMs: 50,
		});
		await u.start();
		await u.settled();
		idle.request();
		await u.update("0.3.0");
		await expect.poll(() => exits).toEqual([75]);
		u.stop();
	});

	it("more busy tabs than it keeps: busy (never one evicted), until the overflow's report runs out (S6)", () => {
		const { c, idle } = clock();
		for (let i = 0; i < MAX_TABS; i++) idle.report(`tab-${i}`, true);
		idle.report("extra", true);
		expect(idle.busyTabs()).toBe(MAX_TABS + 1);
		for (let i = 0; i < MAX_TABS; i++) idle.report(`tab-${i}`, false);
		expect(idle.idle()).toBe(false);
		c.t += BUSY_TTL_MS;
		expect(idle.idle()).toBe(true);
	});

	it("the pages' update polls and busy reports never count as requests", () => {
		for (const url of [
			"/api/update",
			"/api/update/busy",
			"/api/update/notes",
			"/api/version",
			"/api/trace",
		]) {
			expect(ignoredRequest(url)).toBe(true);
		}
		for (const url of ["/api/r/abc/review", "/api/home", "/api/updates"]) {
			expect(ignoredRequest(url)).toBe(false);
		}
	});
});

describe("the restart's grace (CAR-601)", () => {
	/** An updater under a service manager whose install succeeds at once. */
	const restarting = (over: Partial<UpdaterOptions> = {}) => {
		const exits: number[] = [];
		const made = updater({
			autoInstall: false,
			service: async () => ({ manager: "systemd (crb.service)", exitCode: 75 }),
			run: async () => ({ code: 0, output: "" }),
			exit: (code) => exits.push(code),
			graceMs: 60_000,
			drainMs: 60_000,
			...over,
		});
		return { ...made, exits };
	};

	it("ends at once when no open page is behind and no request is under way", async () => {
		const { u, exits } = restarting();
		await u.start();
		await u.settled();
		await u.update("0.3.0");
		// Not the 60 s grace: no page to wait for.
		await expect.poll(() => exits).toEqual([75]);
		u.stop();
	});

	it("waits for a page that polled lately to see restarting, then exits", async () => {
		const { u, exits, idle, c } = restarting();
		await u.start();
		await u.settled();
		idle.pagePolled("tab-a");
		c.t += 1_000;
		await u.update("0.3.0");
		await expect.poll(() => u.info().state).toBe("restarting");
		await quietFor(300, "an exit before the page saw restarting");
		expect(exits).toEqual([]);
		// Its next poll answers "restarting".
		idle.pagePolled("tab-a");
		await expect.poll(() => exits).toEqual([75]);
		u.stop();
	});

	it("doesn't wait for a page whose last poll is older than PAGE_FRESH_MS (closed, hidden)", async () => {
		const { u, exits, idle, c } = restarting();
		await u.start();
		await u.settled();
		idle.pagePolled("gone");
		c.t += PAGE_FRESH_MS + 1;
		await u.update("0.3.0");
		await expect.poll(() => exits).toEqual([75]);
		u.stop();
	});

	it("a page that never polls again holds the exit for the grace at most", async () => {
		const { u, exits, idle, c } = restarting({ graceMs: 50 });
		await u.start();
		await u.settled();
		idle.pagePolled("asleep");
		c.t += 1_000;
		await u.update("0.3.0");
		await expect.poll(() => exits).toEqual([75]);
		u.stop();
	});

	it("a held write delays the exit until it finishes, even with every page caught up", async () => {
		const { u, exits, idle } = restarting();
		await u.start();
		await u.settled();
		// A mark under way while npm installs.
		const mark = idle.request();
		await u.update("0.3.0");
		await expect.poll(() => u.info().state).toBe("restarting");
		await quietFor(300, "an exit while the mark is under way");
		expect(exits).toEqual([]);
		mark();
		await expect.poll(() => exits).toEqual([75]);
		u.stop();
	});

	it("pages: remembered at most MAX_TABS, the oldest forgotten first; behind only when fresh and before", () => {
		const { c, idle } = clock();
		for (let i = 0; i <= MAX_TABS; i++) idle.pagePolled(`tab-${i}`);
		c.t += 1;
		expect(idle.pagesBehind(idle.now())).toBe(MAX_TABS);
		idle.pagePolled("tab-1");
		expect(idle.pagesBehind(idle.now())).toBe(MAX_TABS - 1);
		c.t += PAGE_FRESH_MS + 1;
		expect(idle.pagesBehind(idle.now())).toBe(0);
	});
});
