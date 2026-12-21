import { open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Attrs, SpanContext, Tracer } from "../trace.js";

/*
 * The steps of an update, from the click to the new crb listening
 * (CAR-460). The crb that updates and the update helper each keep their
 * steps' times and leave them in a small JSON file beside the update's
 * result; the next crb reads (and removes) them once it listens and writes
 * them as one trace, `crb update`, linked to its own startup trace.
 *
 * Nothing here can fail or delay an update: every write and read is best
 * effort, a missing, stale or malformed file is ignored.
 */

/** One step's times (epoch ms, Date.now()'s: comparable across processes). */
export interface TimedStep {
	name: string;
	startMs: number;
	endMs: number;
	attrs?: Record<string, string | number | boolean>;
	error?: string;
}

/** What the crb that updates leaves (update-trace.json). */
export interface CrbTrace {
	from: string;
	to: string;
	/** "service": a service manager starts crb again; "helper": the helper does. */
	how: "service" | "helper";
	manager?: string;
	auto?: boolean;
	steps: TimedStep[];
	/** When its process exited (its `exit` event); absent until then. */
	exitMs?: number;
}

/** What the helper leaves (update-trace-helper.json). */
export interface HelperTrace {
	to: string;
	steps: TimedStep[];
}

/** The crb's file, in the state dir beside update-result.json. */
export const crbTraceFile = (stateDir: string) =>
	join(stateDir, "update-trace.json");

/** The helper's file, beside the result file it writes. */
export const helperTraceFile = (resultFile: string) =>
	join(dirname(resultFile), HELPER_FILE);
const HELPER_FILE = "update-trace-helper.json";

/**
 * A file whose last time is older than this before the new crb's start
 * isn't this update's (a helper whose crb never exited, days ago).
 */
export const TRACE_SANE_MS = 10 * 60 * 1000;
/**
 * The longest an update's file may span, click to exit: an install may
 * take 10 minutes (INSTALL_TIMEOUT_MS), then the grace and the drain.
 */
export const TRACE_SPAN_MS = 30 * 60 * 1000;
/** Bigger than this, a file isn't ours: never read (a few hundred bytes). */
export const TRACE_MAX_BYTES = 64 * 1024;
const MAX_STEPS = 32;
const MAX_TEXT = 200;
const MAX_ATTRS = 16;
const NAME = /^[a-z][a-z0-9 _-]{0,47}$/;
const KEY = /^[a-z][a-z0-9_.]{0,47}$/;

const finite = (n: unknown): n is number =>
	typeof n === "number" && Number.isFinite(n) && n > 0;

const text = (v: unknown): string | undefined =>
	typeof v === "string" ? v.slice(0, MAX_TEXT) : undefined;

function attrsOf(v: unknown): TimedStep["attrs"] {
	if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
	const out: NonNullable<TimedStep["attrs"]> = {};
	let n = 0;
	for (const [key, value] of Object.entries(v)) {
		if (n >= MAX_ATTRS || !KEY.test(key)) continue;
		if (typeof value === "string") out[key] = value.slice(0, MAX_TEXT);
		else if (typeof value === "boolean") out[key] = value;
		else if (typeof value === "number" && Number.isFinite(value))
			out[key] = value;
		else continue;
		n++;
	}
	return n > 0 ? out : undefined;
}

/** The well-formed steps of `v`, at most MAX_STEPS. */
function stepsOf(v: unknown): TimedStep[] {
	if (!Array.isArray(v)) return [];
	const out: TimedStep[] = [];
	for (const s of v.slice(0, MAX_STEPS)) {
		if (!s || typeof s !== "object") continue;
		const { name, startMs, endMs, attrs, error } = s as Record<string, unknown>;
		if (typeof name !== "string" || !NAME.test(name)) continue;
		if (!finite(startMs) || !finite(endMs) || endMs < startMs) continue;
		const a = attrsOf(attrs);
		const e = text(error);
		out.push({
			name,
			startMs,
			endMs,
			...(a ? { attrs: a } : {}),
			...(e ? { error: e } : {}),
		});
	}
	return out;
}

const VERSION = /^[0-9A-Za-z.+-]{1,64}$/;
const version = (v: unknown): string | null =>
	typeof v === "string" && VERSION.test(v) ? v : null;

/** The crb's file, or null when it isn't one. */
export function parseCrbTrace(raw: string): CrbTrace | null {
	try {
		const o = JSON.parse(raw) as Record<string, unknown>;
		const from = version(o.from);
		const to = version(o.to);
		if (!from || !to || (o.how !== "service" && o.how !== "helper"))
			return null;
		const manager = text(o.manager);
		return {
			from,
			to,
			how: o.how,
			...(manager ? { manager } : {}),
			...(o.auto === true ? { auto: true } : {}),
			steps: stepsOf(o.steps),
			...(finite(o.exitMs) ? { exitMs: o.exitMs } : {}),
		};
	} catch {
		return null;
	}
}

/** The helper's file, or null when it isn't one. */
export function parseHelperTrace(raw: string): HelperTrace | null {
	try {
		const o = JSON.parse(raw) as Record<string, unknown>;
		const to = version(o.to);
		if (!to) return null;
		return { to, steps: stepsOf(o.steps) };
	} catch {
		return null;
	}
}

/** Both files' contents, as one update's; null when there is none. */
export interface UpdateTrace {
	crb: CrbTrace | null;
	helper: HelperTrace | null;
}

