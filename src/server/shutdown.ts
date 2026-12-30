import { type Tracer, tracer } from "./trace.js";

/*
 * crb serve's shutdown, step by step (CAR-601): each step a span, and
 * bounded. A step past its cap is left running and the shutdown goes on:
 * what it waited on (an agent, a git, a read of GitHub) dies with the
 * process (their exit handlers: acp.ts, git.ts). Only the step that waits
 * for review data's writes gets a long cap, so a restart never loses one.
 */

export interface ShutdownStep {
	/** Its span's name, `shutdown: <name>`; a short lowercase phrase. */
	name: string;
	/** The step's work; a rejection is logged, the shutdown goes on. */
	run: () => Promise<unknown> | unknown;
	/** How long the shutdown waits for it at most. */
	capMs: number;
}

/** One step as it went: its times (the update's trace), and how. */
export interface ShutdownTiming {
	name: string;
	startMs: number;
	endMs: number;
	/** Past its cap: left running. */
	cut: boolean;
	error?: string;
}

export interface ShutdownOptions {
	/** Where the spans go (default: the process's tracer). */
	tracer?: Pick<Tracer, "start">;
	/** What was cut short, or failed (crb serve: stderr). */
	log?: (message: string) => void;
	/** Each step once it ended (the update's trace). */
	onStep?: (timing: ShutdownTiming) => void;
	/** Resolves after `ms` (tests hold it); default an unref'd timer. */
	after?: (ms: number) => Promise<void>;
	/** The clock the timings read (default the tracer's, as every span: CAR-592). */
	now?: () => number;
}

const realAfter = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

/**
 * Runs `steps` one after another, each for up to its cap, under one span
 * (`crb serve: shutdown`). Never rejects; resolves with each step's
 * timing once the last has ended or been cut.
 */
export async function runShutdown(
	steps: readonly ShutdownStep[],
	opts: ShutdownOptions = {},
): Promise<ShutdownTiming[]> {
	const traced = opts.tracer ?? tracer();
	const log = opts.log ?? (() => {});
	const after = opts.after ?? realAfter;
	const now = opts.now ?? (() => tracer().now());
	const root = traced.start("crb serve: shutdown", { steps: steps.length });
	const timings: ShutdownTiming[] = [];
	for (const step of steps) {
		const span = traced.start(
			`shutdown: ${step.name}`,
			{ "shutdown.cap_ms": step.capMs },
			{ parent: root.context },
		);
		const startMs = now();
		let error: string | undefined;
		const work = (async () => {
			try {
				await step.run();
			} catch (e) {
				error = e instanceof Error ? e.message : String(e);
			}
			return "done" as const;
		})();
		const outcome = await Promise.race([
			work,
			after(step.capMs).then(() => "cut" as const),
		]);
		const cut = outcome === "cut";
		const timing: ShutdownTiming = {
			name: step.name,
			startMs,
			endMs: now(),
			cut,
			...(error !== undefined ? { error } : {}),
		};
		if (cut) {
			log(
				`shutdown: ${step.name} cut short after ${step.capMs} ms (what it waited on ends with crb)`,
			);
		} else if (error !== undefined) {
			log(`shutdown: ${step.name} failed: ${error}`);
		}
		span.end({ "shutdown.cut": cut }, error);
		timings.push(timing);
		try {
			opts.onStep?.(timing);
		} catch {
			// Only the update's trace misses it.
		}
	}
	root.end({
		"shutdown.cut": timings
			.filter((t) => t.cut)
			.map((t) => t.name)
			.join(","),
	});
	return timings;
}
