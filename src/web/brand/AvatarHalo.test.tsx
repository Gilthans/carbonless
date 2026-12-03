// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Avatar as RowAvatar } from "../home/PrRow";
import { Avatar } from "../threads/people";
import { AvatarHalo, haloSeed, haloShape, personDot } from "./AvatarHalo";

afterEach(cleanup);

/** A petal's half-extents on the x and y axes (its long axis along `angle` − 90°). */
function extent(p: { rx: number; ry: number; angle: number }) {
	const a = ((p.angle - 90) * Math.PI) / 180;
	return {
		hx: Math.hypot(p.ry * Math.cos(a), p.rx * Math.sin(a)),
		hy: Math.hypot(p.ry * Math.sin(a), p.rx * Math.cos(a)),
	};
}

describe("haloShape: petals in each corner, the face their centre", () => {
	for (const size of [14, 16, 18, 20, 32]) {
		it(`${size}px: each petal wholly inside the square, reaching out past the face`, () => {
			const s = haloShape(size);
			const r = size / 2;
			for (const p of s.petals) {
				const { hx, hy } = extent(p);
				// Inside the square: nothing past the avatar's box.
				expect(Math.abs(p.x) + hx).toBeLessThanOrEqual(r + 0.01);
				expect(Math.abs(p.y) + hy).toBeLessThanOrEqual(r + 0.01);
				// It shows: its far end is past the face (the clip hides the rest).
				expect(Math.hypot(p.x, p.y) + p.ry * 0.9).toBeGreaterThan(s.face);
			}
			// The clip cuts out a circle at least the face's own.
			expect(s.face).toBeGreaterThanOrEqual(r);
			// One fan in each quadrant.
			const quads = new Set(
				s.petals.map((p) => `${Math.sign(p.x)}${Math.sign(p.y)}`),
			);
			expect(quads.size).toBe(4);
		});
	}

	it("three petals a corner; two at 16px and under", () => {
		expect(haloShape(20).petals).toHaveLength(12);
		expect(haloShape(18).petals).toHaveLength(12);
		expect(haloShape(16).petals).toHaveLength(8);
		expect(haloShape(14).petals).toHaveLength(8);
	});

	it("brand colours round the square, starting per person", () => {
		const corner = (seed: number, q: string) =>
			haloShape(20, {}, seed).petals.find(
				(p) => !p.middle && `${Math.sign(p.x)}${Math.sign(p.y)}` === q,
			)?.paint;
		expect(
			new Set(["1-1", "11", "-11", "-1-1"].map((q) => corner(0, q))),
		).toEqual(new Set(["magenta", "orange", "yellow", "violet"]));
		expect(haloShape(18, {}, haloSeed("noa"))).toEqual(
			haloShape(18, {}, haloSeed("Noa")),
		);
		const topRight = ["noa", "dan", "eve", "ido", "octo-cat"].map((l) =>
			corner(haloSeed(l), "1-1"),
		);
		expect(new Set(topRight).size).toBeGreaterThan(1);
	});
});

describe("AvatarHalo", () => {
	it("is hidden, takes no pointer, is the avatar's own box, and clips its petals to outside the face", () => {
		const { container } = render(<AvatarHalo size={20} />);
		const svg = container.querySelector("svg");
		expect(svg?.getAttribute("aria-hidden")).toBe("true");
		expect(svg?.getAttribute("class")).toContain("pointer-events-none");
		expect(svg?.getAttribute("width")).toBe("20");
		expect(svg?.getAttribute("viewBox")).toBe("-10 -10 20 20");
		const group = svg?.querySelector("g[clip-path]");
		expect(Number(group?.getAttribute("data-clip"))).toBeGreaterThanOrEqual(10);
		// Every petal inside the clipped group.
		expect(svg?.querySelectorAll("[data-mark]")).toHaveLength(12);
		expect(group?.querySelectorAll("[data-mark]")).toHaveLength(12);
		const fills = [...(svg?.querySelectorAll("[data-mark]") ?? [])].map((e) =>
			e.getAttribute("class"),
		);
		// No state colour (ok, bad, warn, done, accent, agent).
		expect(new Set(fills)).toEqual(
			new Set(["fill-magenta", "fill-orange", "fill-yellow", "fill-violet"]),
		);
	});

	it("a thread's avatar: each corner's middle petal in its person's colour", () => {
		render(<Avatar login="noa" url="" />);
		const halo = screen.getByTestId("avatar-halo");
		const tint = Number(screen.getByTestId("avatar-fallback").dataset.tint);
		const lead = [...halo.querySelectorAll("[data-paint=lead]")];
		expect(lead).toHaveLength(4);
		for (const m of lead) {
			expect((m as SVGElement).style.fill).toBe(personDot(tint));
		}
		expect(personDot(tint)).toContain(`--color-person-${tint + 1}-edge`);
	});

	it("wraps the avatar in a box of its own size", () => {
		render(<Avatar login="noa" url="" size={16} />);
		const box = screen.getByTestId("haloed");
		expect(box.style.width).toBe("16px");
		expect(box.style.height).toBe("16px");
	});

	it("Home's avatar: petals, or none where halo is false (chips)", () => {
		render(<RowAvatar person={{ login: "noa", avatarUrl: "" }} halo={false} />);
		expect(screen.queryByTestId("avatar-halo")).toBeNull();
		cleanup();
		render(<RowAvatar person={{ login: "noa", avatarUrl: "" }} />);
		expect(
			screen.getByTestId("avatar-halo").querySelectorAll("[data-mark=petal]"),
		).toHaveLength(12);
	});

	it("the viewer's own: nothing at all, never a mark inside the face", () => {
		render(<RowAvatar person={{ login: "me", avatarUrl: "" }} me />);
		expect(screen.queryByTestId("avatar-halo")).toBeNull();
	});
});
