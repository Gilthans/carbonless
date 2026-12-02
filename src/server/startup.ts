import type { Attrs, SpanContext, Tracer } from "./trace.js";

/*
 * crb serve's startup, step by step (CAR-420): each step's start and end
 * are kept here from the process's first line on, before the tracer exists
 * (its directory comes from config, read in one of these steps), and
 * written as spans under "crb serve: listening" once it listens
 * (src/main.ts). Steps are kept whether or not tracing is on: a clock read
 * and an object each, a few dozen at most.
 *
 * Tiny and side-effect free but for its clock: src/cli.ts imports it
 * first, so `entryMs` is when Node had loaded and parsed the entry's
 * static imports.
 */

interface Step {
	name: string;
	startMs: number;
	endMs: number;
	attrs?: Attrs;
	error?: string;
}

/** A span id; Web Crypto, so no module load before the entry's own. */
const hex8 = () =>
	Array.from(globalThis.crypto.getRandomValues(new Uint8Array(8)), (b) =>
		b.toString(16).padStart(2, "0"),
	).join("");

/** Epoch milliseconds, as the tracer's (performance's clock). */
const clock = () => performance.timeOrigin + performance.now();

/** When this module ran: Node started and the entry's imports loaded. */
const entryMs = clock();

/** A server started again in one process (tests) never grows it past this. */
const MAX_STEPS = 64;

/**
 * Set by whoever starts crb (the update helper's relaunch, updateHelper.ts):
 * its Date.now() at spawn, so the trace shows the wait before Node's own
 * start (process creation, an antivirus scanning the new install).
 */
export const SPAWNED_AT_ENV = "CRB_SPAWNED_AT";
/** Older than this, or later than this crb's start, it isn't this spawn's. */
const SPAWN_SANE_MS = 10 * 60 * 1000;

/** The steps before any of crb's code ran: spawn, Node's boot, the entry's imports. */
export function firstSteps(env: NodeJS.ProcessEnv = process.env): Step[] {
	const origin = performance.timeOrigin;
	const out: Step[] = [];
	const spawnedAt = Number(env[SPAWNED_AT_ENV]);
	// Not passed on to the gits, ghs and agents this crb starts.
	delete env[SPAWNED_AT_ENV];
	if (
		Number.isFinite(spawnedAt) &&
		spawnedAt > 0 &&
		spawnedAt <= origin + 50 &&
		origin - spawnedAt < SPAWN_SANE_MS
	) {
		out.push({
			name: "spawn",
			startMs: Math.min(spawnedAt, origin),
			endMs: origin,
		});
	}
	// Node's own start (V8, its snapshot) ends at bootstrapComplete,
	// milliseconds after timeOrigin; then the entry's imports load.
	// (Node's global performance is perf_hooks'; the DOM type lacks it.)
	const boot = (
		performance as unknown as { nodeTiming?: { bootstrapComplete?: number } }
	).nodeTiming?.bootstrapComplete;
	if (typeof boot === "number" && boot > 0 && origin + boot <= entryMs) {
		out.push({ name: "node boot", startMs: origin, endMs: origin + boot });
		out.push({ name: "entry imports", startMs: origin + boot, endMs: entryMs });
	} else {
		out.push({ name: "node", startMs: origin, endMs: entryMs });
	}
	return out;
}

let steps: Step[] = firstSteps();
let listenedAtMs: number | null = null;
const open = new Map<string, number>();
let facts: Attrs = {};

function keep(step: Step): void {
	if (steps.length < MAX_STEPS) steps.push(step);
}

const message = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

/**
 * Runs `fn` as the startup step `name` (to its promise's end when it
 * returns one); its result or error passes through.
 */
export function startupStep<T>(name: string, fn: () => T, attrs?: Attrs): T {
	const startMs = clock();
	const done = (error?: unknown) =>
		keep({
			name,
			startMs,
			endMs: clock(),
			attrs,
			...(error === undefined ? {} : { error: message(error) }),
		});
	let result: T;
	try {
		result = fn();
	} catch (error) {
		done(error);
		throw error;
	}
	if (result instanceof Promise) {
		return result.then(
			(value) => {
				done();
				return value;
			},
			(error: unknown) => {
				done(error);
				throw error;
			},
		) as T;
	}
	done();
	return result;
}

/** Starts the step `name` that ends elsewhere (a module's load). */
export function beginStartup(name: string): void {
	open.set(name, clock());
}

/** Ends the step `name` begun with beginStartup; nothing if none is open. */
export function endStartup(name: string): void {
	const startMs = open.get(name);
	if (startMs === undefined) return;
	open.delete(name);
	keep({ name, startMs, endMs: clock() });
}

/** Facts about this start (the compile cache's), on the listening span. */
export function noteStartup(attrs: Attrs): void {
	facts = { ...facts, ...attrs };
}

/** Notes that the server listens (main.ts), for the first request's wait. */
export function noteListening(): void {
	listenedAtMs ??= clock();
}

/** When it started listening; null before (or outside crb serve). */
export function listenedAt(): number | null {
	return listenedAtMs;
}

/** The facts noted so far. */
export function startupFacts(): Attrs {
	return { ...facts };
}

/**
 * Writes the steps kept so far as `startup: <name>` spans under `parent`,
 * and forgets them (also with tracing off).
 */
export function recordStartup(
	traced: Tracer,
	parent: SpanContext | null,
): void {
	const taken = steps;
	steps = [];
	if (!traced.enabled || !parent) return;
	for (const s of taken) {
		traced.record({
			name: `startup: ${s.name}`,
			context: {
				traceId: parent.traceId,
				spanId: hex8(),
			},
			parent,
			startMs: s.startMs,
			endMs: s.endMs,
			attrs: s.attrs,
			error: s.error,
		});
	}
}
