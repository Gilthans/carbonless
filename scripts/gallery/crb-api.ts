/*
 * A review in a running crb serve, over its HTTP API: the reviewer's part
 * of a preset case (case.ts). The gallery command and the e2e helper both
 * make their marks through this, so a case's marks are what the page sends.
 */
import { setTimeout as sleep } from "node:timers/promises";
import type {
	ReviewView,
	SessionInfo,
	StateChange,
} from "../../src/shared/types.js";
import { describeMark, type Mark, markChanges } from "./case.js";

/** One API call's limit: a mark is ms of work, a head check a gh call. */
const REQUEST_TIMEOUT_MS = 60_000;

export interface WaitOptions {
	/** How many reads before giving up. */
	tries?: number;
	/** Between reads (ms). */
	intervalMs?: number;
}

export class CrbReview {
	readonly url: string;
	readonly #api: string;
	readonly #key: string | null;
	readonly #log: (line: string) => void;

	/** `url`: the review's link as `crb <pr>` prints it (`…/r/<id>[?key=…]`). */
	constructor(url: string, log: (line: string) => void = () => {}) {
		const u = new URL(url);
		const m = /\/r\/([^/]+)\/?$/.exec(u.pathname);
		if (!m) throw new Error(`not a review link: ${url}`);
		this.url = url;
		this.#key = u.searchParams.get("key");
		this.#api = `${u.origin}${u.pathname.slice(0, m.index)}/api/r/${m[1]}`;
		this.#log = log;
	}

	async #call<T>(method: string, path: string, body?: unknown): Promise<T> {
		const u = new URL(`${this.#api}${path}`);
		if (this.#key) u.searchParams.set("key", this.#key);
		const res = await fetch(u, {
			method,
			// A crb that takes the request and never answers is stuck.
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			...(body === undefined
				? {}
				: {
						headers: { "content-type": "application/json" },
						body: JSON.stringify(body),
					}),
		});
		const answer = await res.text();
		if (!res.ok) {
			throw new Error(
				`${method} ${path}: HTTP ${res.status} ${answer.slice(0, 500)}`,
			);
		}
		return JSON.parse(answer) as T;
	}

	session(): Promise<SessionInfo> {
		return this.#call("GET", "/session");
	}

	/** The PR's head as GitHub reports it now (the server checks again). */
	async head(): Promise<string | null> {
		const r = await this.#call<{ head?: { oid?: string } }>("GET", "/head");
		return r.head?.oid ?? null;
	}

	/** The review of head `sha` as viewed (a mark on it starts its patch set). */
	viewHead(sha: string): Promise<ReviewView> {
		return this.#call("GET", `/review?head=${encodeURIComponent(sha)}`);
	}

	setStates(revision: string, changes: StateChange[]): Promise<ReviewView> {
		return this.#call("POST", "/review/states", { revision, changes });
	}

	/** Waits until the server reports `sha` as the PR's head. */
	async waitHead(sha: string, opts: WaitOptions = {}): Promise<void> {
		const { tries = 40, intervalMs = 3000 } = opts;
		let seen: string | null = null;
		for (let i = 0; i < tries; i++) {
			seen = await this.head();
			if (seen === sha) return;
			await sleep(intervalMs);
		}
		throw new Error(`the server reports head ${seen}, not ${sha}`);
	}

	/**
	 * Waits until the engine's carries from the latest patch set onto head
	 * `sha` are computed, so the view shows them (the page waits the same
	 * before it shows pieces). Nothing to wait for before the first one.
	 */
	async waitCarries(sha: string, opts: WaitOptions = {}): Promise<void> {
		const { tries = 100, intervalMs = 300 } = opts;
		const { patchsets } = await this.session();
		const latest = patchsets.at(-1);
		if (!latest || latest.head === sha) return;
		const path = `/rereview?from=${latest.number}&head=${encodeURIComponent(sha)}`;
		for (let i = 0; i < tries; i++) {
			const r = await this.#call<{ pending?: boolean }>("GET", path);
			if (r.pending !== true) return;
			await sleep(intervalMs);
		}
		throw new Error(`the engine's carries onto ${sha} never came`);
	}

	/**
	 * Makes `marks` on head `sha`, in order, each on the view as the one
	 * before left it. Returns the last view.
	 */
	async mark(
		sha: string,
		marks: readonly Mark[],
		opts: WaitOptions = {},
	): Promise<ReviewView> {
		await this.waitCarries(sha, opts);
		let view = await this.viewHead(sha);
		for (const m of marks) {
			const changes = markChanges(view, m);
			if (changes.length === 0) {
				this.#log(`${describeMark(m)}: nothing to change`);
				continue;
			}
			await this.setStates(view.revision, changes);
			view = await this.viewHead(sha);
			this.#log(`${describeMark(m)}: ${changes.length} change(s)`);
		}
		return view;
	}
}
