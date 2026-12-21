import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTracer, type RecordedSpan, type Tracer } from "../trace";
import {
	type CrbTrace,
	crbTraceFile,
	type HelperTrace,
	helperTraceFile,
	parseCrbTrace,
	recordUpdateTrace,
	TRACE_MAX_BYTES,
	TRACE_SANE_MS,
	TRACE_SPAN_MS,
	takeUpdateTrace,
	traceLastUpdate,
} from "./updateTrace";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "crb-update-trace-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

/** The new crb's start, and when it listened (epoch ms). */
const STARTED = 1_800_000_000_000;
const LISTENED = STARTED + 9_000;

const CRB: CrbTrace = {
	from: "0.6.0-rc.17",
	to: "0.6.0-rc.18",
	how: "service",
	manager: "service",
	steps: [
		{
			name: "install",
			startMs: STARTED - 12_000,
			endMs: STARTED - 8_000,
			attrs: { "install.pm": "pnpm", "install.exit_code": 0 },
		},
		{ name: "grace", startMs: STARTED - 8_000, endMs: STARTED - 2_000 },
		{
			name: "drain",
			startMs: STARTED - 2_000,
			endMs: STARTED - 1_900,
			attrs: { "requests.in_flight": 1 },
		},
		{ name: "shutdown", startMs: STARTED - 1_900, endMs: STARTED - 1_500 },
	],
	exitMs: STARTED - 1_500,
};

const HELPER: HelperTrace = {
	to: "0.6.0-rc.18",
	steps: [
		{
			name: "wait for crb",
			startMs: STARTED - 7_000,
			endMs: STARTED - 1_400,
		},
	],
};

const files = () => ({
	crb: crbTraceFile(dir),
	helper: helperTraceFile(join(dir, "update-result.json")),
});

const write = (file: string, value: unknown) =>
	writeFileSync(
		file,
		typeof value === "string" ? value : JSON.stringify(value),
	);

/** A tracer that keeps what it records. */
function keeping(enabled = true): Tracer & { spans: RecordedSpan[] } {
	const spans: RecordedSpan[] = [];
	const off = createTracer({ dir: undefined, service: "crb" });
	return Object.assign(Object.create(off) as Tracer, {
		enabled,
		spans,
		record: (s: RecordedSpan) => spans.push(s),
		flush: () => {},
	});
}

