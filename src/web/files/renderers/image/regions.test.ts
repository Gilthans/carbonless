import { describe, expect, it } from "vitest";
import {
	boxesOn,
	boxStyle,
	drawnRegion,
	numberRegions,
	placeRegion,
	regionDraw,
	regionLabel,
} from "./regions";
import { stageGeometry } from "./stage";

const OID = "0123456789abcdef0123456789abcdef01234567";
const OLD = "fedcba9876543210fedcba9876543210fedcba98";
const THIRD = "1111111111111111111111111111111111111111";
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

	it("a box goes on the side showing its commit, solid; else on its own side, dashed; one off the image isn't drawn", () => {
		const threads = numberRegions([
			thread("new-here", "1", { x: 1 }),
			thread("new-older", "2", { commit: THIRD }),
			// Drawn on the after image at OLD, which the before side shows now.
			thread("new-on-old", "3", { commit: OLD }),
			thread("old", "4", { side: "old", commit: OLD }),
			thread("off", "5", { x: 500 }),
		]);
		const regions = {
			threads,
			drafts: [{ side: "new" as const, commit: OID, x: 2, y: 2, w: 50, h: 50 }],
			asked: [
				{
					id: "q1",
					region: { side: "old" as const, commit: OLD, x: 0, y: 0, w: 1, h: 1 },
				},
			],
			commits: { old: OLD, new: OID },
			draw: "off",
		};
		const both = ["old", "new"] as const;
		const onNew = boxesOn(regions, "new", { w: 10, h: 10 }, both);
		expect(onNew.map((b) => [b.key, b.kind, b.outdated])).toEqual([
			["new-here", "thread", false],
			["new-older", "thread", true],
			["draft-0", "draft", false],
		]);
		// The draft's box, clamped.
		expect(onNew[2]?.region).toMatchObject({ x: 2, y: 2, w: 8, h: 8 });
		expect(
			boxesOn(regions, "old", { w: 10, h: 10 }, both).map((b) => [
				b.key,
				b.outdated,
			]),
		).toEqual([
			["new-on-old", false],
			["old", false],
			["agent-q1", false],
		]);
		// Only the after image shown (an added one): its own boxes; one on a
		// side not shown isn't drawn.
		expect(
			boxesOn(regions, "new", { w: 10, h: 10 }, ["new"]).map((b) => b.key),
		).toEqual(["new-here", "new-older", "new-on-old", "draft-0"]);
		// No size (not loaded, an SVG with none): nothing drawn.
		expect(boxesOn(regions, "new", undefined, both)).toEqual([]);
		expect(boxesOn(undefined, "new", { w: 10, h: 10 }, both)).toEqual([]);
	});

	it("placeRegion: the exact commit wins over the side label, both ways", () => {
		const commits = { old: OLD, new: OID };
		const both = ["old", "new"] as const;
		// The since view: a box drawn on the after image at PS1 (OLD), PS1 on the left.
		expect(placeRegion({ side: "new", commit: OLD }, commits, both)).toEqual({
			side: "old",
			outdated: false,
		});
		// The full diff of PS1: a box drawn on the before image in a since view at PS1.
		expect(placeRegion({ side: "old", commit: OID }, commits, both)).toEqual({
			side: "new",
			outdated: false,
		});
		// Neither side's commit: its own side, flagged.
		expect(placeRegion({ side: "old", commit: THIRD }, commits, both)).toEqual({
			side: "old",
			outdated: true,
		});
		// Its own side not shown, nor its commit: nowhere.
		expect(placeRegion({ side: "old", commit: THIRD }, commits, ["new"])).toBe(
			null,
		);
	});

	it("a size-changed image: a box on the smaller side is placed in percent of the larger stage, pinned top-left", () => {
		// Before 200×100, after 100×50 (the stage is the larger: 200×100).
		const g = stageGeometry(
			{ w: 200, h: 100 },
			{ w: 100, h: 50 },
			Number.POSITIVE_INFINITY,
		);
		const regions = {
			threads: numberRegions([
				thread("t", "1", { x: 20, y: 10, w: 60, h: 30 }),
			]),
			drafts: [],
			commits: { new: OID },
			draw: "off",
		};
		const [box] = boxesOn(regions, "new", { w: 100, h: 50 }, ["old", "new"]);
		expect(box && boxStyle(box.region, g)).toEqual({
			left: "10%",
			top: "10%",
			width: "30%",
			height: "30%",
		});
		// A box past the smaller image's edge is clipped to it.
		const big = {
			...regions,
			threads: numberRegions([
				thread("t", "1", { x: 80, y: 40, w: 60, h: 30 }),
			]),
		};
		expect(
			boxesOn(big, "new", { w: 100, h: 50 }, ["new"])[0]?.region,
		).toMatchObject({
			x: 80,
			y: 40,
			w: 20,
			h: 10,
		});
	});

	it("a thread's labels name the image its box is on: a since-view box drawn on the after image at PS1 reads 'on the before image'", () => {
		const [t] = numberRegions([thread("t", "1", { commit: OLD })], {
			commits: { old: OLD, new: OID },
			shown: ["old", "new"],
		});
		expect(t?.shownOn).toBe("old");
		expect(t && regionLabel(t)).toBe("Region 1 on the before image");
		// Neither side its commit: its own side.
		const [u] = numberRegions([thread("u", "1", { commit: THIRD })], {
			commits: { old: OLD, new: OID },
			shown: ["old", "new"],
		});
		expect(u && regionLabel(u)).toBe("Region 1 on the after image");
	});

	it("draw mode's start: only when a comment can be made; while that is read, it says so, never a reason that isn't one", () => {
		const start = () => {};
		expect(regionDraw({ ok: true, loaded: true }, start)).toBe(start);
		expect(regionDraw({ ok: "Comment on file", loaded: false }, start)).toBe(
			"Loading…",
		);
		expect(regionDraw({ ok: "Writing is off", loaded: true }, start)).toBe(
			"Writing is off",
		);
		// The read failed: never "Loading…".
		expect(
			regionDraw({ ok: "Comment on file", loaded: false, failed: true }, start),
		).toBe("The PR didn't load: refresh to comment");
	});
});
