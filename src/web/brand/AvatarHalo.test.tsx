// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Avatar as RowAvatar } from "../home/PrRow";
import { Avatar } from "../threads/people";
import { AvatarHalo, haloSeed, haloShape, LOGO_DROP } from "./AvatarHalo";

afterEach(cleanup);

describe("haloShape: three logo drops in each corner, pointing out", () => {
	it("is the logo's own paint drop, path for path", () => {
		const logo = readFileSync(resolve(import.meta.dirname, "logo.svg"), "utf8");
		expect(logo).toContain(`d="${LOGO_DROP}"`);
	});

	for (const size of [14, 16, 18, 20, 32]) {
		it(`${size}px: a main drop and two smaller side drops a corner, in one colour, all inside the square`, () => {
			const s = haloShape(size);
			const r = size / 2;
			expect(s.drops).toHaveLength(12);
			const mains = s.drops.filter((d) => !d.side);
			const sides = s.drops.filter((d) => d.side);
			expect(mains).toHaveLength(4);
			expect(sides).toHaveLength(8);
			for (const m of mains) {
				// On its corner's diagonal, its tip past the face.
				expect(Math.abs(Math.abs(m.x) - Math.abs(m.y))).toBeLessThan(0.01);
				expect(Math.hypot(m.x, m.y)).toBeGreaterThan(s.face);
				const q = `${Math.sign(m.x)}${Math.sign(m.y)}`;
				const mine = sides.filter(
					(d) => `${Math.sign(d.x)}${Math.sign(d.y)}` === q,
				);
				// Two side drops in its corner: smaller, its colour, fanned
				// either side of the diagonal.
				expect(mine).toHaveLength(2);
				for (const d of mine) {
					expect(d.paint).toBe(m.paint);
					expect(d.scale).toBeLessThanOrEqual(m.scale * 0.7 + 0.002);
					expect(d.scale).toBeGreaterThan(m.scale * 0.45);
					expect(Math.hypot(d.x, d.y)).toBeGreaterThan(s.face);
				}
				expect(new Set(mine.map((d) => d.angle)).size).toBe(2);
			}
			// Every tip inside the square.
			for (const d of s.drops) {
				expect(Math.abs(d.x)).toBeLessThanOrEqual(r);
				expect(Math.abs(d.y)).toBeLessThanOrEqual(r);
			}
			// The main drop's round end: inside the square, its outer half past the face.
			expect(s.belly.at * Math.SQRT1_2 + s.belly.r).toBeLessThanOrEqual(r);
			expect(s.belly.at + s.belly.r).toBeGreaterThan(s.face);
			expect(s.tip).toBeGreaterThan(s.belly.at);
			// The clip cuts out a circle at least the face's own.
			expect(s.face).toBeGreaterThanOrEqual(r);
		});
	}

	it("the side drops stand beside the main one, not under it", () => {
		for (const size of [16, 18, 20, 32]) {
			const s = haloShape(size);
			const main = s.drops.find((d) => !d.side && d.x > 0 && d.y < 0);
			const sides = s.drops.filter((d) => d.side && d.x > 0 && d.y < 0);
			if (!main) throw new Error("no main drop");
			// Each side tip's distance from the diagonal (the main drop's
			// axis) is more than the main drop's widest half (its round end).
			for (const d of sides) {
				const off = Math.abs(d.x + d.y) / Math.SQRT2;
				expect(off).toBeGreaterThan(s.belly.r + 0.2);
			}
		}
	});

	it("round a ring (the viewer's): outside the ring, the same three a corner", () => {
		const s = haloShape(18, { ring: 3 });
		expect(s.drops).toHaveLength(12);
		expect(s.face).toBeGreaterThanOrEqual(9 + 3);
		for (const d of s.drops) {
			expect(Math.hypot(d.x, d.y)).toBeGreaterThan(s.face);
			// Within the square round the ring.
			expect(Math.abs(d.x)).toBeLessThanOrEqual(9 + 3.5);
			expect(Math.abs(d.y)).toBeLessThanOrEqual(9 + 3.5);
		}
	});

	it("brand colours round the square, starting per person", () => {
		expect(new Set(haloShape(20).drops.map((d) => d.paint))).toEqual(
			new Set(["magenta", "orange", "yellow", "violet"]),
		);
		expect(haloShape(18, {}, haloSeed("noa"))).toEqual(
			haloShape(18, {}, haloSeed("Noa")),
		);
		const topRight = ["noa", "dan", "eve", "ido", "octo-cat"].map(
			(l) => haloShape(20, {}, haloSeed(l)).drops.find((d) => !d.side)?.paint,
		);
		expect(new Set(topRight).size).toBeGreaterThan(1);
	});
});

