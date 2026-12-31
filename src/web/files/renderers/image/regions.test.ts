import { describe, expect, it } from "vitest";
import { BUBBLE_W, placeBubble, placeBubbles, placeRemove } from "./bubbles";
import {
	boxCovered,
	boxesOn,
	boxStyle,
	commentOff,
	drawnOn,
	drawnRegion,
	numberRegions,
	placeRegion,
	type RegionView,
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

	const sized = (
		old: { w: number; h: number } | undefined,
		new_: { w: number; h: number } | undefined,
		shown: readonly ("old" | "new")[] = ["old", "new"],
	): RegionView => ({
		ready: true,
		shown,
		sizes: { ...(old ? { old } : {}), ...(new_ ? { new: new_ } : {}) },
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
			drafts: [
				{
					id: "d1",
					sending: false,
					region: {
						side: "new" as const,
						commit: OID,
						x: 2,
						y: 2,
						w: 50,
						h: 50,
					},
				},
			],
			asked: [
				{
					id: "q1",
					region: { side: "old" as const, commit: OLD, x: 0, y: 0, w: 1, h: 1 },
				},
			],
			commits: { old: OLD, new: OID },
		};
		const ten = { w: 10, h: 10 };
		const onNew = boxesOn(regions, "new", sized(ten, ten));
		expect(onNew.map((b) => [b.key, b.kind, b.outdated])).toEqual([
			["new-here", "thread", false],
			["new-older", "thread", true],
			["draft-d1", "draft", false],
		]);
		// The draft's box, clamped.
		expect(onNew[2]?.region).toMatchObject({ x: 2, y: 2, w: 8, h: 8 });
		expect(
			boxesOn(regions, "old", sized(ten, ten)).map((b) => [b.key, b.outdated]),
		).toEqual([
			["new-on-old", false],
			["old", false],
			["agent-q1", false],
		]);
		// Only the after image shown (an added one): its own boxes.
		expect(
			boxesOn(regions, "new", sized(undefined, ten, ["new"])).map((b) => b.key),
		).toEqual(["new-here", "new-older", "new-on-old", "draft-d1"]);
	});

	it("a comment is drawn on exactly one image, or is the list's: no image, one still loading, its side not shown, no size, off it", () => {
		const commits = { old: OLD, new: OID };
		const ten = { w: 10, h: 10 };
		const region = (more: object) => ({
			side: "new" as const,
			commit: OID,
			x: 1,
			y: 1,
			w: 4,
			h: 4,
			...more,
		});
		const both = sized(ten, ten);
		expect(drawnOn(region({}), commits, both)?.side).toBe("new");
		expect(drawnOn(region({}), commits, null)).toBeNull();
		expect(drawnOn(region({}), commits, { ...both, ready: false })).toBeNull();
		expect(
			drawnOn(
				region({ side: "old" }),
				{ new: THIRD },
				sized(undefined, ten, ["new"]),
			),
		).toBeNull();
		expect(drawnOn(region({}), commits, sized(ten, undefined))).toBeNull();
		expect(drawnOn(region({ x: 500 }), commits, both)).toBeNull();
		// What draws the boxes and what fills the list agree, whatever the view.
		const threads = numberRegions([
			thread("a", "1", {}),
			thread("b", "2", { side: "old", commit: THIRD }),
			thread("c", "3", { x: 9 }),
			thread("d", "4", { x: 10 }),
		]);
		for (const view of [
			null,
			both,
			{ ...both, ready: false },
			sized(ten, undefined),
			sized(undefined, ten, ["new"]),
			sized(ten, undefined, ["old"]),
		]) {
			const on = (["old", "new"] as const).flatMap((side) =>
				boxesOn({ threads, drafts: [], commits }, side, view).map((b) => b.key),
			);
			const list = threads
				.filter((t) => !drawnOn(t.region, commits, view))
				.map((t) => t.id);
			expect([...on, ...list].sort(), JSON.stringify(view)).toEqual([
				"a",
				"b",
				"c",
				"d",
			]);
		}
	});

	it("a box is covered once the other image is over all of it", () => {
		const stage = { w: 200 };
		const box = { x: 100, w: 50 };
		expect(boxCovered(box, stage, { from: 0, to: 100 })).toBe(false);
		expect(boxCovered(box, stage, { from: 60, to: 100 })).toBe(false);
		expect(boxCovered(box, stage, { from: 75, to: 100 })).toBe(true);
		expect(boxCovered(box, stage, { from: 0, to: 50 })).toBe(true);
		expect(boxCovered(box, stage, { from: 0, to: 0 })).toBe(true);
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
		};
		const view = sized({ w: 200, h: 100 }, { w: 100, h: 50 });
		const [box] = boxesOn(regions, "new", view);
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
		expect(boxesOn(big, "new", view)[0]?.region).toMatchObject({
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

	it("why Comment is off: only a reason that is one; loading while it is read, an error once it failed", () => {
		expect(commentOff({ ok: true, loaded: true })).toBeUndefined();
		expect(commentOff({ ok: "Comment on file", loaded: false })).toBe(
			"Loading…",
		);
		expect(commentOff({ ok: "Writing is off", loaded: true })).toBe(
			"Writing is off",
		);
		expect(
			commentOff({ ok: "Comment on file", loaded: false, failed: true }),
		).toBe("The PR didn't load: refresh to comment");
	});
});

describe("bubbles over the image (CAR-165)", () => {
	const box = { left: 100, top: 50, width: 40, height: 30 };

	it("beside its box where there is room: right, else left, from the box's top", () => {
		expect(placeBubble(box, { w: 1000, h: 600 }, 800)).toMatchObject({
			left: 148,
			top: 50,
			width: BUBBLE_W,
		});
		expect(
			placeBubble({ ...box, left: 900 }, { w: 1000, h: 600 }, 800),
		).toMatchObject({ left: 900 - 8 - BUBBLE_W, top: 50 });
	});

	it("under its box, inside the width, where there is none; over all of a phone's width", () => {
		expect(
			placeBubble({ ...box, left: 300 }, { w: 600, h: 600 }, 800),
		).toMatchObject({ left: 600 - 4 - BUBBLE_W, top: 88 });
		expect(placeBubble(box, { w: 340, h: 600 }, 800)).toMatchObject({
			left: 4,
			top: 88,
			width: 332,
		});
	});

	it("never beside its box over another box's badge where it can go elsewhere", () => {
		const other = { left: 200, top: 100, width: 50, height: 50 };
		const area = { w: 1000, h: 600 };
		// The right side is taken: left has no room, so under.
		expect(placeBubble(box, area, 800, 8, [other])).toMatchObject({
			left: 100,
			top: 88,
		});
		// Left is free: left.
		const mid = { ...box, left: 500 };
		expect(
			placeBubble(mid, area, 800, 8, [{ ...other, left: 600 }]),
		).toMatchObject({ left: 500 - 8 - BUBBLE_W, top: 50 });
	});

	it("never over an earlier bubble's header: it goes down a header, however many share a place", () => {
		const at = placeBubbles(
			["a", "b", "c"].map((key, i) => ({
				key,
				box: { ...box, top: 50 + i * 5 },
				removable: false,
			})),
			{ w: 340, h: 600 },
			800,
		);
		expect([...at.values()].map((p) => p.top)).toEqual([88, 136, 184]);
	});

	it("over the lower part of a box taller than half the screen", () => {
		expect(
			placeBubble({ ...box, height: 3000 }, { w: 340, h: 4000 }, 800).top,
		).toBe(450);
	});

	it("as tall as the room under it, at least enough to reply in, never most of the screen", () => {
		const h = (areaH: number) =>
			placeBubble(box, { w: 1000, h: areaH }, 800).maxHeight;
		expect(h(100)).toBe(320);
		expect(h(450)).toBe(400);
		expect(h(5000)).toBe(560);
	});

	it("the ✕ on a box's corner is wholly inside, whatever edge the box is on", () => {
		const area = { w: 340, h: 200 };
		expect(placeRemove(box, area)).toEqual({ left: 120, top: 30 });
		expect(
			placeRemove({ left: 338, top: 0, width: 2, height: 2 }, area),
		).toEqual({ left: 300, top: 0 });
		expect(
			placeRemove({ left: 0, top: 199, width: 1, height: 1 }, area),
		).toEqual({ left: 0, top: 160 });
	});
});
