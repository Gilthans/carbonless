import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import {
	copyFile,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { flushCompileCache } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type ByHandReason,
	type ChecksOff,
	releaseUrl,
	type UpdateFailure,
	type UpdateInfo,
} from "../../shared/update.js";
import type { UpdateNotes } from "../../shared/whatsNew.js";
import { writeFileAtomic } from "../atomicFile.js";
import { ConfigUnreadableError } from "../config.js";
import { cacheDir, stateDir } from "../paths.js";
import { tracer } from "../trace.js";
import { BOOT_ID, type BuildInfo } from "../version.js";
import { IdleWatch } from "./idle.js";
import {
	detectInstall,
	type Install,
	installCommand,
	isFromNpm,
	manualCommand,
	restartArgs,
	showCommand,
} from "./install.js";
import {
	fetchOfferedNotes,
	NotesCache,
	NotesError,
	type ParsedNotes,
	prepareUpdateNotes,
	runningBuildNotes,
} from "./notes.js";
import {
	checkRegistry,
	type RegistryAnswer,
	RegistryError,
	registryUrl,
} from "./registry.js";
import { channelOf, isNewer, parseVersion } from "./semver.js";
import { detectService, type Service } from "./service.js";
import {
	HELPER_DIR_PREFIX,
	type HelperConfig,
	relaunchedPidFile,
	runCommand,
	tailOf,
	type UpdateResult,
	writeTraceFile,
} from "./updateHelper.js";
import {
	type CrbTrace,
	crbTraceFile,
	helperTraceFile,
	type TimedStep,
} from "./updateTrace.js";

export type Channel = "rc" | "latest";

/**
 * How often the registry is asked again after the check at start: RCs
 * land several times a day. A check from the Global settings page
 * (checkNow) leaves this timer alone.
 */
export const CHECK_EVERY_MS = 60 * 60_000;

/**
 * How long a finished soft check (checkSoon: hovering or opening the
 * offer, CAR-422) answers the next ones instead of asking the registry
 * again: every tab's hovers share it, so pointing at the offer again and
 * again never floods npm. The hourly and Global settings' checks don't
 * start it: a hover right after one asks once more, which costs one
 * request, and keeps the window measurable from the page.
 */
export const CHECK_FRESH_MS = 30_000;

/**
 * How long crb keeps answering "restarting" before it stops, at most:
 * every open page polls /api/update more often than this while an update
 * is on offer (UPDATE_WATCH_MS), so each shows the update and waits to
 * reload. It ends sooner, once every page that polled lately has seen
 * "restarting" and no request is under way (CAR-601).
 */
const RESTART_GRACE_MS = 6_000;

/** How long a service's install may run before it counts as failed. */
const INSTALL_TIMEOUT_MS = 10 * 60_000;

/**
 * How often an auto-install looks again whether crb is idle (besides when
 * a check ends, the last request ends or a tab clears).
 */
const AUTO_TICK_MS = 5_000;

/** How long an exit waits for the requests under way to end, at most. */
const DRAIN_MS = 30_000;
const DRAIN_POLL_MS = 100;

/** How long after crb may have turned idle it looks (QUIET_MS and a bit). */
const QUIET_LOOK_MS = 1_200;

/** How long the helper waits for crb to exit before giving up. */
const HELPER_WAIT_MS = 60_000;

/** A request the updater refuses (HTTP 409). */
export class UpdateRefusedError extends Error {}

/**
 * A setting's config.json write failed (HTTP 500, its reason): the channel
 * switch's, Auto-install's.
 */
export class ChannelSaveError extends Error {}

/** The package directory this build runs from (dist/server/update/ → root), real. */
function packageRoot(): string {
	const root = fileURLToPath(new URL("../../../", import.meta.url));
	try {
		return realpathSync(root);
	} catch {
		return root;
	}
}

