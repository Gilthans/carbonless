/**
 * The queue of analyses (CAR-604, spec "Home" and "The automatic queue"):
 * what Home's Analyze adds, and the setting's automatic runs. One PR at a
 * time, for every crb server on the same cache (a claim file, as a review's
 * agent has: agent/claim.ts). It is in memory: what was asked is in the
 * refs, what waits is lost with the server.
 *
 * Nothing holds it up for good. A run ends when the analysis is stored, when
 * the agent's turn ends or the agent goes, at once where nobody is there to
 * answer, and in any case after `runLimitMs`. A server that died with the
 * claim is recognized by its pid, or by a claim it no longer touches. One
 * that finds its claim taken ends the run it is on, already paid for, and
 * takes the claim again before the next.
 */
import type { ClaimResult, Holder } from "../agent/claim.js";
import { takeClaim } from "../agent/claim.js";
import { oneError } from "../oneError.js";
import type { QueueState } from "./runState.js";

export type { QueueState } from "./runState.js";

export interface QueuedPr {
	owner: string;
	repo: string;
	number: number;
}

export interface AddOptions {
	/** The reviewer, or their setting. */
	by: "human" | "auto";
	/** The agent this run starts ends once the analysis is stored (decision 12, call 26). */
	endAfter: boolean;
	/** Before those that wait. */
	front?: boolean;
}

/**
 * Who answers the question asked: an agent (started here, or there already),
 * nobody for now (none configured, the reviewer's own session is away, or
 * another server holds the review's agent), or `done`: nothing was asked, the
 * version is analyzed already.
 */
export type Answerer = "started" | "there" | "nobody" | "done";

/**
 * What became of the question: `out`, the agent is on it (or starting);
 * `stored`, the analysis is, and the agent still writes its answer;
 * `answered`, both; `over`, the turn ended without one, or the agent went.
 */
export type Look = "out" | "stored" | "answered" | "over";

/** A PR's review, open, as a run drives it (queueReview.ts). */
export interface QueuedReview {
	/** Asks for the analysis, and starts the agent where there is none; neither once `signal` aborts. */
	ask(by: AddOptions["by"], signal: AbortSignal): Promise<Answerer>;
	look(): Promise<Look>;
	/** Ends the agent `ask` started, unless the reviewer is there or wrote since. */
	leave(): Promise<void>;
}

export interface TriageQueueDeps {
	/** The machine-wide claim's directory. */
	dir: string;
	self: () => Holder;
	/** Opens a PR's review, or rejects with why it can't be analyzed; null: there is nothing to do for it any more. */
	open: (pr: QueuedPr, by: AddOptions["by"]) => Promise<QueuedReview | null>;
	/** How often a run looks, and a server that waits for the claim tries. */
	pollMs?: number;
	/** How often the claim is touched. */
	touchMs?: number;
	/** How long a claim stays untouched, watched from here, before it is a dead server's. */
	staleMs?: number;
	/** How long the agent may take to end its answer once the analysis is stored. */
	graceMs?: number;
	/** The longest a run takes, from its opening. */
	runLimitMs?: number;
}

const POLL_MS = 2_000;
const TOUCH_MS = 30_000;
/** A claim untouched this long is a dead server's: ten touches missed. */
const STALE_MS = 10 * TOUCH_MS;
const GRACE_MS = 2 * 60_000;
/** Past an agent's own limit for a turn (AGENT_TURN_MS), which its calls to crb extend. */
const RUN_LIMIT_MS = 45 * 60_000;
/** Looks that fail one after another before a run is given up. */
const MAX_FAILED_LOOKS = 5;
/** Failures kept: a page that shows more PRs than this forgets the oldest. */
const MAX_FAILURES = 200;

interface Job extends AddOptions {
	key: string;
	pr: QueuedPr;
}

/** A PR's name in the queue, and in Home's slots. */
export const queueKey = (pr: QueuedPr): string =>
	`${pr.owner}/${pr.repo}#${pr.number}`.toLowerCase();

class OverLimitError extends Error {}

