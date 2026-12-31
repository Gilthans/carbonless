import { describe, expect, it } from "vitest";
import {
	analysis,
	ask,
	dimension,
	evidence,
	itemId,
} from "../../../test/triage.js";
import { TRIAGE_LIMITS as L } from "../../shared/triageLimits.js";
import { foldChapters } from "../chapters/fold.js";
import { foldGlossary } from "../glossary/store.js";
import {
	type By,
	type CrbEvent,
	isActivity,
	isTriageEvent,
	MAX_CHAPTERS_TS,
	newEvent,
	parseEventLines,
	serializeCommitMessage,
	type TriageEvent,
	validateForWrite,
} from "./events.js";
import { foldProgress } from "./fold.js";

const HEAD = "a".repeat(40);
const HEAD64 = "b".repeat(64);
const THREAD = itemId(901);
const MESSAGE = itemId(902);
const SET = itemId(903);
const CLIENT = `tri.${itemId(904)}`;
const AGENT = { name: "claude", version: "1.0.0", via: "mcp" as const };
const x = (n: number) => "x".repeat(n);

const read = (e: unknown): CrbEvent[] =>
	parseEventLines(serializeCommitMessage("s", [e as CrbEvent]));

/** Each type's writer, and a payload that is fine. */
const FINE = {
	"triage-requested": [
		"human",
		{ head: HEAD, thread: THREAD, message: MESSAGE },
	],
	"triage-set": ["ai", { ...analysis(HEAD), agent: AGENT }],
	"triage-edit": [
		"human",
		{
			head: HEAD,
			analysis: SET,
			target: { kind: "dimension", id: "blast-radius" },
			field: "score",
			value: 2,
		},
	],
	"triage-suggestion": [
		"human",
		{
			analysis: SET,
			target: { kind: "dimension", id: "blast-radius" },
			field: "score",
			decision: "accepted",
			value: 4,
		},
	],
	"triage-path": ["human", { head: HEAD, path: "quick" }],
	"triage-posted": [
		"human",
		{
			clientId: CLIENT,
			review: "PRR_kwDOabc123",
			url: "https://github.com/acme/widget/pull/7#pullrequestreview-1",
		},
	],
} as const satisfies Record<TriageEvent["type"], readonly [By, object]>;
type Type = keyof typeof FINE;
const TYPES = Object.keys(FINE) as Type[];

/** An event of `type`, its fine payload changed by `extra` (undefined takes a key out). */
const make = (type: Type, extra: object = {}, by?: By): CrbEvent => {
	const [writer, payload] = FINE[type];
	return JSON.parse(
		JSON.stringify(
			newEvent(type, "dan", { ...payload, ...extra } as never, by ?? writer),
		),
	);
};
/** A triage-edit with only this change on `target`. */
const edit = (target: object, change: object) =>
	make("triage-edit", {
		target,
		field: undefined,
		value: undefined,
		...change,
	});

const DIM = { kind: "dimension", id: "blast-radius" };
const ITEM = { kind: "value", id: itemId(1) };
const ASK = { kind: "ask", id: itemId(2) };

const FULL = {
	request: itemId(905),
	dimensions: [
		dimension("blast-radius", 4, {
			examples: { low: "A typo", mid: "One page", high: "Every tenant" },
		}),
		dimension("d2", 1),
	],
	value: [
		evidence(1, {
			sources: [
				{ artifact: "shots/after.png", side: "head" },
				{ file: "src/a.ts", range: [1, 4] },
				{ file: "src/b.ts" },
				{ check: "ci / unit" },
			],
		}),
	],
	safety: [
		evidence(2, {
			sources: [
				{ description: "It is safe" },
				{ comment: "IC_abc" },
				{ link: "https://example.com/graph" },
			],
		}),
	],
	asks: [
		ask(3, { why: "Nothing shows it", dimension: "blast-radius" }),
		ask(4),
	],
	suggestions: [
		{ target: DIM, field: "score", why: "It touches billing" },
		{ target: ITEM, field: "presence", why: "New screenshot" },
	],
	previousAsks: [
		{
			ask: itemId(9),
			status: "partly",
			why: "One of two",
			sources: [{ file: "src/a.ts" }],
		},
	],
};

