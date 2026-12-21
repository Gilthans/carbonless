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
 * How recent a page's last update poll must be for an update's restart to
 * wait for it to see "restarting" (CAR-601): a page with an update on
 * offer polls every 5 s (UpdateToast's UPDATE_WATCH_MS), an updating one
 * every second; a page older than this is closed, hidden or asleep, and
 * learns of the restart when it is back (the new build's answers).
 */
export const PAGE_FRESH_MS = 12_000;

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
	/** Each page's last update poll (its tab id), at most MAX_TABS. */
	readonly #polled = new Map<string, number>();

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

	/**
	 * A page (its tab id) asked for the update's state (CAR-601): it knows
	 * the state as of now. Past MAX_TABS the oldest is forgotten.
	 */
	pagePolled(tab: string): void {
		const now = this.#now();
		this.#polled.delete(tab);
		this.#polled.set(tab, now);
		for (const [t, at] of this.#polled) {
			if (this.#polled.size <= MAX_TABS && now - at <= PAGE_FRESH_MS) break;
			this.#polled.delete(t);
		}
	}

	/** Now, on the clock pagesBehind reads. */
	now(): number {
		return this.#now();
	}

	/**
	 * The pages that polled within PAGE_FRESH_MS before `sinceMs` and not
	 * since: open pages that have yet to see what changed at `sinceMs`.
	 */
	pagesBehind(sinceMs: number): number {
		let behind = 0;
		for (const at of this.#polled.values()) {
			if (at < sinceMs && sinceMs - at <= PAGE_FRESH_MS) behind++;
		}
		return behind;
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
