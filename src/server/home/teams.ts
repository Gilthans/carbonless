import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../atomicFile.js";
import { cacheDir } from "../paths.js";
import { sameLogin } from "./facts.js";
import { fetchViewerOrgs, type ViewerOrgs } from "./prFacts.js";

/**
 * The viewer's orgs and teams (CAR-417). Home folds a PR into "up for
 * grabs" by them and the waiting-on suggestions list their orgs' members;
 * they rarely change. The owner, 2026-12-02: "cache the teams list and only
 * refresh it every 30 mins, while still using the old value in the
 * meantime". So a kept list answers at once, and once TEAMS_MAX_AGE_MS old
 * it is read again in the background; only the very first read (nothing
 * kept, or another login's or GitHub host's) is waited for. The list is
 * kept on disk too (`file`), so a restart (an RC update) doesn't wait
 * either; a missing, unreadable or other-format file is no list. Nothing Home reads from GitHub depends on
 * the teams: every answer folds its rows with the list as it is then, so a
 * changed list shows on the next answer and an unchanged one costs nothing.
 */

/** A kept list older than this is read again (in the background). */
export const TEAMS_MAX_AGE_MS = 30 * 60_000;
/** A background read that failed is tried again after this long. */
export const TEAMS_RETRY_MS = 60_000;

/** Where crb keeps the list: its cache dir (crb can read it again). */
export const teamsFile = (): string => join(cacheDir(), "home", "teams.json");

/** The file's format: a file of another one is no list. */
const FORMAT = 1;

/** The GitHub host gh reads from (as gh.ts's, `GH_HOST` passes through). */
const ghHost = (): string => process.env.GH_HOST || "github.com";

interface Entry extends ViewerOrgs {
	v: typeof FORMAT;
	/** The GitHub host and login it is of: another's is never used. */
	host: string;
	login: string;
	/** When it was read (ms). */
	at: number;
}

const strings = (v: unknown): v is string[] =>
	Array.isArray(v) && v.every((x) => typeof x === "string");

/** The file's entry, or null for anything that isn't one. */
function parseEntry(text: string): Entry | null {
	let o: unknown;
	try {
		o = JSON.parse(text);
	} catch {
		return null;
	}
	if (typeof o !== "object" || o === null) return null;
	const { v, host, login, at, orgs, teams } = o as Record<string, unknown>;
	if (v !== FORMAT) return null;
	if (typeof host !== "string" || host === "") return null;
	if (typeof login !== "string" || login === "") return null;
	if (typeof at !== "number" || !Number.isFinite(at)) return null;
	if (!strings(orgs) || !(teams === null || strings(teams))) return null;
	return { v: FORMAT, host, login, at, orgs, teams };
}

/** The same names, in any order and case. */
function sameList(a: readonly string[] | null, b: readonly string[] | null) {
	if (a === null || b === null) return a === b;
	const norm = (l: readonly string[]) => l.map((x) => x.toLowerCase()).sort();
	const [x, y] = [norm(a), norm(b)];
	return x.length === y.length && x.every((v, i) => v === y[i]);
}

export interface ViewerTeamsOptions {
	/** Where the list is kept across restarts; null: in memory only. */
	file?: string | null;
	now?: () => number;
	read?: (login: string) => Promise<ViewerOrgs>;
	/** The GitHub host (default: `GH_HOST`, else github.com). */
	host?: () => string;
}

export class ViewerTeams {
	readonly #file: string | null;
	readonly #now: () => number;
	readonly #read: (login: string) => Promise<ViewerOrgs>;
	readonly #host: () => string;
	#entry: Entry | null = null;
	/**
	 * The order the entry's read began in (the file's: 0). A read begun
	 * before it (another login's, before a switch) landing later keeps
	 * nothing: it never replaces a newer list.
	 */
	#entrySeq = 0;
	#seq = 0;
	/** The file's read: once per process (none after reset()). */
	#loaded: Promise<void> | null = null;
	#reading: { host: string; login: string; entry: Promise<Entry> } | null =
		null;
	#failedAt = Number.NEGATIVE_INFINITY;
	/** Bumped by reset(): a read begun before it keeps nothing. */
	#generation = 0;
	/** The file's writes and removals, one after another. */
	#disk: Promise<void> = Promise.resolve();
	/** How many reads changed the list (tests). */
	changes = 0;