describe("an update's trace (CAR-460)", () => {
	it("takes both files (removing them) as one update", async () => {
		write(files().crb, CRB);
		write(files().helper, HELPER);
		const t = await takeUpdateTrace(files(), STARTED, LISTENED);
		expect(t).toEqual({ crb: CRB, helper: HELPER });
		expect(existsSync(files().crb)).toBe(false);
		expect(existsSync(files().helper)).toBe(false);
	});

	it("none, a corrupt or a stale file: nothing, and the files are gone", async () => {
		expect(await takeUpdateTrace(files(), STARTED, LISTENED)).toBeNull();
		write(files().crb, "{not json");
		write(files().helper, '{"to": 7}');
		expect(await takeUpdateTrace(files(), STARTED, LISTENED)).toBeNull();
		expect(readdirSync(dir)).toEqual([]);
		// An update long before this start (a helper whose crb never exited).
		const old = STARTED - TRACE_SANE_MS - 1;
		write(files().crb, {
			...CRB,
			steps: [{ name: "install", startMs: old - 10, endMs: old }],
			exitMs: undefined,
		});
		// Steps after now: not this start's either.
		write(files().helper, {
			...HELPER,
			steps: [{ name: "install", startMs: LISTENED, endMs: LISTENED + 1 }],
		});
		expect(await takeUpdateTrace(files(), STARTED, LISTENED)).toBeNull();
		expect(readdirSync(dir)).toEqual([]);
	});

	it("a slow install is kept: freshness is from the file's last time (its exit), not the click", async () => {
		const click = STARTED - 12 * 60_000;
		write(files().crb, {
			...CRB,
			steps: [
				{ name: "install", startMs: click, endMs: STARTED - 8_000 },
				{ name: "shutdown", startMs: STARTED - 2_500, endMs: STARTED - 2_000 },
			],
			exitMs: STARTED - 2_000,
		});
		const t = await takeUpdateTrace(files(), STARTED, LISTENED);
		expect(t?.crb?.steps[0]?.startMs).toBe(click);
		// Longer than any update can take: not one update's.
		write(files().crb, {
			...CRB,
			steps: [
				{
					name: "install",
					startMs: STARTED - TRACE_SPAN_MS - 3_000,
					endMs: STARTED - 2_000,
				},
			],
			exitMs: STARTED - 2_000,
		});
		expect(await takeUpdateTrace(files(), STARTED, LISTENED)).toBeNull();
	});

	it("a file over 64 KB is never read, and goes", async () => {
		write(files().crb, {
			...CRB,
			manager: "x".repeat(TRACE_MAX_BYTES),
		});
		write(files().helper, HELPER);
		expect(await takeUpdateTrace(files(), STARTED, LISTENED)).toEqual({
			crb: null,
			helper: HELPER,
		});
		expect(readdirSync(dir)).toEqual([]);
	});

	it("keeps only well-formed steps, names and attributes (the file is data)", () => {
		const t = parseCrbTrace(
			JSON.stringify({
				...CRB,
				manager: "x".repeat(500),
				steps: [
					{ name: "install", startMs: 2, endMs: 1 },
					{ name: "<script>", startMs: 1, endMs: 2 },
					{ name: "grace", startMs: "1", endMs: 2 },
					{
						name: "drain",
						startMs: 1,
						endMs: 2,
						attrs: {
							ok: 1,
							"bad key": 1,
							nested: { a: 1 },
							long: "y".repeat(500),
						},
						error: 5,
					},
				],
				exitMs: "soon",
			}),
		);
		expect(t?.manager).toHaveLength(200);
		expect(t?.exitMs).toBeUndefined();
		expect(t?.steps).toEqual([
			{
				name: "drain",
				startMs: 1,
				endMs: 2,
				attrs: { ok: 1, long: "y".repeat(200) },
			},
		]);
		expect(parseCrbTrace(JSON.stringify({ ...CRB, to: "1.0.0 && rm" }))).toBe(
			null,
		);
		expect(parseCrbTrace(JSON.stringify({ ...CRB, how: "other" }))).toBe(null);
	});

	it("records one `crb update` trace: its steps, the restart gap and the new start, linked to the startup trace", () => {
		const traced = keeping();
		const startup = { traceId: "a".repeat(32), spanId: "b".repeat(16) };
		const id = recordUpdateTrace(
			traced,
			startup,
			{ crb: CRB, helper: HELPER },
			{ startedMs: STARTED, listenedMs: LISTENED, version: "0.6.0-rc.18" },
		);
		const [root, ...kids] = traced.spans;
		expect(root).toMatchObject({
			name: "crb update",
			context: { traceId: id },
			parent: null,
			startMs: STARTED - 12_000,
			endMs: LISTENED,
			links: [startup],
			attrs: {
				"update.from": "0.6.0-rc.17",
				"update.to": "0.6.0-rc.18",
				"update.how": "service",
				"update.manager": "service",
				"update.running": "0.6.0-rc.18",
				"startup.trace_id": startup.traceId,
				"startup.span_id": startup.spanId,
			},
		});
		expect(id).not.toBe(startup.traceId);
		expect(
			kids.map((k) => [k.name, k.startMs - STARTED, k.endMs - STARTED]),
		).toEqual([
			["update: install", -12_000, -8_000],
			["update: grace", -8_000, -2_000],
			["update: drain", -2_000, -1_900],
			["update: shutdown", -1_900, -1_500],
			["update: helper wait for crb", -7_000, -1_400],
			["update: restart gap", -1_500, 0],
			["update: new crb start", 0, 9_000],
		]);
		for (const k of kids) {
			expect(k.parent).toEqual(root?.context);
			expect(k.context.traceId).toBe(id);
		}
		expect(kids[0]?.attrs).toEqual(CRB.steps[0]?.attrs);
	});

	it("with tracing off: nothing recorded", () => {
		const traced = keeping(false);
		expect(
			recordUpdateTrace(
				traced,
				null,
				{ crb: CRB, helper: null },
				{ startedMs: STARTED, listenedMs: LISTENED, version: "x" },
			),
		).toBeNull();
		expect(traced.spans).toEqual([]);
	});

	it("crb serve's read: written to its trace files, the root with an OTLP link", async () => {
		const now = Date.now();
		const shift = (s: { startMs: number; endMs: number }) => ({
			...s,
			startMs: s.startMs - STARTED + now - 10_000,
			endMs: s.endMs - STARTED + now - 10_000,
		});
		write(files().crb, {
			...CRB,
			steps: CRB.steps.map(shift),
			exitMs: now - 11_500,
		});
		const traces = join(dir, "traces");
		const traced = createTracer({ dir: traces, service: "crb" });
		const startup = { traceId: "c".repeat(32), spanId: "d".repeat(16) };
		const id = await traceLastUpdate(traced, startup, {
			dir,
			startedMs: now - 10_000,
			listenedMs: now - 1_000,
			version: "0.6.0-rc.18",
		});
		expect(id).toMatch(/^[0-9a-f]{32}$/);
		const lines = readdirSync(traces).flatMap((f) =>
			readFileSync(join(traces, f), "utf8").trim().split("\n"),
		);
		const spans = lines.flatMap(
			(l) =>
				(
					JSON.parse(l) as {
						resourceSpans: {
							scopeSpans: {
								spans: {
									name: string;
									traceId: string;
									links?: unknown[];
								}[];
							}[];
						}[];
					}
				).resourceSpans[0]?.scopeSpans[0]?.spans ?? [],
		);
		const root = spans.find((s) => s.name === "crb update");
		expect(root?.links).toEqual([startup]);
		expect(spans.filter((s) => s.traceId === id).map((s) => s.name)).toEqual([
			"crb update",
			"update: install",
			"update: grace",
			"update: drain",
			"update: shutdown",
			"update: restart gap",
			"update: new crb start",
		]);
		expect(existsSync(files().crb)).toBe(false);
	});

	it("crb serve's read never throws: a path that can't be read", async () => {
		const traced = keeping();
		expect(
			await traceLastUpdate(traced, null, {
				dir: join(dir, "missing", "\0bad"),
				startedMs: STARTED,
				listenedMs: LISTENED,
				version: "x",
			}),
		).toBeNull();
	});
});

