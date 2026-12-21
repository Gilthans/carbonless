// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Avatar as RowAvatar } from "../home/PrRow";
import { Avatar } from "../threads/people";
import { AvatarHalo, haloShape } from "./AvatarHalo";

afterEach(cleanup);

describe("haloShape: a filigree flourish in each corner", () => {
	for (const size of [14, 16, 18, 20, 32]) {
		it(`${size}px: four flourishes, every point inside the square and off the face`, () => {
			const s = haloShape(size);
			const r = size / 2;
			expect(s.corners).toHaveLength(4);
			// One in each corner, its dot on the diagonal.
			const quads = new Set(
				s.corners.map((c) => `${Math.sign(c.dot.x)}${Math.sign(c.dot.y)}`),
			);
			expect(quads.size).toBe(4);
			for (const c of s.corners) {
				expect(Math.abs(Math.abs(c.dot.x) - Math.abs(c.dot.y))).toBeLessThan(
					0.02,
				);
			}
			// Every sampled point of the stroke (its half-width included) and
			// the dots' rims: inside the avatar's square, outside its face.
			expect(s.samples.length).toBeGreaterThan(40);
			for (const q of s.samples) {
				expect(Math.abs(q.x) + s.width / 2).toBeLessThanOrEqual(r);
				expect(Math.abs(q.y) + s.width / 2).toBeLessThanOrEqual(r);
				expect(Math.hypot(q.x, q.y) - s.width / 2).toBeGreaterThanOrEqual(
					r - 0.001,
				);
			}
			// The clip cuts out a circle at least the face's own.
			expect(s.face).toBeGreaterThanOrEqual(r);
		});
	}

	it("end curls from 18px; at 16px and under, the curve and the dot alone", () => {
		const subpaths = (size: number) =>
			haloShape(size).corners[0]?.curl.match(/M/g)?.length;
		expect(subpaths(14)).toBe(1);
		expect(subpaths(16)).toBe(1);
		expect(subpaths(18)).toBe(3);
		expect(subpaths(20)).toBe(3);
		expect(haloShape(16).curls).toBe(false);
		expect(haloShape(20).curls).toBe(true);
	});

	it("the filigree's stroke: about its width, scaled a little with the avatar", () => {
		expect(haloShape(16).width).toBeGreaterThanOrEqual(0.7);
		expect(haloShape(20).width).toBeGreaterThan(haloShape(16).width);
		expect(haloShape(32).width).toBeLessThanOrEqual(1.4);
	});

	it("round a ring (the viewer's): outside the ring, inside a square round it", () => {
		const s = haloShape(18, { ring: 3 });
		expect(s.corners).toHaveLength(4);
		expect(s.face).toBeGreaterThanOrEqual(9 + 3);
		for (const q of s.samples) {
			expect(Math.hypot(q.x, q.y) - s.width / 2).toBeGreaterThanOrEqual(
				s.face - 0.001,
			);
			expect(Math.abs(q.x) + s.width / 2).toBeLessThanOrEqual(s.edge + 0.001);
			expect(Math.abs(q.y) + s.width / 2).toBeLessThanOrEqual(s.edge + 0.001);
		}
	});
});

describe("AvatarHalo", () => {
	it("is hidden, takes no pointer, is the avatar's own box, and clips its flourishes to outside the face", () => {
		const { container } = render(<AvatarHalo size={20} />);
		const svg = container.querySelector("svg");
		expect(svg?.getAttribute("aria-hidden")).toBe("true");
		expect(svg?.getAttribute("class")).toContain("pointer-events-none");
		expect(svg?.getAttribute("width")).toBe("20");
		expect(svg?.getAttribute("viewBox")).toBe("-10 -10 20 20");
		const group = svg?.querySelector("g[clip-path]");
		expect(Number(group?.getAttribute("data-clip"))).toBeGreaterThanOrEqual(10);
		// Four flourishes, each a round-capped curl and a dot, all clipped.
		expect(group?.querySelectorAll("[data-mark=flourish]")).toHaveLength(4);
		for (const p of svg?.querySelectorAll("[data-part=curl]") ?? []) {
			expect(p.getAttribute("stroke-linecap")).toBe("round");
		}
		expect(svg?.querySelectorAll("[data-part=dot]")).toHaveLength(4);
		// Brand colours only: violet to magenta, as the filigree runs.
		const stops = [...(svg?.querySelectorAll("stop") ?? [])].map(
			(s) => s.getAttribute("style") ?? "",
		);
		expect(stops.length).toBe(8);
		for (const s of stops) expect(s).toMatch(/var\(--color-(violet|magenta)\)/);
		expect(stops.some((s) => s.includes("violet"))).toBe(true);
		expect(stops.some((s) => s.includes("magenta"))).toBe(true);
	});

	it("a thread's avatar: a flourish in each corner", () => {
		render(<Avatar login="noa" url="" />);
		expect(
			screen
				.getByTestId("avatar-halo")
				.querySelectorAll("[data-mark=flourish]"),
		).toHaveLength(4);
	});

	it("wraps the avatar in a box of its own size", () => {
		render(<Avatar login="noa" url="" size={16} />);
		const box = screen.getByTestId("haloed");
		expect(box.style.width).toBe("16px");
		expect(box.style.height).toBe("16px");
	});

	it("Home's avatar: GitHub's image; a non-http URL refused, the initials instead (CAR-529)", () => {
		render(
			<RowAvatar
				person={{ login: "noa", avatarUrl: "https://a.example/noa" }}
			/>,
		);
		expect(
			screen
				.getByTestId("avatar-noa")
				.querySelector("img")
				?.getAttribute("src"),
		).toBe("https://a.example/noa");
		cleanup();
		render(
			<RowAvatar person={{ login: "noa", avatarUrl: "javascript:alert(1)" }} />,
		);
		const avatar = screen.getByTestId("avatar-noa");
		expect(avatar.querySelector("img")).toBeNull();
		expect(avatar.textContent).toBe("NO");
	});

	it("Home's avatar: flourishes, or none where halo is false (chips)", () => {
		render(<RowAvatar person={{ login: "noa", avatarUrl: "" }} halo={false} />);
		expect(screen.queryByTestId("avatar-halo")).toBeNull();
		cleanup();
		render(<RowAvatar person={{ login: "noa", avatarUrl: "" }} />);
		expect(
			screen
				.getByTestId("avatar-halo")
				.querySelectorAll("[data-mark=flourish]"),
		).toHaveLength(4);
	});

	it("the viewer's own: flourishes outside their accent ring", () => {
		render(<RowAvatar person={{ login: "me", avatarUrl: "" }} me size={18} />);
		const own = screen.getByTestId("avatar-halo");
		expect(own.querySelectorAll("[data-mark=flourish]")).toHaveLength(4);
		expect(
			Number(own.querySelector("g[clip-path]")?.getAttribute("data-clip")),
		).toBeGreaterThanOrEqual(9 + 3);
		expect(own.getAttribute("overflow")).toBe("visible");
	});
});
