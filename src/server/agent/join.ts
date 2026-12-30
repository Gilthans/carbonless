import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { monotonicFactory } from "ulid";
import {
	type AgentSkills,
	type AgentStatus,
	JOIN,
	type JoinIdentity,
	type JoinLeave,
	type SkillList,
} from "../../shared/agent.js";
import { isAtomicLeftover, writeFileAtomicSync } from "../atomicFile.js";
import type { Holder, ReviewClaim } from "./claim.js";
import { oneLine } from "./prompt.js";
import { skillList } from "./skills.js";

/**
 * A session carbonless didn't launch, joined to one review through MCP:
 * its join requests (the reviewer approves each), its token, its presence
 * (the watcher's open connection is the keep-alive) and the review's ACP
 * spawn flag (the reviewer's Spawn: only then does the ACP buddy run).
 * Server memory plus two files in the review's agent dir: `joined.json`
 * (token hash, identity, since, the question it holds) and `acp-on`.
 * Never git. A leftover `acp-off` (the old "ACP off" flag) is ignored.
 * Spec: the CAR-81 ticket's spec document.
 */

/**
 * Test only: `CRB_JOIN_GRACE_GATE` names a file. While it's set, a dropped
 * watcher's grace window doesn't run on the clock: it ends when that file
 * exists, so an end-to-end test sees the session go `away` on its own cue
 * (a gate, not a shortened timer). Unset or blank: the real window.
 */
export function joinGraceGate(
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	return env.CRB_JOIN_GRACE_GATE?.trim() || undefined;
}

/** This server's start (ms): see JoinBrokerDeps.startedAt. */
const PROCESS_START = performance.timeOrigin;

/** At most one write of the last contact to joined.json this often (a lease's close always writes). */
const SEEN_WRITE_MS = 60_000;

/** How a join request was answered, as the approval wait reports it (never a token). */
export type JoinAnswer = "approved" | "denied" | "expired";

export type AttachOutcome =
	| { state: "pending"; request: string }
	| { state: "denied" | "expired" }
	| { state: "approved"; token: string };

/** An Approve on a server that doesn't hold the review's agent claim (HTTP 409, code elsewhere). */
export class JoinElsewhereError extends Error {
	constructor(readonly holder: Holder) {
		super(
			`Another carbonless server (port ${holder.port}) holds this review's agent`,
		);
	}
}

/** An Approve or Deny of a request that isn't the pending one (HTTP 409). */
export class StaleJoinRequestError extends Error {
	constructor(readonly request: string) {
		super("This join request was already answered, replaced or expired");
	}
}

/**
 * One open watcher connection. `deliver` resolves when a question waits
 * for the session (write the line, close); `ended` when the broker ends
 * the lease: `replaced` by a newer watcher (409), `left` (the session
 * left: 410), `closed` (the review's session closed: drop the socket, the
 * watcher's retry finds the next one). `close()` when the socket ends.
 */
export interface WatchLease {
	deliver: Promise<void>;
	ended: Promise<"replaced" | "left" | "closed">;
	close(): void;
	/** The connection is still up (its keep-alive): the last contact moves on. */
	alive(): void;
}

export interface JoinBrokerDeps {
	/** `<agentsDir()>/<review-id>` */
	dir: string;
	now?: () => number;
	/** After a join is approved (the previous one already left as `replaced`). */
	onApproved: () => Promise<void>;
	onLeft: (why: JoinLeave) => void;
	/** Whether a question waits: a watcher that connects then is answered at once. */
	waiting?: () => Promise<boolean>;
	/**
	 * The review's agent claim, shared with the ACP runner: only its holder
	 * restores, serves or deletes `joined.json`. None: this broker acts as
	 * the holder (tests).
	 */
	claim?: ReviewClaim;
	/** Test only: see joinGraceGate. Default: CRB_JOIN_GRACE_GATE. */
	graceGate?: string;
	/**
	 * When this server started (ms), default the process's start: before
	 * it no session could reach crb, so its silence says nothing.
	 */
	startedAt?: number;
}

type Presence = "listening" | "busy" | "reconnecting" | "away";

interface Pending {
	id: string;
	who: JoinIdentity;
	at: number;
	expiry: ReturnType<typeof setTimeout>;
	waiters: Set<() => void>;
}

interface Joined {
	who: JoinIdentity;
	since: number;
	hash: Buffer;
	/** The session has its token (approved and collected, or restored). */
	collected: boolean;
	/**
	 * Admitted by the reviewer's Spawn (admit): crb's own ACP agent. No
	 * watcher, no absence timers, never in joined.json; its presence is
	 * the runner's (setBusy), and it leaves when its process goes.
	 */
	spawned?: boolean;
	/** Its skills, from the `skills` tool (CAR-251); a new session has none. */
	skills?: SkillList;
	/** It has called `next`: with no list by then, it reports none. */
	nexted?: boolean;
}

