import { describe, expect, it } from "vitest";
import { boxesOn, boxStyle, drawnRegion, numberRegions } from "./regions";
import { stageGeometry } from "./stage";

const OID = "0123456789abcdef0123456789abcdef01234567";
const OLD = "fedcba9876543210fedcba9876543210fedcba98";
const thread = (id: string, createdAt: string, region: object | undefined) => ({
	id,
	createdAt,
	subject: "file" as const,
	resolved: false,
	...(region
		? {
				region: {
					side: "new" as const,
					commit: OID,
					x: 0,
					y: 0,
					w: 4,
					h: 4,
					...region,
				},
			}
		: {}),
});

describe("region boxes on the stage (CAR-165)", () => {
	it("a box sits at its pixels in percent of the stage, so Fit, 1:1 and any width agree", () => {
		// Before 200×100, after 100×50: the stage is 200×100 image pixels.
		const g = stageGeometry(
			{ w: 200, h: 100 },
			{ w: 100, h: 50 },
			Number.POSITIVE_INFINITY,
		);
		expect(boxStyle({ x: 50, y: 25, w: 100, h: 50 }, g)).toEqual({
			left: "25%",
			top: "25%",
			width: "50%",
			height: "50%",
		});
	});

	it("a drawn box is in the image's own pixels, whole, clamped to that side's image", () => {
		const g = stageGeometry(
			{ w: 200, h: 100 },
			{ w: 100, h: 50 },
			Number.POSITIVE_INFINITY,
		);
		// Corners in any order; fractions of the stage.
		expect(
			drawnRegion(
				{ x: 0.5, y: 0.5 },
				{ x: 0.25, y: 0.1 },
				g,
				{ w: 200, h: 100 },
				"old",
				OLD,
			),
		).toEqual({ side: "old", commit: OLD, x: 50, y: 10, w: 50, h: 40 });
		// On the smaller after image: clipped to it.
		expect(
			drawnRegion(
				{ x: 0.25, y: 0.25 },
				{ x: 0.9, y: 0.9 },
				g,
				{ w: 100, h: 50 },
				"new",
				OID,
			),
		).toEqual({ side: "new", commit: OID, x: 50, y: 25, w: 50, h: 25 });
		// Wholly past it: no box.
		expect(
			drawnRegion(
				{ x: 0.6, y: 0.6 },
				{ x: 0.9, y: 0.9 },
				g,
				{ w: 100, h: 50 },
				"new",
				OID,
			),
		).toBeNull();
	});

	it("numbers region threads by when they were made; others aren't numbered", () => {
		const n = numberRegions([
			thread("b", "2026-01-02T00:00:00Z", {}),
			thread("plain", "2026-01-01T00:00:00Z", undefined),
			thread("a", "2026-01-01T00:00:00Z", {}),
			{
				...thread("line", "2026-01-01T00:00:00Z", {}),
				subject: "line" as const,
			},
		]);
		expect(n.map((t) => [t.id, t.n])).toEqual([
			["a", 1],
			["b", 2],
		]);
	});

	it("each side shows its own boxes, clamped; a box from another commit is outdated; one off the image isn't drawn", () => {
		const threads = numberRegions([
			thread("new-here", "1", { x: 1 }),
			thread("new-older", "2", { commit: OLD }),
			thread("old", "3", { side: "old", commit: OLD }),
			thread("off", "4", { x: 500 }),
		]);
		const regions = {
			threads,
			drafts: [{ side: "new" as const, commit: OID, x: 2, y: 2, w: 50, h: 50 }],
			commits: { old: OLD, new: OID },
			draw: "off",
		};
		const onNew = boxesOn(regions, "new", { w: 10, h: 10 });
		expect(onNew.map((b) => [b.thread?.id ?? "draft", b.outdated])).toEqual([
			["new-here", false],
			["new-older", true],
			["draft", false],
		]);
		// The draft's box, clamped.
		expect(onNew[2]?.region).toMatchObject({ x: 2, y: 2, w: 8, h: 8 });
		expect(
			boxesOn(regions, "old", { w: 10, h: 10 }).map((b) => b.thread?.id),
		).toEqual(["old"]);
		// No size (not loaded, an SVG with none): nothing drawn.
		expect(boxesOn(regions, "new", undefined)).toEqual([]);
		expect(boxesOn(undefined, "new", { w: 10, h: 10 })).toEqual([]);
	});
});