/**
 * Reads and removes both files (whatever they hold). Steps that end after
 * `startedMs` + a little, or long before it, aren't this start's update:
 * such a file counts as absent.
 */
export async function takeUpdateTrace(
	files: { crb: string; helper: string },
	startedMs: number,
	nowMs: number = Date.now(),
): Promise<UpdateTrace | null> {
	const read = async (file: string) => {
		// One handle: its size and its bytes are the same file's.
		let handle: Awaited<ReturnType<typeof open>> | null = null;
		try {
			handle = await open(file, "r");
			if ((await handle.stat()).size > TRACE_MAX_BYTES) return null;
			return await handle.readFile("utf8");
		} catch {
			return null;
		} finally {
			await handle?.close().catch(() => {});
			await rm(file, { force: true }).catch(() => {});
		}
	};
	const [crbRaw, helperRaw] = await Promise.all([
		read(files.crb),
		read(files.helper),
	]);
	const fresh = <T extends { steps: TimedStep[]; exitMs?: number }>(
		t: T | null,
	): T | null => {
		if (!t) return null;
		const times = t.steps.flatMap((s) => [s.startMs, s.endMs]);
		if (t.exitMs !== undefined) times.push(t.exitMs);
		if (times.length === 0) return null;
		// This update's: nothing from the future, its end just before this
		// start (a slow install kept), no longer than an update can take.
		const first = Math.min(...times);
		const last = Math.max(...times);
		if (last > nowMs) return null;
		if (startedMs - last > TRACE_SANE_MS) return null;
		if (last - first > TRACE_SPAN_MS) return null;
		return t;
	};
	const crb = fresh(crbRaw === null ? null : parseCrbTrace(crbRaw));
	const helper = fresh(helperRaw === null ? null : parseHelperTrace(helperRaw));
	if (!crb && !helper) return null;
	return { crb, helper };
}

const hex = (bytes: number) =>
	Array.from(globalThis.crypto.getRandomValues(new Uint8Array(bytes)), (b) =>
		b.toString(16).padStart(2, "0"),
	).join("");

/**
 * Writes `t` as the trace `crb update`: a root from its first step to
 * `listenedMs`, a `update: <step>` span per step (the crb's, then the
 * helper's `update: helper <step>`), `update: restart gap` from the old
 * crb's exit to this one's start (`startedMs`) and `update: new crb start`
 * from there to listening. The root names this start's trace
 * (`startup.trace_id`, and an OTLP link to `startup`). Returns the new
 * trace's id; null when nothing was written.
 */
export function recordUpdateTrace(
	traced: Tracer,
	startup: SpanContext | null,
	t: UpdateTrace,
	times: { startedMs: number; listenedMs: number; version: string },
): string | null {
	if (!traced.enabled) return null;
	const all = [...(t.crb?.steps ?? []), ...(t.helper?.steps ?? [])];
	const first = Math.min(
		times.startedMs,
		...all.map((s) => s.startMs),
		...(t.crb?.exitMs !== undefined ? [t.crb.exitMs] : []),
	);
	const traceId = hex(16);
	const root: SpanContext = { traceId, spanId: hex(8) };
	const span = (
		name: string,
		startMs: number,
		endMs: number,
		attrs?: Attrs,
		error?: string,
	) =>
		traced.record({
			name,
			context: { traceId, spanId: hex(8) },
			parent: root,
			startMs,
			endMs,
			...(attrs ? { attrs } : {}),
			...(error ? { error } : {}),
		});
	const rootAttrs: Attrs = {
		"update.to": t.crb?.to ?? t.helper?.to,
		"update.from": t.crb?.from,
		"update.how": t.crb?.how ?? "helper",
		"update.manager": t.crb?.manager,
		"update.auto": t.crb?.auto,
		"update.running": times.version,
		...(startup
			? {
					"startup.trace_id": startup.traceId,
					"startup.span_id": startup.spanId,
				}
			: {}),
	};
	traced.record({
		name: "crb update",
		context: root,
		parent: null,
		startMs: first,
		endMs: Math.max(first, times.listenedMs),
		attrs: rootAttrs,
		...(startup ? { links: [startup] } : {}),
	});
	for (const s of t.crb?.steps ?? []) {
		span(`update: ${s.name}`, s.startMs, s.endMs, s.attrs, s.error);
	}
	for (const s of t.helper?.steps ?? []) {
		span(`update: helper ${s.name}`, s.startMs, s.endMs, s.attrs, s.error);
	}
	const exitMs = t.crb?.exitMs;
	if (exitMs !== undefined && exitMs <= times.startedMs) {
		span("update: restart gap", exitMs, times.startedMs);
	}
	span(
		"update: new crb start",
		times.startedMs,
		Math.max(times.startedMs, times.listenedMs),
		startup ? { "startup.trace_id": startup.traceId } : undefined,
	);
	return traceId;
}

/**
 * crb serve, once it listens: takes the files an update left in `dir`
 * (the state dir) and writes them as the `crb update` trace. Never throws;
 * the files go even with tracing off.
 */
export async function traceLastUpdate(
	traced: Tracer,
	startup: SpanContext | null,
	opts: { dir: string; startedMs: number; listenedMs: number; version: string },
): Promise<string | null> {
	try {
		const t = await takeUpdateTrace(
			{
				crb: crbTraceFile(opts.dir),
				helper: join(opts.dir, HELPER_FILE),
			},
			opts.startedMs,
		);
		if (!t) return null;
		const id = recordUpdateTrace(traced, startup, t, opts);
		traced.flush();
		return id;
	} catch {
		return null;
	}
}
