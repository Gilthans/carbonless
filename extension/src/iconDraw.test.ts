import { describe, expect, it, vi } from "vitest";
import { BADGE_COLOR } from "./badge";
import { bloomFrame } from "./marigold";

vi.mock("./icons", () => ({
	loadBases: async () => ({ default: "default-bitmap", lit: "lit-bitmap" }),
}));

import {
	type Ctx2D,
	type Dot,
	dotFor,
	drawIcon,
	iconImageData,
} from "./iconDraw";

/** A context that records its calls (and assignments) in order. */
function fake() {
	const log: [string, ...unknown[]][] = [];
	const handler: ProxyHandler<object> = {
		get:
			(_t, name: string) =>
			(...args: unknown[]) => {
				log.push([name, ...args]);
			},
		set: (_t, name: string, value) => {
			log.push([`set ${name}`, value]);
			return true;
		},
	};
	return { ctx: new Proxy({}, handler) as unknown as Ctx2D, log };
}
const names = (log: [string, ...unknown[]][]) => log.map((c) => c[0]);

describe("drawIcon", () => {
	it("draws only the base when there is no dot and no bloom", () => {
		const { ctx, log } = fake();
		drawIcon(ctx, "base" as never, null, null);
		expect(log).toEqual([
			["clearRect", 0, 0, 32, 32],
			["drawImage", "base", 0, 0, 32, 32],
		]);
	});

	it("draws the dot at the top right, after the base", () => {
		const { ctx, log } = fake();
		drawIcon(ctx, "base" as never, { color: BADGE_COLOR, glyph: "↑" }, null);
		expect(names(log).indexOf("drawImage")).toBeLessThan(
			names(log).indexOf("arc"),
		);
		const [, x, y] = log.find((c) => c[0] === "arc") ?? [];
		expect(x as number).toBeGreaterThan(16);
		expect(y as number).toBeLessThan(16);
		expect(log).toContainEqual(["set fillStyle", BADGE_COLOR]);
		expect(names(log)).toContain("stroke");
	});

	it.each(["↑", "…", "✓", "!"] as const)(
		"draws the %s glyph with strokes or arcs, never text",
		(glyph) => {
			const { ctx, log } = fake();
			drawIcon(ctx, "base" as never, { color: "#4ad894", glyph }, null);
			const n = names(log);
			expect(n).not.toContain("fillText");
			expect(
				n.includes("stroke") || n.filter((x) => x === "arc").length > 2,
			).toBe(true);
		},
	);

	it("draws the dot last, over the bloom at the bottom right", () => {
		const { ctx, log } = fake();
		drawIcon(
			ctx,
			"base" as never,
			{ color: BADGE_COLOR, glyph: "↑" },
			bloomFrame(0.5),
		);
		const n = names(log);
		expect(n.lastIndexOf("ellipse")).toBeLessThan(n.indexOf("stroke"));
		expect(log).toContainEqual(["translate", 20, 24]);
		expect(n.filter((x) => x === "ellipse")).toHaveLength(36 + 5);
	});
});

describe("dotFor", () => {
	it("the update arrow wins over a note", () => {
		expect(dotFor("1.2.3", "up_to_date")).toEqual({
			color: BADGE_COLOR,
			glyph: "↑",
		});
	});

	it("shows the note's glyph and colour otherwise", () => {
		expect(dotFor(null, "checking")).toEqual({
			color: BADGE_COLOR,
			glyph: "…",
		});
		expect(dotFor(null, "up_to_date")).toEqual({
			color: "#4ad894",
			glyph: "✓",
		});
		expect(dotFor(null, "throttled")).toEqual({
			color: BADGE_COLOR,
			glyph: "!",
		});
		expect(dotFor(null, "error")).toEqual({ color: "#ff6f8c", glyph: "!" });
	});

	it("is null with neither", () => {
		const none: Dot = dotFor(null, null);
		expect(none).toBeNull();
	});
});

describe("iconImageData", () => {
	it("draws the 32 px canvas onto the 16, never the 16 px PNG", async () => {
		const canvases: { size: number; log: [string, ...unknown[]][] }[] = [];
		class FakeCanvas {
			log: [string, ...unknown[]][] = [];
			constructor(public size: number) {
				canvases.push(this);
			}
			getContext() {
				const log = this.log;
				const size = this.size;
				return new Proxy(
					{},
					{
						get: (_t, name: string) =>
							name === "getImageData"
								? () => ({ size })
								: (...a: unknown[]) => {
										log.push([name, ...a]);
									},
						set: () => true,
					},
				);
			}
		}
		vi.stubGlobal("OffscreenCanvas", FakeCanvas);
		const out = await iconImageData("lit", null, null);
		vi.unstubAllGlobals();
		expect(out).toEqual({ "32": { size: 32 }, "16": { size: 16 } });
		const [big, small] = canvases;
		expect(big?.log).toContainEqual(["drawImage", "lit-bitmap", 0, 0, 32, 32]);
		expect(small?.log).toEqual([["drawImage", big, 0, 0, 16, 16]]);
	});
});
