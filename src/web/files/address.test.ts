import { describe, expect, it } from "vitest";
import { MAX_LINE } from "../../shared/codeRef";
import { parseSearch, stringifySearch } from "../search";
import {
	AddressSync,
	addressOfPicks,
	navToken,
	ownState,
	parseAddressSearch,
	withAddress,
} from "./address";
import { parseFilesSearch } from "./landing";
import type { PickedLine, Picks } from "./linePicks";

const at = (
	side: "LEFT" | "RIGHT",
	line: number,
	more: Partial<PickedLine> = {},
): PickedLine => ({ side, line, len: 1, hunk: "h0", path: "a.ts", ...more });

const picks = (lines: PickedLine[], path = "a.ts"): Picks => ({
	path,
	anchor: lines[0] as PickedLine,
	focus: lines[lines.length - 1] as PickedLine,
	lines,
});

/** Through the address and back, as the router writes and reads it. */
const roundTrip = (search: Record<string, unknown>) =>
	parseFilesSearch(parseSearch(stringifySearch(search).slice(1)));

describe("the address's search", () => {
	it("keeps path, line, side and a range's end through the address", () => {
		const search = {
			ps: 2,
			path: "src/a b&c.ts",
			line: 10,
			side: "LEFT" as const,
			end: 20,
			endSide: "RIGHT" as const,
		};
		expect(roundTrip(search)).toEqual(search);
		expect(roundTrip({ path: "123", line: 4, side: "RIGHT" })).toEqual({
			path: "123",
			line: 4,
			side: "RIGHT",
		});
	});

	it("drops an end without a line, and anything odd", () => {
		expect(parseFilesSearch({ path: "a", end: 4 })).toEqual({ path: "a" });
		expect(
			parseFilesSearch({ path: "a", line: 2, end: -1, endSide: "UP" }),
		).toEqual({ path: "a", line: 2 });
		expect(
			parseFilesSearch({ path: "a", line: 2, end: "3", endSide: "LEFT" }),
		).toEqual({ path: "a", line: 2, end: 3, endSide: "LEFT" });
	});

	it("a range on one side runs down, any length: a long pick survives a reload (CAR-126)", () => {
		const at = (raw: Record<string, unknown>) =>
			parseFilesSearch({ path: "a", line: "12", side: "RIGHT", ...raw });
		expect(at({ end: "20" })).toMatchObject({ line: 12, end: 20 });
		// Reversed, garbage, fractions, past any file: the first line alone.
		for (const end of ["4", "x", "13.5", "1e3x", "", String(MAX_LINE + 1)]) {
			expect(at({ end })).toEqual({ path: "a", line: 12, side: "RIGHT" });
		}
		expect(at({ end: "20012" })).toMatchObject({ end: 20012 });
		// The same side named as endSide: still one side.
		expect(at({ end: "4", endSide: "RIGHT" })).not.toHaveProperty("end");
		// Across sides the numbers don't compare: kept.
		expect(at({ end: "4", endSide: "LEFT" })).toMatchObject({
			end: 4,
			endSide: "LEFT",
		});
		// A line past any file's: no line, so no range.
		expect(
			parseFilesSearch({ path: "a", line: String(MAX_LINE + 1), end: "3" }),
		).toEqual({ path: "a" });
		expect(parseFilesSearch({ path: "a", line: "1e400" })).toEqual({
			path: "a",
		});
	});

	it("reads only the address part, and writes it in place of a landing's one-shots", () => {
		expect(
			parseAddressSearch({
				path: "a",
				line: "3",
				thread: "PRRT_x",
				moved: "true",
				ps: "1",
			}),
		).toEqual({ path: "a", line: 3 });
		expect(
			withAddress(
				{
					ps: 1,
					from: "branch",
					path: "old",
					line: 9,
					thread: "PRRT_x",
					conversation: "c",
					moved: true,
				},
				{ path: "b", line: 2, side: "RIGHT" },
			),
		).toEqual({
			ps: 1,
			head: undefined,
			from: "branch",
			path: "b",
			line: 2,
			side: "RIGHT",
		});
	});
});

describe("withAddress and the chapter's page (CAR-537)", () => {
	it("keeps chapter beside the comparison, through the address and back", () => {
		const chapter = "01jf3k8z9q2w7v5x4c6b8n0m1p";
		const next = withAddress(
			{ ps: 2, chapter, path: "old", thread: "PRRT_x" },
			{ path: "b", line: 2, side: "RIGHT" },
		);
		expect(next).toEqual({ ps: 2, chapter, path: "b", line: 2, side: "RIGHT" });
		expect(roundTrip(next as Record<string, unknown>)).toEqual(next);
		expect(withAddress({ chapter: "unplaced" }, {})).toEqual({
			chapter: "unplaced",
		});
	});
});