describe("on the server's clock (CAR-592)", () => {
	/** The wall clock as the new crb reads it, 2 s after its start. */
	const WALL = 1_900_000_000_000;
	const here = { monoMs: STARTED + 2_000, wallMs: WALL };
	/** The old crb's span clock: weeks of running left it 5 min behind the wall clock. */
	const OLD = STARTED - 300_000;
	const old = (ms: number) => OLD + ms;

	it("moves the old crb's and the helper's steps onto this process's clock by each file's clock pair: the restart gap reads true", async () => {
		// The old crb exited 1.5 s before the new one started (wall).
		write(files().crb, {
			...CRB,
			steps: [
				{ name: "grace", startMs: old(-8_000), endMs: old(-2_000) },
				{ name: "shutdown", startMs: old(-1_900), endMs: old(-1_500) },
			],
			exitMs: old(-1_500),
			clock: { monoMs: old(-1_500), wallMs: WALL - 3_500 },
		});
		// The helper's clock: its own, a minute off the wall clock.
		write(files().helper, {
			...HELPER,
			steps: [{ name: "install", startMs: 60_000, endMs: 64_000 }],
			clock: { monoMs: 64_000, wallMs: WALL - 2_200 },
		});
		const t = await takeUpdateTrace(files(), STARTED, here);
		expect(t?.crb?.clock).toBeUndefined();
		expect(
			t?.crb?.steps.map((s) => [
				s.name,
				s.startMs - STARTED,
				s.endMs - STARTED,
			]),
		).toEqual([
			["grace", -8_000, -2_000],
			["shutdown", -1_900, -1_500],
		]);
		expect((t?.crb?.exitMs ?? 0) - STARTED).toBe(-1_500);
		expect(
			t?.helper?.steps.map((s) => [s.startMs - STARTED, s.endMs - STARTED]),
		).toEqual([[-4_200, -200]]);
		const traced = keeping();
		recordUpdateTrace(traced, null, t as NonNullable<typeof t>, {
			startedMs: STARTED,
			listenedMs: LISTENED,
			version: "0.6.0-rc.18",
		});
		const gap = traced.spans.find((s) => s.name === "update: restart gap");
		expect([gap?.startMs, gap?.endMs]).toEqual([STARTED - 1_500, STARTED]);
	});

	it("an older build's file (no clock pair, wall-clock times) is moved by this process's pair alone", async () => {
		write(files().crb, {
			...CRB,
			exitMs: WALL - 3_500,
			steps: [{ name: "shutdown", startMs: WALL - 3_900, endMs: WALL - 3_500 }],
		});
		const t = await takeUpdateTrace(files(), STARTED, here);
		expect((t?.crb?.exitMs ?? 0) - STARTED).toBe(-1_500);
		expect(t?.crb?.steps[0]?.startMs).toBe(STARTED - 1_900);
	});

	it("a malformed clock pair is dropped (the times then read as wall-clock ones)", () => {
		for (const clock of [
			{ monoMs: "1", wallMs: 2 },
			{ monoMs: -1, wallMs: 2 },
			7,
		]) {
			expect(
				parseCrbTrace(JSON.stringify({ ...CRB, clock }))?.clock,
			).toBeUndefined();
		}
		expect(
			parseCrbTrace(JSON.stringify({ ...CRB, clock: { monoMs: 5, wallMs: 9 } }))
				?.clock,
		).toEqual({ monoMs: 5, wallMs: 9 });
	});
});
