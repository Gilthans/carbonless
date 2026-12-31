import { describe, expect, it } from "vitest";
import { dimension } from "../../../test/triage.js";
import { unhidden } from "../text.js";
import { PRESET_LIMITS, parsePresetFile } from "./file.js";

/** A preset's triage (CAR-604): its shape, limits and names, refused whole. */

const oid = (c: string) => c.repeat(40);

const triage = () => ({
	agent: "claude",
	analysis: {
		summary: "Adds a thing.",
		dimensions: [dimension("blast-radius", 4)],
		value: [
			{ id: "fast", title: "It is fast", details: "", sources: [] },
			{ title: "Nobody names this one", details: "", sources: [] },
		],
		safety: [
			{
				id: "tested",
				title: "It is tested",
				details: "",
				sources: [{ file: "a.txt", range: [1, 2] }],
			},
		],
		asks: [{ id: "more-tests", text: "Please add a test" }],
		recommendation: { path: "prepare", reason: "It is large" },
	},
	edits: [
		{
			target: { kind: "dimension", id: "blast-radius" },
			field: "score",
			value: 2,
		},
		{ target: { kind: "value", id: "fast" }, removed: true },
		{ target: { kind: "ask", id: "mine" }, added: true, value: "Say why" },
		{
			target: { kind: "ask", id: "mine" },
			field: "text",
			value: "Say why, please",
		},
	],
	path: "quick",
});

/** The second patch set's: it keeps items of the first and answers its asks. */
const second = () => ({
	agent: "claude",
	analysis: {
		...triage().analysis,
		value: [{ id: "fast", title: "It is faster", details: "", sources: [] }],
		safety: [],
		asks: [],
		suggestions: [
			{
				target: { kind: "value", id: "fast" },
				field: "presence",
				why: "It is measured now",
			},
		],
		previousAsks: [
			{ ask: "more-tests", status: "answered", why: "Added", sources: [] },
			{ ask: "mine", status: "open", why: "", sources: [] },
		],
	},
});

// biome-ignore lint/suspicious/noExplicitAny: a test breaks the shape on purpose
type Loose = any;
const parse = (one: unknown, two?: unknown) =>
	parsePresetFile(
		new TextEncoder().encode(
			JSON.stringify({
				v: 1,
				patchsets: [
					{ head: oid("a"), base: oid("b"), marks: [], triage: one },
					{ head: oid("c"), base: oid("b"), marks: [], triage: two },
				],
			}),
		),
	);
const broken = (f: (one: Loose, two: Loose) => void) => {
	const one: Loose = triage();
	const two: Loose = second();
	f(one, two);
	return parse(one, two);
};