describe("navToken", () => {
	it("is each navigation's key, and one value for the page's own writes", () => {
		expect(navToken({ __TSR_key: "k1", key: "k1" })).toBe("k1");
		expect(navToken({ key: "k2" })).toBe("k2");
		expect(navToken({ ...ownState(), __TSR_key: "k3" })).toBe("own");
		expect(navToken(undefined)).toBe("");
	});
});

describe("addressOfPicks", () => {
	it("names one line, or a range by its first and last line", () => {
		expect(addressOfPicks(picks([at("RIGHT", 12)]))).toEqual({
			path: "a.ts",
			line: 12,
			side: "RIGHT",
		});
		expect(
			addressOfPicks(
				picks([at("RIGHT", 10), at("RIGHT", 11), at("RIGHT", 12)]),
			),
		).toEqual({ path: "a.ts", line: 10, side: "RIGHT", end: 12 });
		expect(addressOfPicks(picks([at("LEFT", 4), at("RIGHT", 5)]))).toEqual({
			path: "a.ts",
			line: 4,
			side: "LEFT",
			end: 5,
			endSide: "RIGHT",
		});
	});

	it("names a since view's old line by its base number, or no line when it has none", () => {
		expect(addressOfPicks(picks([at("LEFT", 4, { base: 40 })]))).toEqual({
			path: "a.ts",
			line: 40,
			side: "LEFT",
		});
		expect(addressOfPicks(picks([at("LEFT", 4, { base: null })]))).toEqual({
			path: "a.ts",
		});
		expect(
			addressOfPicks(
				picks([at("RIGHT", 1), at("LEFT", 4, { base: "unknown" })]),
			),
		).toEqual({ path: "a.ts" });
	});
});

describe("AddressSync", () => {
	it("writes only on a change, nothing for where it starts", () => {
		const sync = new AddressSync();
		sync.reset({ current: "a.ts", picks: null });
		expect(sync.next({ current: "a.ts", picks: null })).toBeNull();
		expect(sync.next({ current: "b.ts", picks: null })).toEqual({
			path: "b.ts",
		});
		expect(sync.next({ current: "b.ts", picks: null })).toBeNull();
		// A new picks object naming the same lines: no write.
		const p = picks([at("RIGHT", 3)], "b.ts");
		expect(sync.next({ current: "b.ts", picks: p })).toEqual({
			path: "b.ts",
			line: 3,
			side: "RIGHT",
		});
		expect(
			sync.next({ current: "b.ts", picks: { ...p, column: "RIGHT" } }),
		).toBeNull();
		// Cleared: the file alone.
		expect(sync.next({ current: "b.ts", picks: null })).toEqual({
			path: "b.ts",
		});
		// Every file closed: no file in the address.
		expect(sync.next({ current: undefined, picks: null })).toEqual({});
		expect(sync.next({ current: undefined, picks: null })).toBeNull();
	});

	it("follows a pick in another file, until the file read moves on", () => {
		const sync = new AddressSync();
		sync.reset({ current: "a.ts", picks: null });
		const p = picks([at("RIGHT", 7)], "b.ts");
		expect(sync.next({ current: "a.ts", picks: p })).toEqual({
			path: "b.ts",
			line: 7,
			side: "RIGHT",
		});
		// Scrolling into the picked file keeps the pick.
		expect(sync.next({ current: "b.ts", picks: p })).toBeNull();
		// On to another file: that file alone.
		expect(sync.next({ current: "c.ts", picks: p })).toEqual({
			path: "c.ts",
		});
		// Back in the picked file: its pick leads again.
		expect(sync.next({ current: "b.ts", picks: p })).toEqual({
			path: "b.ts",
			line: 7,
			side: "RIGHT",
		});
		expect(sync.now()).toEqual({ path: "b.ts", line: 7, side: "RIGHT" });
	});

	it("a landed pick wins over a file the observer reports first (a reload)", () => {
		const sync = new AddressSync();
		// Landed on b.ts: the page reads it; the pick comes once its lines show.
		sync.reset({ current: "b.ts", picks: null });
		const p = picks([at("RIGHT", 20), at("RIGHT", 22)], "b.ts");
		expect(sync.next({ current: "b.ts", picks: p })).toEqual({
			path: "b.ts",
			line: 20,
			side: "RIGHT",
			end: 22,
		});
		// The observer's first report: the top file, before the scroll.
		expect(sync.next({ current: "a.ts", picks: p })).toEqual({
			path: "a.ts",
		});
		// Its next one, the landed file: the pick is in the address again.
		expect(sync.next({ current: "b.ts", picks: p })).toEqual({
			path: "b.ts",
			line: 20,
			side: "RIGHT",
			end: 22,
		});
	});

	it("starts from a landed pick without writing it again", () => {
		const sync = new AddressSync();
		const p = picks([at("RIGHT", 7)]);
		// What it wants, for an address naming no file.
		expect(sync.reset({ current: "a.ts", picks: p })).toEqual({
			path: "a.ts",
			line: 7,
			side: "RIGHT",
		});
		expect(sync.next({ current: "a.ts", picks: p })).toBeNull();
	});
});
