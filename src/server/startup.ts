import { randomBytes } from "node:crypto";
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

/** Epoch milliseconds, as the tracer's (performance's clock). */
const clock = () => performance.timeOrigin + performance.now();

/** When this module ran: Node started and the entry's imports loaded. */
const entryMs = clock();

/** A server started again in one process (tests) never grows it past this. */
const MAX_STEPS = 64;

let steps: Step[] = [
	{ name: "node", startMs: performance.timeOrigin, endMs: entryMs },
];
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
				spanId: randomBytes(8).toString("hex"),
			},
			parent,
			startMs: s.startMs,
			endMs: s.endMs,
			attrs: s.attrs,
			error: s.error,
		});
	}
}
