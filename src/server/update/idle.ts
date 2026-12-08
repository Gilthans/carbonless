/**
 * Whether crb is idle enough for an auto-install (CAR-423): no request
 * under way (crb's own update polls and the tabs' busy reports aside), none
 * for QUIET_MS, and no open tab that says it has something typed and
 * unsent (a comment, a reply, an agent box: those live only in the page,
 * so each tab reports it, `POST /api/update/busy`). A tab that stops
 * reporting (closed, frozen) counts as busy until BUSY_TTL_MS after its
 * last report: it re-reports every BUSY_REPORT_MS while busy.
 */

/** How long a request-free stretch must last before crb counts as idle. */
export const QUIET_MS = 1_000;
/** How long a tab's "busy" holds without a fresh report. */
export const BUSY_TTL_MS = 3 * 60_000;
/**
 * The most tabs remembered as busy. Past it a new busy report is not kept,
 * but crb counts as busy until BUSY_TTL_MS after it: never one evicted.
 */
export const MAX_TABS = 200;

/**
 * Requests that never keep an auto-install waiting: the pages' own polls
 * of the update (and their busy reports), the version an updating page
 * waits on, the page's trace spans and activity reads.
 */
export const ignoredRequest = (url: string): boolean =>
	url === "/api/update" ||
	url.startsWith("/api/update/") ||
	url.startsWith("/api/update?") ||
	url === "/api/version" ||
	url.startsWith("/api/trace") ||
	url.startsWith("/api/activity");

export class IdleWatch {
	#inFlight = 0;
	#lastChange: number;
	readonly #busy = new Map<string, number>();
	/** Busy past MAX_TABS: until when. */
	#overflowUntil = 0;
	readonly #now: () => number;
	readonly #listeners = new Set<() => void>();

	constructor(now: () => number = Date.now) {
		this.#now = now;
		this.#lastChange = now();
	}

	/** A request started; the function it returns ends it (once). */
	request(): () => void {
		this.#inFlight++;
		this.#lastChange = this.#now();
		let ended = false;
		return () => {
			if (ended) return;
			ended = true;
			this.#inFlight--;
			this.#lastChange = this.#now();
			if (this.#inFlight === 0) this.#changed();
		};
	}

	/** A tab's report: busy (until BUSY_TTL_MS without another) or not. */
	report(tab: string, busy: boolean): void {
		this.#busy.delete(tab);
		if (busy) {
			const until = this.#now() + BUSY_TTL_MS;
			this.busyTabs();
			if (this.#busy.size >= MAX_TABS) this.#overflowUntil = until;
			else this.#busy.set(tab, until);
		} else {
			this.#changed();
		}
	}

	/** The tabs whose "busy" still holds. */
	busyTabs(): number {
		const now = this.#now();
		for (const [tab, until] of this.#busy) {
			if (until <= now) this.#busy.delete(tab);
		}
		return this.#busy.size + (this.#overflowUntil > now ? 1 : 0);
	}

	/** Requests under way. */
	inFlight(): number {
		return this.#inFlight;
	}

	/** No request under way nor for QUIET_MS, and no tab busy. */
	idle(quietMs = QUIET_MS): boolean {
		return (
			this.#inFlight === 0 &&
			this.#now() - this.#lastChange >= quietMs &&
			this.busyTabs() === 0
		);
	}

	/** Called when crb may have just become idle (the last request ended, a tab cleared). */
	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#changed(): void {
		for (const l of this.#listeners) l();
	}
}