export class TriageQueue {
	readonly #deps: Required<TriageQueueDeps>;
	#jobs: Job[] = [];
	/** The run under way; `shown` until its analysis is stored. */
	#current: { key: string; shown: boolean } | null = null;
	readonly #failures = new Map<string, QueueState & { state: "failed" }>();
	#pump: Promise<void> | null = null;
	/** Who holds the claim while this server waits for it. */
	#holder: Holder | null = null;
	/** Ends what is under way: a close, or a reset. */
	#stop = new AbortController();
	#closed = false;

	constructor(deps: TriageQueueDeps) {
		this.#deps = {
			pollMs: POLL_MS,
			touchMs: TOUCH_MS,
			staleMs: STALE_MS,
			graceMs: GRACE_MS,
			runLimitMs: RUN_LIMIT_MS,
			...deps,
		};
	}

	/**
	 * Adds a PR; one that waits or runs already stays as it is, but one the
	 * setting queued is a person's once they ask. One whose run is over, its
	 * agent only being let go, is queued behind that. The setting's wait
	 * behind every person's.
	 */
	add(pr: QueuedPr, options: AddOptions): void {
		const key = queueKey(pr);
		if (this.#closed || this.#running(key)) return;
		const waits = this.#jobs.find((j) => j.key === key);
		if (waits && (waits.by === "human" || options.by === "auto")) return;
		this.#jobs = this.#jobs.filter((j) => j !== waits);
		this.#failures.delete(key);
		const job = { key, pr, ...options };
		const autos = this.#jobs.findIndex((j) => j.by === "auto");
		if (options.front) this.#jobs.unshift(job);
		else if (options.by === "auto" || autos < 0) this.#jobs.push(job);
		else this.#jobs.splice(autos, 0, job);
		this.#start();
	}

	/** Drops the setting's PRs that wait, but those `keep` names; a person's stay, and so does the run under way. */
	dropAuto(keep: (key: string) => boolean = () => false): void {
		this.#jobs = this.#jobs.filter((j) => j.by !== "auto" || keep(j.key));
	}

	/** What there is to say of a PR beside what its refs do; null: nothing. */
	stateOf(key: string): QueueState | null {
		if (this.#running(key)) return { state: "running" };
		if (this.#jobs.some((j) => j.key === key)) return { state: "queued" };
		return this.#failures.get(key) ?? null;
	}

	#running(key: string): boolean {
		return this.#current?.key === key && this.#current.shown;
	}

	/** Nothing waits and nothing runs. */
	idle(): boolean {
		return this.#jobs.length === 0 && this.#pump === null;
	}

	/** The server whose run this one waits for; null when it doesn't. */
	waitingFor(): Holder | null {
		return this.#holder;
	}

	/** Forgets everything, as a new process (the test hook's reset). */
	reset(): void {
		this.#jobs = [];
		this.#failures.clear();
		this.#current = null;
		this.#stop.abort();
		this.#stop = new AbortController();
	}

	/** Ends: nothing more is opened. An agent under way is its review's to close. */
	async close(): Promise<void> {
		this.#closed = true;
		this.reset();
		await this.#pump;
	}

	#start(): void {
		this.#pump ??= this.#work().finally(() => {
			this.#pump = null;
			// Added as it ended.
			if (this.#jobs.length > 0) this.#start();
		});
	}

	async #work(): Promise<void> {
		while (this.#jobs.length > 0) {
			const { signal } = this.#stop;
			const claim = await this.#claim();
			if (!claim.ok) {
				this.#holder = claim.holder;
				await sleep(this.#deps.pollMs, signal);
				this.#holder = null;
				continue;
			}
			let released = false;
			const touch = setInterval(async () => {
				// One still on its way as the claim is let go finds none.
				if ((await claim.touch?.()) !== false || released) return;
				clearInterval(touch);
				console.warn("crb: another server took the analyses' claim over");
			}, this.#deps.touchMs);
			touch.unref();
			try {
				// Taken only now: a press may have changed what comes first.
				const job = this.#jobs.shift();
				if (job) await this.#run(job, signal);
			} finally {
				clearInterval(touch);
				released = true;
				await claim.release();
			}
		}
	}

	async #claim(): Promise<ClaimResult> {
		try {
			return await takeClaim(this.#deps.dir, this.#deps.self(), {
				staleMs: this.#deps.staleMs,
			});
		} catch (error) {
			// No place to keep it: better two at once than none ever.
			console.warn(
				`crb: the analyses' claim can't be kept: ${oneError(error)}`,
			);
			return { ok: true, release: async () => {} };
		}
	}

	async #run(job: Job, stop: AbortSignal): Promise<void> {
		const run = { key: job.key, shown: true };
		this.#current = run;
		const { open, runLimitMs } = this.#deps;
		// Once over, whatever still runs of it does nothing more. Should the
		// limit pass in the very moment an agent is started, that one ends by the
		// page rule, as any agent whose review no page shows (AgentHost).
		const over = new AbortController();
		const signal = AbortSignal.any([stop, over.signal]);
		const limit = setTimeout(
			() => over.abort(new OverLimitError("It took too long to start")),
			runLimitMs,
		);
		limit.unref();
		let review: QueuedReview | null = null;
		let asked = false;
		let answered = false;
		try {
			review = await until(open(job.pr, job.by), signal);
			if (!review) return;
			const who = await until(review.ask(job.by, signal), signal);
			asked = true;
			answered = who === "started" || who === "there";
			if (!answered) return;
			await this.#wait(job, review, run, signal);
		} catch (error) {
			if (stop.aborted) return;
			if (!asked) this.#failed(job.key, error);
			else if (!(error instanceof OverLimitError)) {
				console.warn(
					`crb: the analysis of ${job.key} was left: ${oneError(error)}`,
				);
			}
		} finally {
			clearTimeout(limit);
			over.abort();
			if (review && job.endAfter && answered && !stop.aborted) {
				await this.#leave(job.key, review, stop);
			}
			if (this.#current === run) this.#current = null;
		}
	}

	/** Until the run is done with the agent. */
	async #wait(
		job: Job,
		review: QueuedReview,
		run: { shown: boolean },
		signal: AbortSignal,
	): Promise<void> {
		let failed = 0;
		let storedAt: number | null = null;
		for (;;) {
			await sleep(this.#deps.pollMs, signal);
			signal.throwIfAborted();
			let look: Look;
			try {
				look = await until(review.look(), signal);
				failed = 0;
			} catch (error) {
				if (signal.aborted || ++failed >= MAX_FAILED_LOOKS) throw error;
				continue;
			}
			if (look === "out") continue;
			// The refs say the rest.
			run.shown = false;
			if (look !== "stored" || !job.endAfter) return;
			storedAt ??= performance.now();
			if (performance.now() - storedAt >= this.#deps.graceMs) return;
		}
	}

	/** Never longer than the grace: an agent that won't go holds nobody up. */
	async #leave(
		key: string,
		review: QueuedReview,
		stop: AbortSignal,
	): Promise<void> {
		const late = AbortSignal.timeout(this.#deps.graceMs);
		try {
			await until(review.leave(), AbortSignal.any([stop, late]));
		} catch (error) {
			if (stop.aborted) return;
			console.warn(`crb: the agent of ${key} wasn't ended: ${oneError(error)}`);
		}
	}

	#failed(key: string, error: unknown): void {
		this.#failures.set(key, {
			state: "failed",
			error: oneError(error) || "It couldn't be analyzed",
			at: Date.now(),
		});
		for (const old of this.#failures.keys()) {
			if (this.#failures.size <= MAX_FAILURES) break;
			this.#failures.delete(old);
		}
	}
}

/** `work`'s end, or the signal's abort: the work goes on, unheard. */
function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const aborted = () => reject(signal.reason);
		if (signal.aborted) aborted();
		signal.addEventListener("abort", aborted, { once: true });
		work.then(resolve, reject).finally(() => {
			signal.removeEventListener("abort", aborted);
		});
	});
}

/** `ms`, or less when the signal aborts. Never what keeps crb running. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) return resolve();
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		timer.unref();
		signal.addEventListener("abort", done);
	});
}