describe("triage events", () => {
	describe("round-trip unchanged", () => {
		const post = {
			clientId: CLIENT,
			asks: [{ id: itemId(1), text: "Add a test" }],
			next: "author",
		};
		const fine: [string, CrbEvent][] = [
			...TYPES.map((t): [string, CrbEvent] => [t, make(t)]),
			["a 64-hex head", make("triage-path", { head: HEAD64 })],
			["a request by the setting", make("triage-requested", {}, "auto")],
			["a full analysis", make("triage-set", FULL)],
			["an edited text", edit(DIM, { field: "headline", value: "Mine" })],
			[
				"an edited summary",
				edit({ kind: "summary" }, { field: "text", value: "S" }),
			],
			["details emptied", edit(ITEM, { field: "details", value: "" })],
			["a cleared field", edit(DIM, { field: "score", cleared: true })],
			["a removed item", edit(ITEM, { removed: true })],
			["a restored ask", edit(ASK, { restored: true })],
			[
				"an added ask with no analysis",
				make("triage-edit", {
					analysis: null,
					target: ASK,
					field: "text",
					value: "More?",
					added: true,
				}),
			],
			[
				"a dismissed add-back",
				make("triage-suggestion", {
					target: ITEM,
					field: "presence",
					decision: "dismissed",
					value: true,
				}),
			],
			[
				"a path with its post",
				make("triage-path", { path: "send-back", post }),
			],
			[
				"a prepare that keeps the turn",
				make("triage-path", {
					path: "prepare",
					post: { ...post, next: "kept" },
				}),
			],
			[
				"a post GitHub gave no link for",
				make("triage-posted", { url: undefined }),
			],
			["a post with steps left", make("triage-posted", { unfinished: true })],
			[
				"a failed post",
				make("triage-posted", {
					review: undefined,
					url: undefined,
					failed: "422: closed",
				}),
			],
		];
		for (const [name, e] of fine) {
			it(name, () => {
				expect(read(e)).toEqual([e]);
				expect(isTriageEvent(e)).toBe(true);
				expect(() => validateForWrite(e)).not.toThrow();
			});
		}
	});

	it("reads a clean copy: no unknown field, at any depth", () => {
		const junk = { junk: 1 };
		const e = make("triage-set", {
			...junk,
			dimensions: [
				{
					...dimension("d", 2),
					examples: { low: "l", mid: "m", high: "h", ...junk },
					...junk,
				},
			],
			value: [{ ...evidence(1), sources: [{ check: "ci", ...junk }], ...junk }],
			asks: [{ ...ask(2), ...junk }],
			recommendation: { path: "quick", reason: "Small", ...junk },
			suggestions: [
				{ target: { ...DIM, ...junk }, field: "score", why: "w", ...junk },
			],
			previousAsks: [
				{ ask: itemId(9), status: "open", why: "", sources: [], ...junk },
			],
		});
		const [copy] = read(e);
		expect(copy).toBeDefined();
		expect(JSON.stringify(copy)).not.toContain("junk");
		for (const type of TYPES) {
			expect(read(make(type, junk))).toEqual([
				expect.not.objectContaining(junk),
			]);
		}
	});

	it("reads its texts clean of control and bidi characters, trimmed", () => {
		const [e] = read(
			make("triage-set", {
				summary: " A\u202e\r\nB\u0007 ",
				dimensions: [
					dimension("d", 2, {
						headline: " a\nb\u2066 ",
						examples: { low: " l\nl ", mid: "m\u202e", high: "h" },
					}),
				],
			}),
		);
		expect(e).toMatchObject({
			summary: "A\nB",
			dimensions: [
				{
					headline: "a b",
					examples: { low: "l l", mid: "m", high: "h" },
				},
			],
		});
		expect(
			read(make("triage-edit", { field: "headline", value: "  Mine\u202e " })),
		).toMatchObject([{ value: "Mine" }]);
	});

	describe("dropped on read, refused on write", () => {
		const bad: [string, CrbEvent][] = [];
		const add = (name: string, e: CrbEvent) => bad.push([name, e]);
		// Who.
		for (const type of TYPES) {
			for (const by of ["human", "ai", "auto"] as const) {
				if (by === FINE[type][0]) continue;
				if (type === "triage-requested" && by === "auto") continue;
				add(`${type} by ${by}`, make(type, { agent: AGENT }, by));
			}
			add(`${type} past 2^47`, make(type, { ts: MAX_CHAPTERS_TS + 1 }));
			for (const key of ["state", "lines", "reviewed"]) {
				add(`${type} with a ${key} key`, make(type, { [key]: 1 }));
				add(
					`${type} with a ${key} key deep inside`,
					make(type, { extra: [{ a: [{ [key]: null }] }] }),
				);
			}
			add(
				`${type} with a mark key in its details`,
				make(type, { details: { a: { state: "reviewed" } } }),
			);
		}
		add("a triage-set with no agent", make("triage-set", { agent: undefined }));
		add(
			"a mark key inside a source",
			make("triage-set", {
				value: [
					evidence(1, { sources: [{ file: "a", lines: [1, 2] } as never] }),
				],
			}),
		);
		// OIDs and ids.
		for (const type of [
			"triage-requested",
			"triage-set",
			"triage-edit",
			"triage-path",
		] as const) {
			for (const head of ["main", "a".repeat(41), "A".repeat(40), 7, null]) {
				add(`${type} on head ${head}`, make(type, { head }));
			}
		}
		add("a base that isn't an OID", make("triage-set", { base: "main" }));
		add("a request that isn't an id", make("triage-set", { request: "r1" }));
		add("a thread that isn't an id", make("triage-requested", { thread: "t" }));
		add("no message", make("triage-requested", { message: undefined }));
		add(
			"an edit naming no analysis",
			make("triage-edit", { analysis: undefined }),
		);
		add("an edit's bad analysis", make("triage-edit", { analysis: "x" }));
		add(
			"a decision on no analysis",
			make("triage-suggestion", { analysis: null }),
		);
		// The analysis's shape and limits (each limit: triageLimits.test.ts).
		add("a summary over its limit", make("triage-set", { summary: x(601) }));
		add("no dimensions", make("triage-set", { dimensions: [] }));
		add(
			"dimensions that aren't a list",
			make("triage-set", { dimensions: {} }),
		);
		add(
			"a dimension with no question",
			make("triage-set", {
				dimensions: [{ ...dimension("d", 1), question: 1 }],
			}),
		);
		for (const [name, examples] of [
			["two examples of three", { low: "l", high: "h" }],
			["no examples in examples", {}],
			["examples that are null", null],
			["an example that isn't text", { low: 1, mid: "m", high: "h" }],
			["an empty example", { low: "l", mid: "m", high: " " }],
			["an example over its limit", { low: "l", mid: "m", high: x(101) }],
		] as [string, never][]) {
			add(
				name,
				make("triage-set", { dimensions: [dimension("d", 1, { examples })] }),
			);
		}
		add(
			"an ask for no dimension of the analysis",
			make("triage-set", { asks: [ask(1, { dimension: "other" })] }),
		);
		add(
			"an ask whose dimension isn't text",
			make("triage-set", { asks: [ask(1, { dimension: null as never })] }),
		);
		add("a null ask", make("triage-set", { asks: [null] }));
		add(
			"an unknown recommendation",
			make("triage-set", { recommendation: { path: "merge", reason: "r" } }),
		);
		add(
			"an unknown previous status",
			make("triage-set", {
				previousAsks: [
					{ ask: itemId(1), status: "done", why: "", sources: [] },
				],
			}),
		);
		for (const [name, source] of [
			["a javascript: link", { link: "javascript:alert(1)" }],
			["a path that leaves the tree", { file: "../../etc/passwd" }],
			["an artifact path that leaves the tree", { artifact: "/x" }],
			["a side that isn't one", { artifact: "a", side: "left" }],
			["a range backwards", { file: "a", range: [4, 2] }],
			["a range of three", { file: "a", range: [1, 2, 3] }],
			["a source of no kind", {}],
			["a source of two kinds", { check: "c", comment: "d" }],
		] as [string, object][]) {
			add(
				`a source: ${name}`,
				make("triage-set", {
					safety: [evidence(1, { sources: [source as never] })],
				}),
			);
		}
		// Targets and fields.
		add("an unknown kind", edit({ kind: "file", id: "a" }, { removed: true }));
		add(
			"a summary with an id",
			edit({ kind: "summary", id: "a" }, { field: "text", value: "s" }),
		);
		add(
			"an item with no ULID",
			edit({ kind: "value", id: "v1" }, { removed: true }),
		);
		add(
			"a field its target lacks",
			edit(ITEM, { field: "headline", value: "h" }),
		);
		add("a dimension's name", edit(DIM, { field: "name", value: "n" }));
		add("presence as an edit", edit(ITEM, { field: "presence", value: true }));
		add("a score of 6", edit(DIM, { field: "score", value: 6 }));
		add("a score as text", edit(DIM, { field: "score", value: "3" }));
		add(
			"a text over its limit",
			edit(ASK, { field: "text", value: x(L.ask + 1) }),
		);
		add("cleared with no field", edit(DIM, { cleared: true }));
		add("removed with a field", edit(ITEM, { field: "title", removed: true }));
		add("a dimension removed", edit(DIM, { removed: true }));
		add("the summary restored", edit({ kind: "summary" }, { restored: true }));
		add(
			"evidence added",
			edit(ITEM, { field: "title", value: "t", added: true }),
		);
		add("added with no text", edit(ASK, { field: "text", added: true }));
		// Exactly one change.
		add("no change at all", edit(ASK, {}));
		add("a field alone", edit(ASK, { field: "text" }));
		const changes = {
			value: { field: "text", value: "t" },
			removed: { removed: true },
			restored: { restored: true },
			cleared: { field: "text", cleared: true },
		};
		const names = Object.keys(changes) as (keyof typeof changes)[];
		for (const [i, a] of names.entries()) {
			for (const b of names.slice(i + 1)) {
				add(`${a} and ${b}`, edit(ASK, { ...changes[a], ...changes[b] }));
			}
			if (a !== "value")
				add(`${a}: false`, edit(ASK, { ...changes[a], [a]: false }));
		}
		add(
			"added and removed",
			edit(ASK, { ...changes.value, added: true, removed: true }),
		);
		// Decisions.
		add(
			"an unknown decision",
			make("triage-suggestion", { decision: "maybe" }),
		);
		add(
			"a decision with no value",
			make("triage-suggestion", { value: undefined }),
		);
		add("a score decided as a text", make("triage-suggestion", { value: "4" }));
		add(
			"a presence that isn't true",
			make("triage-suggestion", {
				target: ITEM,
				field: "presence",
				value: "yes",
			}),
		);
		add(
			"a dimension added back",
			make("triage-suggestion", { field: "presence", value: true }),
		);
		// Paths and posts.
		add("an unknown path", make("triage-path", { path: "merge" }));
		const post = {
			clientId: CLIENT,
			asks: [{ id: itemId(1), text: "a" }],
			next: "author",
		};
		for (const [name, extra] of [
			["another client id", { clientId: "rev.1" }],
			["no asks", { asks: [] }],
			[
				"too many asks",
				{
					asks: Array.from({ length: L.pageAsks + 1 }, (_, i) => ({
						id: itemId(i),
						text: "a",
					})),
				},
			],
			[
				"an ask over its limit",
				{ asks: [{ id: itemId(1), text: x(L.ask + 1) }] },
			],
			["an ask with no id", { asks: [{ text: "a" }] }],
			["an unknown next", { next: "me" }],
		] as [string, object][]) {
			add(
				`a post with ${name}`,
				make("triage-path", { path: "send-back", post: { ...post, ...extra } }),
			);
		}
		add("a quick path that posts", make("triage-path", { post }));
		add(
			"a post that isn't an object",
			make("triage-path", { path: "prepare", post: "p" }),
		);
		add(
			"a posted with neither",
			make("triage-posted", { review: undefined, url: undefined }),
		);
		add("a posted with both", make("triage-posted", { failed: "no" }));
		add(
			"a failure with steps left",
			make("triage-posted", {
				review: undefined,
				url: undefined,
				failed: "no",
				unfinished: true,
			}),
		);
		add(
			"steps left that isn't true",
			make("triage-posted", { unfinished: false }),
		);
		add("a link and no review", make("triage-posted", { review: undefined }));
		add(
			"a posted link that isn't https",
			make("triage-posted", { url: "javascript:alert(1)" }),
		);
		add(
			"a posted with a bad client id",
			make("triage-posted", { clientId: "x y" }),
		);
		add(
			"a failure over its limit",
			make("triage-posted", {
				review: undefined,
				url: undefined,
				failed: x(L.failure + 1),
			}),
		);
		add(
			"an empty failure",
			make("triage-posted", { review: undefined, url: undefined, failed: " " }),
		);

		it("no name twice", () => {
			expect(new Set(bad.map(([name]) => name)).size).toBe(bad.length);
		});
		it.each(bad)("%s", (_, e) => {
			expect(read(e)).toEqual([]);
			expect(() => validateForWrite(e)).toThrow();
		});
	});

	it("says why on write: who, the agent, the mark, the limit with what was sent", () => {
		const why = (e: CrbEvent) => {
			try {
				validateForWrite(e);
			} catch (error) {
				return (error as Error).message;
			}
			return null;
		};
		expect(why(make("triage-path", {}, "ai"))).toMatch(
			/must be written by a human/,
		);
		expect(why(make("triage-set", {}, "human"))).toMatch(/written by an? ai/);
		expect(why(make("triage-requested", {}, "ai"))).toMatch(/human or auto/);
		expect(why(make("triage-set", { agent: undefined }))).toMatch(
			/name their agent/,
		);
		expect(why(make("triage-set", { extra: { lines: 1 } }))).toMatch(
			/mark \(lines\)/,
		);
		expect(why(make("triage-set", { summary: x(601) }))).toMatch(/601.*600/);
	});

	it("an event over 256 KiB is refused on write, and read all the same", () => {
		const sized = (bytes: number) => {
			const e = make("triage-path", { details: { pad: "" } });
			const pad = bytes - Buffer.byteLength(JSON.stringify(e));
			return { ...e, details: { pad: x(pad) } } as CrbEvent;
		};
		expect(() => validateForWrite(sized(L.eventBytes))).not.toThrow();
		const over = sized(L.eventBytes + 1);
		expect(() => validateForWrite(over)).toThrow(/size cap|256 KiB/);
		expect(read(over)).toEqual([over]);
	});

	it("a deeply nested details neither throws nor hides a mark", () => {
		const depth = 50_000;
		const line = (inner: string) => {
			const e = JSON.stringify(make("triage-path")).slice(0, -1);
			return `s\n\n${e},"details":{"a":${"[".repeat(depth)}${inner}${"]".repeat(depth)}}}\n`;
		};
		expect(parseEventLines(line('{"state":1}'))).toEqual([]);
		expect(parseEventLines(line("1"))).toHaveLength(1);
	});

	it("no triage event is activity", () => {
		for (const type of TYPES) expect(isActivity(make(type))).toBe(false);
	});

	it("the progress, chapters and glossary folds drop every one before comparing ids", () => {
		const PS = "1".repeat(64);
		const started = {
			...newEvent("patchset-started", "dan", {
				patchset: 1,
				revision: PS,
				mergeBase: HEAD,
				head: HEAD,
			} as never),
			ts: 10,
		} as CrbEvent;
		const split = {
			...newEvent("chapters-set", "dan", {
				patchset: PS,
				overview: "o",
				flow: [],
				chapters: [{ id: itemId(1), title: "T", intro: "" }],
				holds: [],
			} as never),
			ts: 10,
		} as CrbEvent;
		const term = {
			...newEvent("glossary-defined", "dan", {
				entry: itemId(1),
				term: "fold",
				synonyms: [],
				definition: "d",
			} as never),
			ts: 10,
		} as CrbEvent;
		const patchsets = [{ number: 1, revision: PS }];
		const folds: [CrbEvent, (events: CrbEvent[]) => unknown][] = [
			[started, foldProgress],
			[split, (events) => foldChapters(events, patchsets)],
			[term, foldGlossary],
		];
		for (const [real, fold] of folds) {
			const alone = fold([real]);
			expect(alone).not.toEqual(fold([]));
			for (const type of TYPES) {
				// The real event's id, sorting before it.
				const forged = { ...make(type), id: real.id, ts: 5 } as CrbEvent;
				expect(fold([forged, real]), type).toEqual(alone);
				expect(fold([real, forged]), type).toEqual(alone);
			}
		}
	});
});