/** A spawned agent's request until collected: only its process's secret takes it. */
interface SpawnTicket {
	request: string;
	secret: Buffer;
	/** Never collected within JOIN.expiryMs: the join ends. */
	expiry: ReturnType<typeof setTimeout>;
}

/**
 * A spawned agent replaced by an approved outside join: its token may
 * still `reply` to the thread it held, until its turn ends or `until`.
 */
interface Grace {
	hash: Buffer;
	who: JoinIdentity;
	thread: string;
	until: number;
	timer: ReturnType<typeof setTimeout>;
}

interface Lease {
	deliver: () => void;
	end: (how: "replaced" | "left" | "closed") => void;
	delivered: boolean;
}

/** Identity strings as shown: sanitised, at most this many characters. */
const MAX_IDENTITY = 80;
/** Answered requests remembered for a late `attach({request})`. */
const MAX_FINISHED = 20;
export const JOINED_FILE = "joined.json";
/** The review's ACP spawn flag (an empty file): see JoinBroker.spawned. */
export const ACP_ON_FILE = "acp-on";
const nextUlid = monotonicFactory();

const hashOf = (token: string): Buffer =>
	createHash("sha256").update(token).digest();
/** An identity's text as a join stores it: one line, sanitised, at most MAX_IDENTITY code points. */
export const cleanIdentityText = (s: string): string =>
	oneLine(s, MAX_IDENTITY);
const clean = cleanIdentityText;

/**
 * `who` as every view shows it: one line each, sanitised, at most 80 code
 * points; an empty name falls back to the machine, then "session".
 */
export function cleanIdentity(
	who: JoinIdentity,
	fallback?: string,
): JoinIdentity {
	const harness = who.harness === undefined ? "" : clean(who.harness);
	const machine = clean(who.machine);
	return {
		name:
			clean(who.name) ||
			(fallback === undefined ? "" : clean(fallback)) ||
			machine ||
			"session",
		machine,
		...(harness ? { harness } : {}),
	};
}

export class JoinBroker {
	readonly #deps: JoinBrokerDeps;
	readonly #now: () => number;
	#pending: Pending | null = null;
	/** Approved, its join still being installed: `outcome` waits for it. */
	#approving: Pending | null = null;
	/** Answered, replaced or expired requests → what `outcome` says. */
	readonly #finished = new Map<string, AttachOutcome>();
	/** The same requests → how they were answered (kept after the token is collected). */
	readonly #answers = new Map<string, JoinAnswer>();
	#joined: Joined | null = null;
	#lease: Lease | null = null;
	/** The last lease delivered a question and closed: busy, not reconnecting. */
	#woken = false;
	/**
	 * A `next` since that delivery answered none (the question went):
	 * the delivery no longer counts for toolCalled(). The presence ignores
	 * it, as before.
	 */
	#wokenStale = false;
	#handed: { thread: string; asked: string | undefined } | null = null;
	/**
	 * Restored with a question held or delivered, and not heard from since:
	 * reconnecting, not busy (the session may have died with the last
	 * server), until its first contact or the busy window's end.
	 */
	#unconfirmed = false;
	/**
	 * No watcher: an approved join never collected leaves as `lost` when it
	 * fires (JOIN.expiryMs); a collected one, after JOIN.idleMs with no
	 * contact at all.
	 */
	#absence: ReturnType<typeof setTimeout> | null = null;
	/** Since when no watcher, or the last crb tool call while a question is held (ms): the grace (reconnecting) or busy window runs from it, then away. */
	#absentSince = 0;
	/** When joined.json last got the last contact (ms). */
	#seenWritten = 0;
	readonly #gate: string | undefined;
	#left: (JoinIdentity & { why: JoinLeave; at: number }) | null = null;
	/** The joined session's last tool call or watcher contact (ms). */
	#seen: number | null = null;
	#closed = false;
	/** The spawned agent's request, until its process collects it. */
	#ticket: SpawnTicket | null = null;
	/** The spawned agent is in an ACP turn (the runner says so). */
	#busy = false;
	#turnEnded: (() => void) | null = null;
	#grace: Grace | null = null;

	constructor(deps: JoinBrokerDeps) {
		this.#deps = deps;
		this.#now = deps.now ?? (() => Date.now());
		this.#gate = deps.graceGate ?? joinGraceGate();
	}

