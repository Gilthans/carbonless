import { describe, expect, it } from "vitest";
import {
	BLOOM_CENTER,
	BLOOM_MS,
	BLOOM_SWAP_AT,
	bloomFrame,
	FLY,
	MARIGOLD_HEX,
} from "./marigold";

describe("bloomFrame", () => {
	it("runs 650 ms and swaps the number at 35%", () => {
		expect(BLOOM_MS).toBe(650);
		expect(BLOOM_SWAP_AT).toBe(0.35);
	});

	it("starts at 20% and ends invisible", () => {
		expect(bloomFrame(0).scale).toBeCloseTo(0.2);
		expect(bloomFrame(1).opacity).toBe(0);
	});

	it("opens with a turn that unwinds, then holds, then fades after 70%", () => {
		expect(bloomFrame(0).turn).toBeLessThan(0);
		expect(bloomFrame(BLOOM_SWAP_AT).turn).toBeCloseTo(0);
		expect(bloomFrame(0.35).scale).toBeGreaterThan(bloomFrame(0.1).scale);
		expect(bloomFrame(0.7).opacity).toBe(1);
		expect(bloomFrame(0.85).opacity).toBeCloseTo(0.5);
	});

	it("draws 14 + 12 + 10 petals in hex, and a heart of r × 0.2", () => {
		const f = bloomFrame(0.5);
		expect(f.petals).toHaveLength(36);
		expect(f.petals.every((p) => /^#[0-9a-f]{6}$/.test(p.fill))).toBe(true);
		expect(f.petals[0]?.fill).toBe("#f17d25");
		expect(f.petals[14]?.fill).toBe(MARIGOLD_HEX["var(--bloom-middle)"]);
		expect(f.petals[26]?.fill).toBe("#f5b625");
		// the outer ring's petal is r × 0.5 tall, r the bloom's radius
		const r = (f.petals[0]?.ry ?? 0) / 0.5;
		expect(f.heart.r).toBeCloseTo(r * 0.2);
		expect(f.heart.fill).toBe(MARIGOLD_HEX["var(--bloom-heart)"]);
	});

	it("is centred at (20, 24), the mockup's spot by the badge", () => {
		expect(BLOOM_CENTER).toEqual({ x: 20, y: 24 });
	});

	it("flies five loose petals in the mockup's fan, size and reach", () => {
		expect(bloomFrame(0).flying.map((p) => [p.dx + 0, p.dy + 0])).toEqual(
			Array(5).fill([0, 0]),
		);
		const end = bloomFrame(0.7).flying;
		expect(end).toHaveLength(5);
		expect(end[2]?.dx).toBeCloseTo(0);
		expect(end[2]?.dy).toBeCloseTo(-FLY.reach * 0.7);
		expect(end[4]?.dx).toBeCloseTo(
			Math.cos(-Math.PI / 2 + 1.1) * FLY.reach * 0.7 * 1.3,
		);
		expect(end.every((p) => p.rx === 3.2 && p.ry === 1.6)).toBe(true);
		expect(end.map((p) => p.fill)).toEqual([
			"#f17d25",
			"#f5b625",
			"#ee1f91",
			"#f49a25",
			"#06c5c0",
		]);
		expect(bloomFrame(1).flying.every((p) => p.opacity === 0)).toBe(true);
	});

	it("clamps t outside 0..1", () => {
		expect(bloomFrame(-1).scale).toBeCloseTo(0.2);
		expect(bloomFrame(2).opacity).toBe(0);
	});
});
