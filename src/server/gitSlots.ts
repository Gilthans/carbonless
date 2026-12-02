import { cpus } from "node:os";

/**
 * How many git processes crb runs at once (CAR-368), and in what order the
 * rest start. On Windows a git alone costs ~100–150 ms, mostly its start;
 * with dozens at once each took seconds and the throughput fell, the
 * page's own gits waiting with the rest. A few at a time keep the
 * throughput and each git's cost low.
 *
 * Two queues: foreground (what a request waits on) starts before
 * background (maintenance, compaction, telemetry: `inBackground`,
 * `lowPriority`). Background never takes more than `backgroundMax` slots
 * (half), so a long background git (a repack) never holds every slot; and
 * once `burst` foreground gits started while a background one waited and
 * could have started, the next free slot is that background git's, so
 * neither queue waits forever. Within a queue, first come, first served.
 * Network gits (fetch, push…) take no slot at all (git.ts).
 */

export type GitPriority = "foreground" | "background";

/** Ends a slot's hold; again does nothing. */
export type Release = () => void;

interface Waiter {
	start: (release: Release) => void;
}

/** Foreground starts a waiting background git lets go first. */
export const FOREGROUND_BURST = 16;

export interface SlotStats {
	max: number;
	running: number;
	runningBackground: number;
	queuedForeground: number;
	queuedBackground: number;
	/** The most that ever ran at once. */
	peak: number;
}

export class GitSlots {
	#running = 0;
	#runningBackground = 0;
	#peak = 0;
	/** Foreground starts since a background git last started while one waited. */
	#passed = 0;
	readonly #foreground: Waiter[] = [];
	readonly #background: Waiter[] = [];
	readonly backgroundMax: number;

	constructor(
		readonly max: number,
		backgroundMax?: number,
		readonly burst = FOREGROUND_BURST,
	) {
		if (!(max >= 1)) throw new Error(`git slots: ${max}`);
		this.backgroundMax = Math.min(
			max,
			Math.max(1, backgroundMax ?? Math.floor(max / 2)),
		);
	}

	/**
	 * Calls `start` with a release once a slot is this git's: at once
	 * (synchronously) when one is free and nobody waits. The function
	 * returned drops it from the queue if it hasn't started (an abort);
	 * after it started, it does nothing.
	 */
	acquire(
		priority: GitPriority,
		start: (release: Release) => void,
	): () => void {
		const queue =
			priority === "background" ? this.#background : this.#foreground;
		const waiter: Waiter = { start };
		queue.push(waiter);
		this.#pump();
		return () => {
			const at = queue.indexOf(waiter);
			if (at >= 0) queue.splice(at, 1);
		};
	}

	stats(): SlotStats {
		return {
			max: this.max,
			running: this.#running,
			runningBackground: this.#runningBackground,
			queuedForeground: this.#foreground.length,
			queuedBackground: this.#background.length,
			peak: this.#peak,
		};
	}

	#pump(): void {
		while (this.#running < this.max) {
			const backgroundCan =
				this.#background.length > 0 &&
				this.#runningBackground < this.backgroundMax;
			let background: boolean;
			if (this.#foreground.length === 0) {
				if (!backgroundCan) return;
				background = true;
			} else background = backgroundCan && this.#passed >= this.burst;
			const waiter = (
				background ? this.#background : this.#foreground
			).shift() as Waiter;
			if (background) this.#passed = 0;
			else if (backgroundCan) this.#passed++;
			this.#running++;
			if (background) this.#runningBackground++;
			this.#peak = Math.max(this.#peak, this.#running);
			let held = true;
			const release = () => {
				if (!held) return;
				held = false;
				this.#running--;
				if (background) this.#runningBackground--;
				this.#pump();
			};
			try {
				waiter.start(release);
			} catch (error) {
				release();
				throw error;
			}
		}
	}
}

/**
 * The slots for this machine: `$CRB_GIT_SLOTS` when set (2 at least),
 * else measured
 * per platform (docs/test-profiling.md, "Git processes at once"). Windows:
 * 4 (from the owner's device: a git's cost stays near its start cost up to
 * ~5 at once, then grows with the count while the throughput stays flat).
 * Elsewhere a process is cheap to start: the cores, 8 to 32 (on an 8-core
 * Linux box the throughput peaked at 8 at once, each git's cost doubling
 * at 16), which only stops a burst of dozens.
 */
export function defaultGitSlots(
	platform: NodeJS.Platform = process.platform,
	cores: number = cpus().length,
	env: NodeJS.ProcessEnv = process.env,
): number {
	const set = Number(env.CRB_GIT_SLOTS);
	// At least 2: background takes at most half, so a request's git always
	// has a slot no background git can hold.
	if (Number.isInteger(set) && set >= 1) return Math.max(2, set);
	if (platform === "win32") return 4;
	return Math.min(32, Math.max(8, cores));
}