describe("AvatarHalo", () => {
	it("is hidden, takes no pointer, is the avatar's own box, and clips its drops to outside the face", () => {
		const { container } = render(<AvatarHalo size={20} />);
		const svg = container.querySelector("svg");
		expect(svg?.getAttribute("aria-hidden")).toBe("true");
		expect(svg?.getAttribute("class")).toContain("pointer-events-none");
		expect(svg?.getAttribute("width")).toBe("20");
		expect(svg?.getAttribute("viewBox")).toBe("-10 -10 20 20");
		const group = svg?.querySelector("g[clip-path]");
		expect(Number(group?.getAttribute("data-clip"))).toBeGreaterThanOrEqual(10);
		// Twelve drops (three a corner), all the logo's path, all inside the
		// clipped group, edged by a canvas hairline.
		const marks = [...(svg?.querySelectorAll("[data-mark]") ?? [])];
		expect(marks).toHaveLength(12);
		expect(group?.querySelectorAll("[data-mark]")).toHaveLength(12);
		expect(svg?.querySelectorAll("[data-side]")).toHaveLength(8);
		for (const m of marks) expect(m.getAttribute("d")).toBe(LOGO_DROP);
		// No state colour (ok, bad, warn, done, accent, agent).
		expect(
			new Set(marks.map((e) => e.getAttribute("class")?.split(" ")[0])),
		).toEqual(
			new Set(["fill-magenta", "fill-orange", "fill-yellow", "fill-violet"]),
		);
	});

	it("a thread's avatar: three drops in each corner", () => {
		render(<Avatar login="noa" url="" />);
		expect(
			screen.getByTestId("avatar-halo").querySelectorAll("[data-mark=petal]"),
		).toHaveLength(12);
	});

	it("wraps the avatar in a box of its own size", () => {
		render(<Avatar login="noa" url="" size={16} />);
		const box = screen.getByTestId("haloed");
		expect(box.style.width).toBe("16px");
		expect(box.style.height).toBe("16px");
	});

	it("Home's avatar: drops, or none where halo is false (chips)", () => {
		render(<RowAvatar person={{ login: "noa", avatarUrl: "" }} halo={false} />);
		expect(screen.queryByTestId("avatar-halo")).toBeNull();
		cleanup();
		render(<RowAvatar person={{ login: "noa", avatarUrl: "" }} />);
		expect(
			screen.getByTestId("avatar-halo").querySelectorAll("[data-mark=petal]"),
		).toHaveLength(12);
	});

	it("the viewer's own: three petals a corner, outside their accent ring", () => {
		render(<RowAvatar person={{ login: "me", avatarUrl: "" }} me size={18} />);
		const own = screen.getByTestId("avatar-halo");
		expect(own.querySelectorAll("[data-mark=petal]")).toHaveLength(12);
		// Clipped to outside the ring (3px past the rim), drawn past the box.
		expect(
			Number(own.querySelector("g[clip-path]")?.getAttribute("data-clip")),
		).toBeGreaterThanOrEqual(9 + 3);
		expect(own.getAttribute("overflow")).toBe("visible");
	});
});
