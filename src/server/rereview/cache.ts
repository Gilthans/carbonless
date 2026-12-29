import { createHash } from "node:crypto";
import { readFile, utimes } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../atomicFile.js";
import { cacheDir } from "../paths.js";
import { REREVIEW_CACHE_VERSION } from "./engine.js";

/** `$XDG_CACHE_HOME/carbonless/rereview`: every version's folder. */
export const rereviewCacheRoot = (): string => join(cacheDir(), "rereview");

/** This crb's folder in it: one per engine and tracer version (CAR-338). */
export const rereviewCacheDir = (): string =>
	join(rereviewCacheRoot(), `v${REREVIEW_CACHE_VERSION}`);

/**
 * The engine's results by key (`<from snapshot id>:<to snapshot id>:<versions>`),
 * in memory and on disk under `$XDG_CACHE_HOME/carbonless/rereview/v<versions>/`,
 * so a restart doesn't compute a comparison again. Values are JSON; a file
 * that can't be read or parsed (or is gone: diskCaches.ts prunes the
 * folder, CAR-338) is a miss, and the comparison is computed again. A disk
 * read touches the file's mtime: the prune drops entries by last read.
 * Keys are hashed into the file name, so nothing of them reaches the file
 * system.
 */
export class RereviewCache<T> {
	readonly #memory = new Map<string, T>();
	/** Disk writes setInBackground started that haven't ended. */
	readonly #writing = new Set<Promise<void>>();
	/** Each key's last background write: the next one starts after it. */
	readonly #lastWrite = new Map<string, Promise<void>>();

	constructor(private readonly dir: string = rereviewCacheDir()) {}

	#path(key: string): string {
		return join(
			this.dir,
			`${createHash("sha256").update(key).digest("hex")}.json`,
		);
	}

	async get(key: string): Promise<T | null> {
		const kept = this.#memory.get(key);
		if (kept !== undefined) return kept;
		const path = this.#path(key);
		let text: string;
		try {
			text = await readFile(path, "utf8");
		} catch {
			return null;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			return null;
		}
		if (
			typeof parsed !== "object" ||
			parsed === null ||
			(parsed as { key?: unknown }).key !== key ||
			!("value" in parsed)
		) {
			return null;
		}
		const value = (parsed as { value: T }).value;
		this.#memory.set(key, value);
		// Read now: the prune keeps it. Never waited for; a failure (a busy
		// file on Windows) only lets it age.
		const now = new Date();
		void utimes(path, now, now).catch(() => {});
		return value;
	}

	/** Keeps `value` in memory and on disk (a disk failure keeps the memory copy). */
	async set(key: string, value: T): Promise<void> {
		this.#memory.set(key, value);
		await writeFileAtomic(this.#path(key), JSON.stringify({ key, value }));
	}

	/**
	 * set, without waiting for the disk: the memory copy is there at once,
	 * and a failed write only costs the next restart a computation. Writes
	 * of one key go one after another, in call order. An answer never
	 * waits on it (on Windows a busy file can hold a save for
	 * seconds, CAR-181).
	 */
	setInBackground(key: string, value: T): void {
		this.#memory.set(key, value);
		// After the key's last write, never beside it: two writes of one
		// key can land out of order (a rename's retries on Windows), and
		// the later value (say, with its late headings, CAR-559) must win.
		const before = this.#lastWrite.get(key) ?? Promise.resolve();
		const done = before.then(() => this.set(key, value)).catch(() => {});
		this.#lastWrite.set(key, done);
		this.#writing.add(done);
		void done.then(() => {
			this.#writing.delete(done);
			if (this.#lastWrite.get(key) === done) this.#lastWrite.delete(key);
		});
	}

	/** Resolves once every setInBackground write has ended. */
	async settled(): Promise<void> {
		await Promise.all(this.#writing);
	}
}
