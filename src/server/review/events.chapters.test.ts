import { describe, expect, it } from "vitest";
import {
	type ChaptersEvent,
	type CrbEvent,
	isActivity,
	isChaptersEvent,
	MAX_CHAPTERS_TS,
	MAX_EVENT_BYTES,
	newEvent,
	parseEventLines,
	serializeCommitMessage,
	validateForWrite,
} from "./events.js";

const id = (i: number) => `01jf00000000000000000${String(i).padStart(5, "0")}`;
const PS = "a".repeat(64);
const PREV = "b".repeat(64);
const agent = { name: "claude", version: "1.0" };

const read = (e: unknown): CrbEvent[] =>
	parseEventLines(serializeCommitMessage("s", [e as CrbEvent]));
/** The event, as it reads back. */
const back = (e: unknown) => read(e)[0];

const set = (by: "human" | "ai" = "ai", extra: object = {}) =>
	newEvent(
		"chapters-set",
		"dan",
		{
			patchset: PS,
			overview: "How to read it",
			flow: [{ step: "Start at the model", chapter: id(1) }, { step: "Then" }],
			chapters: [
				{ id: id(1), title: "The model", intro: "Why" },
				{ id: id(2), parent: id(1), title: "Shapes", intro: "" },
				{ id: id(3), title: "Housekeeping", intro: "", housekeeping: true },
				{ id: id(4), title: "Closed", intro: "", closed: true },
			],
			holds: [
				{
					chapter: id(2),
					files: [
						{ path: "src/a.ts", new: [[10, 20]], old: [[0, 1]] },
						{ path: "src/a.test.ts", new: [[1, 4]], test: true },
						{ path: "src/a.ts", new: [[30, 31]] },
					],
				},
			],
			...(by === "ai" ? { agent } : {}),
			...extra,
		},
		by,
	);
const text = (by: "human" | "ai" = "human", extra: object = {}) =>
	newEvent(
		"chapter-text",
		"dan",
		{
			patchset: PS,
			chapter: id(1),
			title: "New title",
			...(by === "ai" ? { agent } : {}),
			...extra,
		},
		by,
	);
const arranged = (by: "human" | "ai" = "human", extra: object = {}) =>
	newEvent(
		"chapters-arranged",
		"dan",
		{
			patchset: PS,
			chapters: [
				{ id: id(2) },
				{ id: id(1), parent: id(2), closed: true },
				{ id: id(5), title: "New", intro: "fresh" },
			],
			...(by === "ai" ? { agent } : {}),
			...extra,
		},
		by,
	);
const placed = (by: "human" | "ai" = "human", extra: object = {}) =>
	newEvent(
		"rows-placed",
		"dan",
		{
			patchset: PS,
			moves: [
				{ chapter: id(1), files: [{ path: "src/a.ts", new: [[3, 5]] }] },
				{ chapter: null, files: [{ path: "src/b.ts", old: [[2, 3]] }] },
			],
			...(by === "ai" ? { agent } : {}),
			...extra,
		},
		by,
	);
const carried = (by: "auto" | "human" | "ai" = "auto", extra: object = {}) =>
	newEvent(
		"chapters-carried",
		"dan",
		{
			patchset: PS,
			from: PREV,
			holds: [{ chapter: id(1), files: [{ path: "src/a.ts", new: [[1, 2]] }] }],
			...extra,
		},
		by,
	);

const all = (): ChaptersEvent[] => [
	set("ai"),
	set("human"),
	text("ai"),
	text("human", { chapter: "overview", title: undefined, overview: "O" }),
	arranged(),
	placed("ai"),
	carried(),
];