describe("a preset's triage in the file", () => {
	it("reads one on each patch set, its names as they are", async () => {
		expect(await parse(triage(), second())).toEqual({
			preset: {
				v: 1,
				patchsets: [
					{ head: oid("a"), base: oid("b"), marks: [], triage: triage() },
					{ head: oid("c"), base: oid("b"), marks: [], triage: second() },
				],
			},
		});
	});

	it("a patch set without one has none", async () => {
		const read = await parse(undefined, undefined);
		if (!("preset" in read)) throw new Error(read.error);
		expect(read.preset.patchsets.map((p) => "triage" in p)).toEqual([
			false,
			false,
		]);
	});

	it.each<[string, (one: Loose, two: Loose) => void, RegExp]>([
		["an unknown key", (t) => (t.agnet = "x"), /^patch set 1 triage: .*agnet/],
		[
			"a head: crb knows the patch set's",
			(t) => (t.analysis.head = oid("a")),
			/^patch set 1 triage: analysis: .*head/,
		],
		[
			"a mark's key",
			(t) => (t.analysis.value[0].reviewed = true),
			/^patch set 1 triage: analysis\.value\.0: .*reviewed/,
		],
		[
			"an edit's analysis: crb knows it",
			(t) => (t.edits[0].analysis = null),
			/^patch set 1 triage: edits\.0: .*analysis/,
		],
		["null", (t) => (t.analysis = null), /^patch set 1 triage: analysis: /],
		["no agent", (t) => (t.agent = " "), /^patch set 1 triage: an empty agent/],
		[
			"a long agent",
			(t) => (t.agent = "a".repeat(PRESET_LIMITS.agentChars + 1)),
			/^patch set 1 triage: an agent of 65 characters: at most 64/,
		],
		[
			"a limit passed",
			(t) => (t.analysis.value[1].title = "t".repeat(121)),
			/^patch set 1 triage: value 2: a title of 121 characters: at most 120$/,
		],
		[
			"a path outside the repository",
			(t) => (t.analysis.safety[0].sources[0].file = "../x"),
			/^patch set 1 triage: safety 1: source 1: a path outside the repository/,
		],
		[
			"a link that isn't one",
			(t) => (t.analysis.safety[0].sources = [{ link: "javascript:alert(1)" }]),
			/not http or https/,
		],
		[
			"a score that isn't one",
			(t) => (t.edits[0].value = 6),
			/^patch set 1 triage: edits\.0/,
		],
		[
			"an edit past a limit",
			(t) => (t.edits[3].value = "x".repeat(501)),
			/^patch set 1 triage: edit 4: an ask of 501 characters: at most 500$/,
		],
		[
			"a field its target hasn't",
			(t) => (t.edits[0].field = "title"),
			/^patch set 1 triage: edit 1: a dimension has no "title" to edit$/,
		],
		[
			"a dimension removed",
			(t) =>
				(t.edits[0] = {
					target: { kind: "dimension", id: "blast-radius" },
					removed: true,
				}),
			/^patch set 1 triage: edit 1: a dimension can't be removed$/,
		],
		[
			"too many edits",
			(t) =>
				(t.edits = Array.from(
					{ length: PRESET_LIMITS.editsPerPatchset + 1 },
					() => t.edits[0],
				)),
			/^patch set 1 triage: edits: /,
		],
		[
			"an edit of an item nobody named",
			(t) => (t.edits[1].target.id = "slow"),
			/^patch set 1 triage: edit 2: there is no value "slow"$/,
		],
		[
			"an edit of a later patch set's item",
			(t, u) => {
				u.analysis.value.push({
					id: "later",
					title: "Later",
					details: "",
					sources: [],
				});
				t.edits[1].target.id = "later";
			},
			/^patch set 1 triage: edit 2: there is no value "later"$/,
		],
		[
			"an evidence name used for an ask",
			(t) => (t.analysis.asks[0].id = "fast"),
			/^patch set 1 triage: ask 1: the name "fast" is taken/,
		],
		[
			"a name twice in one analysis",
			(t) => (t.analysis.safety[0].id = "fast"),
			/^patch set 1 triage: safety 1: the name "fast" is taken/,
		],
		[
			"an ask added under a taken name",
			(t) => (t.edits[2].target.id = "more-tests"),
			/^patch set 1 triage: edit 3: the name "more-tests" is taken/,
		],
		[
			"an empty name",
			(t) => (t.analysis.value[0].id = ""),
			/^patch set 1 triage: value 1: an empty name/,
		],
		[
			"a name with a bidi character",
			(t) => (t.analysis.value[0].id = "fa\u202est"),
			/^patch set 1 triage: value 1: the name "fa\\u202est" has hidden characters or spaces around it$/,
		],
		[
			"a name of two lines",
			(t) => (t.edits[2].target.id = "mi\nne"),
			/^patch set 1 triage: edit 3: the name "mi\\nne" has hidden characters/,
		],
		[
			"a suggestion on an item the analysis hasn't",
			(_, u) => (u.analysis.suggestions[0].target.id = "tested"),
			/^patch set 2 triage: suggestion 1: the analysis has no value "tested"$/,
		],
		[
			"a previous ask of its own patch set",
			(_, u) => {
				u.analysis.asks = [{ id: "new", text: "New" }];
				u.analysis.previousAsks[0].ask = "new";
			},
			/^patch set 2 triage: previous ask 1: no earlier patch set has the ask "new"$/,
		],
		[
			"a previous ask that is evidence",
			(_, u) => (u.analysis.previousAsks[0].ask = "fast"),
			/^patch set 2 triage: previous ask 1: no earlier patch set has the ask "fast"$/,
		],
	])("refuses %s", async (_, change, error) => {
		expect(await broken(change)).toEqual({
			error: expect.stringMatching(error),
		});
	});

	it("a hostile key is named in a short reason that shows its hidden characters", async () => {
		const got = await broken((t) => {
			t["\u202e".repeat(60_000)] = 1;
		});
		const { error } = got as { error: string };
		expect(error).toMatch(/^patch set 1 triage: .*\\u202e/);
		// At most 300 characters, none hidden.
		expect(error).toBe(unhidden(error, 300));
	});

	it("names like Object's own properties are names", async () => {
		const got = await broken((t) => {
			t.edits[1].target.id = "constructor";
		});
		expect(got).toEqual({
			error: 'patch set 1 triage: edit 2: there is no value "constructor"',
		});
	});
});