	/**
	 * A `joined.json` left by the last server: joined again, reconnecting,
	 * the grace window running (the busy one with a question it held, kept
	 * for its reply). Only on the server that takes the claim.
	 * A join whose token was never collected (its request died with the
	 * last server) or with no contact for JOIN.idleMs is dropped quietly:
	 * the file goes, no `left` (no toast for a session long gone).
	 */
	async restore(): Promise<void> {
		if (this.#joined || this.#closed) return;
		const path = join(this.#deps.dir, JOINED_FILE);
		if (!existsSync(path)) return;
		if (!(await this.#hold())) return;
		// A write killed between its temp file and the rename leaves the
		// temp file: only the claim's holder writes here, so it's stale.
		try {
			for (const name of readdirSync(this.#deps.dir)) {
				if (isAtomicLeftover(name, JOINED_FILE)) {
					rmSync(join(this.#deps.dir, name), { force: true });
				}
			}
		} catch {
			// Nothing to sweep.
		}
		const fail = () => {
			rmSync(path, { force: true });
			void this.#drop();
		};
		if (this.#joined || this.#closed) {
			if (!this.#joined) void this.#drop();
			return;
		}
		let raw: unknown;
		try {
			raw = JSON.parse(readFileSync(path, "utf8"));
		} catch {
			fail();
			return;
		}
		const r = raw as {
			tokenHash?: unknown;
			who?: Partial<JoinIdentity>;
			since?: unknown;
			seen?: unknown;
			collected?: unknown;
			skills?: unknown;
			nexted?: unknown;
			handed?: { thread?: unknown; asked?: unknown } | null;
			woken?: unknown;
		};
		const ok =
			typeof r.tokenHash === "string" &&
			/^[0-9a-f]{64}$/.test(r.tokenHash) &&
			typeof r.who?.name === "string" &&
			typeof r.who.machine === "string" &&
			(r.who.harness === undefined || typeof r.who.harness === "string") &&
			typeof r.since === "string" &&
			!Number.isNaN(Date.parse(r.since));
		if (!ok || !r.who) {
			fail();
			return;
		}
		// Approved, never collected: the request it would be collected with
		// is gone with the last server, so no session can ever use it. (An
		// older file has no flag: written at Approve, taken as collected.)
		if (r.collected === false) {
			fail();
			return;
		}
		// The last contact: written with the join (an older file has none:
		// its last write, the file's mtime).
		let seen = typeof r.seen === "string" ? Date.parse(r.seen) : Number.NaN;
		if (Number.isNaN(seen)) {
			try {
				seen = statSync(path).mtimeMs;
			} catch {
				seen = this.#now();
			}
		}
		seen = Math.min(seen, this.#now());
		// No contact for JOIN.idleMs: the join ended while no server ran.
		if (this.#now() - seen >= JOIN.idleMs) {
			fail();
			return;
		}
		this.#joined = {
			who: cleanIdentity(r.who as JoinIdentity),
			since: Date.parse(r.since as string),
			hash: Buffer.from(r.tokenHash as string, "hex"),
			collected: true,
			// Cleaned again as the skills tool cleans them (the file is ours,
			// but a hand edit or an older crb's must not reach the picker raw).
			...(Array.isArray(r.skills) ? { skills: skillList(r.skills) } : {}),
			...(r.nexted === true ? { nexted: true } : {}),
		};
		this.#seen = seen;
		this.#seenWritten = seen;
		this.#arm();
		// The question it held (CAR-578): it may still be answering, its
		// watcher closed meanwhile, so only its next call says it's there.
		const { thread, asked } = r.handed ?? {};
		if (typeof thread === "string") {
			this.#handed = {
				thread,
				asked: typeof asked === "string" ? asked : undefined,
			};
		}
		this.#woken = r.woken === true;
		this.#unconfirmed = this.#handed !== null || this.#woken;
		// Absent since its last contact, not since this restore: a session
		// long away (an evicted review reopened) shows away at once. But
		// never since before this server started: no watcher could reach it
		// then, so after a restart it is reconnecting, however long crb was
		// down (CAR-578).
		const started = this.#deps.startedAt ?? PROCESS_START;
		this.#absentSince = Math.min(Math.max(seen, started), this.#now());
	}

	/** A session asks to join; replaces any pending request. */
	request(who: JoinIdentity): { request: string } {
		if (this.#pending) this.#finish(this.#pending, { state: "expired" });
		const id = nextUlid().toLowerCase();
		const pending: Pending = {
			id,
			who: cleanIdentity(who),
			at: this.#now(),
			waiters: new Set(),
			expiry: setTimeout(() => {
				if (this.#pending === pending) {
					this.#finish(pending, { state: "expired" });
				}
			}, JOIN.expiryMs),
		};
		this.#pending = pending;
		return { request: id };
	}

	/**
	 * The reviewer's Spawn admits crb's own agent: an already-approved
	 * request (no Approve bar, never `joinRequest`), collected once, and
	 * only with `secret` (its process's, from session/new). A joined
	 * session in place leaves first (`replaced`); a pending request stays.
	 * Nothing is written to joined.json. Uncollected after JOIN.expiryMs,
	 * the join ends (`lost`).
	 */
	admit(
		who: JoinIdentity,
		secret: string,
		/** A spawned agent's name when its own cleans to nothing: its command's. */
		fallback?: string,
	): { request: string } {
		if (this.#joined) this.#end("replaced", { keepClaim: true });
		const id = nextUlid().toLowerCase();
		const token = randomBytes(32).toString("base64url");
		const joined: Joined = {
			who: cleanIdentity(who, fallback),
			since: this.#now(),
			hash: hashOf(token),
			collected: false,
			spawned: true,
		};
		this.#joined = joined;
		this.#seen = null;
		this.#woken = false;
		this.#busy = false;
		this.#remember(id, { state: "approved", token });
		this.#ticket = {
			request: id,
			secret: hashOf(secret),
			expiry: setTimeout(() => {
				if (this.#joined === joined && !joined.collected) this.leave("lost");
			}, JOIN.expiryMs),
		};
		// Never what keeps the process alive.
		this.#ticket.expiry.unref?.();
		return { request: id };
	}

	/** The joined session was admitted by Spawn (crb's own ACP agent). */
	isSpawned(): boolean {
		return this.#joined?.spawned === true;
	}

	/** A session is joined and has collected its token (attached). */
	attached(): boolean {
		return this.#joined?.collected === true;
	}

	/** The spawned agent's ACP turn started (true) or ended (false): its presence. */
	setBusy(busy: boolean): void {
		const was = this.#busy;
		this.#busy = busy;
		if (was && !busy) this.#turnEnded?.();
	}

	/** The spawned agent is in an ACP turn. */
	inTurn(): boolean {
		return this.isSpawned() && this.#busy;
	}

	/** Called when a spawned agent's turn ends (the host's page-idle timer). */
	onTurnEnd(fn: () => void): void {
		this.#turnEnded = fn;
	}

	/** The spawned agent's process exited or was stopped: it leaves, no timers. */
	spawnedGone(why: JoinLeave): void {
		if (this.isSpawned()) this.leave(why);
	}

	/**
	 * The thread a hand-out ended on without a reply (cancelled, failed: it
	 * waits again), or whose question is over (answered, closed). The wake
	 * for it goes too. Restored and not heard from yet, the session's
	 * window goes on (from its last contact or crb's start), as if it had
	 * held nothing; else it starts again.
	 */
	release(thread: string): void {
		if (this.#handed?.thread !== thread) return;
		const restored = this.#unconfirmed;
		this.#handed = null;
		this.#woken = false;
		this.#unconfirmed = false;
		const j = this.#joined;
		// No contact of the session's: its last one stays.
		if (j && !j.spawned && !this.#closed) {
			this.#save(j, this.#seen ?? j.since);
		}
		if (!restored) this.#arm();
	}

	/**
	 * Set while a spawned agent replaced by an approved join may still
	 * reply to the thread it held (JOIN.acpStopMs, or until its turn ends).
	 */
	replaceGrace(): { thread: string; until: number; who: JoinIdentity } | null {
		const g = this.#grace;
		if (!g || this.#now() > g.until) return null;
		return { thread: g.thread, until: g.until, who: { ...g.who } };
	}

	/** Whether `token` is the replaced spawned agent's, replying to its thread in grace (constant time). */
	graceAllows(token: string, thread?: string): boolean {
		const g = this.#grace;
		if (!g || typeof token !== "string" || !token) return false;
		if (this.#now() > g.until) return false;
		if (!timingSafeEqual(hashOf(token), g.hash)) return false;
		return thread === undefined || thread === g.thread;
	}

	/** The replaced agent's turn ended (or it replied): its grace is over. */
	endGrace(): void {
		if (this.#grace) clearTimeout(this.#grace.timer);
		this.#grace = null;
	}

	/**
	 * What became of `request`, waiting up to `waitMs` for an answer. The
	 * token is handed out once: a later call says `expired`. A spawned
	 * agent's request is collected only with its `secret`; without it, it
	 * is `expired` like an unknown one.
	 */
	outcome(
		request: string,
		waitMs: number,
		secret?: string,
	): Promise<AttachOutcome> {
		const ticket = this.#ticket;
		if (ticket?.request === request) {
			const ok =
				typeof secret === "string" &&
				secret !== "" &&
				timingSafeEqual(hashOf(secret), ticket.secret);
			if (!ok) return Promise.resolve({ state: "expired" });
			clearTimeout(ticket.expiry);
			this.#ticket = null;
			return Promise.resolve(this.#collect(request));
		}
		const pending =
			this.#pending?.id === request
				? this.#pending
				: this.#approving?.id === request
					? this.#approving
					: null;
		if (pending && waitMs > 0) {
			return new Promise((resolve) => {
				const done = () => {
					clearTimeout(timer);
					pending.waiters.delete(done);
					resolve(this.#collect(request));
				};
				const timer = setTimeout(done, waitMs);
				pending.waiters.add(done);
			});
		}
		return Promise.resolve(this.#collect(request));
	}

	/**
	 * How `request` gets answered, for the approval wait: resolves once the
	 * reviewer approves or denies it, or it expires (also when the review
	 * closes). Never collects, never carries the token. Null for a request
	 * this broker doesn't know (never asked here, or long forgotten).
	 * `cancel()` when the waiter goes.
	 */
	answerOf(
		request: string,
	): { answer: Promise<JoinAnswer>; cancel(): void } | null {
		const pending =
			this.#pending?.id === request
				? this.#pending
				: this.#approving?.id === request
					? this.#approving
					: null;
		const now = (): JoinAnswer => this.#answers.get(request) ?? "expired";
		if (!pending) {
			if (!this.#answers.has(request)) return null;
			return { answer: Promise.resolve(now()), cancel: () => {} };
		}
		let done!: () => void;
		const answer = new Promise<JoinAnswer>((resolve) => {
			done = () => {
				pending.waiters.delete(done);
				resolve(now());
			};
			pending.waiters.add(done);
		});
		return { answer, cancel: () => pending.waiters.delete(done) };
	}

	/** The reviewer's Approve or Deny; only the pending request's first answer counts. */
	async answer(request: string, approve: boolean): Promise<void> {
		const pending = this.#pending;
		if (!pending || pending.id !== request || this.#closed) {
			throw new StaleJoinRequestError(request);
		}
		// Taken before any await: a second answer, from any tab, is stale.
		this.#pending = null;
		clearTimeout(pending.expiry);
		if (!approve) {
			this.#finish(pending, { state: "denied" });
			return;
		}
		this.#approving = pending;
		let installed: Joined | null = null;
		let token: string;
		try {
			const claim = await this.#take();
			if (!claim.ok) throw new JoinElsewhereError(claim.holder);
			if (this.#closed) throw new StaleJoinRequestError(request);
			const was = this.#joined;
			const handed = this.#handed;
			if (was?.spawned && handed) {
				// The spawned agent may land the answer it is on (acpStopMs).
				this.endGrace();
				this.#grace = {
					hash: was.hash,
					who: was.who,
					thread: handed.thread,
					until: this.#now() + JOIN.acpStopMs,
					timer: setTimeout(() => this.endGrace(), JOIN.acpStopMs),
				};
				this.#grace.timer.unref?.();
			}
			this.#end("replaced", { keepClaim: true });
			// The spawn flag cleared first: a crash between the two files
			// never leaves a restored join beside a running ACP buddy.
			await this.setSpawned(false);
			token = randomBytes(32).toString("base64url");
			const joined: Joined = {
				who: pending.who,
				since: this.#now(),
				hash: hashOf(token),
				collected: false,
			};
			installed = joined;
			this.#joined = joined;
			this.#seen = null;
			this.#woken = false;
			mkdirSync(this.#deps.dir, { recursive: true });
			this.#writeJoined(joined, joined.since);
		} catch (error) {
			// Nothing half-installed: the request ends, no join, the claim
			// goes back (the spawn flag may be cleared: Spawn sets it again).
			this.#finish(pending, { state: "expired" });
			if (installed && this.#joined === installed) {
				this.#joined = null;
				this.#disarm();
				rmSync(join(this.#deps.dir, JOINED_FILE), { force: true });
			}
			if (!this.#joined) void this.#drop();
			throw error;
		}
		this.#arm();
		try {
			await this.#deps.onApproved();
		} catch (error) {
			// The join took effect: the reviewer's Approve isn't an error.
			console.warn(`crb: after a join: ${(error as Error).message}`);
		}
		this.#finish(pending, { state: "approved", token });
	}

	/**
	 * Whether this server may take a join for the review (holds or can take
	 * the claim); `attach` answers `elsewhere` with the holder otherwise.
	 */
	async claimCheck(): Promise<{ ok: true } | { ok: false; holder: Holder }> {
		const taken = await this.#take();
		if (!taken.ok) return taken;
		if (!this.#joined && !this.#approving) await this.#drop();
		return { ok: true };
	}

	/**
	 * Joined, asked to join or watched: the review is in use (no idle
	 * eviction). A session away with nothing handed out isn't: the review
	 * may close, and its joined.json brings the join back on the next open
	 * (its watcher's or a tool call's, or the page's).
	 */
	active(): boolean {
		const j = this.#joined;
		const resting =
			j !== null &&
			!j.spawned &&
			this.#lease === null &&
			this.#handed === null &&
			this.#presence() === "away";
		return (
			(j !== null && !resting) ||
			this.#pending !== null ||
			this.#approving !== null ||
			this.#lease !== null
		);
	}

	isJoined(): boolean {
		return this.#joined !== null;
	}

	/** Whether `token` is the joined session's (constant time). */
	check(token: string): boolean {
		const j = this.#joined;
		if (!j || typeof token !== "string" || !token) return false;
		const ok = timingSafeEqual(hashOf(token), j.hash);
		// Every tool call and the watcher check the token: the session is seen.
		if (ok) this.#contact(false);
		return ok;
	}

	/**
	 * When the joined session was last heard from (ms): its last tool call
	 * or watcher contact, now while its watcher is connected. Null with no
	 * session joined, or one restored and not heard from yet.
	 */
	seen(): number | null {
		if (!this.#joined) return null;
		if (this.#lease) return this.#now();
		return this.#seen;
	}

	/** The joined session's skills (the `skills` tool): replaces its last list. */
	setSkills(list: SkillList): void {
		if (!this.#joined) return;
		this.#joined.skills = list;
		this.#contact(true);
	}

	/** The joined session called `next`: it says it's ready (skills). */
	nexted(): void {
		const j = this.#joined;
		if (!j || j.nexted) return;
		j.nexted = true;
		this.#contact(true);
	}

	/**
	 * The joined session's skills (CAR-251): its list; pending until its
	 * first `next`, then unreported. Undefined with no session joined.
	 */
	skills(): AgentSkills | undefined {
		const j = this.#joined;
		if (!j) return undefined;
		if (j.skills) return { state: "listed", ...j.skills };
		return j.nexted ? { state: "unreported" } : { state: "pending" };
	}

	/** `thread` was handed to the session by `next` (presence busy). */
	handOut(thread: string, asked: string | undefined): void {
		if (!this.#joined) return;
		this.#handed = { thread, asked };
		this.#contact(true);
		this.#arm();
	}

	/**
	 * The joined session called a crb tool: with a question handed out, or
	 * delivered and not since answered "none" by `next`, and no watcher,
	 * the busy window starts again. With nothing held it changes nothing
	 * (the reconnecting grace keeps running).
	 */
	toolCalled(): void {
		const j = this.#joined;
		if (!j || j.spawned || this.#closed || this.#lease) return;
		if (!this.#handed && !(this.#woken && !this.#wokenStale)) return;
		this.#arm();
	}

	/** The session's `next` found no question: a delivery before it is stale for toolCalled(). */
	nextFoundNone(): void {
		if (!this.#woken || this.#wokenStale) return;
		this.#wokenStale = true;
		this.#contact(true);
	}

	handedOut(): { thread: string; asked: string | undefined } | null {
		return this.#handed ? { ...this.#handed } : null;
	}

	/** The session replied to `thread`: its hand-out ends. */
	replied(thread: string): void {
		if (this.#handed?.thread !== thread) return;
		this.#handed = null;
		this.#woken = false;
		this.#contact(true);
		this.#arm();
	}

	/** Opens the watcher lease for `token`; null for a bad token. A newer lease replaces an open one. */
	watcher(token: string): WatchLease | null {
		// A spawned agent is woken over ACP, never through a watcher.
		if (this.#closed || this.isSpawned() || !this.check(token)) return null;
		const joined = this.#joined as Joined;
		if (!joined.collected) {
			joined.collected = true;
			this.#contact(true);
		}
		this.#lease?.end("replaced");
		let deliver!: () => void;
		let end!: (how: "replaced" | "left" | "closed") => void;
		const delivered = new Promise<void>((r) => {
			deliver = r;
		});
		const ended = new Promise<"replaced" | "left" | "closed">((r) => {
			end = r;
		});
		const lease: Lease = {
			delivered: false,
			deliver: () => {
				if (lease.delivered || this.#lease !== lease) return;
				lease.delivered = true;
				deliver();
			},
			end: (how) => {
				if (this.#lease === lease) this.#lease = null;
				end(how);
			},
		};
		this.#lease = lease;
		if (this.#woken) {
			this.#woken = false;
			this.#contact(true);
		}
		this.#arm();
		void this.#deps
			.waiting?.()
			.then((w) => {
				if (w) lease.deliver();
			})
			.catch(() => {});
		return {
			deliver: delivered,
			ended,
			alive: () => {
				if (this.#lease === lease) this.#contact(false);
			},
			close: () => {
				if (this.#lease !== lease) return;
				this.#lease = null;
				if (lease.delivered) {
					this.#woken = true;
					this.#wokenStale = false;
				}
				this.#contact(true);
				this.#arm();
			},
		};
	}

	/** A human asked: the open watcher, if any, wakes the session. */
	wake(): void {
		this.#lease?.deliver();
	}

	/** Ends the attachment: token revoked, watcher ended, hand-out cleared, joined.json gone, `left` recorded. */
	leave(why: JoinLeave): void {
		this.#end(why, { keepClaim: false });
	}

	#end(why: JoinLeave, opts: { keepClaim: boolean }): void {
		const j = this.#joined;
		if (!j) return;
		this.#joined = null;
		this.#handed = null;
		this.#unconfirmed = false;
		this.#seen = null;
		this.#woken = false;
		this.#busy = false;
		this.#disarm();
		this.#lease?.end("left");
		const ticket = this.#ticket;
		if (ticket) {
			clearTimeout(ticket.expiry);
			this.#ticket = null;
			this.#remember(ticket.request, { state: "expired" });
		}
		// A spawned join never wrote it (a joined session's may be there).
		if (!j.spawned) rmSync(join(this.#deps.dir, JOINED_FILE), { force: true });
		// A spawned agent's end isn't a session leaving (no toast).
		if (!j.spawned) this.#left = { ...j.who, why, at: this.#now() };
		// A spawned agent's claim is its runner's.
		if (!opts.keepClaim && !j.spawned) void this.#drop();
		this.#deps.onLeft(why);
	}

	view(): Pick<AgentStatus, "via" | "joined" | "joinRequest" | "left"> & {
		presence?: Presence;
	} {
		const j = this.#joined;
		const p = this.#pending;
		const l = this.#left;
		const iso = (ms: number) => new Date(ms).toISOString();
		return {
			...(j
				? {
						via: j.spawned ? ("acp" as const) : ("mcp" as const),
						joined: { ...j.who, since: iso(j.since) },
						presence: this.#presence(),
					}
				: {}),
			...(p ? { joinRequest: { ...p.who, id: p.id, at: iso(p.at) } } : {}),
			...(l ? { left: { ...l, at: iso(l.at) } } : {}),
		};
	}

	/**
	 * The review's ACP spawn flag: set by the reviewer's Spawn (Start),
	 * cleared by Detach and by an approved join. The ACP buddy runs only
	 * while it is set. Read from the file each time: another server may
	 * have set or cleared it.
	 */
	spawned(): boolean {
		return existsSync(join(this.#deps.dir, ACP_ON_FILE));
	}

	/**
	 * When the spawn flag was set (ms): the time written in the file, else
	 * its mtime (a hand-made or empty file). Null when it isn't set.
	 */
	spawnedAt(): number | null {
		const path = join(this.#deps.dir, ACP_ON_FILE);
		try {
			const at = Date.parse(readFileSync(path, "utf8").trim());
			return Number.isNaN(at) ? statSync(path).mtimeMs : at;
		} catch {
			return null;
		}
	}

	/** Sets (keeping the time of a flag already set) or clears the spawn flag. */
	async setSpawned(on: boolean): Promise<void> {
		const path = join(this.#deps.dir, ACP_ON_FILE);
		if (on) {
			if (this.spawnedAt() !== null) return;
			mkdirSync(this.#deps.dir, { recursive: true });
			writeFileSync(path, new Date(this.#now()).toISOString());
		} else {
			rmSync(path, { force: true });
		}
	}

	/**
	 * The review's session closes (eviction, shutdown): timers stop and
	 * an open watcher is dropped, but joined.json stays for the next one.
	 */
	close(): void {
		this.#closed = true;
		this.#disarm();
		if (this.#ticket) clearTimeout(this.#ticket.expiry);
		this.endGrace();
		this.#lease?.end("closed");
		const p = this.#pending;
		if (p) this.#finish(p, { state: "expired" });
		// joined.json stays; the next holder restores it.
		void this.#drop();
	}

	async #take(): Promise<{ ok: true } | { ok: false; holder: Holder }> {
		const claim = this.#deps.claim;
		if (!claim) return { ok: true };
		const r = await claim.hold("join");
		return r.ok ? { ok: true } : { ok: false, holder: r.holder };
	}

	async #hold(): Promise<boolean> {
		return (await this.#take()).ok;
	}

	async #drop(): Promise<void> {
		await this.#deps.claim?.drop("join").catch(() => {});
	}

	/**
	 * A joined session with no watcher: reconnecting for JOIN.graceMs (or
	 * busy for JOIN.busyMs with a question handed out or delivered; after a
	 * restart, reconnecting until it is heard from), then away until it
	 * reconnects (its token still good) or JOIN.idleMs ends it.
	 */
	#presence(): Presence {
		if (this.#joined?.spawned) {
			return this.#handed || this.#busy ? "busy" : "listening";
		}
		if (this.#lease) return this.#handed ? "busy" : "listening";
		const absent = this.#now() - this.#absentSince;
		if (this.#unconfirmed) {
			const over = this.#gate ? existsSync(this.#gate) : absent >= JOIN.busyMs;
			return over ? "away" : "reconnecting";
		}
		if (this.#handed || this.#woken) {
			return absent < JOIN.busyMs ? "busy" : "away";
		}
		// Approved, not collected yet: the session is on its way.
		if (!this.#joined?.collected) return "reconnecting";
		const gate = this.#gate;
		// Test only: the window ends on the test's cue, not the clock.
		if (gate) return existsSync(gate) ? "away" : "reconnecting";
		return absent < JOIN.graceMs ? "reconnecting" : "away";
	}

	/** The session was heard from: its last contact, written to joined.json at most once a minute (always with `force`). */
	#contact(force: boolean): void {
		const j = this.#joined;
		if (!j) return;
		const now = this.#now();
		this.#seen = now;
		if (this.#unconfirmed) {
			// Heard from since the restart: its busy window runs from here.
			this.#unconfirmed = false;
			this.#absentSince = now;
		}
		if (j.spawned || this.#closed) return;
		if (!force && now - this.#seenWritten < SEEN_WRITE_MS) return;
		this.#save(j, now);
	}

	/** #writeJoined, a failure only logged: the join goes on in memory. */
	#save(j: Joined, seen: number): void {
		try {
			this.#writeJoined(j, seen);
		} catch (error) {
			console.warn(`crb: joined.json: ${(error as Error).message}`);
		}
	}

	/**
	 * joined.json, atomically (a temp file, then a rename, retried while
	 * Windows has the file busy): a crash mid-write leaves the last whole
	 * file, never a torn one restore would drop.
	 */
	#writeJoined(j: Joined, seen: number): void {
		const path = join(this.#deps.dir, JOINED_FILE);
		writeFileAtomicSync(
			path,
			JSON.stringify({
				tokenHash: j.hash.toString("hex"),
				who: j.who,
				since: new Date(j.since).toISOString(),
				seen: new Date(seen).toISOString(),
				collected: j.collected,
				// Kept across a restart or an away review's eviction (S5):
				// the skill picker's list, and whether `next` was called.
				...(j.skills ? { skills: j.skills.skills } : {}),
				...(j.nexted ? { nexted: true } : {}),
				// What it holds, so a restart mid-answer finds it answering,
				// not away, and takes its reply (CAR-578).
				...(this.#handed ? { handed: this.#handed } : {}),
				...(this.#woken && !this.#wokenStale ? { woken: true } : {}),
			}),
		);
		this.#seenWritten = seen;
	}

	/**
	 * (Re)starts the absence window (reconnecting or busy, then away) and
	 * its one timer: an approved join never collected leaves as `lost`
	 * after JOIN.expiryMs; a collected one only after JOIN.idleMs with no
	 * contact at all (a watcher, a tool call). A watcher open: none.
	 */
	#arm(): void {
		this.#disarm();
		const j = this.#joined;
		// A spawned agent's presence is its process: no absence timers.
		if (!j || j.spawned || this.#closed || this.#lease) return;
		this.#absentSince = this.#now();
		const lost = () => {
			this.#absence = null;
			if (this.#joined === j) this.leave("lost");
		};
		if (!j.collected) {
			this.#absence = setTimeout(lost, JOIN.expiryMs);
			// Never what keeps the process alive (joined.json outlives it).
			this.#absence.unref?.();
			return;
		}
		const idle = () => {
			this.#absence = null;
			if (this.#joined !== j || this.#lease) return;
			const left =
				(this.#seen ?? this.#absentSince) + JOIN.idleMs - this.#now();
			if (left <= 0) lost();
			// A tool call since: the rest of the window from it.
			else this.#absence = setTimeout(idle, left);
		};
		const from = this.#seen ?? this.#absentSince;
		this.#absence = setTimeout(
			idle,
			Math.max(0, from + JOIN.idleMs - this.#absentSince),
		);
		// Never what keeps the process alive.
		this.#absence.unref?.();
	}

	#disarm(): void {
		if (this.#absence) clearTimeout(this.#absence);
		this.#absence = null;
	}

	#finish(pending: Pending, outcome: AttachOutcome): void {
		clearTimeout(pending.expiry);
		if (this.#pending === pending) this.#pending = null;
		if (this.#approving === pending) this.#approving = null;
		this.#remember(pending.id, outcome);
		for (const w of [...pending.waiters]) w();
	}

	#remember(request: string, outcome: AttachOutcome): void {
		this.#finished.delete(request);
		this.#finished.set(request, outcome);
		while (this.#finished.size > MAX_FINISHED) {
			const oldest = this.#finished.keys().next().value as string;
			this.#finished.delete(oldest);
		}
		if (outcome.state === "pending") return;
		this.#answers.delete(request);
		this.#answers.set(request, outcome.state);
		while (this.#answers.size > MAX_FINISHED) {
			const oldest = this.#answers.keys().next().value as string;
			this.#answers.delete(oldest);
		}
	}

	/** The outcome now; an approved one's token goes out once. */
	#collect(request: string): AttachOutcome {
		if (this.#pending?.id === request || this.#approving?.id === request) {
			return { state: "pending", request };
		}
		const o = this.#finished.get(request);
		if (!o) return { state: "expired" };
		if (o.state === "approved") {
			this.#finished.set(request, { state: "expired" });
			const j = this.#joined;
			if (j && timingSafeEqual(hashOf(o.token), j.hash)) {
				j.collected = true;
				// The approved attach collected: a tool call, and joined.json
				// says so (a restart before it drops the join: S1).
				this.#contact(true);
				this.#arm();
			} else {
				return { state: "expired" };
			}
		}
		return o;
	}
}