describe("chapters events", () => {
	it("each of the five types round-trips unchanged", () => {
		for (const e of all()) {
			const clean = JSON.parse(JSON.stringify(e));
			expect(back(e)).toEqual(clean);
			expect(isChaptersEvent(back(e) as CrbEvent)).toBe(true);
		}
		expect(
			back(text("human", { chapter: "overview", title: undefined, flow: [] })),
		).toMatchObject({ chapter: "overview", flow: [] });
	});

	it("keeps a rows-placed move to null, a test hold and a repeated path", () => {
		expect(back(placed())).toMatchObject({
			moves: [{ chapter: id(1) }, { chapter: null }],
		});
		const s = back(set()) as Extract<CrbEvent, { type: "chapters-set" }>;
		expect(s.holds[0]?.files.map((f) => f.path)).toEqual([
			"src/a.ts",
			"src/a.test.ts",
			"src/a.ts",
		]);
		expect(s.holds[0]?.files[1]?.test).toBe(true);
	});

	it("returns a clean copy: unknown keys don't survive", () => {
		const e = {
			...set(),
			extra: 1,
			chapters: [{ id: id(1), title: "T", intro: "", color: "red" }],
			holds: [
				{
					chapter: id(1),
					note: "x",
					files: [{ path: "a", new: [[1, 2]], mood: 1 }],
				},
			],
			flow: [{ step: "s", href: "javascript:x" }],
		};
		const got = back(e) as unknown as Record<string, unknown>;
		expect(got.extra).toBeUndefined();
		expect(got).toMatchObject({
			chapters: [{ id: id(1), title: "T", intro: "" }],
			holds: [{ chapter: id(1), files: [{ path: "a", new: [[1, 2]] }] }],
			flow: [{ step: "s" }],
		});
		expect(JSON.stringify(got)).not.toMatch(/color|note|mood|href/);
	});

	it("is no activity: one forged into the progress ref moves no 'last acted'", () => {
		for (const e of all()) expect(isActivity(e)).toBe(false);
	});

	it("a human's event keeps no agent", () => {
		expect(back(text("human", { agent }))).not.toHaveProperty("agent");
	});

	describe("dropped on read", () => {
		const dropped = (e: unknown) => expect(read(e)).toEqual([]);

		it("one of the four by auto", () => {
			dropped({ ...set(), by: "auto" });
			dropped({ ...text(), by: "auto" });
			dropped({ ...arranged(), by: "auto" });
			dropped({ ...placed(), by: "auto" });
		});

		it("chapters-carried by human or ai", () => {
			dropped({ ...carried(), by: "human" });
			dropped({ ...carried(), by: "ai", agent });
		});

		it("an ai event without agent", () => {
			for (const e of [set("ai"), text("ai"), arranged("ai"), placed("ai")]) {
				const { agent: _, ...rest } = e as { agent?: unknown };
				dropped(rest);
				dropped({ ...e, agent: { name: "" } });
			}
		});

		it("an event that carries a mark", () => {
			for (const e of all()) {
				for (const key of ["state", "lines", "reviewed"]) {
					dropped({ ...e, [key]: "reviewed" });
				}
			}
			const withMark = (key: string) => ({
				...set(),
				holds: [
					{
						chapter: id(1),
						files: [{ path: "a", new: [[1, 2]], [key]: true }],
					},
				],
			});
			for (const key of ["state", "lines", "reviewed"]) {
				dropped(withMark(key));
				dropped({
					...placed(),
					moves: [
						{ chapter: null, files: [{ path: "a", new: [[1, 2]], [key]: 1 }] },
					],
				});
				dropped({
					...carried(),
					holds: [
						{
							chapter: id(1),
							files: [{ path: "a", old: [[1, 2]], [key]: "reviewed" }],
						},
					],
				});
				dropped({
					...arranged(),
					chapters: [{ id: id(1), [key]: "reviewed" }],
				});
			}
		});

		it("every chaptersProblem case", () => {
			const chapters = (list: object[]) => ({ ...set(), chapters: list });
			const c = (i: number, extra: object = {}) => ({
				id: id(i),
				title: "T",
				intro: "",
				...extra,
			});
			dropped(chapters(Array.from({ length: 101 }, (_, i) => c(i))));
			dropped(chapters([c(1, { title: "t".repeat(121) })]));
			dropped(chapters([c(1, { title: "" })]));
			dropped(chapters([c(1, { intro: "i".repeat(2001) })]));
			dropped({ ...set(), overview: "o".repeat(3001) });
			dropped({
				...set(),
				flow: Array.from({ length: 31 }, () => ({ step: "s" })),
			});
			dropped({ ...set(), flow: [{ step: "s".repeat(121) }] });
			dropped(
				chapters([c(1), c(2, { parent: id(1) }), c(3, { parent: id(2) })]),
			);
			dropped(chapters([c(1, { parent: id(9) })]));
			dropped(chapters([c(1), c(1)]));
			dropped(
				chapters([c(1, { housekeeping: true }), c(2, { housekeeping: true })]),
			);
			dropped(chapters([c(1), c(2, { parent: id(1), housekeeping: true })]));
			dropped({ ...text(), title: "t".repeat(121) });
			dropped({ ...text(), title: "" });
			dropped({
				...arranged(),
				chapters: [{ id: id(1) }, { id: id(1) }],
			});
			// 20,001 ranges in one event (each hold within parseRanges' 1,000).
			const many = (count: number) =>
				Array.from({ length: count }, (_, i): [number, number] => [
					2 * i + 1,
					2 * i + 2,
				]);
			const holds = (total: number) => {
				const files = [];
				for (let left = total; left > 0; left -= 1000) {
					files.push({ path: "a", new: many(Math.min(1000, left)) });
				}
				return [{ chapter: id(1), files }];
			};
			expect(read({ ...set(), holds: holds(20_000) })).toHaveLength(1);
			dropped({ ...set(), holds: holds(20_001) });
			dropped({ ...carried(), holds: holds(20_001) });
			dropped({ ...placed(), moves: holds(20_001) });
		});

		it("a patchset or from that is not a snapshot id", () => {
			for (const e of all()) {
				dropped({ ...e, patchset: "" });
				dropped({ ...e, patchset: 3 });
				const { patchset: _, ...rest } = e;
				dropped(rest);
			}
			dropped({ ...carried(), from: "" });
			dropped({ ...carried(), from: null });
		});

		it("a chapter that is neither an id nor (for chapter-text) overview", () => {
			dropped({ ...text(), chapter: "Chapter 1" });
			dropped({ ...text(), chapter: id(1).toUpperCase() });
			dropped({
				...placed(),
				moves: [{ chapter: "overview", files: [{ path: "a", new: [[1, 2]] }] }],
			});
			dropped({
				...set(),
				holds: [{ chapter: "x", files: [{ path: "a", new: [[1, 2]] }] }],
			});
			dropped({ ...set(), flow: [{ step: "s", chapter: "1.2" }] });
		});

		it("a chapter-text with the wrong fields, or none", () => {
			dropped({ ...text(), overview: "O" });
			dropped({ ...text(), flow: [] });
			dropped({ ...text(), chapter: "overview" });
			dropped({
				...text(),
				chapter: "overview",
				title: undefined,
				intro: "I",
			});
			dropped({ ...text(), title: undefined });
			dropped({ ...text(), title: 3 });
		});

		it("a hold whose ranges parseRanges refuses", () => {
			const hold = (file: object) => ({
				...set(),
				holds: [{ chapter: id(1), files: [{ path: "a", ...file }] }],
			});
			dropped(hold({ new: [[2, 1]] }));
			dropped(hold({ new: [[1, 1.5]] }));
			dropped(hold({ new: "1-2" }));
			dropped(hold({ new: [[0, 2]] }));
			dropped(hold({ old: [[-1, 2]] }));
			dropped(hold({ new: many1001() }));
			dropped(hold({}));
			dropped(hold({ new: [] }));
			dropped(hold({ new: [[1, 2]], test: false }));
		});

		it("a path that line-marks would refuse", () => {
			for (const path of ["", 3, null, undefined]) {
				dropped({
					...placed(),
					moves: [{ chapter: id(1), files: [{ path, new: [[1, 2]] }] }],
				});
			}
		});

		it("each rule of the parser on its own", () => {
			const hold = { chapter: null, files: [{ path: "a", new: [[1, 2]] }] };
			// A set's or a carry's hold never names null.
			dropped({ ...set(), holds: [hold] });
			dropped({ ...carried(), holds: [hold] });
			// closed and housekeeping are true or absent.
			dropped({
				...set(),
				chapters: [{ id: id(1), title: "T", intro: "", closed: { a: 1 } }],
			});
			dropped({
				...set(),
				chapters: [{ id: id(1), title: "T", intro: "", housekeeping: "yes" }],
			});
			// Texts are strings.
			dropped({ ...set(), overview: 3 });
			dropped({ ...set(), overview: { a: 1 } });
			const overview = { ...text(), chapter: "overview", title: undefined };
			dropped({ ...overview, overview: 3 });
			dropped({ ...text(), intro: 3 });
			// A chapter-text's overview and flow have the set's limits.
			expect(read({ ...overview, overview: "o".repeat(3000) })).toHaveLength(1);
			dropped({ ...overview, overview: "o".repeat(3001) });
			dropped({
				...overview,
				flow: Array.from({ length: 31 }, () => ({ step: "s" })),
			});
			dropped({ ...overview, flow: [{ step: "s".repeat(121) }] });
			// "overview" takes no title or intro, and needs a text.
			dropped({ ...overview, overview: "O", title: "T" });
			dropped({ ...overview, overview: "O", intro: "I" });
			dropped(overview);
			// A mark key on a flow step, or on a hold or move group itself.
			dropped({ ...set(), flow: [{ step: "s", state: "reviewed" }] });
			dropped({ ...set(), holds: [{ ...set().holds[0], reviewed: true }] });
			dropped({ ...placed(), moves: [{ ...placed().moves[0], lines: 1 }] });
			// A rows-placed moves something: one move at least, each with a file.
			dropped({ ...placed(), moves: [] });
			dropped({ ...placed(), moves: [{ chapter: id(1), files: [] }] });
			dropped({
				...placed(),
				moves: [{ chapter: null, files: [] }, placed().moves[0]],
			});
			// A set's or a carry's hold with no files stays (a chapter emptied).
			expect(
				read({ ...set(), holds: [{ chapter: id(1), files: [] }] }),
			).toHaveLength(1);
		});

		it("a chapters-set with no chapters but texts or holds", () => {
			const empty = { ...set(), chapters: [], flow: [], holds: [] };
			expect(read({ ...empty, overview: "" })).toHaveLength(1);
			dropped(empty);
			dropped({ ...empty, overview: "", flow: [{ step: "s" }] });
			dropped({
				...empty,
				overview: "",
				holds: [{ chapter: id(1), files: [{ path: "a", new: [[1, 2]] }] }],
			});
		});
	});

	describe("validateForWrite", () => {
		it("accepts each type by its writers", () => {
			for (const e of all()) expect(() => validateForWrite(e)).not.toThrow();
		});

		it("refuses chapters-carried by human", () => {
			expect(() => validateForWrite(carried("human"))).toThrow(
				"chapters-carried events must be written by auto (the engine)",
			);
		});

		it("refuses the other four by auto", () => {
			for (const e of [set(), text(), arranged(), placed()]) {
				expect(() =>
					validateForWrite({ ...e, by: "auto" } as CrbEvent),
				).toThrow(`${e.type} events must be written by a human or ai`);
			}
		});

		it("refuses an ai chapters-set without agent", () => {
			const { agent: _, ...rest } = set("ai") as { agent?: unknown };
			expect(() => validateForWrite(rest as CrbEvent)).toThrow(
				"chapters-set events by ai must name their agent",
			);
		});

		it("refuses a chapters-set over a limit, naming it", () => {
			expect(() =>
				validateForWrite({ ...set(), overview: "o".repeat(3001) } as CrbEvent),
			).toThrow("an overview of 3,001 characters: at most 3,000");
		});

		it("refuses a rows-placed move with no files", () => {
			expect(() =>
				validateForWrite({
					...placed(),
					moves: [{ chapter: id(1), files: [] }],
				} as CrbEvent),
			).toThrow("Refusing to write an invalid rows-placed event");
		});

		it("refuses each type over the size cap, by name, and writes one at it", () => {
			// A path long enough to bring the JSON to the cap exactly; no
			// chapters limit counts a path's length.
			const at = (e: ChaptersEvent, extra: number): CrbEvent => {
				const withPath = (path: string) =>
					JSON.parse(
						JSON.stringify(e).replace('"src/a.ts"', JSON.stringify(path)),
					) as CrbEvent;
				const size = Buffer.byteLength(JSON.stringify(withPath("")));
				return withPath("p".repeat(MAX_EVENT_BYTES - size + extra));
			};
			for (const e of [set(), placed(), carried()]) {
				expect(Buffer.byteLength(JSON.stringify(at(e, 0)))).toBe(
					MAX_EVENT_BYTES,
				);
				expect(() => validateForWrite(at(e, 0))).not.toThrow();
				expect(() => validateForWrite(at(e, 1))).toThrow(
					`Refusing to write a ${e.type} event over its size cap`,
				);
				// Read back as written: the cap is the writer's, as for line-marks.
				expect(read(at(e, 1))).toHaveLength(1);
			}
			// The cap is in bytes: 3-byte characters under it counted in
			// characters and over it in bytes are refused.
			const wide = JSON.parse(
				JSON.stringify(set()).replace(
					'"src/a.ts"',
					JSON.stringify("\u20ac".repeat(MAX_EVENT_BYTES / 2)),
				),
			) as CrbEvent;
			expect(JSON.stringify(wide).length).toBeLessThan(MAX_EVENT_BYTES);
			expect(() => validateForWrite(wide)).toThrow(
				"Refusing to write a chapters-set event over its size cap",
			);
			// The other two carry no path: over the cap here through a patchset run long.
			for (const e of [text(), arranged()]) {
				const huge = {
					...e,
					patchset: "p".repeat(MAX_EVENT_BYTES),
				} as CrbEvent;
				expect(() => validateForWrite(huge)).toThrow(
					`Refusing to write a ${e.type} event over its size cap`,
				);
			}
		});

		it("refuses a mark field", () => {
			expect(() =>
				validateForWrite({
					...placed(),
					state: "reviewed",
				} as unknown as CrbEvent),
			).toThrow("chapters events never carry a mark (state)");
			expect(() =>
				validateForWrite({
					...placed(),
					moves: [
						{ chapter: null, files: [{ path: "a", new: [[1, 2]], lines: 1 }] },
					],
				} as unknown as CrbEvent),
			).toThrow("chapters events never carry a mark (lines)");
		});
	});

	describe("ts: an integer from 0 to well inside what a ULID holds", () => {
		it("is 2^47 ms", () => {
			expect(MAX_CHAPTERS_TS).toBe(140737488355328);
		});

		it("reads and writes each type at the ceiling", () => {
			for (const e of all()) {
				const top = { ...e, ts: MAX_CHAPTERS_TS } as CrbEvent;
				expect(back(top), e.type).toMatchObject({ ts: MAX_CHAPTERS_TS });
				expect(() => validateForWrite(top), e.type).not.toThrow();
			}
		});

		it("an id still encodes after an event that can't be stamped", () => {
			// The ulid factory keeps the latest time it saw, even one it then
			// fails to encode: newEvent refuses it first.
			const text = (ts: number) => () =>
				newEvent(
					"chapter-text",
					"dan",
					{ patchset: "p", chapter: "overview", overview: "x" },
					"human",
					ts,
				);
			expect(text(2 ** 48)).toThrow();
			const mark = newEvent("line-marks", "dan", { patchset: "p", files: [] });
			expect(mark.id).toMatch(/^[0-9a-z]{26}$/);
			expect(text(2 ** 48)).toThrow(
				"An event's time must be an integer from 0 to 281474976710655 ms, not 281474976710656",
			);
			for (const ts of [-1, 1.5]) expect(text(ts)).toThrow("An event's time");
		});

		it("drops each type past the ceiling, below 0 or fractional, and refuses to write it", () => {
			for (const e of all()) {
				for (const ts of [MAX_CHAPTERS_TS + 1, -1, 1.5]) {
					const bad = { ...e, ts } as CrbEvent;
					expect(read(bad), `${e.type} at ${ts}`).toEqual([]);
					expect(() => validateForWrite(bad), `${e.type} at ${ts}`).toThrow(
						`${e.type} events need a ts from 0 to ${MAX_CHAPTERS_TS}`,
					);
				}
			}
		});
	});
});

function many1001(): [number, number][] {
	return Array.from({ length: 1001 }, (_, i) => [2 * i + 1, 2 * i + 2]);
}