export interface UpdaterOptions {
	build: BuildInfo;
	/** Checks at all: a build npm served, not switched off. */
	enabled: boolean;
	/** Why it doesn't, when not `enabled` (default "local-build"). */
	off?: ChecksOff;
	/** How crb was installed (null: unknown, the command instead). */
	install: Install | null;
	/**
	 * What the registry says (checkRegistry): the newer good version, the
	 * running one's withdrawal, which of `offered` (the update on offer) is
	 * deprecated now; rejects when the registry can't be asked.
	 */
	check?: (
		current: string,
		channel: Channel,
		offered: string | null,
	) => Promise<RegistryAnswer>;
	/**
	 * The notes a version carries (fetchOfferedNotes); rejects with a
	 * RegistryError. Default: the registry's, unless `check` is faked (a
	 * test that fakes the check fakes the notes too, or has none).
	 */
	notes?: (version: string) => Promise<ParsedNotes>;
	/** The running build's own notes (default: its package's file). */
	ownNotes?: () => Promise<ParsedNotes | null>;
	/** config.json's `updates.channel`: over the remembered one. */
	channel?: Channel;
	/** Where the channel is remembered (`update-channel` in the state dir). */
	channelFile?: string;
	/**
	 * Saves a channel chosen on the Global settings page (config.json's
	 * `updates.channel`, updateConfig); default: none (kept in memory).
	 */
	saveChannel?: (channel: Channel) => Promise<void>;
	/** Reads the remembered channel's file (default: fs; tests hold it). */
	readChannelFile?: (file: string) => Promise<string>;
	checkEveryMs?: number;
	/** CHECK_FRESH_MS, other in tests. */
	freshMs?: number;
	service?: () => Promise<Service | null>;
	/** Stops the server and exits with `code` (crb serve's shutdown). */
	exit: (code: number) => void;
	/** The port crb listens on, for the restart. */
	port: () => number;
	/** What crb was started with (process.argv after cli.js), cwd and env. */
	argv?: readonly string[];
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	/** Runs a service's install (default: runCommand). */
	run?: typeof runCommand;
	/** Runs the helper (default: node on a copy of it, detached). */
	startHelper?: (config: HelperConfig) => Promise<void>;
	/** INSTALL_TIMEOUT_MS, shorter in tests. */
	installTimeoutMs?: number;
	/** The node, its flags and file checks the commands are built with (tests). */
	execPath?: string;
	execArgv?: readonly string[];
	exists?: (file: string) => boolean;
	/** Where the restarted crb logs (serve.log in the state dir). */
	serveLog?: string;
	/** RESTART_GRACE_MS, other in tests. */
	graceMs?: number;
	/** Where the helper's result is left for the next crb. */
	resultFile?: string;
	logFile?: string;
	platform?: NodeJS.Platform;
	/** The clock lastChecked reads (tests). */
	now?: () => Date;
	/** config.json's `updates.autoInstall` (CAR-423): off unless true. */
	autoInstall?: boolean;
	/** Saves Global settings' Auto-install (config.json, updateConfig). */
	saveAutoInstall?: (on: boolean) => Promise<void>;
	/**
	 * Where the last auto-install's version (and the one it started from)
	 * is kept: never tried twice, and What's new after it.
	 */
	autoFile?: string;
	/** Work outside requests an auto-install waits for (an agent's turn). */
	busyElsewhere?: () => boolean;
	/** The requests and tabs an auto-install waits for (app.ts feeds it). */
	idle?: IdleWatch;
	/** AUTO_TICK_MS, shorter in tests. */
	autoTickMs?: number;
	/** DRAIN_MS, shorter in tests. */
	drainMs?: number;
	/**
	 * The clock the update's steps are timed by (default: the tracer's,
	 * monotonic like every other server span: CAR-592), and the wall clock
	 * the file pairs it with for the next crb (default Date.now).
	 */
	clock?: () => number;
	wallClock?: () => number;
	/**
	 * Runs `fn` when this process exits (default: process's `exit` event):
	 * the update's trace notes when the old crb ended (CAR-460).
	 */
	onProcessExit?: (fn: () => void) => void;
}

/** What the auto-install file holds. */
interface AutoRecord {
	/** The newest version auto-install tried: never tried again. */
	tried?: string;
	/** The version it was tried from, until the next crb read it. */
	from?: string;
}

const goodVersion = (v: unknown): v is string =>
	typeof v === "string" && v.length <= 64 && parseVersion(v) !== null;

/**
 * crb's self-update (CAR-108): asks npm for a newer version at start and
 * every CHECK_EVERY_MS (and when the Global settings page asks), and on
 * the reviewer's click installs exactly that version and restarts crb in
 * place; by itself only when Auto-install is on (CAR-423,
 * autoInstallIfIdle). A failed check is only recorded (`checkError`),
 * for the Global settings page; the toast stays silent.
 */
export class Updater {
	#available: string | null = null;
	/** The running version's withdrawal reason (CAR-212); null: not withdrawn, or not known yet. */
	#withdrawn: string | null = null;
	#state: UpdateInfo["state"] = "idle";
	/**
	 * The helper being started (state still idle): "restarting" only once
	 * it runs, never one that turns back to idle in this process, which a
	 * page waiting on this crb's boot would wait on for good (CAR-177).
	 */
	#starting: { version: string; done: Promise<UpdateInfo> } | null = null;
	#failed: UpdateFailure | null = null;
	#service: Service | null = null;
	#timer: NodeJS.Timeout | null = null;
	#checking: Promise<void> | null = null;
	/** When the last soft check finished (the clock's ms), for checkSoon. */
	#softDone: number | null = null;
	#channel: Channel;
	/** The channel chosen (config.json, or the page since): over the remembered one. */
	#chosen: Channel | null;
	/**
	 * A switch happened: the new channel's first successful check says
	 * what is on offer, nulls included (an offer the new channel doesn't
	 * carry is dropped, release or not).
	 */
	#replaceOffer = false;
	/** The newest version the followed tags named at the last check (RegistryAnswer.tagged). */
	#tagged: string | null = null;
	#lastChecked: Date | null = null;
	#checkError: string | null = null;
	readonly #o: UpdaterOptions;
	readonly #now: () => Date;
	readonly #notes: NotesCache;
	/** Auto-install on (CAR-423). */
	#auto: boolean;
	/** The newest version auto-install tried (the auto file's). */
	#tried: string | null = null;
	/** This crb was auto-installed from `from`. */
	#installed: { from: string; version: string } | null = null;
	/**
	 * The offer the last check confirmed (a successful answer naming it, not
	 * deprecated): only that one is ever auto-installed.
	 */
	#confirmed: string | null = null;
	#autoTimer: NodeJS.Timeout | null = null;
	#autoSoon: NodeJS.Timeout | null = null;
	#autoRunning = false;
	#stopIdle: (() => void) | null = null;
	/** Requests and tabs: what an auto-install waits for. */
	readonly idle: IdleWatch;
	/**
	 * The update under way's steps, left for the next crb's trace (CAR-460,
	 * updateTrace.ts); null when none is.
	 */
	#trace: CrbTrace | null = null;

