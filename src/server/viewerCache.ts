import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Person } from "../shared/home.js";
import { writeFileAtomic } from "./atomicFile.js";
import { GhError, loggedOutCount, slugify } from "./gh.js";
import { fetchViewer } from "./home/prFacts.js";
import { cacheDir } from "./paths.js";

/**
 * How long the gh login is kept: a `gh auth switch` to another account
 * shows within this long, with no restart.
 */
export const VIEWER_TTL_MS = 10 * 60_000;

/** Where Home's known login is kept across restarts (CAR-462). */
export const viewerFile = (): string => join(cacheDir(), "home", "viewer.json");

/** The file's format: a file of another one is no login. */
const FORMAT = 1;

/** The GitHub host gh reads from (as gh.ts's, `GH_HOST` passes through). */
const ghHost = (): string => process.env.GH_HOST || "github.com";

interface Known {
	viewer: Person;
	host: string;
	/** loggedOutCount() when it was read (or loaded): a logout since voids it. */
	seen: number;
}

interface Entry {
	/** When its read began. */
	at: number;
	/** loggedOutCount() when its read began. */
	seen: number;
	/** Its read answered. */
	done: boolean;
	viewer: Promise<Person>;
}

/** The file's login, or null for anything that isn't one. */
function parseKnown(text: string): { viewer: Person; host: string } | null {
	let o: unknown;
	try {
		o = JSON.parse(text);
	} catch {
		return null;
	}
	if (typeof o !== "object" || o === null) return null;
	const { v, host, login, avatarUrl } = o as Record<string, unknown>;
	if (v !== FORMAT) return null;
	if (typeof host !== "string" || host === "") return null;
	if (typeof login !== "string" || !slugify(login).replace(/-/g, "")) {
		return null;
	}
	// Shown as an image: GitHub's https URL, or none.
	if (typeof avatarUrl !== "string") return null;
	if (avatarUrl !== "" && !/^https:\/\//i.test(avatarUrl)) return null;
	return { viewer: { login, avatarUrl }, host };
}

/**
 * The gh login, kept per server (`crb serve`: every review's open and
 * Home share one), read again once VIEWER_TTL_MS old, once any gh call has
 * found gh logged out since it was read, and after forget() (the test
 * hook's reset). Calls at once share one read; a failed read isn't kept.
 *
 * Home also asks with quick() (CAR-462): the last login read (kept on
 * disk too, `file`, so a restart doesn't wait either) answers at once
 * while an expired one is read again in the background; a switched
 * account shows on the answer after that read. Only a first read (nothing
 * known, another GitHub host's, or a logout seen since) is waited for.
 * What writes under the viewer's name (a review's open, an annotation)
 * still asks get().
 */
export class ViewerCache {
	readonly #read: () => Promise<Person>;
	readonly #now: () => number;
	readonly #ttlMs: number;
	readonly #file: string | null;
	readonly #host: () => string;
	#entry: Entry | null = null;
	#known: Known | null = null;
	/** The file's read: once per process (none after forget()). */
	#loaded: Promise<void> | null = null;
	/** Bumped by forget(): a read begun before it is known to nobody. */
	#generation = 0;
	/** The file's writes and removals, one after another. */
	#disk: Promise<void> = Promise.resolve();
	/** What the file holds (or was last asked to), as JSON: an unchanged login isn't written. */
	#written: string | null = null;

	constructor(
		options: {
			read?: () => Promise<Person>;
			now?: () => number;
			ttlMs?: number;
			/** Where the known login is kept across restarts; null: in memory only. */
			file?: string | null;
			/** The GitHub host (default: `GH_HOST`, else github.com). */
			host?: () => string;
		} = {},
	) {
		this.#read = options.read ?? (() => fetchViewer());
		this.#now = options.now ?? Date.now;
		this.#ttlMs = options.ttlMs ?? VIEWER_TTL_MS;
		this.#file = options.file ?? null;
		this.#host = options.host ?? ghHost;
	}

	/** The gh login and avatar, kept or read now. */
	get(): Promise<Person> {
		return this.#kept()?.viewer ?? this.#readNow();
	}

	/**
	 * The gh login and avatar: kept, or else the last one known (an expired
	 * one, or the file's after a restart) at once while it is read again in
	 * the background; read now only when none is known. For reads only:
	 * never a gate on a write in the viewer's name (get()).
	 */
	async quick(): Promise<Person> {
		return (await this.quickRead()).viewer;
	}

	/**
	 * quick(), and whether its login is confirmed: read within the TTL, not
	 * the last one known while a read of the current one is out (a gh
	 * account switch shows only once that lands). Anything kept per login
	 * (the teams list) is read for a confirmed one only.
	 */
	async quickRead(): Promise<{ viewer: Person; confirmed: boolean }> {
		await this.#load();
		const kept = this.#kept();
		if (kept?.done) return { viewer: await kept.viewer, confirmed: true };
		const known = this.#known;
		if (
			known &&
			known.seen === loggedOutCount() &&
			known.host.toLowerCase() === this.#host().toLowerCase()
		) {
			// A read already out is left to land; none: one starts.
			if (!kept) {
				this.#readNow().catch(() => {
					// Known stays: a logout bumps loggedOutCount, so the next ask waits.
				});
			}
			return { viewer: known.viewer, confirmed: false };
		}
		return { viewer: await (kept?.viewer ?? this.#readNow()), confirmed: true };
	}

	/** The read out, or the kept one within its TTL; none after a logout was seen. */
	#kept(): Entry | null {
		const kept = this.#entry;
		return kept &&
			kept.seen === loggedOutCount() &&
			(!kept.done || this.#now() - kept.at <= this.#ttlMs)
			? kept
			: null;
	}

	#readNow(): Promise<Person> {
		const seen = loggedOutCount();
		const host = this.#host();
		const generation = this.#generation;
		const entry: Entry = {
			at: this.#now(),
			seen,
			done: false,
			viewer: this.#read(),
		};
		this.#entry = entry;
		entry.viewer.then(
			(viewer) => {
				entry.done = true;
				if (generation !== this.#generation) return;
				this.#known = { viewer, host, seen };
				this.#save(viewer, host);
			},
			() => {
				if (this.#entry === entry) this.#entry = null;
			},
		);
		return entry.viewer;
	}

	/** The login's slug (the review's `viewer`), failing on one that has none. */
	async slug(): Promise<string> {
		return (await this.me()).slug;
	}

	/**
	 * The login, its slug and its avatar, from one read (so all are the same
	 * account's), failing on a login with no slug.
	 */
	async me(): Promise<{ login: string; slug: string; avatarUrl: string }> {
		const person = await this.get();
		const slug = slugify(person.login);
		if (!slug.replace(/-/g, "")) {
			throw new GhError("Could not determine your GitHub login");
		}
		return { login: person.login, slug, avatarUrl: person.avatarUrl };
	}

	/** Reads the login again on the next get() or quick(); forgets the file too. */
	forget(): void {
		this.#generation++;
		this.#entry = null;
		this.#known = null;
		this.#loaded = Promise.resolve();
		this.#written = null;
		const file = this.#file;
		if (file) {
			this.#disk = this.#disk
				.then(() => rm(file, { force: true }))
				.catch(() => {});
		}
	}

	/** Resolves once the file holds what was read (tests). */
	async flushed(): Promise<void> {
		await this.#entry?.viewer.catch(() => {});
		await this.#disk;
	}

	#load(): Promise<void> {
		this.#loaded ??= (async () => {
			const file = this.#file;
			if (!file) return;
			const generation = this.#generation;
			const text = await readFile(file, "utf8").catch(() => null);
			const kept = text === null ? null : parseKnown(text);
			if (kept && !this.#known && generation === this.#generation) {
				this.#known = { ...kept, seen: loggedOutCount() };
				this.#written = text?.trim() ?? null;
			}
		})();
		return this.#loaded;
	}

	/** Keeps the login on disk; a failed write only costs the next restart a wait. */
	#save(viewer: Person, host: string): void {
		const file = this.#file;
		if (!file) return;
		const text = JSON.stringify({
			v: FORMAT,
			host,
			login: viewer.login,
			avatarUrl: viewer.avatarUrl,
		});
		if (text === this.#written) return;
		this.#written = text;
		this.#disk = this.#disk
			.then(() => writeFileAtomic(file, `${text}\n`))
			.catch(() => {});
	}
}
