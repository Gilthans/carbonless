// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Avatar as RowAvatar } from "../home/PrRow";
import { Avatar } from "../threads/people";
import { AvatarHalo, haloSeed, haloShape, LOGO_DROP } from "./AvatarHalo";

afterEach(cleanup);

describe("haloShape: one logo drop in each corner, pointing out", () => {
	it("is the logo's own paint drop, path for path", () => {
		const logo = readFileSync(resolve(import.meta.dirname, "logo.svg"), "utf8");
		expect(logo).toContain(`d="${LOGO_DROP}"`);
	});

	for (const size of [14, 16, 18, 20, 32]) {
		it(`${size}px: a drop a corner, inside the square, its tip out along the diagonal past the face`, () => {
			const s = haloShape(size);
			const r = size / 2;
			expect(s.drops).toHaveLength(4);
			// One in each corner, on its diagonal.
			const quads = new Set(
				s.drops.map((d) => `${Math.sign(d.x)}${Math.sign(d.y)}`),
			);
			expect(quads.size).toBe(4);
			for (const d of s.drops) {
				expect(Math.abs(Math.abs(d.x) - Math.abs(d.y))).toBeLessThan(0.01);
				// The tip is inside the square, past the face.
				expect(Math.abs(d.x)).toBeLessThanOrEqual(r);
				expect(Math.hypot(d.x, d.y)).toBeGreaterThan(s.face);
			}
			// Its round end: inside the square, its outer half past the face.
			const c = s.belly.at * Math.SQRT1_2;
			expect(c + s.belly.r).toBeLessThanOrEqual(r);
			expect(s.belly.at + s.belly.r).toBeGreaterThan(s.face);
			// The tip lies beyond the round end, along the diagonal.
			expect(s.tip).toBeGreaterThan(s.belly.at);
			// The clip cuts out a circle at least the face's own.
			expect(s.face).toBeGreaterThanOrEqual(r);
		});
	}

	it("brand colours round the square, starting per person", () => {
		expect(new Set(haloShape(20).drops.map((d) => d.paint))).toEqual(
			new Set(["magenta", "orange", "yellow", "violet"]),
		);
		expect(haloShape(18, {}, haloSeed("noa"))).toEqual(
			haloShape(18, {}, haloSeed("Noa")),
		);
		const topRight = ["noa", "dan", "eve", "ido", "octo-cat"].map(
			(l) => haloShape(20, {}, haloSeed(l)).drops[0]?.paint,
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
		// Four drops, all the logo's path, all inside the clipped group.
		const marks = [...(svg?.querySelectorAll("[data-mark]") ?? [])];
		expect(marks).toHaveLength(4);
		expect(group?.querySelectorAll("[data-mark]")).toHaveLength(4);
		for (const m of marks) expect(m.getAttribute("d")).toBe(LOGO_DROP);
		// No state colour (ok, bad, warn, done, accent, agent).
		expect(new Set(marks.map((e) => e.getAttribute("class")))).toEqual(
			new Set(["fill-magenta", "fill-orange", "fill-yellow", "fill-violet"]),
		);
	});

	it("a thread's avatar: a drop in each corner", () => {
		render(<Avatar login="noa" url="" />);
		expect(
			screen.getByTestId("avatar-halo").querySelectorAll("[data-mark=petal]"),
		).toHaveLength(4);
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
		).toHaveLength(4);
	});

	it("the viewer's own: nothing at all, never a mark inside the face", () => {
		render(<RowAvatar person={{ login: "me", avatarUrl: "" }} me />);
		expect(screen.queryByTestId("avatar-halo")).toBeNull();
	});
});
