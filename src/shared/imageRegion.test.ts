import { describe, expect, it } from "vitest";
import {
	asRegion,
	clampRegion,
	parseRegion,
	regionText,
	sameRegion,
} from "./imageRegion";

const OID = "0123456789abcdef0123456789abcdef01234567";
const r = { side: "new" as const, commit: OID, x: 1, y: 2, w: 3, h: 4 };

describe("image regions (CAR-165)", () => {
	it("round-trips through the marker's text", () => {
		expect(regionText(r)).toBe(`new@${OID}:1,2,3,4`);
		expect(parseRegion(regionText(r))).toEqual(r);
		const old = { ...r, side: "old" as const, commit: "a".repeat(64) };
		expect(parseRegion(regionText(old))).toEqual(old);
	});

	it("parses strictly: anything but exactly one region is null", () => {
		for (const text of [
			`new@${OID}:1,2,3`,
			`new@${OID}:1,2,3,4 `,
			` new@${OID}:1,2,3,4`,
			`mid@${OID}:1,2,3,4`,
			`new@${OID.slice(0, 39)}:1,2,3,4`,
			`new@${"g".repeat(40)}:1,2,3,4`,
			`new@${OID}:1,2,0,4`,
			`new@${OID}:1,2,3,-4`,
			`new@${OID}:1e3,2,3,4`,
			`new@${OID}:1,2,3,12345678`,
			`new@${OID}:1,2,3,4\n`,
		]) {
			expect(parseRegion(text), text).toBeNull();
		}
	});

	it("takes an object only when it is exactly one (requests, drafts)", () => {
		expect(asRegion(r)).toEqual(r);
		expect(asRegion({ ...r, extra: 1 })).toEqual(r);
		for (const bad of [
			null,
			[],
			"x",
			{ ...r, side: "LEFT" },
			{ ...r, commit: "HEAD" },
			{ ...r, x: -1 },
			{ ...r, w: 0 },
			{ ...r, h: 1.5 },
			{ ...r, y: "2" },
			{ ...r, w: 2_000_000 },
		]) {
			expect(asRegion(bad), JSON.stringify(bad)).toBeNull();
		}
	});

	it("clamps to the image; a box wholly off it is none", () => {
		const size = { w: 10, h: 10 };
		expect(clampRegion(r, size)).toEqual(r);
		expect(clampRegion({ ...r, x: 8, y: 9, w: 5, h: 5 }, size)).toEqual({
			...r,
			x: 8,
			y: 9,
			w: 2,
			h: 1,
		});
		expect(clampRegion({ ...r, x: 10 }, size)).toBeNull();
		expect(clampRegion({ ...r, y: 50 }, size)).toBeNull();
		expect(clampRegion(r, { w: 0, h: 0 })).toBeNull();
	});

	it("tells boxes apart", () => {
		expect(sameRegion(r, { ...r })).toBe(true);
		expect(sameRegion(r, { ...r, x: 2 })).toBe(false);
		expect(sameRegion(r, undefined)).toBe(false);
		expect(sameRegion(undefined, undefined)).toBe(true);
	});
});
