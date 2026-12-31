/**
 * What the automatic setting must remember (CAR-604, spec "The automatic
 * queue"): `$XDG_STATE_HOME/carbonless/triage-auto.json`. Every change reads
 * the file again under a lock, so servers that share the state dir never undo
 * each other's, and one head is tried by one of them. A file that doesn't
 * read is never taken for an empty one: the caller hears of it.
 */
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type ClaimResult, type Holder, takeClaim } from "../agent/claim.js";
import { writeFileAtomic } from "../atomicFile.js";
import { oneError } from "../oneError.js";
import { stateDir } from "../paths.js";

export interface AutoNote {
	/** When the setting went on (ISO): config.json's `autoSince`. */
	since: string;
	/** The reviewer it is of, their login lowercased; "" until Home was read. */
	viewer: string;
	/** Home's repos whose backlog is noted: nothing of another is queued. */
	repos: string[];
	/** The backlog, `<owner/repo#n>@<head>`: never queued by itself, offered. */
	skipped: string[];
	/** The heads tried, and those of the backlog the reviewer asked for. */
	tried: string[];
}

/** The note; null: there is none; `unreadable`: why it doesn't read. */
export type NoteRead = AutoNote | null | { unreadable: string };

const NAME = "triage-auto.json";
const noteFile = () => join(stateDir(), NAME);

/** A dead holder's lock, whose pid another process has now, is stale after this (more than claim.ts's MAX_GAP_MS). */
const LOCK_STALE_MS = 15_000;
/** How long a change waits for the lock: held for one small write only. */
const LOCK_WAIT_MS = 30_000;
const LOCK_LOOK_MS = 20;

const texts = (v: unknown): v is string[] =>
	Array.isArray(v) && v.every((x) => typeof x === "string");

function parse(text: string): NoteRead {
	let v: unknown;
	try {
		v = JSON.parse(text);
	} catch (error) {
		return { unreadable: oneError(error) };
	}
	const n = (v ?? {}) as Record<string, unknown>;
	const { since, viewer, repos, skipped, tried } = n;
	if (
		typeof since !== "string" ||
		typeof viewer !== "string" ||
		!texts(repos) ||
		!texts(skipped) ||
		!texts(tried)
	) {
		return { unreadable: "not a note of crb's" };
	}
	return { since, viewer, repos, skipped, tried };
}

export class AutoNoteFile {
	readonly #staleMs: number;
	readonly #waitMs: number;

	constructor(
		private readonly self: () => Holder,
		/** Other limits (tests). */
		limits: { staleMs?: number; waitMs?: number } = {},
	) {
		this.#staleMs = limits.staleMs ?? LOCK_STALE_MS;
		this.#waitMs = limits.waitMs ?? LOCK_WAIT_MS;
	}

	async read(): Promise<NoteRead> {
		try {
			return parse(await readFile(noteFile(), "utf8"));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			return { unreadable: oneError(error) };
		}
	}

	/**
	 * One change, with no other server's in between: `step` sees the note as it
	 * is and answers with the one to keep (undefined: as it is; null: none).
	 * Rejects where it can't be kept: nothing may be done on its word then.
	 */
	async change<T>(
		step: (was: NoteRead) => Promise<{ note?: AutoNote | null; answer: T }>,
	): Promise<T> {
		const lock = await this.#lock();
		try {
			const { note, answer } = await step(await this.read());
			if (note !== undefined && (await lock.touch?.()) === false) {
				// Another server took it for a dead one's (this one slept).
				throw new Error(`crb lost its lock on ${NAME}`);
			}
			if (note === null) await rm(noteFile(), { force: true });
			else if (note) {
				await writeFileAtomic(
					noteFile(),
					`${JSON.stringify(note, null, "\t")}\n`,
				);
			}
			return answer;
		} finally {
			await lock.release();
		}
	}

	async #lock(): Promise<ClaimResult & { ok: true }> {
		const until = performance.now() + this.#waitMs;
		for (;;) {
			const taken = await takeClaim(
				join(stateDir(), "triage-auto"),
				this.self(),
				{ staleMs: this.#staleMs },
			);
			if (taken.ok) return taken;
			if (performance.now() >= until) {
				throw new Error(`${NAME} is locked by another crb server`);
			}
			await delay(LOCK_LOOK_MS);
		}
	}
}