	constructor(options: ViewerTeamsOptions = {}) {
		this.#file = options.file ?? null;
		this.#now = options.now ?? Date.now;
		this.#read = options.read ?? ((login) => fetchViewerOrgs(login));
		this.#host = options.host ?? ghHost;
	}

	/**
	 * `login`'s orgs and teams: kept ones at once (read again in the
	 * background once TEAMS_MAX_AGE_MS old), else read now. Throws only when
	 * there are none and the read failed.
	 */
	async get(login: string): Promise<ViewerOrgs> {
		await this.#load();
		const entry = this.#kept(login);
		if (!entry) return this.#refresh(login);
		const now = this.#now();
		const age = now - entry.at;
		// A date in the future (a clock set back) is as good as stale.
		if (
			(age >= TEAMS_MAX_AGE_MS || age < 0) &&
			now - this.#failedAt >= TEAMS_RETRY_MS
		) {
			this.#refresh(login).catch(() => {
				// Kept: the old list answers; tried again after TEAMS_RETRY_MS.
			});
		}
		return entry;
	}

	/** `login`'s teams as kept now (null: none, or unreadable). */
	teams(login: string): string[] | null {
		return this.#kept(login)?.teams ?? null;
	}

	/** Resolves once the file holds what was read (tests). */
	async flushed(): Promise<void> {
		await this.#reading?.entry.catch(() => {});
		await this.#disk;
	}

	/** Forgets the list, on disk too (the test hook's reset). */
	reset(): void {
		this.#generation++;
		this.#entry = null;
		this.#entrySeq = 0;
		this.#reading = null;
		this.#failedAt = Number.NEGATIVE_INFINITY;
		this.#loaded = Promise.resolve();
		const file = this.#file;
		if (file) this.#disk = this.#disk.then(() => rm(file, { force: true }));
		this.#disk = this.#disk.catch(() => {});
	}

	#kept(login: string): Entry | null {
		const entry = this.#entry;
		return entry &&
			login !== "" &&
			sameLogin(entry.login, login) &&
			entry.host.toLowerCase() === this.#host().toLowerCase()
			? entry
			: null;
	}

	#load(): Promise<void> {
		this.#loaded ??= (async () => {
			const file = this.#file;
			if (!file) return;
			const generation = this.#generation;
			const text = await readFile(file, "utf8").catch(() => null);
			const entry = text === null ? null : parseEntry(text);
			if (entry && !this.#entry && generation === this.#generation) {
				this.#entry = entry;
			}
		})();
		return this.#loaded;
	}

	#refresh(login: string): Promise<Entry> {
		const host = this.#host();
		const running = this.#reading;
		if (
			running &&
			sameLogin(running.login, login) &&
			running.host.toLowerCase() === host.toLowerCase()
		) {
			return running.entry;
		}
		const generation = this.#generation;
		const seq = ++this.#seq;
		const entry: Promise<Entry> = this.#read(login)
			.then(
				(got) => {
					const next: Entry = {
						v: FORMAT,
						host,
						login,
						at: this.#now(),
						...got,
					};
					if (generation !== this.#generation || seq < this.#entrySeq) {
						return next;
					}
					const before = this.#kept(login);
					if (
						!before ||
						!sameList(before.teams, next.teams) ||
						!sameList(before.orgs, next.orgs)
					) {
						this.changes++;
					}
					this.#entry = next;
					this.#entrySeq = seq;
					this.#save(next);
					return next;
				},
				(error: unknown) => {
					if (generation === this.#generation) this.#failedAt = this.#now();
					throw error;
				},
			)
			.finally(() => {
				if (this.#reading?.entry === entry) this.#reading = null;
			});
		this.#reading = { host, login, entry };
		return entry;
	}

	/** Keeps `entry` on disk; a failed write only costs the next restart a wait. */
	#save(entry: Entry): void {
		const file = this.#file;
		if (!file) return;
		this.#disk = this.#disk
			.then(() => writeFileAtomic(file, `${JSON.stringify(entry)}\n`))
			.catch(() => {});
	}
}