	constructor(options: UpdaterOptions) {
		this.#o = options;
		this.#now = options.now ?? (() => new Date());
		const load =
			options.notes ??
			(options.check
				? async () => {
						throw new RegistryError("No notes in this version");
					}
				: (version: string) =>
						fetchOfferedNotes(version, { registry: registryUrl(options.env) }));
		this.#notes = new NotesCache(load);
		this.#chosen = options.channel ?? null;
		this.#auto = options.autoInstall === true;
		this.idle = options.idle ?? new IdleWatch();
		// Until start() reads the remembered one: the version's own.
		this.#channel = options.channel ?? channelOf(options.build.version);
	}

	get #resultFile() {
		return this.#o.resultFile ?? join(stateDir(), "update-result.json");
	}

	get #autoFile() {
		return this.#o.autoFile ?? join(stateDir(), "auto-install.json");
	}

	get #logFile() {
		return this.#o.logFile ?? join(cacheDir(), "update.log");
	}

	/** Reads what an earlier update left, then checks now and every few hours. */
	async start(): Promise<void> {
		if (!this.#o.enabled) {
			// Never checks, but the page shows the channel it would follow
			// (read only: nothing is remembered for a crb that never checks).
			const sticky = await this.#stickyChannel(false);
			this.#channel = this.#chosen ?? sticky;
			return;
		}
		await this.#readResult();
		await this.#readAuto();
		const sticky = await this.#stickyChannel(true);
		// A switch that landed while the file was read wins (CAR-376).
		this.#channel = this.#chosen ?? sticky;
		this.#service = await (this.#o.service ?? detectService)().catch(
			() => null,
		);
		void this.checkNow();
		const every = this.#o.checkEveryMs ?? CHECK_EVERY_MS;
		this.#timer = setInterval(() => void this.checkNow(), every);
		this.#timer.unref();
		this.#autoTimer = setInterval(
			() => void this.autoInstallIfIdle(),
			this.#o.autoTickMs ?? AUTO_TICK_MS,
		);
		this.#autoTimer.unref();
		// The last request ended, a tab cleared: look once crb stayed quiet.
		this.#stopIdle = this.idle.onChange(() => this.#autoLater());
	}

	stop(): void {
		if (this.#timer) clearInterval(this.#timer);
		this.#timer = null;
		if (this.#autoTimer) clearInterval(this.#autoTimer);
		this.#autoTimer = null;
		if (this.#autoSoon) clearTimeout(this.#autoSoon);
		this.#autoSoon = null;
		this.#stopIdle?.();
		this.#stopIdle = null;
	}

	/** An auto-install look once crb may have been quiet long enough. */
	#autoLater(): void {
		if (!this.#auto || this.#autoSoon || !this.#autoTimer) return;
		this.#autoSoon = setTimeout(() => {
			this.#autoSoon = null;
			void this.autoInstallIfIdle();
		}, QUIET_LOOK_MS);
		this.#autoSoon.unref();
	}

	/**
	 * Auto-install (CAR-423): when it is on, installs the offer the last
	 * check confirmed (newer than the running version, not deprecated) if
	 * crb is idle (no request under way nor for a moment, no tab with
	 * something unsent, no agent in a turn), one-click Update is possible,
	 * nothing is being installed, and auto-install never tried that
	 * version (or a newer one) before. The version is recorded before the
	 * install starts, so a failure (or a crash) never loops. Resolves
	 * true when it started one. Never rejects.
	 */
	async autoInstallIfIdle(): Promise<boolean> {
		if (!this.#autoReady()) return false;
		this.#autoRunning = true;
		const before = this.#tried;
		let recorded = false;
		try {
			// Asked again right now: a version npm withdrew (deprecated) since
			// the last check is never installed (the check drops it).
			await this.checkNow();
			const version = this.#available;
			if (version === null || !this.#autoReady(true, true)) return false;
			const record: AutoRecord = {
				tried: version,
				from: this.#o.build.version,
			};
			try {
				await mkdir(dirname(this.#autoFile), { recursive: true });
				await writeFileAtomic(this.#autoFile, `${JSON.stringify(record)}\n`);
			} catch (error) {
				// Unrecorded, it could loop: not tried.
				const why = error instanceof Error ? error.message : String(error);
				this.#log(
					`[${new Date().toISOString()}] auto-install of ${version} skipped: ${why}\n`,
				);
				return false;
			}
			this.#tried = version;
			recorded = true;
			// Still idle and still this offer after the write: else the
			// record goes back to what it was (not tried, no `from`).
			if (this.#available !== version || !this.#autoReady(true)) {
				this.#tried = before;
				await this.#writeAuto(before);
				return false;
			}
			this.#log(`[${new Date().toISOString()}] auto-install of ${version}\n`);
			await this.update(version);
			return true;
		} catch {
			// Shown like a failed Update (#failed); never retried.
			if (recorded) await this.#writeAuto(this.#tried);
			return false;
		} finally {
			this.#autoRunning = false;
		}
	}

	/** The auto file with `tried` alone (no `from`: nothing is being installed). */
	async #writeAuto(tried: string | null): Promise<void> {
		await writeFileAtomic(
			this.#autoFile,
			`${JSON.stringify(tried ? { tried } : {})}\n`,
		).catch(() => {});
	}

	/** An auto-install would start now but for crb's idleness. */
	#autoCandidate(running = false, checkTried = !running): boolean {
		const v = this.#available;
		return (
			this.#autoOffer() &&
			v !== null &&
			(!this.#autoRunning || running) &&
			(!checkTried || this.#tried === null || isNewer(v, this.#tried))
		);
	}

	/** An offer auto-install may take, but for what was tried and who runs. */
	#autoOffer(): boolean {
		const v = this.#available;
		return (
			this.#o.enabled &&
			this.#auto &&
			!this.#starting &&
			this.#state === "idle" &&
			v !== null &&
			v === this.#confirmed &&
			isNewer(v, this.#o.build.version) &&
			this.#oneClick()
		);
	}

	#autoReady(running = false, checkTried = !running): boolean {
		return (
			this.#autoCandidate(running, checkTried) &&
			!this.#o.busyElsewhere?.() &&
			this.idle.idle()
		);
	}

	/** What an auto-install on its way waits for (UpdateInfo.autoWaiting). */
	#autoWaiting(): UpdateInfo["autoWaiting"] {
		const v = this.#available;
		// Tried before (it failed, or crb didn't come back on it): never again.
		if (
			this.#autoOffer() &&
			v !== null &&
			this.#tried !== null &&
			!isNewer(v, this.#tried)
		) {
			return "tried";
		}
		if (!this.#autoCandidate()) return null;
		if (this.idle.busyTabs() > 0) return "unsent";
		if (this.idle.inFlight() > 0 || this.#o.busyElsewhere?.()) return "busy";
		return null;
	}

	/** The auto file: what was tried, and whether this crb is what it installed. */
	async #readAuto(): Promise<void> {
		let record: AutoRecord;
		try {
			const parsed = JSON.parse(
				await readFile(this.#autoFile, "utf8"),
			) as unknown;
			if (typeof parsed !== "object" || parsed === null) return;
			record = parsed as AutoRecord;
		} catch {
			return;
		}
		const tried = goodVersion(record.tried) ? record.tried : null;
		this.#tried = tried;
		if (record.from === undefined) return;
		if (
			tried !== null &&
			goodVersion(record.from) &&
			tried === this.#o.build.version
		) {
			this.#installed = { from: record.from, version: tried };
		}
		// Read once: a later restart doesn't say it again.
		await writeFileAtomic(
			this.#autoFile,
			`${JSON.stringify(tried ? { tried } : {})}\n`,
		).catch(() => {});
	}

	/**
	 * Global settings' Auto-install (CAR-423): saves it (config.json's
	 * `updates.autoInstall`, as a hand edit would) and follows it at once.
	 * Turning it on is refused while checks are off or updates are by
	 * hand; ChannelSaveError when the config can't be written (nothing
	 * changes).
	 */
	async setAutoInstall(on: boolean): Promise<UpdateInfo> {
		if (!this.#o.enabled) {
			throw new UpdateRefusedError("Update checks are off");
		}
		if (on && this.#byHandReason() !== null) {
			throw new UpdateRefusedError("Updates here are by hand");
		}
		try {
			await this.#o.saveAutoInstall?.(on);
		} catch (error) {
			if (error instanceof ConfigUnreadableError) {
				throw new UpdateRefusedError(error.message);
			}
			const why = error instanceof Error ? error.message : String(error);
			throw new ChannelSaveError(`config.json not saved: ${why}`);
		}
		this.#auto = on;
		if (on) this.#autoLater();
		return this.info();
	}

	/**
	 * What's new from the version auto-install started from to the running
	 * one, from this build's own notes. UpdateRefusedError when this crb
	 * wasn't auto-installed, NotesError when it has no notes.
	 */
	async installedNotes(): Promise<UpdateNotes> {
		const installed = this.#installed;
		if (!installed) throw new UpdateRefusedError("Nothing auto-installed");
		const own = await (this.#o.ownNotes ?? runningBuildNotes)().catch(
			() => null,
		);
		if (!own) throw new NotesError("No notes in this version");
		return prepareUpdateNotes(installed.from, installed.version, own, null);
	}

	/**
	 * One check of the registry (concurrent callers share it). Leaves the
	 * timer alone: the hourly checks keep their times. Never rejects.
	 */
	checkNow(): Promise<void> {
		if (!this.#o.enabled) return Promise.resolve();
		this.#checking ??= (async () => {
			try {
				const check =
					this.#o.check ??
					((current: string, channel: Channel, offered: string | null) =>
						checkRegistry(current, {
							registry: registryUrl(this.#o.env),
							channel,
							also: offered ? [offered] : [],
						}));
				const current = this.#o.build.version;
				const channel = this.#channel;
				let answer: RegistryAnswer | null;
				let failure: string | null = null;
				try {
					answer = await check(current, channel, this.#available);
				} catch (error) {
					answer = null;
					failure =
						error instanceof RegistryError
							? error.message
							: "Registry check failed";
				}
				// The channel switched meanwhile: this answer is the old
				// channel's (switchChannel checks the new one next).
				if (channel !== this.#channel) return;
				this.#checkError = failure;
				this.#lastChecked = this.#now();
				if (answer && answer.tagged !== undefined) {
					const t = answer.tagged;
					this.#tagged =
						typeof t === "string" && t.length <= 64 && parseVersion(t)
							? t
							: null;
				}
				const newer = answer?.newer ?? null;
				// An offer npm now says is deprecated (withdrawn) is dropped,
				// unless it is being installed already.
				if (
					this.#available !== null &&
					this.#state === "idle" &&
					!this.#starting &&
					answer?.deprecated.includes(this.#available)
				) {
					this.#available = null;
				}
				// Only a strictly newer semver reaches the page or a command line.
				const valid =
					newer !== null && newer.length <= 64 && isNewer(newer, current)
						? newer
						: null;
				// Never while an update is under way: the version being
				// installed stays the one every page shows and waits for.
				const idle = this.#state === "idle" && !this.#starting;
				// Auto-install takes only what this answer named and was
				// applied as the offer (CAR-423).
				this.#confirmed = answer && valid !== null && idle ? valid : null;
				if (valid !== null && idle) this.#available = valid;
				else if (
					answer &&
					this.#replaceOffer &&
					!this.#starting &&
					this.#state === "idle"
				) {
					this.#available = null;
				}
				if (answer) this.#replaceOffer = false;
				// Unknown this time (undefined): the last answer stands.
				if (answer && answer.withdrawn !== undefined) {
					this.#withdrawn =
						typeof answer.withdrawn === "string" ? answer.withdrawn : null;
				}
				// Fetched when an update is found, so What's new opens with
				// its notes in place (a failure: once more per check).
				if (this.#available) this.#notes.afterCheck(this.#available);
				// A failed check (or none newer) keeps what an earlier one found.
			} finally {
				this.#checking = null;
			}
			void this.autoInstallIfIdle();
		})();
		return this.#checking;
	}

	/**
	 * A soft check (the offer's hover and What's new, CAR-422): none when
	 * one finished within CHECK_FRESH_MS (its answer stands), else one (a
	 * check under way is shared). Repeated, they ask the registry once per
	 * window. Never rejects.
	 */
	checkSoon(): Promise<void> {
		// An update under way: nothing to offer meanwhile.
		if (this.#starting || this.#state !== "idle") return Promise.resolve();
		const done = this.#softDone;
		const fresh = this.#o.freshMs ?? CHECK_FRESH_MS;
		if (
			this.#checking === null &&
			done !== null &&
			this.#now().getTime() - done < fresh
		) {
			return Promise.resolve();
		}
		return (this.#checking ?? this.checkNow()).finally(() => {
			this.#softDone = this.#now().getTime();
		});
	}

	/** Resolves once the check under way (if any) is done; starts none. */
	settled(): Promise<void> {
		return this.#checking ?? Promise.resolve();
	}

	/**
	 * Follows `channel` from now on (CAR-376, Global settings): saves it
	 * (config.json's `updates.channel`, as a hand edit would), drops an
	 * offer the new channel doesn't carry (an RC, on `latest`), and checks
	 * the new channel at once. Resolves with the fresh info once that check
	 * is done. Refused while checks are off or an update is under way;
	 * ChannelSaveError when the config can't be written (nothing changes).
	 */
	async switchChannel(channel: Channel): Promise<UpdateInfo> {
		if (!this.#o.enabled) {
			throw new UpdateRefusedError("Update checks are off");
		}
		if (this.#starting || this.#state !== "idle") {
			throw new UpdateRefusedError("An update is already under way");
		}
		try {
			await this.#o.saveChannel?.(channel);
		} catch (error) {
			// Unreadable by hand: never rewritten from the defaults.
			if (error instanceof ConfigUnreadableError) {
				throw new UpdateRefusedError(error.message);
			}
			const why = error instanceof Error ? error.message : String(error);
			throw new ChannelSaveError(`config.json not saved: ${why}`);
		}
		this.#chosen = channel;
		if (channel !== this.#channel) {
			this.#channel = channel;
			this.#tagged = null;
			this.#replaceOffer = true;
			// Only `rc` carries prereleases (and `rc` takes `latest` too).
			if (
				channel === "latest" &&
				this.#available !== null &&
				channelOf(this.#available) === "rc" &&
				!this.#starting &&
				this.#state === "idle"
			) {
				this.#available = null;
			}
		}
		await this.settled();
		await this.checkNow();
		return this.info();
	}

	/**
	 * The channel followed: `rc` once this machine's crb has run a
	 * prerelease (remembered in the state dir), so an RC user stays on `rc`
	 * after `rc` moves onto a release; else `latest`. config.json's
	 * `updates.channel` wins over both (an install from `@rc` while `rc`
	 * pointed at a release has never run a prerelease: `"rc"` there).
	 */
	async #stickyChannel(remember: boolean): Promise<Channel> {
		if (this.#chosen) return this.#chosen;
		const file = this.#o.channelFile ?? join(stateDir(), "update-channel");
		if (channelOf(this.#o.build.version) === "rc") {
			if (!remember) return "rc";
			await mkdir(dirname(file), { recursive: true })
				.then(() => writeFile(file, "rc\n"))
				.catch(() => {});
			return "rc";
		}
		const text = await (
			this.#o.readChannelFile ?? ((f) => readFile(f, "utf8"))
		)(file).catch(() => "");
		return text.trim() === "rc" ? "rc" : "latest";
	}

	/** An earlier update's outcome: a failure is shown, the file is consumed. */
	async #readResult(): Promise<void> {
		let text: string;
		try {
			text = await readFile(this.#resultFile, "utf8");
		} catch {
			return;
		}
		await rm(this.#resultFile, { force: true });
		await rm(relaunchedPidFile(this.#resultFile), { force: true });
		try {
			const r = JSON.parse(text) as Partial<UpdateResult>;
			if (typeof r.version !== "string" || typeof r.command !== "string") {
				return;
			}
			if (r.version === this.#o.build.version) return;
			this.#failed = {
				version: r.version,
				tail:
					typeof r.tail === "string" && r.tail
						? r.tail
						: r.ok
							? `Installed ${r.version}, but crb ${this.#o.build.version} started again`
							: "The install failed",
				command: r.command,
			};
		} catch {
			// Unreadable: nothing to show.
		}
	}

	/** Why an update is the reviewer's to run; null: one click does it. */
	#byHandReason(): ByHandReason | null {
		if (!this.#o.install) return "no-install";
		if (!this.#o.install.writable) return "not-writable";
		if (this.#service && this.#service.exitCode === null) return "service";
		return null;
	}

	#oneClick(): boolean {
		return this.#byHandReason() === null;
	}

	#command(version: string): string {
		return this.#o.install
			? showCommand(this.#o.install.pm, version)
			: manualCommand(version);
	}

	info(): UpdateInfo {
		const v = this.#available;
		const reason = this.#o.enabled ? this.#byHandReason() : null;
		return {
			current: this.#o.build.version,
			available: v,
			releaseUrl: v ? releaseUrl(v) : null,
			oneClick: v !== null && this.#oneClick(),
			command: v ? this.#command(v) : null,
			state: this.#state,
			failed: this.#failed,
			commit: this.#o.build.commit,
			boot: BOOT_ID,
			channel: this.#channel,
			channelOlder:
				this.#o.enabled &&
				this.#tagged !== null &&
				isNewer(this.#o.build.version, this.#tagged)
					? this.#tagged
					: null,
			autoInstall: this.#auto,
			autoWaiting: this.#autoWaiting(),
			installed: this.#installed,
			install: this.#o.enabled ? (this.#o.install?.pm ?? null) : null,
			byHand: reason !== null,
			byHandReason: reason,
			byHandManager:
				reason === "service" ? (this.#service?.manager ?? null) : null,
			lastChecked: this.#lastChecked?.toISOString() ?? null,
			checkError: this.#checkError,
			checksOff: this.#o.enabled ? null : (this.#o.off ?? "local-build"),
			withdrawn:
				this.#o.enabled && this.#withdrawn !== null
					? { reason: this.#withdrawn }
					: null,
		};
	}

	/**
	 * What's new from the running version to the one on offer, from the
	 * notes it carries on the registry (loaded once per offered version;
	 * `retry` loads again after a failure). UpdateRefusedError when nothing
	 * is on offer, NotesError with the reason when the notes didn't load.
	 */
	async notes(retry = false): Promise<UpdateNotes> {
		const version = this.#available;
		if (!this.#o.enabled || !version) {
			throw new UpdateRefusedError("No update on offer");
		}
		const result = await (retry
			? this.#notes.retry(version)
			: this.#notes.get(version));
		if (!result.ok) throw new NotesError(result.reason);
		const own = await (this.#o.ownNotes ?? runningBuildNotes)().catch(
			() => null,
		);
		return prepareUpdateNotes(
			this.#o.build.version,
			version,
			result.notes,
			own,
		);
	}

	/**
	 * Installs `version` (the one offered, nothing else) and restarts crb:
	 * under a service manager, installs while serving, then exits for the
	 * manager to start the new one; otherwise a helper installs once crb
	 * has exited and starts it again. Resolves once under way.
	 */
	async update(version: string): Promise<UpdateInfo> {
		if (this.#starting) {
			if (version === this.#starting.version) return this.#starting.done;
			throw new UpdateRefusedError("An update is already under way");
		}
		if (this.#state !== "idle") {
			if (version === this.#available) return this.info();
			throw new UpdateRefusedError("An update is already under way");
		}
		if (!this.#o.enabled || version !== this.#available) {
			throw new UpdateRefusedError(`${version} is not the update on offer`);
		}
		const install = this.#o.install;
		if (!install || !this.#oneClick()) {
			throw new UpdateRefusedError(`Update by hand: ${this.#command(version)}`);
		}
		const platform = this.#o.platform ?? process.platform;
		const cmd = installCommand(install, version, {
			platform,
			...(this.#o.execPath ? { execPath: this.#o.execPath } : {}),
			...(this.#o.exists ? { exists: this.#o.exists } : {}),
			env: this.#o.env ?? process.env,
		});
		const display = this.#command(version);
		const clickedMs = this.#stepNow();
		const trace: CrbTrace = {
			from: this.#o.build.version,
			to: version,
			how: this.#service ? "service" : "helper",
			...(this.#service ? { manager: this.#service.manager } : {}),
			...(this.#autoRunning ? { auto: true } : {}),
			steps: [],
		};
		if (this.#service) {
			const exitCode = this.#service.exitCode as number;
			this.#failed = null;
			this.#state = "installing";
			void (async () => {
				const log = (text: string) => this.#log(text);
				log(
					`[${new Date().toISOString()}] update to ${version} under ${this.#service?.manager}: ${display}\n`,
				);
				const { code, output } = await (this.#o.run ?? runCommand)(cmd, log, {
					timeoutMs: this.#o.installTimeoutMs ?? INSTALL_TIMEOUT_MS,
					platform,
				});
				trace.steps.push({
					name: "install",
					startMs: clickedMs,
					endMs: this.#stepNow(),
					attrs: { "install.pm": install.pm, "install.exit_code": code },
				});
				if (code === 0) {
					this.#trace = trace;
					this.#state = "restarting";
					this.#exitSoon(exitCode);
				} else {
					this.#failed = { version, tail: tailOf(output), command: display };
					// crb goes on: nothing installed says "Updated" later.
					if (this.#tried !== null) void this.#writeAuto(this.#tried);
					this.#state = "idle";
				}
			})();
			return this.info();
		}
		const config: HelperConfig = {
			pid: process.pid,
			waitMs: HELPER_WAIT_MS,
			version,
			install: cmd,
			display,
			relaunch: {
				execPath: this.#o.execPath ?? process.execPath,
				execArgv: [...(this.#o.execArgv ?? process.execArgv)],
				args: restartArgs(
					this.#o.argv ?? process.argv.slice(2),
					this.#o.port(),
				),
				cli: join(install.root, "dist", "cli.js"),
				packages: install.packages,
				scan: install.scan,
				cwd: this.#o.cwd ?? process.cwd(),
				env: this.#o.env ?? process.env,
				log: this.#o.serveLog ?? join(stateDir(), "serve.log"),
			},
			log: this.#logFile,
			result: this.#resultFile,
			trace: helperTraceFile(this.#resultFile),
		};
		this.#failed = null;
		const done = (async () => {
			try {
				await mkdir(stateDir(), { recursive: true });
				await mkdir(cacheDir(), { recursive: true });
				await (this.#o.startHelper ?? startHelper)(config);
			} catch (error) {
				// Nothing installed: the failure, for every page (the toast's).
				const why = error instanceof Error ? error.message : String(error);
				this.#failed = {
					version,
					tail: `The updater could not start: ${why}`,
					command: display,
				};
				if (this.#tried !== null) void this.#writeAuto(this.#tried);
				throw error;
			} finally {
				this.#starting = null;
			}
			trace.steps.push({
				name: "start helper",
				startMs: clickedMs,
				endMs: this.#stepNow(),
			});
			this.#trace = trace;
			this.#state = "restarting";
			this.#exitSoon(0);
			return this.info();
		})();
		this.#starting = { version, done };
		return done;
	}

	/**
	 * Exits once every page that polled lately has seen "restarting" (or
	 * after RESTART_GRACE_MS: CAR-601) and no request is under way (at most
	 * DRAIN_MS more): a reply posted while a service's install ran gets its
	 * answer, never cut off (and sent again as a duplicate).
	 */
	#exitSoon(code: number): void {
		const graceStartMs = this.#stepNow();
		// On the pages' polls' clock (the same, but for a test's).
		const pagesSince = this.idle.now();
		const graceUntil = graceStartMs + (this.#o.graceMs ?? RESTART_GRACE_MS);
		const drainUntil = graceUntil + (this.#o.drainMs ?? DRAIN_MS);
		let drainStartMs: number | null = null;
		let inFlight = 0;
		const exitWhenDrained = () => {
			const now = this.#stepNow();
			if (drainStartMs === null) {
				const behind = this.idle.pagesBehind(pagesSince);
				if (now < graceUntil && behind > 0) {
					setTimeout(exitWhenDrained, DRAIN_POLL_MS).unref();
					return;
				}
				drainStartMs = now;
				inFlight = this.idle.inFlight();
				this.#step({
					name: "grace",
					startMs: graceStartMs,
					endMs: drainStartMs,
					// Pages yet to see "restarting" when the grace ran out (0:
					// every one saw it), and whether it did.
					attrs: { "pages.behind": behind, "grace.full": now >= graceUntil },
				});
			}
			if (this.idle.inFlight() === 0 || now >= drainUntil) {
				this.#step({
					name: "drain",
					startMs: drainStartMs,
					endMs: now,
					attrs: { "requests.in_flight": inFlight },
				});
				this.#leaveTrace();
				this.#o.exit(code);
				return;
			}
			setTimeout(exitWhenDrained, DRAIN_POLL_MS).unref();
		};
		// Not at once: the answer that says "restarting" (the Update's own)
		// goes out first.
		setTimeout(exitWhenDrained, DRAIN_POLL_MS).unref();
	}

	/**
	 * A step of crb's shutdown (serve.ts's close), in the update's trace:
	 * which one a slow restart spent its time on (CAR-601).
	 */
	shutdownStep(step: TimedStep): void {
		if (this.#state === "restarting") this.#step(step);
	}

	/** Now, on the steps' clock (UpdaterOptions.clock). */
	#stepNow(): number {
		return (this.#o.clock ?? (() => tracer().now()))();
	}

	#step(step: TimedStep): void {
		this.#trace?.steps.push(step);
	}

	/**
	 * Writes the update's steps for the next crb (updateTrace.ts), now and
	 * again as this process exits (`shutdown`: from here to its exit, and
	 * when it exited). Best effort, synchronous: nothing waits on it, and an
	 * exiting process runs no more async work.
	 */
	#leaveTrace(): void {
		const trace = this.#trace;
		if (!trace) return;
		const file = crbTraceFile(dirname(this.#resultFile));
		const write = () => {
			// Its clock as of now, against the wall clock: how the next crb
			// moves the steps onto its own (updateTrace.ts, CAR-592).
			trace.clock = {
				monoMs: this.#stepNow(),
				wallMs: (this.#o.wallClock ?? Date.now)(),
			};
			try {
				mkdirSync(dirname(file), { recursive: true });
				writeTraceFile(file, `${JSON.stringify(trace)}\n`);
			} catch {
				// Only the trace is lost.
			}
		};
		write();
		const exitRequestedMs = this.#stepNow();
		try {
			(this.#o.onProcessExit ?? ((fn) => process.once("exit", fn)))(() => {
				// What Node would write after this listener anyway (cli.ts
				// enabled the cache): now, so it counts in shutdown, never in
				// the restart gap read as the service manager's delay.
				try {
					flushCompileCache();
				} catch {
					// Only the next start is slower.
				}
				const exitMs = this.#stepNow();
				trace.steps.push({
					name: "shutdown",
					startMs: exitRequestedMs,
					endMs: exitMs,
				});
				trace.exitMs = exitMs;
				write();
			});
		} catch {
			// Only the trace is lost.
		}
	}

	#log(text: string): void {
		void mkdir(cacheDir(), { recursive: true })
			.then(() => writeFile(this.#logFile, text, { flag: "a", mode: 0o600 }))
			.catch(() => {});
	}
}

/** The helper's source in this build, beside this file. */
const helperSource = (): string => {
	const js = fileURLToPath(new URL("./updateHelper.js", import.meta.url));
	try {
		readFileSync(js);
		return js;
	} catch {
		// From source (tsx, Vitest): Node strips the types.
		return fileURLToPath(new URL("./updateHelper.ts", import.meta.url));
	}
};

/**
 * Copies the helper to a temp dir of its own (never run from the package
 * being replaced), writes its config there (it holds crb's environment:
 * 0600, removed once read) and starts it with node, detached. Resolves
 * with the helper's process (unref'd: crb never waits for it; a test
 * does, before removing the dirs it runs in).
 */
export async function startHelper(
	config: HelperConfig,
	opts: { source?: string; tmp?: string } = {},
): Promise<ChildProcess> {
	const tmp = opts.tmp ?? tmpdir();
	const dir = await mkdtemp(join(tmp, HELPER_DIR_PREFIX));
	try {
		const source = opts.source ?? helperSource();
		const script = join(
			dir,
			source.endsWith(".ts") ? "update-helper.mts" : "update-helper.mjs",
		);
		await copyFile(source, script);
		const configFile = join(dir, "config.json");
		await writeFile(configFile, JSON.stringify(config), { mode: 0o600 });
		return await new Promise<ChildProcess>((done, fail) => {
			const child = spawn(process.execPath, [script, "--run", configFile], {
				detached: true,
				stdio: "ignore",
				windowsHide: true,
				// Not its own dir, which it removes (Windows can't remove a
				// process's current directory).
				cwd: tmp,
			});
			child.once("spawn", () => {
				child.unref();
				done(child);
			});
			child.once("error", fail);
		});
	} catch (error) {
		// Nothing left behind, the config (crb's environment) least of all.
		await rm(dir, { recursive: true, force: true }).catch(() => {});
		throw error;
	}
}

/**
 * Why crb serve never checks, from what it was started with: no way to
 * restart (no exit hook) is "unavailable", config.json's `updates.check:
 * false` is "config"; null: up to updaterFor (the env and the build).
 */
export const serveChecksOff = (opts: {
	canRestart: boolean;
	configCheck: boolean;
}): ChecksOff | null =>
	!opts.canRestart ? "unavailable" : opts.configCheck ? null : "config";

/**
 * Test only: `$CRB_UPDATE_FRESH_MS`, a positive whole number of ms, over
 * CHECK_FRESH_MS (an e2e test widens the window so a slow runner can't
 * outlast it). Unset or anything else: null, the real window.
 */
export function freshMsFrom(env: NodeJS.ProcessEnv): number | null {
	const raw = env.CRB_UPDATE_FRESH_MS?.trim();
	if (!raw || !/^\d{1,10}$/.test(raw)) return null;
	const ms = Number(raw);
	return ms > 0 ? ms : null;
}

/**
 * The updater of this crb: on when it is a build npm served
 * (isFromNpm) and neither `$CRB_NO_UPDATE_CHECK` nor config.json's
 * `updates.check: false` turns it off (`off`: "config", or "unavailable"
 * for a server that can't restart).
 */
export function updaterFor(opts: {
	build: BuildInfo;
	off: ChecksOff | null;
	channel?: Channel;
	saveChannel?: (channel: Channel) => Promise<void>;
	autoInstall?: boolean;
	saveAutoInstall?: (on: boolean) => Promise<void>;
	busyElsewhere?: () => boolean;
	exit: (code: number) => void;
	port: () => number;
	env?: NodeJS.ProcessEnv;
}): Updater {
	const env = opts.env ?? process.env;
	const root = packageRoot();
	const off: ChecksOff | null =
		opts.off ??
		(env.CRB_NO_UPDATE_CHECK === "1"
			? "env"
			: isFromNpm(root, opts.build)
				? null
				: "local-build");
	const enabled = off === null;
	const freshMs = freshMsFrom(env);
	return new Updater({
		build: opts.build,
		enabled,
		...(off ? { off } : {}),
		install: enabled ? detectInstall(root) : null,
		...(freshMs !== null ? { freshMs } : {}),
		...(opts.channel ? { channel: opts.channel } : {}),
		...(opts.saveChannel ? { saveChannel: opts.saveChannel } : {}),
		...(opts.autoInstall ? { autoInstall: true } : {}),
		...(opts.saveAutoInstall ? { saveAutoInstall: opts.saveAutoInstall } : {}),
		...(opts.busyElsewhere ? { busyElsewhere: opts.busyElsewhere } : {}),
		exit: opts.exit,
		port: opts.port,
		env,
	});
}
